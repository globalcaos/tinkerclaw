import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionStore } from "../config/sessions.js";
import { registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import { __testing as bridgeReattach, stopBridgeHeldTurn } from "../infra/bridge-reattach.js";
import { clearGatewayShutdownState, markGatewayShuttingDown } from "./gateway-shutdown-state.js";
import {
  deriveGatewaySessionLifecycleSnapshot,
  derivePersistedSessionLifecyclePatch,
  forgetRunsAtWork,
  persistGatewaySessionLifecycleEvent,
} from "./session-lifecycle-state.js";

const store = vi.hoisted(() => ({ path: "" }));
vi.mock("./session-utils.js", () => ({
  loadSessionEntry: () => ({
    canonicalKey: "agent:main:main",
    storePath: store.path,
    entry: { sessionId: "main-session" },
  }),
}));

describe("session lifecycle state", () => {
  // FORK 2026-09-29 (lifecycles.md L4b): a run that ENDS because the gateway is shutting down is
  // interrupted, not finished. Stored as done, it hid from boot recovery, which only resumes chats
  // still `running`; a plain restart silently dropped every mid-turn chat.
  it("keeps a run that ends during shutdown running and marks it aborted", () => {
    for (const phase of ["end", "error"]) {
      expect(
        derivePersistedSessionLifecyclePatch({
          entry: { updatedAt: 1_000, status: "running", startedAt: 1_200 },
          event: { ts: 2_000, data: { phase, startedAt: 1_200, endedAt: 1_900 } },
          shuttingDown: true,
        }),
      ).toEqual({ updatedAt: 1_900, status: "running", abortedLastRun: true });
    }
  });

  it("treats a run that starts during shutdown normally", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: { status: "done" },
        event: { ts: 2_000, data: { phase: "start", startedAt: 1_950 } },
        shuttingDown: true,
      }),
    ).toMatchObject({ status: "running", abortedLastRun: false });
  });

  it("still marks an ordinary end as done when the gateway is not shutting down", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: { status: "running", startedAt: 1_200 },
        event: { ts: 2_000, data: { phase: "end", startedAt: 1_200, endedAt: 1_900 } },
        shuttingDown: false,
      }),
    ).toMatchObject({ status: "done", abortedLastRun: false });
  });

  it("reactivates completed sessions on lifecycle start", () => {
    expect(
      deriveGatewaySessionLifecycleSnapshot({
        session: {
          updatedAt: 500,
          status: "done",
          startedAt: 100,
          endedAt: 400,
          runtimeMs: 300,
          abortedLastRun: true,
        },
        event: {
          ts: 1_000,
          data: {
            phase: "start",
            startedAt: 900,
          },
        },
      }),
    ).toEqual({
      updatedAt: 900,
      status: "running",
      startedAt: 900,
      endedAt: undefined,
      runtimeMs: undefined,
      abortedLastRun: false,
    });
  });

  it("marks completed lifecycle end events as done with terminal timing", () => {
    expect(
      deriveGatewaySessionLifecycleSnapshot({
        session: {
          updatedAt: 1_000,
          status: "running",
          startedAt: 1_200,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            startedAt: 1_200,
            endedAt: 1_900,
          },
        },
      }),
    ).toEqual({
      updatedAt: 1_900,
      status: "done",
      startedAt: 1_200,
      endedAt: 1_900,
      runtimeMs: 700,
      abortedLastRun: false,
    });
  });

  it("maps aborted stop reasons to killed", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: {
          updatedAt: 1_000,
          startedAt: 1_100,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            endedAt: 1_800,
            stopReason: "aborted",
          },
        },
      }),
    ).toEqual({
      updatedAt: 1_800,
      status: "killed",
      startedAt: 1_100,
      endedAt: 1_800,
      runtimeMs: 700,
      abortedLastRun: true,
    });
  });

  it("maps aborted lifecycle end events without stopReason to timeout", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: {
          updatedAt: 1_000,
          startedAt: 1_050,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            endedAt: 1_550,
            aborted: true,
          },
        },
      }),
    ).toEqual({
      updatedAt: 1_550,
      status: "timeout",
      startedAt: 1_050,
      endedAt: 1_550,
      runtimeMs: 500,
      abortedLastRun: false,
    });
  });
});

// FORK 2026-12-22 (bug-log `phone-answer-lost-at-restart`): recovery sends the answer of a cut run to the address stored here, so
// it may only ever be the address of the run under way.
describe("the address of the run under way", () => {
  const phone = { channel: "whatsapp", to: "+15550001111" };

  it("is that of the run that starts, and stays when a restart cuts it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-lifecycle-"));
    store.path = path.join(dir, "sessions.json");
    const stored = async (runId: string, phase: string) => {
      const event = { runId, ts: Date.now(), data: { phase } };
      await persistGatewaySessionLifecycleEvent({ sessionKey: "agent:main:main", event });
      return loadSessionStore(store.path, { skipCache: true })["agent:main:main"]?.runAnswerTo;
    };
    try {
      await fs.writeFile(
        store.path,
        JSON.stringify({ "agent:main:main": { sessionId: "main-session", updatedAt: 1 } }),
      );
      registerAgentRunContext("from-the-phone", { sessionKey: "agent:main:main", answerTo: phone });
      registerAgentRunContext("from-the-page", { sessionKey: "agent:main:main" });

      expect(await stored("from-the-phone", "start")).toEqual(phone);
      expect(await stored("from-the-phone", "end")).toBeUndefined();
      expect(await stored("from-the-phone", "start")).toEqual(phone);
      expect(await stored("from-the-page", "start")).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    const cut = derivePersistedSessionLifecyclePatch({
      entry: { status: "running", runAnswerTo: phone },
      event: { ts: 2_000, data: { phase: "end" } },
      shuttingDown: true,
    });
    expect(cut).not.toHaveProperty("runAnswerTo");
  });

  afterEach(() => resetAgentRunContextForTest());
});

// FORK 2026-12-25 (bug-log `resume-on-another-model`): recovery's run goes on with a cut turn on the model stored here. A GPT turn
// came back on Opus because recovery sent the session's pin instead.
describe("the model of the run under way", () => {
  afterEach(() => clearGatewayShutdownState());

  it("is the one its runner starts on, stays when a restart cuts it, and goes at its end", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-lifecycle-model-"));
    store.path = path.join(dir, "sessions.json");
    const stored = async (runId: string, data: Record<string, unknown>) => {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: "agent:main:main",
        event: { runId, ts: Date.now(), data },
      });
      return loadSessionStore(store.path, { skipCache: true })["agent:main:main"]?.runModel;
    };
    try {
      // The pin says Opus; the turn runs on Astra (Auto picked it for this prompt).
      await fs.writeFile(
        store.path,
        JSON.stringify({
          "agent:main:main": {
            sessionId: "main-session",
            updatedAt: 1,
            providerOverride: "claude-code",
            modelOverride: "claude-opus-5-5",
          },
        }),
      );
      const astra = { provider: "codex", model: "gpt-6.3-astra" };
      expect(
        await stored("gpt-turn", {
          phase: "start",
          model: "gpt-6.3-astra",
          modelProvider: "codex",
        }),
      ).toEqual(astra);
      // The restart cuts it: the model stays for recovery.
      markGatewayShuttingDown();
      expect(await stored("gpt-turn", { phase: "end" })).toEqual(astra);
      clearGatewayShutdownState();
      forgetRunsAtWork();
      // Recovery's run starts on it again, and its ordinary end takes it along.
      expect(
        await stored("resumed", { phase: "start", model: "gpt-6.3-astra", modelProvider: "codex" }),
      ).toEqual(astra);
      expect(await stored("resumed", { phase: "end", answered: true })).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("takes a provider-qualified name apart and stores nothing for a runner that names none", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: { status: "done" },
        event: {
          ts: 2_000,
          data: { phase: "start", model: "codex/gpt-6.3-astra", modelProvider: "codex" },
        },
      }).runModel,
    ).toEqual({ provider: "codex", model: "gpt-6.3-astra" });
    const unnamed = derivePersistedSessionLifecyclePatch({
      entry: { status: "done", runModel: { provider: "codex", model: "gpt-6.3-astra" } },
      event: { ts: 2_000, data: { phase: "start" } },
    });
    expect(unnamed).toHaveProperty("runModel", undefined);
  });
});

// bug-log `turn-after-a-stop-lost-at-restart`: the next prompt comes while the claude of the stopped turn is on its way out.
describe("the late end of a stopped run", () => {
  const key = "agent:main:main";
  let dir = "";
  const tell = async (
    runId: string,
    phase: "start" | "end" | "error",
    stopped?: boolean,
    answered?: boolean,
  ) => {
    const event = { runId, ts: Date.now(), data: { phase, answered } };
    await persistGatewaySessionLifecycleEvent({ sessionKey: key, event, stopped });
    return loadSessionStore(store.path, { skipCache: true })[key]?.status;
  };

  beforeEach(async () => {
    bridgeReattach.reset(); // the Stops of other test files in this worker
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-lifecycle-"));
    store.path = path.join(dir, "sessions.json");
    await fs.writeFile(store.path, JSON.stringify({ [key]: { sessionId: "s", updatedAt: 1 } }));
    await tell("stopped", "start");
    await tell("next", "start");
  });

  afterEach(async () => {
    clearGatewayShutdownState();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("does not close the entry of the chat's next run", async () => {
    expect(await tell("stopped", "end", true)).toBe("running");
    expect(await tell("next", "end")).toBe("done");
    expect(await tell("next", "end", true)).toBe("done"); // the runner's own end comes after the bridge's, and counts
  });

  it("does not do so while the gateway goes, neither before nor after that run is cut", async () => {
    markGatewayShuttingDown();
    expect(await tell("stopped", "end", true)).toBe("running");
    expect(await tell("next", "end")).toBe("running");
    expect(await tell("stopped-before", "end", true)).toBe("running");
  });

  it("closes it when the next run was one of an earlier gateway in this process", async () => {
    forgetRunsAtWork();
    expect(await tell("failed-before-its-start", "error")).toBe("failed");
  });

  // bug-log `cut-run-ends-after-the-next-start`: a restart in this process has cut the run, and it is over after the next start.
  it.each<[string, { stopped?: boolean; answered?: boolean; again?: boolean; status: string }]>([
    ["leaves the entry of a cut run to recovery", { status: "running" }],
    ["closes the entry of a cut run that has answered", { answered: true, status: "done" }],
    ["closes the entry of a cut run that the user has stopped", { stopped: true, status: "done" }],
    ["closes it when the prompt was sent again under its id", { again: true, status: "done" }],
  ])("%s", async (_name, { stopped, answered, again, status }) => {
    forgetRunsAtWork();
    if (again) {
      await tell("next", "start");
    }
    expect(await tell("next", "end", stopped, answered)).toBe(status);
  });
});

// FORK 2026-12-23 (bug-log `stop-lost-at-restart`): the end of a run that the user stopped while the gateway was on its way out
// was stored as cut by the restart, and the next gateway went on with the stopped work.
describe("a run that ends while the gateway goes", () => {
  const key = "agent:main:main";

  beforeEach(() => bridgeReattach.reset()); // the Stops of other test files in this worker

  const aborted = { stopReason: "aborted" };

  it.each<[string, { stop?: string; stopped?: boolean; data?: object; status: string }]>([
    ["was cut: the next gateway goes on with it", { status: "running" }],
    // FORK 2026-12-23 (bug-log `pipe-turn-cut-at-the-signal`): a restart waits up to twenty seconds for the runs at work.
    ["is over when it has answered in time", { data: { answered: true }, status: "done" }],
    ["is over when the user has stopped its chat", { stop: key, status: "killed" }],
    ["is over when the user has stopped it by its name", { stopped: true, status: "killed" }],
    ["was cut when the user has stopped another chat", { stop: `${key}-2`, status: "running" }],
  ])("%s", async (_name, { stop, stopped, data = aborted, status }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-lifecycle-"));
    store.path = path.join(dir, "sessions.json");
    const entry = { sessionId: "main-session", updatedAt: 1, status: "running", startedAt: 1_000 };
    try {
      await fs.writeFile(store.path, JSON.stringify({ [key]: entry }));
      markGatewayShuttingDown();
      stopBridgeHeldTurn(stop);
      const event = { runId: "r", ts: 2_000, data: { phase: "end", ...data } };
      await persistGatewaySessionLifecycleEvent({ sessionKey: key, event, stopped });
      const stored = loadSessionStore(store.path, { skipCache: true })[key];
      expect(stored?.status).toBe(status);
      expect(stored?.abortedLastRun).toBe(status !== "done");
    } finally {
      clearGatewayShutdownState();
      bridgeReattach.reset();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
