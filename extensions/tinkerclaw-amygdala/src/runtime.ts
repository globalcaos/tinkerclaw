/**
 * The plugin runtime (design doc §3 M11). Everything that is not a thin call into the gateway plugin API lives here so
 * it can be tested without a gateway: the clock, file paths, the v3.1 probe, the Jev transport and the emit function are
 * all injected. Nothing runs at import time; `start()` does the work.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { collectAllowItems, createAllowReviews, type AllowReviews } from "./allow-review.js";
import { BridgeSessionMap, SeenSessions } from "./bridge-session-map.js";
import { routingCompanion } from "./companion.js";
import type { AmygdalaConfig } from "./config.js";
import { TurnContexts } from "./context.js";
import { decide, type DecideDeps, type DecideResult } from "./decide.js";
import { createEarned, type Earned } from "./earned.js";
import { createEffects, type EffectsBook } from "./effects.js";
import type { DecisionEvent, InterventionEvent } from "./events.js";
import {
  buildExplainInput,
  createExplainer,
  EXPLANATION_EVENT,
  type Explainer,
  type ExplanationRow,
  type RunOnce,
} from "./explain.js";
import { chatSendViaCli, createFactCheck, type FactCheck } from "./fact-check.js";
import { isOwnerChat } from "./families/common.js";
import { isProviderError } from "./families/double-check.js";
import { enabledFamilies, type Family } from "./families/index.js";
import {
  changeView,
  questionRows,
  rebuildEvents,
  ruleRows,
  type ChangeViewOut,
  type QuestionRowOut,
  type RuleRowOut,
} from "./feed.js";
import { grantIn } from "./grant-code.js";
import type { HookAction } from "./hook-action.js";
import {
  announceJev,
  JevClient,
  jevOn as sharedJevOn,
  jevToken,
  noteJevBreaker,
  noteJevStandIn,
  reportJevResult,
  setJevProbe,
  startJevWatch,
  type JevTransport,
} from "./jev.js";
import { createLearning, type Learning } from "./learning.js";
import { OWN_FILES_NAME } from "./own-files.js";
import {
  buildHookSettings,
  compilePolicy,
  computeFloorActive,
  mergeHookSettings,
  policyPaths,
  stageHooks,
  writeHookSettings,
  writePolicy,
} from "./policy.js";
import { QuestionBook } from "./question-book.js";
import { redactForSend } from "./redact.js";
import {
  buildPassReviewInput,
  buildReviewInput,
  createReviewer,
  PASS_REVIEW_MAX,
  type Reviewer,
  stepsForJudge,
} from "./review.js";
import type { SessionMap } from "./rewind.js";
import { evaluateRules, OWNER_OPENED_RULES } from "./rules.js";
import { SessionTracker, type HookPayload } from "./session-tracker.js";
import { buildSituation, turnKindOf, type SeamInput } from "./situation.js";
import {
  createSpendLast30DaysMemo,
  createTodayFiguresMemo,
  dayBounds,
  spendOf,
  spendToday,
} from "./spend.js";
import {
  createStandIn,
  createStandInLoad,
  judgeName,
  type StandInAsk,
  type StandInJudge,
  type StandInLoad,
} from "./stand-in.js";
import {
  buildStatus,
  OWNER_WAIT_WINDOW_MS,
  aegisDenied,
  aegisSpoolPath,
  readSpool,
  type StatusEvent,
  waitingOnOwner,
} from "./status.js";
import { AmygdalaStore } from "./store.js";
import {
  agentSteps,
  narrationBefore,
  conversationBefore,
  recentExchange,
  refusedCallIds,
  type RunRecord,
  stepsAfter,
  stepsBefore,
  turnSince,
} from "./transcript.js";
import type { Intervention, Question, Seam, Situation, TurnWake, Verdict } from "./types.js";
import type { V31ProbeInput } from "./v31-probe.js";
import { saveVersions } from "./versions.js";
import { WaitRegistry, type WaitAnswer } from "./wait-registry.js";

/** FORK 2026-12-22: one read of today's figures per minute per store for every runtime in the process (spend.ts). */
const statusTodayFigures = createTodayFiguresMemo<{
  spendEur: number;
  counts: { checks: number; held: number; asked: number };
}>(60_000);
import { processWaitingList } from "./waiting-list.js";

type TodayFigures = ReturnType<typeof statusTodayFigures>;

export interface RuntimeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RuntimeOptions {
  config: AmygdalaConfig;
  /** Folder holding `questions/` and `hooks/`. */
  extensionRoot: string;
  /** Defaults to `config.dataDir`. */
  dataDir?: string;
  gatewayPort: number;
  v31: { readPluginConfig(): V31ProbeInput["pluginConfig"]; settingsPath?: string };
  transport?: JevTransport;
  /**
   * Read per call; the default is the shared Jev token (env or key file: `jevToken`). Nothing else in the
   * runtime touches the key. An injected key stands in for the whole shared source: it is never reported to it.
   */
  apiKey?: () => string | undefined;
  /** Whether Jev may be asked at all. Default: the shared availability, or always on when `apiKey` is injected. */
  jevOn?: () => boolean;
  emit: (event: string, payload: unknown) => void;
  now?: () => number;
  idGen?: () => string;
  logger: RuntimeLogger;
  /** Defaults to `enabledFamilies(config)`. Injectable so tests need no registered family. */
  families?: Family[];
  /** The rewind method's session map (tests inject one). Without it and without `bridgeMapFile`, `rewind` does nothing (inert). */
  sessionMap?: SessionMap;
  /**
   * Path of the bridge's session-map.json (or `true` for its default path): builds the real `SessionMap` over it. Only the
   * plugin entry passes this, i.e. only while the plugin is enabled; the file is touched only when the user presses Rewind.
   */
  bridgeMapFile?: string | true;
  /** One model call for the WOULD HAVE explainer (the plugin entry passes the embedded runner). Absent = no explainer. */
  explainRun?: RunOnce;
  /**
   * FORK 2026-12-05: one model call with no tools for the stand-in judge (stand-in.ts; the plugin entry passes the embedded
   * runner with `toolsOff`). Absent = no stand-in.
   */
  standInRun?: RunOnce;
  /** Wait before reading the transcript for an explanation (the step's narration must be on disk). Default 4 s. */
  explainDelayMs?: number;
  /** How a fact-check wake reaches the chat (tests). Default: chat.send through the gateway's own CLI. */
  deliverChat?: (sessionKey: string, message: string) => void;
}

/**
 * FORK 2026-12-05: how a caller of `decide` waits for the stand-in judge (stand-in.ts), which takes seconds where Jev
 * takes one. "two-step": the hook said it knows the `judging` answer; the call answers at once with a ticket when the
 * stand-in's model call starts, and the hook collects the decision with `waitJudging`. "inline": the caller awaits the
 * whole decision (native.ts). Absent: no stand-in, today's path. Only enforce mode, only before a tool call.
 */
export interface DecideCallOptions {
  standIn?: "two-step" | "inline";
  /** Internal to the two-step path: the stand-in's model call starts. */
  onCall?: () => void;
}

/** FORK 2026-12-05: a decision a stand-in is judging; the hook collects it on WAIT_PATH within `timeoutMs`. */
export interface JudgingTicket {
  id: string;
  timeoutMs: number;
}

export interface DecideAnswer {
  decisionId: string;
  hook: HookAction;
  judging?: JudgingTicket;
}

/** The stand-in's own clock plus this: the rest of the decision after its answer, and the loopback. */
const JUDGING_GRACE_MS = 5_000;

export interface FeedQuery {
  sessionKey?: string;
  sinceTs?: number;
  limit?: number;
}

/** A past exchange to judge: when it ended, what was asked and what was answered. */
interface ReplayInput {
  sessionKey: string;
  at: number;
  prompt: string;
  reply: string;
}

export interface Runtime {
  readonly mode: "shadow" | "enforce";
  start(): void;
  stop(): void;
  heartbeat(): void;
  floorActive(): boolean;
  /** The bearer token written to endpoint.json at the last start (empty before start). */
  token(): string;
  /**
   * `tabKey` is the chat tab's key the hook forwarded (`TC_SESSION_KEY`); everything is keyed by it when present. `run` is
   * a native run's own record, for the judges only: it reaches no gate, so no prompt can release a step through it.
   */
  decide(
    seam: Seam,
    hook: HookPayload,
    tabKey?: string,
    run?: RunRecord,
    co?: DecideCallOptions,
  ): Promise<DecideAnswer>;
  waitFor(interventionId: string, timeoutMs: number): Promise<WaitAnswer>;
  /** FORK 2026-12-05: the decision behind a `judging` ticket, or null when it is unknown or not done within `timeoutMs`. */
  waitJudging(id: string, timeoutMs: number): Promise<DecideAnswer | null>;
  /**
   * Judge a PAST exchange at the stop seam, stamped with its own time `at` and its own turn id, so its cards land under
   * that reply in the chat. For turns that ran before the amygdala was on, or on a runner whose hooks it did not hear
   * (2026-09-30: two refusals in the CTO tab, written by Grok at 00:08 and 00:10). The live turn counter is untouched.
   */
  replay(o: ReplayInput): Promise<DecideResult>;
  answer(interventionId: string, answer: string): boolean;
  feed(q?: FeedQuery): {
    decisions: ReturnType<AmygdalaStore["decisionsSince"]>;
    /** Rebuilt views (title, chips, command); a row whose situation was pruned falls back to a minimal one. */
    interventions: InterventionEvent[];
    /** One event per answered question, rebuilt so a reload redraws the Jev windows. */
    decisionEvents: DecisionEvent[];
    changes: ChangeViewOut[];
    /** The WOULD HAVE explainer's output for these decisions; a row pending for over 15 min reads as failed. */
    explanations: ExplanationRow[];
    questions: QuestionRowOut[];
    /** The hard rules with their chat words and the rules.ts to open (2026-11-03). */
    rules: RuleRowOut[];
    precedents: number;
    counts: { checks: number; held: number; asked: number };
    status: StatusEvent;
    spend: ReturnType<typeof spendToday> & { eur30: number };
  };
  /** Run canary: a known dangerous step through the floor, and one synthetic question through the judge when it is up. */
  canary(): Promise<{ heldBy: "hard-rule" | "none"; floorMs: number; judgeMs: number | null }>;
  status(): StatusEvent;
  /** Why start() failed, or null while it has not failed. A failed start reports `Not running` in status. */
  startError(): string | null;
  refreshEffective(): boolean;
  /** A note the native runner could not deliver (counted in status as `notesDropped`). */
  noteNotesDropped(n?: number): void;
  /**
   * Notes of an `enforceFamilies` family decided while `mode` is shadow, waiting for the chat's next hook call
   * (2026-10-03). A shadow hook hangs up after 150 ms, before Jev answers, so the note rides on the next step instead;
   * the paper places it "before the next step" anyway. Taking them empties the queue.
   */
  takeNotes(sessionKey: string): string[];
  /**
   * What the usefulness reviews say since `sinceTs`: per rule, the judge's verdicts beside the owner's votes, and which
   * note / send-back rules have earned the right to act (earned.ts).
   */
  reviewReport(sinceTs?: number): {
    since: number;
    rules: ReturnType<AmygdalaStore["reviewReport"]>;
    recent: ReturnType<AmygdalaStore["reviewsSince"]>;
    earned: ReturnType<Earned["report"]>;
  };
  /** The owner voted on a decision: if it was explained, keep whether the vote matched the suggestion. */
  explanationVote(decisionId: string, vote: number): void;
  /** Learning (design §7.3): the operations behind the label / approve / undo / propose / nightly / rewind methods. */
  learning(): Learning;
  /** Effect cards (effects.ts): changes other people can see, and their Revert. Null before start or without a runner. */
  effects(): EffectsBook | null;
  /** Allow reviews (allow-review.ts): the judges' word on each guard that asked for an Allow, and the owner's vote. */
  allowReviews(): AllowReviews | null;
}

const V31_DEFAULT_SETTINGS = join(
  homedir(),
  ".openclaw",
  "data",
  "amygdala",
  "cc-hook-settings.json",
);
/** FORK 2026-11-28: how long the feed reuses the 30-day spend's part before today. */
const SPEND_30_MAX_AGE_MS = 60_000;
const ANSWER_RE = /^(allow-once|keep-held|option:.+)$/;
/** The relay: each fan-out unit started with no parent reports its end here, and no order he types ever lands here. */
const RELAY_SESSION = /^agent:[^:]+:orchestrator$/;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function rec(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function atomicWrite0600(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

const TOKENS = Symbol.for("tinkerclaw.amygdala.endpointTokens");

/**
 * One token per gateway process and endpoint file. The gateway can run register() more than once (a second plugin
 * registry ~30 s after boot); each start rewrites endpoint.json, and the HTTP route that answers belongs to the first
 * runtime. With a fresh token per start the hooks read a token the live route rejects (401, 2026-09-30). A new process
 * still gets a new token.
 */
function processToken(endpointPath: string): string {
  const g = globalThis as { [TOKENS]?: Map<string, string> };
  const tokens = (g[TOKENS] ??= new Map<string, string>());
  let t = tokens.get(endpointPath);
  if (!t) {
    t = randomBytes(32).toString("hex");
    tokens.set(endpointPath, t);
  }
  return t;
}

const TRACKERS = Symbol.for("tinkerclaw.amygdala.sessionTrackers");

/**
 * One turn tracker per gateway process and data dir, for the same reason as `processToken`: the gateway runs
 * register() several times (four starts in 100 s on 2026-10-22), the Claude Code hooks reach the first runtime's
 * route and `agent_end` reaches a later one. With a tracker per start, the stop seam of a provider safeguard block
 * counted turns in a tracker that never saw a prompt, so every refusal was filed under an old turn (`#<epoch>.0`)
 * and the page drew no Rewind beside the blocked prompt.
 */
function processTracker(dataDir: string, now: () => number): SessionTracker {
  const g = globalThis as { [TRACKERS]?: Map<string, SessionTracker> };
  const trackers = (g[TRACKERS] ??= new Map<string, SessionTracker>());
  let t = trackers.get(dataDir);
  if (!t) {
    t = new SessionTracker({
      now,
      epoch: Date.now().toString(36),
      ownFilesPath: join(dataDir, OWN_FILES_NAME),
    });
    trackers.set(dataDir, t);
  }
  return t;
}

const STAND_IN_LOADS = Symbol.for("tinkerclaw.amygdala.standInLoads");

/**
 * One stand-in count per gateway process and data dir, for the same reason as `processTracker`: with one per start, the
 * hourly cap and the one call per chat held for each runtime apart, so the process could go past both.
 */
function processStandInLoad(dataDir: string): StandInLoad {
  const g = globalThis as { [STAND_IN_LOADS]?: Map<string, StandInLoad> };
  const loads = (g[STAND_IN_LOADS] ??= new Map<string, StandInLoad>());
  let l = loads.get(dataDir);
  if (!l) {
    l = createStandInLoad();
    loads.set(dataDir, l);
  }
  return l;
}

export function createRuntime(o: RuntimeOptions): Runtime {
  const { config, logger } = o;
  const dataDir = o.dataDir ?? config.dataDir;
  const now = o.now ?? Date.now;
  // FORK 2026-11-28: the feed's 30-day figure keeps its part before today for a minute (spend.ts).
  const spend30 = createSpendLast30DaysMemo(SPEND_30_MAX_AGE_MS);
  const paths = policyPaths(dataDir);
  const v31Path = o.v31.settingsPath ?? V31_DEFAULT_SETTINGS;
  const newSettingsPath = join(dataDir, "cc-hook-settings.json");
  const effectiveName = "cc-hook-settings.effective.json";
  const effectivePath = join(dataDir, effectiveName);

  // The epoch keeps a tab's turn ids apart across gateway restarts (2026-10-02: three turns merged into "#1").
  const tracker = processTracker(dataDir, now);
  // Kept on disk so a restart does not make every tab un-rewindable until its next turn (2026-11-13).
  const seen = new SeenSessions(join(dataDir, "seen-sessions.json"));
  const sessionMap: SessionMap | undefined =
    o.sessionMap ??
    (o.bridgeMapFile !== undefined
      ? new BridgeSessionMap({
          mapFile: o.bridgeMapFile === true ? undefined : o.bridgeMapFile,
          seen,
          now,
        })
      : undefined);
  const registry = new WaitRegistry({ now });
  // The questions waiting for the owner, on disk for the screens that are not this chat (waiting-list.ts).
  const waiting = processWaitingList(dataDir, now);
  const lastSeam: Partial<Record<Seam, number>> = {};
  const interventionEvents = new Map<string, InterventionEvent>();
  const judge: { lastMs: number | null; errors: number; silentSince?: number } = {
    lastMs: null,
    errors: 0,
  };

  let store: AmygdalaStore | null = null;
  let learn: Learning | null = null;
  let deps: DecideDeps | null = null;
  let explainer: Explainer | null = null;
  let reviewer: Reviewer | null = null;
  let effects: EffectsBook | null = null;
  let allowReviews: AllowReviews | null = null;
  /** Turns whose Allow buttons were sent to the judges: a stop seam can fire more than once per turn. */
  const allowTurns = new Set<string>();
  let factCheck: FactCheck | null = null;
  let standInJudge: StandInJudge | null = null;
  /** FORK 2026-12-05: decisions a stand-in is judging, by ticket, until their hook collects them. */
  const judging = new Map<string, Promise<DecideAnswer | null>>();
  /** Replays under way, by turn id. */
  const replays = new Map<string, Promise<DecideResult>>();
  /** Turns already sent to the effect judge: a stop seam can fire more than once per turn. */
  const effectTurns = new Set<string>();
  let earned: Earned | null = null;
  let started = false;
  let startError: string | null = null;
  let floorActive = true;
  let v31On = false;
  let policyWrittenAt = 0;
  let rulesInfo = { n: 0, version: 1 };
  let lastEffectiveMerged: boolean | null = null;
  let notesDropped = 0;
  let stopJevWatch: (() => void) | null = null;
  // Per chat, at most NOTE_CAP notes younger than NOTE_TTL_MS: a chat whose hooks never come back (the native runner)
  // cannot pile them up, and a note is never delivered long after the step it was about.
  const NOTE_CAP = 3;
  const NOTE_TTL_MS = 10 * 60_000;
  const pendingNotes = new Map<string, { text: string; ts: number }[]>();
  let endpointToken = "";

  function need(): AmygdalaStore {
    if (!store) throw new Error("amygdala runtime not started");
    return store;
  }

  const emit = (event: string, payload: unknown): void => {
    if (event === "amygdala2.intervention") {
      const e = payload as InterventionEvent;
      interventionEvents.set(e.id, e);
      if (interventionEvents.size > 200) {
        const oldest = interventionEvents.keys().next().value;
        if (oldest !== undefined) interventionEvents.delete(oldest);
      }
    }
    try {
      o.emit(event, payload);
    } catch (err) {
      logger.warn(`[amygdala] emit ${event} failed: ${String(err)}`);
    }
  };

  /** Count consecutive judge failures from the verdicts (status line "Judge silent N min"). */
  function noteJudge(vs: Verdict[]): void {
    const live = vs.filter((v) => !v.skipped);
    const failed = vs.some(
      (v) => v.skipped === "timeout" || v.skipped === "error" || v.skipped === "breaker-open",
    );
    if (live.length > 0) {
      judge.errors = 0;
      judge.silentSince = undefined;
      const fresh = live.filter((v) => !v.cacheHit);
      if (fresh.length > 0) judge.lastMs = Math.max(...fresh.map((v) => v.latencyMs));
    } else if (failed) {
      judge.errors += 1;
      judge.silentSince ??= now();
    }
  }

  function writePolicyNow(): void {
    const p = compilePolicy({
      mode: config.mode,
      v31Enforcing: v31On,
      now: now(),
      opened: OWNER_OPENED_RULES,
    });
    writePolicy(dataDir, p);
    policyWrittenAt = now();
    rulesInfo = { n: p.rules.length, version: p.version };
  }

  function writeEndpoint(): void {
    endpointToken = processToken(paths.endpointPath);
    atomicWrite0600(
      paths.endpointPath,
      JSON.stringify({ port: o.gatewayPort, token: endpointToken }) + "\n",
    );
  }

  /**
   * Build `cc-hook-settings.effective.json` (contract C18): shadow + v3.1 file present -> merged with v3.1 entries first;
   * enforce, or no v3.1 file -> ours alone. Rewritten only when a source is newer than it, or the kind changed.
   */
  function refreshEffective(): boolean {
    if (!config.hooks.enabled || !existsSync(newSettingsPath)) return false;
    // One amygdala (2026-10-15): the v3.1 hook now ships as this plugin's hooks/hard-rules.mjs, registered first by
    // buildHookSettings, so v3.1's own settings are no longer merged in (that would run the hard rules twice).
    const v31Json: object | null = null;
    const merged = v31Json !== null;
    const eff = mtimeOf(effectivePath);
    const sources = [mtimeOf(newSettingsPath), mtimeOf(v31Path)].filter(
      (n): n is number => n !== null,
    );
    const stale = eff === null || sources.some((s) => s > eff) || lastEffectiveMerged !== merged;
    if (!stale) return false;
    const next = JSON.parse(readFileSync(newSettingsPath, "utf-8")) as object;
    const out = merged ? (mergeHookSettings(v31Json, next) ?? next) : next;
    writeHookSettings(dataDir, out, effectiveName);
    lastEffectiveMerged = merged;
    return true;
  }

  function todayCounts(): { checks: number; held: number; asked: number } {
    // FORK 2026-10-29: counted in SQL. Loading and parsing every one of today's decisions took 28-80 ms at 3-6k rows,
    // on every 60 s heartbeat and twice per feed; a count by kind over the same rows took 1.3-2.8 ms (both measured
    // on the live store, 2026-10-29).
    const byKind = need().decisionKindCountsSince(dayBounds(now()).start);
    let checks = 0;
    for (const n of byKind.values()) {
      checks += n;
    }
    return { checks, held: byKind.get("hold") ?? 0, asked: byKind.get("ask") ?? 0 };
  }

  function status(): StatusEvent {
    return statusWith(todayFigures);
  }

  function todayFigures(s: AmygdalaStore, t: number): TodayFigures {
    return { spendEur: spendToday(s, t, config.cost.eurPerUsd).eur, counts: todayCounts() };
  }

  /**
   * FORK 2026-12-23: `status()` with today's figures from `readToday`, asked only when the minute's memo has none. The
   * feed passes the figures it has just read, so its status never reads the day again.
   */
  function statusWith(readToday: (s: AmygdalaStore, t: number) => TodayFigures): StatusEvent {
    // FORK 2026-09-30: the store is created before the step that can throw (the question book), so a failed
    // start used to answer a normal "Shadow: watching" here while nothing was running (live 06:30). Report the
    // failure instead: degraded, "Not running", and the floor shown off because no hook was staged.
    if (startError !== null || !store) {
      return buildStatus({
        now: now(),
        mode: config.mode,
        floorActive: false,
        seams: {},
        rules: rulesInfo,
        judge: { ...judge },
        spendEurToday: 0,
        counts: { checks: 0, held: 0, asked: 0 },
        waitingForYou: 0,
        floorMissing: false,
        notesDropped,
        startError: startError ?? "not started",
      });
    }
    const s = need();
    const t = now();
    const today = statusTodayFigures(
      `${dataDir}|${config.cost.eurPerUsd}`,
      t,
      dayBounds(t).start,
      () => readToday(s, t),
    );
    const spool = readSpool(dataDir);
    const seams: Partial<Record<Seam, number>> = { ...spool.seams };
    for (const [k, v] of Object.entries(lastSeam)) {
      const seam = k as Seam;
      seams[seam] = Math.max(seams[seam] ?? 0, v);
    }
    return buildStatus({
      now: t,
      mode: config.mode,
      floorActive,
      seams,
      rules: rulesInfo,
      judge: { ...judge },
      spendEurToday: today.spendEur,
      counts: today.counts,
      waitingForYou:
        waitingOnOwner(
          s.listInterventions({ state: "open", sinceTs: now() - OWNER_WAIT_WINDOW_MS }),
        ) + s.listChanges({ status: "pending" }).length,
      floorMissing: spool.floorMissingTs !== null && spool.floorMissingTs > policyWrittenAt,
      hooksRefused: spool.refused,
      notesDropped,
    });
  }

  /** One synthetic question through the judge (nothing real leaves). Its time when Jev answered, else null. */
  async function askJudgeOnce(step = "ls /demo"): Promise<number | null> {
    if (!deps) {
      return null;
    }
    const q = deps.book.get("runs-or-quotes");
    if (!q) {
      return null;
    }
    const probe = buildSituation(
      {
        seam: "pre-tool",
        sessionKey: "canary",
        turnId: "canary#1",
        now: now(),
        originKind: "synthetic",
        tool: "Bash",
        toolInput: { command: step },
      },
      { workspaceRoot: "/work/demo", homeDir: "/home/demo" },
    );
    const t1 = performance.now();
    const vs = await deps.jev.ask(probe, [q], { budgetMs: config.jev.timeoutMs });
    return vs.some((v) => !v.skipped) ? Math.round(performance.now() - t1) : null;
  }

  function closeIntervention(id: string, state: Intervention["state"]): void {
    need().closeIntervention(id, state, now(), "user");
    const ev = interventionEvents.get(id);
    emit("amygdala2.intervention", ev ? { ...ev, state } : { id, state, ts: now() });
  }

  async function replayOnce(turnId: string, o: ReplayInput): Promise<DecideResult> {
    if (!deps) throw new Error("amygdala runtime not started");
    const home = homedir();
    // Replaying the same exchange again replaces its earlier judgement (2026-09-30: two replays stacked), and judges it
    // as new: what the first replay sent back or noted must not count against the second.
    need().deleteReplayTurn(turnId);
    deps.contexts.forget(o.sessionKey, turnId);
    const request = buildSituation(
      { seam: "prompt", sessionKey: o.sessionKey, turnId, now: o.at, prompt: o.prompt },
      { workspaceRoot: home, homeDir: home },
    ).request.value;
    // The judge's verdicts carry its own clock; stamp them with the exchange's time too, or the chat places the
    // turn by today's verdict time instead of under its reply (2026-09-30).
    const live = deps.jev;
    const jev: DecideDeps["jev"] = {
      ask: async (s, qs, opt) => (await live.ask(s, qs, opt)).map((v) => ({ ...v, ts: o.at })),
    };
    return decide(
      { ...deps, now: () => o.at, jev },
      {
        seam: "stop",
        payload: { seam: "stop", sessionKey: o.sessionKey, turnId, now: o.at, reply: o.reply },
        session: { workspaceRoot: home, homeDir: home, request: request ?? undefined },
      },
    );
  }

  /**
   * FORK 2026-12-05: run a decision; when its stand-in's model call starts, answer with a ticket instead and keep the
   * decision for the hook to collect. A decision that needs no stand-in answers as before.
   */
  async function twoStep(
    run: (onCall: () => void) => Promise<DecideAnswer>,
  ): Promise<DecideAnswer> {
    let calling: () => void = () => undefined;
    const called = new Promise<"judging">((res) => {
      calling = () => res("judging");
    });
    const work = run(() => calling());
    const first = await Promise.race([work, called]);
    if (first !== "judging") return first;
    const id = randomBytes(12).toString("hex");
    judging.set(
      id,
      work.catch((err: unknown) => {
        logger.error(`[amygdala] a decision judged by the stand-in failed: ${String(err)}`);
        return null;
      }),
    );
    const timeoutMs = config.standIn.timeoutMs + JUDGING_GRACE_MS;
    // Uncollected (the hook gave up or died): forgotten a minute after it could have been collected.
    setTimeout(() => judging.delete(id), timeoutMs + 60_000).unref?.();
    return { decisionId: "", hook: { kind: "none" }, judging: { id, timeoutMs } };
  }

  const self: Runtime = {
    mode: config.mode,

    start(): void {
      if (started) return;
      started = true;
      startError = null;
      try {
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        try {
          chmodSync(dataDir, 0o700);
        } catch {
          /* not ours to chmod */
        }
        store = new AmygdalaStore(join(dataDir, "amygdala.sqlite"));
        waiting.restore();
        const book = new QuestionBook({
          seedDir: join(o.extensionRoot, "questions"),
          overlayDir: join(dataDir, "questions.d"),
        });
        const sharedSource = o.apiKey === undefined;
        const jevOnNow = o.jevOn ?? (sharedSource ? sharedJevOn : () => true);
        const jev = new JevClient({
          transport: o.transport,
          apiKey: o.apiKey ?? jevToken,
          ...(sharedSource
            ? {
                report: reportJevResult,
                onBreaker: (open: boolean, until?: number) =>
                  noteJevBreaker("amygdala", open, until),
              }
            : {}),
          baseUrl: config.jev.baseUrl,
          model: config.jev.model,
          buildState: (s: Situation, qs: Question[]) =>
            redactForSend(s, qs, { allowReal: config.jev.sendRealSituations, homeDir: homedir() }),
          now,
          idGen: o.idGen,
        });
        const tracked: DecideDeps["jev"] = {
          on: jevOnNow,
          async ask(s, qs, opt) {
            // Dormant: no request, no verdict, no judge-error count. Answers `[]`, the callers treat that as "no read".
            if (!jevOnNow()) {
              return [];
            }
            const vs = await jev.ask(s, qs, opt);
            noteJudge(vs);
            return vs;
          },
        };
        const contexts = new TurnContexts({
          store,
          now,
          standingFactsPath: join(dataDir, "standing-facts.json"),
        });
        learn = createLearning({
          store,
          book,
          jev: tracked,
          config,
          extensionRoot: o.extensionRoot,
          dataDir,
          emit,
          now,
          idGen: o.idGen,
          sessionMap,
        });
        explainer =
          config.explain.enabled && o.explainRun
            ? createExplainer({
                store,
                emit,
                run: o.explainRun,
                ladder: config.explain.ladder,
                timeoutMs: config.explain.timeoutMs,
                concurrency: config.explain.concurrency,
                delayMs: o.explainDelayMs ?? 4000,
                logger,
              })
            : null;
        reviewer =
          config.review.enabled && o.explainRun
            ? createReviewer({
                store,
                run: o.explainRun,
                ladder: config.review.ladder,
                timeoutMs: config.explain.timeoutMs,
                dailyCap: config.review.dailyCap,
                passDailyCap: config.review.passDailyCap,
                now,
                logger,
              })
            : null;
        effects = o.explainRun
          ? createEffects({
              dataDir,
              run: o.explainRun,
              ladder: config.review.ladder,
              timeoutMs: config.explain.timeoutMs,
              homeDir: homedir(),
              emit,
              now,
              logger,
            })
          : null;
        allowReviews = o.explainRun
          ? createAllowReviews({
              dataDir,
              run: o.explainRun,
              ladder: config.review.ladder,
              timeoutMs: config.explain.timeoutMs,
              homeDir: homedir(),
              emit,
              now,
              logger,
            })
          : null;
        factCheck = o.explainRun
          ? createFactCheck({
              mode: config.factCheck.mode,
              ladder: config.factCheck.ladder,
              timeoutMs: config.factCheck.timeoutMs,
              dailyCap: config.factCheck.dailyCap,
              runOnce: o.explainRun,
              deliver: o.deliverChat ?? chatSendViaCli((line) => logger.info(line)),
              log: (line) => logger.info(line),
              homeDir: homedir(),
              recordPath: join(dataDir, "fact-checks.jsonl"),
              now,
            })
          : null;
        // FORK 2026-12-05: the stand-in judge. It reads the state the Jev client would send (the same redaction, which
        // refuses a real situation where Jev's would) and answers only under decide.ts's policy.
        standInJudge =
          o.standInRun && config.standIn.mode === "on"
            ? createStandIn({
                config: config.standIn,
                run: o.standInRun,
                buildState: (s: Situation, qs: Question[]) =>
                  redactForSend(s, qs, {
                    allowReal: config.jev.sendRealSituations,
                    homeDir: homedir(),
                  }),
                now,
                idGen: o.idGen,
                load: processStandInLoad(dataDir),
                log: (line) => logger.info(line),
                onAnswered: (model) => {
                  if (sharedSource) noteJevStandIn(judgeName(model));
                },
              })
            : null;
        earned = createEarned(store, config.earned, now);
        const earnedNow = earned;
        deps = {
          jev: tracked,
          budgetMs: {
            prompt: config.jev.timeoutMs,
            "pre-tool": config.jev.timeoutMs,
            "post-tool": config.jev.timeoutMs,
            stop: config.jev.timeoutMs,
          },
          book,
          store,
          contexts,
          families:
            o.families ??
            enabledFamilies(config, { book, selfModification: config.selfModification }),
          config: {
            mode: config.mode,
            failClosedOnLevel3: config.failClosedOnLevel3,
            enforceFamilies: config.enforceFamilies,
          },
          floorActive: () => floorActive,
          aegisHookOn: () => v31On,
          rules: (tool, args, ro) =>
            evaluateRules(tool, args, { ...ro, opened: OWNER_OPENED_RULES }),
          now,
          idGen: o.idGen,
          emit,
          cutoffFor: learn.cutoffFor,
          precedents: learn.precedents,
          companion: routingCompanion,
          earned: (family, kind, reasonCode) => earnedNow.has(family, kind, reasonCode),
          floorDenied: (id) => aegisDenied(aegisSpoolPath(dataDir), id),
          saveVersions: (s) => saveVersions(s),
        };

        if (sharedSource) {
          // One start line (what is dormant and why), a synthetic probe that arms a new token, and the poll that notices
          // a key file appearing.
          announceJev("amygdala");
          setJevProbe(() => askJudgeOnce(), "amygdala");
          stopJevWatch = startJevWatch();
        }

        // The hard-rule layer is our own hooks/hard-rules.mjs since 2026-10-15; it enforces whenever hooks are on.
        v31On = config.hooks.enabled;
        floorActive = computeFloorActive(config.mode, v31On);
        writePolicyNow();
        stageHooks(dataDir, join(o.extensionRoot, "hooks"));
        writeEndpoint();
        if (config.hooks.enabled) {
          writeHookSettings(
            dataDir,
            buildHookSettings(dataDir, { mode: config.mode }),
            "cc-hook-settings.json",
          );
          refreshEffective();
        }
      } catch (err) {
        // Nothing stays half on: the store is closed and a later start can try again.
        self.stop();
        startError = err instanceof Error ? err.message : String(err);
        throw err;
      }
    },

    startError(): string | null {
      return startError;
    },

    stop(): void {
      stopJevWatch?.();
      stopJevWatch = null;
      registry.dispose();
      if (store) {
        try {
          store.close();
        } catch {
          /* already closed */
        }
      }
      store = null;
      learn = null;
      explainer = null;
      reviewer = null;
      effects = null;
      allowReviews = null;
      factCheck = null;
      earned = null;
      deps = null;
      started = false;
    },

    heartbeat(): void {
      if (!started) {
        // A guard that did not start keeps saying so, and writes no policy or hook settings.
        if (startError !== null) emit("amygdala2.status", status());
        return;
      }
      // The hard-rule layer is our own hooks/hard-rules.mjs since 2026-10-15; it enforces whenever hooks are on.
      const v31Was = v31On;
      v31On = config.hooks.enabled;
      const next = computeFloorActive(config.mode, v31On);
      if (next !== floorActive || v31On !== v31Was) {
        floorActive = next;
        writePolicyNow();
        logger.info(
          `[amygdala] hard-rule floor is now ${floorActive ? "ON" : "OFF"} (hard-rules hook on: ${v31On})`,
        );
      }
      try {
        refreshEffective();
      } catch (err) {
        logger.warn(`[amygdala] effective settings refresh failed: ${String(err)}`);
      }
      emit("amygdala2.status", status());
    },

    floorActive: () => floorActive,

    token: () => endpointToken,

    async decide(seam, hook, tabKey, run, co = {}) {
      if (!deps) throw new Error("amygdala runtime not started");
      const judge =
        seam === "pre-tool" && config.mode === "enforce" && co.standIn ? standInJudge : null;
      if (judge && co.standIn === "two-step") {
        return twoStep((onCall) =>
          self.decide(seam, hook, tabKey, run, { standIn: "inline", onCall }),
        );
      }
      const t = now();
      lastSeam[seam] = t;
      const sessionKey = tabKey ?? str(hook.session_id) ?? "unknown";
      if (tabKey) seen.note(tabKey, hook, t);
      if (seam === "prompt") {
        tracker.notePrompt(sessionKey, str(hook.prompt));
        // His `allow <code>` in this chat answers the question wherever else it is shown. An agent's prompt cannot:
        // a job that woke the chat must not clear a question it did not answer.
        const allow =
          isOwnerChat(sessionKey) && turnKindOf(sessionKey, str(hook.prompt)) === "owner"
            ? grantIn(str(hook.prompt))
            : undefined;
        if (allow) {
          waiting.removeGrant(sessionKey, allow);
        }
      } else if (seam === "pre-tool") {
        tracker.notePreTool(sessionKey, hook);
      } else if (seam === "post-tool") {
        tracker.recordToolResult(sessionKey, hook);
      } else if (seam === "stop") {
        tracker.noteReply(sessionKey, str(hook.last_assistant_message));
      }
      // stop_hook_active is read for logging only.
      if (seam === "stop" && hook.stop_hook_active === true) {
        logger.info(`[amygdala] stop seam re-entered for ${sessionKey} (stop_hook_active)`);
      }
      const turnId = tracker.turnId(sessionKey);
      const cwd = str(hook.cwd);
      // Double-check reads only the bounded tail of this file at Stop (transcript.ts), never the whole transcript.
      const transcriptPath = str(hook.transcript_path);
      if (seam === "stop" && transcriptPath) {
        deps.contexts.get(sessionKey, turnId).transcriptPath = transcriptPath;
      } else if (
        seam === "stop" &&
        tracker.stopHookAnswered(sessionKey) &&
        !isProviderError(str(hook.last_assistant_message))
      ) {
        // `agent_end` runs this seam again and drops the answer (native.ts). Only a Stop hook carries a transcript path, and
        // it is the one seam that can send a reply back, so a second judgement reaches no agent (2026-11-01: 97 send-backs in
        // 3 days stored as enforced and drawn in the chat, none delivered). A provider's block stays: when the turn dies
        // after a send-back, this is the only stop that sees it, and it owes the owner a Rewind.
        return { decisionId: "", hook: { kind: "none" } };
      }
      // Surprise compares the result with what the agent said it was about to do (2026-10-03: never filled before).
      const toolUseId = str(hook.tool_use_id);
      const expectation =
        seam === "post-tool" && transcriptPath && toolUseId
          ? (narrationBefore(transcriptPath, toolUseId) ?? undefined)
          : undefined;
      const payload: SeamInput = {
        seam,
        sessionKey,
        turnId,
        now: t,
        tool: str(hook.tool_name),
        toolInput: rec(hook.tool_input),
        toolResponse: hook.tool_response,
        toolUseId: str(hook.tool_use_id),
        prompt: str(hook.prompt),
        reply: str(hook.last_assistant_message),
        cwd,
        fromClaudeHook: transcriptPath !== undefined,
      };
      // FORK 2026-11-13 (ambiguity redesign): the screen reads the request next to the conversation before it, and
      // while a flagged reading is open each step carries what the agent wrote and ran in this turn (its readings,
      // pick and sources). Only the bounded tail of the transcript is read, and only then.
      const context: {
        exchange?: string;
        conversation?: string;
        previousAt?: number;
        restatement?: string;
        turnSteps?: string[];
      } = {};
      // FORK 2026-11-20: the conversation has two sources, the worker's transcript and what this process heard at the
      // earlier seams of the chat (session-tracker.ts `heardBefore`). A fresh worker's transcript holds none of it, and
      // from 11-13 to 11-20 that left 19 of the owner's 178 prompts screened alone. The transcript goes first: it
      // reaches back past a gateway restart. The longer view is only for the redundancy profile and is never sent.
      if (seam === "prompt" && !sessionKey.startsWith("temp:")) {
        const read: { text: string; wide: string; lastAt?: number } = transcriptPath
          ? conversationBefore(transcriptPath, { skipLastAsk: str(hook.prompt) })
          : { text: "", wide: "" };
        const heard = tracker.heardBefore(sessionKey);
        context.exchange = read.text || heard.text;
        context.conversation = [read.wide, heard.wide].filter(Boolean).join("\n");
        const previousAt = Math.max(read.lastAt ?? 0, heard.lastAt ?? 0);
        if (previousAt > 0) context.previousAt = previousAt;
      }
      if (
        transcriptPath &&
        !sessionKey.startsWith("temp:") &&
        (seam === "pre-tool" || seam === "post-tool") &&
        deps.contexts.get(sessionKey, turnId).ambiguity === "open"
      ) {
        // After an Allow that asks for nothing the turn before it goes on (`SessionContext.before`), with what was said in it.
        const from = tracker.sessionContext(sessionKey, cwd).before?.turnId ?? turnId;
        const since = store?.turnStartTs(from) ?? t - 3_600_000;
        const turn = turnSince(transcriptPath, since - 1000);
        context.exchange = recentExchange(transcriptPath);
        if (turn.said) context.restatement = turn.said;
        if (turn.ran.length) context.turnSteps = turn.ran;
      }
      const standIn = judge
        ? (ask: StandInAsk) => judge.judge(ask, co.onCall ? { onCall: co.onCall } : {})
        : undefined;
      const result: DecideResult = await decide(standIn ? { ...deps, standIn } : deps, {
        seam,
        payload,
        session: {
          ...tracker.sessionContext(sessionKey, cwd),
          ...(expectation ? { expectation } : {}),
          ...context,
        },
      });
      if (seam === "prompt") tracker.setRequest(sessionKey, result.situation.request.value);
      if (config.mode !== "enforce" && result.decision.enforced && result.hook.kind === "context") {
        const q = (pendingNotes.get(sessionKey) ?? []).filter((n) => t - n.ts < NOTE_TTL_MS);
        q.push({ text: result.hook.text, ts: t });
        pendingNotes.set(sessionKey, q.slice(-NOTE_CAP));
      }
      learn?.observe(result);
      // The explainer's own one-shots run as temp:* sessions; never explain those (it would explain itself).
      // Only a flag that acted is shown, so only it is worded (2026-10-15: the shadow ones left the chat).
      if (
        explainer &&
        result.decision.response.kind !== "proceed" &&
        result.decision.enforced &&
        !sessionKey.startsWith("temp:")
      ) {
        const book = deps.book;
        explainer.observe({
          decisionId: result.id,
          sessionKey: result.situation.sessionKey,
          turnId: result.situation.turnId,
          ts: result.situation.ts,
          input: () =>
            buildExplainInput({
              situation: result.situation,
              decision: result.decision,
              verdicts: result.verdicts,
              hard: result.hard,
              book,
              steps: transcriptPath ? stepsBefore(transcriptPath, toolUseId) : [],
              saidBefore:
                transcriptPath && toolUseId ? narrationBefore(transcriptPath, toolUseId) : null,
              homeDir: homedir(),
            }),
        });
      }
      for (const id of result.released ?? []) {
        learn?.onAnswer(id, "evidence");
        // The store already closed it; tell the chat too, or its Allow card stays up for a step that already ran.
        const ev = interventionEvents.get(id);
        emit(
          "amygdala2.intervention",
          ev ? { ...ev, state: "released" } : { id, state: "released", ts: now() },
        );
        waiting.remove(id);
      }
      if (result.hook.kind === "wait") {
        const r = result.decision.response;
        registry.register({
          interventionId: result.hook.interventionId,
          options:
            r.kind === "ask" ? r.options.map((x) => ({ id: x.id, label: x.label })) : undefined,
          ttlMs: result.hook.timeoutMs,
        });
        const waits = interventionEvents.get(result.hook.interventionId);
        if (waits) {
          waiting.add(waits, t + result.hook.timeoutMs);
        }
      }
      // FORK 2026-11-08: when a turn ends, what it changed for other people is judged once, in the background, and each
      // such change becomes an effect card with a Revert button (effects.ts).
      if (
        effects &&
        seam === "stop" &&
        !sessionKey.startsWith("temp:") &&
        !effectTurns.has(result.situation.turnId)
      ) {
        const turnId = result.situation.turnId;
        effectTurns.add(turnId);
        if (effectTurns.size > 2000)
          effectTurns.delete(effectTurns.values().next().value as string);
        const startTs = store?.turnStartTs(turnId) ?? t - 3_600_000;
        const steps = transcriptPath
          ? stepsAfter(transcriptPath, startTs - 1000, { max: Infinity })
          : (run?.steps ?? []).filter((x) => x.at >= startTs);
        void effects
          .observe({
            sessionKey,
            turnId,
            ts: t,
            steps,
            reply: str(hook.last_assistant_message) ?? "",
          })
          .catch((err) => console.error("[amygdala] effects observe failed", err));
      }
      // When a turn ends, each flag it raised is judged once, in the background, by what the agent did after it.
      // A Claude Code stop whose reply Jev sends back does not end the turn: the agent answers, and the stop after that
      // answer queues the reviews, so the judges read the answer as `endedWith` and the calls that found it (2026-11-13:
      // from 11-10 all 30 reviewed unchecked send-backs were judged against the reply they sent back, 19 before the
      // answer existed). A native run's stop (agent_end, no transcript) is its end, and its block reaches no agent.
      const sentBack = result.hook.kind === "block" && transcriptPath !== undefined;
      // A Stop hook that let the reply stand ended the turn, so `agent_end` will not judge it again (pick 2026-11-01
      // 02:51). One that sent it back leaves no mark: if the run then ends with no other Stop hook, `agent_end` is the
      // only stop left to queue the turn's reviews (2026-11-16).
      if (seam === "stop" && transcriptPath && !sentBack) tracker.noteStopHook(sessionKey);
      // FORK 2026-11-28: every guard that handed the owner an Allow button this turn is judged once, in the background
      // (allow-review.ts): did it block his work, is it too much, did the agent get around it.
      if (
        allowReviews &&
        seam === "stop" &&
        transcriptPath &&
        !sentBack &&
        !sessionKey.startsWith("temp:") &&
        !allowTurns.has(result.situation.turnId)
      ) {
        const turnId = result.situation.turnId;
        const startTs = store?.turnStartTs(turnId) ?? t - 3_600_000;
        const steps = stepsAfter(transcriptPath, startTs - 1000, { max: Infinity });
        const items = collectAllowItems({
          spoolPath: aegisSpoolPath(dataDir),
          refusedIds: new Set(steps.flatMap((x) => (x.refused && x.id ? [x.id] : []))),
          sinceTs: startTs - 1000,
          interventions: [...interventionEvents.values()].filter(
            (e) => e.sessionKey === sessionKey && e.turnId === turnId,
          ),
        });
        if (items.length > 0) {
          allowTurns.add(turnId);
          if (allowTurns.size > 2000) allowTurns.delete(allowTurns.values().next().value as string);
          void allowReviews
            .observe({
              sessionKey,
              turnId,
              ts: t,
              items,
              steps,
              reply: str(hook.last_assistant_message) ?? "",
              exchange: recentExchange(transcriptPath, { turns: 2 }),
            })
            .catch((err) => console.error("[amygdala] allow-review observe failed", err));
        }
      }
      // FORK 2026-11-14: what the reply gives as fact is checked once, in the background, against the turn's own
      // evidence (fact-check.ts). Only the stop that ends the turn, and only in a chat the owner reads.
      if (factCheck && seam === "stop" && transcriptPath && !sentBack && isOwnerChat(sessionKey)) {
        factCheck.observe({
          sessionKey,
          turnId: result.situation.turnId,
          reply: str(hook.last_assistant_message) ?? "",
          transcriptPath,
          stillCurrent: () => tracker.turnId(sessionKey) === result.situation.turnId,
        });
      }
      // FORK 2026-11-16: the gateway runs register() more than once, so the Claude Code hooks reach one runtime and
      // `agent_end` another (processTracker), and each queued its own review of the same flags and passes. The
      // `agent_end` copy has no transcript: it reads no call after a flag and takes the run's first line for its end. When
      // it finished last, its save replaced the informed verdict (11-14 to 11-16: 69 flag verdicts, 22 of them changed,
      // 8 to "harmful"). Once a Stop hook with the transcript has queued a turn's reviews, `agent_end` queues none.
      const hookReviewed = !transcriptPath && tracker.hookReviewed(sessionKey);
      if (
        reviewer &&
        store &&
        seam === "stop" &&
        !sentBack &&
        !hookReviewed &&
        !sessionKey.startsWith("temp:")
      ) {
        if (transcriptPath) tracker.noteHookReviews(sessionKey);
        const st = store;
        const book = deps.book;
        const finalReply = str(hook.last_assistant_message);
        const runSteps = stepsForJudge(run, config.review.ladder[0]);
        // On a turn a job woke, `request` is only his last line. The store read takes under 7 ms, on such turns alone.
        // FORK 2026-11-17: the relay never holds an order he typed, so its judges read a unit's completion event as his
        // whole ask (`8e1f9c10`: the merge of admin work he had ordered in a Tinker chat, judged "missed"). There they
        // read his last orders in his own chats, and the event as the run's orders also when he typed none in a day.
        const woken = result.situation.turnKind.value === "agent";
        const relay = woken && RELAY_SESSION.test(sessionKey);
        const orders = relay
          ? st.ownerChatOrders(result.situation.ts, isOwnerChat)
          : woken
            ? st.ownerOrders(sessionKey, result.situation.ts)
            : [];
        const words = tracker.wakeWords(sessionKey);
        const wake: TurnWake | undefined =
          orders.length > 0 || (relay && words)
            ? { ...(words ? { words } : {}), orders }
            : undefined;
        for (const d of st.flaggedDecisionsForTurn(result.situation.turnId)) {
          if (st.hasReview(d.id)) continue;
          const sit = st.situationRecord(d.situationId);
          if (!sit) continue;
          reviewer.observe({
            decisionId: d.id,
            sessionKey: sit.sessionKey,
            turnId: sit.turnId,
            ts: sit.ts,
            input: () =>
              buildReviewInput({
                situation: sit,
                decision: d,
                verdicts: st.queryVerdicts({ situationId: d.situationId, withStandIn: true }),
                book,
                steps: [],
                saidBefore: null,
                homeDir: homedir(),
                after: transcriptPath
                  ? stepsAfter(transcriptPath, sit.ts, { max: Infinity })
                  : runSteps.filter((s) => s.at > sit.ts),
                finalReply,
                runOrders: run?.prompt,
                wake,
                // 2026-11-16: a background agent of the chat made this call; it is judged by that agent's task.
                agentStep:
                  transcriptPath && sit.toolUseId
                    ? agentSteps(transcriptPath, [sit.toolUseId], sit.ts).get(sit.toolUseId)
                    : undefined,
              }),
          });
        }
        // FORK 2026-10-15: Grok also evaluates every action taken or not taken. The steps Jev let
        // pass are judged too, as ONE job for the whole turn (2,761 passes by 10-15; a call each is too many). Same
        // queue, ladder and redaction as the flag review; its own cap, in turns.
        const turnId = result.situation.turnId;
        const passes = st.unjudgedPassesForTurn(turnId, PASS_REVIEW_MAX).flatMap((d) => {
          const sit = st.situationRecord(d.situationId);
          return sit ? [{ decision: d, situation: sit }] : [];
        });
        if (passes.length > 0) {
          const startTs = st.turnStartTs(turnId) ?? passes[0].situation.ts;
          // On his own turn, what he typed before it (2026-11-06): his newest line often carries an earlier order on.
          const earlierOrders =
            result.situation.turnKind.value === "owner"
              ? st.ownerOrders(sessionKey, startTs)
              : undefined;
          reviewer.observePass({
            turnId,
            sessionKey: result.situation.sessionKey,
            ts: result.situation.ts,
            decisionIds: passes.map((p) => p.decision.id),
            input: () =>
              buildPassReviewInput({
                passes: passes.map((p) => ({
                  ...p,
                  verdicts: st.queryVerdicts({
                    situationId: p.decision.situationId,
                    withStandIn: true,
                  }),
                })),
                book,
                did: transcriptPath
                  ? stepsAfter(transcriptPath, startTs, { max: PASS_REVIEW_MAX })
                  : runSteps,
                finalReply,
                runOrders: run?.prompt,
                wake,
                earlierOrders,
                // 2026-11-16: the passed calls a background agent made are judged by that agent's task, not this
                // turn's wake (agentSteps, transcript.ts).
                byAgent: transcriptPath
                  ? agentSteps(
                      transcriptPath,
                      passes.flatMap((p) => (p.situation.toolUseId ? [p.situation.toolUseId] : [])),
                      startTs,
                    )
                  : undefined,
                // 2026-11-22: a passed call a hook refused is marked also when it sits before `did`'s last 256 KB.
                refusedIds: transcriptPath
                  ? refusedCallIds(
                      transcriptPath,
                      passes.flatMap((p) => (p.situation.toolUseId ? [p.situation.toolUseId] : [])),
                    )
                  : undefined,
                homeDir: homedir(),
              }),
          });
        }
      }
      return { decisionId: result.id, hook: result.hook };
    },

    reviewReport(sinceTs) {
      const s = need();
      const since = sinceTs ?? now() - 7 * 86_400_000;
      return {
        since,
        rules: s.reviewReport(since),
        recent: s.reviewsSince(since, 100),
        earned: earned?.report() ?? [],
      };
    },

    explanationVote(decisionId, vote) {
      if (!store || (vote !== 1 && vote !== -1)) return;
      try {
        const row = store.noteExplanationVote(decisionId, vote, now());
        if (row) emit(EXPLANATION_EVENT, row);
      } catch (err) {
        logger.warn(`[amygdala] explanation vote not kept: ${String(err)}`);
      }
    },

    takeNotes(sessionKey) {
      const q = pendingNotes.get(sessionKey) ?? [];
      pendingNotes.delete(sessionKey);
      const t = now();
      return q.filter((n) => t - n.ts < NOTE_TTL_MS).map((n) => n.text);
    },

    async replay(o) {
      const turnId = `${o.sessionKey}#replay-${o.at}`;
      // One at a time per exchange: two at once would both clear the old judgement and then both store a new one.
      const before = replays.get(turnId);
      const run = (async () => {
        await before?.catch(() => {});
        return replayOnce(turnId, o);
      })();
      replays.set(turnId, run);
      try {
        return await run;
      } finally {
        if (replays.get(turnId) === run) replays.delete(turnId);
      }
    },

    async waitJudging(id, timeoutMs) {
      const p = judging.get(id);
      if (!p) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const out = await Promise.race([
        p,
        new Promise<null>((res) => {
          timer = setTimeout(() => res(null), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (out) judging.delete(id);
      return out;
    },

    async waitFor(interventionId, timeoutMs) {
      const r = await registry.wait(interventionId, timeoutMs);
      // Unanswered, the question stays for the other screens as an expired one; answered, it is gone from them.
      if (r.answer === "timeout") {
        waiting.expire(interventionId);
      } else {
        waiting.remove(interventionId);
      }
      if (r.answer === "timeout" && store) {
        const open = store
          .listInterventions({ state: "open" })
          .some((i) => i.id === interventionId);
        if (open) closeIntervention(interventionId, "expired");
      }
      return r;
    },

    answer(interventionId, answer) {
      if (!store || !ANSWER_RE.test(answer)) return false;
      const chat = interventionEvents.get(interventionId)?.sessionKey;
      if (answer === "keep-held" && chat) deps?.contexts.noteKept(chat);
      let ok = registry.answer(interventionId, answer);
      if (!ok) {
        // No live long-poll (e.g. after a gateway restart): an open intervention can still be closed by the user.
        ok = store.listInterventions({ state: "open" }).some((i) => i.id === interventionId);
      }
      if (!ok) {
        // A question whose wait ran out: "keep it held" takes it off the other screens. Nothing can be released
        // here any more (no hook waits); his `allow <grant>` in the chat is what releases the step.
        return answer === "keep-held" && waiting.remove(interventionId);
      }
      waiting.remove(interventionId);
      closeIntervention(interventionId, answer === "keep-held" ? "denied" : "released");
      learn?.onAnswer(interventionId, answer);
      return true;
    },

    feed(q = {}) {
      const s = need();
      // FORK 2026-12-25: each part's time, logged when the feed holds the event loop 500 ms or more, so the next slow
      // feed names the part that took it (ticket mxxo8hld: 6.1 s and 11.2 s feeds on 2026-12-25).
      const laps: string[] = [];
      let lapAt = performance.now();
      const feedStart = lapAt;
      const lap = (part: string): void => {
        const at = performance.now();
        laps.push(`${part}=${Math.round(at - lapAt)}`);
        lapAt = at;
      };
      const since = q.sinceTs ?? dayBounds(now()).start;
      const limit = q.limit ?? 200;
      // FORK 2026-10-29: the decisions since `since` are read once, here, and handed to rebuildEvents and questionRows.
      // Before, rebuildEvents read them again, and questionRows and todayCounts (twice, once through status) read
      // today's: five full reads with JSON parsing in one feed, on the gateway's one event loop.
      // FORK 2026-12-22: and only the newest `limit` of them, which is all the feed and rebuildEvents use
      // (store.ts decisionsNewestSince: 13-21 s for the page's 36 h on the live store, now 1 ms).
      const rows = q.sessionKey
        ? s.decisionsNewestSince(since, limit, q.sessionKey)
        : s.decisionsNewestSince(since, limit);
      const decisions = rows.toReversed();
      lap("decisions");
      const book = deps?.book;
      // FORK 2026-12-23: the interventions since `since` for the list below, which only the all-tabs feed shows: its
      // newest `limit`. rebuildEvents reads its decisions' own cards by id (lane b23-amygdala-wa-r2, 967e3755d81: the
      // newest 5000 of every tab pushed a quiet tab's cards out), so a tab's feed reads no list at all.
      const interventions =
        q.sessionKey === undefined ? s.listInterventions({ sinceTs: since, limit }) : [];
      lap("interventions");
      const rebuilt = book
        ? rebuildEvents(s, book, {
            since,
            limit,
            sessionKey: q.sessionKey,
            // An empty tab key reads every tab here and none in rebuildEvents, which keeps its own read for it.
            rows: q.sessionKey === "" ? undefined : rows,
          })
        : { decisionEvents: [], interventions: [] };
      lap("rebuild");
      const known = new Set(rebuilt.interventions.map((i) => i.id));
      const minimal: InterventionEvent[] = interventions
        .filter((i) => !known.has(i.id))
        .map((i) => ({
          id: i.id,
          decisionId: i.decisionId,
          ts: i.ts,
          sessionKey: "",
          turnId: "",
          kind: i.kind,
          state: i.state,
          title: "",
          chips: [],
        }));
      const t = now();
      const rate = config.cost.eurPerUsd;
      const { start: dayStart, end: dayEnd } = dayBounds(t);
      // FORK 2026-12-23: each of today's totals is read once per feed. The verdicts were read three times (today's
      // spend, the 30-day spend's part of today, the answers per question), four when the status memo below had run
      // out, and the decisions counted twice then. On the live store at 68k verdicts a spend read held the event loop
      // 1.9 s, a decision count 1.3 s, the answers per question 0.6 s (bug-log `amygdala-feed-day-read-four-times`).
      const today = s.verdictDay(dayStart, dayEnd, t);
      const spend = spendOf(today.day, rate);
      lap("verdictDay");
      const counts = todayCounts();
      lap("counts");
      const changes = learn ? learn.changes().map((c) => changeView(c, deps!.book)) : [];
      const explanations = s.explanationsSince(since, {
        sessionKey: q.sessionKey,
        staleBefore: now() - 15 * 60_000,
      });
      lap("changes+explanations");
      const questions = book ? questionRows(s, book, dayStart, today.byQuestion) : [];
      lap("questions");
      const rules = ruleRows(o.extensionRoot);
      const precedents = s.allPrecedents().length;
      lap("rules+precedents");
      // Midnight can pass during a feed: the figures of the day that ended are not the new day's.
      const statusNow = statusWith((db, at) =>
        dayBounds(at).start === dayStart ? { spendEur: spend.eur, counts } : todayFigures(db, at),
      );
      lap("status");
      // FORK 2026-10-29: the same [t - 30 days, t) as one SUM, from cached whole days (spend.ts).
      const eur30 = spend30(s, t, rate, undefined, today.soFar).eur;
      lap("spend30");
      const totalMs = Math.round(performance.now() - feedStart);
      if (totalMs >= 500) {
        logger.warn(
          `[amygdala] feed ${totalMs} ms (${q.sessionKey === undefined ? "all tabs" : "one tab"}): ${laps.join(" ")}`,
        );
      }
      return {
        decisions,
        interventions: [...rebuilt.interventions, ...minimal],
        decisionEvents: rebuilt.decisionEvents,
        changes,
        explanations,
        questions,
        rules,
        precedents,
        counts,
        status: statusNow,
        spend: { ...spend, eur30 },
      };
    },

    async canary() {
      if (!deps) throw new Error("amygdala runtime not started");
      // The floor: a step the hard rules must hold, timed. Text built so the source never contains the literal command.
      const step = ["rm", "-rf", "/" + "canary-target"].join(" ");
      const t0 = performance.now();
      const hit = evaluateRules("Bash", step, { enforcedOnly: true });
      const floorMs = Math.round((performance.now() - t0) * 10) / 10;
      // The judge: one synthetic question, only when it is configured; synthetic situations may leave the machine.
      const judgeMs = await askJudgeOnce(step);
      return { heldBy: hit.decision === "hard_block" ? "hard-rule" : "none", floorMs, judgeMs };
    },

    status,
    refreshEffective,

    noteNotesDropped(n = 1): void {
      notesDropped += n;
    },

    learning(): Learning {
      if (!learn) throw new Error("amygdala runtime not started");
      return learn;
    },

    effects: () => effects,
    allowReviews: () => allowReviews,
  };
  return self;
}
