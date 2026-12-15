// FORK 2026-12-13 (Thalamus role review, lane L2): one record per turn of what effort the turn asked for, what the
// bridge sent, what the CLI says it runs, and how the request ended.
//
// Why: the gateway log of 2026-12-13 (to 17:53) had 31 "[effort] applied" lines against 72 "no answer in 5000 ms" and
// 97 dropped replies, and nothing tied a reply to its turn. Measured from the request ids (they carry the send time):
// 65 dropped replies came 5.3-58.1 s after the write (median 10.8 s), and all 65 were the FIRST request of a freshly
// spawned child, because the CLI reads stdin only after its SessionStart hooks (25 of them on the Pi). A live probe
// (CLI 2.1.295, same day) printed the hook events, then the apply's answer, then the read-back, then `system init` and
// the turn: the effort reached its own turn; only the bridge's books said "unknown". The other 32 dropped lines were
// hours old: replies read again when a restarted gateway replays a turn.
//
// TELEMETRY ONLY (review finding 2, delivery owner's shadow rule): nothing here decides what the worker writes to the
// CLI, when, or what it stores as appliedEffort. The worker's effort control is develop's, byte for byte
// (worker.effort-parity.test.ts); this file only watches its events. A late answer is booked "late" on its own turn and
// never changes the worker's state.
//
// The record is the contract Thalamus (lane L1) stores as the turn's effective effort: lifecycle event phase "effort".
// Unknown values stay null; nothing here is guessed and no prompt text is kept.

export const EFFORT_PHASE = "effort";

/**
 * `unknown`: the request was in flight when this gateway let go of the child (detach at a restart, or the worker
 * replaced it) while the child itself may still run and answer; only a real exit is `child-died` (review finding 6).
 */
export type EffortOutcome =
  | "applied"
  | "unchanged"
  | "timeout"
  | "late"
  | "refused"
  | "child-died"
  | "unknown";

/** Why the worker settled its waiting control requests without an answer. */
export type ControlsGone = "child-died" | "unknown";

/** What the turn asked for and who chose it (`pin` | `thalamus` | `allocator` | `default`). */
export type EffortSelected = { level: string | null; ultracode: boolean; source: string | null };

/** What the CLI says the process runs (`get_settings` → `applied.effort` / `.ultracode`). */
export type EffortReadBack = { effort: string | null; ultracode: boolean };

/** The lifecycle event `data` of phase "effort" (PLAN.md, contract L2 → L1). */
export type EffortRecord = {
  phase: typeof EFFORT_PHASE;
  turnRunId: string | null;
  requestId: string | null;
  selected: EffortSelected;
  sent: boolean;
  applied: EffortReadBack | null;
  outcome: EffortOutcome;
  latencyMs: number | null;
};

/**
 * The read-back in a `get_settings` answer (CLI 2.1.295: `response.applied.effort` and `.ultracode`, measured on the
 * Pi's live workers 2026-12-13). Null when the answer does not carry both in the expected types.
 */
export function readBackFromSettings(response: unknown): EffortReadBack | null {
  const applied = (response as { applied?: { effort?: unknown; ultracode?: unknown } } | null)
    ?.applied;
  if (!applied || typeof applied.ultracode !== "boolean") {
    return null;
  }
  const effort = applied.effort;
  if (effort !== null && typeof effort !== "string") {
    return null;
  }
  return { effort, ultracode: applied.ultracode };
}

/**
 * A turn that sent nothing: the process already runs what it asks, as far as the worker's books say. `applied` is the
 * CLI's last actual read-back on this child (null when it never gave one), kept apart from the books (review finding
 * 6: a host-default reset is stored as `effortLevel: null` for the send decision, but the CLI named its level).
 */
export function unchangedEffortRecord(
  turnRunId: string | null,
  selected: EffortSelected,
  applied: EffortReadBack | null,
): EffortRecord {
  return {
    phase: EFFORT_PHASE,
    turnRunId,
    requestId: null,
    selected,
    sent: false,
    applied,
    outcome: "unchanged",
    latencyMs: null,
  };
}

/**
 * The one journal line per turn: `[effort] turn=<runId> selected=<level/source> sent=<yes|no>
 * applied=<cli read-back|unknown> outcome=<…> latency=<ms>`. A late reply adds a second line with outcome=late.
 */
export function effortJournalLine(rec: EffortRecord, workerKey: string): string {
  const selected = `${rec.selected.level ?? "none"}${rec.selected.ultracode ? "+ultracode" : ""}/${rec.selected.source ?? "unknown"}`;
  const applied = rec.applied
    ? `${rec.applied.effort ?? "host-default"}${rec.applied.ultracode ? "+ultracode" : ""}`
    : "unknown";
  const latency = rec.latencyMs === null ? (rec.sent ? "unknown" : "-") : String(rec.latencyMs);
  return `[effort] turn=${rec.turnRunId ?? "unknown"} selected=${selected} sent=${rec.sent ? "yes" : "no"} applied=${applied} outcome=${rec.outcome} latency=${latency}${rec.requestId ? ` request=${rec.requestId}` : ""} [${workerKey}]`;
}

/**
 * The send time a bridge request id carries (`tc-<base36 ms>-<seq>`), or null for any other id. For the journal only:
 * how old an answer with no request in this process is.
 */
export function controlIdSentAt(requestId: string): number | null {
  const m = /^tc-([0-9a-z]+)-\d+$/.exec(requestId);
  if (!m) {
    return null;
  }
  const t = Number.parseInt(m[1], 36);
  return Number.isFinite(t) ? t : null;
}

/**
 * One turn's effort request, watched from its write to the turn's record. The worker tells it what develop's control
 * path already decides: the write (`written`), an answer inside the wait (`answered`), the read-back develop writes
 * after an accepted apply (`readBack`), the wait running out (`timedOut`), an answer after that (`late`), and the
 * worker letting go of the child (`gone`). It reports once per turn, plus once more with outcome "late". Holds
 * metadata only: the run id, the selection and a report callback; never the turn's params or prompt.
 */
export class TurnEffortHandshake {
  private id: string | null = null;
  private sentAt: number | null = null;
  private acceptedAt: number | null = null;
  private first: EffortOutcome | null = null;
  private lateDone = false;

  constructor(
    private readonly opts: {
      turnRunId: string | null;
      selected: EffortSelected;
      report: (rec: EffortRecord) => void;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get requestId(): string | null {
    return this.id;
  }

  get turnRunId(): string | null {
    return this.opts.turnRunId;
  }

  /** The outcome already reported for the turn, or null while it waits. */
  get reported(): EffortOutcome | null {
    return this.first;
  }

  /** Nothing more to report for the turn except, after a timeout, one late record (kept by the late watch). */
  get settled(): boolean {
    return this.first !== null;
  }

  written(requestId: string): void {
    this.id = requestId;
    this.sentAt = this.now();
  }

  /** The CLI answered the apply inside the control wait. An accepted apply waits for develop's read-back. */
  answered(subtype: "success" | "error"): void {
    if (this.first !== null || this.acceptedAt !== null) {
      return;
    }
    if (subtype === "error") {
      this.emit("refused", null, this.now());
      return;
    }
    this.acceptedAt = this.now();
  }

  /** Develop's read-back after an accepted apply; null when refused, unreadable or unanswered in its own wait. */
  readBack(rb: EffortReadBack | null): void {
    if (this.first !== null || this.acceptedAt === null) {
      return;
    }
    this.emit("applied", rb, this.acceptedAt);
  }

  /** The control wait ran out with the apply unanswered: the prompt went anyway, as on develop. */
  timedOut(): void {
    if (this.first !== null || this.acceptedAt !== null) {
      return;
    }
    this.emit("timeout", null, null);
  }

  /**
   * The CLI answered after the wait ran out. Booked on THIS turn as "late", once; develop sends no read-back after a
   * timeout, so `applied` stays null (unknown), and the worker's state is never touched.
   */
  late(): void {
    if (this.first !== "timeout" || this.lateDone) {
      return;
    }
    this.lateDone = true;
    this.emit("late", null, this.now());
  }

  /**
   * The worker settled its waiting requests: the child exited (`child-died`), or the gateway let go of a child that may
   * still run (`unknown`). An apply already accepted keeps "applied" with an unknown read-back.
   */
  gone(reason: ControlsGone): void {
    if (this.first !== null) {
      return;
    }
    if (this.acceptedAt !== null) {
      this.emit("applied", null, this.acceptedAt);
      return;
    }
    this.emit(reason, null, null);
  }

  private emit(outcome: EffortOutcome, applied: EffortReadBack | null, at: number | null): void {
    if (this.first === null) {
      this.first = outcome;
    }
    this.opts.report({
      phase: EFFORT_PHASE,
      turnRunId: this.opts.turnRunId,
      requestId: this.id,
      selected: this.opts.selected,
      sent: true,
      applied,
      outcome,
      latencyMs: at === null || this.sentAt === null ? null : at - this.sentAt,
    });
  }
}

/** What the late watch keeps per request: metadata and one callback, never params or prompt text. */
export type LateWatchEntry = {
  kind: "apply" | "read-back";
  turnRunId: string | null;
  sentAt: number;
  onLate: () => void;
};

/**
 * Review finding 7: requests whose control wait ran out, kept so a late answer is still booked on its own turn. Bounded
 * per child (`cap`, the oldest goes first) and in time (`ttlMs`); an eviction or an expiry is one journal line and
 * changes nothing else. 120 s covers every late answer measured on 2026-12-13 (5.3-58.1 s); older ones are restart
 * replays, which no process has a request for.
 */
export class LateEffortWatch {
  private readonly entries = new Map<
    string,
    LateWatchEntry & { timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly opts: {
      cap: number;
      ttlMs: number;
      log: (line: string) => void;
      now?: () => number;
    },
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** The kept entries' metadata, for tests: no callback, no timer. */
  snapshot(): Array<{ requestId: string } & Omit<LateWatchEntry, "onLate">> {
    return [...this.entries].map(([requestId, e]) => ({
      requestId,
      kind: e.kind,
      turnRunId: e.turnRunId,
      sentAt: e.sentAt,
    }));
  }

  add(requestId: string, entry: LateWatchEntry): void {
    while (this.entries.size >= this.opts.cap) {
      const oldest = this.entries.keys().next().value as string;
      this.drop(oldest, `cap ${this.opts.cap}`);
    }
    const timer = setTimeout(() => this.drop(requestId, `${this.opts.ttlMs} ms`), this.opts.ttlMs);
    timer.unref?.();
    this.entries.set(requestId, { ...entry, timer });
  }

  /** The entry a late answer belongs to, removed; undefined when this process kept none. */
  take(requestId: string): LateWatchEntry | undefined {
    const e = this.entries.get(requestId);
    if (!e) {
      return undefined;
    }
    clearTimeout(e.timer);
    this.entries.delete(requestId);
    return e;
  }

  /** The child is gone or replaced: no late answer will be read from it by this worker. */
  clear(): void {
    for (const e of this.entries.values()) {
      clearTimeout(e.timer);
    }
    this.entries.clear();
  }

  private drop(requestId: string, why: string): void {
    const e = this.entries.get(requestId);
    if (!e) {
      return;
    }
    clearTimeout(e.timer);
    this.entries.delete(requestId);
    const age = (this.opts.now ?? Date.now)() - e.sentAt;
    this.opts.log(
      `[effort] ${e.kind} request ${requestId} turn=${e.turnRunId ?? "unknown"} unanswered after ${age} ms; expired (${why}), no effect on later turns`,
    );
  }
}
