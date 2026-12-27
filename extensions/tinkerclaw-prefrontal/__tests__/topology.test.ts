import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopologyStore, type PrefrontalNode, type TopologySnapshot } from "../topology.js";

const THRESHOLD = 60_000;
const MAIN = "agent:main:main";
const CHILD = "agent:main:subagent:w1";
const start = { sessionKey: MAIN, provider: "claude", model: "opus", runId: "r1" };
const spawned = { runId: "r1", childSessionKey: CHILD, agentId: "main", mode: "run" };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The plugin looks every sixth of the threshold. */
function looks(store: TopologyStore, times: number, everyMs = 10_000): string[] {
  const stuck: string[] = [];
  for (let i = 0; i < times; i++) {
    vi.advanceTimersByTime(everyMs);
    stuck.push(...store.detectStaleness(60_000));
  }
  return stuck;
}

describe("TopologyStore.detectStaleness", () => {
  let store: TopologyStore;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    store = new TopologyStore();
    store.activateMain(start);
  });
  afterEach(() => vi.useRealTimers());

  /** The gateway asks six times per threshold. */
  const run = (ms: number): string[] => {
    const stuck: string[] = [];
    for (let t = 0; t < ms; t += THRESHOLD / 6) {
      vi.advanceTimersByTime(THRESHOLD / 6);
      stuck.push(...store.detectStaleness(THRESHOLD));
    }
    return stuck;
  };

  it("leaves a finished session idle", () => {
    store.endSession(MAIN, true, 1200);
    expect(run(5 * THRESHOLD)).toEqual([]);
    expect(store.getNode(MAIN)?.status).toBe("idle");
  });

  it("reports a silent working session once, after the threshold and not before", () => {
    expect(run(THRESHOLD - 10_000)).toEqual([]);
    expect(store.getNode(MAIN)?.status).toBe("working");
    expect(run(THRESHOLD)).toEqual([MAIN]);
    expect(store.getNode(MAIN)?.status).toBe("stuck");
  });

  it("goes back to working when the session speaks again", () => {
    run(2 * THRESHOLD);
    store.updatePhase(MAIN, "responding");
    expect(run(10_000)).toEqual([]);
    expect(store.getNode(MAIN)?.status).toBe("working");
  });
});

describe("TopologyStore.restore", () => {
  const node = (sessionKey: string) => ({ sessionKey, label: sessionKey }) as PrefrontalNode;

  it("drops the edges of the heartbeat nodes it drops, and keeps the others", () => {
    const store = new TopologyStore();
    const beat = `${MAIN}:heartbeat`;
    store.restore({
      nodes: [node(MAIN), node("child"), node(beat), node("beat-child")],
      edges: [
        { source: MAIN, target: "child" },
        { source: MAIN, target: beat },
        { source: beat, target: "beat-child" },
        { source: "a-parent-without-a-node", target: "child" },
      ],
      updatedAt: 0,
    });
    const snap = store.snapshot();
    expect(snap.nodes.map((n) => n.sessionKey)).toEqual([MAIN, "child", "beat-child"]);
    expect(snap.edges).toEqual([
      { source: MAIN, target: "child" },
      { source: "a-parent-without-a-node", target: "child" },
    ]);
  });
});

describe("a silent agent", () => {
  it("is stuck after the configured time, not after two looks", () => {
    const store = new TopologyStore();
    store.addNode(spawned as never, { requesterSessionKey: MAIN });
    expect(looks(store, 6)).toEqual([]);
    expect(looks(store, 1)).toEqual([CHILD]);
    store.addToolCall(CHILD, "Read");
    looks(store, 1);
    expect(store.getNode(CHILD)?.status).toBe("working");
  });

  it("is not stuck once its turn has ended", () => {
    const store = new TopologyStore();
    store.activateMain({
      sessionKey: MAIN,
      provider: "anthropic",
      model: "sonnet-4.6",
      runId: "r",
    });
    store.endSession(MAIN, true, 1_000);
    expect(looks(store, 12)).toEqual([]);
    expect(store.getNode(MAIN)?.status).toBe("idle");
  });
});

describe("the edges of the graph", () => {
  it("hold a child spawned twice under the same key once, under its newest parent", () => {
    const store = new TopologyStore();
    store.addNode(spawned as never, { requesterSessionKey: MAIN });
    store.addNode(spawned as never, { requesterSessionKey: MAIN });
    expect(store.snapshot().edges).toEqual([{ source: MAIN, target: CHILD }]);
    store.addNode(spawned as never, { requesterSessionKey: "agent:main:tinker:t2" });
    expect(store.snapshot().edges).toEqual([{ source: "agent:main:tinker:t2", target: CHILD }]);
  });

  it("leave with a node the restore drops", () => {
    const store = new TopologyStore();
    store.activateMain({
      sessionKey: MAIN,
      provider: "anthropic",
      model: "sonnet-4.6",
      runId: "r",
    });
    store.addNode(spawned as never, { requesterSessionKey: MAIN });
    const saved: TopologySnapshot = structuredClone(store.snapshot());
    const beat = "agent:main:heartbeat";
    saved.nodes.push({ ...saved.nodes[0], sessionKey: beat });
    saved.edges.push({ source: beat, target: CHILD });
    const restored = new TopologyStore();
    restored.restore(saved);
    expect(restored.snapshot().edges).toEqual([{ source: MAIN, target: CHILD }]);
  });
});
