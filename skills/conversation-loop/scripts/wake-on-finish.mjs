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
//        [--armed-at <epoch ms>] [--record <file.json>]
//
//   --brief      send ONLY the short line, never the slave's reply text. Use when the
//                master must not read the slave's answer (it audits the artifact instead).
//   default      carry the slave's whole final message into the wake prompt.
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
const EXIT_DELIVERED = 0;
const EXIT_UNDELIVERED = 3;
const EXIT_TIMED_OUT = 4;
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
let timedOut = false;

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
async function wake(body, why) {
  if (done) return;
  done = true;
  const label = LABEL || "Agent";
  await deliver(`⟦AGENT:${label}⟧ ` + body, why, 0);
}
async function deliver(message, why, tries) {
  watchingMaster = true;
  const sentAt = Date.now();
  let acked = false;
  for (let i = 0; i < 6; i++) {
    try {
      const body = {
        key: MASTER,
        message,
        idempotencyKey: `wake-${SLAVE}-${ARMED_AT}${tries ? `-r${tries}` : ""}`,
      };
      try {
        // 2026-10-15: the slave speaks to its master; the gateway checks the chain (bible §5.8AG).
        await req("sessions.send", { ...body, fromSessionKey: SLAVE });
      } catch (err) {
        // A gateway older than the contract rejects the unknown field: send without it.
        if (!/additional propert|unexpected property/i.test(String(err?.message ?? err))) throw err;
        await req("sessions.send", body);
      }
      acked = true;
      console.error(`woke ${MASTER} (${why})`);
      break;
    } catch (err) {
      console.error("wake failed:", err?.message ?? err);
      await sleep(SEND_RETRY_MS);
    }
  }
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
      );
    }
    break;
  }
  watchingMaster = false;
  try {
    ws.close();
  } catch {}
  process.exit(timedOut ? EXIT_TIMED_OUT : EXIT_DELIVERED);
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
async function slaveRow() {
  const list = await req("sessions.list", { search: SLAVE });
  return (list?.sessions ?? []).find((x) => x?.key === SLAVE) ?? null;
}
async function slaveStatus() {
  try {
    return (await slaveRow())?.status ?? null;
  } catch {
    return null;
  }
}
// 2026-09-29 (J11 round 14): the gateway reported an openai-codex slave `done` (run.live false,
// 47 s) while its transcript kept growing with tool calls for minutes, and the watcher woke the
// master on an empty finish. The transcript is the ground truth: a last entry that is a tool
// result, or an assistant turn that stopped to call tools, means the slave is still working.
async function lastTranscriptEntry() {
  try {
    const h = await req("chat.history", { sessionKey: SLAVE, limit: 1 });
    return (h?.messages ?? []).at(-1) ?? null;
  } catch {
    return null;
  }
}
const textOnly = (m) =>
  Array.isArray(m?.content)
    ? m.content
        .filter((b) => b?.type === "text")
        .map((b) => b.text ?? "")
        .join("")
    : msgText(m);
let busyLogged = false;
let checking = false;
async function checkDone(why) {
  if (done || checking) return;
  checking = true;
  try {
    const st = await slaveStatus();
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
      if (tail.role === "toolResult" || tail.stopReason === "toolUse") {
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
    if (!sawRunning || st == null) return;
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
          console.error(`armed: watching ${SLAVE} -> waking ${MASTER} as "${LABEL}"`);
          // Safety net: a missed event must not stall the loop, so poll the run state too. 20 s since 2026-12-08
          // (was 10 s): a turn's end often shows only in the run state, so this poll still finds most finishes,
          // and every watcher's poll is also a chat.history read while its chat is idle.
          pollTimer = setInterval(
            () => checkDone("poll"),
            Number(process.env.WOF_POLL_MS ?? 20000),
          );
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
