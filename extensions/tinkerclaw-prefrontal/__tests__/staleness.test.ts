import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopologySnapshot } from "../topology.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

// The default threshold: an agent is stuck when nothing happened in it for 60 seconds.

let temp: ReturnType<typeof useTempHome>;
let plugin: ReturnType<typeof registerPlugin>;

beforeAll(() => {
  temp = useTempHome();
});
afterAll(() => temp.restore());
beforeEach(() => {
  vi.useFakeTimers();
  plugin = registerPlugin({ timers: true });
});
afterEach(async () => {
  await plugin.fire("gateway_stop");
  vi.useRealTimers();
});

const TAB = "agent:main:tinker:a";
const CHILD = "agent:main:subagent:c";

const start = (sessionKey: string) =>
  plugin.fire("llm_input", { provider: "test", model: "m", runId: sessionKey }, { sessionKey });
const tool = (sessionKey: string) =>
  plugin.fire("after_tool_call", { toolName: "read" }, { sessionKey });
const end = (sessionKey: string) => plugin.fire("agent_end", { success: true }, { sessionKey });
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const status = async (sessionKey: string) => {
  const { nodes } = await plugin.call<TopologySnapshot>("prefrontal.topology");
  return nodes.find((n) => n.sessionKey === sessionKey)?.status;
};
const stuckNotes = () => plugin.updates.filter((u) => u.includes("appears stuck"));

describe("stuck agents", () => {
  it("a finished turn stays idle and nobody is told it is stuck", async () => {
    await start(TAB);
    await end(TAB);
    await seconds(600);
    expect(await status(TAB)).toBe("idle");
    expect(stuckNotes()).toEqual([]);
  });

  it("a running turn is stuck once the threshold has passed, not before", async () => {
    await start(TAB);
    await seconds(58);
    expect(await status(TAB)).toBe("working");
    await seconds(20);
    expect(await status(TAB)).toBe("stuck");
    await seconds(300);
    expect(stuckNotes()).toHaveLength(1);
  });

  it("goes back to working when something happens, and to idle when it ends", async () => {
    await start(TAB);
    await seconds(90);
    await tool(TAB);
    await seconds(20);
    expect(await status(TAB)).toBe("working");
    await seconds(90);
    expect(await status(TAB)).toBe("stuck");
    await end(TAB);
    await seconds(90);
    expect(await status(TAB)).toBe("idle");
  });

  it("a parent that waits is not stuck: the agent below it is checked instead", async () => {
    await start(TAB);
    await plugin.fire(
      "subagent_spawned",
      { runId: "r-child", childSessionKey: CHILD, agentId: "main", label: "child" },
      { requesterSessionKey: TAB },
    );
    await start(CHILD);
    for (let i = 0; i < 6; i++) {
      await seconds(40);
      await tool(CHILD);
    }
    expect([await status(TAB), await status(CHILD)]).toEqual(["working", "working"]);
    await seconds(90);
    expect([await status(TAB), await status(CHILD)]).toEqual(["working", "stuck"]);
  });

  it("a parent gets the whole threshold again when the agent below it ends", async () => {
    await start(TAB);
    await plugin.fire(
      "subagent_spawned",
      { runId: "r-child", childSessionKey: CHILD, agentId: "main", label: "child" },
      { requesterSessionKey: TAB },
    );
    await start(CHILD);
    await seconds(50);
    await tool(CHILD);
    await seconds(50);
    await end(CHILD);
    await seconds(10);
    await plugin.fire("subagent_ended", { targetSessionKey: CHILD, outcome: "ok" });
    await seconds(50);
    expect(await status(TAB)).toBe("working");
    await seconds(40);
    expect(await status(TAB)).toBe("stuck");
  });

  it("a turn the restart cut off is idle until its next LLM call", async () => {
    await start(TAB);
    await plugin.fire("gateway_stop");
    await seconds(3600);
    plugin = registerPlugin({ timers: true });
    await plugin.fire("gateway_start");
    await seconds(300);
    expect(await status(TAB)).toBe("idle");
    expect(stuckNotes()).toEqual([]);
    await start(TAB);
    await seconds(20);
    expect(await status(TAB)).toBe("working");
  });
});
