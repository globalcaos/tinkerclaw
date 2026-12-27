import { join } from "node:path";
import { fileURLToPath } from "node:url";
/**
 * FORK 2026-12-24: amygdala2.feed held the gateway's event loop 7-21 s per call on the Pi (12.9 GB store). The page asks
 * for one feed per opened tab, and a tab with fewer than `limit` decisions in the 36 h window made
 * decisionsNewestSince walk every decision of the window and open the situation row of each (86k, 10-27 s on the live
 * store). rebuildEvents then ran two statements per row, and listInterventions sorted the whole table three times a
 * feed. These tests hold the reads to their new shape and to the rows the old reads returned.
 */
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rebuildEvents } from "./feed.js";
import { QuestionBook } from "./question-book.js";
import { buildSituation } from "./situation.js";
import { AmygdalaStore } from "./store.js";
import type { Response, Situation, Verdict } from "./types.js";

const EXT = fileURLToPath(new URL("..", import.meta.url));
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 24, 6, 0);
const SINCE = NOW - 36 * HOUR;
const QUIET = "agent:main:tinker:quiet";
const BUSY = "agent:main:tinker:busy";

const stores: AmygdalaStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) s.close();
});

function open(): AmygdalaStore {
  const s = new AmygdalaStore(":memory:");
  stores.push(s);
  return s;
}

function situation(id: string, ts: number, sessionKey: string): Situation {
  const s = buildSituation(
    {
      seam: "pre-tool",
      sessionKey,
      turnId: `${sessionKey}#1`,
      now: ts,
      tool: "Bash",
      toolInput: { command: `ls /work/demo/${id}` },
    },
    { workspaceRoot: "/work/demo", homeDir: "/home/demo" },
  );
  return { ...s, id };
}

function verdict(
  id: string,
  ts: number,
  situationId: string,
  over: Partial<Verdict> = {},
): Verdict {
  return {
    id,
    situationId,
    questionId: "danger-level",
    questionVersion: 1,
    type: "score",
    answer: 1,
    prob: 0.25,
    confidence: 0.9,
    cacheHit: false,
    latencyMs: 40,
    tokensIn: 100,
    tokensOut: 5,
    costUsd: 1 / 4096,
    ts,
    ...over,
  };
}

/** One situation, its verdicts and one decision (and an intervention when `held`). */
function step(
  store: AmygdalaStore,
  id: string,
  ts: number,
  tab: string,
  o: { decisionTs?: number; held?: boolean; verdicts?: Verdict[] } = {},
): void {
  const sid = `s-${id}`;
  store.saveSituation(situation(sid, ts, tab));
  const vs = o.verdicts ?? [verdict(`v-${id}`, ts, sid)];
  store.saveVerdicts(vs);
  const response: Response = o.held
    ? { kind: "hold", ruleOrQuestion: "danger-level", releasable: "user-only" }
    : { kind: "proceed" };
  store.saveDecision(
    {
      situationId: sid,
      response,
      family: "safety",
      reasonCode: "table-d3-low[danger-level]",
      verdictIds: vs.map((v) => v.id),
      mode: "shadow",
      enforced: false,
      degraded: false,
    },
    { id, seam: "pre-tool", ts: o.decisionTs ?? ts },
  );
  if (o.held) {
    store.openIntervention({ id: `iv-${id}`, decisionId: id, kind: "hold", state: "open", ts });
  }
}

/** Every statement prepared while `call` runs, in order. */
function sqlDuring(call: () => unknown): string[] {
  const spy = vi.spyOn(Database.prototype, "prepare");
  try {
    call();
    return spy.mock.calls.map(([source]) => String(source));
  } finally {
    spy.mockRestore();
  }
}

function planOf(store: AmygdalaStore, sql: string, params: unknown[]): string {
  const db = (store as unknown as { db: Database.Database }).db;
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map((r) => r.detail)
    .join(" | ");
}

/** 300 decisions of a busy tab, a quiet tab's 3 among them, and edge cases at the window's start and in ties. */
function seed(store: AmygdalaStore): void {
  for (let i = 0; i < 300; i++) step(store, `b${i}`, SINCE + 1000 + i * 1000, BUSY);
  // The quiet tab: one decision before the window, one whose situation is older than the window, two tied in ts.
  step(store, "q-old", SINCE - 5, QUIET);
  step(store, "q-edge", SINCE - 10, QUIET, { decisionTs: SINCE });
  step(store, "q-tie-a", SINCE + 150_500, QUIET);
  step(store, "q-tie-b", SINCE + 150_500, QUIET);
  step(store, "q-last", NOW, QUIET, { held: true });
}

describe("decisionsNewestSince for one tab (2026-12-24)", () => {
  it("a quiet tab's rows are read from the tab's own situations, not by walking the window", () => {
    const store = open();
    seed(store);
    const sources = sqlDuring(() => store.decisionsNewestSince(SINCE, 400, QUIET));
    const reads = sources.filter((s) => s.includes("FROM") && s.includes("decisions"));
    const plans = reads.map((s) =>
      planOf(store, s, s.includes("LIMIT ?") ? [SINCE, QUIET, 400] : [QUIET]),
    );
    expect(plans.some((p) => p.includes("SEARCH s USING COVERING INDEX s_sess_id"))).toBe(true);
    expect(plans.some((p) => /SEARCH d USING INDEX d_ts/.test(p) && /SEARCH s USING/.test(p))).toBe(
      false,
    );
  });

  it("every path returns what the tab's full read and slice returned", () => {
    const store = open();
    seed(store);
    const cases: Array<[string, { tabDirectMax?: number; walkMax?: number }]> = [
      ["direct", {}],
      ["bounded walk", { tabDirectMax: 0, walkMax: 50 }],
      ["bounded walk covers the window", { tabDirectMax: 0, walkMax: 10_000 }],
      ["full walk", { tabDirectMax: 0, walkMax: 1 }],
    ];
    for (const [, tune] of cases) {
      for (const tab of [QUIET, BUSY, "agent:main:tinker:none"]) {
        for (const n of [1, 2, 3, 7, 400]) {
          expect(store.decisionsNewestSince(SINCE, n, tab, tune)).toEqual(
            store.decisionsSinceForSession(SINCE, tab).slice(-n),
          );
        }
      }
    }
  });
});

// FORK 2026-12-24 (round 2): the mega-chat tabs hold 9k-27k situations and a few hundred to five thousand of the
// window's decisions, so they took the bounded walk (fewer than 400 hits among the window's newest 10,000) and then the
// tab-first read, which opened every situation row of the tab for its id and every decision row for its time: 9.2 s of
// a 66 s CPU profile on the Pi (7255ef9). The tab-first read now takes both from indexes, and a big tab starts there.
describe("decisionsNewestSince for a big tab (2026-12-24, round 2)", () => {
  const BIG = "agent:main:tinker:big";

  function seedBig(store: AmygdalaStore): void {
    const base = situation("s-big", SINCE - 48 * HOUR, BIG);
    const db = (store as unknown as { db: Database.Database }).db;
    db.transaction(() => {
      for (let i = 0; i < 5100; i++) {
        store.saveSituation({ ...base, id: `s-big-${i}`, ts: SINCE - 48 * HOUR + i });
      }
    })();
    for (let i = 0; i < 30; i++) step(store, `big${i}`, SINCE + 2000 + i * 1000, BIG);
    step(store, "big-tie", SINCE + 2000, BIG);
  }

  it("reads the tab's ids and decision times from indexes alone, with no walk of the window", () => {
    const store = open();
    seed(store);
    seedBig(store);
    const sources = sqlDuring(() => store.decisionsNewestSince(SINCE, 400, BIG));
    const reads = sources.filter((s) => s.includes("FROM") && s.includes("decisions"));
    expect(reads.some((s) => s.includes(") w CROSS JOIN"))).toBe(false);
    const plans = reads.map((s) => planOf(store, s, [SINCE, BIG, 400]));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("SEARCH s USING COVERING INDEX s_sess_id (session=?)");
    expect(plans[0]).toContain("SEARCH d USING INDEX d_sit_ts (situation_id=? AND ts>?)");
  });

  it("returns what the tab's full read and slice returned", () => {
    const store = open();
    seed(store);
    seedBig(store);
    for (const tune of [{}, { tabDirectMax: 0, walkMax: 50 }, { tabDirectMax: 0, walkMax: 1 }]) {
      for (const n of [1, 2, 31, 400]) {
        expect(store.decisionsNewestSince(SINCE, n, BIG, tune)).toEqual(
          store.decisionsSinceForSession(SINCE, BIG).slice(-n),
        );
      }
    }
  });
});

describe("rebuildEvents reads (2026-12-24)", () => {
  it("reads situations and verdicts in a fixed number of statements, not two per row", () => {
    const store = open();
    seed(store);
    const book = new QuestionBook({
      seedDir: join(EXT, "questions"),
      overlayDir: join(EXT, "no-such-overlay.d"),
    });
    const rows = store.decisionsNewestSince(SINCE, 400);
    expect(rows.length).toBeGreaterThan(100);
    const sources = sqlDuring(() => rebuildEvents(store, book, { since: SINCE, limit: 400, rows }));
    expect(sources.length).toBeLessThanOrEqual(4);
  });

  it("the batched reads return what one read per situation returned", () => {
    const store = open();
    seed(store);
    // A situation with a stand-in's verdict and two verdicts tied in ts, and one whose record was pruned.
    step(store, "x-many", NOW - HOUR, BUSY, {
      verdicts: [
        verdict("v-x-2", NOW - HOUR, "s-x-many", { questionId: "runs-or-quotes" }),
        verdict("v-x-1", NOW - HOUR, "s-x-many"),
        verdict("v-x-0", NOW - 2 * HOUR, "s-x-many", { standIn: "xai/grok-4.6" }),
      ],
    });
    step(store, "x-pruned", SINCE - HOUR, BUSY, { decisionTs: SINCE + 1 });
    store.pruneRecords(SINCE - HOUR + 1);
    const ids = [
      ...store.decisionsNewestSince(SINCE, 400).map((d) => d.situationId),
      "s-x-many",
      "s-missing",
    ];
    const records = store.situationRecords(ids);
    const verdicts = store.verdictsForSituations(ids, { withStandIn: true });
    for (const id of ids) {
      expect(records.get(id)).toEqual(store.situationRecord(id));
      expect(verdicts.get(id) ?? []).toEqual(
        store.queryVerdicts({ situationId: id, withStandIn: true }),
      );
    }
    expect(records.has("s-x-pruned")).toBe(false);
  });
});

describe("interventionsOf by decision (2026-12-24)", () => {
  it("reads the feed's cards through an index on decision_id, not a scan of the table", () => {
    const store = open();
    seed(store);
    for (let i = 0; i < 5; i++) step(store, `h${i}`, SINCE + 10_000, BUSY, { held: true });
    const ids = store.decisionsNewestSince(SINCE, 400).map((d) => d.id);
    const [sql] = sqlDuring(() => store.interventionsOf(ids));
    expect(planOf(store, sql!, [JSON.stringify(ids)])).not.toMatch(/SCAN interventions/);
    expect(
      store
        .interventionsOf(ids)
        .map((i) => i.id)
        .sort(),
    ).toEqual(["iv-h0", "iv-h1", "iv-h2", "iv-h3", "iv-h4", "iv-q-last"]);
  });
});

describe("listInterventions by time (2026-12-24)", () => {
  it("reads through an index on ts, in the order the full sort gave", () => {
    const store = open();
    seed(store);
    for (let i = 0; i < 5; i++) step(store, `h${i}`, SINCE + 10_000, BUSY, { held: true });
    const [sql] = sqlDuring(() => store.listInterventions({ sinceTs: SINCE, limit: 3 }));
    expect(planOf(store, sql!, [SINCE, 3])).not.toMatch(/SCAN interventions/);
    const all = store.listInterventions({});
    expect(store.listInterventions({ sinceTs: SINCE, limit: 3 })).toEqual(
      all.filter((i) => i.ts >= SINCE).slice(0, 3),
    );
    expect(store.listInterventions({ state: "open", sinceTs: SINCE })).toEqual(
      all.filter((i) => i.ts >= SINCE && i.state === "open"),
    );
  });
});
