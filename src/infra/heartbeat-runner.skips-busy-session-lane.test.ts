import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __setMainSessionRecoveryStateForTest as setRecovery } from "../agents/main-session-restart-recovery.js";
import type { OpenClawConfig } from "../config/config.js";
import { clearSessionStoreCacheForTest } from "../config/sessions.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { type HeartbeatDeps, runHeartbeatOnce } from "./heartbeat-runner.js";
import { seedMainSessionStore, withTempHeartbeatSandbox } from "./heartbeat-runner.test-utils.js";
import { resetSystemEventsForTest, enqueueSystemEvent } from "./system-events.js";

vi.mock("jiti", () => ({ createJiti: () => () => ({}) }));

let previousRegistry: ReturnType<typeof getActivePluginRegistry> | null = null;

const noopOutbound = {
  deliveryMode: "direct" as const,
  sendText: async () => ({ channel: "telegram" as const, messageId: "1", chatId: "1" }),
  sendMedia: async () => ({ channel: "telegram" as const, messageId: "1", chatId: "1" }),
};

beforeAll(() => {
  previousRegistry = getActivePluginRegistry();
  const telegramPlugin = createOutboundTestPlugin({ id: "telegram", outbound: noopOutbound });
  const registry = createTestRegistry([
    { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
  ]);
  setActivePluginRegistry(registry);
});

afterAll(() => {
  if (previousRegistry) {
    setActivePluginRegistry(previousRegistry);
  }
});

beforeEach(() => {
  resetSystemEventsForTest();
});

function createHeartbeatTelegramConfig(): OpenClawConfig {
  return {
    agents: {
      defaults: {
        heartbeat: { every: "30m" },
        model: { primary: "test/model" },
      },
    },
    channels: {
      telegram: {
        enabled: true,
        token: "fake",
        allowFrom: ["123"],
      },
    },
  } as unknown as OpenClawConfig;
}

async function seedHeartbeatTelegramSession(storePath: string, cfg: OpenClawConfig) {
  return seedMainSessionStore(storePath, cfg, {
    lastChannel: "telegram",
    lastProvider: "telegram",
    lastTo: "123",
  });
}

describe("heartbeat runner skips when target session lane is busy", () => {
  it("returns requests-in-flight when session lane has queued work", async () => {
    await withTempHeartbeatSandbox(async ({ storePath, replySpy }) => {
      const cfg = createHeartbeatTelegramConfig();
      const sessionKey = await seedHeartbeatTelegramSession(storePath, cfg);

      enqueueSystemEvent("Exec completed (test-id, code 0) :: test output", {
        sessionKey,
      });

      // main lane idle (0), session lane busy (1)
      const getQueueSize = vi.fn((lane?: string) => {
        if (!lane || lane === "main") {
          return 0;
        }
        if (lane.startsWith("session:")) {
          return 1;
        }
        return 0;
      });

      const result = await runHeartbeatOnce({
        cfg,
        deps: {
          getQueueSize,
          nowMs: () => Date.now(),
          getReplyFromConfig: replySpy,
        } as HeartbeatDeps,
      });

      expect(result.status).toBe("skipped");
      if (result.status === "skipped") {
        expect(result.reason).toBe("requests-in-flight");
      }
      expect(replySpy).not.toHaveBeenCalled();
    });
  });

  // FORK 2026-12-22 (bug-log `heartbeat-ahead-of-recovery`): the notice of a typed /restart comes 750 ms after the start, a job that
  // came due meanwhile right at the start, and boot recovery after five seconds.
  it("waits until boot recovery has gone on with a turn the restart cut", async () => {
    await withTempHeartbeatSandbox(async ({ storePath, replySpy }) => {
      const cfg = { ...createHeartbeatTelegramConfig(), session: { store: storePath } };
      const seed = (status: "running" | "done", lastResumeAt?: number) => {
        clearSessionStoreCacheForTest(); // two writes of one size within a tick of the disk's clock look like one
        return seedMainSessionStore(storePath, cfg, {
          lastChannel: "telegram",
          lastProvider: "telegram",
          lastTo: "123",
          status,
          lastResumeAt,
        });
      };
      const beat = async () => {
        const result = await runHeartbeatOnce({
          cfg,
          lane: "cron", // a job for the main chat comes this way, also when heartbeats are off
          deps: { getQueueSize: () => 0, getReplyFromConfig: replySpy } as HeartbeatDeps,
        });
        return result.status === "skipped" ? result.reason : result.status;
      };
      replySpy.mockResolvedValue({ text: "HEARTBEAT_OK" });
      try {
        const sessionKey = await seed("running");
        setRecovery({ scheduled: true, firstPassEnded: false });
        expect(await beat()).toBe("requests-in-flight");
        expect(replySpy).not.toHaveBeenCalled();
        await seed("done"); // no turn was cut in this one
        expect(await beat()).toBe("ran");
        // Recovery has sent its run, and this one needs some seconds until it stands in the chat's lane.
        replySpy.mockClear();
        await seed("running", Date.now() - 1_000);
        const verdicts = { [sessionKey]: "resumed" as const };
        setRecovery({ scheduled: true, firstPassEnded: false, verdicts });
        expect(await beat()).toBe("requests-in-flight");
        expect(replySpy).not.toHaveBeenCalled();
        await seed("running", Date.now() - 2 * 60_000); // it never came there
        expect(await beat()).toBe("ran");
      } finally {
        setRecovery({ scheduled: false, firstPassEnded: false });
      }
    });
  });

  it("proceeds normally when session lane is idle", async () => {
    await withTempHeartbeatSandbox(async ({ storePath, replySpy }) => {
      const cfg = createHeartbeatTelegramConfig();
      await seedHeartbeatTelegramSession(storePath, cfg);

      // Both lanes idle
      const getQueueSize = vi.fn((_lane?: string) => 0);

      replySpy.mockResolvedValue({
        text: "HEARTBEAT_OK",
      });

      const result = await runHeartbeatOnce({
        cfg,
        deps: {
          getQueueSize,
          nowMs: () => Date.now(),
          getReplyFromConfig: replySpy,
        } as HeartbeatDeps,
      });

      expect(replySpy).toHaveBeenCalled();
      expect(result.status).toBe("ran");
    });
  });
});
