import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FRACTAL_WAITING_MAX_MS,
  fractalDecisionRow,
  noteFractalDecision,
  readFractalPromptStates,
  resolveFractalPromptStates,
  type FractalDecisionRow,
} from "./prompt-state.js";

const CHAT = "agent:main:tinker:mxbirxmd";
const T0 = Date.UTC(2026, 11, 13, 7, 0);
const min = (n: number) => T0 + n * 60_000;

function row(
  r: Partial<FractalDecisionRow> & Pick<FractalDecisionRow, "decision" | "parentRunId">,
) {
  return { v: 1 as const, ts: min(0), sessionKey: CHAT, ...r };
}

/** The IT chat on 2026-12-13, as the journal and the prompt ledger recorded it (times UTC). */
const IT_DAY: FractalDecisionRow[] = [
  // 07:46 19333c78 was steered into b5b33687's turn; 07:50 b5b33687 deferred (a long job ran).
  row({
    decision: "joined",
    parentRunId: "b5b33687",
    runId: "19333c78",
    how: "steered",
    ts: min(46),
  }),
  row({ decision: "deferred", parentRunId: "b5b33687", ts: min(50) }),
  // 08:38 5893ff8a steered into a6907ab7; 08:44 a6907ab7 deferred too; 09:59 one task Fractal, parent a6907ab7.
  row({
    decision: "joined",
    parentRunId: "a6907ab7",
    runId: "5893ff8a",
    how: "steered",
    ts: min(98),
  }),
  row({ decision: "deferred", parentRunId: "a6907ab7", ts: min(104) }),
  // An older row: no aliases or runs (written before 2026-12-13). Coverage is inferred.
  row({ decision: "task-over", parentRunId: "a6907ab7", why: "no-wake", ts: min(179) }),
  // 11:32 3face54f steered into 4c9e315f; 11:41 4c9e315f fired.
  row({
    decision: "joined",
    parentRunId: "4c9e315f",
    runId: "3face54f",
    how: "steered",
    ts: min(272),
  }),
  row({ decision: "fired", parentRunId: "4c9e315f", ts: min(281) }),
];

describe("resolveFractalPromptStates", () => {
  it("gives each of the IT chat's four bare prompts a state", () => {
    const s = resolveFractalPromptStates(
      ["b5b33687", "19333c78", "5893ff8a", "3face54f", "a6907ab7", "4c9e315f"],
      { decisions: IT_DAY, gates: [], now: min(400) },
    );
    expect(s.b5b33687).toEqual({
      state: "covered",
      parentRunId: "a6907ab7",
      via: "task",
      sessionKey: CHAT,
    });
    // Steered into b5b33687, whose Fractal is the task Fractal of a6907ab7.
    expect(s["19333c78"]).toEqual({
      state: "covered",
      parentRunId: "a6907ab7",
      via: "steered",
      sessionKey: CHAT,
    });
    expect(s["5893ff8a"]).toMatchObject({
      state: "covered",
      parentRunId: "a6907ab7",
      via: "steered",
    });
    expect(s["3face54f"]).toMatchObject({
      state: "covered",
      parentRunId: "4c9e315f",
      via: "steered",
    });
    expect(s.a6907ab7).toEqual({ state: "own", sessionKey: CHAT });
    expect(s["4c9e315f"]).toEqual({ state: "own", sessionKey: CHAT });
  });

  it("reads explicit aliases and runs before any inference", () => {
    const s = resolveFractalPromptStates(["p1", "p2", "p3"], {
      decisions: [
        row({
          decision: "task-over",
          parentRunId: "p3",
          aliases: ["p1"],
          runs: ["p1", "w1", "p2", "p3"],
        }),
      ],
      gates: [],
      now: min(10),
    });
    expect(s.p1).toMatchObject({ state: "covered", parentRunId: "p3", via: "task" });
    expect(s.p2).toMatchObject({ state: "covered", parentRunId: "p3" });
    expect(s.p3).toMatchObject({ state: "own" });
  });

  it("a deferral with no task-over yet waits, and stops waiting after a day", () => {
    const decisions = [row({ decision: "deferred", parentRunId: "p1", ts: min(5) })];
    expect(resolveFractalPromptStates(["p1"], { decisions, gates: [], now: min(30) }).p1).toEqual({
      state: "waiting",
      since: min(5),
      sessionKey: CHAT,
    });
    expect(
      resolveFractalPromptStates(["p1"], {
        decisions,
        gates: [],
        now: min(5) + FRACTAL_WAITING_MAX_MS + 1,
      }).p1,
    ).toBeUndefined();
  });

  it("a gate that said no makes the prompt, and every prompt it covers, a gate skip", () => {
    const s = resolveFractalPromptStates(["p1", "p2", "p3"], {
      decisions: [
        row({ decision: "fired", parentRunId: "p1", aliases: ["p2"] }),
        row({ decision: "joined", parentRunId: "p1", runId: "p3", how: "steered" }),
      ],
      gates: [{ ts: min(1), parentRunId: "p1", fire: false, reasons: ["short turn, no friction"] }],
      now: min(10),
    });
    expect(s.p1).toEqual({
      state: "gate-skip",
      reasons: ["short turn, no friction"],
      sessionKey: CHAT,
    });
    expect(s.p2).toMatchObject({ state: "gate-skip", parentRunId: "p1" });
    expect(s.p3).toMatchObject({ state: "gate-skip", parentRunId: "p1" });
  });

  it("a gate row alone says whether the prompt had its own Fractal", () => {
    const s = resolveFractalPromptStates(["p1", "p2"], {
      decisions: [],
      gates: [
        { ts: 1, parentRunId: "p1", fire: true, reasons: [] },
        { ts: 2, parentRunId: "p2", fire: false, reasons: ["nothing"] },
      ],
      now: 10,
    });
    expect(s.p1).toEqual({ state: "own" });
    expect(s.p2).toMatchObject({ state: "gate-skip" });
  });

  it("carries what a restart did to the prompt's own Fractal", () => {
    const s = resolveFractalPromptStates(["p1", "p2", "p3"], {
      decisions: [
        row({ decision: "fired", parentRunId: "p1", ts: min(1) }),
        row({
          decision: "resent",
          parentRunId: "p1",
          sessionKey: "agent:main:fractal:p1",
          ts: min(9),
        }),
        row({ decision: "fired", parentRunId: "p2", ts: min(1) }),
        row({ decision: "lost", parentRunId: "p2", ts: min(9) }),
        row({ decision: "refired", parentRunId: "p2", ts: min(12) }),
        row({ decision: "interrupted", parentRunId: "p3", ts: min(3) }),
      ],
      gates: [],
      now: min(20),
    });
    expect(s.p1).toEqual({ state: "own", sessionKey: CHAT, restart: { resentAt: min(9) } });
    expect(s.p2).toMatchObject({ restart: { lostAt: min(9), refiredAt: min(12) } });
    expect(s.p3).toEqual({ state: "own", restart: { interruptedAt: min(3) } });
  });

  it("names nothing for a prompt no record mentions", () => {
    expect(
      resolveFractalPromptStates(["x"], { decisions: IT_DAY, gates: [], now: min(400) }),
    ).toEqual({});
  });
});

describe("fractalDecisionRow", () => {
  it("keeps only known decisions and well-formed ids", () => {
    expect(
      fractalDecisionRow({ decision: "nope", sessionKey: CHAT, parentRunId: "p" }, 1),
    ).toBeNull();
    expect(fractalDecisionRow({ decision: "fired", sessionKey: CHAT }, 1)).toBeNull();
    expect(
      fractalDecisionRow(
        {
          decision: "fired",
          sessionKey: CHAT,
          parentRunId: "p",
          aliases: ["a", 3, "", "a"],
          how: "x",
        },
        7,
      ),
    ).toEqual({
      v: 1,
      ts: 7,
      decision: "fired",
      sessionKey: CHAT,
      parentRunId: "p",
      aliases: ["a"],
    });
  });
});

describe("readFractalPromptStates", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fractal-prompt-state-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads the decision record and the gate log, and sees a row appended after the first read", async () => {
    const decisionsFile = path.join(dir, "decisions.jsonl");
    const gateFile = path.join(dir, "gate.jsonl");
    fs.writeFileSync(
      gateFile,
      `${JSON.stringify({ v: 1, ts: 1, parentRunId: "p9", fire: false, reasons: ["r"] })}\n{torn`,
    );
    await noteFractalDecision(
      { decision: "fired", sessionKey: CHAT, parentRunId: "p1", ts: 5 },
      decisionsFile,
    );
    const first = readFractalPromptStates({
      runIds: ["p1", "p2", "p9"],
      decisionsFile,
      gateFile,
      now: 10,
    });
    expect(first.states).toEqual({
      p1: { state: "own", sessionKey: CHAT },
      p9: { state: "gate-skip", reasons: ["r"] },
    });
    await noteFractalDecision(
      {
        decision: "joined",
        sessionKey: CHAT,
        parentRunId: "p1",
        runId: "p2",
        how: "steered",
        ts: 6,
      },
      decisionsFile,
    );
    const second = readFractalPromptStates({ runIds: ["p2"], decisionsFile, gateFile, now: 10 });
    expect(second.states.p2).toMatchObject({ state: "covered", parentRunId: "p1", via: "steered" });
  });
});
