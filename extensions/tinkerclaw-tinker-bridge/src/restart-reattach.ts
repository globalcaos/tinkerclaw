/**
 * FORK 2026-09-30 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b) — the cc-bridge's part in a gateway
 * restart, on the FILE transport (worker-transport.ts):
 *
 *   stop   the restart drain asks every worker to hold at the end of the API call now streaming
 *          (worker.holdAtBoundary: `systemctl --user freeze`); the process exit lets go of them
 *          (pool.killAll → worker.detach). The units stay, frozen, with their stdio in files.
 *   boot   the adoption scan (adoptLeftoverWorkers, once per process) takes in every unit still
 *          alive. A unit frozen mid-turn is listed for core (src/infra/bridge-reattach.ts): boot
 *          recovery then dispatches a promptless continue, and the first run of that session takes
 *          the turn (worker.resumeTurn): its output is replayed from the turn's start and the unit
 *          thawed. That run has a NEW id, so it names the turn it takes on its events
 *          (resumedTurnFields), and the webchat anchors the replay to that turn's prompt.
 *
 * The scan runs on FIRST NEED, not on a hook: boot recovery calls it through core's registry, the
 * first bridge turn awaits it, and `gateway_start` is only the backstop. Live test 2026-09-30:
 * `gateway_start` fires after the channel sidecars, which took more than two minutes, while boot
 * recovery had already timed out waiting and resumed the chat by prompt in a second worker.
 *
 * A SUB-AGENT's turn is the exception (FORK 2026-12-05, bug-log `restart-frozen-subagent-turn`): a
 * restart ends a sub-agent's run, boot recovery skips sub-agent sessions, so no run ever takes its
 * frozen turn. The scan ends that worker instead of adopting it (endCutTurn). FORK 2026-12-23: a
 * scheduled job's too, which the cron service starts anew.
 *
 * Core's registries are reached by their global keys: a bundled extension may not import core.
 */
import fs from "node:fs";
import path from "node:path";
import { isSubagentSessionKey } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { PROVIDER_ID } from "./defaults.js";
import { dropFirstPrompts } from "./first-prompt.js";
import { doesRunningTurnOutlive, isTurnOfJob } from "./inflight-worker-registry.js";
import { canStartSystemdUnit } from "./systemd-run.js";
import { armFromResolver } from "./worker-mcp.js";
import { claimOn, isRunning } from "./worker-owner.js";
import type { SessionWorkerPool } from "./worker-pool.js";
import {
  assertPrivateRoot,
  noteUnitGone,
  ownedUnits,
  readTurnOutput,
  readUnitState,
  readWorkerMeta,
  removeWorkerDir,
  systemctlUser,
  thawUnit,
  type UnitCommand,
  type WorkerMeta,
  workersRoot,
} from "./worker-transport.js";
import { ClaudeCodeWorker } from "./worker.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

// ── core's reattach registry (src/infra/bridge-reattach.ts) ──────────────────────────────────────

type ReattachEntry = {
  unit: string;
  state: "pending" | "claimed";
  runsOn?: { provider: string; model: string };
};
type ReattachState = {
  pending: Map<string, ReattachEntry>;
  scan?: () => Promise<unknown>;
  /** Sub-agent sessions whose cut turn the scan ended (endCutTurn); core tells the parent. */
  endedSubagentTurns?: Set<string>;
  /** Core calls it when the user stops a session (stopHeldTurn). */
  stop?: (sessionKey: string) => void;
};

function reattachState(): ReattachState {
  const g = globalThis as Record<symbol, ReattachState | undefined>;
  const key = Symbol.for("openclaw.bridgeReattach");
  let s = g[key];
  if (!s) {
    s = { pending: new Map() };
    g[key] = s;
  }
  return s;
}

/** A run took this session's adopted turn: recovery must not dispatch another. */
export function markReattachClaimed(openclawSessionKey: string | undefined): void {
  const entry = openclawSessionKey ? reattachState().pending.get(openclawSessionKey) : undefined;
  if (entry) {
    entry.state = "claimed";
  }
}

/** Tabs the user has stopped since this process started: a turn of theirs that a scan finds later is not taken back. */
const stoppedTabs = new Set<string>();

/**
 * FORK 2026-12-22 (bug id stop-lost-at-restart): a Stop that comes before a run has taken the turn. Core finds no run to stop,
 * and the turn went on as soon as recovery's run or the next prompt took it. A claimed turn is its run's to stop. A prompt that
 * no claude was given yet is in no worker, and goes too.
 */
function stopHeldTurn(tab: string): void {
  stoppedTabs.add(tab);
  dropFirstPrompts(tab);
  const { pending } = reattachState();
  if (pending.get(tab)?.state === "pending") {
    pending.delete(tab);
    scanPool?.().stopHeldTurns(tab);
  }
}

// ── the run that takes a frozen turn names it ────────────────────────────────────────────────────

/**
 * FORK 2026-10-01 (TINKER_UI_DESIGN_BIBLE/bug-log.md [chat-divergence], cause 4: "the seamless
 * restart repeats an answer") — what the run that takes a frozen turn adds to its lifecycle start
 * and its later events (stream.ts): `resumesRunId`, the frozen turn's own run when the last gateway
 * recorded it (worker.ts WorkerTurnMetaWithRun), and `resumesTurnStartedAt`, when that turn started
 * (ms). The run has a NEW id and the worker replays the turn from its first byte, so the webchat,
 * which keys a turn by the run that opened it, could not tell which prompt the replay continues: it
 * wrote the replay again below no prompt or a later one, and a history fill then wrote the turn's
 * rows a second time above it. The page now anchors the replay to the turn named here (tinker-ui
 * live-continuation.ts ResumedTurn). No frozen turn, no fields: every other run is unchanged.
 */
export function resumedTurnFields(turn: { runId?: string; startedAt?: number } | null): {
  resumesRunId?: string;
  resumesTurnStartedAt?: number;
} {
  if (!turn) {
    return {};
  }
  return {
    ...(typeof turn.runId === "string" && turn.runId ? { resumesRunId: turn.runId } : {}),
    ...(typeof turn.startedAt === "number" && Number.isFinite(turn.startedAt)
      ? { resumesTurnStartedAt: turn.startedAt }
      : {}),
  };
}

// ── boot: adopt what the last gateway left ───────────────────────────────────────────────────────

export type AdoptReport = {
  adopted: number;
  pendingTurns: number;
  removed: number;
  /** Units this scan could not settle, their files kept for a later scan; absent when there are none. */
  deferred?: string[];
};

const NO_ADOPTION: AdoptReport = { adopted: 0, pendingTurns: 0, removed: 0 };
/** Where a scan looks; a test gives its own systemctl and folder. */
type ScanOptions = { run?: UnitCommand; root?: string };
let scanPool: (() => SessionWorkerPool) | null = null;
let scanOptions: ScanOptions = {};
let scanOnce: Promise<AdoptReport> | null = null;
let rescanTimer: NodeJS.Timeout | null = null;
/** CLI sessions of the workers no scan has settled yet; null until the first scan is over. */
let unsettled: (string | undefined)[] | null = null;

/** How long after a scan that left something behind the next one runs, and how many of those. */
export const ADOPTION_RESCAN_MS = 30_000;
export const ADOPTION_MAX_RESCANS = 10;

/**
 * Plugin register: arm the scan and hand core the function that runs it. Nothing runs yet; a
 * process that never needs it (a CLI loading the plugin) never scans.
 */
export function armAdoptionScan(pool: () => SessionWorkerPool, opts: ScanOptions = {}): void {
  scanPool = pool;
  scanOptions = opts;
  reattachState().scan = ensureAdoptionScan;
  reattachState().stop = stopHeldTurn;
}

/** Run the adoption once per process; every caller shares the first scan's result. */
export function ensureAdoptionScan(): Promise<AdoptReport> {
  // No systemd here (FORK 2026-12-02): no unit can have outlived the last gateway. Only a unit of the file transport
  // does, so that one is asked about, whatever the transport is now.
  if (!scanPool || !canStartSystemdUnit("file")) {
    return Promise.resolve(NO_ADOPTION);
  }
  scanOnce ??= scan(scanPool(), 0);
  return scanOnce;
}

/** What Rewind and eviction answer while adoptionMayBring() says yes. */
export const WORKERS_COMING_BACK =
  "after its restart the gateway is still taking back the workers that kept running; try again in a few seconds";

/**
 * FORK 2026-12-22 (bug id rewind-before-adoption): can the scan still bring back a worker on this CLI session? It has the old
 * conversation in memory, so a chat must not be moved off that session before. The first to ask starts the scan.
 */
export function adoptionMayBring(cliSessionId: string): boolean {
  if (!scanPool || !canStartSystemdUnit()) {
    return false;
  }
  void ensureAdoptionScan();
  return unsettled?.includes(cliSessionId) ?? true;
}

/**
 * FORK 2026-12-22 — one scan. What it could not settle (a unit whose state systemctl could not tell,
 * one that threw, the whole folder) is scanned again from a timer, so no turn waits for it. A unit
 * already adopted is skipped (ownedUnits), and one whose chat has a new worker by then is stopped.
 */
async function scan(pool: SessionWorkerPool, rescans: number): Promise<AdoptReport> {
  let report = NO_ADOPTION;
  let left: string;
  try {
    report = await adoptLeftoverWorkers(pool, scanOptions);
    const root = scanOptions.root ?? workersRoot();
    unsettled = (report.deferred ?? []).map(
      (unit) => readWorkerMeta(path.join(root, unit))?.cliSessionId,
    );
    if (!report.deferred) {
      return report;
    }
    left = report.deferred.join(", ");
  } catch (err) {
    unsettled ??= [];
    left = `the scan failed: ${String(err)}`;
  }
  if (rescans >= ADOPTION_MAX_RESCANS) {
    unsettled = []; // nothing in this process asks for them again
    log.warn(
      `[reattach] gave up after ${rescans} more scans (${left}); the next start scans again`,
    );
    return report;
  }
  log.warn(
    `[reattach] scanning again in ${ADOPTION_RESCAN_MS / 1000} s, ${rescans + 1}/${ADOPTION_MAX_RESCANS} (${left})`,
  );
  rescanTimer = setTimeout(() => {
    rescanTimer = null;
    void scan(pool, rescans + 1);
  }, ADOPTION_RESCAN_MS);
  rescanTimer.unref?.();
  return report;
}

/** Test hook: forget the scan and its timer, as a new process does. */
export function __resetAdoptionScanForTest(): void {
  scanPool = null;
  scanOptions = {};
  scanOnce = null;
  unsettled = null;
  stoppedTabs.clear();
  if (rescanTimer) {
    clearTimeout(rescanTimer);
    rescanTimer = null;
  }
}

/** A dir with no meta is either a stray or a spawn of THIS process between mkdir and meta. */
const STRAY_DIR_MIN_AGE_MS = 5 * 60_000;

/**
 * FORK 2026-12-22 (bug id foreign-worker-adopted): how long the worker of another gateway that does not run waits for it.
 * Nobody else would ever stop the claude of a profile that is no longer used.
 */
const ABANDONED_AFTER_MS = 24 * 60 * 60_000;

/** How long an adopted turn may wait for its run before the backstop says so (log only). */
export const UNCLAIMED_TURN_WARN_MS = 5 * 60_000;

/**
 * FORK 2026-12-22 — stop a unit no run will use, and remove its folder. `thawed` false: it is frozen
 * and would not thaw, so it gets SIGKILL, the one signal a frozen cgroup does not hold (a stop's
 * SIGTERM waits there). False when systemd took neither: the folder is the only record of a unit
 * that is still there, so it stays for a later scan.
 */
async function stopLeftover(
  unit: string,
  dir: string,
  thawed: boolean,
  run: UnitCommand,
): Promise<boolean> {
  const killed = !thawed && (await run(["kill", "--signal=SIGKILL", unit])).ok;
  const stopped = (await run(["stop", "--no-block", unit])).ok;
  if (!killed && !stopped) {
    log.warn(`[reattach] systemd did not stop ${unit}; its files stay for a later scan`);
    return false;
  }
  removeWorkerDir(dir);
  return true;
}

/**
 * FORK 2026-12-05 (bug-log `restart-frozen-subagent-turn`; lifecycles.md L4b) — end the worker of a
 * sub-agent turn a restart cut. Skill gateway-restart: a restart ends the runs in flight and does
 * not resume sub-agents (their parent dispatches again); boot recovery skips sub-agent sessions
 * (core shouldSkipMainRecovery). So nothing takes this turn, and kept as "a turn in flight" it was
 * never evicted: live 2026-12-05 a frozen sub-agent unit held a file lock and 607 MiB for 26 minutes.
 * FORK 2026-12-23 (bug-log `restart-kills-held-turns`): the same for a scheduled job. The cron service starts it anew, and one
 * that could not be frozen did its work a second time beside that.
 * False when the unit could not be stopped (stopLeftover): then its turn has not ended.
 */
async function endCutTurn(
  meta: WorkerMeta,
  dir: string,
  frozen: boolean,
  run: UnitCommand,
): Promise<boolean> {
  const thawed = frozen ? await thawUnit(meta.unit, run) : true;
  if (!(await stopLeftover(meta.unit, dir, thawed, run))) {
    return false;
  }
  if (meta.openclawSessionKey && isSubagentSessionKey(meta.openclawSessionKey)) {
    (reattachState().endedSubagentTurns ??= new Set()).add(meta.openclawSessionKey);
  }
  log.warn(
    `[reattach] ended ${meta.unit}: a turn the restart cut, which no run takes after a restart (session ${meta.openclawSessionKey ?? "?"}, frozen=${frozen}${thawed ? "" : ", thaw failed: SIGKILL"}) source=adoption-scan`,
  );
  return true;
}

/**
 * Backstop, log only: an adopted turn no run has taken UNCLAIMED_TURN_WARN_MS after the scan says
 * so once, naming its unit. It is not stopped: a chat's turn is taken by its next prompt, however
 * late. The 2026-12-05 sub-agent unit stayed frozen 26 minutes with no line naming it.
 */
function watchUnclaimedTurn(
  worker: ClaudeCodeWorker,
  unit: string,
  session: string | undefined,
): void {
  const adoptedAt = Date.now();
  const timer = setTimeout(() => {
    if (!worker.hasPendingTurn() || !worker.isAlive()) {
      return;
    }
    log.warn(
      `[reattach] ${unit} still holds a frozen turn no run took (session ${session ?? "?"}, age ${Math.round((Date.now() - adoptedAt) / 1000)} s since the adoption scan); it stays frozen until a run of that session takes it source=pending-turn-watch`,
    );
  }, UNCLAIMED_TURN_WARN_MS);
  timer.unref?.();
}

export async function adoptLeftoverWorkers(
  pool: SessionWorkerPool,
  opts: ScanOptions = {},
): Promise<AdoptReport> {
  const run = opts.run ?? systemctlUser;
  const root = opts.root ?? workersRoot();
  const report: AdoptReport = { adopted: 0, pendingTurns: 0, removed: 0 };
  await stopOrphansOnPipes(run);
  let names: string[];
  try {
    names = fs.readdirSync(root);
    assertPrivateRoot(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return report; // no worker was ever left here
    }
    throw err;
  }
  const found: Array<{ dir: string; meta: WorkerMeta }> = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const meta = readWorkerMeta(dir);
    if (meta) {
      found.push({ dir, meta });
    } else if (ageMs(dir) > STRAY_DIR_MIN_AGE_MS && (await clearStray(name, dir, run))) {
      report.removed += 1;
    }
  }
  // A worker holding a frozen turn is adopted BEFORE any idle one. One session can leave two
  // workers (the pool key drifts between turns, and the old idle worker lingers until its reap),
  // and the dedup below keeps whichever comes first. Live 2026-09-30 05:50: in directory order the
  // idle duplicate came first and the worker holding the chat's turn was stopped as a leftover.
  found.sort((a, b) => Number(!a.meta.turn) - Number(!b.meta.turn));
  const deferred: string[] = [];
  for (const { dir, meta } of found) {
    let settled = false;
    try {
      settled = await settleLeftover(pool, dir, meta, run, report);
    } catch (err) {
      // FORK 2026-12-22: one unit's failure used to end the loop, and with it the only scan.
      log.warn(`[reattach] ${meta.unit}: ${String(err)}; its files stay for a later scan`);
    }
    if (!settled) {
      deferred.push(meta.unit);
    }
  }
  if (report.adopted > 0 || report.removed > 0 || deferred.length > 0) {
    log.info(
      `[reattach] adopted=${report.adopted} pendingTurns=${report.pendingTurns} removedDead=${report.removed} deferred=${deferred.length}`,
    );
  }
  return deferred.length > 0 ? { ...report, deferred } : report;
}

/**
 * FORK 2026-12-23 (bug-log `stop-does-not-reach-claude`): a gateway that was killed leaves its claudes on pipes at work. Nobody can
 * read them any more, and each would do the rest of its turn beside the one that recovery starts for the same conversation. The
 * name of the unit says which process started it. One on files waits for its next gateway, which need not be this process.
 */
async function stopOrphansOnPipes(run: UnitCommand): Promise<void> {
  const active = ["list-units", "--plain", "--no-legend", "--state=active"];
  const { stdout } = await run([...active, "tinkerclaw-worker-*.service"]);
  for (const line of stdout.split("\n")) {
    const [, unit, pid] = /^\s*(tinkerclaw-worker-(\d+)-\S+)\.service\s/.exec(line) ?? [];
    if (!unit || isRunning(Number(pid))) {
      continue;
    }
    const started = await run(["show", "--property=Environment", unit]);
    if (started.ok && !started.stdout.includes("TC_WORKER_DIR=")) {
      log.warn(
        `[reattach] stopping ${unit}: the gateway that read its output (pid ${pid}) is gone`,
      );
      await run(["stop", "--no-block", unit]);
    }
  }
}

/**
 * Remove a folder without a record. FORK 2026-12-22 (bug id start-without-a-record): its unit can run, from a gateway that
 * went while systemd-run worked. Nobody can use that claude, so it is stopped first. False: the folder stays.
 */
async function clearStray(name: string, dir: string, run: UnitCommand): Promise<boolean> {
  if (name.startsWith("tinkerclaw-worker-")) {
    const state = await readUnitState(name, run);
    if (!state || state.stopping) {
      return false; // not known, or not yet over: the next start looks again
    }
    if (state.active) {
      return stopLeftover(name, dir, !state.frozen, run);
    }
  }
  removeWorkerDir(dir);
  return true;
}

/** Adopt, stop or clear one leftover, counted in `report`. False: not settled, for a later scan. */
async function settleLeftover(
  pool: SessionWorkerPool,
  dir: string,
  meta: WorkerMeta,
  run: UnitCommand,
  report: AdoptReport,
): Promise<boolean> {
  if (ownedUnits().has(meta.unit)) {
    return true; // a worker of this very process (an in-process restart): it never stopped
  }
  const claim = claimOn(meta.owner);
  if (claim === "foreign" || (claim === "abandoned" && ageMs(dir) < ABANDONED_AFTER_MS)) {
    return true;
  }
  if (claim === "busy") {
    log.info(
      `[reattach] ${meta.unit} belongs to process ${meta.owner?.pid}, which still runs; not touched`,
    );
    return false; // a gateway on its way out lets go of it in a moment
  }
  const removed = (gone: boolean) => {
    report.removed += gone ? 1 : 0;
    return gone;
  };
  const state = await readUnitState(meta.unit, run);
  if (!state) {
    // FORK 2026-12-22: unknown is not dead. Its files are the only way back to a turn it may hold.
    log.warn(
      `[reattach] systemctl could not tell the state of ${meta.unit} (session ${meta.openclawSessionKey ?? "?"}); its files stay for a later scan`,
    );
    return false;
  }
  if (state.stopping) {
    return false; // still there for a moment: a later scan clears its files
  }
  // FORK 2026-12-22 (bug id stop-lost-at-restart): its gateway went before a stop was through, or the user has stopped the tab
  // since.
  const stopped =
    meta.toldToGo === true ||
    (meta.turn !== null && stoppedTabs.has(meta.openclawSessionKey ?? ""));
  // A turn reached this session before the scan did and spawned its own worker (the UI resends
  // what it held while the gateway was down). Two claudes on one CLI session is the one outcome
  // worse than a prompted resume, so the leftover goes; recovery then prompts, as before. Matched
  // by conversation as well as by pool key: the key is a hash of the system prompt's stable prefix,
  // and the live test of 2026-09-30 saw it change across the restart. FORK 2026-12-22: not by tab
  // key alone, which `/new` keeps: the worker of the conversation after it was stopped here.
  const replaced =
    pool.get(meta.sessionKey)?.isAlive() ||
    pool.liveWorkerFor(meta.openclawSessionKey, meta.openclawSessionId);
  if (!state.active) {
    // FORK 2026-12-22: it ended while no gateway ran. An answer it finished before that still goes to the run of its turn.
    const answered =
      meta.turn !== null &&
      claim === "ours" &&
      !stopped &&
      !replaced &&
      !isSubagentSessionKey(meta.openclawSessionKey) &&
      !isTurnOfJob(meta.openclawSessionKey, meta.turn) &&
      readTurnOutput(dir, meta.turn.startOffset) !== null;
    if (!answered) {
      removeWorkerDir(dir);
      return removed(true);
    }
    noteUnitGone(dir);
  }
  const cutSubagent = meta.turn !== null && isSubagentSessionKey(meta.openclawSessionKey);
  if (claim === "abandoned" || (stopped && !cutSubagent)) {
    // Not thawed for its end: the work the user has stopped would go on.
    log.info(
      `[reattach] stopping ${meta.unit}: ${stopped ? "it was told to end" : `its gateway (${meta.owner?.stateDir}) is gone`}`,
    );
    return removed(await stopLeftover(meta.unit, dir, !state.frozen, run));
  }
  if (replaced) {
    log.warn(
      `[reattach] ${meta.unit}: its session already has a live worker; stopping the leftover`,
    );
    const thawed = !state.frozen || (await thawUnit(meta.unit, run));
    return removed(await stopLeftover(meta.unit, dir, thawed, run));
  }
  if (cutSubagent || (meta.turn !== null && isTurnOfJob(meta.openclawSessionKey, meta.turn))) {
    return removed(await endCutTurn(meta, dir, state.frozen, run));
  }
  // Frozen between two turns: there is nothing to replay, so it is thawed before the pool may hand
  // it a prompt. FORK 2026-12-22: one that will not thaw cannot read that prompt; it is stopped,
  // and the next turn resumes the conversation from disk in a new worker.
  const idleFrozen = state.frozen && !meta.turn;
  if (idleFrozen && !(await thawUnit(meta.unit, run))) {
    log.warn(`[reattach] ${meta.unit}: idle and will not thaw; stopping it`);
    return removed(await stopLeftover(meta.unit, dir, false, run));
  }
  const worker = ClaudeCodeWorker.adopt(
    idleFrozen ? { ...meta, frozenAt: null } : meta,
    dir,
    state.frozen && !idleFrozen,
    run,
  );
  // FORK 2026-10-09 (effort per turn): the effort the last gateway applied to this process is not
  // recorded; the adopted worker starts as "nothing applied" (worker.ts wireChild), so its first
  // turn that names a level applies it on the live process, with no respawn.
  pool.adopt(worker, { model: meta.model, thinkLevel: meta.thinkLevel });
  report.adopted += 1;
  if (meta.turn) {
    report.pendingTurns += 1;
    if (meta.openclawSessionKey) {
      const tab = meta.openclawSessionKey;
      const { pending } = reattachState();
      const entry: ReattachEntry = {
        unit: meta.unit,
        state: "pending",
        ...(meta.model ? { runsOn: { provider: PROVIDER_ID, model: meta.model } } : {}),
      };
      pending.set(tab, entry);
      worker.on("exit", () => {
        // FORK 2026-12-22: nothing is held any more, so recovery must not ask the chat to go on with it.
        if (entry.state === "pending" && pending.get(tab) === entry) {
          pending.delete(tab);
        }
      });
    }
    log.info(
      `[reattach] adopted ${meta.unit} with a turn in flight (session ${meta.openclawSessionKey ?? "?"}, frozen=${state.frozen})`,
    );
    watchUnclaimedTurn(worker, meta.unit, meta.openclawSessionKey);
  } else {
    log.info(`[reattach] adopted idle ${meta.unit} (session ${meta.openclawSessionKey ?? "?"})`);
  }
  if (meta.toolsEndpoint) {
    await armFromResolver(); // so that the pool can tell at the first prompt whether this gateway still serves it
  }
  return true;
}

function ageMs(dir: string): number {
  try {
    return Date.now() - fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

// ── stop: the restart drain (src/infra/restart-drain.ts) ─────────────────────────────────────────

type DrainReport = { held: string[]; ended: string[]; unfinished: string[] };
type DrainParticipant = {
  drain(budgetMs: number): Promise<DrainReport>;
  release(): void | Promise<void>;
  outlives(sessionId: string): boolean;
};
type DrainState = { participants: Map<string, DrainParticipant>; active: boolean };

function drainState(): DrainState {
  const g = globalThis as Record<symbol, DrainState | undefined>;
  const key = Symbol.for("openclaw.restartDrain");
  let s = g[key];
  if (!s) {
    s = { participants: new Map(), active: false };
    g[key] = s;
  }
  return s;
}

export function createBridgeDrainParticipant(pool: () => SessionWorkerPool): DrainParticipant {
  return {
    async drain(budgetMs) {
      const report: DrainReport = { held: [], ended: [], unfinished: [] };
      await Promise.all(
        pool()
          .all()
          .map(async (worker) => {
            const verdict = await worker.holdAtBoundary(budgetMs);
            const id = worker.openclawSessionKey ?? worker.sessionKey;
            if (verdict === "held") {
              report.held.push(id);
            } else if (verdict === "ended") {
              report.ended.push(id);
            } else if (verdict === "unfinished" || verdict === "pipe") {
              // "pipe": a pipe-transport turn cannot be held; the stop cuts it (resumed by prompt).
              report.unfinished.push(id);
            }
          }),
      );
      log.info(
        `[restart-hold] held=${report.held.length} ended=${report.ended.length} unfinished=${report.unfinished.length}`,
      );
      return report;
    },
    async release() {
      await Promise.all(
        pool()
          .fileWorkers()
          .map((w) => w.releaseHold()),
      );
    },
    outlives: doesRunningTurnOutlive,
  };
}

export function registerBridgeDrainParticipant(pool: () => SessionWorkerPool): void {
  drainState().participants.set("cc-bridge", createBridgeDrainParticipant(pool));
}
