/**
 * FORK 2026-10-09 — wake a Tinker chat once the Claude usage limit that cut its turn has reset.
 *
 * Measured 2026-10-09: the five-hour window ran out at 19:37 and turns in Tinker chats ended with
 * "You've hit your session limit · resets 8:30pm (Europe/Madrid)". Nothing resumed them; the owner
 * restarted three chats by hand at 20:52, 22 minutes after the reset. The 2026-09-03 retry
 * (src/auto-reply/reply/rate-limit-retry.ts) never saw these turns: it hangs off the embedded
 * runner's "failed before reply" funnel, and this bridge ends a limit-hit turn as an ordinary
 * `done` message carrying the `__ERR_ENV__` envelope (stream.ts, the `is_error` arm), so nothing
 * failed as far as the runner knows. That arm is where this module is called from.
 *
 * What it does, all in code:
 *   - ONE pending wake per chat, persisted in `<state dir>/tinker-bridge/limit-resume.json`, so a
 *     second gateway on the same machine has its own. A newer limit error in the same chat
 *     replaces the older wake.
 *   - Fires at the stated reset + 2 minutes, through `chat.send` (the lane longjob and
 *     wake-on-finish use), as a blue agent bubble that names itself: LIMIT_RESUME_MESSAGE.
 *   - Skips when any prompt reached that chat after the error: the owner's, an agent's wake, a
 *     gateway `[System]` resume (read from the chat's transcript at fire time, so a chat Auto
 *     routing moved to another provider counts too). Wider than "the owner wrote" on purpose:
 *     master-worker's wake-on-finish re-sends its own wake after a limit reset (develop
 *     1a53f9fd49e), and a second "continue" on top of it would start a second turn. Nothing is
 *     lost by skipping: a later prompt whose turn hit the limit again armed a fresh wake. A chat
 *     that was cleared after the error is skipped too.
 *   - Survives a gateway restart: the record on disk is the one-shot, the timer is only the clock,
 *     and `gateway_start` re-arms every record. A wake whose moment passed while the gateway was
 *     down fires shortly after boot; one more than LIMIT_RESUME_STALE_MS overdue is dropped. An
 *     account-switch check counts from its reset (dueAt), not from its next look.
 *   - At most once: the record is removed before the send, so a crash mid-send loses a wake
 *     rather than doubling it.
 *
 * Measured 2026-10-09 over 30 days of gateway logs: 0 of 189 limit errors with a bare clock reset
 * were logged after their own stated reset, so reset + 2 minutes finds the window open.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isLongUsageWindow,
  modelLimitFamily,
  parseRateLimitReset,
  recordModelLimit,
  recordSupplyLimit,
} from "openclaw/plugin-sdk/fork-rate-limit-reset";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { loadSessionStore, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { askSeatKeeper, listSeats, liveLoginId } from "./claude-seats.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

/** How long after the stated reset the wake fires. */
export const LIMIT_RESUME_DELAY_MS = 2 * 60_000;
/** No Claude window is longer than a week; a reset further out than this is a misparse. */
export const LIMIT_RESUME_MAX_HORIZON_MS = 8 * 24 * 60 * 60_000;
/** A wake overdue by more than this at boot (laptop off, gateway down) is dropped, not sent. */
export const LIMIT_RESUME_STALE_MS = 6 * 60 * 60_000;
/** An overdue wake found at boot fires this long after the boot, not in the same millisecond. */
export const LIMIT_RESUME_BOOT_SETTLE_MS = 30_000;

/**
 * FORK 2026-11-13 — A LIMIT ON ONE MODEL IS A REROUTE, NOT A WAIT. The CLI's Fable-limit line (reset on Nov 19)
 * closes Fable for days and leaves Opus open on the same seat. Waiting for the reset left every tab dead for six
 * days; the turn is recorded in Thalamus's cooling store (the next auto turn skips that model) and the chat is
 * woken after REROUTE_DELAY_MS to carry on. At most one such wake per chat in REROUTE_GAP_MS: a tab pinned to the
 * spent model by hand would otherwise wake itself into the same wall every few seconds.
 *
 * FORK 2026-12-22 (bug id `second-model-limit-no-wake`): the gap counts from a wake that was SENT. It counted from the
 * error, so a prompt typed in the seconds before the wake that hit the same limit got none, and its text in the chat
 * then stopped the first one: the chat slept on.
 */
export const REROUTE_DELAY_MS = 8_000;
export const REROUTE_GAP_MS = 10 * 60_000;
export const rerouteMessage = (family: string): string =>
  `⟦AGENT:🔀 Rerouted⟧ The ${family[0].toUpperCase()}${family.slice(1)} limit stopped your last turn. Thalamus now skips that model until its reset; continue where you stopped on the best model still open.`;
/** Chat → when its last reroute wake was sent. */
const lastReroute = new Map<string, number>();

/**
 * FORK 2026-12-04 — A LIMIT ON ONE ACCOUNT IS A SWITCH, NOT A WAIT. One account hit its 5-hour cap and every chat
 * waited two hours for its reset while a second account had 98 % of its week free. The closest thing to what the chat
 * was doing is tried first:
 *   1. the same model on another account: the seat keeper is asked to look at once (claude-seats.ts askSeatKeeper),
 *      and every SEAT_SWITCH_CHECK_MS this checks whether the login left the account the WORKER WAS STARTED ON. A busy
 *      turn that ends after the switch still fails on the old account; comparing with the login at the error would
 *      compare the new account with itself;
 *   2. no account free after SEAT_SWITCH_TRIES checks, the reset more than SEAT_REROUTE_MIN_WAIT_MS away, and the chat
 *      on Auto: the best model of another supply, once per reset;
 *   3. a chat that stays on Claude (pinned by hand, or already rerouted for this reset) keeps checking up to
 *      SEAT_SWITCH_LONG_TRIES;
 *   4. else the plain reset wake, as before.
 * The limit is filed in Thalamus's store with its account, so a prompt typed before the move on Auto is routed round the
 * wall, and it stops counting with the move. The wake then waits until the gateway's own usage reading shows room: the
 * router reads that snapshot, and the old account's 100 % would send the chat away from the account just opened.
 *
 * FORK 2026-12-22 (bug-log `account-switch-wake-without-room`): only such a reading sends SEAT_SWITCH_MESSAGE. The
 * checks count again from the move, because the first reading after it is mostly still the old account's. When they run
 * out without room, the new account is as good as none, and the chat goes on with 2.
 */
export const SEAT_SWITCH_CHECK_MS = 20_000;
export const SEAT_SWITCH_TRIES = 12;
/**
 * FORK 2026-12-22: how long a chat that cannot be rerouted keeps looking, 12 minutes. The LLM vault chooses the
 * account now and reads each one's usage every 10 minutes; a limit hit right after a reading moved the login after the
 * 4 minutes above, and a chat pinned to its model then slept until the reset, days away for a weekly limit.
 */
export const SEAT_SWITCH_LONG_TRIES = 36;
export const SEAT_REROUTE_MIN_WAIT_MS = 20 * 60_000;
export const SEAT_SWITCH_MESSAGE =
  "⟦AGENT:🔀 Account switched⟧ One Claude account reached its usage limit and stopped your last turn. This machine now runs on another account with room; continue where you stopped.";
export const SEAT_REROUTE_MESSAGE =
  "⟦AGENT:🔀 Rerouted⟧ The Claude usage limit stopped your last turn and no other Claude account has room. Thalamus skips Claude until the reset; continue where you stopped on the best model still open.";
/** Chat → the reset it was already rerouted for: one reroute per reset, never a loop against a wall. */
const seatRerouted = new Map<string, number>();

export const LIMIT_RESUME_MESSAGE =
  "⟦AGENT:⏰ Limit reset⟧ The usage limit that stopped your last turn has reset; continue where you stopped.";

export type LimitResumeRecord = {
  sessionKey: string;
  /** When the limit error ended the turn, epoch ms. The skip check reads prompts after it. */
  errorAt: number;
  /** The reset the provider stated, epoch ms. */
  resetAt: number;
  /** resetAt + LIMIT_RESUME_DELAY_MS. */
  fireAt: number;
  /** The provider's own text, kept for the log. */
  raw: string;
  /** Set for a limit on one model: the family, and the wake carries on at once on another model. */
  reroute?: string;
  /**
   * Set while the seat keeper may still move the login: the account the failed turn ran on, and which check this is.
   * `movedAt`: when a check first saw the login moved, and `tries` began again; only a usage reading newer than that is
   * awaited.
   */
  seatSwitch?: { from: string; tries: number; movedAt?: number };
};

export type LimitResumeDeps = {
  send: (req: { sessionKey: string; message: string; idempotencyKey: string }) => Promise<void>;
  promptedSince: (sessionKey: string, sinceMs: number) => boolean;
  /** The account the CLI's login is on now (claude-seats.ts liveLoginId). */
  liveLogin: () => string | undefined;
  /** Ask the seat keeper to look now; false when the install has none (claude-seats.ts askSeatKeeper). */
  askKeeper: () => boolean;
  /** Whether a usage reading taken after `sinceMs` shows Claude with room. */
  claudeOpen: (sinceMs: number) => Promise<boolean>;
  /** Whether a person pinned this chat to its model. */
  pinned: (sessionKey: string) => Promise<boolean>;
};

/**
 * The loopback client every call here goes through, loaded on use. Its own function so that a test loads the real one:
 * until 2026-12-04 it came from `plugin-sdk/gateway-runtime`, which does not export it, and no wake was ever delivered
 * while every test passed with its own sender.
 */
export async function loadGatewayCall() {
  return (await import("openclaw/plugin-sdk/testing")).callGateway;
}

/**
 * True when the gateway's own reading of the account in use, taken after `sinceMs`, has both windows open. The call
 * waits up to 10 s for a new read and past that answers from the last snapshot, so an older reading is still the old
 * account's: ask again. No panel, or no reading at all = nothing to wait for.
 */
async function claudeOpenOnGateway(sinceMs: number): Promise<boolean> {
  try {
    const callGateway = await loadGatewayCall();
    const usage = await callGateway<{
      claude?: {
        fetchedAt?: string;
        limits?: Record<string, { utilization?: unknown } | undefined>;
      };
    }>({ method: "budget.usage", params: { forceRefresh: true }, timeoutMs: 30_000 });
    const reading = usage?.claude;
    if (Date.parse(reading?.fetchedAt ?? "") < sinceMs) {
      return false;
    }
    return !["five_hour", "seven_day"].some(
      (w) => Number(reading?.limits?.[w]?.utilization ?? 0) >= 100,
    );
  } catch {
    return true;
  }
}

async function handPicked(sessionKey: string): Promise<boolean> {
  const { isHandPicked } = await import("openclaw/plugin-sdk/fork-thalamus-runtime");
  return isHandPicked({}, sessionKey.split(":")[1], sessionKey);
}

const TINKER_CHAT_RE = /^agent:[^:]+:tinker:[^:]+$/;

/** A Tinker tab (`agent:<id>:tinker:<tab>`); subagents, Fractal turns and channels are not. */
export function isTinkerChatSessionKey(sessionKey: string | undefined): boolean {
  return typeof sessionKey === "string" && TINKER_CHAT_RE.test(sessionKey);
}

/**
 * The wake a turn-ending error asks for, or null. Pure: no clock read, no disk.
 * Null unless the chat is a Tinker tab, the text names a usage window (session, weekly, five-hour)
 * and a reset time, and that reset is inside the horizon.
 */
export function planLimitResume(params: {
  sessionKey: string | undefined;
  raw: string;
  now: number;
}): LimitResumeRecord | null {
  const { sessionKey, raw, now } = params;
  if (!sessionKey || !isTinkerChatSessionKey(sessionKey) || !isLongUsageWindow(raw)) {
    return null;
  }
  const resetAt = parseRateLimitReset(raw, now);
  if (resetAt === undefined || resetAt - now > LIMIT_RESUME_MAX_HORIZON_MS) {
    return null;
  }
  return {
    sessionKey,
    errorAt: now,
    resetAt,
    fireAt: Math.max(resetAt, now) + LIMIT_RESUME_DELAY_MS,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Did anything prompt the chat after the error
// ---------------------------------------------------------------------------

function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");
}

/**
 * True when the transcript holds a prompt (a user-role message with text) after `sinceMs`, whoever
 * sent it. Takes the transcript text so it tests without a disk.
 */
export function promptAfter(transcriptJsonl: string, sinceMs: number): boolean {
  for (const line of transcriptJsonl.split("\n")) {
    if (!line.includes('"user"')) {
      continue;
    }
    let record: { type?: unknown; timestamp?: unknown; message?: Record<string, unknown> };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const message = record.message;
    if (record.type !== "message" || !message || message.role !== "user") {
      continue;
    }
    const at =
      typeof message.timestamp === "number"
        ? message.timestamp
        : typeof record.timestamp === "string"
          ? Date.parse(record.timestamp)
          : Number.NaN;
    if (!(at > sinceMs)) {
      continue;
    }
    if (messageText(message.content).trim()) {
      return true;
    }
  }
  return false;
}

/**
 * FORK 2026-12-22 (bug id `limit-wake-after-clear`): true when the transcript began after `sinceMs`. A cleared chat
 * keeps its key and starts with an empty transcript, and the wake told that new conversation to continue the old one's
 * work. A compaction that moves the transcript to a new file names the old one in its header: the same conversation.
 */
function beganAfter(transcriptJsonl: string, sinceMs: number): boolean {
  try {
    const header = JSON.parse(transcriptJsonl.split("\n", 1)[0]) as {
      type?: unknown;
      timestamp?: unknown;
      parentSession?: unknown;
    } | null;
    return (
      header?.type === "session" &&
      !header.parentSession &&
      Date.parse(String(header.timestamp)) > sinceMs
    );
  } catch {
    return false;
  }
}

function chatOnDisk(sessionKey: string) {
  const storePath = resolveStorePath(undefined, { agentId: sessionKey.split(":")[1] });
  return { storePath, entry: loadSessionStore(storePath, { skipCache: true })[sessionKey] };
}

/** The chat's transcript on disk, read at fire time (the file rotates on reset and compaction). */
export async function promptedSinceOnDisk(sessionKey: string, sinceMs: number): Promise<boolean> {
  const { storePath, entry } = chatOnDisk(sessionKey);
  if (!entry) {
    return false;
  }
  const transcript =
    entry.sessionFile || path.join(path.dirname(storePath), `${entry.sessionId}.jsonl`);
  try {
    const text = fs.readFileSync(transcript, "utf8");
    return beganAfter(text, sinceMs) || promptAfter(text, sinceMs);
  } catch {
    // No transcript to read: nothing shows the chat moved on, and the wake is what was asked for.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const STORE_PATH_ENV = "OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME";

/**
 * FORK 2026-12-22 (bug id wakes-shared-by-gateways): in the state folder of this gateway. It was the user's home, and a second
 * gateway of that user (`--profile`) armed the first one's wakes too: whichever came first took the wake and sent it into a
 * chat of its own.
 */
function storePath(): string {
  return (
    process.env[STORE_PATH_ENV] ||
    path.join(resolveStateDir(), "tinker-bridge", "limit-resume.json")
  );
}

function isRecord(value: unknown): value is LimitResumeRecord {
  const r = value as Partial<LimitResumeRecord> | null;
  return (
    !!r &&
    typeof r.sessionKey === "string" &&
    isTinkerChatSessionKey(r.sessionKey) &&
    Number.isFinite(r.errorAt) &&
    Number.isFinite(r.resetAt) &&
    Number.isFinite(r.fireAt)
  );
}

/** None without a file, or with one that is no JSON. FORK 2026-12-22: throws when it cannot be opened now: that is not "none". */
export function readLimitResumes(file: string = storePath()): LimitResumeRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { wakes?: unknown };
    return Array.isArray(parsed?.wakes) ? parsed.wakes.filter(isRecord) : [];
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

/**
 * FORK 2026-12-23 (bug id wakes-shared-by-gateways): the wakes of this gateway's chats in the file that all gateways of the user
 * shared until 2026-12-22. One with a state folder of its own did not look there after the update, and those chats slept on. The
 * file stays as it is: a wake that was sent does not go twice, because its prompt stands in the chat (promptedSince).
 */
function wakesFromSharedFile(now: number): LimitResumeRecord[] {
  const shared = path.join(os.homedir(), ".openclaw", "tinker-bridge", "limit-resume.json");
  if (process.env[STORE_PATH_ENV] || shared === storePath()) {
    return [];
  }
  try {
    return readLimitResumes(shared).filter(
      (w) => now - dueAt(w) <= LIMIT_RESUME_STALE_MS && chatOnDisk(w.sessionKey).entry,
    );
  } catch {
    return []; // it must not cost this gateway its own wakes
  }
}

function writeLimitResumes(wakes: LimitResumeRecord[]): void {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, wakes }, null, 2)}\n`, "utf8");
  // Atomic swap: a half-written store would read as "no wakes" and drop one silently.
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

async function sendThroughGateway(req: {
  sessionKey: string;
  message: string;
  idempotencyKey: string;
}): Promise<void> {
  const callGateway = await loadGatewayCall();
  await callGateway({ method: "chat.send", params: req, timeoutMs: 30_000 });
}

let deps: Omit<LimitResumeDeps, "promptedSince"> & {
  promptedSince: (sessionKey: string, sinceMs: number) => boolean | Promise<boolean>;
} = {
  send: sendThroughGateway,
  promptedSince: promptedSinceOnDisk,
  liveLogin: liveLoginId,
  askKeeper: askSeatKeeper,
  claudeOpen: claudeOpenOnGateway,
  pinned: handPicked,
};

/** Tests replace any of the calls that leave this module; null restores all. */
export function setLimitResumeDeps(next: Partial<LimitResumeDeps> | null): void {
  deps = {
    send: next?.send ?? sendThroughGateway,
    promptedSince: next?.promptedSince ?? promptedSinceOnDisk,
    liveLogin: next?.liveLogin ?? liveLoginId,
    askKeeper: next?.askKeeper ?? askSeatKeeper,
    claudeOpen: next?.claudeOpen ?? claudeOpenOnGateway,
    pinned: next?.pinned ?? handPicked,
  };
}

/**
 * Store and arm one wake for its chat, replacing any other but that of a later error: the next look of an account
 * switch is stored after a wait, and the chat may have hit a newer limit meanwhile.
 */
function store(record: LimitResumeRecord): void {
  const wakes = readLimitResumes();
  if (wakes.some((w) => w.sessionKey === record.sessionKey && w.errorAt > record.errorAt)) {
    return;
  }
  writeLimitResumes([...wakes.filter((w) => w.sessionKey !== record.sessionKey), record]);
  arm(record.sessionKey, record.fireAt);
}

/**
 * FORK 2026-12-22 (bug-log `seat-switch-wake-dropped-overnight`): when a wake is due. The `fireAt` of an account-switch
 * check is only its next look, seconds away; the wake it stands for comes with the reset at the latest.
 */
function dueAt(record: LimitResumeRecord): number {
  return record.seatSwitch ? record.resetAt + LIMIT_RESUME_DELAY_MS : record.fireAt;
}

/**
 * One account-switch check. Returns the message to send now, or undefined when a later wake was stored instead.
 */
async function seatSwitchStep(record: LimitResumeRecord): Promise<string | undefined> {
  const seat = record.seatSwitch!;
  const { sessionKey } = record;
  const login = deps.liveLogin();
  const now = Date.now();
  if (now >= dueAt(record)) {
    // The limit has reset, so there is nothing left to look for: this is the plain wake.
    return LIMIT_RESUME_MESSAGE;
  }
  let { tries, movedAt } = seat;
  let nextCheckMs = SEAT_SWITCH_CHECK_MS;
  if (login !== undefined && login !== seat.from) {
    if (movedAt === undefined) {
      log.info(`[limit-resume] ${sessionKey}: the login moved to another account`);
      movedAt = now;
      tries = 1;
      nextCheckMs = REROUTE_DELAY_MS;
    }
    if (await deps.claudeOpen(movedAt)) {
      return SEAT_SWITCH_MESSAGE;
    }
  }
  const checkAgain = () =>
    store({
      ...record,
      fireAt: now + nextCheckMs,
      seatSwitch: { ...seat, ...(movedAt !== undefined ? { movedAt } : {}), tries: tries + 1 },
    });
  if (tries < SEAT_SWITCH_TRIES) {
    checkAgain();
    return undefined;
  }
  if (
    record.resetAt - now > SEAT_REROUTE_MIN_WAIT_MS &&
    seatRerouted.get(sessionKey) !== record.resetAt &&
    !(await deps.pinned(sessionKey))
  ) {
    log.info(`[limit-resume] ${sessionKey}: no account with room; on to another supply`);
    return SEAT_REROUTE_MESSAGE;
  }
  if (tries < SEAT_SWITCH_LONG_TRIES) {
    checkAgain();
    return undefined;
  }
  const { seatSwitch: _done, ...plain } = record;
  const fireAt = dueAt(record);
  store({ ...plain, fireAt });
  log.info(
    `[limit-resume] ${sessionKey}: no account with room; waiting for the reset, wake at ${new Date(fireAt).toISOString()}`,
  );
  return undefined;
}

const SEND_ATTEMPTS = 4;
const SEND_RETRY_MS = 15_000;
/** When a wake is tried again whose record could not be read, or not be taken out of the file (a full disk). */
const STORE_RETRY_MS = 60_000;

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function arm(sessionKey: string, atMs: number): void {
  const existing = timers.get(sessionKey);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(
    () => {
      timers.delete(sessionKey);
      // FORK 2026-12-22 (bug id wake-lost-on-a-full-disk): nobody caught this error, and the chat slept until the next restart.
      // Trying again sends nothing twice: a record that is still in the file has not been sent (fire).
      fire(sessionKey).catch((err: unknown) => {
        log.warn(`[limit-resume] ${sessionKey}: no wake yet, trying again: ${String(err)}`);
        if (!timers.has(sessionKey)) {
          arm(sessionKey, Date.now() + STORE_RETRY_MS);
        }
      });
    },
    Math.max(0, atMs - Date.now()),
  );
  timer.unref?.();
  timers.set(sessionKey, timer);
}

async function fire(sessionKey: string): Promise<void> {
  const record = readLimitResumes().find((w) => w.sessionKey === sessionKey);
  if (!record) {
    return;
  }
  /**
   * Out of the file before the send: at most once. A lost wake costs a "keep going"; a doubled one starts two turns in the
   * same chat. FORK 2026-12-22 (bug id wake-lost-on-a-full-disk): but not before an account-switch look, which takes seconds
   * and can fail to write down the next one.
   */
  const takeOut = () =>
    writeLimitResumes(
      readLimitResumes().filter((w) => w.sessionKey !== sessionKey || w.errorAt !== record.errorAt),
    );
  const movedOn = async (): Promise<boolean> => {
    if (!(await deps.promptedSince(sessionKey, record.errorAt))) {
      return false;
    }
    log.info(
      `[limit-resume] ${sessionKey}: a prompt reached the chat, or it was cleared, after the limit error; no wake`,
    );
    return true;
  };
  let message = record.reroute ? rerouteMessage(record.reroute) : LIMIT_RESUME_MESSAGE;
  if (record.seatSwitch) {
    // A check that throws ends nothing here: a wake is asked about again before it goes.
    if (await movedOn().catch(() => false)) {
      takeOut();
      return;
    }
    const step = await seatSwitchStep(record);
    if (step === undefined) {
      return; // the next look, or the plain wake, has replaced it in the file
    }
    message = step;
  }
  takeOut();
  if (message === SEAT_REROUTE_MESSAGE) {
    seatRerouted.set(sessionKey, record.resetAt);
  }
  const idempotencyKey = `limit-resume-${sessionKey}-${record.errorAt}`;
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt++) {
    try {
      // FORK 2026-12-22 (bug-log `limit-wake-after-the-chat-moved-on`): asked again before every attempt. The chat can
      // go on during the 15 seconds between two of them, or while an account-switch look waits for a usage reading.
      if (await movedOn()) {
        return;
      }
      if (record.reroute) {
        lastReroute.set(sessionKey, Date.now());
      }
      await deps.send({ sessionKey, message, idempotencyKey });
      log.info(
        `[limit-resume] ${sessionKey}: woke, ${/⟦AGENT:(.*?)⟧/u.exec(message)?.[1] ?? "wake"}; the limit resets ${new Date(record.resetAt).toISOString()} (attempt ${attempt})`,
      );
      return;
    } catch (err) {
      log.warn(
        `[limit-resume] ${sessionKey}: wake attempt ${attempt}/${SEND_ATTEMPTS} failed: ${String(err)}`,
      );
      if (attempt < SEND_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_MS));
      }
    }
  }
}

/**
 * Called when a bridge turn ends with an error. Arms one wake for the chat when the error is a
 * usage limit that names its reset; replaces the chat's pending wake if it has one. Never throws:
 * it sits on the error path of a turn.
 */
export function scheduleLimitResume(params: {
  sessionKey: string | undefined;
  raw: string;
  now?: number;
  /** The account the failed turn's worker was started on (worker-pool.ts loginOf). */
  login?: string;
}): LimitResumeRecord | null {
  try {
    const now = params.now ?? Date.now();
    const family = modelLimitFamily(params.raw);
    if (family) {
      return scheduleReroute(params.sessionKey, params.raw, family, now, params.login);
    }
    // An account-wide window (5-hour, weekly), whatever the session: a chat or a worker lane.
    const accountWide = isLongUsageWindow(params.raw);
    const live = accountWide ? deps.liveLogin() : undefined;
    const from = params.login ?? live;
    const moved = from !== undefined && live !== undefined && from !== live;
    const keeper = accountWide && !moved && deps.askKeeper();
    // With several bridge seats (claude-seats.ts) one seat's cap is not Claude's: the pool moves to the next seat itself.
    if (accountWide && listSeats().length <= 1) {
      const until = parseRateLimitReset(params.raw, now);
      recordSupplyLimit({
        provider: "claude-code",
        reason: "rate_limit",
        error: params.raw,
        ...(until !== undefined ? { untilMs: until } : {}),
        ...(from !== undefined ? { account: from } : {}),
        nowMs: now,
      });
      log.info(
        `[limit-resume] account-wide limit${moved ? " of the account used before the switch" : ""}: filed${keeper ? ", the seat keeper was asked to look now" : ""} (provider: ${params.raw})`,
      );
    }
    const reset = planLimitResume({
      sessionKey: params.sessionKey,
      raw: params.raw,
      now,
    });
    if (!reset) {
      return null;
    }
    const plan: LimitResumeRecord =
      from !== undefined && (keeper || moved) && now + SEAT_SWITCH_CHECK_MS < reset.fireAt
        ? {
            ...reset,
            fireAt: now + (moved ? REROUTE_DELAY_MS : SEAT_SWITCH_CHECK_MS),
            seatSwitch: { from, tries: 1 },
          }
        : reset;
    store(plan);
    log.info(
      `[limit-resume] ${plan.sessionKey}: ${plan.seatSwitch ? "account-switch check" : "wake"} armed for ${new Date(plan.fireAt).toISOString()} (provider: ${plan.raw})`,
    );
    return plan;
  } catch (err) {
    log.warn(`[limit-resume] could not arm a wake for ${params.sessionKey}: ${String(err)}`);
    return null;
  }
}

function scheduleReroute(
  sessionKey: string | undefined,
  raw: string,
  family: string,
  now: number,
  login?: string,
): LimitResumeRecord | null {
  const resetAt = parseRateLimitReset(raw, now);
  const cooled = recordModelLimit({
    raw,
    untilMs: resetAt,
    nowMs: now,
    ...(login ? { account: login } : {}),
  });
  log.info(
    `[limit-resume] ${family} limit: ${cooled ? `cooled ${cooled.key} until ${new Date(cooled.entry.until).toISOString()}` : "NOT cooled (no cooling store)"} (provider: ${raw})`,
  );
  if (!cooled || !sessionKey || !isTinkerChatSessionKey(sessionKey)) {
    return null;
  }
  const last = lastReroute.get(sessionKey);
  if (last !== undefined && now - last < REROUTE_GAP_MS) {
    log.info(
      `[limit-resume] ${sessionKey}: rerouted ${Math.round((now - last) / 1000)} s ago; no second wake`,
    );
    return null;
  }
  const plan: LimitResumeRecord = {
    sessionKey,
    errorAt: now,
    resetAt: cooled.entry.until,
    fireAt: now + REROUTE_DELAY_MS,
    raw,
    reroute: family,
  };
  const others = readLimitResumes().filter((w) => w.sessionKey !== sessionKey);
  writeLimitResumes([...others, plan]);
  arm(sessionKey, plan.fireAt);
  log.info(`[limit-resume] ${sessionKey}: reroute wake armed in ${REROUTE_DELAY_MS / 1000} s`);
  return plan;
}

/**
 * Re-arm every persisted wake. Called on `gateway_start`; returns how many were armed. A wake more
 * than LIMIT_RESUME_STALE_MS overdue is dropped: by then a person is back in charge of the chat.
 */
export function rearmLimitResumes(now: number = Date.now()): number {
  try {
    const own = readLimitResumes();
    const shared = wakesFromSharedFile(now).filter(
      (w) => !own.some((o) => o.sessionKey === w.sessionKey),
    );
    const wakes = [...own, ...shared];
    const live = wakes.filter((w) => now - dueAt(w) <= LIMIT_RESUME_STALE_MS);
    for (const dropped of wakes.filter((w) => !live.includes(w))) {
      log.warn(
        `[limit-resume] ${dropped.sessionKey}: wake for ${new Date(dueAt(dropped)).toISOString()} is stale; dropped`,
      );
    }
    if (shared.length > 0 || live.length !== wakes.length) {
      writeLimitResumes(live);
    }
    for (const w of live) {
      arm(w.sessionKey, Math.max(w.fireAt, now + LIMIT_RESUME_BOOT_SETTLE_MS));
    }
    if (live.length > 0) {
      log.info(`[limit-resume] re-armed ${live.length} pending wake(s) at boot`);
    }
    return live.length;
  } catch (err) {
    log.warn(`[limit-resume] re-arm at boot failed: ${String(err)}`);
    return 0;
  }
}

/** Test hook: clear the in-memory timers, as a gateway restart does. The store is left alone. */
export function __resetLimitResumeTimersForTest(): void {
  lastReroute.clear();
  seatRerouted.clear();
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
}
