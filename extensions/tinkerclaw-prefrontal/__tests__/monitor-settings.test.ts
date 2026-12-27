import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrefrontalConfig, PrefrontalTreeResponse } from "../prefrontal-types.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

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
  await plugin.fire("gateway_stop");
  vi.useRealTimers();
});

const TAB = "agent:main:tinker:a";
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const settings = () => plugin.call<PrefrontalConfig>("prefrontal.config");
const spawn = (runId: string) =>
  plugin.fire(
    "subagent_spawned",
    { runId, childSessionKey: `agent:main:subagent:${runId}`, agentId: "main", label: runId },
    { requesterSessionKey: "agent:main:main" },
  );
const close = (runId: string) =>
  plugin.fire("agent_end", { success: true }, { sessionKey: `agent:main:subagent:${runId}` });

describe("monitor settings", () => {
  it("come from the documented keys at the top level of the plugin's config", async () => {
    plugin = registerPlugin({
      config: { monitorIntervalMs: 5000, staleThresholdMs: 30_000, model: "test/planner" },
    });
    expect(await settings()).toMatchObject({
      monitorIntervalMs: 5000,
      staleThresholdMs: 30_000,
      model: "test/planner",
      guardianStaleThresholdMs: 300_000,
    });
  });

  it("a nested prefrontal object, as in older set-ups, wins", async () => {
    plugin = registerPlugin({
      config: {
        monitorIntervalMs: 5000,
        autoRoute: false,
        prefrontal: { monitorIntervalMs: 7000 },
      },
    });
    expect(await settings()).toMatchObject({ monitorIntervalMs: 7000, autoRoute: false });
  });

  it("unusable values are ignored and other keys are not taken over", async () => {
    plugin = registerPlugin({
      config: {
        monitorIntervalMs: 0,
        staleThresholdMs: -1,
        maxConcurrentWorkers: "12",
        model: null,
        featureFlags: { corfTrigger: true },
        prefrontal: { monitorIntervalMs: Infinity, staleThresholdMs: 1e12, somethingElse: 1 },
      },
    });
    const config = await settings();
    expect(config).toMatchObject({
      monitorIntervalMs: 120_000,
      staleThresholdMs: 180_000,
      maxConcurrentWorkers: 8,
      model: "claude-code/claude-opus-5-5",
    });
    expect(config).not.toHaveProperty("featureFlags");
    expect(config).not.toHaveProperty("somethingElse");
  });

  it("take effect: the monitor ticks and marks a silent agent at the set times", async () => {
    plugin = registerPlugin({
      config: { monitorIntervalMs: 5000, staleThresholdMs: 30_000 },
      timers: true,
    });
    await spawn("silent");
    await seconds(20);
    expect(plugin.trees.at(-1)?.root?.children[0]?.status).toBe("running");
    await seconds(20);
    expect(plugin.trees.at(-1)?.root?.children[0]?.status).toBe("stalled");
    await close("silent");
    await seconds(130); // an ended run leaves the shared map after two minutes
    expect(plugin.trees.at(-1)).toEqual({ active: false, root: null });
  });

  it("a later registration brings its settings along", async () => {
    plugin = registerPlugin({ config: { model: "test/first" } });
    await plugin.fire("gateway_stop");
    plugin = registerPlugin({ config: { model: "test/second" } });
    await spawn("child");
    expect(plugin.trees.at(-1)?.root?.model).toBe("test/second");
    await close("child");
    vi.setSystemTime(Date.now() + 130_000);
    await plugin.fire("llm_input", { provider: "test", model: "m" }, { sessionKey: TAB });
    await plugin.fire("agent_end", { success: true }, { sessionKey: TAB });
    await seconds(5);
    expect(plugin.trees.at(-1)).toEqual({ active: false, root: null });
  });

  it("a short interval does not repeat an unchanged tree, to the clients or in the log", async () => {
    plugin = registerPlugin({ config: { prefrontal: { monitorIntervalMs: 2000 } }, timers: true });
    await plugin.fire(
      "llm_input",
      { provider: "test", model: "m", runId: "r1" },
      { sessionKey: TAB, runId: "r1" },
    );
    await seconds(120);
    expect(plugin.trees).toHaveLength(1);
    expect(plugin.logs.filter((l) => l.includes("Tree active"))).toHaveLength(1);
    // the tree a client asks for is still the current one
    expect(await plugin.call<PrefrontalTreeResponse>("prefrontal.tree")).toMatchObject({
      active: true,
    });
    await plugin.fire(
      "agent_end",
      { success: true, runId: "r1" },
      { sessionKey: TAB, runId: "r1" },
    );
    await seconds(10);
    expect(plugin.trees.map((t) => t.root?.status)).toEqual(["planning", "completed", undefined]);
  });
});
