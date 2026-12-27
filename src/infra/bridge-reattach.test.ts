import { afterEach, describe, expect, it } from "vitest";
import {
  __testing,
  awaitBridgeReattachScan,
  bridgeEndedSubagentTurn,
  bridgeCameIn,
  bridgeReattachFor,
  onSessionStop,
  stopBridgeHeldTurn,
  wasRunStopped,
} from "./bridge-reattach.js";

afterEach(() => {
  __testing.reset();
});

describe("bridge reattach registry", () => {
  it("answers per canonical session key", () => {
    __testing.set("agent:main:main", { unit: "tinkerclaw-worker-1", state: "pending" });
    expect(bridgeReattachFor("agent:main:main")?.unit).toBe("tinkerclaw-worker-1");
    expect(bridgeReattachFor("agent:main:other")).toBeUndefined();
    expect(bridgeReattachFor(undefined)).toBeUndefined();
  });

  it("runs the bridge's scan itself instead of waiting for a hook", async () => {
    let runs = 0;
    __testing.setScan(async () => {
      runs += 1;
      __testing.set("agent:main:main", { unit: "tinkerclaw-worker-2", state: "pending" });
    });
    await awaitBridgeReattachScan(5_000);
    expect(runs).toBe(1);
    expect(bridgeReattachFor("agent:main:main")?.state).toBe("pending");
  });

  it("never waits past the timeout for a scan that hangs", async () => {
    __testing.setScan(() => new Promise<void>(() => undefined));
    const started = Date.now();
    await awaitBridgeReattachScan(50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });

  it("says which sub-agent turns the scan ended rather than adopted", () => {
    expect(bridgeEndedSubagentTurn("agent:main:subagent:a1")).toBe(false); // no bridge, no set
    __testing.endSubagentTurn("agent:main:subagent:a1");
    expect(bridgeEndedSubagentTurn("agent:main:subagent:a1")).toBe(true);
    expect(bridgeEndedSubagentTurn("agent:main:subagent:b2")).toBe(false);
    expect(bridgeEndedSubagentTurn(undefined)).toBe(false);
    expect(bridgeReattachFor("agent:main:subagent:a1")).toBeUndefined(); // never listed for a resume
  });

  it("asks the bridge what came to its claude, if there is one", () => {
    expect(bridgeCameIn("conversation", 5)).toBeUndefined(); // no bridge
    __testing.setCameIn((sessionId, since) => [{ text: `${sessionId} ${since}`, read: true }]);
    expect(bridgeCameIn("conversation", 5)).toEqual([{ text: "conversation 5", read: true }]);
  });

  it("passes a Stop on to the bridge, if there is one", () => {
    stopBridgeHeldTurn("agent:main:main"); // no bridge
    const stopped: string[] = [];
    __testing.setStop((sessionKey) => stopped.push(sessionKey));
    stopBridgeHeldTurn("agent:main:main");
    stopBridgeHeldTurn(undefined);
    expect(stopped).toEqual(["agent:main:main"]);
  });

  // bug-log `stopped-prompt-sent-again`
  it("tells the gateway of a Stop as far as that reaches", () => {
    const told: string[] = [];
    __testing.setStop((sessionKey) => told.push(`the turn of ${sessionKey}`));
    onSessionStop({ stopRuns: (sessionKey) => told.push(`runs of ${sessionKey}`) });
    onSessionStop({ settlePrompts: (sessionKey) => told.push(`prompts of ${sessionKey}`) });
    stopBridgeHeldTurn("a", "cut-turn");
    expect(told).toEqual(["the turn of a"]);
    stopBridgeHeldTurn("b", "runs");
    expect(told.slice(1)).toEqual(["the turn of b", "runs of b"]);
    stopBridgeHeldTurn("c");
    expect(told.slice(3)).toEqual(["the turn of c", "runs of c", "prompts of c"]);
    expect(["a", "b", "c"].map((key) => wasRunStopped(key, 1))).toEqual([false, true, true]);
  });

  it("knows which runs the user has stopped", () => {
    const now = Date.now();
    stopBridgeHeldTurn("agent:main:main");
    expect(wasRunStopped("agent:main:main", now - 1_000)).toBe(true);
    expect(wasRunStopped("agent:main:main", undefined)).toBe(true); // an old entry names no start
    expect(wasRunStopped("agent:main:main", now + 60_000)).toBe(false); // a run that began after the Stop
    expect(wasRunStopped("agent:main:other", now - 1_000)).toBe(false);
  });

  it("does not wait when no bridge registered a scan", async () => {
    const started = Date.now();
    await awaitBridgeReattachScan(5_000);
    expect(Date.now() - started).toBeLessThan(100);
  });
});
