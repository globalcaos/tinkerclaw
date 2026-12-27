// FORK 2026-12-17 (mega-chat subjects) — a root reflects once per subject, on its final answer's arc (fractal-arc.ts).
import { describe, expect, it } from "vitest";
import {
  arcDigestLines,
  arcLogRecord,
  arcPromptText,
  arcTrailDigestLines,
  buildSubjectArc,
  fractalPathFor,
  parseSubjectMark,
  segmentRuns,
  type ArcRow,
} from "./fractal-arc.js";
import { trailDigestLines } from "./fractal-turn.js";

const A = "t-aaaa1";
const B = "t-bbbb2";

const owner = (id: string, run: string, text: string): ArcRow => ({
  role: "user",
  content: [{ type: "text", text }],
  idempotencyKey: run,
  __openclaw: { id, seq: 1 },
});
const wake = (id: string, run: string, label: string): ArcRow =>
  owner(id, run, `⟦AGENT:${label}⟧ turn finished, continue ⟦FROM⟧ agent:main:tinker:tk`);
const said = (id: string, text: string): ArcRow => ({
  role: "assistant",
  content: [{ type: "text", text }],
  __openclaw: { id },
});
const call = (id: string, name: string, args: unknown): ArcRow => ({
  role: "assistant",
  content: [{ type: "toolCall", id: `c${id}`, name, arguments: args }],
  __openclaw: { id },
});
const result = (id: string, name: string, text: string, isError = false): ArcRow => ({
  role: "toolResult",
  toolName: name,
  isError,
  content: [{ type: "text", text }],
  __openclaw: { id },
});

/** Two subjects interleaved in one root, plus a quick answer with no card. */
function interleaved(): ArcRow[] {
  return [
    owner("p1", "P1", "Build the A thing"),
    call("c1", "Bash", { command: "openclaw-ticket delegate A --card-new A" }),
    result("r1", "Bash", "ticket tk-a opened, card t-aaaa1"),
    said("a1", `Taken on, sir.\n\n⟦subject:${A}⟧`),
    owner("p2", "P2", "And the B thing"),
    said("a2", `On it.\n⟦subject:${B}⟧`),
    wake("w1", "W1", "A ticket"),
    call("c2", "Bash", { command: "openclaw-ticket sweep tk-a" }),
    result("r2", "Bash", "tk-a: half done", true),
    said("a3", `Sent back for rework.\n⟦subject:${A}⟧\n`),
    owner("p3", "P3", "What time is it?"),
    said("a4", "It is ten."),
    wake("w2", "W2", "B ticket"),
    said("a5", `B is done.\n⟦subject:${B} final⟧`),
    wake("w3", "W3", "A ticket"),
    call("c3", "Bash", { command: "openclaw-ticket card move t-aaaa1 done" }),
    result("r3", "Bash", "moved"),
    said("a6", `A is done, sir.\n\n\`\`\`points\nA done\n\`\`\`\n⟦subject:${A} final⟧`),
  ];
}

describe("parseSubjectMark: only the last non-empty line counts", () => {
  it("reads an interim and a final marker, around whitespace and a trailing newline", () => {
    expect(parseSubjectMark(`hi\n⟦subject:${A}⟧`)).toEqual({ id: A, final: false });
    expect(parseSubjectMark(`hi\n  ⟦subject:${A} final⟧  \n\n`)).toEqual({ id: A, final: true });
  });
  it("a marker on an earlier line, a short id, or no text is no marker", () => {
    expect(parseSubjectMark(`⟦subject:${A} final⟧\nand more`)).toBeNull();
    expect(parseSubjectMark("x\n⟦subject:t-ab final⟧")).toBeNull();
    expect(parseSubjectMark("")).toBeNull();
    expect(parseSubjectMark(undefined)).toBeNull();
  });
});

describe("fractalPathFor: who decides a run's Fractal", () => {
  const final = `done\n⟦subject:${A} final⟧`;
  it("an ordinary chat keeps today's path, even with a marker in its answer", () => {
    expect(fractalPathFor({ state: "final", megaRoot: false, reply: final }).path).toBe("ordinary");
  });
  it("a root's error, abort or folded prompt goes the ordinary way (its arms are dropped there)", () => {
    expect(fractalPathFor({ state: "error", megaRoot: true, reply: final }).path).toBe("ordinary");
    expect(fractalPathFor({ state: "aborted", megaRoot: true, reply: final }).path).toBe(
      "ordinary",
    );
    expect(
      fractalPathFor({ state: "final", scopeKind: "prompt", megaRoot: true, reply: final }).path,
    ).toBe("ordinary");
  });
  it("a root's final fires only on a final marker", () => {
    expect(fractalPathFor({ state: "final", megaRoot: true, reply: final })).toEqual({
      path: "fire",
      mark: { id: A, final: true },
    });
    expect(
      fractalPathFor({ state: "final", megaRoot: true, reply: `x\n⟦subject:${A}⟧` }).path,
    ).toBe("skip-interim");
    expect(fractalPathFor({ state: "final", megaRoot: true, reply: "Added, sir." }).path).toBe(
      "skip-unmarked",
    );
  });
});

describe("segmentRuns", () => {
  it("opens a run at each user row with text; tool results stay inside", () => {
    const runs = segmentRuns(interleaved());
    expect(runs.map((r) => r.runIds)).toEqual([["P1"], ["P2"], ["W1"], ["P3"], ["W2"], ["W3"]]);
    expect(runs.map((r) => r.mark?.id ?? null)).toEqual([A, B, A, null, B, A]);
    expect(runs[5].mark?.final).toBe(true);
  });
  it("a prompt with no answer of its own joins the run after it", () => {
    const runs = segmentRuns([
      owner("p5", "P5", "first"),
      owner("p6", "P6", "and also"),
      said("a7", `ok\n⟦subject:${A} final⟧`),
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0].runIds).toEqual(["P5", "P6"]);
  });
});

describe("buildSubjectArc", () => {
  it("two subjects interleaved: the final's arc holds only its subject's rows, from his prompt to the final", () => {
    // No reply given (a restart's refire): the run's own last answer in history decides.
    const real = buildSubjectArc(interleaved(), { runId: "W3" });
    expect(real.decision).toBe("fire");
    expect(real.subject).toBe(A);
    expect(real.runs).toEqual([
      { runId: "P1", kind: "prompt" },
      { runId: "W1", kind: "wake" },
      { runId: "W3", kind: "wake" },
    ]);
    expect(real.messages.map((m) => m.key)).toEqual([
      "p1",
      "c1",
      "r1",
      "a1",
      "w1",
      "c2",
      "r2",
      "a3",
      "w3",
      "c3",
      "r3",
      "a6",
    ]);
    expect(real.messages.map((m) => m.role)).toEqual([
      "owner",
      "tool",
      "result",
      "assistant",
      "agent",
      "tool",
      "result",
      "assistant",
      "agent",
      "tool",
      "result",
      "assistant",
    ]);
    expect(real.messages.at(-1)?.final).toBe(true);
    expect(real.messages.filter((m) => m.final)).toHaveLength(1);
    expect(real.messages.find((m) => m.key === "r2")?.isError).toBe(true);
    expect(arcPromptText(real)).toBe("Build the A thing");
    // Nothing of B, nothing of the quick answer.
    const keys = new Set(real.messages.map((m) => m.key));
    for (const k of ["p2", "a2", "p3", "a4", "w2", "a5"]) {
      expect(keys.has(k)).toBe(false);
    }
  });

  it("the chat final's reply is authoritative over history", () => {
    const arc = buildSubjectArc(interleaved(), {
      runId: "W3",
      reply: `A done\n⟦subject:${A} final⟧`,
    });
    expect(arc.decision).toBe("fire");
    expect(arc.subject).toBe(A);
  });

  it("an interim answer fires nothing and carries no messages", () => {
    const arc = buildSubjectArc(interleaved(), { runId: "W1", reply: `rework\n⟦subject:${A}⟧` });
    expect(arc.decision).toBe("skip-interim");
    expect(arc.subject).toBe(A);
    expect(arc.messages).toEqual([]);
  });

  it("an unmarked answer fires nothing", () => {
    const arc = buildSubjectArc(interleaved(), { runId: "P3", reply: "It is ten." });
    expect(arc.decision).toBe("skip-unmarked");
    expect(arc.subject).toBeUndefined();
  });

  it("a final in a run a ticket's wake started (never armed) fires, and B's arc is B's alone", () => {
    const arc = buildSubjectArc(interleaved(), {
      runId: "W2",
      reply: `B is done.\n⟦subject:${B} final⟧`,
    });
    expect(arc.decision).toBe("fire");
    expect(arc.runs).toEqual([
      { runId: "P2", kind: "prompt" },
      { runId: "W2", kind: "wake" },
    ]);
    expect(arc.messages.map((m) => m.key)).toEqual(["p2", "a2", "w2", "a5"]);
  });

  it("the previous final of the subject ends the earlier cycle", () => {
    const rows = [
      ...interleaved(),
      owner("p4", "P4", "Redo A, colder"),
      said("a8", `Again.\n⟦subject:${A}⟧`),
      wake("w4", "W4", "A ticket"),
      said("a9", `A again done.\n⟦subject:${A} final⟧`),
    ];
    const arc = buildSubjectArc(rows, { runId: "W4" });
    expect(arc.messages.map((m) => m.key)).toEqual(["p4", "a8", "w4", "a9"]);
  });

  it("a final history does not hold yet: the reply is the final message, after the open cycle", () => {
    const rows = interleaved().slice(0, 10); // up to W1's interim
    const reply = `A done\n⟦subject:${A} final⟧`;
    const arc = buildSubjectArc(rows, { runId: "W9-not-in-history", reply });
    expect(arc.decision).toBe("fire");
    expect(arc.messages.map((m) => m.key)).toEqual([
      "p1",
      "c1",
      "r1",
      "a1",
      "w1",
      "c2",
      "r2",
      "a3",
      "final:W9-not-i",
    ]);
    expect(arc.messages.at(-1)).toMatchObject({ role: "assistant", final: true, text: reply });
  });

  it("a folded prompt of the subject rides with the run that answered it", () => {
    const arc = buildSubjectArc(
      [
        owner("p5", "P5", "first"),
        owner("p6", "P6", "and also"),
        said("a7", `ok\n⟦subject:${A} final⟧`),
      ],
      { runId: "P6" },
    );
    expect(arc.messages.map((m) => `${m.key}:${m.role}`)).toEqual([
      "p5:owner",
      "p6:owner",
      "a7:assistant",
    ]);
  });
});

describe("arcDigestLines: every message's head, capped", () => {
  it("names every message by its row key, the final in full", () => {
    const arc = buildSubjectArc(interleaved(), { runId: "W3" });
    const text = arcDigestLines(arc).join("\n");
    for (const m of arc.messages) {
      expect(text).toContain(`[${m.key}]`);
    }
    expect(text).toContain("HE WROTE");
    expect(text).toContain("AGENT ROW");
    expect(text).toContain("tool Bash:");
    expect(text).toContain("(FAILED)");
    expect(text).toContain(`⟦subject:${A} final⟧`);
    expect(text).not.toContain("B is done");
    expect(text).not.toContain("Cut to fit");
  });

  it("past the cap it cuts tool results and answers, keeps every key and the final's tail", () => {
    const big = "x".repeat(5_000);
    const rows = [
      owner("p1", "P1", `ask ${big}`),
      ...Array.from({ length: 30 }, (_, i) => [
        call(`c${i}`, "Bash", { command: big }),
        result(`r${i}`, "Bash", big),
      ]).flat(),
      said("a1", `${big}\n⟦subject:${A} final⟧`),
    ];
    const arc = buildSubjectArc(rows, { runId: "P1" });
    const lines = arcDigestLines(arc, 20_000);
    const text = lines.join("\n");
    expect(lines[0]).toContain("Cut to fit about 20000 characters");
    for (const m of arc.messages) {
      expect(text).toContain(`[${m.key}]`);
    }
    expect(text).toContain(`⟦subject:${A} final⟧`);
    expect(text.length).toBeLessThan(20_000);
  });
});

describe("the journal record and the trail digest", () => {
  it("arcLogRecord lists key and role per message", () => {
    const rec = arcLogRecord(buildSubjectArc(interleaved(), { runId: "W2" }));
    expect(rec).toEqual({
      decision: "fire",
      subject: B,
      messages: [
        { key: "p2", role: "owner" },
        { key: "a2", role: "assistant" },
        { key: "w2", role: "agent" },
        { key: "a5", role: "assistant" },
      ],
      rowsRead: 18,
    });
  });

  it("one turn reads like today's digest; several are listed oldest first", () => {
    expect(arcTrailDigestLines([{ kind: "prompt", trail: null }])).toEqual(trailDigestLines(null));
    const two = arcTrailDigestLines([
      { kind: "prompt", trail: null },
      { kind: "wake", trail: null },
    ]);
    expect(two[0]).toBe("- The arc has 2 turns of this subject, oldest first.");
    expect(two).toContain("- Turn 2 (an agent's wake):");
  });
});
