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
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ReplyOperation } from "../auto-reply/reply/reply-run-registry.js";
import { resolveStateDir } from "../config/paths.js";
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
/** The key prefix of the boot replay's one catch-up message per session. Never itself an entry. */
export const LEDGER_CATCHUP_KEY_PREFIX = "ledger-catchup-";

export type PromptLedgerState = "accepted" | "started" | "steered" | "backlogged" | "waiting";

export type PromptLedgerSettleOutcome =
  /** A run that carried the key ended with a delivered reply and no error. */
  | "answered"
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
  | "session-reset";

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
  /** The run id of its own run, once one started. */
  runId?: string;
  /** For `steered`: the first prompt key of the turn it was steered into, when that turn had one. */
  hostKey?: string;
  /** Re-dispatches made by the ledger (boot and retry). */
  attempts: number;
  /** Retry-timer firings, which pick the next delay. */
  retries: number;
  /** Sum of the retry delays waited so far. Decides expiry without reading the wall clock. */
  waitedMs: number;
  /** Turns that failed for it (capacity refusals are not counted). */
  failures: number;
  lastError?: string;
  /** Wall clock of the next retry. Display only; the timer runs on the monotonic clock. */
  nextTryAt?: number;
  /** When the ledger last re-dispatched it (boot replay, retry, or quoted in a catch-up). */
  replayedAt?: number;
  /** The boot that accepted it or last re-dispatched it. */
  bootId: string;
};

export type PromptSource = "owner" | "ticket-wake" | "long-job" | "decisions-panel" | "background";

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
    transcript: 0,
    "owner-abort": 0,
    dropped: 0,
    duplicate: 0,
    expired: 0,
    failed: 0,
    "session-reset": 0,
  };
}

type Watch = {
  /** The operation the entry rides on, once known. */
  op?: ReplyOperation;
};

export class PromptLedger {
  readonly dir: string;
  readonly bootId: string;
  private readonly log: LedgerLog;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly getOperation?: (sessionKey: string) => ReplyOperation | undefined;
  private readonly restartInProgress: () => boolean;
  private readonly uptimeMs: () => number;
  private entries = new Map<string, PromptLedgerEntry>();
  private loaded = false;
  private nextSeq = 1;
  /** Keys found on disk at load: the debts of earlier boots, the only ones the boot replay pays. */
  private readonly loadedKeys = new Set<string>();
  /** Monotonic due time of each waiting entry the retry timer owns. */
  private readonly dueAt = new Map<string, number>();
  /** The delay each due time was scheduled with (added to waitedMs when it fires). */
  private readonly dueDelay = new Map<string, number>();
  /** Steered / backlogged entries and the operation they ride on. In memory: a boot drops them. */
  private readonly watches = new Map<string, Watch>();
  /** catch-up key -> the entry keys it quotes. */
  private readonly catchups = new Map<string, string[]>();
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

  isCatchupKey(key: string): boolean {
    return this.catchups.has(key);
  }

  catchupKeys(catchupKey: string): readonly string[] {
    return this.catchups.get(catchupKey) ?? [];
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

  /** Its own run began. */
  markStarted(key: string, runId: string): void {
    this.watches.delete(key);
    this.update(key, { state: "started", runId });
  }

  /**
   * Delivered into the running turn. Decision 3: settled by the successful end of THAT turn, which
   * is the operation registered for the session right now.
   */
  markSteered(key: string, host?: ReplyOperation): void {
    const op = host ?? this.lookupOperation(key);
    this.watches.set(key, { op });
    this.update(key, {
      state: "steered",
      ...(op?.promptKey && op.promptKey !== key ? { hostKey: op.promptKey } : {}),
    });
  }

  /** In the follow-up queue. Decision 3: settled by the follow-up run that names its key. */
  markBacklogged(key: string): void {
    this.watches.set(key, {});
    this.update(key, { state: "backlogged", hostKey: undefined });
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
    const delay = retryDelayMs(known.retries);
    this.watches.delete(key);
    this.dueAt.set(key, this.monoNow() + delay);
    this.dueDelay.set(key, delay);
    const lastError = detail?.error ?? reason;
    this.update(key, {
      state: "waiting",
      lastError,
      nextTryAt: this.now() + delay,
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
    let kept = false;
    let again = true;
    for (const k of keys) {
      const known = this.entries.get(k);
      if (!known) {
        continue;
      }
      again = again && known.lastError === "no-capacity";
      kept = this.markWaiting(k, "no-capacity", { pair }) || kept;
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
    const touched =
      known.attempts > 0 ||
      this.loadedKeys.has(key) ||
      this.restartInProgress() ||
      this.uptimeMs() < PROMPT_LEDGER_BOOT_WINDOW_MS;
    const failures = known.failures + 1;
    if (!touched || failures > PROMPT_LEDGER_FAILED_RETRY_MAX) {
      this.log.info(
        `[prompt-ledger] not retried key=${key} reason=${reason} failures=${failures} restartTouched=${touched} error=${JSON.stringify(error.slice(0, 200))}`,
      );
      this.settle(key, "failed");
      return;
    }
    this.entries.set(key, { ...known, failures });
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
    this.remove(key);
    this.counters.settled[outcome] += 1;
    const line = `[prompt-ledger] settled key=${key} session=${known.sessionKey} outcome=${outcome}`;
    if (outcome === "expired") {
      this.log.warn(`${line} (24 h of retries, never answered)`);
    } else if (outcome === "failed") {
      this.log.warn(`${line} (its turn failed; the error is in the chat)`);
    } else {
      this.log.info(line);
    }
    return true;
  }

  /**
   * A run carrying `key` ended (its own run, or a catch-up). `answered` settles the key, every
   * entry steered into it and every entry a catch-up quoted; a failure goes to `failed()` for each
   * (waiting when a restart touched it, else settled `failed`).
   */
  runEnded(key: string, result: { ok: true } | { ok: false; error: string }): void {
    this.load();
    const keys = new Set<string>([key, ...(this.catchups.get(key) ?? [])]);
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
        this.settle(k, "answered");
      } else {
        this.failed(k, "run-failed", result.error);
      }
    }
  }

  /**
   * Decision 4: the owner aborted. With `runKeys`, the entries of those runs and every entry steered
   * into them; without, every entry of the session that the Stop reached (all but `waiting`: those
   * are not running, and the Stop did not see them).
   */
  ownerAbort(params: { sessionKey: string; runKeys?: readonly string[] }): void {
    this.load();
    const settle: string[] = [];
    if (params.runKeys) {
      const runKeys = new Set(params.runKeys);
      for (const entry of this.entries.values()) {
        const watchOp = this.watches.get(entry.key)?.op;
        if (
          runKeys.has(entry.key) ||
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
        if (entry.sessionKey === params.sessionKey && entry.state !== "waiting") {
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
    this.dueAt.delete(key);
    this.dueDelay.delete(key);
    this.update(key, {
      replayedAt: this.now(),
      bootId: this.bootId,
      attempts: known.attempts + 1,
      nextTryAt: undefined,
    });
    this.counters.redispatched[source] += 1;
    this.log.info(`[prompt-ledger] re-dispatch key=${key} source=${source}`);
    return true;
  }

  /** The catch-up `catchupKey` quotes `keys`; its end settles them (runEnded). */
  noteCatchup(catchupKey: string, keys: readonly string[]): void {
    this.catchups.set(catchupKey, [...keys]);
    this.counters.catchups += 1;
  }

  /** Entries the boot replay left for the retry timer (its idle wait ran out). */
  deferToRetry(key: string, reason: string): void {
    const known = this.get(key);
    if (!known || this.dueAt.has(key)) {
      return;
    }
    this.markWaiting(key, reason);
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
      if (waitedMs > PROMPT_LEDGER_RETRY_TOTAL_MS) {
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
   * entry's operation is the follow-up run whose `promptKeys` name it, found when it starts.
   * Completed: settled. Owner abort: settled. Failed or aborted for a restart: waiting.
   */
  tick(): void {
    for (const [key, watch] of Array.from(this.watches)) {
      const entry = this.entries.get(key);
      if (!entry || (entry.state !== "steered" && entry.state !== "backlogged")) {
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
        this.settle(key, "answered");
      } else if (result.kind === "aborted" && result.code === "aborted_by_user") {
        this.settle(key, "owner-abort");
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
      counters: structuredClone(this.counters),
    };
  }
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
      restartInProgress: () => isRestartDrainActive() || isGatewayShuttingDown(),
    });
  }
  return processLedger;
}

/** Tests: install a ledger (or none, to rebuild from the env on next use). */
export function setPromptLedgerForTest(ledger: PromptLedger | undefined): void {
  processLedger = ledger;
}

let replyRegistryModule: typeof import("../auto-reply/reply/reply-run-registry.js") | undefined;
let replyHolderKeyModule: typeof import("./reply-registry-key.js") | undefined;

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
