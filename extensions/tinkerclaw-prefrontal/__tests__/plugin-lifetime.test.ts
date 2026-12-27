import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrefrontalTreeResponse } from "../prefrontal-types.js";
import type { TopologySnapshot } from "../topology.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

// The gateway registers the plugin more than once per process, runs the hooks of one registration and answers the methods
// of another. What the plugin tracks is one state, and a stop ends all that was started.

let temp: ReturnType<typeof useTempHome>;
let plugin: ReturnType<typeof registerPlugin>;

beforeAll(() => {
  temp = useTempHome();
});
afterAll(() => temp.restore());
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  await plugin.fire("gateway_stop").catch(() => {});
  vi.useRealTimers();
});

const TAB = "agent:main:tinker:a";
const CHILD = "agent:main:subagent:c";
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const start = (sessionKey: string, runId: string) =>
  plugin.fire("llm_input", { provider: "test", model: "m", runId }, { sessionKey, runId });
const end = (sessionKey: string, runId: string) =>
  plugin.fire("agent_end", { success: true, runId }, { sessionKey, runId });
const spawn = (runId: string) =>
  plugin.fire(
    "subagent_spawned",
    { runId, childSessionKey: CHILD, agentId: "main", label: "the child" },
    { requesterSessionKey: TAB },
  );

describe("several registrations in one process", () => {
  it("see the same agents, whichever of them runs the hooks", async () => {
    const answering = registerPlugin();
    plugin = registerPlugin();
    await start(TAB, "a1");
    await spawn("c1");
    await plugin.fire("before_tool_call", { toolName: "read", params: {} }, { sessionKey: CHILD });
    const { nodes } = await answering.call<TopologySnapshot>("prefrontal.topology");
    expect(nodes.map((n) => n.sessionKey)).toEqual([TAB, CHILD]);
    expect(await answering.call("prefrontal.status")).toMatchObject({ nodeCount: 2 });
    await end(CHILD, "c1");
    await plugin.fire("subagent_ended", { targetSessionKey: CHILD, outcome: "ok" });
  });

  it("run one set of polls, and the last one's stop ends it", async () => {
    registerPlugin({ timers: true });
    await seconds(3);
    const one = vi.getTimerCount();
    expect(one).toBeGreaterThan(0);
    plugin = registerPlugin({ timers: true });
    await seconds(3);
    expect(vi.getTimerCount()).toBe(one);
    await plugin.fire("gateway_stop");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a gateway that stops", () => {
  it("within two seconds of its start starts no poll afterwards", async () => {
    plugin = registerPlugin({ timers: true });
    await seconds(1);
    await plugin.fire("gateway_stop");
    await seconds(10);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends its polls also when the state cannot be saved", async () => {
    const file = path.join(temp.home, "a-file");
    writeFileSync(file, "");
    plugin = registerPlugin({
      config: { persistPath: path.join(file, "state.json") },
      timers: true,
    });
    await seconds(3);
    await start(TAB, "a1");
    await expect(plugin.fire("gateway_stop")).rejects.toThrow("ENOTDIR");
    expect(vi.getTimerCount()).toBe(0);
  });
});

const children = async () =>
  (await plugin.call<PrefrontalTreeResponse>("prefrontal.tree")).root?.children.map((c) => [
    c.label,
    c.status,
  ]) ?? [];

describe("a gateway that starts again in the same process", () => {
  // The plugin is not registered again: the loader answers the second start from its cache.
  const restart = async () => {
    await plugin.fire("gateway_stop");
    await plugin.fire("gateway_start");
    await seconds(3);
  };

  it("has one set of polls, not two and not none", async () => {
    plugin = registerPlugin({ timers: true });
    await seconds(3);
    const one = vi.getTimerCount();
    await plugin.fire("gateway_start");
    await seconds(3);
    expect(vi.getTimerCount()).toBe(one);
    await restart();
    expect(vi.getTimerCount()).toBe(one);
  });

  it("says which agent is stuck, and drops one that ended from the tree", async () => {
    plugin = registerPlugin({ timers: true });
    await restart();
    await start(TAB, "a1");
    await spawn("c1");
    await start(CHILD, "c1");
    await seconds(120);
    expect(plugin.updates.join("\n")).toContain("**the child** appears stuck");
    await end(CHILD, "c1");
    await seconds(240);
    expect(await children()).toEqual([]);
  });

  it("starts no poll for a registration that had none", async () => {
    plugin = registerPlugin();
    await restart();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("an ended agent that is given new work", () => {
  it("is back in the tree, also after its row was dropped", async () => {
    plugin = registerPlugin({ timers: true });
    await start(TAB, "a1");
    await spawn("c1");
    await end(CHILD, "c1");
    await seconds(240);
    expect(await children()).toEqual([]);
    // A steer starts the next turn on the same session, without a new spawn.
    await start(CHILD, "c2");
    expect(await children()).toEqual([["the child", "running"]]);
    await end(CHILD, "c2");
    expect(await children()).toEqual([["the child", "completed"]]);
    await seconds(240);
    expect(await children()).toEqual([]);
  });
});
