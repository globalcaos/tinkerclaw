import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import {
  closeAnatomyDb,
  insertAnatomyEvent,
  openAnatomyDb,
  querySessionEvents,
  querySessionTree,
  setAnatomyDbPathForTests,
} from "./context-anatomy-db.js";
import type { ContextAnatomyEvent } from "./context-anatomy.js";

// FORK 2026-07-16 (EEG fan-out visibility, bug-log [eeg-subagent-single-session-gap]):
// isolated DB so these assertions are deterministic (the http.test.ts suite writes to
// the REAL DB and is flaky for exactly this reason).

const dir = mkdtempSync(join(tmpdir(), "anatomy-tree-"));
let testSeq = 0;

let clock = 1_000_000;
function insert(sessionKey: string, durationMs?: number): void {
  const ev = {
    turn: 1,
    roundNumber: 0,
    compactionCycle: 0,
    timestamp: new Date(clock).toISOString(),
    timestampMs: clock++,
    model: "claude-sonnet-4-6",
    provider: "anthropic",
    sessionKey,
    topics: [],
    contextSent: {},
    contextWindow: {},
    memoriesInjected: { autoRecall: [], searched: [] },
    ...(durationMs === undefined ? {} : { durationMs }),
  } as unknown as ContextAnatomyEvent;
  insertAnatomyEvent(ev);
}

beforeEach(() => {
  // Fresh tmp DB file per test → total isolation, so exact-count assertions can't be
  // perturbed by another test's inserts (vitest gives no order guarantee).
  setAnatomyDbPathForTests(join(dir, `anatomy-${testSeq++}.db`));
});

afterAll(() => {
  closeAnatomyDb();
  setAnatomyDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("querySessionTree — subagent family expansion", () => {
  test("tree(main) includes flat subagents under the agent root; plain query excludes them", () => {
    const main = "agent:main:main";
    insert(main);
    insert(main);
    insert("agent:main:subagent:aaaa");
    insert("agent:main:subagent:bbbb");
    // A fractal LANE key contains ':subagent:' but is NOT a real fan-out child — the
    // LIKE anchors 'subagent' immediately after the root, so this must be EXCLUDED.
    insert("agent:main:fractal-reflection:announce:v1:agent:main:subagent:cccc:dddd");

    const plain = querySessionEvents(main, 500);
    expect(plain.length).toBe(2); // only the two main rows

    const tree = querySessionTree(main, 500);
    const keys = tree.map((e) => e.sessionKey);
    expect(keys.filter((k) => k === main).length).toBe(2);
    expect(keys).toContain("agent:main:subagent:aaaa");
    expect(keys).toContain("agent:main:subagent:bbbb");
    // fractal lane key excluded
    expect(keys.some((k) => k?.includes("fractal-reflection"))).toBe(false);
    expect(tree.length).toBe(4);
  });

  test("a tinker tab shares the agent root → also sees the flat subagents", () => {
    const tab = "agent:main:tinker:mq123";
    insert(tab);
    insert("agent:main:subagent:eeee");
    const tree = querySessionTree(tab, 500);
    const keys = tree.map((e) => e.sessionKey);
    expect(keys).toContain(tab);
    expect(keys).toContain("agent:main:subagent:eeee");
  });

  test("a non-agent key falls back to single-session (no expansion)", () => {
    insert("temp:title-suggest");
    insert("agent:main:subagent:ffff");
    const tree = querySessionTree("temp:title-suggest", 500);
    expect(tree.every((e) => e.sessionKey === "temp:title-suggest")).toBe(true);
    expect(tree.length).toBe(1);
  });

  // FORK 2026-08-17 (bug-log [eeg-anatomy-duration-never-written]): duration_ms existed from
  // schema v1 and NOTHING ever wrote it — 38.5k rows, all NULL. The EEG turns a row into a
  // strand spanning [timestampMs - durationMs, timestampMs]; with no duration every strand is
  // zero-length, zero-length strands can never overlap, and overlap is the ONLY thing the
  // renderer treats as parallelism. So a 10-way fan-out restored as ten instants in a row and
  // the EEG showed a sequence. This locks the column's round-trip: a duration that goes in
  // must come back out, on the same query the EEG actually calls.
  test("durationMs round-trips through the tree query (a row is an interval, not an instant)", () => {
    const tab = "agent:main:tinker:mq123";
    insert(tab);
    insert("agent:main:subagent:dur1", 90_000);
    insert("agent:main:subagent:dur2", 90_000);

    const tree = querySessionTree(tab, 500);
    const subs = tree.filter((e) => e.sessionKey?.includes(":subagent:"));
    expect(subs.length).toBe(2);
    for (const s of subs) {
      expect((s as { durationMs?: number }).durationMs).toBe(90_000);
    }

    // The property the renderer depends on: reconstructed intervals actually overlap.
    // (Both legs are 90s long and their end stamps are ~1ms apart — they ran together.)
    const [a, b] = subs.map((s) => {
      const end = s.timestampMs;
      return [end - ((s as { durationMs?: number }).durationMs ?? 0), end] as const;
    });
    expect(a[0] < b[1] && b[0] < a[1]).toBe(true);
  });

  test("a row written without a duration stays NULL rather than defaulting to zero", () => {
    // Legacy rows must be distinguishable from "ran for 0ms" so the UI can decline to
    // draw a shape it cannot know — never invent a duration for history.
    insert("agent:main:subagent:legacy");
    const [row] = querySessionTree("agent:main:subagent:legacy", 500);
    expect((row as { durationMs?: number }).durationMs).toBeUndefined();
  });

  // FORK 2026-10-05: nothing may be missing from the chat or the EEG — every tab shares
  // the root, so one LIMIT over "the session OR any subagent" let other tabs' fan-outs push a tab's
  // own turns out (Main: 34 of 1,391 rows came back) and gave a tab with no row of its own 500
  // foreign strands.
  test("a busy subagent family never pushes the session's own rows out", () => {
    const tab = "agent:main:tinker:own1";
    insert(tab);
    insert(tab);
    for (let i = 0; i < 30; i++) {
      insert(`agent:main:subagent:busy${i}`);
    }
    insert(tab);
    const tree = querySessionTree(tab, 10);
    expect(tree.filter((e) => e.sessionKey === tab).length).toBe(3);
    expect(tree.filter((e) => e.sessionKey?.includes(":subagent:")).length).toBe(10);
    const ts = tree.map((e) => e.timestampMs);
    expect(ts).toEqual([...ts].toSorted((a, b) => a - b));
  });

  // FORK 2026-12-21: LIKE cannot use idx_session_key, so the subagent half walked every row of the span (180,414 on
  // the live file, 16-20 s of the gateway's loop per page load).
  test("both halves of the tree read seek through the session index", () => {
    const tab = "agent:main:tinker:plan1";
    insert(tab);
    insert("agent:main:subagent:plan1");
    const spy = vi.spyOn(Database.prototype, "prepare");
    let sources: string[] = [];
    try {
      querySessionEvents(tab, 10);
      querySessionTree(tab, 500);
      sources = spy.mock.calls.map(([s]) => s).filter((s) => s.includes("anatomy_events"));
    } finally {
      spy.mockRestore();
    }
    expect(sources).toHaveLength(3);
    for (const sql of sources) {
      const args = Array.from({ length: sql.split("?").length - 1 }, () => 1);
      const plan = (
        openAnatomyDb()
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...args) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(" | ");
      expect(plan).toContain("USING INDEX idx_session_key");
      // The exact session reads must stop at LIMIT, even on a long chat. The family spans keys.
      if (sql.includes("session_key = ?")) {
        expect(plan).toContain("idx_session_key_time");
        expect(plan).not.toContain("TEMP B-TREE");
      }
    }
  });

  test("the EEG read returns the same rows, and the fields the EEG draws, as the full read", () => {
    const tab = "agent:main:tinker:eeg1";
    insert(tab, 5_000);
    insert("agent:main:subagent:eeg1", 7_000);
    const pick = (rows: ReturnType<typeof querySessionTree>) =>
      rows.map((r) => ({
        turn: r.turn,
        timestampMs: r.timestampMs,
        model: r.model,
        provider: r.provider,
        sessionKey: r.sessionKey,
        runId: r.runId,
        durationMs: r.durationMs,
        effort: r.effort,
        responseTokens: r.responseTokens,
        cacheReadTokens: r.cacheReadTokens,
        cacheCreationTokens: r.cacheCreationTokens,
        contextSent: r.contextSent,
        userMessage: r.userMessage,
      }));
    const full = querySessionTree(tab, 500);
    expect(full).toHaveLength(2);
    expect(pick(querySessionTree(tab, 500, { fields: "eeg" }))).toEqual(pick(full));
  });

  test("a session with no row of its own gets no subagent rows", () => {
    insert("agent:main:subagent:foreign1");
    insert("agent:main:subagent:foreign2");
    expect(querySessionTree("agent:main:tinker:fresh", 500)).toEqual([]);
  });

  test("subagent rows outside the session's own span are not its own", () => {
    const tab = "agent:main:tinker:span1";
    insert("agent:main:subagent:before");
    insert(tab);
    insert("agent:main:subagent:inside");
    clock += 2 * 60 * 60 * 1000; // two hours past the last own row: past the slack
    insert("agent:main:subagent:after");
    const keys = querySessionTree(tab, 500).map((e) => e.sessionKey);
    expect(keys).toEqual([tab, "agent:main:subagent:inside"]);
  });

  test("a subagent key itself does not expand (no self-family)", () => {
    const sub = "agent:main:subagent:gggg";
    insert(sub);
    insert("agent:main:subagent:hhhh");
    const tree = querySessionTree(sub, 500);
    // Falls back to single-session: only its own row, not the sibling.
    expect(tree.every((e) => e.sessionKey === sub)).toBe(true);
    expect(tree.length).toBe(1);
  });
});

// FORK 2026-11-12: the effort column was written and never read back, so the chat could not
// name a past turn's thinking effort.
describe("the stored thinking effort is read back", () => {
  test("a row's effort comes out of the query; an unrecorded one stays absent", () => {
    const main = "agent:main:main";
    insertAnatomyEvent({
      turn: 1,
      roundNumber: 0,
      compactionCycle: 0,
      timestamp: new Date(clock).toISOString(),
      timestampMs: clock++,
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      sessionKey: main,
      topics: [],
      contextSent: {},
      contextWindow: {},
      memoriesInjected: { autoRecall: [], searched: [] },
      effort: "medium",
    } as unknown as ContextAnatomyEvent);
    insert(main);
    const efforts = querySessionEvents(main, 500).map(
      (e) => (e as unknown as { effort?: string }).effort,
    );
    expect(efforts.toSorted()).toEqual(["medium", undefined]);
  });
});
