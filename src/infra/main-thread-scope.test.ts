import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { createHookRunner } from "../plugins/hooks.js";
import { createMockPluginRegistry, TEST_PLUGIN_AGENT_CTX } from "../plugins/hooks.test-helpers.js";
import {
  beginMainThreadScope,
  endMainThreadScope,
  MAIN_THREAD_SCOPES_KEY,
  mainThreadScopeState,
  markMainThreadCallback,
  resetMainThreadScopesForTest,
  runSyncSection,
} from "./main-thread-scope.js";

const busy = (ms: number) => {
  const t = performance.now();
  while (performance.now() - t < ms) {
    // hold the thread
  }
};

afterEach(() => {
  resetMainThreadScopesForTest();
});

describe("main-thread scopes", () => {
  it("is published on globalThis under the documented symbol", () => {
    const s = mainThreadScopeState();
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("openclaw.mainThreadScopes")]).toBe(
      s,
    );
    expect(MAIN_THREAD_SCOPES_KEY).toBe(Symbol.for("openclaw.mainThreadScopes"));
  });

  it("keeps only slow synchronous parts, returns their value and rethrows their error", () => {
    expect(runSyncSection("rpc", "fast.call", () => 7)).toBe(7);
    expect(
      runSyncSection("rpc", "slow.call", () => {
        busy(60);
        return "done";
      }),
    ).toBe("done");
    expect(() =>
      runSyncSection("hook", "x:y", () => {
        busy(55);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    const kept = mainThreadScopeState().slowSync.map((s) => `${s.kind} ${s.name}`);
    expect(kept).toEqual(["rpc slow.call", "hook x:y"]);
    expect(mainThreadScopeState().slowSync[0]?.durationMs).toBeGreaterThanOrEqual(55);
  });

  it("keeps at most 64 slow parts, newest last", () => {
    mainThreadScopeState().slowSyncFloorMs = 0;
    for (let i = 0; i < 70; i++) {
      runSyncSection("rpc", `m${i}`, () => undefined);
    }
    const kept = mainThreadScopeState().slowSync;
    expect(kept).toHaveLength(64);
    expect(kept.at(-1)!.name).toBe("m69");
  });

  it("tracks what is in flight until it ends", () => {
    const a = beginMainThreadScope("rpc", "sessions.list");
    const b = beginMainThreadScope("hook", "agent_end:thalamus");
    expect([...mainThreadScopeState().inFlight.values()].map((s) => s.name)).toEqual([
      "sessions.list",
      "agent_end:thalamus",
    ]);
    endMainThreadScope(a);
    endMainThreadScope(b);
    expect(mainThreadScopeState().inFlight.size).toBe(0);
  });

  it("names a plugin hook handler that holds the thread, and clears it when it settles", async () => {
    const registry = createMockPluginRegistry([
      {
        hookName: "before_agent_start",
        handler: async () => {
          busy(70);
          await Promise.resolve();
          expect(mainThreadScopeState().inFlight.size).toBe(1);
          return undefined;
        },
      },
    ]);
    await createHookRunner(registry).runBeforeAgentStart({ prompt: "hi" }, TEST_PLUGIN_AGENT_CTX);
    const slow = mainThreadScopeState().slowSync;
    expect(slow).toHaveLength(1);
    expect(slow[0]?.kind).toBe("hook");
    expect(slow[0]?.name).toMatch(/^before_agent_start:/);
    expect(mainThreadScopeState().inFlight.size).toBe(0);
  });
});

describe("markMainThreadCallback (FORK 2026-11-28)", () => {
  it("times a callback's synchronous part and keeps an async one in flight until it settles", async () => {
    mainThreadScopeState().slowSyncFloorMs = 5;
    const tick = markMainThreadCallback("timer", "gateway tick", (n: number) => {
      busy(12);
      return n * 2;
    });
    expect(tick(21)).toBe(42);
    expect(mainThreadScopeState().slowSync.at(-1)).toMatchObject({
      kind: "timer",
      name: "gateway tick",
    });

    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = markMainThreadCallback("event", "chat agent event", () => pending);
    void handler();
    expect([...mainThreadScopeState().inFlight.values()].map((s) => s.name)).toEqual([
      "chat agent event",
    ]);
    release();
    await pending;
    await Promise.resolve();
    expect(mainThreadScopeState().inFlight.size).toBe(0);
  });
});
