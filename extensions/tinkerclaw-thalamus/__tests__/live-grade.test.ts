import { describe, expect, it } from "vitest";
import { aggregate, type OutcomeFact } from "../../../src/shared/thalamus-learning.js";
import {
  createLiveGrader,
  finalTextOf,
  gradeEnd,
  ownerRepeat,
  overlap,
} from "../src/live-grade.js";
import { runTutorLadder } from "../src/tutor.js";

// Live grading (2026-12-11): the audit found 491 failed GPT turns that the store scored `done`. These pin the rules.

const trustAll = {
  text: new Set(["openai-codex@agent:main:tinker:mxaz7y75"]),
  tools: new Set(["openai-codex@agent:main:tinker:mxaz7y75"]),
};
const end = (over: Partial<Parameters<typeof gradeEnd>[0]> = {}) => ({
  runId: "r1",
  sessionKey: "agent:main:tinker:mxaz7y75",
  ended: "end" as const,
  models: ["openai-codex/gpt-6.2-sol"],
  finalText: "Here is the report.",
  toolCalls: 3,
  ...over,
});

describe("gradeEnd", () => {
  it("an empty final answer fails once the family is known to send text", () => {
    expect(gradeEnd(end({ finalText: "" }), trustAll)).toEqual({
      outcome: "retry",
      reason: "empty-final",
    });
  });
  it("an empty final answer is not graded for a family never seen sending text (the Claude bridge)", () => {
    expect(
      gradeEnd(end({ finalText: "", models: ["claude-code/claude-opus-5-5"] }), trustAll),
    ).toBeNull();
  });
  it("a run that ended on an error fails", () => {
    expect(gradeEnd(end({ ended: "error" }), trustAll)?.reason).toBe("ended-on-error");
  });
  it("a claim of live work with no tool call fails", () => {
    expect(
      gradeEnd(
        end({ finalText: "The new controls are now live on the page.", toolCalls: 0 }),
        trustAll,
      )?.reason,
    ).toBe("claim-without-tool-call");
  });
  it("a sentence about later is not a claim", () => {
    const grade = (finalText: string) => gradeEnd(end({ finalText, toolCalls: 0 }), trustAll);
    expect(grade("Wait until the release is deployed before you open the app.")).toBeNull();
    expect(grade("Once it is live, tell the team. Ask me if you need the steps.")).toBeNull();
    expect(grade("Ask me when you need the steps. The page is live.")?.reason).toBe(
      "claim-without-tool-call",
    );
  });
  it("the same claim after tool calls passes", () => {
    expect(
      gradeEnd(end({ finalText: "The new controls are now live.", toolCalls: 4 }), trustAll),
    ).toBeNull();
  });
  it("a plain answer passes", () => {
    expect(gradeEnd(end(), trustAll)).toBeNull();
  });
});

describe("ownerRepeat", () => {
  const read = { classes: [], corrective: false, named: [], ambiguous: false };
  it("the owner's complaints count", () => {
    expect(ownerRepeat("the title still says the old name", read, undefined, 0)).toBe(
      "owner-says-still-wrong",
    );
    expect(ownerRepeat("I still cannot hear anything", read, undefined, 0)).toBe(
      "owner-says-still-wrong",
    );
    expect(ownerRepeat("I got no reply", read, undefined, 0)).toBe("owner-says-still-wrong");
  });
  it("the same order sent again within two hours counts", () => {
    const prev = { words: "update every row of the price table and its totals", ts: 0 };
    expect(
      ownerRepeat("update every row of the price table and its totals", read, prev, 9 * 60_000),
    ).toBe("owner-sent-same-order");
    expect(
      ownerRepeat(
        "update every row of the price table and its totals",
        read,
        prev,
        3 * 60 * 60_000,
      ),
    ).toBeNull();
  });
  it("the same words about another number are another order", () => {
    const order = (n: number) => `update every row of price table ${n} and its totals`;
    expect(ownerRepeat(order(7), read, { words: order(4), ts: 0 }, 1000)).toBeNull();
    expect(ownerRepeat(order(4), read, { words: order(4), ts: 0 }, 1000)).toBe(
      "owner-sent-same-order",
    );
  });
  it("a correction class from the reader counts", () => {
    expect(ownerRepeat("keep going", { ...read, classes: ["keep_going"] }, undefined, 0)).toBe(
      "owner-correction:keep_going",
    );
  });
  it("a weak cue the reader could not place does not: it may as well be praise", () => {
    const cue = { ...read, ambiguous: true };
    expect(
      ownerRepeat("It works now, keep going with the next page", cue, undefined, 0),
    ).toBeNull();
  });
  it("a new, different order does not", () => {
    expect(
      ownerRepeat("now add the export button", read, { words: "rename the project", ts: 0 }, 1000),
    ).toBeNull();
    expect(overlap("a b c", "")).toBe(0);
  });
});

describe("createLiveGrader", () => {
  const make = () => {
    const marks: Array<[string, string]> = [];
    const lines: string[] = [];
    let t = 0;
    const g = createLiveGrader({
      modelsOf: () => ["openai-codex/gpt-6.2-sol"],
      mark: (runId, o) => (marks.push([runId, o]), 2),
      log: (l) => lines.push(l),
      now: () => t,
      later: (fn) => fn(),
    });
    return { g, marks, lines, tick: (ms: number) => (t += ms) };
  };
  it("learns that a family sends text, then fails its empty run and logs it", () => {
    const { g, marks, lines } = make();
    g.onAssistantText("r0", "hello");
    g.onEnd("r0", "agent:main:tinker:a", "end");
    g.onToolStart("r1");
    g.onEnd("r1", "agent:main:tinker:a", "end");
    expect(marks).toEqual([["r1", "retry"]]);
    expect(lines[0]).toContain("live-grade run=r1");
    expect(lines[0]).toContain("verdict=failed outcome=retry reason=empty-final marked=2");
  });
  it("text seen in one chat does not make another chat's silence count (bridge runs send no text)", () => {
    const { g, marks } = make();
    g.onAssistantText("r0", "hello");
    g.onEnd("r0", "agent:main:tinker:a", "end");
    g.onToolStart("r1");
    g.onEnd("r1", "agent:main:tinker:b", "end");
    expect(marks).toEqual([]);
  });
  it("marks the previous run corrected when the owner repeats", () => {
    const { g, marks, tick } = make();
    g.onAssistantText("r0", "Done, it is there.");
    g.onToolStart("r0");
    g.onEnd("r0", "agent:main:tinker:a", "end");
    tick(60_000);
    g.onOwnerPrompt(
      "agent:main:tinker:a",
      "I don't see it, the title still says the old name",
      undefined,
    );
    expect(marks).toEqual([["r0", "corrected"]]);
  });
  it("marks a run the owner corrects before it is graded, once its last call is on file", () => {
    const marks: Array<[string, string]> = [];
    const due: Array<() => void> = [];
    const g = createLiveGrader({
      modelsOf: () => ["openai-codex/gpt-6.2-sol"],
      mark: (runId, o) => (marks.push([runId, o]), 1),
      log: () => {},
      now: () => 0,
      later: (fn) => void due.push(fn),
    });
    g.onAssistantText("r0", "Done, it is there.");
    g.onEnd("r0", "agent:main:tinker:a", "end");
    g.onOwnerPrompt("agent:main:tinker:a", "the title still says the old name", undefined);
    expect(marks).toEqual([]);
    for (const fn of due) fn();
    expect(marks).toEqual([["r0", "corrected"]]);
  });
  it("a tool call in one chat does not make another chat's claim count (app-server runs send none)", () => {
    const { g, marks } = make();
    g.onAssistantText("r0", "Checked.");
    g.onToolStart("r0");
    g.onEnd("r0", "agent:main:tinker:a", "end");
    g.onAssistantText("r1", "The page is live.");
    g.onEnd("r1", "agent:main:tinker:b", "end");
    expect(marks).toEqual([]);
    g.onAssistantText("r2", "The page is live.");
    g.onEnd("r2", "agent:main:tinker:a", "end");
    expect(marks).toEqual([["r2", "retry"]]);
  });
  it("a weak cue marks the run it followed only when Jev reads it as a correction", async () => {
    const cue = { classes: [], corrective: false, named: [], ambiguous: true };
    const { g, marks } = make();
    const answered = (runId: string) => {
      g.onAssistantText(runId, "Here it is.");
      g.onEnd(runId, "agent:main:tinker:a", "end");
    };
    answered("r0");
    g.onOwnerPrompt("agent:main:tinker:a", "continue with the next page", cue);
    g.onOwnerPrompt("agent:main:tinker:a", "and the one after", cue, Promise.resolve(undefined));
    const asked = Promise.resolve("simpler" as const);
    g.onOwnerPrompt("agent:main:tinker:a", "how many times do I have to say it", cue, asked);
    answered("r1"); // the answer arrives while a newer run has ended
    expect(marks).toEqual([]);
    await asked;
    expect(marks).toEqual([["r0", "corrected"]]);
  });
  it("never grades a heartbeat or cron session", () => {
    const { g, marks } = make();
    g.onAssistantText("r0", "x");
    g.onEnd("r0", "agent:main:tinker:a", "end");
    g.onEnd("r1", "agent:main:main:heartbeat", "error");
    g.onOwnerPrompt("agent:main:cron:x", "still not working", undefined);
    expect(marks).toEqual([]);
  });
});

describe("retry counting", () => {
  it("retried and corrected count as retries and are not wins", () => {
    const f = (outcome: OutcomeFact["outcome"]): OutcomeFact => ({
      ts: 0,
      domain: "code",
      topic: "none" as OutcomeFact["topic"],
      stepKind: "tool",
      rungKey: "openai-codex/gpt-6.2-sol",
      outcome,
      refused: false,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      durationMs: 0,
    });
    const c = [...aggregate([f("done"), f("retried"), f("corrected"), f("retry")]).values()][0];
    expect(c).toMatchObject({ n: 4, wins: 1, retries: 3 });
  });
});

describe("runTutorLadder with a queue", () => {
  it("does not count the wait for a slot against the call clock", async () => {
    const run = (_p: string, _r: string, _s: AbortSignal, started?: () => void) =>
      new Promise<string>((resolve) => {
        setTimeout(() => {
          started?.();
          setTimeout(() => resolve('{"ok":1}'), 30);
        }, 80);
      });
    const out = await runTutorLadder("p", ["a/b"], run, 50, (t) => t, 1000);
    expect(out).toEqual({ value: '{"ok":1}', model: "a/b" });
  });
  it("names a miss in the queue", async () => {
    const run = () => new Promise<string>(() => {});
    const out = await runTutorLadder("p", ["a/b"], run, 1000, (t) => t, 20);
    expect(out).toEqual({ error: "a/b: queue-timeout" });
  });
});

describe("finalTextOf (tinker bridge turns)", () => {
  it("reads only the final-text phase", () => {
    expect(finalTextOf({ phase: "final-text", textLen: 5, tail: "hello" })).toBe("hello");
    expect(finalTextOf({ phase: "final-text", textLen: 5, tail: "" })).toBe("…");
    expect(finalTextOf({ phase: "text-block-break" })).toBeUndefined();
    expect(finalTextOf({ phase: "end" })).toBeUndefined();
    expect(finalTextOf(undefined)).toBeUndefined();
  });
  it("a bridge reply is not empty; a later silent run in the same chat is", () => {
    const marks: Array<[string, string]> = [];
    const g = createLiveGrader({
      modelsOf: () => ["claude-code/claude-opus-5-5"],
      mark: (runId, o) => (marks.push([runId, o]), 1),
      log: () => {},
      now: () => 0,
      later: (fn) => fn(),
    });
    g.onAssistantText(
      "b1",
      finalTextOf({ phase: "final-text", textLen: 3506, tail: "the answer" }),
    );
    g.onEnd("b1", "agent:main:tinker:mxbirxmd", "end");
    expect(marks).toEqual([]);
    g.onToolStart("b2");
    g.onEnd("b2", "agent:main:tinker:mxbirxmd", "end");
    expect(marks).toEqual([["b2", "retry"]]);
  });
});

describe("late final text", () => {
  it("text that reaches the bus after the run's end, before grading, still counts", () => {
    const marks: Array<[string, string]> = [];
    const lines: string[] = [];
    let pending: (() => void) | undefined;
    const g = createLiveGrader({
      modelsOf: () => ["claude-code/claude-opus-5-5"],
      mark: (runId, o) => (marks.push([runId, o]), 1),
      log: (l) => lines.push(l),
      now: () => 0,
      later: (fn) => {
        pending = fn;
      },
    });
    g.onAssistantText("t0", "earned trust");
    g.onEnd("t0", "agent:main:tinker:x", "end");
    pending?.();
    g.onEnd("t1", "agent:main:tinker:x", "end");
    g.onAssistantText("t1", finalTextOf({ phase: "final-text", textLen: 1401, tail: "reply" }));
    pending?.();
    expect(marks).toEqual([]);
    expect(lines.some((l) => l.includes("late-text run=t1"))).toBe(true);
  });
});

describe("a run that ends twice", () => {
  it("is graded once: the second end does not grade the cleared reply as empty", () => {
    const marks: Array<[string, string]> = [];
    const g = createLiveGrader({
      modelsOf: () => ["claude-code/claude-sonnet-5-5"],
      mark: (runId, o) => (marks.push([runId, o]), 1),
      log: () => {},
      now: () => 0,
      later: (fn) => fn(),
    });
    g.onAssistantText("w0", "trust");
    g.onEnd("w0", "agent:main:tinker:mxehcykx", "end");
    g.onAssistantText("w1", finalTextOf({ phase: "final-text", textLen: 2002, tail: "the reply" }));
    g.onEnd("w1", "agent:main:tinker:mxehcykx", "end");
    g.onEnd("w1", "agent:main:tinker:mxehcykx", "end");
    expect(marks).toEqual([]);
  });
});
