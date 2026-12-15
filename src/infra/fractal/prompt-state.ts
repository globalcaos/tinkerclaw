/**
 * FORK 2026-12-13: what happened to each owner prompt's Fractal, from records that survive a reload.
 *
 * FOR. Owner report, 2026-12-13 14:10 (IT mega-chat): some owner prompts showed no Fractal card and no line saying
 * why. Of 11 owner prompts that day, 7 showed a Fractal and 4 showed nothing. None of the 4 was skipped:
 * one waited for a long job and was covered by the task's one Fractal (tinker-ui fractal-defer.ts, his order
 * 2026-10-25), three were steered into a running turn whose Fractal covers them. The page knew it only live, in
 * memory, and the gateway kept the decisions only as journal lines. This file is the record and its reading.
 *
 * HOW. One append-only file, `<stateDir>/data/fractal/decisions.jsonl`, one row per decision:
 *   - `deferred` / `fired` / `task-over`: the page's own decisions (`fractal.clientLog`), now with the prompt runs a
 *     fire covers (`aliases`, `runs`);
 *   - `joined`: chat.send placed prompt `runId` into the running turn of prompt `parentRunId` (steered);
 *   - `resent`: the prompt ledger re-sent the Fractal of `parentRunId` with its own key after a restart;
 *   - `lost`: boot recovery found the Fractal of `parentRunId` cut by a restart and nothing to re-send it with;
 *   - `refired`: the page fired that lost Fractal again, once;
 *   - `interrupted`: a restart cut it before this record existed (backfilled from the 12-12/12-13 logs).
 * `fractal.promptStates` reads it with the gate's log (`gate.jsonl`: fire=false is "no reason to reflect").
 *
 * CHANGE. A new decision is a new `decision` value and one branch in resolveFractalPromptState. Rows written before
 * a field existed are read by inference (a `deferred` run is covered by the next `task-over` of its chat), never
 * rewritten.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { appendFractalJsonl, resolveFractalGateLogPath } from "./gate-log.js";
import { resolveFractalDataDir } from "./ledger.js";

export const FRACTAL_DECISIONS = [
  "deferred",
  "fired",
  "task-over",
  "joined",
  "resent",
  "lost",
  "refired",
  "interrupted",
] as const;
export type FractalDecision = (typeof FRACTAL_DECISIONS)[number];

export type FractalDecisionRow = {
  v: 1;
  ts: number;
  decision: FractalDecision;
  /** The chat. For resent / lost / refired / interrupted: the chat when known, else the Fractal session. */
  sessionKey: string;
  /** The prompt run whose Fractal this is; for `joined`, the turn the prompt joined. */
  parentRunId: string;
  /** `joined` only: the prompt that joined. */
  runId?: string;
  /** fired / task-over: the other prompt runs the one Fractal covers. */
  aliases?: string[];
  /** task-over: every run the Fractal covers, oldest first. */
  runs?: string[];
  how?: "steered" | "backlogged";
  why?: string;
  source?: string;
};

/** A deferral that never ended (the page was closed) is not "waiting" for ever: past this it reads as nothing. */
export const FRACTAL_WAITING_MAX_MS = 25 * 60 * 60_000;
/** Runs asked for in one call. */
export const FRACTAL_PROMPT_STATES_MAX = 500;

export function resolveFractalDecisionsPath(stateDir: string = resolveStateDir()): string {
  return path.join(resolveFractalDataDir(stateDir), "decisions.jsonl");
}

const ID_MAX = 160;
const LIST_MAX = 64;

function id(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" && v.length <= ID_MAX ? v.trim() : undefined;
}

function ids(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) {
    return undefined;
  }
  const out = v.map(id).filter((x): x is string => x !== undefined);
  return out.length > 0 ? [...new Set(out)].slice(0, LIST_MAX) : undefined;
}

/** A row from untrusted parts (the page's params, a file line), or null when it is not one. */
export function fractalDecisionRow(raw: unknown, ts: number): FractalDecisionRow | null {
  const p = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const decision = p?.decision;
  if (!p || !FRACTAL_DECISIONS.includes(decision as FractalDecision)) {
    return null;
  }
  const sessionKey = id(p.sessionKey);
  const parentRunId = id(p.parentRunId);
  if (!sessionKey || !parentRunId) {
    return null;
  }
  const at = typeof p.ts === "number" && Number.isFinite(p.ts) ? p.ts : ts;
  const runId = id(p.runId);
  const aliases = ids(p.aliases);
  const runs = ids(p.runs);
  const how = p.how === "steered" || p.how === "backlogged" ? p.how : undefined;
  const why = typeof p.why === "string" && p.why ? p.why.slice(0, 60) : undefined;
  const source = typeof p.source === "string" && p.source ? p.source.slice(0, 40) : undefined;
  return {
    v: 1,
    ts: at,
    decision: decision as FractalDecision,
    sessionKey,
    parentRunId,
    ...(runId ? { runId } : {}),
    ...(aliases ? { aliases } : {}),
    ...(runs ? { runs } : {}),
    ...(how ? { how } : {}),
    ...(why ? { why } : {}),
    ...(source ? { source } : {}),
  };
}

/** Append one decision. Never throws (appendFractalJsonl swallows its own errors). */
export function noteFractalDecision(
  row: Omit<FractalDecisionRow, "v" | "ts"> & { ts?: number },
  file: string = resolveFractalDecisionsPath(),
): Promise<void> {
  const r = fractalDecisionRow(row, Date.now());
  return r ? appendFractalJsonl(file, r) : Promise.resolve();
}

// ─── reading ────────────────────────────────────────────────────────────────────────────────────────────────

type GateLite = {
  ts: number;
  sessionKey?: string;
  parentRunId: string;
  fire: boolean;
  reasons: string[];
};

const cache = new Map<string, { size: number; mtimeMs: number; rows: unknown[] }>();

/** Every JSON object line of a file, parsed again only when its size or mtime changed. [] when it is missing. */
function readRows(file: string, pick: (o: Record<string, unknown>) => unknown | null): unknown[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return [];
  }
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    return hit.rows;
  }
  const rows: unknown[] = [];
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s || s[0] !== "{") {
      continue;
    }
    try {
      const o = JSON.parse(s) as unknown;
      const r = o && typeof o === "object" ? pick(o as Record<string, unknown>) : null;
      if (r) {
        rows.push(r);
      }
    } catch {
      /* a torn or hand-edited line is skipped */
    }
  }
  cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, rows });
  return rows;
}

function gateLite(o: Record<string, unknown>): GateLite | null {
  const parentRunId = id(o.parentRunId);
  if (!parentRunId || typeof o.fire !== "boolean") {
    return null;
  }
  return {
    ts: typeof o.ts === "number" ? o.ts : 0,
    ...(typeof o.sessionKey === "string" ? { sessionKey: o.sessionKey } : {}),
    parentRunId,
    fire: o.fire,
    reasons: Array.isArray(o.reasons)
      ? o.reasons.filter((x): x is string => typeof x === "string").slice(0, 6)
      : [],
  };
}

// ─── resolving ──────────────────────────────────────────────────────────────────────────────────────────────

/** What a restart did to a prompt's own Fractal. */
export type FractalRestartNote = {
  /** A restart cut it (backfilled rows only; new rows say resent or lost). */
  interruptedAt?: number;
  /** The prompt ledger sent its own prompt again. */
  resentAt?: number;
  /** Nothing could re-send it: the page fires it again, once. */
  lostAt?: number;
  refiredAt?: number;
};

export type FractalPromptState =
  /** It has its own Fractal (the page draws the card). */
  | { state: "own"; sessionKey?: string; restart?: FractalRestartNote }
  /** Its Fractal is the one under prompt `parentRunId`: a task Fractal, or the turn it was steered into. */
  | {
      state: "covered";
      parentRunId: string;
      via: "task" | "steered" | "backlogged";
      sessionKey?: string;
    }
  /** Held for the end of the task (long jobs or background tasks still running). */
  | { state: "waiting"; since: number; sessionKey?: string }
  /** The gate answered fire=false: no reason to reflect. */
  | { state: "gate-skip"; reasons: string[]; parentRunId?: string; sessionKey?: string };

export type FractalPromptStateInput = {
  decisions: readonly FractalDecisionRow[];
  gates: readonly GateLite[];
  now: number;
};

/** The chat part of a key: `agent:main:tinker:x` and `tinker:x` are one chat. */
function chatOf(key: string | undefined): string {
  return (key ?? "").replace(/^agent:[^:]+:/, "");
}

type Index = {
  fires: Map<string, FractalDecisionRow>;
  coveredBy: Map<string, FractalDecisionRow>;
  joined: Map<string, FractalDecisionRow>;
  deferred: Map<string, FractalDecisionRow>;
  taskOvers: FractalDecisionRow[];
  restart: Map<string, FractalRestartNote>;
  gate: Map<string, GateLite>;
  now: number;
};

function buildIndex(input: FractalPromptStateInput): Index {
  const idx: Index = {
    fires: new Map(),
    coveredBy: new Map(),
    joined: new Map(),
    deferred: new Map(),
    taskOvers: [],
    restart: new Map(),
    gate: new Map(),
    now: input.now,
  };
  const rows = [...input.decisions].toSorted((a, b) => a.ts - b.ts);
  for (const r of rows) {
    switch (r.decision) {
      case "fired":
      case "task-over": {
        idx.fires.set(r.parentRunId, r);
        for (const a of [...(r.aliases ?? []), ...(r.runs ?? [])]) {
          if (a !== r.parentRunId) {
            idx.coveredBy.set(a, r);
          }
        }
        if (r.decision === "task-over") {
          idx.taskOvers.push(r);
        }
        break;
      }
      case "joined":
        if (r.runId && r.runId !== r.parentRunId) {
          idx.joined.set(r.runId, r);
        }
        break;
      case "deferred":
        if (!idx.deferred.has(r.parentRunId)) {
          idx.deferred.set(r.parentRunId, r);
        }
        break;
      default: {
        const note = { ...idx.restart.get(r.parentRunId) };
        if (r.decision === "resent") {
          note.resentAt = r.ts;
        } else if (r.decision === "lost") {
          note.lostAt = r.ts;
        } else if (r.decision === "refired") {
          note.refiredAt = r.ts;
        } else {
          note.interruptedAt = r.ts;
        }
        idx.restart.set(r.parentRunId, note);
      }
    }
  }
  for (const g of [...input.gates].toSorted((a, b) => a.ts - b.ts)) {
    idx.gate.set(g.parentRunId, g);
  }
  return idx;
}

/** The task-over that ended the deferral `d`: the first one of its chat after it. */
function taskOverAfter(idx: Index, d: FractalDecisionRow): FractalDecisionRow | undefined {
  const chat = chatOf(d.sessionKey);
  return idx.taskOvers.find((t) => t.ts >= d.ts && chatOf(t.sessionKey) === chat);
}

/** The prompt run's state when its Fractal is the one of `parent`: own when they are the same run. */
function underParent(
  idx: Index,
  runId: string,
  parent: string,
  via: "task" | "steered" | "backlogged",
  sessionKey: string | undefined,
): FractalPromptState {
  const gate = idx.gate.get(parent);
  if (gate && !gate.fire) {
    return {
      state: "gate-skip",
      reasons: gate.reasons,
      ...(parent !== runId ? { parentRunId: parent } : {}),
      ...(sessionKey ? { sessionKey } : {}),
    };
  }
  if (parent === runId) {
    const restart = idx.restart.get(runId);
    return { state: "own", ...(sessionKey ? { sessionKey } : {}), ...(restart ? { restart } : {}) };
  }
  return { state: "covered", parentRunId: parent, via, ...(sessionKey ? { sessionKey } : {}) };
}

function resolveOne(idx: Index, runId: string, depth: number): FractalPromptState | null {
  if (depth > 4) {
    return null;
  }
  // Steered into a running turn: that turn's Fractal is this prompt's, wherever it went.
  const joined = idx.joined.get(runId);
  if (joined) {
    const host = resolveOne(idx, joined.parentRunId, depth + 1);
    const via = joined.how ?? "steered";
    if (!host || host.state === "own") {
      return underParent(idx, runId, joined.parentRunId, via, joined.sessionKey);
    }
    if (host.state === "covered") {
      return { ...host, via };
    }
    return host.state === "gate-skip" && !host.parentRunId
      ? { ...host, parentRunId: joined.parentRunId }
      : host;
  }
  const fire = idx.fires.get(runId);
  if (fire) {
    return underParent(idx, runId, runId, "task", fire.sessionKey);
  }
  const cover = idx.coveredBy.get(runId);
  if (cover) {
    return underParent(idx, runId, cover.parentRunId, "task", cover.sessionKey);
  }
  const deferred = idx.deferred.get(runId);
  if (deferred) {
    const over = taskOverAfter(idx, deferred);
    if (over) {
      return underParent(idx, runId, over.parentRunId, "task", deferred.sessionKey);
    }
    if (idx.now - deferred.ts <= FRACTAL_WAITING_MAX_MS) {
      return { state: "waiting", since: deferred.ts, sessionKey: deferred.sessionKey };
    }
  }
  const gate = idx.gate.get(runId);
  if (gate) {
    return underParent(idx, runId, runId, "task", gate.sessionKey);
  }
  const restart = idx.restart.get(runId);
  if (restart) {
    return { state: "own", restart };
  }
  return null;
}

/** Pure: the state of each asked prompt run, or no entry when no record names it. */
export function resolveFractalPromptStates(
  runIds: readonly string[],
  input: FractalPromptStateInput,
): Record<string, FractalPromptState> {
  const idx = buildIndex(input);
  const out: Record<string, FractalPromptState> = {};
  for (const runId of runIds) {
    const s = resolveOne(idx, runId, 0);
    if (s) {
      out[runId] = s;
    }
  }
  return out;
}

export function normalizeFractalPromptStatesParams(raw: unknown): { runIds: string[] } {
  const p = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const list = Array.isArray(p.runIds) ? p.runIds : [];
  const runIds = [...new Set(list.map(id).filter((x): x is string => x !== undefined))].slice(
    0,
    FRACTAL_PROMPT_STATES_MAX,
  );
  return { runIds };
}

/** `fractal.promptStates`: the two files read (cached by size and mtime), then resolved. */
export function readFractalPromptStates(params: {
  runIds: readonly string[];
  decisionsFile?: string;
  gateFile?: string;
  now?: number;
}): { states: Record<string, FractalPromptState> } {
  const decisions = readRows(params.decisionsFile ?? resolveFractalDecisionsPath(), (o) =>
    fractalDecisionRow(o, 0),
  ) as FractalDecisionRow[];
  const gates = readRows(params.gateFile ?? resolveFractalGateLogPath(), gateLite) as GateLite[];
  return {
    states: resolveFractalPromptStates(params.runIds, {
      decisions,
      gates,
      now: params.now ?? Date.now(),
    }),
  };
}
