// FORK 2026-12-13 — the role ledger (Thalamus role review, lane L1, approved by the owner on 2026-12-13).
//
// WHAT THIS IS FOR. A 72-hour trial has to compare cost per VERIFIED result by role: the mega-chat that specifies,
// the worker that builds, the slave or sub-agent that executes. The store could not say any of it: `decisions.lane` is
// "embedded" on every row, `outcomes.duration_ms` is 0 on every row, and nothing tied a call to the ticket it served.
// This file links each recorded model call to its role, its parent, its objective (the ticket, and the Tasks card and
// step that point at it), the model and effort asked for against the ones that ran, real call time, the run's graded
// outcome, the checks it ran, and the owner's wait from his prompt to the root chat's answer.
//
// IT ONLY WRITES DOWN. Nothing here routes, pins, or changes a model or an effort, in any mode. No prompt text, no
// answer text, no card or step title is stored: session keys, ids, model keys and numbers only.
//
// UNKNOWN STAYS NULL. A value this process did not see is stored as null, never filled with a likely one: no effort
// event means no effective effort; no session entry means no spawn depth; no tool event means no check count.
//
// A RUN IS NEVER "DONE" (review finding 4). The live grader (live-grade.ts) only ever emits NEGATIVE verdicts: empty,
// unproven, retry, corrected. Its silence includes everything it could not see. So a run's outcome is null while its
// grade window is open; `error` when its lifecycle ended on an error or abort; the negative verdict when one comes
// (it overrides anything else, even after the window closed); and `ended-clean` once the run ended normally and no
// negative verdict had come by the session's next owner prompt, or 6 h after the end. `ended-clean` means "no negative
// evidence", never "verified". Checks count a test, build or verify command whose RESULT came back without error.
//
// THE READING IS WRITTEN AGAIN. Roots and tickets mirror src/gateway/tab-chain-contract.ts (which
// src/auto-reply/reply/model-selection.ts resolveChatRole reads); the sub-agent depth rule mirrors
// src/agents/agent-command.ts (depth 1 = worker, deeper = slave). A plugin cannot import the gateway's modules, the
// same reason extensions/tinkerclaw-megachat/butler-contract.ts holds its own copy. UI code is not imported.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type LedgerRole = "megachat" | "worker" | "slave" | "cron" | "subagent" | "other";

/** Where a session's role was read from, so a surprising role can be traced. */
export type RoleSource =
  | "area-root"
  | "ticket"
  | "chain-master"
  | "chain-slave"
  | "subagent-depth"
  | "subagent-no-depth"
  | "cron-key"
  | "none";

export type RoleInfo = {
  role: LedgerRole;
  source: RoleSource;
  /** The session that started this one: spawnedBy, the chain master, or the area root. Null for a root or unknown. */
  parentSession: string | null;
  /** A sub-agent's stored spawn depth; null when not a sub-agent or not recorded. */
  spawnDepth: number | null;
  area: string | null;
  /** The area's root chat (its mega-chat). */
  rootSession: string | null;
  /** The objective: the ticket chat this session serves (itself, or an ancestor). */
  ticket: string | null;
};

/** The Tasks card and step whose `step.ticket.key` is the ticket. */
export type CardStep = { card: string; step: string };

// ─── the desk: area book, tickets and chains, as tinker-ui-state.json holds them ─────────────────────────────────

type UiTab = { id?: unknown; sessionKey?: unknown };

export type Desk = {
  areaIds: string[];
  /** Area id → the canonical key of its root. */
  roots: Map<string, string>;
  bookTabs: Record<string, unknown>;
  chats: Record<string, unknown>;
  deskTabs: UiTab[];
  ticketRequests: Array<{ masterKey: string; slaveKey: string }>;
  chains: Array<{ master?: string; slave?: string }>;
  /** When the first ticket request read as fresh goes stale (24 h after its `at`); null when none is pending. */
  expiresAt: number | null;
};

export const EMPTY_DESK: Desk = {
  areaIds: [],
  roots: new Map(),
  bookTabs: {},
  chats: {},
  deskTabs: [],
  ticketRequests: [],
  chains: [],
  expiresAt: null,
};

const HOME_CHAT_KEY = "agent:main:main";
const TICKET_REQUEST_TTL_MS = 24 * 60 * 60_000;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;

/** `tinker:x` and `agent:main:tinker:x` are one session. */
export function canonKey(key: string): string {
  const k = key.trim();
  return !k || k.startsWith("agent:") ? k : `agent:main:${k}`;
}

/** The desk file and chain-requests.json, read the way tab-chain-contract.ts reads them. Corrupt parts read as empty. */
export function parseDesk(state: unknown, requests: unknown, now: number): Desk {
  const s = isRecord(state) ? state : {};
  const choices = isRecord(s.choices) ? s.choices : {};
  const deskTabs: UiTab[] = Array.isArray(s.tabs) ? (s.tabs as UiTab[]) : [];
  const keyOfTab = new Map<string, string>();
  for (const t of deskTabs)
    if (typeof t?.id === "string" && typeof t.sessionKey === "string")
      keyOfTab.set(t.id, canonKey(t.sessionKey));

  const chains: Desk["chains"] = [];
  try {
    const raw = JSON.parse(String(own(choices, "loop:chains") ?? "[]")) as unknown;
    if (Array.isArray(raw))
      for (const c of raw as Array<Record<string, unknown>>) {
        if (typeof c?.master !== "string" || typeof c?.slave !== "string") continue;
        const master =
          keyOfTab.get(c.master) ??
          (typeof c.masterKey === "string" ? canonKey(c.masterKey) : undefined);
        const slave =
          keyOfTab.get(c.slave) ??
          (typeof c.slaveKey === "string" ? canonKey(c.slaveKey) : undefined);
        chains.push({ ...(master ? { master } : {}), ...(slave ? { slave } : {}) });
      }
  } catch {
    /* no chains */
  }

  let book: unknown;
  try {
    book = JSON.parse(String(own(choices, "areas:book") ?? ""));
  } catch {
    book = undefined;
  }
  if (!isRecord(book) || book.on !== true || !Array.isArray(book.areas))
    return { ...EMPTY_DESK, roots: new Map(), deskTabs, chains };
  const areaIds = (book.areas as unknown[]).flatMap((a) =>
    isRecord(a) && typeof a.id === "string" ? [a.id] : [],
  );
  const rawRoots = isRecord(book.roots) ? book.roots : {};
  const roots = new Map<string, string>();
  const taken = new Set<string>();
  for (const id of areaIds) {
    const v = id === "main" ? undefined : own(rawRoots, id);
    const key = typeof v === "string" ? canonKey(v) : "";
    if (key && !taken.has(key) && !roots.has(id)) {
      taken.add(key);
      roots.set(id, key);
    }
  }
  const list = isRecord(requests) && Array.isArray(requests.requests) ? requests.requests : [];
  let expiresAt: number | null = null;
  const stale = (at: unknown): boolean => {
    const t = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : Number.NaN;
    if (!Number.isFinite(t)) return false;
    if (now - t > TICKET_REQUEST_TTL_MS) return true;
    const ends = t + TICKET_REQUEST_TTL_MS + 1;
    expiresAt = expiresAt === null ? ends : Math.min(expiresAt, ends);
    return false;
  };
  const ticketRequests = (list as unknown[]).flatMap((r) =>
    isRecord(r) &&
    r.op === "ticket" &&
    !stale(r.at) &&
    typeof r.masterKey === "string" &&
    typeof r.slaveKey === "string"
      ? [{ masterKey: canonKey(r.masterKey), slaveKey: canonKey(r.slaveKey) }]
      : [],
  );
  return {
    areaIds,
    roots,
    bookTabs: isRecord(book.tabs) ? book.tabs : {},
    chats: isRecord(book.chats) ? book.chats : {},
    deskTabs,
    ticketRequests,
    chains,
    expiresAt,
  };
}

function rootAreaOf(desk: Desk, key: string): string | null {
  for (const [id, root] of desk.roots) if (root === key) return id;
  return null;
}

function areaOfChat(desk: Desk, key: string): string {
  const bySession = (): string => {
    const a = own(desk.chats, key);
    return typeof a === "string" && desk.areaIds.includes(a) ? a : "main";
  };
  const tab = desk.deskTabs.find(
    (t) => typeof t?.sessionKey === "string" && canonKey(t.sessionKey) === key,
  );
  if (!tab) return bySession();
  const byTab = typeof tab.id === "string" ? own(desk.bookTabs, tab.id) : undefined;
  return typeof byTab === "string" && desk.areaIds.includes(byTab) ? byTab : bySession();
}

/** The root whose ticket `key` is, or null (tab-chain-contract.ts `isTicketOf`, over every root). */
function ticketRootOf(desk: Desk, key: string): { area: string; root: string } | null {
  if (!key || rootAreaOf(desk, key) !== null) return null;
  for (const [area, root] of desk.roots) {
    if (key === root) continue;
    if (areaOfChat(desk, key) === area) return { area, root };
    const open = desk.deskTabs.some(
      (t) => typeof t?.sessionKey === "string" && canonKey(t.sessionKey) === key,
    );
    if (
      !open &&
      key !== HOME_CHAT_KEY &&
      own(desk.chats, key) === undefined &&
      desk.ticketRequests.some((q) => q.masterKey === root && q.slaveKey === key)
    )
      return { area, root };
  }
  return null;
}

const restOf = (key: string): string => {
  const parts = key.toLowerCase().split(":");
  return parts[0] === "agent" && parts.length >= 3 ? parts.slice(2).join(":") : key.toLowerCase();
};

/** What the session store says about a spawned session. */
export type SessionInfo = { spawnDepth?: number; spawnedBy?: string; chatSessionKey?: string };

const MAX_HOPS = 6;

/**
 * The role of one session, in the order model-selection.ts resolveChatRole reads it (area root, chain slave, chain
 * master or ticket), then sub-agents by stored depth (agent-command.ts), then crons. Area, root and ticket are inherited
 * from the parent, so a sub-agent of a ticket serves that ticket.
 */
export function deriveRole(
  sessionKey: string,
  desk: Desk,
  entryOf: (key: string) => SessionInfo | undefined,
  hops = 0,
): RoleInfo {
  const key = canonKey(sessionKey);
  const none: RoleInfo = {
    role: "other",
    source: "none",
    parentSession: null,
    spawnDepth: null,
    area: null,
    rootSession: null,
    ticket: null,
  };
  if (!key) return none;
  const inherit = (parent: string | null): Pick<RoleInfo, "area" | "rootSession" | "ticket"> => {
    if (!parent || hops >= MAX_HOPS) return { area: null, rootSession: null, ticket: null };
    const p = deriveRole(parent, desk, entryOf, hops + 1);
    return { area: p.area, rootSession: p.rootSession, ticket: p.ticket };
  };

  const area = rootAreaOf(desk, key);
  if (area !== null)
    return { ...none, role: "megachat", source: "area-root", area, rootSession: key };

  const ticketOf = ticketRootOf(desk, key);
  const chain = desk.chains.find((c) => c.slave === key);
  if (chain) {
    const parent = chain.master ?? null;
    const up = inherit(parent);
    // A ticket chained under its own root is still that ticket: the root has none to hand down.
    const place =
      up.ticket === null && ticketOf
        ? { area: ticketOf.area, rootSession: ticketOf.root, ticket: key }
        : up;
    return { ...none, role: "slave", source: "chain-slave", parentSession: parent, ...place };
  }

  if (ticketOf)
    return {
      ...none,
      role: "worker",
      source: "ticket",
      parentSession: ticketOf.root,
      area: ticketOf.area,
      rootSession: ticketOf.root,
      ticket: key,
    };
  if (desk.chains.some((c) => c.master === key))
    return { ...none, role: "worker", source: "chain-master" };

  const rest = restOf(key);
  if (rest.startsWith("subagent:") || key.toLowerCase().includes(":subagent:")) {
    const entry = entryOf(key);
    const depth =
      typeof entry?.spawnDepth === "number" &&
      Number.isFinite(entry.spawnDepth) &&
      entry.spawnDepth >= 1
        ? Math.floor(entry.spawnDepth)
        : null;
    // FORK 2026-12-13 (re-review N2): the spawner first. chatSessionKey is the TOP chat (the RPC walks --chat up), so
    // preferring it would skip the middle spawner of a nested spawn. It stands in only when spawnedBy is the headless
    // sink (`agent:<id>:orchestrator`, the spawn CLI without --parent).
    const by = entry?.spawnedBy?.trim() || "";
    const up =
      (by && restOf(by) !== "orchestrator" ? by : "") || entry?.chatSessionKey?.trim() || by;
    const parent = up ? canonKey(up) : null;
    return {
      role: depth === null ? "subagent" : depth <= 1 ? "worker" : "slave",
      source: depth === null ? "subagent-no-depth" : "subagent-depth",
      parentSession: parent,
      spawnDepth: depth,
      ...inherit(parent),
    };
  }
  if (rest.startsWith("cron:")) return { ...none, role: "cron", source: "cron-key" };
  return none;
}

/** The card and step that point at the ticket; the most recently changed step when several do. */
export function cardStepOf(cardsFile: unknown, ticket: string): CardStep | null {
  const cards = isRecord(cardsFile) && Array.isArray(cardsFile.cards) ? cardsFile.cards : [];
  let best: (CardStep & { at: number }) | null = null;
  for (const c of cards as unknown[]) {
    if (!isRecord(c) || typeof c.id !== "string" || !Array.isArray(c.steps)) continue;
    for (const s of c.steps as unknown[]) {
      if (!isRecord(s) || typeof s.id !== "string" || !isRecord(s.ticket)) continue;
      const k = s.ticket.key;
      if (typeof k !== "string" || canonKey(k) !== ticket) continue;
      const at = typeof s.changedAt === "number" ? s.changedAt : 0;
      if (!best || at >= best.at) best = { card: c.id, step: s.id, at };
    }
  }
  return best ? { card: best.card, step: best.step } : null;
}

// ─── disk readers, cached by file time ──────────────────────────────────────────────────────────────────────────

const stamp = (path: string): string | null => {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
};

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** The desk file, found the way tab-chain-contract.ts `defaultUiStatePath` finds it. */
export function defaultDeskStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TINKER_UI_STATE || join(homedir(), ".openclaw", "data", "tinker-ui-state.json");
}

/**
 * The desk, re-read when tinker-ui-state.json or chain-requests.json changes, or when a ticket request it read as
 * fresh reaches its 24 h expiry (review finding 12: unchanged files used to keep an expired request alive). The
 * requests file lives beside the desk file (tab-chain-contract.ts `chainRequestsPath`), so one path covers both.
 */
export function createDeskReader(
  statePath: string = defaultDeskStatePath(),
  now: () => number = Date.now,
): () => Desk {
  const requestsPath = join(dirname(statePath), "chain-requests.json");
  let key = "";
  let desk = EMPTY_DESK;
  let state: unknown;
  let requests: unknown;
  return () => {
    const stateAt = stamp(statePath);
    const requestsAt = stamp(requestsPath);
    const k = `${stateAt}|${requestsAt}`;
    if (k !== key || (desk.expiresAt !== null && now() >= desk.expiresAt)) {
      const s = readJson(statePath);
      const r = readJson(requestsPath);
      // A file that is there but did not read (caught half-written, say) keeps its last content and is read again at
      // the next call; an empty desk kept until the file changes would file every chat under no ticket.
      const missed =
        (s === undefined && stateAt !== null) || (r === undefined && requestsAt !== null);
      if (s !== undefined || stateAt === null) state = s;
      if (r !== undefined || requestsAt === null) requests = r;
      key = missed ? "" : k;
      desk = parseDesk(state, requests, now());
    }
    return desk;
  };
}

/** One Tasks file per area, re-read only when it changes. */
export function createCardsReader(
  dir: string = join(homedir(), ".openclaw", "data", "task-cards"),
): (area: string) => unknown {
  const cache = new Map<string, { key: string; data: unknown }>();
  return (area) => {
    if (!/^[\w-]+$/.test(area)) return undefined;
    const path = join(dir, `${area}.json`);
    const k = stamp(path);
    if (k === null) return undefined;
    const hit = cache.get(area);
    if (hit?.key === k) return hit.data;
    const data = readJson(path);
    if (data === undefined) return hit?.data;
    cache.set(area, { key: k, data });
    return data;
  };
}

// ─── what a run did: grades, checks ─────────────────────────────────────────────────────────────────────────────

/**
 * `error`: the lifecycle ended on an error or abort. `ended-clean`: ended normally, and no negative verdict came before
 * the window closed (next owner prompt in that session, or 6 h). NOT proof the work was right: the grader only says no.
 */
export type RunOutcome = "retry" | "corrected" | "empty" | "unproven" | "error" | "ended-clean";

/** How long a normally ended run waits for a negative verdict before it reads `ended-clean`. */
export const GRADE_WINDOW_MS = 6 * 3_600_000;

/** A root (mega-chat) run that named a ticket: `send` specifies it, `read` verifies it. */
export type RoleLinkKind = "root-spec" | "root-verify";
export type RoleLink = {
  runId: string;
  ticket: string;
  kind: RoleLinkKind;
  /** The root run's start. */
  ts: number;
  /** The root session. */
  session: string;
};

/** Commands that only name, print, copy or search what stands in their arguments: none of it ran. */
const NAMES_ONLY = new Set(
  (
    "[ awk cat chmod cp diff echo file find git grep head kill less ln ls mkdir mv pgrep pkill printf ps rg rm sed " +
    "stat tail tee test touch wc which"
  ).split(" "),
);
/** One command of a shell line: up to `;`, `&`, `|`, `(` or a line end that is not inside quotes. */
const SHELL_PART = /(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^;&|(\n])+/g;

/** The commands of a tool call's shell line that can run something, without the ones that only name files or text. */
function commandsRun(args: unknown): string[] {
  if (!isRecord(args)) return [];
  const cmd = typeof args.command === "string" ? args.command : args.cmd;
  if (typeof cmd !== "string") return [];
  return (cmd.match(SHELL_PART) ?? []).filter((part) => {
    const first = /^\s*(?:\w+=\S*\s+)*(\S+)/.exec(part)?.[1] ?? "";
    return !NAMES_ONLY.has(first.slice(first.lastIndexOf("/") + 1));
  });
}

/** `openclaw-ticket.mjs send|read <key>` in a shell command, the tool's path quoted or not: the keys as written. A shell
 *  variable is not a key. */
export function ticketLinksOf(args: unknown): Array<{ key: string; kind: RoleLinkKind }> {
  const out: Array<{ key: string; kind: RoleLinkKind }> = [];
  for (const part of commandsRun(args))
    for (const m of part.matchAll(
      /openclaw-ticket\.mjs['"]?\s+(send|read)\s+(?:"([^"]*)"|'([^']*)'|([^\s;&|()]+))/g,
    )) {
      const key = (m[2] ?? m[3] ?? m[4] ?? "").trim();
      if (!key || key.startsWith("-") || /[$`]/.test(key)) continue;
      out.push({ key, kind: m[1] === "send" ? "root-spec" : "root-verify" });
    }
  return out;
}

/** A ticket key as openclaw-ticket.mjs `ticketKeyOf` reads it: a key with a colon as given, a bare tab id as the
 *  root's sibling (`agent:main:tinker:<id>`). The recorder then keeps it only if the desk says it is that root's ticket. */
export function resolveTicketKey(key: string, rootKey: string): string {
  return key.includes(":") ? canonKey(key) : canonKey(rootKey).replace(/[^:]*$/, key);
}

/**
 * The live grader's verdict line (`live-grade.ts` apply): `... live-grade run=<id> ... outcome=<o> reason=<r> ...`.
 * live-grade's `mark` gets only the outcome, the line also names the reason, which is what tells empty from unproven.
 * A test drives the real grader through this parser, so a change of wording fails there and not silently here.
 */
export function gradeFromLogLine(
  line: string,
): { runId: string; outcome: RunOutcome; reason: string } | null {
  const m = /live-grade run=(\S+) .*verdict=failed outcome=(retry|corrected) reason=(\S+)/.exec(
    line,
  );
  if (!m) return null;
  const reason = m[3]!;
  const outcome: RunOutcome =
    m[2] === "corrected"
      ? "corrected"
      : reason === "ended-on-error"
        ? "error"
        : reason === "empty-final"
          ? "empty"
          : reason === "claim-without-tool-call"
            ? "unproven"
            : "retry";
  return { runId: m[1]!, outcome, reason };
}

/** A shell command that tests, builds, type-checks, lints or verifies. Only the command is read, never kept. */
const CHECK =
  /(?:^|[\s;&|(])(?:vitest|jest|pytest|mocha|tsc|tsgo|eslint|oxlint|ruff|mypy|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|(?:pnpm|npm|yarn|bun)\s+(?:run\s+|exec\s+)?(?:test|build|check|lint|typecheck|tsgo|vitest|tsc)|make\s+(?:test|check|build)|minion\s+test|[\w./-]*verify[\w.-]*|[\w./-]*(?:ui-)?tests?\.sh)(?=$|[\s;&|)])/i;

export function isCheckCall(args: unknown): boolean {
  return commandsRun(args).some((part) => CHECK.test(part));
}

// ─── the effort handshake (lane L2's lifecycle event, PLAN.md contract) ────────────────────────────────────────

export type EffortEvent = {
  turnRunId: string;
  selected: string | null;
  selectedSource: string | null;
  ultracodeSelected: boolean | null;
  sent: boolean | null;
  /** The effort that took effect for THIS turn; null unless the outcome says it did (applied or unchanged). */
  effective: string | null;
  ultracodeApplied: boolean | null;
  outcome: string | null;
  latencyMs: number | null;
};

/** `lifecycle` with `phase: "effort"`; undefined for anything else. A late or refused reply has no effective effort. */
export function effortEventOf(runId: string, data: unknown): EffortEvent | undefined {
  if (!isRecord(data) || data.phase !== "effort") return undefined;
  const sel = isRecord(data.selected) ? data.selected : {};
  const app = isRecord(data.applied) ? data.applied : null;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  const outcome = str(data.outcome);
  const took = outcome === "applied" || outcome === "unchanged";
  return {
    turnRunId: str(data.turnRunId) ?? runId,
    selected: str(sel.level),
    selectedSource: str(sel.source),
    ultracodeSelected: bool(sel.ultracode),
    sent: bool(data.sent),
    effective: took && app ? str(app.effort) : null,
    ultracodeApplied: took && app ? bool(app.ultracode) : null,
    outcome,
    latencyMs:
      typeof data.latencyMs === "number" && Number.isFinite(data.latencyMs) && data.latencyMs >= 0
        ? Math.round(data.latencyMs)
        : null,
  };
}

// ─── rows ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Where a session sits: role, parent, objective. Shared by its calls and its runs. */
export type RolePlace = RoleInfo & { card: string | null; step: string | null };

export type RoleCallRow = RolePlace & {
  decisionId: string;
  ts: number;
  runId: string;
  callIndex: number;
  session: string;
  /** The run of the parent session that was open when this call's run began (this process's view). */
  parentRun: string | null;
  requestedModel: string | null;
  requestedEffort: string | null;
  effectiveModel: string | null;
  /**
   * `provider`: the producer named the model on the call's end frame. `route`: the model the router noted for the run
   * (board-normalized), which a provider fallback or alias may not have served. Null when neither is known.
   */
  effectiveModelSource: "provider" | "route" | null;
  effectiveEffort: string | null;
  /** Counters as measured; null when no frame of the call carried one (never filled with 0). */
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
  /** `send`: the lane's own send mark; `route`: the router saw the call leave (embedded lane has no send mark). */
  durationSource: "send" | "route" | null;
};

export type RoleRunRow = RolePlace & {
  runId: string;
  ts: number;
  session: string;
  parentRun: string | null;
  startTs: number | null;
  endTs: number | null;
  ended: "end" | "error" | null;
  /** Null while the grade window is open (`gradeDueTs`), and for a run nobody grades (cron, home chat). */
  outcome: RunOutcome | null;
  outcomeReason: string | null;
  ownerCorrection: boolean | null;
  /** When an open grade window closes by time; null once closed, or for a run with no window. */
  gradeDueTs: number | null;
  /** Failed runs in a row just before this one, in the same chat. */
  retries: number | null;
  toolCalls: number | null;
  /** Check commands whose result came back without error; null when no tool event was seen. */
  checks: number | null;
  /** The owner prompt this run serves (its own chat's, or its root's for an area run). */
  ownerPromptTs: number | null;
  /** The owner prompt arrived in this very run. */
  ownerTurn: boolean;
};

// ─── the read API: per objective, a tree root -> workers -> children ───────────────────────────────────────────

type Tally = Record<string, number>;
const bump = (t: Tally, k: string | null, n = 1): void => {
  const key = k ?? "unknown";
  t[key] = (t[key] ?? 0) + n;
};

export type LedgerNode = {
  session: string;
  role: LedgerRole;
  parent: string | null;
  depth: number;
  calls: number;
  runs: number;
  models: { requested: Tally; effective: Tally };
  effort: { requested: Tally; effective: Tally };
  /** Sums of the measured counters only. */
  tokens: { uncached: number; cacheRead: number; cacheWrite: number; output: number };
  /** Calls with at least one counter unknown: the token sums are a lower bound when this is not 0. */
  usageUnknownCalls: number;
  /** Sum of the call times that were measured, and how many were. */
  durationMs: number;
  durationKnown: number;
  outcomes: Tally;
  failedRuns: number;
  ownerCorrections: number;
  /** Null when no run of this chat showed any tool event. */
  checks: number | null;
};

export type LedgerObjective = {
  ticket: string | null;
  area: string | null;
  card: string | null;
  step: string | null;
  root: string | null;
  nodes: LedgerNode[];
  totals: Omit<LedgerNode, "session" | "role" | "parent" | "depth">;
  /** The root's runs that named this ticket (spec or verify); `shared` ones are not in `totals`. */
  rootLinks: RootLinkEntry[];
  /** From the owner prompt in force at the objective's first call to the root's last answer for that prompt. */
  ownerPromptTs: number | null;
  elapsedMs: number | null;
};

export type RootLinkEntry = {
  runId: string;
  kinds: RoleLinkKind[];
  /** The run named more than one ticket: listed under each, counted in none, summed once in `sharedRootTotals`. */
  shared: boolean;
  calls: number;
  tokens: LedgerNode["tokens"];
  usageUnknownCalls: number;
};

export type RootRunLite = {
  session: string;
  ownerPromptTs: number | null;
  endTs: number | null;
  ended: string | null;
};

const emptyTotals = (): LedgerObjective["totals"] => ({
  calls: 0,
  runs: 0,
  models: { requested: {}, effective: {} },
  effort: { requested: {}, effective: {} },
  tokens: { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  usageUnknownCalls: 0,
  durationMs: 0,
  durationKnown: 0,
  outcomes: {},
  failedRuns: 0,
  ownerCorrections: 0,
  checks: null,
});

const FAILED = new Set(["retry", "corrected", "empty", "unproven", "error"]);

const addCall = (t: LedgerObjective["totals"], c: RoleCallRow): void => {
  t.calls += 1;
  bump(t.models.requested, c.requestedModel);
  bump(t.models.effective, c.effectiveModel);
  bump(t.effort.requested, c.requestedEffort);
  bump(t.effort.effective, c.effectiveEffort);
  t.tokens.uncached += c.input ?? 0;
  t.tokens.cacheRead += c.cacheRead ?? 0;
  t.tokens.cacheWrite += c.cacheWrite ?? 0;
  t.tokens.output += c.output ?? 0;
  if (c.input === null || c.cacheRead === null || c.cacheWrite === null || c.output === null)
    t.usageUnknownCalls += 1;
  if (c.durationMs !== null) {
    t.durationMs += c.durationMs;
    t.durationKnown += 1;
  }
};

const addRun = (t: LedgerObjective["totals"], r: RoleRunRow): void => {
  t.runs += 1;
  // running: no end yet; pending: ended, grade window open; ungraded: a run nobody grades.
  bump(
    t.outcomes,
    r.outcome ?? (r.ended === null ? "running" : r.gradeDueTs !== null ? "pending" : "ungraded"),
  );
  if (r.outcome && FAILED.has(r.outcome)) t.failedRuns += 1;
  if (r.ownerCorrection) t.ownerCorrections += 1;
  if (r.checks !== null) t.checks = (t.checks ?? 0) + r.checks;
};

/** Root runs by id: the tickets each named, with how (spec, verify), and when it began. */
function groupLinks(
  links: readonly RoleLink[],
): Map<string, { ts: number; session: string; kinds: Map<string, Set<RoleLinkKind>> }> {
  const out = new Map<
    string,
    { ts: number; session: string; kinds: Map<string, Set<RoleLinkKind>> }
  >();
  for (const l of links) {
    let g = out.get(l.runId);
    if (!g) {
      g = { ts: l.ts, session: l.session, kinds: new Map() };
      out.set(l.runId, g);
    }
    let k = g.kinds.get(l.ticket);
    if (!k) {
      k = new Set();
      g.kinds.set(l.ticket, k);
    }
    k.add(l.kind);
  }
  return out;
}

/**
 * Fold call and run rows into one entry per objective (ticket). Calls and runs with no ticket are left to `byRole`.
 * `rootRuns` are the root chats' runs, read for the owner's wait: his prompt to the root's first answer after the
 * objective's work last ended. `root` brings the root's own specification and verification (review finding 4): a
 * root run that named ONE ticket counts toward it, with its calls and (`root.runs`) its own end, checks and verdict; a
 * run that named several is listed under each with `shared` and counted in none (see `sharedRootTotals`). Root runs
 * that named no ticket stay out.
 */
export function assembleObjectives(
  calls: readonly RoleCallRow[],
  runs: readonly RoleRunRow[],
  rootRuns: readonly RootRunLite[],
  root: {
    links: readonly RoleLink[];
    calls: readonly RoleCallRow[];
    runs?: readonly RoleRunRow[];
  } = { links: [], calls: [] },
): LedgerObjective[] {
  const byTicket = new Map<string, { calls: RoleCallRow[]; runs: RoleRunRow[] }>();
  for (const c of calls) {
    if (!c.ticket) continue;
    const g = byTicket.get(c.ticket) ?? { calls: [], runs: [] };
    g.calls.push(c);
    byTicket.set(c.ticket, g);
  }
  for (const r of runs) {
    if (!r.ticket) continue;
    const g = byTicket.get(r.ticket) ?? { calls: [], runs: [] };
    g.runs.push(r);
    byTicket.set(r.ticket, g);
  }
  const linked = groupLinks(root.links);
  const callsOfRun = new Map<string, RoleCallRow[]>();
  for (const c of root.calls) {
    if (c.role !== "megachat") continue;
    const list = callsOfRun.get(c.runId) ?? [];
    list.push(c);
    callsOfRun.set(c.runId, list);
  }
  const rootRunOf = new Map((root.runs ?? []).map((r) => [r.runId, r]));
  for (const l of root.links)
    if (!byTicket.has(l.ticket)) byTicket.set(l.ticket, { calls: [], runs: [] });
  const out: LedgerObjective[] = [];
  for (const [ticket, g] of byTicket) {
    const first = g.calls[0] ?? g.runs[0];
    const nodes = new Map<string, LedgerNode>();
    const node = (p: RoleCallRow | RoleRunRow): LedgerNode => {
      let n = nodes.get(p.session);
      if (!n) {
        n = {
          session: p.session,
          role: p.role,
          parent: p.parentSession,
          depth: 0,
          ...emptyTotals(),
        };
        nodes.set(p.session, n);
      }
      return n;
    };
    const totals = emptyTotals();
    for (const c of g.calls) {
      addCall(node(c), c);
      addCall(totals, c);
    }
    for (const r of g.runs) {
      addRun(node(r), r);
      addRun(totals, r);
    }
    const rootLinks: Array<RootLinkEntry & { ts: number }> = [];
    let linkPrompt = Infinity;
    let linkRoot: string | null = null;
    let linkArea: string | null = null;
    for (const [runId, lr] of linked) {
      const kinds = lr.kinds.get(ticket);
      if (!kinds) continue;
      linkRoot ??= lr.session;
      const rc = callsOfRun.get(runId) ?? [];
      const rr = rootRunOf.get(runId);
      linkArea ??= rc[0]?.area ?? rr?.area ?? null;
      linkPrompt = Math.min(linkPrompt, rr?.ownerPromptTs ?? lr.ts);
      const shared = lr.kinds.size > 1;
      const sub = emptyTotals();
      for (const c of rc) addCall(sub, c);
      rootLinks.push({
        runId,
        kinds: [...kinds].sort(),
        shared,
        calls: sub.calls,
        tokens: sub.tokens,
        usageUnknownCalls: sub.usageUnknownCalls,
        ts: lr.ts,
      });
      if (shared) continue;
      for (const c of rc) {
        addCall(node(c), c);
        addCall(totals, c);
      }
      if (rr) {
        addRun(node(rr), rr);
        addRun(totals, rr);
      }
    }
    rootLinks.sort((a, b) => a.ts - b.ts || a.runId.localeCompare(b.runId));
    // Depth below the root: the root itself 0, the ticket chat 1, its children 2; a broken parent chain stops at 1.
    const rootKey = first?.rootSession ?? linkRoot;
    for (const n of nodes.values()) {
      if (n.session === rootKey) {
        n.depth = 0;
        continue;
      }
      let d = 1;
      let p = n.parent;
      const seen = new Set<string>([n.session]);
      while (p && p !== rootKey && nodes.has(p) && !seen.has(p) && d < 16) {
        seen.add(p);
        d += 1;
        p = nodes.get(p)!.parent;
      }
      n.depth = d;
    }
    // The owner's wait: the prompt in force when the objective's first call ran, to the root's FIRST answer to that
    // prompt that came after the objective's last run ended (review finding 4: an answer the root gave before the
    // ticket finished is not when he heard back). It says he heard back, not that the work was verified; a run still
    // open, or no root answer after it, leaves it null. A ticket only its root named so far takes the prompt of the
    // first root run that named it, never a later one.
    let firstTs = first ? Infinity : linkPrompt;
    for (const c of g.calls) firstTs = Math.min(firstTs, c.startedAt ?? c.ts);
    for (const r of g.runs) firstTs = Math.min(firstTs, r.startTs ?? r.ts);
    const prompted = g.runs.find((r) => r.ownerPromptTs !== null)?.ownerPromptTs ?? null;
    const inForce =
      rootKey === null
        ? null
        : rootRuns
            .filter(
              (r) =>
                r.session === rootKey && r.ownerPromptTs !== null && r.ownerPromptTs <= firstTs,
            )
            .reduce<number | null>((m, r) => Math.max(m ?? 0, r.ownerPromptTs!), null);
    const promptTs = inForce ?? prompted;
    // A call whose run has no row here: that run began before the window read and has not ended (an ended one is dated
    // by its end), so the work is not over either.
    const rows = new Set(g.runs.map((r) => r.runId));
    const ends = g.runs.map((r) => r.endTs);
    const lastEnd =
      ends.length === 0 || ends.some((e) => e === null) || g.calls.some((c) => !rows.has(c.runId))
        ? null
        : (ends as number[]).reduce((m, e) => Math.max(m, e), -Infinity);
    const release =
      promptTs === null || rootKey === null || lastEnd === null
        ? null
        : rootRuns
            .filter(
              (r) =>
                r.session === rootKey &&
                r.ownerPromptTs === promptTs &&
                r.ended === "end" &&
                r.endTs !== null &&
                r.endTs >= lastEnd,
            )
            .reduce<number | null>((m, r) => (m === null ? r.endTs! : Math.min(m, r.endTs!)), null);
    out.push({
      ticket,
      area: first?.area ?? linkArea,
      card: [...g.calls, ...g.runs].find((x) => x.card)?.card ?? null,
      step: [...g.calls, ...g.runs].find((x) => x.step)?.step ?? null,
      root: rootKey,
      nodes: [...nodes.values()].sort(
        (a, b) => a.depth - b.depth || a.session.localeCompare(b.session),
      ),
      totals,
      rootLinks: rootLinks.map(({ ts: _ts, ...e }) => e),
      ownerPromptTs: promptTs,
      elapsedMs:
        promptTs !== null && release !== null && release >= promptTs ? release - promptTs : null,
    });
  }
  return out.sort((a, b) => (b.totals.calls || 0) - (a.totals.calls || 0));
}

/** The root runs that named more than one ticket, counted once here and in no objective. */
export function sharedRootTotals(
  links: readonly RoleLink[],
  rootCalls: readonly RoleCallRow[],
  rootRuns: readonly RoleRunRow[] = [],
): LedgerObjective["totals"] {
  const t = emptyTotals();
  const runOf = new Map(rootRuns.map((r) => [r.runId, r]));
  for (const [runId, lr] of groupLinks(links)) {
    if (lr.kinds.size < 2) continue;
    const row = runOf.get(runId);
    if (row) addRun(t, row);
    else t.runs += 1;
    for (const c of rootCalls) if (c.runId === runId && c.role === "megachat") addCall(t, c);
  }
  return t;
}

// ─── the recorder: what runtime.ts feeds from the bus ──────────────────────────────────────────────────────────

/** What the recorder reads from disk; each one injectable for tests. */
export type RoleReads = {
  desk: () => Desk;
  entryOf: (key: string) => SessionInfo | undefined;
  cards: (area: string) => unknown;
};

/** The parts of a call's end the recorder needs (cache-feed.ts `CallEnd`). */
export type CallEndLite = {
  runId: string;
  callIndex: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  modelKey: string;
  startedAt?: number;
  endedAt?: number;
  /** The measured counters, null where unknown (cache-feed.ts). Absent: the numeric fields above are taken as measured. */
  usage?: {
    input: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    output: number | null;
  };
  /** The model the producer named on the end frame. */
  observedModel?: string;
};

/** The parts of the call's decision the recorder needs (store.ts `DecisionRow`). */
export type DecisionLite = {
  id: string;
  ts: number;
  session: string | null;
  chosen: string;
  chosenEffort: string;
};

/** The store calls the recorder makes (implemented by store.ts). */
export type RoleSink = {
  insertRoleCall(r: RoleCallRow): void;
  upsertRoleRun(r: RoleRunRow): void;
  setRoleRunEffort(e: EffortEvent): void;
  setRoleCallsEffort(runId: string, effort: string): void;
  setRoleRunGrade(runId: string, outcome: RunOutcome, reason: string): void;
  roleFailedStreak(session: string, beforeTs: number): number;
  lastOwnerPrompt(session: string, atOrBeforeTs: number): number | null;
  /** A run's start as first seen, with its parent run fixed then; a later write never replaces either. */
  noteRoleRunStart(r: RoleRunStart): void;
  /** The start a process wrote for this run (before a restart, say) and the effort it ran at; undefined when none was. */
  roleRunStart(
    runId: string,
  ): { parentRun: string | null; startTs: number; effort: string | null } | undefined;
  /** A root run named a ticket (spec or verify). */
  insertRoleLink(l: RoleLink): void;
  /** Close every grade window due by `nowTs`: `ended-clean` where no verdict came. */
  settleRoleRunsDue(nowTs: number): number;
  /** The owner prompted `session` at `promptTs`: close its runs that ended before then. */
  settleRoleRunsAtPrompt(session: string, promptTs: number): number;
};

/** What a run's start fixes for good: where it sits, when it began, and the parent run open at that moment. */
export type RoleRunStart = RolePlace & {
  runId: string;
  session: string;
  startTs: number;
  parentRun: string | null;
};

type RunTrack = {
  session?: string;
  startTs: number;
  /** Set at the run's end, so a child that began while this run was open still finds it after it ended. */
  endTs?: number;
  /** The parent run fixed at this run's start; undefined until fixed in this process (or read back from the store). */
  parentRun?: string | null;
  tools: number;
  checks: number;
  /** Check commands started and not yet answered, by tool call id. */
  pendingChecks?: Set<string>;
  /** `openclaw-ticket.mjs send|read` keys this run's tools named, resolved at its end. */
  links?: Array<{ key: string; kind: RoleLinkKind }>;
  ownerPromptTs?: number;
  effort?: EffortEvent;
  /** The effort in the run's stored row, when another process saw the handshake. */
  storedEffort?: string | null;
  /** Its latest attempt ended. Every attempt of a retried run sends its own start and end. */
  ended: boolean;
};

const MAX_TRACKED_RUNS = 512;
/** A run whose end never comes must not grow the map for ever. */
const MAX_OPEN_RUNS = 4_096;
const PLACE_TTL_MS = 30_000;
const PROMPTS_KEPT = 8;

export function createRoleRecorder(d: {
  sink: () => RoleSink | undefined;
  reads: RoleReads;
  now: () => number;
  defer: (fn: () => void) => void;
  onError: (err: unknown) => void;
  /** Runs a person reads (live-grade.ts `gradable`): only these get a grade window; the rest stay null. */
  gradable: (sessionKey: string | undefined) => boolean;
}) {
  const runs = new Map<string, RunTrack>();
  const places = new Map<string, { at: number; place: RolePlace }>();
  const prompts = new Map<string, number[]>();

  /** Room for a new run: the oldest ENDED one goes. An open one still has its checks, links and effort to report. */
  const makeRoom = (): void => {
    if (runs.size <= MAX_TRACKED_RUNS) return;
    for (const [id, t] of runs) {
      if (!t.ended) continue;
      runs.delete(id);
      if (runs.size <= MAX_TRACKED_RUNS) return;
    }
    while (runs.size > MAX_OPEN_RUNS) runs.delete(runs.keys().next().value as string);
  };

  const track = (runId: string, at?: number): RunTrack => {
    let t = runs.get(runId);
    if (!t) {
      t = { startTs: at ?? d.now(), tools: 0, checks: 0, ended: false };
      runs.set(runId, t);
      makeRoom();
    } else if (at !== undefined && at < t.startTs) t.startTs = at;
    return t;
  };

  let placesDesk: Desk | undefined;
  const placeOf = (session: string): RolePlace => {
    // The desk first (the reader hands back the same object until something changed): a chat just made a ticket, or a
    // request just expired, has a new place now, not when the cached one ages out.
    const desk = d.reads.desk();
    if (desk !== placesDesk) {
      places.clear();
      placesDesk = desk;
    }
    const hit = places.get(session);
    const nowMs = d.now();
    if (hit && nowMs - hit.at < PLACE_TTL_MS) return hit.place;
    const info = deriveRole(session, desk, d.reads.entryOf);
    const cs = info.ticket && info.area ? cardStepOf(d.reads.cards(info.area), info.ticket) : null;
    const place: RolePlace = { ...info, card: cs?.card ?? null, step: cs?.step ?? null };
    places.set(session, { at: nowMs, place });
    if (places.size > MAX_TRACKED_RUNS) places.delete(places.keys().next().value as string);
    return place;
  };

  /**
   * The parent session's run that was open at `atTs` (the child's start), read from recorded start and end times, so
   * a parent that ended before the child's first call is still found (review finding 5). Two open parent runs at that
   * moment are ambiguous: null, never the newest guess.
   */
  const parentRunAt = (parent: string | null, atTs: number, self: string): string | null => {
    if (!parent) return null;
    const open: string[] = [];
    for (const [id, t] of runs)
      if (
        id !== self &&
        t.session === parent &&
        t.startTs <= atTs &&
        (t.endTs === undefined || t.endTs >= atTs)
      )
        open.push(id);
    return open.length === 1 ? open[0]! : null;
  };

  /**
   * Fix the run's parent once: the row a process wrote at its start wins (a restart keeps it), else the snapshot at its
   * start time, written to the store at once. Undefined session: not fixed yet, null for now.
   */
  const ensureParent = (runId: string, t: RunTrack, sink: RoleSink): string | null => {
    if (t.parentRun !== undefined) return t.parentRun;
    const stored = sink.roleRunStart(runId);
    if (stored) {
      t.parentRun = stored.parentRun;
      t.startTs = stored.startTs;
      t.storedEffort = stored.effort;
      return t.parentRun;
    }
    if (!t.session) return null;
    const place = placeOf(t.session);
    t.parentRun = parentRunAt(place.parentSession, t.startTs, runId);
    sink.noteRoleRunStart({
      ...place,
      runId,
      session: t.session,
      startTs: t.startTs,
      parentRun: t.parentRun,
    });
    return t.parentRun;
  };

  const promptInForce = (session: string, atTs: number): number | null => {
    const mine = (prompts.get(session) ?? []).filter((p) => p <= atTs);
    if (mine.length) return Math.max(...mine);
    return d.sink()?.lastOwnerPrompt(session, atTs) ?? null;
  };

  const safe = (fn: () => void) =>
    d.defer(() => {
      try {
        fn();
      } catch (err) {
        d.onError(err);
      }
    });

  return {
    /**
     * A lifecycle start (or any first sight) of a run. `explicitParentRun`: the spawn's own parent run id when the
     * producer names one; it wins over the snapshot. The parent is fixed and stored now, not at the child's end.
     */
    onRunStart(
      runId: string,
      session: string | undefined,
      ts: number,
      explicitParentRun?: string,
    ): void {
      const t = track(runId, ts);
      t.ended = false;
      delete t.endTs;
      if (session && !t.session) t.session = canonKey(session);
      if (explicitParentRun && t.parentRun === undefined) t.parentRun = explicitParentRun;
      const explicit = t.parentRun;
      safe(() => {
        const sink = d.sink();
        if (!sink || !t.session) return;
        if (explicit !== undefined && !sink.roleRunStart(runId))
          sink.noteRoleRunStart({
            ...placeOf(t.session),
            runId,
            session: t.session,
            startTs: t.startTs,
            parentRun: explicit,
          });
        else ensureParent(runId, t, sink);
      });
    },

    /** A tool call starts. A check counts only at its result (`onToolResult`); a ticket key is kept for the end. */
    onToolStart(runId: string, args: unknown, toolCallId = ""): void {
      const t = track(runId);
      t.tools += 1;
      if (isCheckCall(args)) (t.pendingChecks ??= new Set()).add(toolCallId);
      for (const l of ticketLinksOf(args)) (t.links ??= []).push(l);
    },

    /** A tool's result: a check started under this id counts when it came back without error. */
    onToolResult(runId: string, toolCallId: string, isError: boolean): void {
      const t = runs.get(runId);
      if (!t?.pendingChecks?.delete(toolCallId)) return;
      if (!isError) t.checks += 1;
    },

    /** Close the grade windows due by now (the read API calls it before reading). */
    settle(): void {
      safe(() => d.sink()?.settleRoleRunsDue(d.now()));
    },

    /** An owner prompt (correction-capture saw his own words) that starts `runId` in `session`. */
    onOwnerPrompt(session: string, runId: string): void {
      const key = canonKey(session);
      const ts = d.now();
      const list = [...(prompts.get(key) ?? []), ts].slice(-PROMPTS_KEPT);
      prompts.set(key, list);
      const t = track(runId, ts);
      t.session ??= key;
      t.ownerPromptTs = ts;
      // His next prompt closes the grade window of this chat's runs that ended before it.
      safe(() => {
        const sink = d.sink();
        if (!sink) return;
        sink.settleRoleRunsAtPrompt(key, ts);
        sink.settleRoleRunsDue(ts);
      });
    },

    onEffort(ev: EffortEvent): void {
      track(ev.turnRunId).effort = ev;
      safe(() => {
        const sink = d.sink();
        if (!sink) return;
        sink.setRoleRunEffort(ev);
        if (ev.effective) sink.setRoleCallsEffort(ev.turnRunId, ev.effective);
      });
    },

    /** The live grader's verdict line, read for the reason `mark` does not carry. */
    onGradeLine(line: string): void {
      const g = gradeFromLogLine(line);
      if (!g) return;
      safe(() => d.sink()?.setRoleRunGrade(g.runId, g.outcome, g.reason));
    },

    onCallEnd(e: CallEndLite, dec: DecisionLite): void {
      const t = track(e.runId, dec.ts);
      if (dec.session) t.session ??= canonKey(dec.session);
      const endedAt = e.endedAt ?? d.now();
      safe(() => {
        const sink = d.sink();
        if (!sink) return;
        // A decision may carry no session; the run's own start named it.
        const session = dec.session ? canonKey(dec.session) : (t.session ?? null);
        const place: RolePlace = session
          ? placeOf(session)
          : { ...deriveRole("", EMPTY_DESK, () => undefined), card: null, step: null };
        const parentRun = ensureParent(e.runId, t, sink);
        const startedAt = e.startedAt ?? dec.ts;
        const dur = endedAt - startedAt;
        const u = e.usage ?? {
          input: e.input,
          cacheRead: e.cacheRead,
          cacheWrite: e.cacheWrite,
          output: e.output,
        };
        sink.insertRoleCall({
          ...place,
          decisionId: dec.id,
          ts: dec.ts,
          runId: e.runId,
          callIndex: e.callIndex,
          session: session ?? "",
          parentRun,
          requestedModel: dec.chosen || null,
          requestedEffort: dec.chosenEffort || null,
          effectiveModel: e.observedModel ?? (e.modelKey || null),
          effectiveModelSource: e.observedModel ? "provider" : e.modelKey ? "route" : null,
          effectiveEffort: t.effort ? t.effort.effective : (t.storedEffort ?? null),
          input: u.input,
          cacheRead: u.cacheRead,
          cacheWrite: u.cacheWrite,
          output: u.output,
          startedAt,
          endedAt,
          durationMs: Number.isFinite(dur) && dur >= 0 ? Math.round(dur) : null,
          durationSource:
            Number.isFinite(dur) && dur >= 0
              ? e.startedAt !== undefined
                ? "send"
                : "route"
              : null,
        });
      });
    },

    onRunEnd(runId: string, session: string | undefined, ended: "end" | "error"): void {
      const t = track(runId);
      if (session) t.session ??= canonKey(session);
      t.ended = true;
      const endTs = d.now();
      t.endTs = endTs;
      // Each end writes the row again, with all the run did until the write runs: the attempts before it, and a result that
      // came right behind the end.
      safe(() => {
        const sink = d.sink();
        const own = t.session;
        if (!sink || !own) return;
        const parentRun = ensureParent(runId, t, sink);
        const place = placeOf(own);
        const area = place.rootSession !== null;
        const promptTs =
          t.ownerPromptTs ??
          (place.role === "megachat"
            ? promptInForce(own, t.startTs)
            : area
              ? promptInForce(place.rootSession!, t.startTs)
              : null);
        const sawTools = t.tools > 0;
        sink.upsertRoleRun({
          ...place,
          runId,
          ts: endTs,
          session: own,
          parentRun,
          startTs: t.startTs,
          endTs,
          ended,
          // Never "done": null until a negative verdict or the window's close; `error` at once for an error end.
          outcome: ended === "error" ? "error" : null,
          outcomeReason: ended === "error" ? "lifecycle-error" : null,
          ownerCorrection: null,
          gradeDueTs: ended === "end" && d.gradable(own) ? endTs + GRADE_WINDOW_MS : null,
          retries: sink.roleFailedStreak(own, t.startTs),
          toolCalls: sawTools ? t.tools : null,
          checks: sawTools ? t.checks : null,
          ownerPromptTs: promptTs,
          ownerTurn: t.ownerPromptTs !== undefined,
        });
        // A root run that named a ticket is that ticket's specification or verification cost.
        if (place.role === "megachat")
          for (const l of t.links ?? []) {
            const ticket = resolveTicketKey(l.key, own);
            const tp = placeOf(ticket);
            if (tp.ticket !== ticket || tp.rootSession !== own) continue;
            sink.insertRoleLink({ runId, ticket, kind: l.kind, ts: t.startTs, session: own });
          }
        sink.settleRoleRunsDue(endTs);
      });
    },

    /** For tests and status. */
    trackedRuns: (): number => runs.size,
  };
}

export type RoleRecorder = ReturnType<typeof createRoleRecorder>;
