import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrefrontalTreeResponse } from "../prefrontal-types.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

// Whose subagents the live call tree shows, and which of them are checked for stalls.

let temp: ReturnType<typeof useTempHome>;
let plugin: ReturnType<typeof registerPlugin>;
const spawned: string[] = [];

beforeAll(() => {
  temp = useTempHome();
});
afterAll(() => temp.restore());
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  for (const run of spawned.splice(0)) {
    await end(run);
  }
  await seconds(130); // an ended run leaves the shared map two minutes later, when the tree is built again
  await end("nobody");
  await plugin.fire("gateway_stop");
  vi.useRealTimers();
});

const TAB_A = "agent:main:tinker:a";
const TAB_B = "agent:main:tinker:b";
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const childOf = (run: string) => `agent:main:subagent:${run}`;
const spawn = async (run: string, requesterSessionKey: string) => {
  spawned.push(run);
  await plugin.fire(
    "subagent_spawned",
    { runId: run, childSessionKey: childOf(run), agentId: "main", label: run },
    { requesterSessionKey },
  );
};
const end = (run: string) =>
  plugin.fire("subagent_ended", { targetSessionKey: childOf(run), outcome: "ok" });
const children = async () => {
  const tree = await plugin.call<PrefrontalTreeResponse>("prefrontal.tree");
  return tree.root?.children.map((c) => `${c.runId} ${c.status}`) ?? [];
};

describe("the tree of one chat", () => {
  const treeOf = (session: string) =>
    plugin.get<PrefrontalTreeResponse>(
      `/api/prefrontal/tree?session=${encodeURIComponent(session)}`,
    );
  const names = (tree: PrefrontalTreeResponse) =>
    tree.root?.children.map((c) => `${c.runId} ${c.status}`) ?? [];

  it("holds its own subagents with what is known of them, and none of another chat", async () => {
    plugin = registerPlugin({ config: { monitorIntervalMs: 5000, staleThresholdMs: 30_000 } });
    await spawn("a4", TAB_A);
    await plugin.fire(
      "before_tool_call",
      { toolName: "read", params: {} },
      { sessionKey: childOf("a4") },
    );
    await seconds(40);
    await spawn("b4", TAB_B);
    const a = await treeOf(TAB_A);
    expect(a).toMatchObject({ active: true, sessionFilter: TAB_A });
    expect(names(a)).toEqual(["a4 stalled"]);
    expect(a.root?.children[0].toolCalls).toBe(1);
    expect(names(await treeOf(TAB_B))).toEqual(["b4 running"]);
    expect(await children()).toEqual(["a4 stalled", "b4 running"]);
  });

  it("holds the agents that a subagent spawned, when asked for that subagent", async () => {
    plugin = registerPlugin();
    await spawn("a5", TAB_A);
    await spawn("deep", childOf("a5"));
    expect(names(await treeOf(TAB_A))).toEqual(["a5 running"]);
    expect(names(await treeOf(childOf("a5")))).toEqual(["deep running"]);
  });

  it("shows its running turn, also while another chat's turn is newer, and is empty for a quiet chat", async () => {
    plugin = registerPlugin();
    for (const [sessionKey, model] of [
      [TAB_A, "model-a"],
      [TAB_B, "model-b"],
    ]) {
      await plugin.fire(
        "llm_input",
        { provider: "test", model, runId: model },
        { sessionKey, runId: model },
      );
    }
    expect(await treeOf(TAB_A)).toMatchObject({ active: true, root: { model: "model-a" } });
    expect(await treeOf(TAB_B)).toMatchObject({ active: true, root: { model: "model-b" } });
    expect(await treeOf("agent:main:tinker:quiet")).toEqual({
      active: false,
      root: null,
      sessionFilter: "agent:main:tinker:quiet",
    });
  });
});

describe("live call tree", () => {
  it("shows the subagents of every chat, whichever spawned first", async () => {
    plugin = registerPlugin();
    await spawn("a1", TAB_A);
    await spawn("b1", TAB_B);
    await spawn("m1", "agent:main:mail:direct:x");
    expect(await children()).toEqual(["a1 running", "b1 running", "m1 running"]);
  });

  it("keeps the second chat's subagent when the first chat's has ended and gone", async () => {
    plugin = registerPlugin({ config: { monitorIntervalMs: 5000 }, timers: true });
    await spawn("a2", TAB_A);
    await spawn("b2", TAB_B);
    await end("a2");
    expect(await children()).toEqual(["b2 running", "a2 completed"]);
    await seconds(130);
    expect(await children()).toEqual(["b2 running"]);
  });

  it("reports a silent subagent of any chat as stalled", async () => {
    plugin = registerPlugin({
      config: { monitorIntervalMs: 5000, staleThresholdMs: 30_000 },
      timers: true,
    });
    await spawn("a3", TAB_A);
    await spawn("b3", TAB_B);
    await seconds(25);
    await plugin.fire("llm_output", {}, { sessionKey: childOf("a3") });
    await seconds(15);
    expect(await children()).toEqual(["a3 running", "b3 stalled"]);
    expect(plugin.logs).toContain("warn [prefrontal] Stalled agents detected: b3");
  });

  it("does not list a subagent's own subagent, neither beside its parent nor after it", async () => {
    plugin = registerPlugin({
      config: { monitorIntervalMs: 5000, staleThresholdMs: 30_000 },
      timers: true,
    });
    await spawn("b4", TAB_B);
    await spawn("b4-helper", childOf("b4"));
    expect(await children()).toEqual(["b4 running"]);
    // The parent ended and its run has left the map; its helper goes on, silent for longer than the limit.
    await end("b4");
    await seconds(130);
    expect(await children()).toEqual([]);
    expect(plugin.logs.filter((line) => line.includes("Stalled agents"))).toEqual([]);
  });

  // The last one: a recovered run has no session key, so nothing here can end it.
  it("shows the runs found in the recovery file, next to those of other chats", async () => {
    const dir = path.join(temp.home, "workspace", "state", "prefrontal");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "recovery.json"),
      JSON.stringify({
        timestamp: "2026-12-17T10:00:00.000Z",
        prefrontalSessionKey: TAB_A,
        activeSubagents: [
          { runId: "r5", childSessionKey: "", task: "sort", model: "test/m", status: "running" },
        ],
        pendingTasks: [],
        originalPrompt: "",
      }),
    );
    plugin = registerPlugin();
    await plugin.fire("gateway_start");
    await spawn("b5", TAB_B);
    expect(await children()).toEqual(["r5 running", "b5 running"]);
  });
});
