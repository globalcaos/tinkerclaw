import { describe, it, expect } from "vitest";
import {
  extractLastAssistantText,
  lastAssistantError,
  createProductionOrchestrationRuntime,
  waitForReply,
  type CallGateway,
} from "../orchestration-deps.js";

describe("extractLastAssistantText", () => {
  it("returns the last assistant message's string content", () => {
    expect(
      extractLastAssistantText([
        { role: "user", content: "q" },
        { role: "assistant", content: "first" },
        { role: "assistant", content: "the answer" },
      ]),
    ).toBe("the answer");
  });
  it("joins array-of-blocks content", () => {
    expect(
      extractLastAssistantText([
        { role: "assistant", content: [{ text: "hel" }, { text: "lo" }, { type: "tool" }] },
      ]),
    ).toBe("hello");
  });
  it("returns empty when there is no assistant text", () => {
    expect(extractLastAssistantText([{ role: "user", content: "q" }])).toBe("");
    expect(extractLastAssistantText(undefined)).toBe("");
  });
});

function mockGateway(
  history: unknown,
  opts?: { spawnOk?: boolean; waitStatus?: string; waitStopReason?: string },
): {
  call: CallGateway;
  methods: string[];
} {
  const methods: string[] = [];
  const call = (async (args: { method: string }) => {
    methods.push(args.method);
    if (args.method === "fork.subagents.spawn") {
      return opts?.spawnOk === false
        ? { ok: false, note: "boom" }
        : { ok: true, childSessionKey: "cs", runId: "r1" };
    }
    if (args.method === "agent.wait") {
      return { status: opts?.waitStatus ?? "ok", stopReason: opts?.waitStopReason };
    }
    if (args.method === "chat.history") {
      return { messages: history };
    }
    return {};
  }) as unknown as CallGateway;
  return { call, methods };
}

describe("createProductionOrchestrationRuntime", () => {
  it("agent() spawns via the gateway and returns the final assistant text", async () => {
    const { call, methods } = mockGateway([
      { role: "user", content: "question" },
      { role: "assistant", content: "the answer" },
    ]);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    const out = await rt.agent("question");
    expect(out).toBe("the answer");
    expect(methods).toEqual(["fork.subagents.spawn", "agent.wait", "chat.history"]);
  });

  it("throws when the spawn fails", async () => {
    const { call } = mockGateway([], { spawnOk: false });
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    await expect(rt.agent("q")).rejects.toThrow(/spawn failed/i);
  });

  it("throws on a wait timeout and never reads history", async () => {
    // Since 2c96563f464 (2026-06-05) a timeout throws: an empty string chained into the next agent(prev) would
    // spawn a taskless subagent. This test still expected "" and failed from then on.
    const { call, methods } = mockGateway([{ role: "assistant", content: "x" }], {
      waitStatus: "timeout",
    });
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    await expect(rt.agent("q")).rejects.toThrow(/timed out/);
    expect(methods).toEqual(["fork.subagents.spawn", "agent.wait"]); // never reached chat.history
  });

  it.each(["deepinfra/vendor/model", "openrouter/vendor/model", "qwen", "kimi"])(
    "refuses automated paid fan-out: %s",
    async (model) => {
      const { call, methods } = mockGateway([]);
      const rt = createProductionOrchestrationRuntime({ callGateway: call });
      await expect(rt.agent("q", { model })).rejects.toThrow(/pay-per-token/);
      expect(methods).toEqual([]);
    },
  );

  it("drives parallel() over the real spawn path", async () => {
    const { call } = mockGateway([{ role: "assistant", content: "ok" }]);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    const res = await rt.parallel([() => rt.agent("a"), () => rt.agent("b")]);
    // SS5b: parallel() now returns Settled<T> partials, not raw values.
    expect(res).toEqual([
      { ok: true, value: "ok" },
      { ok: true, value: "ok" },
    ]);
  });

  it("throws a classified 'budget-exceeded' error when the wait reports status:'exhausted'", async () => {
    const { call, methods } = mockGateway([{ role: "assistant", content: "x" }], {
      waitStatus: "exhausted",
    });
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    let caught: unknown;
    try {
      await rt.agent("q");
    } catch (e) {
      caught = e;
    }
    expect((caught as { kind?: string } | undefined)?.kind).toBe("budget-exceeded");
    expect((caught as { recoverable?: boolean } | undefined)?.recoverable).toBe(false);
    expect(methods).toEqual(["fork.subagents.spawn", "agent.wait"]); // never reached chat.history
  });

  it("throws a classified 'budget-exceeded' error when the wait carries stopReason:'budget-exhausted'", async () => {
    const { call } = mockGateway([{ role: "assistant", content: "x" }], {
      waitStatus: "ok",
      waitStopReason: "budget-exhausted",
    });
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    let caught: unknown;
    try {
      await rt.agent("q");
    } catch (e) {
      caught = e;
    }
    expect((caught as { kind?: string } | undefined)?.kind).toBe("budget-exceeded");
  });

  it("leaves the normal 'ok' status path unchanged", async () => {
    const { call, methods } = mockGateway([
      { role: "user", content: "question" },
      { role: "assistant", content: "the answer" },
    ]);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    expect(await rt.agent("question")).toBe("the answer");
    expect(methods).toEqual(["fork.subagents.spawn", "agent.wait", "chat.history"]);
  });
});

// 2026-10-09: a requester at maxChildrenPerAgent active children gets its next spawn REFUSED
// (src/agents/subagent-spawn.ts), not queued; a sibling unit or another fan-out frees a slot soon.
describe("spawn refused for max active children", () => {
  function refusingGateway(refusals: number, message: string) {
    const methods: string[] = [];
    let spawns = 0;
    const call = (async (args: { method: string }) => {
      methods.push(args.method);
      if (args.method === "fork.subagents.spawn") {
        spawns++;
        if (spawns <= refusals) {
          throw new Error(message);
        }
        return { ok: true, childSessionKey: "cs", runId: `r${spawns}` };
      }
      if (args.method === "agent.wait") {
        return { status: "ok" };
      }
      if (args.method === "chat.history") {
        return { messages: [{ role: "assistant", content: "the answer" }] };
      }
      return {};
    }) as unknown as CallGateway;
    return { call, methods, spawns: () => spawns };
  }

  it("waits for a slot and then runs the unit", async () => {
    const g = refusingGateway(
      2,
      "sessions_spawn has reached max active children for this session (10/10)",
    );
    const rt = createProductionOrchestrationRuntime({ callGateway: g.call, spawnRetryDelayMs: 1 });
    expect(await rt.agent("q")).toBe("the answer");
    expect(g.methods).toEqual([
      "fork.subagents.spawn",
      "fork.subagents.spawn",
      "fork.subagents.spawn",
      "agent.wait",
      "chat.history",
    ]);
  });

  it("does not retry any other spawn error", async () => {
    const g = refusingGateway(
      5,
      "sessions_spawn is not allowed at this depth (current depth: 1, max: 1)",
    );
    const rt = createProductionOrchestrationRuntime({ callGateway: g.call, spawnRetryDelayMs: 1 });
    await expect(rt.agent("q")).rejects.toThrow(/depth/);
    expect(g.spawns()).toBe(1);
  });

  it("asks for no slot that would come after the unit's own time", async () => {
    const g = refusingGateway(1, "sessions_spawn has reached max active children");
    const rt = createProductionOrchestrationRuntime({
      callGateway: g.call,
      runTimeoutSeconds: 0.05,
      spawnRetryDelayMs: 100,
    });
    await expect(rt.agent("q")).rejects.toThrow(/max active children/);
    expect(g.spawns()).toBe(1);
  });

  it("passes maxInFlight to the runtime", async () => {
    let now = 0;
    let peak = 0;
    const call = (async (args: { method: string }) => {
      if (args.method === "fork.subagents.spawn") {
        now++;
        peak = Math.max(peak, now);
        return { ok: true, childSessionKey: "cs", runId: "r" };
      }
      if (args.method === "agent.wait") {
        await new Promise((r) => setTimeout(r, 5));
        now--;
        return { status: "ok" };
      }
      if (args.method === "chat.history") {
        return { messages: [{ role: "assistant", content: "x" }] };
      }
      return {};
    }) as unknown as CallGateway;
    const rt = createProductionOrchestrationRuntime({ callGateway: call, maxInFlight: 2 });
    await rt.parallel(["a", "b", "c", "d", "e"].map((x) => () => rt.agent(x)));
    expect(peak).toBeLessThanOrEqual(2);
  });
});

// 2026-10-09: when a Claude seat hits its usage limit, the child's only "reply" is a synthetic error
// message (model "<synthetic>", stopReason "error"). agent.wait still says ok, so the unit returned the
// error text as its answer and 11 J-series analysts were read as finished.
describe("a child that ended in a provider error", () => {
  it("fails the unit instead of returning the error text as the answer", async () => {
    const { call } = mockGateway([
      { role: "user", content: "task" },
      {
        role: "assistant",
        model: "<synthetic>",
        stopReason: "error",
        content: [
          { type: "text", text: "You've hit your weekly limit · resets 8am (Europe/Madrid)" },
        ],
      },
    ]);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    await expect(rt.agent("task")).rejects.toThrow(/weekly limit/);
  });

  it.each([
    ["ends with a tool call", [{ role: "assistant", content: [{ type: "tool_use" }] }]],
    ["ends with an empty text", [{ role: "assistant", content: " \n" }]],
    ["never answered", [{ role: "user", content: "task" }]],
  ])("fails the unit when the child %s: an empty text is no answer", async (_what, history) => {
    const { call } = mockGateway(history);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    await expect(rt.agent("task")).rejects.toThrow(/without an answer/);
  });

  it("still returns a normal answer", async () => {
    const { call } = mockGateway([
      { role: "assistant", model: "claude-opus-5-5", stopReason: "stop", content: "the answer" },
    ]);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    expect(await rt.agent("task")).toBe("the answer");
  });
});

describe("a child whose last message is the bridge's error envelope (2026-12-21)", () => {
  it("is an error, and an answer that quotes the marker is not", () => {
    const envelope = '__ERR_ENV__:{"kind":"error","headline":"Turn cut"}';
    const message = (text: string) => [
      {
        role: "assistant",
        stopReason: "stop",
        model: "claude-opus-5-5",
        content: [{ type: "text", text }],
      },
    ];
    expect(lastAssistantError(message(envelope))).toBe(envelope);
    expect(lastAssistantError(message(`Half of it is done.${envelope}`))).toContain("Turn cut");
    expect(lastAssistantError(message(`I found ${envelope} in the log`))).toBe("");
  });
});

describe("a fan-out launched from a chat (2026-11-25: a chat shows every child it set running)", () => {
  function spawnParamsOf(chatSessionKey?: string) {
    const spawns: Array<Record<string, unknown>> = [];
    const call = (async (args: { method: string; params?: Record<string, unknown> }) => {
      if (args.method === "fork.subagents.spawn") {
        spawns.push(args.params ?? {});
        return { ok: true, childSessionKey: "cs", runId: "r1" };
      }
      if (args.method === "agent.wait") {
        return { status: "ok" };
      }
      if (args.method === "chat.history") {
        return { messages: [{ role: "assistant", content: "x" }] };
      }
      return {};
    }) as unknown as CallGateway;
    return { spawns, call, chatSessionKey };
  }

  it("spawns every unit with the launching chat as chatSessionKey and the requester unchanged", async () => {
    const t = spawnParamsOf();
    const rt = createProductionOrchestrationRuntime({
      callGateway: t.call,
      parentSessionKey: "agent:main:orchestrator",
      chatSessionKey: "agent:main:tinker:t1",
    });
    await rt.parallel([() => rt.agent("a"), () => rt.agent("b")]);
    expect(t.spawns).toHaveLength(2);
    for (const p of t.spawns) {
      expect(p.parentSessionKey).toBe("agent:main:orchestrator");
      expect(p.chatSessionKey).toBe("agent:main:tinker:t1");
    }
  });

  it("sends no chatSessionKey when the fan-out names no chat", async () => {
    const t = spawnParamsOf();
    const rt = createProductionOrchestrationRuntime({ callGateway: t.call });
    await rt.agent("a");
    expect(t.spawns[0]).not.toHaveProperty("chatSessionKey");
  });
});

describe("the reply of a child that was spawned before", () => {
  const CHILD = { runId: "r1", childSessionKey: "cs" };
  const ANSWER = [{ role: "assistant", stopReason: "stop", content: "the answer" }];
  /** The gateway's answers to each method, one after the other; the last one stays. An error is thrown. */
  const gateway = (waits: unknown[], histories: unknown[] = [ANSWER]) => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const next = (list: unknown[]) => (list.length > 1 ? list.shift() : list[0]);
    const call = (async ({ method, params }: { method: string; params?: unknown }) => {
      calls.push({ method, params });
      const answer = next(method === "agent.wait" ? waits : histories);
      if (answer instanceof Error) {
        throw answer;
      }
      return method === "agent.wait" ? answer : { messages: answer };
    }) as unknown as CallGateway;
    return { call, calls };
  };

  it("is the last text of the child", async () => {
    const { call, calls } = gateway([{ status: "ok" }]);
    expect(await waitForReply(call, CHILD, 60_000)).toBe("the answer");
    expect(calls).toEqual([
      { method: "agent.wait", params: { runId: "r1", timeoutMs: expect.any(Number) } },
      { method: "chat.history", params: { sessionKey: "cs", limit: 30 } },
    ]);
  });

  it.each([
    ["the connection breaks", new Error("gateway closed (1006)")],
    ["the gateway only says that the run goes on", { status: "timeout" }],
    ["the child waits for agents of its own", { status: "ok", yielded: true, endedAt: 1 }],
  ])("is waited for when %s", async (_what, first) => {
    const { call, calls } = gateway([first, { status: "ok" }]);
    expect(await waitForReply(call, CHILD, 60_000, 1)).toBe("the answer");
    expect(calls.map(({ method }) => method)).toEqual(["agent.wait", "agent.wait", "chat.history"]);
  });

  const READING = {
    role: "assistant",
    stopReason: "toolUse",
    content: [{ type: "text", text: "I read the notes first." }, { type: "toolCall" }],
  };

  it.each([
    ["nothing", []],
    ["a remark beside a tool call", [READING, { role: "toolResult", content: "notes" }]],
  ])("is waited for when the history still ends with %s", async (_what, before) => {
    const { call } = gateway(
      [{ status: "ok" }],
      [[{ role: "user", content: "task" }, ...before], ANSWER],
    );
    expect(await waitForReply(call, CHILD, 60_000)).toBe("the answer");
  });

  it("is looked for again when a look at the history fails, but not for ever", async () => {
    const busy = new Error("gateway timeout after 10000ms");
    const once = gateway([{ status: "ok" }], [busy, ANSWER]);
    expect(await waitForReply(once.call, CHILD, 60_000, 1)).toBe("the answer");
    expect(once.calls.map(({ method }) => method)).toEqual([
      "agent.wait",
      "chat.history",
      "chat.history",
    ]);
    const always = gateway([{ status: "ok" }], [busy]);
    await expect(waitForReply(always.call, CHILD, 60_000, 1)).rejects.toThrow("gateway timeout");
  });

  it("does not come from a run that a limit cut off, though the gateway calls it ok", async () => {
    const half = [READING, { role: "assistant", stopReason: "aborted", content: "The notes s" }];
    const { call } = gateway([{ status: "ok", stopReason: "toolUse" }], [half]);
    await expect(waitForReply(call, CHILD, 60_000)).rejects.toThrow(/cut off/);
  });

  it("is no remark beside a tool call, for a unit of a fan-out either", async () => {
    const { call } = mockGateway([READING, { role: "toolResult", content: "notes" }]);
    const rt = createProductionOrchestrationRuntime({ callGateway: call });
    await expect(rt.agent("q")).rejects.toThrow(/without an answer/);
  });

  it.each([
    ["the run failed", { status: "error", error: "no such model" }, /no such model/],
    ["the run was cut off", { status: "timeout", endedAt: 1 }, /cut off/],
  ])("does not come when %s", async (_what, wait, reason) => {
    await expect(waitForReply(gateway([wait]).call, CHILD, 60_000)).rejects.toThrow(reason);
  });

  it("does not come when the time is over, and the reason is named", async () => {
    const { call } = gateway([new Error("gateway closed (1006)")]);
    await expect(waitForReply(call, CHILD, 30, 1)).rejects.toThrow(
      /no answer within .*gateway closed \(1006\)/,
    );
  });
});
