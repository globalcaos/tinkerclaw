#!/usr/bin/env node
// wake-on-finish.mjs — watch a SLAVE session and, the moment its turn ends, inject a
// wake-up prompt into the MASTER session so the driving agent gets a fresh turn.
//
// This is the half of the converse loop that converse.mjs cannot do: converse.mjs waits
// INSIDE the caller's turn, so a 5-15 minute agent run either times out or burns the
// caller's whole turn watching a spinner. This script is launched DETACHED (systemd user
// unit — a bare background subprocess is reaped when the caller's turn ends) and outlives
// the turn that armed it.
//
// Usage:
//   node wake-on-finish.mjs --watch <slaveKey> --wake <masterKey> \
//        [--label "<name>"] [--brief] [--message "turn finished, continue"] \
//        [--max-chars 4000] [--timeout 3600] [--ready-file /tmp/x.ready] \
//        [--armed-at <epoch ms>] [--record <file.json>] \
//        [--no-turn-grace 600] [--queued-limit 1800]
//
//   --brief      send ONLY the short line, never the slave's reply text. Use when the
//                master must not read the slave's answer (it audits the artifact instead).
//   default      carry the slave's whole final message into the wake prompt.
//   --no-turn-grace  seconds the slave may stay idle, with nothing queued for it, before the master hears that no
//                turn is coming (exit 5). Two polls in a row must find it so.
//   --queued-limit   seconds a prompt the gateway accepted for the slave may wait for its turn before the master
//                hears of it, once (the record keeps that for a re-armed watcher); the watch goes on.
//                Both: a value that is no number above 0 is refused, and the default stands.
//
// The wake prompt is prefixed with `⟦AGENT:<label>⟧` so it lands in the master's tab as a
// blue agent bubble titled with the SLAVE's tab name — the human sees which agent woke
// whom. Label defaults to the slave tab's own cookiePhrase.
//
// Stop an armed watcher:  systemctl --user stop converse-wake-<slave-id>.service
//
// FORK 2026-12-11 (bug-log `ticket-wake-dies-with-its-process`): the duty "wake the master when this turn ends"
// lived only in this process, so a reboot or a crash lost it. The ticket tool now writes the duty on disk first
// (--record) and passes its own arm time (--armed-at); the same argv is started again by `openclaw-ticket.mjs
// rearm` when the unit is gone. --armed-at is the transcript line: a reply written after it proves the watched
// turn ran even if no watcher was alive to see it (owed, sent once); a reply before it is an older turn, never a
// finish. The timeout counts from it too, so a re-armed watcher does not start a fresh 6 h.
// Exit codes (the record follows them, so a kill and a done duty cannot be confused):
//   0  the wake was delivered (the gateway acked the send)      record deleted
//   4  the watcher's own --timeout ran out (its wake was tried)  record deleted
//   5  no turn of the slave ran and nothing was queued for it: the master was told   record deleted
//   3  the wake was not delivered (the gateway never acked it)   record kept: a re-arm owes it
//   2  bad usage or no token                                     record kept
//   killed by a signal (unit stopped, machine stopped)           record kept
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
const require = createRequire(
  process.env.OPENCLAW_WS_REQUIRE_BASE ?? path.join(os.homedir(), "src/tinkerclaw/package.json"),
);
const { WebSocket } = require("ws");

const arg = (n) => {
  const i = process.argv.indexOf("--" + n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const has = (n) => process.argv.includes("--" + n);
const SLAVE = arg("watch");
const MASTER = arg("wake");
const BRIEF = has("brief");
const SHORT = arg("message") ?? "turn finished, continue";
// 2026-12-06 (report open): a ticket's message has several lines, the last one a `⟦FROM⟧ <key>` or `⟦TASK⟧ …`
// line the page reads whole. A sentence added after it gets its own line, or the key line no longer reads.
const SHORT_THEN = SHORT.includes("\n") ? `${SHORT}\n` : `${SHORT} `;
const MAX_CHARS = Number(arg("max-chars") ?? 4000);
const TIMEOUT_MS = Number(arg("timeout") ?? 3600) * 1000;
const READY_FILE = arg("ready-file");
let LABEL = arg("label");
if (!SLAVE || !MASTER) {
  console.error("wake-on-finish: --watch <slaveKey> --wake <masterKey> required");
  process.exit(2);
}
// The arm time, from the ticket tool when it armed us (the same across re-arms), else now.
const ARMED_AT_ARG = Number(arg("armed-at"));
const ARMED_AT = Number.isFinite(ARMED_AT_ARG) && ARMED_AT_ARG > 0 ? ARMED_AT_ARG : Date.now();
const RECORD = arg("record");
// 2026-12-24 (bug-log `wake-armed-with-no-turn`): a script armed a watcher on an idle ticket and took that for sending
// its message. No turn was coming, and the master heard of it only from the 6 h timeout.
const NO_TURN_GRACE_MS = secondsArg("no-turn-grace", 600);
const QUEUED_LIMIT_MS = secondsArg("queued-limit", 1800);
/** Both count from here, not from the arm: a watcher started again gives the restarted gateway time to resume. */
const STARTED_AT = Date.now();
const EXIT_DELIVERED = 0;
const EXIT_UNDELIVERED = 3;
const EXIT_TIMED_OUT = 4;
const EXIT_NO_TURN = 5;
/** A flag in seconds, as ms. NaN would pass every deadline at once, so what is no number above 0 is refused. */
function secondsArg(name, byDefault) {
  const given = arg(name);
  const seconds = given === undefined ? byDefault : Number(given);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  console.error(
    `wake-on-finish: --${name} ${JSON.stringify(given)} is no number of seconds above 0: using ${byDefault}`,
  );
  return byDefault * 1000;
}
/** The duty is done: drop its record so no re-arm starts this watcher again. */
function settleRecord(why) {
  if (!RECORD) return;
  try {
    fs.rmSync(RECORD, { force: true });
    console.error(`wake record removed (${why})`);
  } catch (err) {
    console.error(`wake record not removed (${why}): ${err?.message ?? err}`);
  }
}
/** The record as it is on disk; null when there is none, or none that reads. */
function readRecord() {
  try {
    return RECORD ? JSON.parse(fs.readFileSync(RECORD, "utf8")) : null;
  } catch {
    return null;
  }
}
/** Keep in the record which waiting prompt the master was told of, for a watcher that is armed again from it. */
function recordQueuedTold({ key, acceptedAt }) {
  const record = readRecord();
  if (!record) return; // the duty was dropped: a write would bring it back
  const tmp = `${RECORD}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ ...record, queuedTold: { key, acceptedAt } }, null, 2));
    fs.renameSync(tmp, RECORD);
  } catch (err) {
    console.error(`the queued notice is not in the wake record: ${err?.message ?? err}`);
  }
}
let timedOut = false;
let noTurn = false;

const WS_URL = (process.env.OPENCLAW_GATEWAY_URL ?? "http://127.0.0.1:18789").replace(
  /^http/,
  "ws",
);
function resolveToken() {
  if (process.env.OPENCLAW_GATEWAY_TOKEN) return process.env.OPENCLAW_GATEWAY_TOKEN;
  try {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), ".openclaw", "openclaw.json"), "utf8"),
    );
    return (
      resolveConfigRef(cfg?.gateway?.auth?.token ?? cfg?.gateway?.controlUi?.auth?.token) ?? null
    );
  } catch {
    return null;
  }
}
const TOKEN = resolveToken();
if (!TOKEN) {
  console.error("wake-on-finish: no gateway token");
  process.exit(2);
}

const pending = new Map();
const uuid = () => "wof-" + Math.random().toString(36).slice(2, 12) + "-" + Date.now();
// 2026-09-30: a gateway restart closed the socket at ~09:16 while the J19 build's worker was mid-phase; the
// watcher exited 1 and its 10:03 finish woke nobody for 4.5 h. Restarts are routine now (gateway-restart,
// tinker-rebuild), so a closed socket means "reconnect and re-check", never "give up".
let ws = null;
let pollTimer = null;
let reconnectDelay = 1000;
function req(method, params) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN)
      return reject(new Error("gateway socket not open"));
    const id = uuid();
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ type: "req", id, method, params }));
  });
}
const msgText = (m) => {
  if (!m) return "";
  if (typeof m.text === "string") return m.text;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content))
    return m.content.map((b) => (typeof b === "string" ? b : (b?.text ?? ""))).join("");
  return "";
};

// 2026-10-09: the Claude five-hour window ran out at ~19:30 (reset 20:30). The worker's turn and both wakes
// of the master (19:38 restart notice, 19:40 this watcher) were answered with a rate_limit envelope, the
// watcher reported "slave done", and nothing woke anyone after the reset: the owner nudged at 20:53. A limit
// reply is not a finished turn, and a wake that lands on a limit is not delivered.
const LIMIT_RE = /__ERR_ENV__:\{[\s\S]*?"category":"rate_limit"/;
/** When a limit reply allows the next try (its "resets at 8:30pm", plus a minute), or null if it is no limit. */
function limitRetryAt(text, now = Date.now()) {
  if (!text || !LIMIT_RE.test(text)) return null;
  const m = /resets at (\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text);
  if (!m) return now + 15 * 60_000;
  const d = new Date(now);
  d.setHours((Number(m[1]) % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0), Number(m[2] ?? 0), 0, 0);
  const t = d.getTime() <= now ? d.getTime() + 24 * 3600_000 : d.getTime();
  return t + 60_000;
}
// 2026-12-21: a worker's turn ended on a login renewal ("OAuth token revoked") and its master read "turn finished,
// continue". Any error envelope means the turn was cut, so the wake says that. The first line is the one
// the page knows (tinker-ui/src/wake-task.ts CUT_LINE).
const CUT_LINE = "turn cut, not finished";
/**
 * What cut the turn, in the envelope's words, or null when the reply is an answer. The envelope can follow what the turn
 * had already written. A turn a person stopped, or one that paused on purpose ("interrupted"), is not work to restart.
 */
function cutBy(text) {
  const at = text?.lastIndexOf("__ERR_ENV__:{") ?? -1;
  if (at < 0) return null;
  try {
    const env = JSON.parse(text.slice(at + "__ERR_ENV__:".length));
    return env.category === "interrupted"
      ? null
      : env.headline || "an error from the model's provider";
  } catch {
    return at === 0 ? "an error from the model's provider" : null; // not JSON to the end: a reply that quotes one
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const MASTER_CHECK_MS = Number(process.env.WOF_MASTER_CHECK_MS ?? 10_000);
const MAX_LIMIT_RETRIES = 6;
/** Tests only: the pause between two tries of the wake's send. */
const SEND_RETRY_MS = Number(process.env.WOF_SEND_RETRY_MS ?? 10_000);
/** Tests only: wait this long instead of until the reset. */
const LIMIT_WAIT_MS = process.env.WOF_LIMIT_WAIT_MS ? Number(process.env.WOF_LIMIT_WAIT_MS) : null;
const waitUntil = (at) => sleep(LIMIT_WAIT_MS ?? at - Date.now());

let done = false;
let watchingMaster = false; // after the wake: keep the socket alive while the master's answer is checked
async function wake(body, why, keySuffix = "") {
  if (done) return;
  done = true;
  const label = LABEL || "Agent";
  await deliver(`⟦AGENT:${label}⟧ ` + body, why, 0, keySuffix);
}
/** One message into the master's chat, tried 6 times. -> true once the gateway took it. */
async function sendToMaster(message, keySuffix, why) {
  for (let i = 0; i < 6; i++) {
    try {
      const body = {
        key: MASTER,
        message,
        idempotencyKey: `wake-${SLAVE}-${ARMED_AT}${keySuffix}`,
      };
      try {
        // 2026-10-15: the slave speaks to its master; the gateway checks the chain (bible §5.8AG).
        await req("sessions.send", { ...body, fromSessionKey: SLAVE });
      } catch (err) {
        // A gateway older than the contract rejects the unknown field: send without it.
        if (!/additional propert|unexpected property/i.test(String(err?.message ?? err))) throw err;
        await req("sessions.send", body);
      }
      console.error(`woke ${MASTER} (${why})`);
      return true;
    } catch (err) {
      console.error("wake failed:", err?.message ?? err);
      await sleep(SEND_RETRY_MS);
    }
  }
  return false;
}
// keySuffix: a notice that is not the final wake keeps its own idempotency key, so a lost ack on it can
// never make the gateway drop the real final wake as a duplicate (round-2 review, 2026-12-24).
async function deliver(message, why, tries, keySuffix = "") {
  watchingMaster = true;
  const sentAt = Date.now();
  const acked = await sendToMaster(message, `${keySuffix}${tries ? `-r${tries}` : ""}`, why);
  if (timedOut) {
    settleRecord("timeout");
  } else if (acked) {
    settleRecord("delivered");
  } else if (!tries) {
    // The gateway never took the wake (gone, refusing): the duty stays on disk for a re-arm.
    console.error(`wake not delivered (${why}) — the record stays for a re-arm`);
    watchingMaster = false;
    try {
      ws.close();
    } catch {}
    process.exit(EXIT_UNDELIVERED);
  }
  // Read the master's answer: a usage-limit envelope means the wake was not received.
  for (let i = 0; i < 15; i++) {
    await sleep(MASTER_CHECK_MS);
    let tail = null;
    try {
      tail = ((await req("chat.history", { sessionKey: MASTER, limit: 1 }))?.messages ?? []).at(-1);
    } catch {
      continue;
    }
    if (!tail || (tail.timestamp ?? 0) <= sentAt || tail.role !== "assistant") continue;
    const at = limitRetryAt(msgText(tail));
    if (at && tries < MAX_LIMIT_RETRIES) {
      console.error(
        `the master answered with a usage limit — waking it again at ${new Date(at).toTimeString().slice(0, 5)}`,
      );
      await waitUntil(at);
      const note = "\n(sent again: the first wake was refused by the Claude usage limit)";
      return deliver(
        message.endsWith(note) ? message : message + note,
        `retry ${tries + 1} after a limit`,
        tries + 1,
        keySuffix,
      );
    }
    break;
  }
  watchingMaster = false;
  try {
    ws.close();
  } catch {}
  process.exit(timedOut ? EXIT_TIMED_OUT : noTurn ? EXIT_NO_TURN : EXIT_DELIVERED);
}

// A `final` chat event is NOT the end of the turn. An agent run emits a `final` for every
// assistant message segment (text before a tool call, then more tools, then the next text), so
// the first terminal event woke the master 12 s into a 10-minute Grok run (2026-09-23 06:24).
// The ground truth is the gateway's own run state: wake only once sessions.list reports the
// slave as no longer `running`, AND only after it has been seen running since we armed (so a
// slave that has not picked the turn up yet does not look "finished"). Terminal events just
// record the latest reply text and trigger an early check.
const isTerminal = (ev) =>
  ev?.state === "final" || ev?.state === "error" || ev?.state === "aborted";
let sawRunning = false;
let emptyGraceUsed = false;
let graceUntil = 0;
const EMPTY_GRACE_MS = 45_000;
// 2026-12-06: a prompt queued behind the running turn starts about one second after that turn ends. The 10 s
// poll fell into that second: the master was woken for the first of three queued turns, the watch ended, and
// the last turn (a brief sent while the chat was busy) finished with no watcher. So a finish is confirmed
// once more after a short settle; a chat that runs again by then still has work queued. WOF_SETTLE_MS=0 is
// the old behaviour.
const SETTLE_MS = Number(process.env.WOF_SETTLE_MS ?? 8000);
let settleTimer = null; // a finish was seen and waits for its confirmation
let settleDue = false; // the settle time has passed: the next check may wake
const stillWorking = (what) => {
  if (!settleTimer && !settleDue) return;
  clearTimeout(settleTimer);
  settleTimer = null;
  settleDue = false;
  console.error(`${what} — still watching`);
};
let lastReply = "";
let lastState = "";
// 2026-12-08: ask for ONE row. `sessions.list {}` built every row of the store (190 rows, 214 KB, 250-450 ms on
// the gateway's single thread) to read one; 14 watchers polling it made it the gateway's biggest load (bug
// `wake-watchers-list-every-session`). `search` with the full key filters before the rows are built (<50 ms) and
// returns the same row. Search is a substring match, so the exact-key find below stays.
/** null: the gateway answered and lists no such chat. Throws when it did not answer with a list. */
async function slaveRow() {
  const list = await req("sessions.list", { search: SLAVE });
  if (!Array.isArray(list?.sessions)) throw new Error("sessions.list answered with no list");
  return list.sessions.find((x) => x?.key === SLAVE) ?? null;
}
// 2026-09-29 (J11 round 14): the gateway reported an openai-codex slave `done` (run.live false,
// 47 s) while its transcript kept growing with tool calls for minutes, and the watcher woke the
// master on an empty finish. The transcript is the ground truth: a last entry that is a tool
// result, or an assistant turn that stopped to call tools, means the slave is still working.
/** null: the chat has no row; undefined: the gateway did not answer. */
async function lastTranscriptEntry() {
  try {
    const h = await req("chat.history", { sessionKey: SLAVE, limit: 1 });
    return (h?.messages ?? []).at(-1) ?? null;
  } catch {
    return undefined;
  }
}
const textOnly = (m) =>
  Array.isArray(m?.content)
    ? m.content
        .filter((b) => b?.type === "text")
        .map((b) => b.text ?? "")
        .join("")
    : msgText(m);
/**
 * 2026-12-24 (bug-log `silent-tail-settled-answered`): a turn can run tools and then end on the silent token alone.
 * chat.history does not show that token, so its last row is the sentence before the tools and reads as the answer. The
 * gateway's prompt ledger knows. -> how many tools the watched turn ran before it went silent; null when it spoke, or
 * when the gateway cannot say (an older one).
 */
async function silentAfterTools() {
  try {
    const ends = (await req("promptLedger.status", {}))?.silentEnds ?? [];
    return ends.find((e) => e?.sessionKey === SLAVE && e.at > ARMED_AT)?.tools ?? null;
  } catch {
    return null;
  }
}
// The ticket's own key and task lines, for a wake that is not about a finished turn.
const MARK_LINES = SHORT.split("\n").filter((l) => /^⟦(?:FROM|TASK)⟧/.test(l));
/** Local time, "YYYY-MM-DD HH:MM": a watch can start on one day and speak on the next. */
function stamp(ms) {
  const d = new Date(ms);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** The prompts of the slave that the gateway's ledger still owes an answer, oldest first; null when it cannot say. */
async function owedPrompts() {
  try {
    const open = (await req("promptLedger.status", {}))?.open;
    return Array.isArray(open) ? open.filter((e) => e?.sessionKey === SLAVE) : null;
  } catch {
    return null;
  }
}
const toldBefore = readRecord()?.queuedTold ?? null; // by the watcher this one replaces
let turnSeen = false; // only for the check below: whether a turn FINISHED is decided by sawRunning
let lastHeld = toldBefore; // the prompt last seen waiting for its turn
let queuedTold = toldBefore !== null;
let emptyPolls = 0; // in a row: idle, and nothing queued
/**
 * All that waits for the slave: `owed`, then what only a holder in memory has (the ledger leaves out sub-agents, temp chats
 * and cron). The first of them is kept in lastHeld.
 */
function heldPrompts(owed, row) {
  const inMemory = (row?.pendingPrompts ?? []).filter((p) => !owed.some((e) => e.key === p.key));
  const held = [...owed, ...inMemory.map((p) => ({ ...p, acceptedAt: p.since }))];
  lastHeld = held[0] ?? lastHeld;
  return held;
}
/** Whether the master is to hear of `held` by now: that its first prompt still waits, or that there is none. */
function isDue([first]) {
  if (!first) return Date.now() - STARTED_AT >= NO_TURN_GRACE_MS;
  return !queuedTold && Date.now() - Math.max(first.acceptedAt, STARTED_AT) >= QUEUED_LIMIT_MS;
}
/**
 * Whether the slave shows no turn since the arm, neither in these two reads nor before them. What does show one is kept:
 * turnSeen, and sawRunning for a turn that runs now. A read the gateway did not answer (undefined) is no proof.
 */
function showsNoTurn(row, tail) {
  const isTurnRow = ["user", "assistant", "toolResult"].includes(tail?.role);
  const rowAt = isTurnRow ? (tail.timestamp ?? 0) : 0;
  const lastAt = Math.max(row?.startedAt ?? 0, row?.endedAt ?? 0, rowAt);
  if (row?.status === "running") sawRunning = true;
  if (sawRunning || row?.run?.live === true || lastAt > ARMED_AT) turnSeen = true;
  return !turnSeen && row !== undefined && tail !== undefined;
}
/** Why no turn is coming, for the master. `row`: the slave's, null when the gateway lists no such chat. */
function noTurnReason(row) {
  if (lastHeld)
    return `no turn ran and nothing is queued for it any more: prompt ${lastHeld.key}, accepted ${stamp(lastHeld.acceptedAt)}, left the queue without a turn (stopped, dropped or failed)`;
  if (row === null)
    return "no turn ran and nothing is queued for it: the gateway lists no such chat (a wrong key, or a chat that was deleted or never started)";
  return "no turn ran and nothing is queued for it: the wake was armed outside a turn, so the message it was meant to carry was never sent";
}
/**
 * The slave is idle and no turn of it was seen yet. Nothing queued for it after the grace, twice in a row: no turn is
 * coming, so the master is told now and the watch ends. A prompt that waits past the limit: the master is told once and
 * the watch goes on. What the gateway did not answer is never read as idle: the next poll asks again.
 */
async function checkNoTurn(row, tail, isPoll) {
  const emptyBefore = emptyPolls;
  emptyPolls = 0;
  if (!showsNoTurn(row, tail)) return;
  if (Date.now() - STARTED_AT < Math.min(NO_TURN_GRACE_MS, QUEUED_LIMIT_MS)) return;
  const owed = await owedPrompts();
  if (owed === null || !isDue(heldPrompts(owed, row))) return;
  // The ledger can answer late: the queued turn may have started since the reads above, or even ended, and "nothing is
  // queued" is then the sign of a turn that ran. So the chat is read again, and only what it shows now is told. Events and
  // the timeout came in meanwhile too (sawRunning, done).
  const rowNow = await slaveRow().catch(() => undefined);
  const tailNow = await lastTranscriptEntry();
  if (done || !showsNoTurn(rowNow, tailNow)) return;
  const held = heldPrompts(owed, rowNow);
  if (!isDue(held)) return;
  const [first] = held;
  if (first) {
    const state = `${first.state}${first.lastError ? ` (${first.lastError})` : ""}`;
    const next = first.nextTryAt ? `, next try ${stamp(first.nextTryAt)}` : "";
    const place = held.length > 1 ? `, first of ${held.length} for this chat` : "";
    const text = `${SLAVE}: accepted, no turn yet after ${Math.round((Date.now() - first.acceptedAt) / 60_000)} min: prompt ${first.key}, accepted ${stamp(first.acceptedAt)}, is ${state}${next}${place}. Still watching: you are woken when a turn of it ends`;
    queuedTold = await sendToMaster(
      [`⟦AGENT:${LABEL || "Agent"}⟧ ${text}`, ...MARK_LINES].join("\n"),
      "-queued",
      "a prompt waits for its turn",
    );
    if (queuedTold) recordQueuedTold(first);
    return;
  }
  if (!isPoll) return; // a check between two polls is no second look
  emptyPolls = emptyBefore + 1;
  if (emptyPolls < 2) return;
  noTurn = true;
  return wake(
    [`${SLAVE}, armed ${stamp(ARMED_AT)}: ${noTurnReason(rowNow)}`, ...MARK_LINES].join("\n"),
    "no turn, nothing queued",
    "-no-turn",
  );
}
let busyLogged = false;
let checking = false;
async function checkDone(why) {
  if (done || checking) return;
  checking = true;
  try {
    const row = await slaveRow().catch(() => undefined); // undefined: no answer; null: no such chat
    const st = row?.status ?? null;
    if (st === "running") {
      sawRunning = true;
      stillWorking("running again after a finish (a queued turn started)");
      return;
    }
    const tail = await lastTranscriptEntry();
    if (tail && (tail.timestamp ?? 0) > ARMED_AT) {
      // A reply written since we armed proves the slave ran, even if every event of its run fell
      // inside a gateway outage and we never saw it running.
      if (tail.role === "assistant" || tail.role === "toolResult") sawRunning = true;
      // A turn that ended silent shows a tool step as its last row too, and it is over.
      if (
        (tail.role === "toolResult" || tail.stopReason === "toolUse") &&
        (await silentAfterTools()) === null
      ) {
        sawRunning = true;
        stillWorking("mid-tool-loop again after a finish");
        if (!busyLogged)
          console.error(`status ${st} but the transcript is mid-tool-loop — still watching`);
        busyLogged = true;
        return;
      }
      if (tail.role === "assistant") {
        const t = textOnly(tail).trim();
        if (t) lastReply = t;
      }
    }
    if (!sawRunning) return await checkNoTurn(row, tail, why === "poll");
    if (st == null) return;
    if (Date.now() < graceUntil) return; // inside the empty-finish grace: the 10 s poll must not wake
    if (SETTLE_MS > 0 && !settleDue) {
      if (!settleTimer) {
        console.error(
          `finish seen (${why}) — confirming in ${SETTLE_MS / 1000}s that no queued turn starts`,
        );
        settleTimer = setTimeout(() => {
          settleTimer = null;
          settleDue = true;
          checkDone(`${why}, settled`);
        }, SETTLE_MS);
      }
      return;
    }
    const tools = await silentAfterTools();
    if (tools !== null)
      return wake(
        `${SHORT_THEN}— but the turn ended silent after ${tools} tool${tools === 1 ? "" : "s"}: it wrote no text after its last tool. Its last text in the chat is from before that tool and may be only narration. Check what it did, or ask it for the result.`,
        `slave ended silent after ${tools} tool(s) (${why})`,
      );
    // 2026-09-25 (seen twice, rounds 3 and 9 of the KPI loop): a run can end with an EMPTY
    // final ~15 s after the send, the gateway then re-delivers the same prompt and the real
    // run starts. Waking on that empty finish hands the master nothing. So an empty finish
    // gets ONE grace re-check; if the slave is running again by then, keep watching.
    if (!lastReply && !BRIEF && !emptyGraceUsed) {
      emptyGraceUsed = true;
      graceUntil = Date.now() + EMPTY_GRACE_MS - 1000;
      console.error(
        `empty finish (${why}) — re-checking in ${EMPTY_GRACE_MS / 1000}s before waking`,
      );
      setTimeout(() => checkDone("empty-finish grace"), EMPTY_GRACE_MS);
      return;
    }
    // The worker's run ended on a usage limit: the master shares the account, so a wake now would hit the
    // same wall. Wake it once the window resets, and say why.
    const limitAt = limitRetryAt(lastReply);
    if (limitAt) {
      done = true;
      watchingMaster = true; // keep reconnecting through the wait
      console.error(
        `the watched turn ended on a usage limit — waking the master at ${new Date(limitAt).toTimeString().slice(0, 5)}`,
      );
      await waitUntil(limitAt);
      const label = LABEL || "Agent";
      return deliver(
        `⟦AGENT:${label}⟧ ${SHORT_THEN}— but the watched turn was cut by the Claude usage limit, which has now reset. Read its transcript and send the turn again.`,
        `slave hit a limit (${why})`,
        0,
      );
    }
    const cut = cutBy(lastReply);
    if (cut) {
      const head = SHORT.replace(/^turn finished, continue/, CUT_LINE);
      return wake(
        `${head}${head.includes("\n") ? "\n" : " "}— ${cut}. The work of that turn is not done: tell the watched session to continue where it stopped.`,
        `slave cut by an error (${why})`,
      );
    }
    if (!lastReply && !BRIEF)
      return wake(
        `${SHORT_THEN}— but the run ended with NO reply (a usage limit, a lost send or a restart). Read the watched session's transcript before reviewing.`,
        `slave ${st} with no reply (${why})`,
      );
    if (BRIEF || !lastReply) return wake(SHORT, `slave ${st} (${why})`);
    wake(
      `${SHORT}\n\n--- reply from the watched session ---\n${lastReply.slice(0, MAX_CHARS)}${
        lastReply.length > MAX_CHARS ? "\n… (truncated)" : ""
      }\n--- end of reply ---`,
      `slave ${st} (${why})`,
    );
  } finally {
    checking = false;
  }
}
function onChat(ev) {
  if (done || !ev || typeof ev.runId !== "string") return;
  if (ev.runId.startsWith("inject-user-")) return; // the echo of the prompt we injected
  // Another chat's event: every watcher gets them all, so it is dropped before anything is logged (2026-12-08:
  // the restart line below was written for other chats' events, a dozen lines a minute per watcher).
  const key = ev.sessionKey ?? ev.key;
  if (key && key !== SLAVE) return;
  // A gateway restart resumes the worker under runId "restart:<stamp>:<key>"; its empty final is not the turn end.
  // 2026-10-09 19:38 that final woke the master and ended the watch; the real end at 20:53 woke nobody.
  if (ev.runId.startsWith("restart:")) {
    console.error(`ignoring restart resume final runId=${ev.runId}`);
    return;
  }
  sawRunning = true; // any non-echo event from the slave means its run has started
  if (!isTerminal(ev)) return;
  const text = msgText(ev.message).trim();
  if (text) lastReply = text;
  lastState = ev.state;
  console.error(`terminal ${ev.state} runId=${ev.runId} — confirming with sessions.list`);
  setTimeout(() => checkDone(`after ${lastState}`), 3000);
}

function connect() {
  const sock = new WebSocket(WS_URL, {
    headers: { Origin: "http://127.0.0.1:18790", Authorization: `Bearer ${TOKEN}` },
  });
  ws = sock;
  sock.on("message", async (buf) => {
    let f;
    try {
      f = JSON.parse(buf.toString());
    } catch {
      return;
    }
    if (f.type === "event" && f.event === "chat") return onChat(f.payload);
    if (f.type === "event" && f.event === "connect.challenge") {
      req("connect", {
        minProtocol: 3,
        maxProtocol: 3,
        client: {
          id: "webchat-ui",
          displayName: "wake-on-finish",
          version: "0.1",
          platform: "cli",
          mode: "webchat",
        },
        role: "operator",
        scopes: ["operator.admin"],
        caps: [],
        auth: { token: TOKEN },
      })
        .then(async () => {
          if (!LABEL) {
            try {
              const s = await slaveRow();
              const n = s?.cookiePhrase ?? s?.title ?? "";
              LABEL = typeof n === "string" && n.trim() ? n.trim().slice(0, 60) : "Agent";
            } catch {
              LABEL = "Agent";
            }
          }
          reconnectDelay = 1000;
          if (pollTimer) {
            // A reconnect: the slave may have finished while the gateway was down.
            console.error("reconnected — re-checking the watched session");
            checkDone("reconnect");
            return;
          }
          if (READY_FILE) {
            try {
              fs.writeFileSync(READY_FILE, String(Date.now()));
            } catch {}
          }
          // Safety net: a missed event must not stall the loop, so poll the run state too. 120 s since 2026-12-23
          // (20 s since 2026-12-08, 10 s before): every poll is a sessions.list and, while the chat is idle, a
          // chat.history read; seven watchers made 11.4 of the gateway's 34 chat.history calls a minute while its
          // event loop was blocked 697 s in 28 min (bug-log `wake-watchers-poll-history`). The event path and the
          // re-check on reconnect stay; a lost event now costs up to two minutes, not a missed wake.
          const pollMs = Number(process.env.WOF_POLL_MS ?? 120_000);
          console.error(
            `armed: watching ${SLAVE} -> waking ${MASTER} as "${LABEL}" (poll every ${pollMs / 1000} s)`,
          );
          pollTimer = setInterval(() => checkDone("poll"), pollMs);
        })
        .catch((e) => {
          console.error("connect failed:", e?.message ?? e);
          try {
            sock.close(); // "close" reconnects with backoff; the overall --timeout still bounds it
          } catch {}
        });
      return;
    }
    if (f.type === "res" && pending.has(f.id)) {
      const { resolve, reject } = pending.get(f.id);
      pending.delete(f.id);
      if (f.ok === false || f.error) reject(new Error(JSON.stringify(f.error ?? f)));
      else resolve(f.result ?? f.payload ?? {});
    }
  });
  sock.on("error", (e) => {
    console.error("ws error:", e?.message ?? e); // "close" follows and reconnects
  });
  sock.on("close", () => {
    for (const { reject } of pending.values()) reject(new Error("gateway socket closed"));
    pending.clear();
    if (done && !watchingMaster) return;
    console.error(
      `ws closed before the watched turn ended — reconnecting in ${reconnectDelay / 1000}s`,
    );
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  });
}
connect();
// A watcher that dies silently is worse than one that never armed: on expiry the master is
// woken anyway, told it timed out, so the loop surfaces instead of stalling.
setTimeout(
  () => {
    if (done) return;
    timedOut = true;
    wake(
      `no terminal event from the watched session after ${Math.round(TIMEOUT_MS / 1000)}s — check its status before resending`,
      "timeout",
    );
  },
  ARMED_AT + TIMEOUT_MS - Date.now(),
).unref?.();

// Secret Keeper (2026-11-28): openclaw.json may hold "${NAME}" instead of the gateway token; resolved like the
// gateway does (process env, then ~/.openclaw/.env). Canonical copy: ~/src/tinkerclaw/scripts/lib/config-ref.mjs
// --- resolveConfigRef: begin (keep identical in every copy) ---
function resolveConfigRef(v) {
  const m = typeof v === "string" ? /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(v) : null;
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  try {
    const fs = process.getBuiltinModule("node:fs");
    const p = process
      .getBuiltinModule("node:path")
      .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", ".env");
    for (const line of fs.readFileSync(p, "utf8").split("\n")) {
      const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (k && k[1] === m[1] && k[2]) return k[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  return undefined;
}
// --- resolveConfigRef: end ---
