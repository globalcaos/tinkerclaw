// FORK 2026-12-13 — the role ledger (role-ledger.ts, store role_calls / role_runs, runtime wiring, thalamus.roleLedger).
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { getCallRouter, type ThalamusBoardLike } from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, describe, expect, it } from "vitest";
import { NOW, OPUS, R, supplies } from "../../../src/shared/thalamus-v4.test-support.js";
import {
  createCacheFeed,
  newLedgerHolder,
  type AgentEventLike,
  type CallEnd,
} from "../src/cache-feed.js";
import { parseConfig } from "../src/config.js";
import { createLiveGrader, gradable } from "../src/live-grade.js";
import {
  assembleObjectives,
  cardStepOf,
  createDeskReader,
  createRoleRecorder,
  deriveRole,
  effortEventOf,
  gradeFromLogLine,
  isCheckCall,
  parseDesk,
  sharedRootTotals,
  ticketLinksOf,
  type Desk,
  type RoleCallRow,
  type RoleReads,
  type RoleRunRow,
  type SessionInfo,
} from "../src/role-ledger.js";
import { createRuntime, type RuntimeDeps } from "../src/runtime.js";
import { SCHEMA_VERSION, ThalamusStore } from "../src/store.js";

const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "thalamus-role-"));
  dirs.push(d);
  return d;
};

const ROOT = "agent:main:tinker:root1";
const TK1 = "agent:main:tinker:tk1";
const TK2 = "agent:main:tinker:tk2";
const TKS = "agent:main:tinker:tks1";
const M1 = "agent:main:tinker:m1";
const S1 = "agent:main:tinker:s1";
const SUB1 = "agent:main:subagent:aaaa";
const SUB2 = "agent:main:subagent:bbbb";
const SUB3 = "agent:main:subagent:cccc";
// Spawned by the spawn CLI (re-review N2/N3): --parent names the spawner, --chat is walked up to the ticket.
const SUB_CLI2 = "agent:main:subagent:dddd";
const SUB_SINK = "agent:main:subagent:eeee";
const SINK = "agent:main:orchestrator";

/** A desk with one area (research), its root, a filed ticket, a requested ticket, and two chains. */
function deskFixture(): Desk {
  const state = {
    tabs: [
      { id: "t-root", sessionKey: ROOT },
      { id: "t-tk1", sessionKey: TK1 },
      { id: "t-tks", sessionKey: TKS },
      { id: "t-m", sessionKey: M1 },
      { id: "t-s", sessionKey: S1 },
    ],
    choices: {
      "areas:book": JSON.stringify({
        on: true,
        areas: [{ id: "main" }, { id: "research" }],
        roots: { research: ROOT },
        tabs: { "t-tk1": "research" },
        chats: {},
      }),
      "loop:chains": JSON.stringify([
        { master: "t-m", slave: "t-s" },
        { master: "t-tk1", slave: "t-tks" },
      ]),
    },
  };
  const requests = {
    requests: [{ op: "ticket", masterKey: ROOT, slaveKey: TK2, at: NOW }],
  };
  return parseDesk(state, requests, NOW);
}

const entries: Record<string, SessionInfo> = {
  [SUB1]: { spawnDepth: 1, spawnedBy: TK1 },
  [SUB2]: { spawnDepth: 2, spawnedBy: SUB1 },
  [SUB_CLI2]: { spawnDepth: 2, spawnedBy: SUB1, chatSessionKey: TK1 },
  [SUB_SINK]: { spawnDepth: 1, spawnedBy: SINK, chatSessionKey: TK1 },
};
const entryOf = (k: string) => entries[k];
const CARDS = {
  v: 1,
  area: "research",
  cards: [
    { id: "c-old", steps: [{ id: "s-x", ticket: { key: TK1 }, changedAt: 1 }] },
    {
      id: "c1",
      title: "never stored",
      steps: [{ id: "s1", label: "never stored", ticket: { key: "tinker:tk1" }, changedAt: 5 }],
    },
  ],
};
const reads = (): RoleReads => ({
  desk: () => deskFixture(),
  entryOf,
  cards: (area) => (area === "research" ? CARDS : undefined),
});

describe("role derivation, read the way model-selection and agent-command read it", () => {
  const desk = deskFixture();
  const cases: Array<[string, string, string, string | null, string | null, string | null]> = [
    // key, role, source, parent, ticket, area
    [ROOT, "megachat", "area-root", null, null, "research"],
    ["tinker:tk1", "worker", "ticket", ROOT, TK1, "research"],
    [TK2, "worker", "ticket", ROOT, TK2, "research"],
    [TKS, "slave", "chain-slave", TK1, TK1, "research"],
    [M1, "worker", "chain-master", null, null, null],
    [S1, "slave", "chain-slave", M1, null, null],
    [SUB1, "worker", "subagent-depth", TK1, TK1, "research"],
    [SUB2, "slave", "subagent-depth", SUB1, TK1, "research"],
    [SUB3, "subagent", "subagent-no-depth", null, null, null],
    // N2: a real spawner beats the top chat; the headless sink does not.
    [SUB_CLI2, "slave", "subagent-depth", SUB1, TK1, "research"],
    [SUB_SINK, "worker", "subagent-depth", TK1, TK1, "research"],
    ["agent:main:cron:nightly:run:7", "cron", "cron-key", null, null, null],
    ["agent:main:main", "other", "none", null, null, null],
    ["temp:jev-explain:x", "other", "none", null, null, null],
  ];
  it.each(cases)("%s is %s (%s)", (key, role, source, parent, ticket, area) => {
    const r = deriveRole(key, desk, entryOf);
    expect(r).toMatchObject({ role, source, parentSession: parent, ticket, area });
  });

  it("keeps the ticket of a chat that is also chained under its own root", () => {
    const chained: Desk = { ...desk, chains: [{ master: ROOT, slave: TK1 }] };
    expect(deriveRole(TK1, chained, entryOf)).toMatchObject({
      role: "slave",
      source: "chain-slave",
      parentSession: ROOT,
      area: "research",
      rootSession: ROOT,
      ticket: TK1,
    });
    // What that chat spawns still serves the ticket.
    expect(deriveRole(SUB1, chained, entryOf).ticket).toBe(TK1);
  });

  it("keeps a sub-agent's unknown depth null and never guesses it", () => {
    expect(deriveRole(SUB3, desk, entryOf).spawnDepth).toBeNull();
    expect(deriveRole(SUB2, desk, entryOf).spawnDepth).toBe(2);
  });

  it("reads no root and no ticket when the area switch is off", () => {
    const off = parseDesk(
      { choices: { "areas:book": JSON.stringify({ on: false, areas: [] }) } },
      {},
      NOW,
    );
    expect(deriveRole(ROOT, off, entryOf).role).toBe("other");
  });

  it("finds the Tasks card and step whose step points at the ticket, newest step first, ids only", () => {
    expect(cardStepOf(CARDS, TK1)).toEqual({ card: "c1", step: "s1" });
    expect(cardStepOf(CARDS, TK2)).toBeNull();
    expect(cardStepOf(undefined, TK1)).toBeNull();
  });
});

describe("small readers", () => {
  it("knows the ticket tool when its path is quoted for the shell", () => {
    const tool = "node '/home/u/My files/openclaw-ticket.mjs'";
    expect(ticketLinksOf({ command: `${tool} send tk1 /tmp/b.md --ask "go"` })).toEqual([
      { key: "tk1", kind: "root-spec" },
    ]);
    expect(ticketLinksOf({ command: `${tool} read tk1 2` })).toEqual([
      { key: "tk1", kind: "root-verify" },
    ]);
  });

  it("counts test, build and verify commands as checks, and nothing else", () => {
    expect(isCheckCall({ command: "cd x && pnpm vitest run a.test.ts" })).toBe(true);
    expect(isCheckCall({ command: "~/.local/bin/minion test -- pnpm build" })).toBe(true);
    expect(isCheckCall({ command: "bash scripts/verify-live.sh" })).toBe(true);
    expect(isCheckCall({ command: "git status" })).toBe(false);
    expect(isCheckCall({ command: "cat latest.txt" })).toBe(false);
    expect(isCheckCall({ file_path: "/x/test.ts" })).toBe(false);
  });

  it.each([
    "git add scripts/verify-live.sh",
    'git commit -m "run && pnpm test "',
    'echo "then; pnpm test"',
    "chmod +x scripts/verify-live.sh",
    "FOO=1 /bin/cat verify.log",
    "pkill -f vitest",
  ])("does not count a command that only names a check: %s", (command) => {
    expect(isCheckCall({ command })).toBe(false);
  });

  it.each([
    "git stash; pnpm test",
    'echo "a; b" && pnpm test',
    "(cd x && pnpm test)",
    "FOO=1 pnpm test",
    "ls *.test.ts | xargs pnpm vitest run",
    "cat a.txt\npnpm tsgo",
  ])("counts a check that runs beside one of those: %s", (command) => {
    expect(isCheckCall({ command })).toBe(true);
  });

  it("takes the effective effort only from an applied or unchanged handshake", () => {
    const base = { phase: "effort", turnRunId: "t1", requestId: "q", latencyMs: 12.4 };
    const applied = effortEventOf("r", {
      ...base,
      selected: { level: "high", ultracode: false, source: "thalamus" },
      sent: true,
      applied: { effort: "high", ultracode: false },
      outcome: "applied",
    });
    expect(applied).toMatchObject({
      turnRunId: "t1",
      selected: "high",
      effective: "high",
      latencyMs: 12,
    });
    const late = effortEventOf("r", {
      ...base,
      selected: { level: "max" },
      sent: true,
      applied: { effort: "max" },
      outcome: "late",
    });
    expect(late).toMatchObject({ selected: "max", effective: null, outcome: "late" });
    expect(effortEventOf("r", { phase: "final-text" })).toBeUndefined();
  });

  it("reads the real grader's verdict line: empty, unproven, retry and corrected", () => {
    const lines: string[] = [];
    const g = createLiveGrader({
      modelsOf: () => [OPUS],
      mark: () => 1,
      log: (l) => void lines.push(l),
      now: () => NOW,
      later: (fn) => fn(),
    });
    const s = "agent:main:tinker:x";
    g.onToolStart("a");
    g.onAssistantText("a", "here is the table");
    g.onEnd("a", s, "end"); // earns text and tool trust, no verdict
    g.onEnd("b", s, "end"); // no text at all
    g.onAssistantText("c", "I have fixed it and it is live");
    g.onEnd("c", s, "end"); // a claim with no tool call
    g.onEnd("d", s, "error");
    g.onOwnerPrompt(s, "it is still not working", undefined);
    const got = lines.map(gradeFromLogLine).filter(Boolean);
    expect(got).toEqual([
      { runId: "b", outcome: "empty", reason: "empty-final" },
      { runId: "c", outcome: "unproven", reason: "claim-without-tool-call" },
      // Review finding 4: an error end reads as `error`, not as a retry.
      { runId: "d", outcome: "error", reason: "ended-on-error" },
      { runId: "d", outcome: "corrected", reason: "owner-says-still-wrong" },
    ]);
  });
});

describe("the store", () => {
  it("adds the role tables to an old-schema file in place and leaves its rows and version alone", () => {
    const path = join(tmp(), "old.sqlite");
    // A file as an older build left it: no role tables, one decision with its outcome.
    const old = new Database(path);
    old.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta VALUES('schema_version','2');
      CREATE TABLE decisions(id TEXT PRIMARY KEY, ts INT, session TEXT, run_id TEXT, call_index INT, lane TEXT, mode TEXT,
        task_read TEXT, step_read TEXT, situation_ref TEXT, dial_idx INT, private INT, degraded INT,
        incumbent TEXT, chosen TEXT, chosen_effort TEXT, chosen_feed TEXT, pick TEXT, pick_effort TEXT,
        switch_kind TEXT, switch_reason TEXT, n_star REAL, applied INT, would_change INT,
        price REAL, incumbent_price REAL, money_basis TEXT, reserved_reason TEXT,
        options_json TEXT, vetoes_json TEXT, ladder_json TEXT, compute_ms REAL);
      CREATE TABLE outcomes(decision_id TEXT PRIMARY KEY, ts INT, actual_model TEXT,
        input INT, cache_read INT, cache_write INT, output INT, duration_ms INT, ttft_ms INT,
        stop_reason TEXT, outcome TEXT, refused INT, money_basis TEXT);
      INSERT INTO decisions(id,ts,session,run_id,call_index,lane,mode,chosen) VALUES('r0:0',1,'agent:main:tinker:old','r0',0,'embedded','shadow','x/y');
      INSERT INTO outcomes(decision_id,ts,actual_model,duration_ms,outcome) VALUES('r0:0',1,'x/y',0,'done');`);
    old.close();

    const store = new ThalamusStore(path);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.getDecision("r0:0")).toMatchObject({
      runId: "r0",
      chosen: "x/y",
      lane: "embedded",
    });
    expect(store.getOutcome("r0:0")).toMatchObject({ duration_ms: 0, outcome: "done" });
    expect(store.listRoleCalls({ sinceTs: 0 })).toEqual([]);
    expect(store.listRoleRuns({ sinceTs: 0 })).toEqual([]);
    store.close();
    const raw = new Database(path, { readonly: true });
    const tables = (
      raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
        name: string;
      }>
    ).map((t) => t.name);
    raw.close();
    expect(tables).toEqual(
      expect.arrayContaining(["role_calls", "role_runs", "decisions", "outcomes"]),
    );
  });

  it("keeps the role rows across a restart (close and reopen)", () => {
    const path = join(tmp(), "t.sqlite");
    let clock = NOW;
    const s1 = new ThalamusStore(path);
    const rec = createRoleRecorder({
      sink: () => s1,
      reads: reads(),
      now: () => clock,
      defer: (fn) => fn(),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
    rec.onRunStart("r1", TK1, NOW);
    rec.onCallEnd(
      {
        runId: "r1",
        callIndex: 0,
        input: 10,
        cacheRead: 90,
        cacheWrite: 5,
        output: 7,
        modelKey: OPUS,
        endedAt: NOW + 800,
      },
      { id: "r1:0", ts: NOW, session: TK1, chosen: OPUS, chosenEffort: "high" },
    );
    clock = NOW + 1000;
    rec.onRunEnd("r1", TK1, "end");
    s1.close();

    const s2 = new ThalamusStore(path);
    expect(s2.listRoleCalls({ sinceTs: 0 })).toEqual([
      expect.objectContaining({
        decisionId: "r1:0",
        role: "worker",
        ticket: TK1,
        card: "c1",
        step: "s1",
        durationMs: 800,
        durationSource: "route",
        requestedModel: OPUS,
        requestedEffort: "high",
        effectiveModel: OPUS,
        effectiveEffort: null,
      }),
    ]);
    expect(s2.listRoleRuns({ sinceTs: 0 })).toEqual([
      expect.objectContaining({
        runId: "r1",
        // Review finding 4: never "done"; the grade window is still open.
        outcome: null,
        gradeDueTs: NOW + 1000 + 6 * 3_600_000,
        ended: "end",
        startTs: NOW,
        endTs: NOW + 1000,
      }),
    ]);
    s2.close();
  });

  it("drops role rows with the decisions they belong to", () => {
    const s = new ThalamusStore(":memory:");
    let clock = NOW;
    const rec = createRoleRecorder({
      sink: () => s,
      reads: reads(),
      now: () => clock,
      defer: (fn) => fn(),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
    const turn = (runId: string, ts: number) => {
      clock = ts;
      rec.onRunStart(runId, ROOT, ts);
      rec.onToolStart(runId, { command: "openclaw-ticket.mjs read tk1" }, "t");
      rec.onCallEnd(
        {
          runId,
          callIndex: 0,
          input: 1,
          cacheRead: 1,
          cacheWrite: 1,
          output: 1,
          modelKey: OPUS,
          endedAt: ts,
        },
        { id: `${runId}:0`, ts, session: ROOT, chosen: OPUS, chosenEffort: "high" },
      );
      rec.onRunEnd(runId, ROOT, "end");
    };
    turn("old", NOW);
    turn("new", NOW + 10_000);
    const kept = () =>
      [
        s.listRoleCalls({ sinceTs: 0 }),
        s.listRoleRuns({ sinceTs: 0 }),
        s.listRoleLinks({ sinceTs: 0 }),
      ].map((rows) => rows.map((r) => r.runId));
    expect(kept()).toEqual([
      ["old", "new"],
      ["old", "new"],
      ["old", "new"],
    ]);
    s.pruneDecisions(NOW + 5_000);
    expect(kept()).toEqual([["new"], ["new"], ["new"]]);
    s.close();
  });

  it("reads every call and run of its window, not only the first 50,000", () => {
    const path = join(tmp(), "big.sqlite");
    new ThalamusStore(path).close();
    const n = 50_001;
    const raw = new Database(path);
    const many = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";
    raw
      .prepare(
        `${many} INSERT INTO role_calls(decision_id, ts, run_id, call_index, session, role, ticket)
         SELECT 'r' || i || ':0', i, 'r' || i, 0, ?, 'worker', ? FROM n`,
      )
      .run(n, TK1, TK1);
    raw
      .prepare(
        `${many} INSERT INTO role_runs(run_id, ts, session, role, ticket) SELECT 'r' || i, i, ?, 'worker', ? FROM n`,
      )
      .run(n, TK1, TK1);
    raw.close();
    const s = new ThalamusStore(path);
    expect(s.listRoleCalls({ sinceTs: 0 }).at(-1)).toMatchObject({ runId: `r${n}` });
    expect(s.listRoleRuns({ sinceTs: 0 }).at(-1)).toMatchObject({ runId: `r${n}` });
    expect(s.listRoleCalls({ sinceTs: 0, limit: 2 })).toHaveLength(2);
    s.close();
  });

  it("folds a ticket with more calls and runs than one function call can take", () => {
    const place = {
      role: "worker",
      source: "ticket",
      parentSession: ROOT,
      spawnDepth: null,
      area: "a1",
      rootSession: ROOT,
      ticket: TK1,
      card: null,
      step: null,
      runId: "r1",
      session: TK1,
      parentRun: null,
    } as const;
    const call: RoleCallRow = {
      ...place,
      decisionId: "r1:0",
      ts: NOW,
      callIndex: 0,
      requestedModel: OPUS,
      requestedEffort: null,
      effectiveModel: OPUS,
      effectiveModelSource: "route",
      effectiveEffort: null,
      input: 1,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1,
      startedAt: NOW,
      endedAt: NOW,
      durationMs: 0,
      durationSource: "route",
    };
    const run: RoleRunRow = {
      ...place,
      ts: NOW,
      startTs: NOW,
      endTs: NOW,
      ended: "end",
      outcome: null,
      outcomeReason: null,
      ownerCorrection: null,
      gradeDueTs: null,
      retries: 0,
      toolCalls: null,
      checks: null,
      ownerPromptTs: NOW - 5,
      ownerTurn: false,
    };
    // The main thread takes about 125,000 arguments; a test worker, with its larger stack, about 500,000.
    const many = 600_000;
    const answer = { session: ROOT, ownerPromptTs: NOW - 5, endTs: NOW + 10, ended: "end" };
    expect(
      assembleObjectives(Array(many).fill(call), Array(many).fill(run), [answer]),
    ).toMatchObject([{ ticket: TK1, totals: { calls: many, runs: many }, elapsedMs: 15 }]);
  });
});

describe("the recorder: a ticket served by a worker and two sub-agents, and the owner's wait", () => {
  it("builds the tree, joins effort, grades, checks, and measures the wait from his prompt to the root's answer", () => {
    const store = new ThalamusStore(":memory:");
    let clock = NOW;
    const rec = createRoleRecorder({
      sink: () => store,
      reads: reads(),
      now: () => clock,
      defer: (fn) => fn(),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
    const call = (
      runId: string,
      i: number,
      session: string,
      ts: number,
      endedAt: number,
      startedAt?: number,
    ) =>
      rec.onCallEnd(
        {
          runId,
          callIndex: i,
          input: 100,
          cacheRead: 1000,
          cacheWrite: 10,
          output: 50,
          modelKey: OPUS,
          endedAt,
          ...(startedAt !== undefined ? { startedAt } : {}),
        },
        { id: `${runId}:${i}`, ts, session, chosen: OPUS, chosenEffort: "medium" },
      );

    // The owner asks the root at NOW; the root hands the ticket over and ends its turn.
    rec.onOwnerPrompt(ROOT, "root-a");
    call("root-a", 0, ROOT, NOW + 10, NOW + 900);
    clock = NOW + 1_000;
    rec.onRunEnd("root-a", ROOT, "end");

    // The ticket's worker: effort handshake applied, one test run, two calls (one with a send mark).
    clock = NOW + 2_000;
    rec.onRunStart("tk-run", TK1, NOW + 2_000);
    rec.onEffort(
      effortEventOf("tk-run", {
        phase: "effort",
        turnRunId: "tk-run",
        selected: { level: "high", ultracode: false, source: "thalamus" },
        sent: true,
        applied: { effort: "high", ultracode: false },
        outcome: "applied",
        latencyMs: 300,
      })!,
    );
    rec.onToolStart("tk-run", { command: "pnpm vitest run x.test.ts" }, "c1");
    rec.onToolResult("tk-run", "c1", false);
    rec.onToolStart("tk-run", { command: "ls" }, "c2");
    call("tk-run", 0, TK1, NOW + 2_000, NOW + 5_000, NOW + 2_100);
    // A sub-agent spawned while the worker's run is open; its child at depth 2 never gets an effort event.
    rec.onRunStart("sub1-run", SUB1, NOW + 3_000);
    call("sub1-run", 0, SUB1, NOW + 3_000, NOW + 4_000);
    rec.onRunStart("sub2-run", SUB2, NOW + 3_500);
    call("sub2-run", 0, SUB2, NOW + 3_500, NOW + 3_900);
    clock = NOW + 4_100;
    rec.onRunEnd("sub2-run", SUB2, "end");
    rec.onRunEnd("sub1-run", SUB1, "end");
    call("tk-run", 1, TK1, NOW + 5_000, NOW + 6_000);
    clock = NOW + 6_100;
    rec.onRunEnd("tk-run", TK1, "end");
    // The grader later says the sub-agent's run claimed work it never did.
    rec.onGradeLine(
      `[thalamus] live-grade run=sub1-run session=${SUB1} model=${OPUS} verdict=failed outcome=retry reason=claim-without-tool-call marked=1`,
    );

    // The ticket wakes the root, which answers the owner at NOW + 9 s.
    clock = NOW + 8_000;
    rec.onRunStart("root-b", ROOT, NOW + 8_000);
    call("root-b", 0, ROOT, NOW + 8_000, NOW + 8_900);
    clock = NOW + 9_000;
    rec.onRunEnd("root-b", ROOT, "end");

    const calls = store.listRoleCalls({ sinceTs: 0 });
    const runs = store.listRoleRuns({ sinceTs: 0 });
    const byCall = new Map(calls.map((c) => [c.decisionId, c]));
    expect(byCall.get("tk-run:0")).toMatchObject({
      durationMs: 2_900,
      durationSource: "send",
      effectiveEffort: "high",
      requestedEffort: "medium",
      card: "c1",
      step: "s1",
    });
    expect(byCall.get("sub1-run:0")).toMatchObject({
      role: "worker",
      parentRun: "tk-run",
      ticket: TK1,
    });
    expect(byCall.get("sub2-run:0")).toMatchObject({
      role: "slave",
      parentRun: "sub1-run",
      effectiveEffort: null,
      spawnDepth: 2,
    });
    const run = (id: string) => runs.find((r) => r.runId === id)!;
    expect(run("tk-run")).toMatchObject({
      checks: 1,
      toolCalls: 2,
      outcome: null,
      ownerPromptTs: NOW,
    });
    expect(run("sub1-run")).toMatchObject({
      outcome: "unproven",
      outcomeReason: "claim-without-tool-call",
    });
    expect(run("sub2-run")).toMatchObject({ checks: null, toolCalls: null });
    expect(run("root-a")).toMatchObject({ role: "megachat", ownerTurn: true, ownerPromptTs: NOW });
    expect(run("root-b")).toMatchObject({ ownerTurn: false, ownerPromptTs: NOW });

    const [obj] = assembleObjectives(calls, runs, store.listRootRuns([ROOT], 0));
    expect(obj).toMatchObject({
      ticket: TK1,
      area: "research",
      card: "c1",
      step: "s1",
      root: ROOT,
      ownerPromptTs: NOW,
      elapsedMs: 9_000,
    });
    expect(obj!.nodes.map((n) => [n.session, n.role, n.depth])).toEqual([
      [TK1, "worker", 1],
      [SUB1, "worker", 2],
      [SUB2, "slave", 3],
    ]);
    expect(obj!.totals).toMatchObject({
      calls: 4,
      runs: 3,
      failedRuns: 1,
      checks: 1,
      tokens: { uncached: 400, cacheRead: 4000, cacheWrite: 40, output: 200 },
      effort: { effective: { high: 2, unknown: 2 }, requested: { medium: 4 } },
    });
    // The root's own cost is not split across tickets: it shows in byRole, not inside the objective.
    expect(store.roleTotals(0).find((r) => r.role === "megachat")).toMatchObject({
      calls: 2,
      runs: 2,
    });
    store.close();
  });

  it("leaves what it did not see null: a cron run's outcome, a run outside any area's wait", () => {
    const store = new ThalamusStore(":memory:");
    const rec = createRoleRecorder({
      sink: () => store,
      reads: reads(),
      now: () => NOW,
      defer: (fn) => fn(),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
    rec.onRunEnd("cron-1", "agent:main:cron:nightly:run:1", "end");
    rec.onRunEnd("main-1", "agent:main:main", "end");
    const runs = store.listRoleRuns({ sinceTs: 0 });
    expect(runs.find((r) => r.runId === "cron-1")).toMatchObject({
      role: "cron",
      outcome: null,
      ownerCorrection: null,
      ownerPromptTs: null,
      checks: null,
    });
    expect(runs.find((r) => r.runId === "main-1")).toMatchObject({
      role: "other",
      area: null,
      ticket: null,
    });
    store.close();
  });
});

// ─── through the runtime: the bus, the router and the gateway method ──────────────────────────────────────────

const board = (): ThalamusBoardLike => ({
  rungs: [R.opus, R.sonnet, R.haiku, R.grok],
  supplies: supplies(),
  contextWindowFor: () => 1_000_000,
  dialIdx: 3,
  builtAtMs: NOW,
});

function make(over: Partial<RuntimeDeps> = {}) {
  const dataDir = join(tmp(), "data");
  const listeners: Array<(e: AgentEventLike) => void> = [];
  const rt = createRuntime({
    config: parseConfig({ dataDir, mode: "shadow" }),
    extensionRoot,
    gatewayPort: 18789,
    gatewayCfg: () => ({}),
    onAgentEvent: (l) => {
      listeners.push(l);
      return () => void listeners.splice(listeners.indexOf(l), 1);
    },
    broadcast: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    now: () => NOW,
    readBoard: () => board(),
    handPicked: () => false,
    listing: () => [],
    attribute: () => [],
    defer: (fn) => fn(),
    roleReads: reads(),
    ...over,
  });
  stops.push(() => rt.stop());
  const emit = (e: Partial<AgentEventLike> & { sessionKey?: string }) =>
    listeners.forEach((l) => l({ runId: "run-1", stream: "call", ts: NOW, data: {}, ...e }));
  const route = (runId: string, callIndex: number, sessionKey: string) =>
    getCallRouter()!.observe({
      model: {},
      context: { messages: [{ role: "user", content: "build the thing" }] },
      meta: { runId, sessionKey, provider: "claude-code", model: "claude-opus-5" },
      callIndex,
    });
  return { rt, dataDir, emit, route };
}

describe("through the runtime", () => {
  it("measures real call time from a fake feed and leaves outcomes.duration_ms as it was", async () => {
    const t = make();
    await t.rt.start();
    t.route("run-1", 0, TK1);
    t.emit({ data: { phase: "send", callIndex: 0, t: NOW + 100 } });
    t.emit({
      data: {
        phase: "end",
        callIndex: 0,
        t: NOW + 2_600,
        input: 5,
        cacheRead: 9,
        cacheWrite: 300,
        output: 40,
      },
    });
    t.route("run-1", 1, TK1);
    t.emit({
      data: {
        phase: "end",
        callIndex: 1,
        t: NOW + 1_500,
        input: 1,
        cacheRead: 2,
        cacheWrite: 3,
        output: 4,
      },
    });
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    const calls = store.listRoleCalls({ sinceTs: 0 });
    expect(calls.map((c) => [c.decisionId, c.durationMs, c.durationSource])).toEqual([
      ["run-1:0", 2_500, "send"],
      ["run-1:1", 1_500, "route"],
    ]);
    // Shadow rule: the learning input that feeds live routing is untouched.
    expect(store.getOutcome("run-1:0")).toMatchObject({ duration_ms: 0 });
    store.close();
  });

  it("joins the effort event to the turn's calls, before and after it arrives, and answers thalamus.roleLedger", async () => {
    const t = make();
    await t.rt.start();
    t.emit({ stream: "lifecycle", data: { phase: "start" }, sessionKey: TK1 });
    t.route("run-1", 0, TK1);
    t.emit({
      data: { phase: "end", callIndex: 0, input: 5, cacheRead: 9, cacheWrite: 1, output: 4 },
    });
    t.emit({
      stream: "lifecycle",
      data: {
        phase: "effort",
        turnRunId: "run-1",
        requestId: "q1",
        selected: { level: "high", ultracode: false, source: "thalamus" },
        sent: true,
        applied: { effort: "high", ultracode: false },
        outcome: "applied",
        latencyMs: 250,
      },
    });
    t.route("run-1", 1, TK1);
    t.emit({
      data: { phase: "end", callIndex: 1, input: 5, cacheRead: 9, cacheWrite: 1, output: 4 },
    });
    t.emit({
      stream: "tool",
      data: { phase: "start", name: "Bash", toolCallId: "x", args: { command: "pnpm test" } },
    });
    // Review finding 4: a check counts at its result.
    t.emit({ stream: "tool", data: { phase: "result", name: "Bash", toolCallId: "x" } });
    t.emit({ stream: "lifecycle", data: { phase: "end" } });

    const out = t.rt.roleLedger({ sinceTs: 0 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.objectives).toHaveLength(1);
    const [o] = out.objectives;
    expect(o).toMatchObject({ ticket: TK1, area: "research", card: "c1", step: "s1", root: ROOT });
    expect(o!.totals.effort.effective).toEqual({ high: 2 });
    expect(o!.totals).toMatchObject({ calls: 2, runs: 1, checks: 1 });
    expect(out.byRole).toEqual([expect.objectContaining({ role: "worker", calls: 2, runs: 1 })]);
    // No text of any kind: the card's title and the step's label never leave the Tasks file.
    expect(JSON.stringify(out)).not.toContain("never stored");
    expect(JSON.stringify(out)).not.toContain("build the thing");

    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    expect(store.listRoleRuns({ sinceTs: 0 })[0]).toMatchObject({ runId: "run-1", checks: 1 });
    store.close();
  });

  it("answers not-running before it starts", () => {
    const t = make();
    expect(t.rt.roleLedger()).toEqual({ ok: false, error: "not-running" });
  });
});

// ─── review fixes (reports/review.report.md, findings 4, 5, 8, 12) ──────────────────────────────────────────────

describe("review fixes", () => {
  const HOUR = 3_600_000;
  const recorder = (store: ThalamusStore, c: { t: number }) =>
    createRoleRecorder({
      sink: () => store,
      reads: reads(),
      now: () => c.t,
      defer: (fn) => fn(),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
  type Rec = ReturnType<typeof recorder>;
  const callEnd = (rec: Rec, runId: string, i: number, session: string, ts: number) =>
    rec.onCallEnd(
      {
        runId,
        callIndex: i,
        input: 10,
        cacheRead: 100,
        cacheWrite: 1,
        output: 5,
        modelKey: OPUS,
        endedAt: ts + 100,
      },
      { id: `${runId}:${i}`, ts, session, chosen: OPUS, chosenEffort: "high" },
    );
  const runsOf = (store: ThalamusStore) =>
    Object.fromEntries(store.listRoleRuns({ sinceTs: 0 }).map((r) => [r.runId, r]));

  it("B4: never says done before the grade window closes; error, ended-clean and a later verdict", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("a", TK1, NOW);
    c.t = NOW + 1_000;
    rec.onRunEnd("a", TK1, "end");
    rec.onRunStart("b", TK1, NOW + 2_000);
    c.t = NOW + 3_000;
    rec.onRunEnd("b", TK1, "error");
    rec.onRunEnd("cron", "agent:main:cron:x:run:1", "end");
    let runs = runsOf(store);
    expect(runs.a).toMatchObject({
      outcome: null,
      ownerCorrection: null,
      gradeDueTs: NOW + 1_000 + 6 * HOUR,
    });
    expect(runs.b).toMatchObject({ outcome: "error", gradeDueTs: null });
    expect(runs.cron).toMatchObject({ outcome: null, gradeDueTs: null });

    // His next prompt in that chat closes the window of a run that got no negative verdict.
    c.t = NOW + 5_000;
    rec.onOwnerPrompt(TK1, "c");
    runs = runsOf(store);
    expect(runs.a).toMatchObject({
      outcome: "ended-clean",
      outcomeReason: "no-negative-verdict:next-owner-prompt",
      ownerCorrection: false,
      gradeDueTs: null,
    });
    expect(runs.b).toMatchObject({ outcome: "error" });
    // A negative verdict that comes later still wins.
    rec.onGradeLine(
      `[thalamus] live-grade run=a session=${TK1} model=${OPUS} verdict=failed outcome=corrected reason=owner-says-still-wrong marked=1`,
    );
    expect(runsOf(store).a).toMatchObject({ outcome: "corrected", ownerCorrection: true });

    // A run nobody prompts after closes when 6 h have passed, not before.
    rec.onRunStart("d", SUB1, NOW + 6_000);
    c.t = NOW + 7_000;
    rec.onRunEnd("d", SUB1, "end");
    c.t = NOW + 7_000 + 6 * HOUR - 1;
    rec.settle();
    expect(runsOf(store).d).toMatchObject({ outcome: null });
    c.t = NOW + 7_000 + 6 * HOUR;
    rec.settle();
    expect(runsOf(store).d).toMatchObject({
      outcome: "ended-clean",
      outcomeReason: "no-negative-verdict:6h",
    });
    // The grader's error line reads as an error, not as a retry.
    expect(
      gradeFromLogLine(
        `[thalamus] live-grade run=e session=${TK1} model=${OPUS} verdict=failed outcome=retry reason=ended-on-error marked=1`,
      ),
    ).toEqual({ runId: "e", outcome: "error", reason: "ended-on-error" });
    store.close();
  });

  it("B4: the owner's wait needs a root answer after the objective's last run (reviewer's probe)", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW + 100 };
    const rec = recorder(store, c);
    rec.onOwnerPrompt(ROOT, "r");
    rec.onRunStart("r", ROOT, NOW + 100);
    rec.onRunStart("tk", TK1, NOW + 101);
    callEnd(rec, "tk", 0, TK1, NOW + 101);
    c.t = NOW + 102;
    rec.onRunEnd("r", ROOT, "end");
    c.t = NOW + 110;
    rec.onRunEnd("tk", TK1, "error");
    const fold = () =>
      assembleObjectives(
        store.listRoleCalls({ sinceTs: 0 }),
        store.listRoleRuns({ sinceTs: 0 }),
        store.listRootRuns([ROOT], 0),
      ).find((o) => o.ticket === TK1)!;
    expect(runsOf(store).tk).toMatchObject({ ended: "error", outcome: "error" });
    expect(fold()).toMatchObject({ ownerPromptTs: NOW + 100, elapsedMs: null });
    // The root answers after the ticket's run: that is when he heard back.
    rec.onRunStart("r2", ROOT, NOW + 150);
    c.t = NOW + 200;
    rec.onRunEnd("r2", ROOT, "end");
    expect(fold()).toMatchObject({ ownerPromptTs: NOW + 100, elapsedMs: 100 });
    store.close();
  });

  it("B4: counts the root's spec and verify calls toward the ticket they name; a run naming two is shared, counted once", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onOwnerPrompt(ROOT, "spec");
    rec.onRunStart("spec", ROOT, NOW);
    rec.onToolStart(
      "spec",
      {
        command:
          'node ~/src/tinkerclaw/scripts/openclaw-ticket.mjs send tinker:tk1 /tmp/b.md --ask "go"',
      },
      "t1",
    );
    callEnd(rec, "spec", 0, ROOT, NOW + 10);
    c.t = NOW + 500;
    rec.onRunEnd("spec", ROOT, "end");
    rec.onRunStart("w", TK1, NOW + 600);
    callEnd(rec, "w", 0, TK1, NOW + 600);
    c.t = NOW + 900;
    rec.onRunEnd("w", TK1, "end");
    // One root run reads both tickets: shared.
    rec.onRunStart("both", ROOT, NOW + 1_000);
    rec.onToolStart(
      "both",
      { command: "node openclaw-ticket.mjs read tk1 2 && node openclaw-ticket.mjs read tk2" },
      "t2",
    );
    callEnd(rec, "both", 0, ROOT, NOW + 1_000);
    callEnd(rec, "both", 1, ROOT, NOW + 1_100);
    c.t = NOW + 1_500;
    rec.onRunEnd("both", ROOT, "end");
    rec.onRunStart("v", ROOT, NOW + 2_000);
    rec.onToolStart("v", { command: "openclaw-ticket.mjs read agent:main:tinker:tk1" }, "t3");
    callEnd(rec, "v", 0, ROOT, NOW + 2_000);
    c.t = NOW + 2_500;
    rec.onRunEnd("v", ROOT, "end");
    // Root chatter with no ticket it can name stays out.
    rec.onRunStart("chat", ROOT, NOW + 3_000);
    rec.onToolStart("chat", { command: 'openclaw-ticket.mjs send "$ticket" "$brief"' }, "t4");
    callEnd(rec, "chat", 0, ROOT, NOW + 3_000);
    c.t = NOW + 3_500;
    rec.onRunEnd("chat", ROOT, "end");

    const links = store.listRoleLinks({ sinceTs: 0 });
    expect(links.map((l) => `${l.runId} ${l.ticket} ${l.kind}`).sort()).toEqual([
      `both ${TK1} root-verify`,
      `both ${TK2} root-verify`,
      `spec ${TK1} root-spec`,
      `v ${TK1} root-verify`,
    ]);
    const rootCalls = store.listRoleCallsForRuns([...new Set(links.map((l) => l.runId))]);
    const objs = assembleObjectives(
      store.listRoleCalls({ sinceTs: 0 }),
      store.listRoleRuns({ sinceTs: 0 }),
      store.listRootRuns([ROOT], 0),
      { links, calls: rootCalls },
    );
    const o1 = objs.find((o) => o.ticket === TK1)!;
    // w:0, spec:0 and v:0 count; "both" is listed but not counted; "chat" stays out.
    expect(o1.totals.calls).toBe(3);
    expect(o1.totals.tokens.uncached).toBe(30);
    expect(o1.nodes.find((n) => n.session === ROOT)).toMatchObject({
      role: "megachat",
      calls: 2,
      depth: 0,
    });
    expect(o1.rootLinks).toEqual([
      expect.objectContaining({ runId: "spec", kinds: ["root-spec"], shared: false, calls: 1 }),
      expect.objectContaining({ runId: "both", kinds: ["root-verify"], shared: true, calls: 2 }),
      expect.objectContaining({ runId: "v", kinds: ["root-verify"], shared: false, calls: 1 }),
    ]);
    const o2 = objs.find((o) => o.ticket === TK2)!;
    expect(o2.totals.calls).toBe(0);
    expect(o2.rootLinks).toEqual([expect.objectContaining({ runId: "both", shared: true })]);
    expect(sharedRootTotals(links, rootCalls)).toMatchObject({
      runs: 1,
      calls: 2,
      tokens: { uncached: 20 },
    });
    store.close();
  });

  it("B4: counts a check when its tool RESULT comes back without error, not when it starts", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("k", TK1, NOW);
    rec.onToolStart("k", { command: "pnpm vitest run a.test.ts" }, "c1");
    rec.onToolResult("k", "c1", true);
    rec.onToolStart("k", { command: "pnpm build" }, "c2");
    rec.onToolResult("k", "c2", false);
    rec.onToolStart("k", { command: "minion test -- pnpm test" }, "c3"); // never comes back
    rec.onToolStart("k", { command: "ls" }, "c4");
    rec.onToolResult("k", "c4", false);
    c.t = NOW + 100;
    rec.onRunEnd("k", TK1, "end");
    expect(runsOf(store).k).toMatchObject({ toolCalls: 4, checks: 1 });
    store.close();
  });

  it("5: takes the parent's run open at the child's START, keeps it after the parent ends and across a restart", () => {
    const path = join(tmp(), "p.sqlite");
    const c = { t: NOW };
    const s1 = new ThalamusStore(path);
    const rec1 = recorder(s1, c);
    rec1.onRunStart("p", TK1, NOW + 100);
    rec1.onRunStart("ch", SUB1, NOW + 101);
    c.t = NOW + 102;
    rec1.onRunEnd("p", TK1, "end");
    callEnd(rec1, "ch", 0, SUB1, NOW + 103);
    s1.close();
    // A restart: a fresh process, the same file.
    const s2 = new ThalamusStore(path);
    const rec2 = recorder(s2, c);
    callEnd(rec2, "ch", 1, SUB1, NOW + 200);
    c.t = NOW + 300;
    rec2.onRunEnd("ch", SUB1, "end");
    expect(s2.listRoleCalls({ sinceTs: 0 }).map((x) => [x.decisionId, x.parentRun])).toEqual([
      ["ch:0", "p"],
      ["ch:1", "p"],
    ]);
    expect(runsOf(s2).ch).toMatchObject({ parentRun: "p", startTs: NOW + 101 });
    s2.close();
  });

  it("5: leaves the parent run null when two parent runs are open at the child's start, and takes an explicit one", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("p1", TK1, NOW);
    rec.onRunStart("p2", TK1, NOW + 1);
    rec.onRunStart("ch", SUB1, NOW + 2);
    callEnd(rec, "ch", 0, SUB1, NOW + 2);
    rec.onRunStart("ch2", SUB1, NOW + 3, "p1");
    callEnd(rec, "ch2", 0, SUB1, NOW + 3);
    const byId = new Map(store.listRoleCalls({ sinceTs: 0 }).map((x) => [x.runId, x.parentRun]));
    expect(byId.get("ch")).toBeNull();
    expect(byId.get("ch2")).toBe("p1");
    store.close();
  });

  it("N2: a depth-2 CLI spawn's parent run is its spawner's open run, not the ticket's open turn", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("tk-turn", TK1, NOW);
    rec.onRunStart("s1-run", SUB1, NOW + 1);
    rec.onRunStart("s2-run", SUB_CLI2, NOW + 2);
    callEnd(rec, "s2-run", 0, SUB_CLI2, NOW + 2);
    expect(store.listRoleCalls({ sinceTs: 0 })[0]).toMatchObject({
      session: SUB_CLI2,
      parentSession: SUB1,
      parentRun: "s1-run",
      spawnDepth: 2,
      ticket: TK1,
    });
    store.close();
  });

  it("keeps a grade that closed clean when the run's end is written again, but takes an error", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("a", TK1, NOW);
    c.t = NOW + 1_000;
    rec.onRunEnd("a", TK1, "end");
    c.t = NOW + 2_000;
    rec.onOwnerPrompt(TK1, "b");
    const closed = {
      outcome: "ended-clean",
      outcomeReason: "no-negative-verdict:next-owner-prompt",
      ownerCorrection: false,
      gradeDueTs: null,
    };
    expect(runsOf(store).a).toMatchObject(closed);
    // Another process (after a restart) reports the same end.
    recorder(store, c).onRunEnd("a", TK1, "end");
    expect(runsOf(store).a).toMatchObject(closed);
    recorder(store, c).onRunEnd("a", TK1, "error");
    expect(runsOf(store).a).toMatchObject({
      outcome: "error",
      outcomeReason: "lifecycle-error",
      gradeDueTs: null,
    });
    store.close();
  });

  it("keeps what an open run gathered while more than 512 other runs come and go", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("long", TK1, NOW);
    rec.onToolStart("long", { command: "pnpm test" }, "c1");
    rec.onToolResult("long", "c1", false);
    for (let i = 0; i < 600; i += 1) {
      rec.onRunStart(`r${i}`, M1, NOW + i);
      rec.onRunEnd(`r${i}`, M1, "end");
    }
    c.t = NOW + 5_000;
    rec.onRunEnd("long", TK1, "end");
    expect(runsOf(store).long).toMatchObject({ startTs: NOW, toolCalls: 1, checks: 1 });
    expect(rec.trackedRuns()).toBeLessThanOrEqual(512);
    store.close();
  });

  it("a run whose first attempt failed is written again when the next attempt ends", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onRunStart("a", TK1, NOW);
    rec.onToolStart("a", { command: "ls" }, "t1");
    rec.onToolResult("a", "t1", false);
    c.t = NOW + 1_000;
    rec.onRunEnd("a", TK1, "error");
    expect(runsOf(store).a).toMatchObject({ ended: "error", outcome: "error", toolCalls: 1 });
    rec.onRunStart("a", TK1, NOW + 2_000);
    rec.onToolStart("a", { command: "pnpm test" }, "t2");
    rec.onToolResult("a", "t2", false);
    rec.onRunStart("child", SUB1, NOW + 3_000);
    c.t = NOW + 4_000;
    rec.onRunEnd("a", TK1, "end");
    expect(runsOf(store)).toMatchObject({
      a: {
        startTs: NOW,
        endTs: NOW + 4_000,
        ended: "end",
        outcome: null,
        outcomeReason: null,
        gradeDueTs: NOW + 4_000 + 6 * HOUR,
        toolCalls: 2,
        checks: 1,
      },
      child: { parentRun: "a" },
    });
    // An end nobody could file (no chat known) does not stop the next one from being filed.
    rec.onRunEnd("b", undefined, "error");
    rec.onRunEnd("b", TK1, "end");
    expect(runsOf(store).b).toMatchObject({ ended: "end", outcome: null });
    store.close();
  });

  it("counts a check whose result comes right behind the end", () => {
    const store = new ThalamusStore(":memory:");
    const queue: Array<() => void> = [];
    const rec = createRoleRecorder({
      sink: () => store,
      reads: reads(),
      now: () => NOW,
      defer: (fn) => void queue.push(fn),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
    rec.onRunStart("a", TK1, NOW);
    rec.onToolStart("a", { command: "pnpm test" }, "t1");
    rec.onRunEnd("a", TK1, "end");
    rec.onToolResult("a", "t1", false);
    for (const fn of queue.splice(0)) fn();
    expect(runsOf(store).a).toMatchObject({ toolCalls: 1, checks: 1 });
    store.close();
  });

  it("files a call under its run's session when the decision names none", () => {
    const store = new ThalamusStore(":memory:");
    const rec = recorder(store, { t: NOW });
    rec.onRunStart("r", TK1, NOW);
    rec.onCallEnd(
      {
        runId: "r",
        callIndex: 0,
        input: 1,
        cacheRead: 1,
        cacheWrite: 1,
        output: 1,
        modelKey: OPUS,
        endedAt: NOW + 5,
      },
      { id: "r:0", ts: NOW + 1, session: null, chosen: OPUS, chosenEffort: "high" },
    );
    expect(store.listRoleCalls({ sinceTs: 0 })[0]).toMatchObject({
      session: TK1,
      role: "worker",
      ticket: TK1,
    });
    store.close();
  });

  it("gives a chat its new place as soon as the desk changes", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    let desk: Desk = { ...deskFixture(), bookTabs: {} };
    const rec = createRoleRecorder({
      sink: () => store,
      reads: { ...reads(), desk: () => desk },
      now: () => c.t,
      defer: (fn) => fn(),
      onError: (e) => {
        throw e;
      },
      gradable,
    });
    callEnd(rec, "a", 0, TK1, NOW);
    // Five seconds later the chat is filed in the area: a ticket from now on.
    desk = deskFixture();
    c.t = NOW + 5_000;
    callEnd(rec, "b", 0, TK1, NOW + 5_000);
    expect(store.listRoleCalls({ sinceTs: 0 }).map((x) => [x.runId, x.ticket])).toEqual([
      ["a", null],
      ["b", TK1],
    ]);
    store.close();
  });

  it("keeps the effort the handshake applied for the calls after a restart", () => {
    const path = join(tmp(), "e.sqlite");
    const c = { t: NOW };
    const s1 = new ThalamusStore(path);
    const rec1 = recorder(s1, c);
    rec1.onRunStart("r", TK1, NOW);
    rec1.onEffort(
      effortEventOf("r", {
        phase: "effort",
        turnRunId: "r",
        selected: { level: "high" },
        sent: true,
        applied: { effort: "high" },
        outcome: "applied",
      })!,
    );
    callEnd(rec1, "r", 0, TK1, NOW + 1);
    s1.close();
    const s2 = new ThalamusStore(path);
    callEnd(recorder(s2, c), "r", 1, TK1, NOW + 2);
    expect(s2.listRoleCalls({ sinceTs: 0 }).map((x) => x.effectiveEffort)).toEqual([
      "high",
      "high",
    ]);
    s2.close();
  });

  it("gives no wait while a run that began before the window is still working", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onOwnerPrompt(ROOT, "r");
    rec.onRunStart("long", TK1, NOW + 1_000);
    const sinceTs = NOW + 2_000;
    rec.onRunStart("short", SUB1, NOW + 2_500);
    callEnd(rec, "long", 0, TK1, NOW + 2_600);
    callEnd(rec, "short", 0, SUB1, NOW + 2_600);
    c.t = NOW + 3_000;
    rec.onRunEnd("short", SUB1, "end");
    c.t = NOW + 4_000;
    rec.onRunEnd("r", ROOT, "end");
    const elapsed = () =>
      assembleObjectives(
        store.listRoleCalls({ sinceTs }),
        store.listRoleRuns({ sinceTs }),
        store.listRootRuns([ROOT], 0),
      ).find((o) => o.ticket === TK1)!.elapsedMs;
    expect(elapsed()).toBeNull();
    c.t = NOW + 5_000;
    rec.onRunEnd("long", TK1, "end");
    rec.onRunStart("r2", ROOT, NOW + 6_000);
    c.t = NOW + 7_000;
    rec.onRunEnd("r2", ROOT, "end");
    expect(elapsed()).toBe(7_000);
    store.close();
  });

  it("dates a ticket only its root has named by the prompt of the run that named it", () => {
    const store = new ThalamusStore(":memory:");
    const c = { t: NOW };
    const rec = recorder(store, c);
    rec.onOwnerPrompt(ROOT, "spec");
    rec.onToolStart("spec", { command: "openclaw-ticket.mjs send tk1 /tmp/b.md" }, "t1");
    c.t = NOW + 500;
    rec.onRunEnd("spec", ROOT, "end");
    c.t = NOW + 9_000;
    rec.onOwnerPrompt(ROOT, "later");
    c.t = NOW + 9_500;
    rec.onRunEnd("later", ROOT, "end");
    const [o] = assembleObjectives([], [], store.listRootRuns([ROOT], 0), {
      links: store.listRoleLinks({ sinceTs: 0 }),
      calls: [],
    });
    expect(o).toMatchObject({ ticket: TK1, ownerPromptTs: NOW, elapsedMs: null });
    store.close();
  });

  it("8: the feed keeps an unknown counter null, keeps a close-only end, and says where the model came from", () => {
    const got: CallEnd[] = [];
    const feed = createCacheFeed({ holder: newLedgerHolder(), onCallEnd: (e) => got.push(e) });
    feed.noteRun("r", { conversationKey: "k", modelKey: OPUS });
    const ev = (data: Record<string, unknown>) =>
      feed.handle({ runId: "r", stream: "call", ts: NOW, data });
    ev({ phase: "end", callIndex: 0, input: 5 });
    ev({ phase: "usage", callIndex: 1, input: 7, cacheRead: 70, cacheWrite: 1 });
    ev({ phase: "end", callIndex: 1 });
    ev({ phase: "end", callIndex: 2, input: 1, output: 2, model: "anthropic/claude-x" });
    expect(got.map((e) => [e.callIndex, e.usage, e.closeOnly, e.observedModel])).toEqual([
      [0, { input: 5, cacheRead: null, cacheWrite: null, output: null }, false, undefined],
      [1, { input: 7, cacheRead: 70, cacheWrite: 1, output: null }, true, undefined],
      [2, { input: 1, cacheRead: null, cacheWrite: null, output: 2 }, false, "anthropic/claude-x"],
    ]);
    // The outcome path keeps its old numbers.
    expect(got[0]).toMatchObject({ input: 5, cacheRead: 0, cacheWrite: 0, output: 0 });
  });
});

describe("review fixes through the runtime", () => {
  it("8: stores unknown counters as null, keeps a close-only call with no outcome row, labels the model's source", async () => {
    const t = make();
    await t.rt.start();
    t.route("run-1", 0, TK1);
    t.emit({ data: { phase: "end", callIndex: 0, input: 5 } });
    t.route("run-1", 1, TK1);
    t.emit({ data: { phase: "usage", callIndex: 1, input: 7, cacheRead: 70, cacheWrite: 1 } });
    t.emit({ data: { phase: "end", callIndex: 1 } });
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    expect(store.listRoleCalls({ sinceTs: 0 })).toEqual([
      expect.objectContaining({
        decisionId: "run-1:0",
        input: 5,
        cacheRead: null,
        cacheWrite: null,
        output: null,
        effectiveModelSource: "route",
      }),
      expect.objectContaining({
        decisionId: "run-1:1",
        input: 7,
        cacheRead: 70,
        cacheWrite: 1,
        output: null,
      }),
    ]);
    // The learning path is as it was: an outcome row for the call whose end carried counts, none for the close-only end.
    expect(store.getOutcome("run-1:0")).toMatchObject({ cache_read: 0 });
    expect(store.getOutcome("run-1:1")).toBeUndefined();
    store.close();
  });

  it("B4: counts a check at its successful result and links a root's ticket send, through the bus", async () => {
    const t = make();
    await t.rt.start();
    t.emit({ runId: "root-1", stream: "lifecycle", data: { phase: "start" }, sessionKey: ROOT });
    t.emit({
      runId: "root-1",
      stream: "tool",
      data: {
        phase: "start",
        name: "Bash",
        toolCallId: "x",
        args: { command: "openclaw-ticket.mjs send tk1 /tmp/b.md" },
      },
    });
    t.route("root-1", 0, ROOT);
    t.emit({
      runId: "root-1",
      data: { phase: "end", callIndex: 0, input: 3, cacheRead: 3, cacheWrite: 3, output: 3 },
    });
    t.emit({ runId: "root-1", stream: "lifecycle", data: { phase: "end" } });
    t.emit({ stream: "lifecycle", data: { phase: "start" }, sessionKey: TK1 });
    t.route("run-1", 0, TK1);
    t.emit({
      data: { phase: "end", callIndex: 0, input: 5, cacheRead: 9, cacheWrite: 1, output: 4 },
    });
    t.emit({
      stream: "tool",
      data: { phase: "start", name: "Bash", toolCallId: "y", args: { command: "pnpm test" } },
    });
    t.emit({
      stream: "tool",
      data: { phase: "result", name: "Bash", toolCallId: "y", isError: false },
    });
    t.emit({ stream: "lifecycle", data: { phase: "end" } });
    const out = t.rt.roleLedger({ sinceTs: 0 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const o = out.objectives.find((x) => x.ticket === TK1)!;
    expect(o.totals).toMatchObject({ calls: 2, checks: 1 });
    expect(o.rootLinks).toEqual([
      expect.objectContaining({ runId: "root-1", kinds: ["root-spec"] }),
    ]);
    expect(out.sharedRoot).toMatchObject({ runs: 0, calls: 0 });
  });

  it("counts the root's own run toward the one ticket it named, and another area's shared run nowhere", async () => {
    const t = make();
    await t.rt.start();
    const turn = (runId: string, commands: string[], phase: "end" | "error") => {
      t.emit({ runId, stream: "lifecycle", data: { phase: "start" }, sessionKey: ROOT });
      commands.forEach((command, i) => {
        const toolCallId = `${runId}-${i}`;
        const tool = { name: "Bash", toolCallId };
        t.emit({
          runId,
          stream: "tool",
          data: { phase: "start", ...tool, args: { command } },
        });
        t.emit({ runId, stream: "tool", data: { phase: "result", ...tool } });
      });
      t.emit({ runId, stream: "lifecycle", data: { phase }, sessionKey: ROOT });
    };
    turn("verify", ["openclaw-ticket.mjs read tk1", "pnpm test"], "error");
    turn("both", ["openclaw-ticket.mjs read tk1 && openclaw-ticket.mjs read tk2"], "end");
    const out = t.rt.roleLedger({ sinceTs: 0, area: "research" });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const o = out.objectives.find((x) => x.ticket === TK1)!;
    expect(o.totals).toMatchObject({ runs: 1, checks: 1, failedRuns: 1, outcomes: { error: 1 } });
    expect(o.nodes).toEqual([expect.objectContaining({ session: ROOT, runs: 1, checks: 1 })]);
    expect(out.sharedRoot).toMatchObject({ runs: 1, checks: 0 });
    // The shared run sits in the research area: another area's report does not list it.
    const other = t.rt.roleLedger({ sinceTs: 0, area: "main" });
    expect(other.ok && other.sharedRoot.runs).toBe(0);
  });

  it("12: reads spawn depth from the session store the gateway config names", async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "main-sessions.json"),
      JSON.stringify({ [SUB1]: { sessionId: "s", updatedAt: NOW, spawnDepth: 1, spawnedBy: TK1 } }),
    );
    const t = make({
      gatewayCfg: () => ({ session: { store: join(dir, "{agentId}-sessions.json") } }),
      roleReads: {
        desk: () => deskFixture(),
        cards: (a) => (a === "research" ? CARDS : undefined),
      },
    });
    await t.rt.start();
    t.route("run-s", 0, SUB1);
    t.emit({
      runId: "run-s",
      data: { phase: "end", callIndex: 0, input: 1, cacheRead: 1, cacheWrite: 1, output: 1 },
    });
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    expect(store.listRoleCalls({ sinceTs: 0 })[0]).toMatchObject({
      role: "worker",
      spawnDepth: 1,
      parentSession: TK1,
      ticket: TK1,
    });
    store.close();
  });
});

describe("review fix 12: the desk reader", () => {
  it("reads the requests file beside TINKER_UI_STATE and lets a request expire though no file changed", () => {
    const dir = tmp();
    const statePath = join(dir, "desk.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        tabs: [{ id: "t-root", sessionKey: ROOT }],
        choices: {
          "areas:book": JSON.stringify({
            on: true,
            areas: [{ id: "main" }, { id: "research" }],
            roots: { research: ROOT },
          }),
        },
      }),
    );
    writeFileSync(
      join(dir, "chain-requests.json"),
      JSON.stringify({ requests: [{ op: "ticket", masterKey: ROOT, slaveKey: TK2, at: NOW }] }),
    );
    const before = process.env.TINKER_UI_STATE;
    process.env.TINKER_UI_STATE = statePath;
    try {
      let clock = NOW;
      const read = createDeskReader(undefined, () => clock);
      expect(deriveRole(TK2, read(), entryOf).ticket).toBe(TK2);
      clock = NOW + 25 * 3_600_000;
      expect(deriveRole(TK2, read(), entryOf).ticket).toBeNull();
    } finally {
      if (before === undefined) delete process.env.TINKER_UI_STATE;
      else process.env.TINKER_UI_STATE = before;
    }
  });
});

describe("the desk reader and a file caught half-written", () => {
  const whole = JSON.stringify({
    tabs: [{ id: "t-root", sessionKey: ROOT }],
    choices: {
      "areas:book": JSON.stringify({
        on: true,
        areas: [{ id: "main" }, { id: "research" }],
        roots: { research: ROOT },
        chats: { [TK1]: "research" },
      }),
    },
  });

  it("reads it again at the next call, and keeps the last desk meanwhile", () => {
    const statePath = join(tmp(), "desk.json");
    const at = new Date(NOW);
    const write = (text: string) => {
      writeFileSync(statePath, text);
      utimesSync(statePath, at, at);
    };
    const read = createDeskReader(statePath, () => NOW);
    const ticket = () => deriveRole(TK1, read(), entryOf).ticket;
    write("x".repeat(whole.length));
    expect(ticket()).toBeNull();
    // The same size and time as the unreadable one: only a second read can see it.
    write(whole);
    expect(ticket()).toBe(TK1);
    write(whole.slice(0, 40));
    expect(ticket()).toBe(TK1);
  });
});

describe("ticketLinksOf", () => {
  it.each([
    'echo "node openclaw-ticket.mjs read tk2 2"',
    "grep -n openclaw-ticket.mjs send tk2",
    "git commit -m 'openclaw-ticket.mjs send tk2 brief'",
  ])("links nothing when the command only prints or names it: %s", (command) => {
    expect(ticketLinksOf({ command })).toEqual([]);
  });

  it.each([
    "node /srv/tools/openclaw-ticket.mjs send tk1 /tmp/b.md",
    "node '/srv/My Tools/openclaw-ticket.mjs' send tk1 /tmp/b.md",
    'node "/srv/My Tools/openclaw-ticket.mjs" send tk1 /tmp/b.md',
  ])("reads the ticket of %s", (command) => {
    expect(ticketLinksOf({ command })).toEqual([{ key: "tk1", kind: "root-spec" }]);
  });
});
