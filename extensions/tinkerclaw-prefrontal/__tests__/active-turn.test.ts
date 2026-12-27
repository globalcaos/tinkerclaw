import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrefrontalTreeResponse } from "../prefrontal-types.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

// The tree's root while no subagent is tracked: the turn of a chat that is running, or ended a moment ago.

let temp: ReturnType<typeof useTempHome>;
let plugin: ReturnType<typeof registerPlugin>;

beforeAll(() => {
  temp = useTempHome();
});
afterAll(() => temp.restore());
beforeEach(() => {
  vi.useFakeTimers();
  plugin = registerPlugin({ config: { prefrontal: { monitorIntervalMs: 1000 } }, timers: true });
});
afterEach(async () => {
  await plugin.fire("gateway_stop");
  vi.useRealTimers();
});

const TAB_A = "agent:main:tinker:a";
const TAB_B = "agent:main:tinker:b";
const CHILD = "agent:main:subagent:c";

const start = (sessionKey: string, runId: string, model: string) =>
  plugin.fire("llm_input", { provider: "test", model, runId }, { sessionKey, runId });
const output = (sessionKey: string, runId: string) =>
  plugin.fire("llm_output", { runId }, { sessionKey, runId });
const end = (sessionKey: string, runId: string) =>
  plugin.fire("agent_end", { success: true, runId }, { sessionKey, runId });
const tree = () => plugin.call<PrefrontalTreeResponse>("prefrontal.tree");
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);

describe("the running turn at the root of the tree", () => {
  it("shows a turn as completed for a moment, then nothing", async () => {
    await start(TAB_A, "a1", "model-a");
    expect(await tree()).toMatchObject({ active: true, root: { model: "model-a" } });
    await end(TAB_A, "a1");
    expect((await tree()).root?.status).toBe("completed");
    await seconds(5);
    expect(await tree()).toEqual({ active: false, root: null });
  });

  it("keeps the next turn of the same chat when it starts right after", async () => {
    await start(TAB_A, "a1", "model-a");
    await end(TAB_A, "a1");
    await seconds(2);
    await start(TAB_A, "a2", "model-a");
    await seconds(10);
    expect(await tree()).toMatchObject({ active: true, root: { status: "planning" } });
  });

  it("is not ended by an older turn of the same chat that reports late", async () => {
    await start(TAB_A, "a1", "model-a");
    await start(TAB_A, "a2", "model-a");
    await end(TAB_A, "a1");
    await seconds(10);
    expect(await tree()).toMatchObject({ active: true, root: { status: "planning" } });
  });

  it.each([
    ["the older", TAB_A, "a1", "model-b"],
    ["the newer", TAB_B, "b1", "model-a"],
  ])("keeps the other chat when %s one ends", async (_which, ended, runId, left) => {
    await start(TAB_A, "a1", "model-a");
    await start(TAB_B, "b1", "model-b");
    await end(ended, runId);
    expect(await tree()).toMatchObject({ active: true, root: { model: left, status: "planning" } });
    await seconds(10);
    expect(await tree()).toMatchObject({ active: true, root: { model: left, status: "planning" } });
  });

  it("does not come back when the runner reports the output after the end", async () => {
    await start(TAB_A, "a1", "model-a");
    await end(TAB_A, "a1");
    await output(TAB_A, "a1");
    await seconds(3.5); // the plugin's tick has rebuilt the tree by now
    expect((await tree()).root?.status).toBe("completed");
  });

  it("a subagent's turn neither takes nor clears it", async () => {
    await start(TAB_A, "a1", "model-a");
    // a child this process did not see being spawned, so that only its key tells it apart
    await start(CHILD, "c1", "model-child");
    expect((await tree()).root?.model).toBe("model-a");
    await output(CHILD, "c1");
    await end(CHILD, "c1");
    expect((await tree()).root).toMatchObject({ model: "model-a", status: "planning" });
    await seconds(10);
    expect(await tree()).toMatchObject({ active: true, root: { model: "model-a" } });
  });

  it("is still there once a tracked child has ended and left the tree", async () => {
    await start(TAB_A, "a1", "model-a");
    const child = "agent:helper:acp:c";
    await plugin.fire(
      "subagent_spawned",
      { runId: "c1", childSessionKey: child, agentId: "helper", label: "child" },
      { requesterSessionKey: TAB_A },
    );
    await start(child, "c1", "model-child");
    await end(child, "c1");
    await plugin.fire("subagent_ended", { targetSessionKey: child, outcome: "ok" });
    await seconds(130);
    expect(await tree()).toMatchObject({ active: true, root: { model: "model-a" } });
  });

  it("is given up when its run went silent for an hour, not while it calls tools", async () => {
    await start(TAB_A, "a1", "model-a");
    await seconds(59 * 60);
    await plugin.fire("after_tool_call", { toolName: "read" }, { sessionKey: TAB_A });
    await seconds(59 * 60);
    expect((await tree()).active).toBe(true);
    await seconds(2 * 60);
    expect((await tree()).active).toBe(false);
  });

  it("leaves no timer behind when the gateway stops", async () => {
    await start(TAB_A, "a1", "model-a");
    await end(TAB_A, "a1");
    await seconds(3);
    await plugin.fire("gateway_stop");
    expect(vi.getTimerCount()).toBe(0);
  });
});
