import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
/**
 * FORK 2026-12-11 (TINKER_UI_DESIGN_BIBLE/lifecycles.md "Prompts owed a reply (the ledger)"; bug-log
 * `restart-prompt-debt-in-memory`). The prompt ledger: every prompt `chat.send` accepted is a debt, a
 * reply is owed, and the debt is written down until it is paid.
 *
 * Before this, an accepted prompt lived only in process memory (an abort controller, a lane queue, a
 * steer buffer, a follow-up queue). The three restarts of 2026-12-11 lost 3, 9 and 7 prompts that way,
 * cut 1, 2 and 2 turns, and after the boot a wake refused for capacity was answered with a plain text
 * that nothing kept or retried.
 *
 * - Store: `<stateDir>/prompt-ledger/`, one JSON file per entry, written through a temp file and a
 *   rename, deleted when the entry settles. A file that does not parse is renamed `*.bad`.
 * - Settled means answered, or ended by a human (owner abort), or truly dropped by the pipeline. A
 *   refusal for capacity, a run error, a shutdown abort leave it `waiting`.
 * - No clock decides anything here: order is `seq`, presence is the file, proof is the transcript
 *   (prompt-ledger-replay.ts). Clock values are for display and retry delays only.
 */
import { isLocalModelHostDownError } from "../agents/local-model-host.js";
import { disarmLedgerHandover } from "../auto-reply/reply/ledger-handover.js";
import type { ReplyOperation } from "../auto-reply/reply/reply-run-registry.js";
import { resolveStateDir } from "../config/paths.js";
import { classifyAssistantOutcome } from "../fork/turn-outcome.js";
import { isRestartDrainActive } from "../infra/restart-drain.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  isAcpSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { isGatewayShuttingDown } from "./gateway-shutdown-state.js";

export const PROMPT_LEDGER_DIRNAME = "prompt-ledger";
/** Decision 2: params above this many bytes of JSON are stored without their attachments. */
export const PROMPT_LEDGER_MAX_PARAMS_BYTES = 16 * 1024 * 1024;
/** Decision 5: 1, 2, 5, 10 minutes, then every 15 minutes. */
export const PROMPT_LEDGER_RETRY_DELAYS_MS = [60_000, 120_000, 300_000, 600_000] as const;
export const PROMPT_LEDGER_RETRY_STEADY_MS = 15 * 60_000;
/** Decision 5: a waiting entry is given up (`expired`) once its retry delays add up to more than this. */
export const PROMPT_LEDGER_RETRY_TOTAL_MS = 24 * 60 * 60_000;
/**
 * Review 2026-12-11: a turn that FAILED (not a capacity refusal) is retried only when a restart
 * touched it (the ledger re-dispatched it, it failed while the gateway was stopping, or within this
 * window after the boot), and at most PROMPT_LEDGER_FAILED_RETRY_MAX times. Any other failed turn is
 * settled `failed`: its error is in the chat, as before the ledger. Without this bound every
 * ordinary error (a context overflow, a bad model id) was re-run about 100 times in 24 hours.
 */
export const PROMPT_LEDGER_BOOT_WINDOW_MS = 15 * 60_000;
export const PROMPT_LEDGER_FAILED_RETRY_MAX = 6;
/**
 * FORK 2026-12-21: a prompt that waits for a local model's computer (agents/local-model-host.ts) is tried again
 * at least every two minutes, is not limited to the failed tries above, and is given up after a week, not a
 * day: the computer was off for two hours on 2026-12-20, and a weekend is an ordinary absence. One try costs
 * one probe of the host.
 */
export const PROMPT_LEDGER_LOCAL_HOST_RETRY_MS = 120_000;
export const PROMPT_LEDGER_LOCAL_HOST_TOTAL_MS = 7 * 24 * 60 * 60_000;
const LOCAL_HOST_DOWN = "local-host-down";
const NO_CAPACITY = "no-capacity";

function waitsForLocalHost(lastError: string | undefined): boolean {
  return lastError === LOCAL_HOST_DOWN || isLocalModelHostDownError(lastError);
}

/** It was typed into a turn that a restart cut, and the run that went on with that turn has ended without it. */
export const NOT_HANDED_OVER = "not-handed-over";
function wasNotHandedOver({ state, lastError }: PromptLedgerEntry): boolean {
  return state === "waiting" && lastError === NOT_HANDED_OVER;
}

/** A turn has it, or had it when a restart cut that turn. */
function ridesOnRun(entry: PromptLedgerEntry): boolean {
  return entry.runId !== undefined || entry.hostKey !== undefined || entry.state === "steered";
}

/**
 * No model could serve it, and its chat was told that it is kept (refused). That holds after a try that failed, too, but not for
 * a turn that a restart cut. One that is being sent again has no next try.
 */
function waitsForModel(entry: PromptLedgerEntry): boolean {
  return (
    entry.state === "waiting" &&
    entry.nextTryAt !== undefined &&
    (entry.lastError === NO_CAPACITY ||
      waitsForLocalHost(entry.lastError) ||
      (entry.kept === true && !ridesOnRun(entry)))
  );
}

/** The key prefix of the boot replay's one catch-up message per session. Never itself an entry. */
export const LEDGER_CATCHUP_KEY_PREFIX = "ledger-catchup-";

export type PromptLedgerState = "accepted" | "started" | "steered" | "backlogged" | "waiting";

export type PromptLedgerSettleOutcome =
  /** A run that carried the key ended with a delivered reply and no error. */
  | "answered"
  /**
   * The same end, but the turn ran tools and then wrote only the silent token: its text is the narration from
   * before the tools and holds no result (noteTurnText). Finished like `answered`: never tried again.
   */
  | "silent"
  /** The bridge proved this background task finished silently before a retry. */
  | "background-no-reply"
  /** The transcript shows the key's user row followed by a completed assistant turn. */
  | "transcript"
  /** The owner pressed Stop (chat.abort, or a typed stop command). */
  | "owner-abort"
  /** The queue policy refused the turn outright (disposition `dropped`). */
  | "dropped"
  /** The owner sent the same text again by hand and it was answered (decision 5). */
  | "duplicate"
  /** 24 hours of retries, never answered (decision 5). */
  | "expired"
  /** Its turn failed with no restart near it, or failed PROMPT_LEDGER_FAILED_RETRY_MAX times after one. */
  | "failed"
  /** The session was deleted or reset by a human act (endSessionTurns). */
  | "session-reset"
  /** 2026-12-23: a standing-job reminder a newer reminder of the same job replaced. */
  | "superseded"
  /** 2026-12-23: a standing-job reminder whose job is switched off (megachat-reminder.json). */
  | "reminder-off";

/** What `chat.send` received, enough to dispatch it again. Never the idempotency or session key. */
export type PromptLedgerParams = {
  message: string;
  thinking?: string;
  model?: string;
  deliver?: boolean;
  originatingChannel?: string;
  originatingTo?: string;
  originatingAccountId?: string;
  originatingThreadId?: string;
  attachments?: unknown[];
  /** FORK 2026-12-20: a dictated prompt's unsure words (gateway/chat-dictation.ts). */
  dictation?: unknown;
  /** FORK 2026-12-23: sent from a Tinker page in Spanish (gateway/chat-ui-lang.ts). */
  uiLang?: unknown;
  timeoutMs?: number;
  systemInputProvenance?: unknown;
  systemProvenanceReceipt?: string;
};

export type PromptLedgerEntry = {
  v: 1;
  key: string;
  sessionKey: string;
  agentId: string;
  /** Gateway clock at the ack. Display only. */
  acceptedAt: number;
  /** Order of acceptance; above every entry on disk when written. */
  seq: number;
  params: PromptLedgerParams;
  attachmentsDropped?: boolean;
  state: PromptLedgerState;
  /** In-process bridge proof, bound to this acceptance. Never copied from chat.send params. */
  backgroundNoReply?: string;
  /** The run id of its own run, once one started. A run that failed is no longer named; one that a restart cut is. */
  runId?: string;
  /** For `steered`: the first prompt key of the turn it was steered into, when that turn had one. */
  hostKey?: string;
  /** For `steered`: the words that its turn was given for it. Not those of `params`: a time stands in front, a "/think high" is gone. */
  steeredAs?: string;
  /** Re-dispatches made by the ledger (boot and retry). */
  attempts: number;
  /** Retry-timer firings, which pick the next delay. */
  retries: number;
  /** Sum of the retry delays waited so far. Decides expiry without reading the wall clock. */
  waitedMs: number;
  /** Turns that failed for it (capacity refusals are not counted). */
  failures: number;
  /** Its chat was told that it is kept until a model can serve. */
  kept?: boolean;
  lastError?: string;
  /** Wall clock of the next retry. Display only; the timer runs on the monotonic clock. */
  nextTryAt?: number;
  /** When the ledger last re-dispatched it (boot replay, retry, or quoted in a catch-up). */
  replayedAt?: number;
  /** The boot that accepted it or last re-dispatched it. */
  bootId: string;
};

export type PromptSource = "owner" | "ticket-wake" | "long-job" | "decisions-panel" | "background";

function backgroundReceipt(entry: PromptLedgerEntry): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([entry.key, entry.sessionKey, entry.seq, entry.acceptedAt, entry.params]),
    )
    .digest("hex");
}

export function hasBackgroundNoReply(entry: PromptLedgerEntry): boolean {
  return (
    entry.key.startsWith("bg-turn-bgt-") &&
    typeof entry.backgroundNoReply === "string" &&
    entry.backgroundNoReply === backgroundReceipt(entry)
  );
}

/** Decision 6: the sender, told apart by key prefix. */
export function promptSourceOf(key: string): PromptSource {
  if (key.startsWith("longjob-")) {
    return "long-job";
  }
  if (key.startsWith("wake-")) {
    return "ticket-wake";
  }
  if (key.startsWith("pending-")) {
    return "decisions-panel";
  }
  if (key.startsWith("bg-turn-")) {
    return "background";
  }
  return "owner";
}

type SessionEntryLike = {
  spawnDepth?: unknown;
  subagentRole?: unknown;
};

/**
 * Invariant 1's exemptions: the reason a prompt is NOT stored, or null when it is. Mirrors
 * `shouldSkipMainRecovery` (agents/main-session-restart-recovery.ts) for the sessions boot recovery
 * leaves alone, plus guard Allow taps (a grant must come from the owner's own tap, never from a
 * replay), and the ledger's own catch-up messages.
 *
 * 2026-12-13: fractal reflection sessions are stored. Their prompt existed nowhere else, so a restart
 * that caught a Fractal queued or starting left boot recovery only its generic "resume" text, and the
 * reflection answered "nothing to resume" (13 Fractals on 12-12 and 12-13). The replay re-sends a
 * Fractal's own prompt with its own key (prompt-ledger-replay.ts), and recovery sends it nothing.
 * `dispatchAgent:false` probes return before the ledger is reached (chat.ts).
 */
export function promptLedgerExemption(params: {
  sessionKey: string;
  key: string;
  entry?: SessionEntryLike | null;
}): string | null {
  const { sessionKey, key, entry } = params;
  if (key.startsWith("pending-allow-")) {
    return "guard-allow";
  }
  if (key.startsWith(LEDGER_CATCHUP_KEY_PREFIX)) {
    return "catch-up";
  }
  if (typeof entry?.spawnDepth === "number" && entry.spawnDepth > 0) {
    return "sub-agent";
  }
  if (entry?.subagentRole != null) {
    return "sub-agent";
  }
  if (isSubagentSessionKey(sessionKey)) {
    return "sub-agent";
  }
  if (isCronSessionKey(sessionKey)) {
    return "cron";
  }
  if (isAcpSessionKey(sessionKey)) {
    return "acp";
  }
  const rest = parseAgentSessionKey(sessionKey)?.rest ?? "";
  if (rest.startsWith("temp:")) {
    return "temp";
  }
  return null;
}

/** The prompt run a Fractal reflection session reflects on (`agent:<id>:fractal:<P>`), else null. */
export function fractalParentOfSessionKey(sessionKey: string): string | null {
  const rest = parseAgentSessionKey(sessionKey)?.rest ?? "";
  if (!rest.startsWith("fractal:")) {
    return null;
  }
  const parent = rest.slice("fractal:".length);
  return parent && !parent.includes(":") ? parent : null;
}

export function promptLedgerFileName(key: string): string {
  return `${crypto.createHash("sha256").update(key).digest("hex").slice(0, 40)}.json`;
}

const STATES: ReadonlySet<string> = new Set([
  "accepted",
  "started",
  "steered",
  "backlogged",
  "waiting",
]);

function parseEntry(raw: unknown): PromptLedgerEntry | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const e = raw as Partial<PromptLedgerEntry>;
  if (
    e.v !== 1 ||
    typeof e.key !== "string" ||
    !e.key ||
    typeof e.sessionKey !== "string" ||
    !e.sessionKey ||
    typeof e.seq !== "number" ||
    !Number.isFinite(e.seq) ||
    typeof e.state !== "string" ||
    !STATES.has(e.state) ||
    !e.params ||
    typeof e.params !== "object" ||
    typeof (e.params as { message?: unknown }).message !== "string"
  ) {
    return null;
  }
  return {
    ...(e as PromptLedgerEntry),
    agentId: typeof e.agentId === "string" ? e.agentId : "",
    acceptedAt: typeof e.acceptedAt === "number" ? e.acceptedAt : 0,
    attempts: typeof e.attempts === "number" ? e.attempts : 0,
    retries: typeof e.retries === "number" ? e.retries : 0,
    waitedMs: typeof e.waitedMs === "number" ? e.waitedMs : 0,
    failures: typeof e.failures === "number" ? e.failures : 0,
    bootId: typeof e.bootId === "string" ? e.bootId : "",
  };
}

/** Decision 2: the params to store, and whether the attachments had to be left out. */
export function boundLedgerParams(params: PromptLedgerParams): {
  params: PromptLedgerParams;
  attachmentsDropped: boolean;
} {
  const size = Buffer.byteLength(JSON.stringify(params), "utf8");
  if (size <= PROMPT_LEDGER_MAX_PARAMS_BYTES || !params.attachments?.length) {
    return { params, attachmentsDropped: false };
  }
  const { attachments: _dropped, ...rest } = params;
  return { params: rest, attachmentsDropped: true };
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return typeof cause === "string" ? cause : JSON.stringify(cause);
}

export function retryDelayMs(retries: number): number {
  return PROMPT_LEDGER_RETRY_DELAYS_MS[retries] ?? PROMPT_LEDGER_RETRY_STEADY_MS;
}

type LedgerLog = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
};

export type PromptLedgerOptions = {
  dir: string;
  log?: LedgerLog;
  /** Wall clock, for display fields. */
  now?: () => number;
  /** Monotonic clock, for retry due times. */
  monoNow?: () => number;
  bootId?: string;
  /** The reply operation registered for a session (steered / backlogged settle). */
  getOperation?: (sessionKey: string) => ReplyOperation | undefined;
  /** The gateway is draining for a restart or shutting down. */
  restartInProgress?: () => boolean;
  /** Milliseconds since this process started (monotonic). */
  uptimeMs?: () => number;
  /**
   * 2026-12-24 (s17 review round 2, §4): a follow-up queue still holds an item that answers this key
   * (auto-reply/reply/queue/state.ts isPromptKeyQueued). A failed follow-up whose item the drain kept will run again
   * and settle by itself; only one retry owner may exist. Absent: never queued.
   */
  isQueued?: (key: string) => boolean;
};

export type PromptLedgerStatus = {
  bootId: string;
  dir: string;
  counts: Record<PromptLedgerState, number> & { total: number };
  open: Array<{
    key: string;
    sessionKey: string;
    state: PromptLedgerState;
    seq: number;
    source: PromptSource;
    acceptedAt: number;
    attempts: number;
    retries: number;
    nextTryAt?: number;
    lastError?: string;
    replayedAt?: number;
    attachmentsDropped?: boolean;
  }>;
  /**
   * The sessions whose last turn ended silent after `tools` tools, oldest first; each until its next turn starts.
   * In memory: a restart forgets them (their entries stay settled).
   */
  silentEnds: Array<{ sessionKey: string; runId: string; tools: number; at: number }>;
  counters: {
    accepted: number;
    settled: Record<PromptLedgerSettleOutcome, number>;
    waiting: number;
    redispatched: { boot: number; retry: number };
    catchups: number;
    badFiles: number;
  };
};

function emptySettled(): Record<PromptLedgerSettleOutcome, number> {
  return {
    answered: 0,
    silent: 0,
    "background-no-reply": 0,
    transcript: 0,
    "owner-abort": 0,
    dropped: 0,
    duplicate: 0,
    expired: 0,
    failed: 0,
    "session-reset": 0,
    superseded: 0,
    "reminder-off": 0,
  };
}

type Watch = {
  /** The operation the entry rides on, once known. */
  op?: ReplyOperation;
};

/** A turn that ended silent after `tools` tools (noteTurnText). */
type SilentEnd = { runId: string; tools: number; at: number };
/** A chat may never start a next turn, so what is kept is bounded by count. */
const SILENT_ENDS_MAX = 200;

/** Newest last; past the bound the oldest go. */
function keepSilentEnd(ends: Map<string, SilentEnd>, key: string, end: SilentEnd): void {
  ends.delete(key);
  ends.set(key, end);
  for (const oldest of ends.keys()) {
    if (ends.size <= SILENT_ENDS_MAX) {
      return;
    }
    ends.delete(oldest);
  }
}

export class PromptLedger {
  readonly dir: string;
  readonly bootId: string;
  private readonly log: LedgerLog;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly getOperation?: (sessionKey: string) => ReplyOperation | undefined;
  private readonly restartInProgress: () => boolean;
  private readonly uptimeMs: () => number;
  private readonly isQueued: (key: string) => boolean;
  private entries = new Map<string, PromptLedgerEntry>();
  private loaded = false;
  private nextSeq = 1;
  /** Keys found on disk at load (or at carryOver): the debts of earlier boots, the only ones the boot replay pays. */
  private readonly loadedKeys = new Set<string>();
  /** Monotonic due time of each waiting entry the retry timer owns. */
  private readonly dueAt = new Map<string, number>();
  /** The delay each due time was scheduled with (added to waitedMs when it fires). */
  private readonly dueDelay = new Map<string, number>();
  /** Entries steered into a turn or taken from the follow-up queue, and the operation they ride on. In memory: a boot drops them. */
  private readonly watches = new Map<string, Watch>();
  /** Runs that an earlier gateway of this same process had at work (carryOver). Some end only after the next one has begun. */
  private readonly cutRuns = new Set<string>();
  /** catch-up key -> the entry keys it quotes. */
  private readonly catchups = new Map<string, string[]>();
  /**
   * 2026-12-24 (s17 review round 2, §1c): keys this process re-dispatched (noteRedispatch) whose holder has not given
   * them back yet: chat.send, a lane, a follow-up queue or a run holds them until they settle or park `waiting`. A
   * pay never waits on, defers or sends such a key again. Process memory: a boot ends every holder.
   */
  private readonly inFlight = new Set<string>();
  /** How many times chat.send accepted each key in this process (accept), read across a missed ack. */
  private readonly acceptMarks = new Map<string, number>();
  /** Run id -> its silent end, read when the run's prompts settle (runEnded). */
  private readonly silentRuns = new Map<string, SilentEnd>();
  /** The same by reply operation: a queued turn runs under an id that no entry names (tick). */
  private readonly silentOps = new WeakSet<ReplyOperation>();
  /** Session key -> its last turn's silent end, for the readers (status). */
  private readonly silentSessions = new Map<string, SilentEnd>();
  private readonly counters: PromptLedgerStatus["counters"] = {
    accepted: 0,
    settled: emptySettled(),
    waiting: 0,
    redispatched: { boot: 0, retry: 0 },
    catchups: 0,
    badFiles: 0,
  };

  constructor(opts: PromptLedgerOptions) {
    this.dir = opts.dir;
    this.log = opts.log ?? createSubsystemLogger("gateway");
    this.now = opts.now ?? (() => Date.now());
    this.monoNow = opts.monoNow ?? (() => performance.now());
    this.bootId = opts.bootId ?? crypto.randomUUID().slice(0, 8);
    this.getOperation = opts.getOperation;
    this.restartInProgress = opts.restartInProgress ?? (() => false);
    this.uptimeMs = opts.uptimeMs ?? (() => process.uptime() * 1000);
    this.isQueued = opts.isQueued ?? (() => false);
  }

  // ---- disk ----

  /** Read every entry on disk once. A file that does not parse is renamed `*.bad`; the rest load. */
  load(): void {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names.toSorted()) {
      const file = path.join(this.dir, name);
      if (name.endsWith(".tmp")) {
        // A write the stop cut before its rename: the entry it was replacing is still there.
        try {
          fs.unlinkSync(file);
        } catch {}
        continue;
      }
      if (!name.endsWith(".json")) {
        continue;
      }
      let entry: PromptLedgerEntry | null = null;
      try {
        entry = parseEntry(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch {
        entry = null;
      }
      if (!entry) {
        this.counters.badFiles += 1;
        try {
          fs.renameSync(file, `${file}.bad`);
        } catch {}
        this.log.warn(`[prompt-ledger] unreadable entry renamed ${name}.bad`);
        continue;
      }
      const known = this.entries.get(entry.key);
      if (known && known.seq <= entry.seq) {
        continue;
      }
      this.entries.set(entry.key, entry);
      this.loadedKeys.add(entry.key);
      this.nextSeq = Math.max(this.nextSeq, entry.seq + 1);
    }
  }

  private write(entry: PromptLedgerEntry): boolean {
    const file = path.join(this.dir, promptLedgerFileName(entry.key));
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(entry), "utf8");
      fs.renameSync(tmp, file);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      this.log.warn(`[prompt-ledger] write failed key=${entry.key}: ${String(err)}`);
      return false;
    }
  }

  private remove(key: string): void {
    try {
      fs.unlinkSync(path.join(this.dir, promptLedgerFileName(key)));
    } catch {}
  }

  // ---- reads ----

  get(key: string): PromptLedgerEntry | undefined {
    this.load();
    return this.entries.get(key);
  }

  /** Every open entry, in `seq` order. */
  list(): PromptLedgerEntry[] {
    this.load();
    return [...this.entries.values()].toSorted((a, b) => a.seq - b.seq);
  }

  /** The entries an earlier boot left: what the boot replay owes. */
  listCarriedOver(): PromptLedgerEntry[] {
    return this.list().filter((e) => this.loadedKeys.has(e.key));
  }

  /**
   * The prompts of a chat whose turn a restart cut: the run that recovery starts goes on with them. One that no turn had taken
   * yet comes behind that run.
   */
  cutPrompts(sessionKey: string): string[] {
    return this.listCarriedOver()
      .filter((e) => e.sessionKey === sessionKey && ridesOnRun(e) && !waitsForModel(e))
      .map((e) => e.key);
  }

  /** Steered into a turn by this gateway, not by the one before. The text can still come back until that run is over. */
  isSteeredHere(key: string): boolean {
    return this.entries.get(key)?.state === "steered" && this.watches.has(key);
  }

  /** What is open now is a debt of an earlier boot: see carryPromptsOver. */
  carryOver(): void {
    for (const { key, runId, hostKey } of this.list()) {
      this.loadedKeys.add(key);
      for (const run of [runId, hostKey]) {
        if (run) {
          this.cutRuns.add(run);
        }
      }
    }
  }

  isCatchupKey(key: string): boolean {
    return this.catchups.has(key);
  }

  catchupKeys(catchupKey: string): readonly string[] {
    return this.catchups.get(catchupKey) ?? [];
  }

  /** Re-dispatched by this process and not given back yet (inFlight). */
  isInFlight(key: string): boolean {
    return this.inFlight.has(key);
  }

  /** How many times chat.send accepted `key` in this process. A send compares it across a missed ack. */
  acceptMark(key: string): number {
    return this.acceptMarks.get(key) ?? 0;
  }

  // ---- the chat.send hooks ----

  /**
   * Invariant 1: on disk before the dispatch starts. A key already held (a re-dispatch of the same
   * prompt) keeps its seq, its attempts and its retry clock, and goes back to `accepted`.
   * Returns false when nothing was stored (exempt, or the write failed).
   */
  accept(input: {
    key: string;
    sessionKey: string;
    agentId: string;
    params: PromptLedgerParams;
    sessionEntry?: SessionEntryLike | null;
  }): boolean {
    this.load();
    if (
      promptLedgerExemption({
        sessionKey: input.sessionKey,
        key: input.key,
        entry: input.sessionEntry,
      })
    ) {
      return false;
    }
    this.acceptMarks.set(input.key, this.acceptMark(input.key) + 1);
    const known = this.entries.get(input.key);
    if (known) {
      const next: PromptLedgerEntry = {
        ...known,
        state: "accepted",
        runId: undefined,
        hostKey: undefined,
        nextTryAt: undefined,
      };
      this.dueAt.delete(input.key);
      this.dueDelay.delete(input.key);
      this.watches.delete(input.key);
      this.entries.set(input.key, next);
      return this.write(next);
    }
    const bounded = boundLedgerParams(input.params);
    const entry: PromptLedgerEntry = {
      v: 1,
      key: input.key,
      sessionKey: input.sessionKey,
      agentId: input.agentId,
      acceptedAt: this.now(),
      seq: this.nextSeq++,
      params: bounded.params,
      ...(bounded.attachmentsDropped ? { attachmentsDropped: true } : {}),
      state: "accepted",
      attempts: 0,
      retries: 0,
      waitedMs: 0,
      failures: 0,
      bootId: this.bootId,
    };
    if (!this.write(entry)) {
      return false;
    }
    this.entries.set(entry.key, entry);
    this.counters.accepted += 1;
    this.log.info(
      `[prompt-ledger] accepted key=${entry.key} session=${entry.sessionKey} seq=${entry.seq}${
        bounded.attachmentsDropped ? " attachmentsDropped=true" : ""
      }`,
    );
    return true;
  }

  private update(key: string, patch: Partial<PromptLedgerEntry>): PromptLedgerEntry | undefined {
    this.load();
    const known = this.entries.get(key);
    if (!known) {
      return undefined;
    }
    const next = { ...known, ...patch };
    this.entries.set(key, next);
    this.write(next);
    return next;
  }

  // Only remember the evidence. The first dispatch and any live recovery keep running.
  noteBackgroundNoReply(wake: {
    idempotencyKey: string;
    sessionKey: string;
    message: string;
    model?: string;
  }): void {
    const entry = this.get(wake.idempotencyKey);
    if (
      !entry ||
      !/^bg-turn-bgt-[a-z0-9]+-[a-z0-9]+$/.test(entry.key) ||
      entry.sessionKey !== wake.sessionKey ||
      entry.params.message !== wake.message ||
      entry.params.model !== wake.model ||
      entry.attachmentsDropped ||
      Object.keys(entry.params).some((key) => key !== "message" && key !== "model") ||
      !wake.message.startsWith("⟦AGENT:⏱ Background⟧ Background task: ") ||
      !wake.message.endsWith(`[bg-turn ${entry.key.slice("bg-turn-".length)}]`)
    ) {
      return;
    }
    this.update(entry.key, { backgroundNoReply: backgroundReceipt(entry) });
    this.log.info(
      `[prompt-ledger] background-no-reply key=${entry.key} session=${entry.sessionKey}`,
    );
  }

  /** Its own run began. */
  markStarted(key: string, runId: string): void {
    disarmLedgerHandover(key);
    this.watches.delete(key);
    this.update(key, { state: "started", runId });
  }

  /**
   * Delivered into the running turn. Decision 3: settled by the successful end of THAT turn, which
   * is the operation registered for the session right now. A turn started by the `agent` call (a
   * restart recovery's resume, a subagent announce, a wake) registers no operation: `agentRunId` names
   * that run instead, and its answered end settles the entry (runEnded, called from agent.ts).
   */
  markSteered(key: string, host?: ReplyOperation, agentRunId?: string, steeredAs?: string): void {
    disarmLedgerHandover(key);
    const op = host ?? this.lookupOperation(key);
    this.watches.set(key, { op });
    const hostKey = op ? op.promptKey : agentRunId;
    this.update(key, {
      state: "steered",
      steeredAs,
      ...(hostKey && hostKey !== key ? { hostKey } : {}),
    });
    // 2026-12-23 (ticket mxxo8hld): a steered 15:04 prompt was never settled with its host's end, and
    // nothing said what it rode on. Name the host, so the next one shows which link is missing.
    const entry = this.entries.get(key);
    this.log.info(
      `[prompt-ledger] steered key=${key} session=${entry?.sessionKey ?? "?"} host=${
        op
          ? `op:${op.promptKey ?? "?"}${op.result ? `(ended:${op.result.kind})` : ""}`
          : agentRunId
            ? `run:${agentRunId}`
            : "none"
      }`,
    );
  }

  /** In the follow-up queue. Decision 3: settled by the follow-up run that names its key. */
  markBacklogged(key: string): void {
    disarmLedgerHandover(key);
    if (!this.entries.has(key)) {
      return;
    }
    this.watches.set(key, {});
    this.update(key, { state: "backlogged", hostKey: undefined });
  }

  /**
   * A run has begun that answers prompts from the follow-up queue. chat.send never sees its id: they are `started` with it here.
   * Without this a restart left them as prompts that no turn had taken, and they were sent again after recovery had gone on with
   * their turn, or after the user had stopped that. The run itself names them: their operation is made while another run of the
   * chat (a message of another agent, the report of a sub-agent) can still be at work before theirs.
   */
  noteTurn(runId: string, promptKeys: readonly string[] = []): void {
    for (const key of promptKeys) {
      const entry = this.entries.get(key);
      if (!entry || !this.watches.has(key) || entry.runId === runId) {
        continue;
      }
      const op = this.lookupOperation(key);
      this.watches.set(key, op?.promptKeys?.includes(key) ? { op } : {});
      this.update(key, { state: "started", runId });
    }
  }

  private lookupOperation(key: string): ReplyOperation | undefined {
    const entry = this.entries.get(key);
    return entry ? this.getOperation?.(entry.sessionKey) : undefined;
  }

  /**
   * Refused or failed: kept, and tried again after the next delay of decision 5. Returns false when
   * the key is not in the ledger (exempt, or already settled).
   */
  markWaiting(key: string, reason: string, detail?: { pair?: string; error?: string }): boolean {
    this.load();
    const known = this.entries.get(key);
    if (!known) {
      return false;
    }
    // A busy chat only puts its try off. Why it waits stays the same: for want of a model, or because it was not handed over.
    const isPutOff = reason === "session-busy" && (waitsForModel(known) || wasNotHandedOver(known));
    const lastError = detail?.error ?? (isPutOff ? known.lastError : reason);
    const delay = waitsForLocalHost(lastError)
      ? Math.min(retryDelayMs(known.retries), PROMPT_LEDGER_LOCAL_HOST_RETRY_MS)
      : retryDelayMs(known.retries);
    // Given back: its holder let it go, and the retry timer owns it now.
    this.inFlight.delete(key);
    disarmLedgerHandover(key);
    this.watches.delete(key);
    this.dueAt.set(key, this.monoNow() + delay);
    this.dueDelay.set(key, delay);
    this.update(key, {
      state: "waiting",
      lastError,
      nextTryAt: this.now() + delay,
      ...(detail?.pair ? { kept: true } : {}),
    });
    this.counters.waiting += 1;
    this.log.info(
      `[prompt-ledger] waiting key=${key} reason=${reason}${detail?.pair ? ` pair=${detail.pair}` : ""}${
        detail?.error ? ` error=${JSON.stringify(detail.error.slice(0, 200))}` : ""
      } retryInMs=${delay}`,
    );
    return true;
  }

  /**
   * Failure c: refused for capacity before any run started. The key (or every entry a catch-up key
   * quotes) goes to `waiting`. "kept" when something was kept, so the refusal text can say so;
   * "kept-again" when every entry was already waiting for capacity, so the chat is told once and
   * not at every retry (review 2026-12-11); false when nothing was kept.
   */
  refused(key: string, pair: string): false | "kept" | "kept-again" {
    this.load();
    const keys = [key, ...(this.catchups.get(key) ?? [])];
    this.catchups.delete(key);
    const reason = pair === "local" ? LOCAL_HOST_DOWN : NO_CAPACITY;
    let kept = false;
    let again = true;
    for (const k of keys) {
      const known = this.entries.get(k);
      if (!known) {
        continue;
      }
      again = again && known.lastError === reason;
      kept = this.markWaiting(k, reason, { pair }) || kept;
    }
    if (!kept) {
      return false;
    }
    return again ? "kept-again" : "kept";
  }

  /**
   * A turn failed for `key` (not a capacity refusal). Waiting when a restart touched it and it has
   * failures left; otherwise settled `failed` (see PROMPT_LEDGER_BOOT_WINDOW_MS).
   */
  private failed(key: string, reason: string, error: string): void {
    const known = this.entries.get(key);
    if (!known) {
      return;
    }
    const hostDown = isLocalModelHostDownError(error);
    const touched =
      known.attempts > 0 ||
      this.loadedKeys.has(key) ||
      this.restartInProgress() ||
      // FORK 2026-12-20: a local model's computer went away. The next try asks it first (local-model-host.ts).
      hostDown ||
      this.uptimeMs() < PROMPT_LEDGER_BOOT_WINDOW_MS;
    const failures = hostDown ? known.failures : known.failures + 1;
    if (!touched || failures > PROMPT_LEDGER_FAILED_RETRY_MAX) {
      this.log.info(
        `[prompt-ledger] not retried key=${key} reason=${reason} failures=${failures} restartTouched=${touched} error=${JSON.stringify(error.slice(0, 200))}`,
      );
      this.settle(key, "failed");
      return;
    }
    // The run it rode on is over. One that a restart has cut is not: recovery goes on with its turn.
    const ridesOn = known.runId ?? known.hostKey;
    const cut = this.restartInProgress() || (ridesOn !== undefined && this.cutRuns.has(ridesOn));
    this.entries.set(key, {
      ...known,
      failures,
      ...(cut ? {} : { runId: undefined, hostKey: undefined }),
    });
    this.markWaiting(key, reason, { error });
  }

  /**
   * The session was deleted or reset by a human act (endSessionTurns): it owes no reply. `exceptKeys`
   * are runs that cleanup leaves alone (a typed /new's own prompt), which settle by themselves.
   */
  sessionEnded(sessionKeys: readonly string[], exceptKeys?: ReadonlySet<string>): void {
    this.load();
    const keys = new Set(sessionKeys);
    for (const entry of Array.from(this.entries.values())) {
      if (keys.has(entry.sessionKey) && !exceptKeys?.has(entry.key)) {
        this.settle(entry.key, "session-reset");
      }
    }
    for (const key of keys) {
      this.silentSessions.delete(key);
    }
  }

  /** Delete the entry: answered, or ended by a human, or truly dropped. Twice is a no-op. */
  settle(key: string, outcome: PromptLedgerSettleOutcome): boolean {
    this.load();
    const known = this.entries.get(key);
    if (!known) {
      return false;
    }
    this.entries.delete(key);
    this.loadedKeys.delete(key);
    this.dueAt.delete(key);
    this.dueDelay.delete(key);
    this.watches.delete(key);
    this.inFlight.delete(key);
    this.acceptMarks.delete(key);
    disarmLedgerHandover(key);
    this.remove(key);
    this.counters.settled[outcome] += 1;
    const line = `[prompt-ledger] settled key=${key} session=${known.sessionKey} outcome=${outcome}`;
    if (outcome === "expired") {
      this.log.warn(`${line} (retries used up, never answered)`);
    } else if (outcome === "failed") {
      this.log.warn(`${line} (its turn failed; the error is in the chat)`);
    } else if (outcome === "silent") {
      this.log.info(`${line} (its turn ended silent after its tools: no result in its text)`);
    } else {
      this.log.info(line);
    }
    return true;
  }

  /**
   * A run carrying `key` ended (its own run, or a catch-up). `answered` (or `silent`, noteTurnText) settles
   * the key, every entry steered into it and every entry a catch-up quoted; a failure goes to `failed()`
   * for each (waiting when a restart touched it, else settled `failed`).
   */
  runEnded(key: string, result: { ok: true } | { ok: false; error: string }): void {
    this.load();
    const silent = this.silentRuns.has(this.entries.get(key)?.runId ?? key);
    const keys = new Set<string>([key, ...(this.catchups.get(key) ?? [])]);
    // FORK 2026-12-20: a run that took over a frozen turn carries that turn's prompt (noteResumed).
    for (const entry of this.entries.values()) {
      if (carrierRun(entry) === key) {
        keys.add(entry.key);
      }
    }
    for (const entry of this.entries.values()) {
      if (entry.state === "steered" && entry.hostKey && keys.has(entry.hostKey)) {
        keys.add(entry.key);
      }
    }
    this.catchups.delete(key);
    for (const k of keys) {
      if (!this.entries.has(k)) {
        continue;
      }
      if (result.ok) {
        this.settle(k, silent ? "silent" : "answered");
      } else {
        this.failed(k, "run-failed", result.error);
      }
    }
  }

  /**
   * Decision 4: the owner aborted. With `runKeys`, the entries of those runs and every entry steered
   * into them; without, every entry of the session but those that wait for a model: the chat was told
   * that they are kept. FORK 2026-12-23 (bug-log `stopped-prompt-sent-again`): what waited for anything
   * else (a restart had cut it, its chat was busy) stayed too, and ran again seconds after the Stop.
   * `interruptOnly`: nobody pressed Stop, a compaction or a steer ended the run at work. What waits for its own next try stays, too.
   */
  ownerAbort(params: {
    sessionKey: string;
    runKeys?: readonly string[];
    interruptOnly?: boolean;
  }): void {
    this.load();
    const settle: string[] = [];
    if (params.runKeys) {
      const runKeys = new Set(params.runKeys);
      for (const entry of this.entries.values()) {
        const watchOp = this.watches.get(entry.key)?.op;
        const carrier = carrierRun(entry);
        if (
          runKeys.has(entry.key) ||
          (carrier !== undefined && runKeys.has(carrier)) ||
          (entry.state === "steered" && entry.hostKey && runKeys.has(entry.hostKey)) ||
          (watchOp?.promptKeys ?? []).some((k) => runKeys.has(k))
        ) {
          settle.push(entry.key);
        }
        for (const catchupKey of runKeys) {
          if (this.catchups.get(catchupKey)?.includes(entry.key)) {
            settle.push(entry.key);
          }
        }
      }
    } else {
      for (const entry of this.entries.values()) {
        const waits = entry.state === "waiting" && !ridesOnRun(entry);
        const stays =
          waitsForModel(entry) ||
          (params.interruptOnly === true && (waits || wasNotHandedOver(entry)));
        if (entry.sessionKey === params.sessionKey && !stays) {
          settle.push(entry.key);
        }
      }
    }
    for (const key of settle) {
      this.settle(key, "owner-abort");
    }
  }

  // ---- the replay's hooks (prompt-ledger-replay.ts) ----

  /**
   * Invariant 4: before a re-dispatch, record it on disk (replayedAt, bootId). Returns false when
   * this boot already re-dispatched the entry from its boot replay (the same step run twice).
   */
  noteRedispatch(key: string, source: "boot" | "retry"): boolean {
    const known = this.get(key);
    if (!known) {
      return false;
    }
    if (source === "boot" && known.replayedAt !== undefined && known.bootId === this.bootId) {
      return false;
    }
    // It rides on a new run from here on, which can have the id of the one that a restart has cut (carryOver).
    for (const run of [key, known.runId, known.hostKey]) {
      if (run) {
        this.cutRuns.delete(run);
      }
    }
    this.dueAt.delete(key);
    this.dueDelay.delete(key);
    this.inFlight.add(key);
    this.update(key, {
      replayedAt: this.now(),
      bootId: this.bootId,
      attempts: known.attempts + 1,
      nextTryAt: undefined,
      steeredAs: undefined, // a catch-up quotes it as it came
      ...(wasNotHandedOver(known) ? { lastError: undefined } : {}), // a turn has it again
    });
    this.counters.redispatched[source] += 1;
    this.log.info(`[prompt-ledger] re-dispatch key=${key} source=${source}`);
    return true;
  }

  /**
   * FORK 2026-12-20 (bug-log `ledger-resumed-turn-paid-twice`, second cause): run `runId` took over the
   * frozen turn of run `resumesRunId` (a restart froze it and recovery's resume re-attached it; the tinker
   * bridge names it on the run's lifecycle start, prompt-ledger-replay.ts watchResumedTurns). What rode on
   * the frozen run now rides on the new one, written to disk so the resume after a second restart finds it
   * again: the frozen turn's own prompt (also when the replay had parked it `waiting`) and what was steered
   * into it. The new run's answered end settles them (runEnded) and the owner's Stop on it does too.
   * Returns how many entries it moved.
   */
  noteResumed(runId: string, resumesRunId: string): number {
    this.load();
    if (!runId || !resumesRunId || runId === resumesRunId) {
      return 0;
    }
    // A prompt that had waited in the queue has a run with an id of its own. What was steered into its turn names the prompt.
    const hosts = new Set([resumesRunId]);
    for (const entry of this.entries.values()) {
      if (carrierRun(entry) === resumesRunId) {
        hosts.add(entry.key);
      }
    }
    let moved = 0;
    for (const entry of Array.from(this.entries.values())) {
      if (
        (entry.state === "started" || entry.state === "waiting") &&
        (entry.key === resumesRunId || entry.runId === resumesRunId)
      ) {
        this.dueAt.delete(entry.key);
        this.dueDelay.delete(entry.key);
        this.update(entry.key, { state: "started", runId, nextTryAt: undefined });
      } else if (
        (entry.state === "steered" || entry.state === "waiting") &&
        entry.hostKey &&
        hosts.has(entry.hostKey)
      ) {
        this.dueAt.delete(entry.key);
        this.dueDelay.delete(entry.key);
        this.update(entry.key, { state: "steered", hostKey: runId, nextTryAt: undefined });
      } else {
        continue;
      }
      this.watches.delete(entry.key); // the operation of the frozen run says nothing about this one
      moved += 1;
      this.log.info(
        `[prompt-ledger] resumed key=${entry.key} session=${entry.sessionKey} now rides on run=${runId} (frozen run ${resumesRunId})`,
      );
    }
    return moved;
  }

  /**
   * FORK 2026-12-24 (bug-log `silent-tail-settled-answered`): how the text of run `runId` ended, from the bridge's
   * final-text event (prompt-ledger-replay.ts watchSilentEnds), which comes before the run's end. With `silentTools`
   * the turn ran that many tools and then wrote only the silent token: its prompts settle `silent` and its session is
   * in status().silentEnds. Without, it spoke, which takes back a silent end the same run had before.
   */
  noteTurnText(runId: string, sessionKey: string | undefined, silentTools?: number): void {
    const op = sessionKey ? this.getOperation?.(sessionKey) : undefined;
    if (silentTools === undefined) {
      this.silentRuns.delete(runId);
      if (op) {
        this.silentOps.delete(op);
      }
      if (sessionKey) {
        this.silentSessions.delete(sessionKey);
      }
      return;
    }
    const end = { runId, tools: silentTools, at: this.now() };
    keepSilentEnd(this.silentRuns, runId, end);
    if (op) {
      this.silentOps.add(op);
    }
    if (sessionKey) {
      keepSilentEnd(this.silentSessions, sessionKey, end);
    }
  }

  /**
   * A run starts in the session: the silent end of the turn before is not its last end any more. What the prompts of
   * that turn settle as stays (silentRuns): their settle can come after a queued turn's start.
   */
  noteRunStarted(runId: string, sessionKey: string | undefined): void {
    this.silentRuns.delete(runId);
    if (sessionKey) {
      this.silentSessions.delete(sessionKey);
    }
  }

  /** The catch-up `catchupKey` quotes `keys`; its end settles them (runEnded). */
  noteCatchup(catchupKey: string, keys: readonly string[]): void {
    this.catchups.set(catchupKey, [...keys]);
    this.counters.catchups += 1;
  }

  /** Entries the boot replay left for the retry timer (its idle wait ran out). */
  deferToRetry(key: string, reason: string): void {
    const known = this.get(key);
    // A key a holder still has is not this pay's to park (review round 2, §1c).
    if (!known || this.dueAt.has(key) || this.inFlight.has(key)) {
      return;
    }
    this.markWaiting(key, reason);
  }

  /**
   * 2026-12-24 (s17 review round 2, §4): a follow-up operation left the registry (reply-run-registry.ts
   * onReplyOperationSettled). Each backlogged entry it names ends with it: completed settles it, the owner's abort
   * settles it, any other end is a failure (failed()). A failed one that a follow-up queue still holds stays
   * backlogged: the drain kept it and runs it again, and that run settles it. Before, only a 5-second tick that
   * caught the operation alive settled anything, and a follow-up that ran between two ticks was never settled.
   * `keys` narrows it to the prompts this operation still speaks for (watchFollowupQueue: the last one to end).
   */
  followupOperationEnded(op: ReplyOperation, keys: readonly string[] = op.promptKeys ?? []): void {
    const result = op.result;
    if (!result) {
      return;
    }
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || entry.state !== "backlogged") {
        continue;
      }
      if (result.kind === "completed") {
        this.settle(key, this.silentOps.has(op) ? "silent" : "answered");
      } else if (result.kind === "aborted" && result.code === "aborted_by_user") {
        this.settle(key, "owner-abort");
      } else if (!this.isQueued(key)) {
        const why =
          result.kind === "aborted"
            ? result.code
            : `${result.code}${result.cause ? `: ${describeCause(result.cause)}` : ""}`;
        this.failed(key, "followup-failed", why);
      }
    }
  }

  /**
   * 2026-12-24 (s17 review round 2, §4): a follow-up queue evicted these prompts unanswered (queue/state.ts
   * onFollowupItemsDropped). A backlogged one goes back to `waiting` for a retry; before, it stayed backlogged with
   * no clock until the next boot.
   */
  followupPromptsDropped(keys: readonly string[]): void {
    for (const key of keys) {
      if (this.entries.get(key)?.state === "backlogged") {
        this.markWaiting(key, "followup-evicted");
      }
    }
  }

  /**
   * The waiting entries whose retry is due, with the delay each waited added to `waitedMs` (decision
   * 5's 24 hours count those delays, so a clock step cannot expire an entry early). An entry past
   * the total settles as `expired`. Each key is handed out once per scheduling.
   */
  takeDueRetries(): PromptLedgerEntry[] {
    this.load();
    const mono = this.monoNow();
    const due: PromptLedgerEntry[] = [];
    for (const [key, at] of Array.from(this.dueAt)) {
      if (at > mono) {
        continue;
      }
      const delay = this.dueDelay.get(key) ?? 0;
      this.dueAt.delete(key);
      this.dueDelay.delete(key);
      const known = this.entries.get(key);
      if (!known || known.state !== "waiting") {
        continue;
      }
      const waitedMs = known.waitedMs + delay;
      const totalMs = waitsForLocalHost(known.lastError)
        ? PROMPT_LEDGER_LOCAL_HOST_TOTAL_MS
        : PROMPT_LEDGER_RETRY_TOTAL_MS;
      if (waitedMs > totalMs) {
        this.update(key, { waitedMs });
        this.settle(key, "expired");
        continue;
      }
      const next = this.update(key, { waitedMs, retries: known.retries + 1 });
      if (next) {
        due.push(next);
      }
    }
    return due.toSorted((a, b) => a.seq - b.seq);
  }

  /**
   * Decision 3 for steered and backlogged entries: watch the operation they ride on. A backlogged
   * entry's operation is the follow-up run whose `promptKeys` name it, found when it starts (noteTurn).
   * Completed: settled. Owner abort: settled. Failed or aborted for a restart: waiting.
   */
  tick(): void {
    for (const [key, watch] of Array.from(this.watches)) {
      const entry = this.entries.get(key);
      if (!entry) {
        this.watches.delete(key);
        continue;
      }
      if (!watch.op) {
        const op = this.getOperation?.(entry.sessionKey);
        if (op && (op.promptKeys ?? []).includes(key)) {
          watch.op = op;
        } else {
          continue;
        }
      }
      const result = watch.op.result;
      if (!result) {
        continue;
      }
      this.watches.delete(key);
      if (result.kind === "completed") {
        this.settle(key, this.silentOps.has(watch.op) ? "silent" : "answered");
      } else if (result.kind === "aborted" && result.code === "aborted_by_user") {
        this.settle(key, "owner-abort");
      } else if (this.isQueued(key)) {
        // 2026-12-24 (land/bridge-1224 review, item 3): the follow-up queue still holds it, so its drain runs it again and
        // that run settles it: one retry owner, as in followupOperationEnded. It ends here and not there when noteTurn made a
        // backlogged prompt `started` as its follow-up run began, or when a steer was lost and the prompt went into the
        // queue (agent-runner.ts onDeliveryLost). Back to backlogged, with the empty watch noteTurn looks for.
        this.watches.set(key, {});
        this.update(key, { state: "backlogged", runId: undefined, hostKey: undefined });
      } else {
        const why =
          result.kind === "aborted"
            ? result.code
            : `${result.code}${result.cause ? `: ${describeCause(result.cause)}` : ""}`;
        this.failed(key, "host-turn-failed", why);
      }
    }
  }

  status(): PromptLedgerStatus {
    const entries = this.list();
    const counts = {
      accepted: 0,
      started: 0,
      steered: 0,
      backlogged: 0,
      waiting: 0,
      total: entries.length,
    };
    for (const e of entries) {
      counts[e.state] += 1;
    }
    return {
      bootId: this.bootId,
      dir: this.dir,
      counts,
      open: entries.map((e) => {
        const row: PromptLedgerStatus["open"][number] = {
          key: e.key,
          sessionKey: e.sessionKey,
          state: e.state,
          seq: e.seq,
          source: promptSourceOf(e.key),
          acceptedAt: e.acceptedAt,
          attempts: e.attempts,
          retries: e.retries,
        };
        if (e.nextTryAt !== undefined) {
          row.nextTryAt = e.nextTryAt;
        }
        if (e.lastError) {
          row.lastError = e.lastError;
        }
        if (e.replayedAt !== undefined) {
          row.replayedAt = e.replayedAt;
        }
        if (e.attachmentsDropped) {
          row.attachmentsDropped = true;
        }
        return row;
      }),
      silentEnds: Array.from(this.silentSessions, ([sessionKey, end]) => ({ sessionKey, ...end })),
      counters: structuredClone(this.counters),
    };
  }
}

/** The run an entry's own prompt rides on: its own run, or the resume that took over its frozen turn. */
function carrierRun(entry: PromptLedgerEntry): string | undefined {
  return entry.state === "started" || entry.state === "waiting" ? entry.runId : undefined;
}

/**
 * FORK 2026-12-20: the run started by the `agent` call that is running in this session, if any. chat.send
 * names it as the host of a prompt steered into a turn that has no reply operation (markSteered).
 */
export function agentHostRunId(
  controllers: ReadonlyMap<string, { sessionKey: string; kind?: string }>,
  sessionKeys: readonly string[],
): string | undefined {
  for (const [runId, entry] of controllers) {
    if (entry.kind === "agent" && sessionKeys.includes(entry.sessionKey)) {
      return runId;
    }
  }
  return undefined;
}

/**
 * FORK 2026-12-23 (bug-log `typed-in-prompt-lost-at-restart`): the worker that a stop of the gateway has cut says so in the text of
 * its answer. The turn goes on after the restart, and what was typed into it is still owed.
 */
export function cutByStop(answer: unknown): boolean {
  const kind = isGatewayShuttingDown() ? classifyAssistantOutcome(answer)?.kind : undefined;
  return kind === "error" || kind === "aborted";
}

/**
 * FORK 2026-12-20: an `agent` run's result answered: not aborted, no error, no error payload. Only then
 * does its end settle what rode on it (agent.ts). A failed run leaves them for the replay, as before.
 */
export function agentRunAnswered(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const r = result as {
    meta?: { aborted?: unknown; error?: unknown; finalOutcome?: unknown };
    payloads?: unknown;
  };
  if (r.meta?.aborted === true || r.meta?.error) {
    return false;
  }
  const outcome = r.meta?.finalOutcome;
  const payloads = (Array.isArray(r.payloads) ? r.payloads : []) as Array<{
    isError?: unknown;
    text?: unknown;
  } | null>;
  return !payloads.some(
    (p) => p?.isError === true || cutByStop({ role: "assistant", content: p?.text, outcome }),
  );
}

// ---- the process's ledger ----

let processLedger: PromptLedger | undefined;

export function resolvePromptLedgerDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), PROMPT_LEDGER_DIRNAME);
}

/** The ledger of this process, over `<stateDir>/prompt-ledger/`. */
export function getPromptLedger(): PromptLedger {
  if (!processLedger) {
    processLedger = new PromptLedger({
      dir: resolvePromptLedgerDir(),
      getOperation: lookupReplyOperation,
      isQueued: (key) => followupQueueModule?.isPromptKeyQueued(key) ?? false,
      restartInProgress: () => isRestartDrainActive() || isGatewayShuttingDown(),
    });
  }
  return processLedger;
}

/** A gateway starts: what an earlier one in this same process has left open is carried over, as if it were read from the disk. */
export function carryPromptsOver(): void {
  processLedger?.carryOver();
}

/** Tests: install a ledger (or none, to rebuild from the env on next use). */
export function setPromptLedgerForTest(ledger: PromptLedger | undefined): void {
  processLedger = ledger;
}

let replyRegistryModule: typeof import("../auto-reply/reply/reply-run-registry.js") | undefined;
let replyHolderKeyModule: typeof import("./reply-registry-key.js") | undefined;
let followupQueueModule: typeof import("../auto-reply/reply/queue/state.js") | undefined;

/** Loaded once by startPromptLedgerTimers; before that, no operation is known (nothing watched). */
function lookupReplyOperation(sessionKey: string): ReplyOperation | undefined {
  if (!replyRegistryModule) {
    return undefined;
  }
  const registry = replyRegistryModule.replyRunRegistry;
  const direct = registry.get(sessionKey);
  if (direct) {
    return direct;
  }
  const holder = replyHolderKeyModule?.resolveReplyHolderKey(sessionKey);
  return holder && holder !== sessionKey ? registry.get(holder) : undefined;
}

/** Wire the operation lookup for the process ledger (chat.ts calls it on its first accept). */
export async function loadPromptLedgerRuntime(): Promise<void> {
  replyRegistryModule ??= await import("../auto-reply/reply/reply-run-registry.js");
  replyHolderKeyModule ??= await import("./reply-registry-key.js");
  followupQueueModule ??= await import("../auto-reply/reply/queue/state.js");
}

// ---- the in-process re-dispatch pass ----

/**
 * Keys the ledger is re-dispatching right now. chat.send lets such a key past its cached and
 * durable duplicate guards (the transcript already holds its marker: that is what a re-dispatch IS).
 * Process memory only, set only by prompt-ledger-replay.ts: no wire parameter reaches it. One use
 * per arm; the in-flight guard still applies.
 */
const redispatchPasses = new Set<string>();

export function allowLedgerRedispatch(key: string): void {
  redispatchPasses.add(key);
}

export function disarmLedgerRedispatch(key: string): void {
  redispatchPasses.delete(key);
}

export function takeLedgerRedispatch(key: string): boolean {
  return redispatchPasses.delete(key);
}
