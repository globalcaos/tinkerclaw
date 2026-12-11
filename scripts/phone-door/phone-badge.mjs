// phone-badge.mjs: the Jarvis app icon's number = Tinker chats with a result the owner has not read
// (2026-10-28: the app icon badge should equal the number of unread chats). Before, the launcher counted every alert still in the shade.
//
// Same rule as tinker-ui/src/tab-attention.ts, on the same data: a chat is unread when its session's last
// final (the gateway row's endedAt, or the page's own stamp `f` if newer) is after `s`, the moment the owner
// last saw it; a chat with no record yet is not. Read from the shared page state (tinker-ui-state.json: the
// open tabs and the "tab:seen" choice) and the gateway's session rows.
// 2026-12-06 (tinker-ui.md §5.8BI): the number counts the chats that wait for the OWNER. With the area switch on, a
// chat of an area that has a root chat (its butler) is a TICKET: the butler reads its answer, not the owner, so it is
// left out (the page's area tabs, window title and phone header dot do the same: areas.ts ownerReviewIds). The book
// is the "areas:book" choice, read as extensions/tinkerclaw-megachat/butler-contract.ts reads it; no book, a
// corrupt one or the switch off: every unread chat counts, as before. On a change it sends
// jarvis.badge {count, titles} to the phone (apps/android JarvisBadge.kt); node.invoke wakes a sleeping app
// through FCM. Light on the Pi: sessions.list for the last few minutes every 10 s, the full list every 5 min.
//
// 2026-11-12, the answer's buzz and voice come at the END of the turn, from here (need: the phone buzzes and
// speaks when the Pi finishes, not when the app is reopened). A prompt sent from the phone leaves a marker
// (phone-away/<chat>; the page refreshes it every 3 s while it is on screen, so it holds the last moment the
// page was seen alive). When that chat's turn ends after that moment, the phone gets ONE wake: a buzz (the
// pattern is the owner's, kept on the phone: app settings), then the turn's spoken line. Before, the `jarvis` speaker did this hand-off at whatever moment
// it was called in mid-turn, not at all when the voice was muted, and the page buzzed only once it was reopened
// and had replayed the whole turn. Muted voice = the buzz alone. Pure parts: answersDue, spokenLine.
// 2026-11-21: the wake is the buzz ALONE. Jarvis speaks only on the focused page with the
// answering chat open; the line waits there until he opens that chat.
// 2026-12-01: unless the phone's "speak new answers while I am away" switch is on (tinker-ui Config): then
// the buzz is followed by the answer's line, the Pi's own wav (awayLine).
//
//   node scripts/phone-door/phone-badge.mjs          (unit phone-badge.service)
//   PHONE_BADGE_DRY=1 node …                         print the count, send nothing, exit
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOME = os.homedir();
const STATE_FILE =
  process.env.PHONE_BADGE_UI_STATE || path.join(HOME, ".openclaw", "data", "tinker-ui-state.json");
const MEMO = process.env.PHONE_BADGE_MEMO || path.join(HOME, ".local", "state", "phone-badge.json");
const TICK_MS = 10_000;
const VOICE_DIR =
  process.env.PHONE_VOICE_DIR || path.join(HOME, ".openclaw", "data", "jarvis-voice");
const AWAY_DIR = path.join(VOICE_DIR, "phone-away");
const AWAY_TICK_MS = 3_000; // while a phone prompt waits for its answer
const PAGE_ALIVE_MS = 8_000; // the page's heartbeat is 3 s; quieter than this = off screen
const FULL_EVERY_MS = 5 * 60_000;
const RETRY_FAILED_MS = 10 * 60_000;

const stamp = (x) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : undefined);
export const keyMatches = (a, b) => a === b || a.endsWith(":" + b) || b.endsWith(":" + a);

const isRecord = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/** `tinker:x` and `agent:main:tinker:x` are one chat; the area book keys every chat by the long form. */
export function canonKey(key) {
  const k = typeof key === "string" ? key.trim() : "";
  return !k || k.startsWith("agent:") ? k : `agent:main:${k}`;
}

/**
 * 2026-12-06 (tinker-ui.md §5.8BI): tab → is it a BUTLER TICKET. With the switch on, a chat whose area (its tab's
 * entry in the book, then its session's, then Main) has a root, and that is no area's root. Main never has a root; a
 * key named root of two areas is the first one's root (butler-contract.ts readAreaView). No book, a corrupt book or
 * the switch off: nothing is a ticket.
 */
export function butlerTicketTest(uiState) {
  const none = () => false;
  let book;
  try {
    book = JSON.parse(String(uiState?.choices?.["areas:book"] ?? ""));
  } catch {
    return none;
  }
  if (!isRecord(book) || book.on !== true || !Array.isArray(book.areas)) {
    return none;
  }
  const areaIds = book.areas.flatMap((a) =>
    isRecord(a) && typeof a.id === "string" ? [a.id] : [],
  );
  const rawRoots = isRecord(book.roots) ? book.roots : {};
  const rooted = new Set(); // the areas that have a root
  const rootKeys = new Set();
  for (const id of areaIds) {
    const v = id === "main" ? undefined : own(rawRoots, id);
    const key = typeof v === "string" ? canonKey(v) : "";
    if (key && !rootKeys.has(key) && !rooted.has(id)) {
      rootKeys.add(key);
      rooted.add(id);
    }
  }
  if (rooted.size === 0) {
    return none;
  }
  const bookTabs = isRecord(book.tabs) ? book.tabs : {};
  const chats = isRecord(book.chats) ? book.chats : {};
  const hasArea = (id) => typeof id === "string" && areaIds.includes(id);
  return (tab) => {
    const k = canonKey(tab?.sessionKey);
    if (!k || rootKeys.has(k)) {
      return false;
    }
    const byTab = typeof tab.id === "string" ? own(bookTabs, tab.id) : undefined;
    const bySession = own(chats, k);
    const area = hasArea(byTab) ? byTab : hasArea(bySession) ? bySession : "main";
    return rooted.has(area);
  };
}

/**
 * The open tabs with an unread result that waits for the owner, in tab order: [{key, title}]. A butler ticket's
 * answer is its root's to read (butlerTicketTest). `endedAt(key)` = the row's endedAt or undefined.
 */
export function unreadTabs(uiState, endedAt) {
  let seen = {};
  try {
    seen = JSON.parse(uiState?.choices?.["tab:seen"] || "{}") || {};
  } catch {
    seen = {};
  }
  const isTicket = butlerTicketTest(uiState);
  const out = [];
  const done = new Set();
  for (const tab of Array.isArray(uiState?.tabs) ? uiState.tabs : []) {
    const key = tab && typeof tab.sessionKey === "string" ? tab.sessionKey : "";
    if (!key || done.has(key)) continue;
    done.add(key);
    if (isTicket(tab)) {
      continue; // its area's butler reads it
    }
    const rec = seen[key];
    const s = stamp(rec?.s);
    if (s === undefined) continue; // never seen on any screen: nothing is news yet
    const server = stamp(endedAt(key));
    const own = stamp(rec?.f);
    const final = server === undefined ? own : own === undefined ? server : Math.max(server, own);
    if (final !== undefined && final > s) out.push({ key, title: String(tab.title || "").trim() });
  }
  return out;
}

/** The reply's spoken line: the italic text after "**Jarvis:**", without its markers. */
export function spokenLine(text) {
  const m = /\*\*Jarvis:\*\*\s*\*([^\n]+?)\*(?:\s|$)/.exec(String(text ?? ""));
  return m ? m[1].trim().slice(0, 500) : "";
}

/**
 * 2026-12-01 (the architect: a phone left on a tab may speak its new answers, by a switch of its own): the line to
 * play on a locked phone, or null. `lines` = lines.jsonl rows, `heard` = ids already said on some screen.
 * The newest line of that chat made during the turn (id = its epoch ms, at or after `since`), not yet heard.
 */
export function awayLine(lines, heard, tail, since) {
  let best = null;
  for (const l of lines) {
    if (!l || typeof l.id !== "string" || !/^\d+\.wav$/.test(l.id) || heard.has(l.id)) continue;
    if (typeof l.session !== "string" || !keyMatches(l.session, tail)) continue;
    const at = Number.parseInt(l.id, 10);
    if (at < since || (best && at <= Number.parseInt(best.id, 10))) continue;
    best = l;
  }
  return best;
}

/**
 * The waiting phone prompts whose turn has ended: [{tail, key, startedAt, away}].
 * `markers` = [{tail, lastSeen}] (lastSeen = the marker's content: when the page was last seen alive, or the
 * send). `rows` = the gateway's session rows. A turn counts as ended when the row is not running and ended
 * after lastSeen. `away` = the page has been quiet longer than its heartbeat allows, so the phone is told.
 */
export function answersDue(markers, rows, now) {
  const out = [];
  for (const mk of markers) {
    if (!(mk.lastSeen > 0)) continue;
    const row = rows.find((r) => r && typeof r.key === "string" && keyMatches(r.key, mk.tail));
    if (!row || row.status === "running" || row.run?.live === true) continue;
    const ended = stamp(row.endedAt) ?? stamp(row.updatedAt);
    if (ended === undefined || ended <= mk.lastSeen) continue;
    out.push({
      tail: mk.tail,
      key: row.key,
      startedAt: stamp(row.startedAt) ?? 0,
      away: now - mk.lastSeen > PAGE_ALIVE_MS,
    });
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

async function main() {
  const { WebSocket } = createRequire(path.join(HOME, "src", "tinkerclaw", "package.json"))("ws");
  const TOKEN = resolveConfigRef(
    readJson(path.join(HOME, ".openclaw", "openclaw.json"), {})?.gateway?.auth?.token,
  );
  if (!TOKEN) throw new Error("no gateway token in ~/.openclaw/openclaw.json");
  const ws = new WebSocket("ws://127.0.0.1:18789", {
    headers: { Origin: "http://127.0.0.1:18790", Authorization: `Bearer ${TOKEN}` },
  });
  let n = 0;
  const pending = new Map();
  const req = (method, params, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const id = `pb${++n}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  ws.on("close", () => {
    log("gateway connection closed; exiting so systemd restarts me");
    process.exit(1);
  });
  ws.on("error", (err) => log("gateway socket error:", err.message));
  ws.on("message", (raw) => {
    const f = JSON.parse(raw);
    if (f.type === "res" && pending.has(f.id)) {
      const p = pending.get(f.id);
      pending.delete(f.id);
      clearTimeout(p.timer);
      f.ok ? p.resolve(f.payload) : p.reject(new Error(JSON.stringify(f.error)));
    } else if (f.type === "event" && f.event === "connect.challenge") {
      req("connect", {
        minProtocol: 3,
        maxProtocol: 3,
        client: {
          id: "webchat-ui",
          displayName: "phone-badge",
          version: "1",
          platform: "cli",
          mode: "webchat",
        },
        role: "operator",
        scopes: ["operator.admin"],
        caps: [],
        auth: { token: TOKEN },
      }).then(loop, (err) => {
        log("connect failed:", err.message);
        process.exit(1);
      });
    }
  });

  const ended = new Map(); // session key -> endedAt (ms)
  let lastRows = []; // the newest sessions.list answer, for the turn-end step
  let lastFull = 0;
  const memo = readJson(MEMO, {});

  async function refreshRows(now) {
    const full = now - lastFull >= FULL_EVERY_MS;
    const res = await req("sessions.list", full ? {} : { activeMinutes: 3 });
    if (full) {
      ended.clear();
      lastFull = now;
    }
    lastRows = res?.sessions || [];
    for (const row of lastRows) {
      if (row && typeof row.key === "string") ended.set(row.key, row.endedAt);
    }
  }
  const endedAt = (key) => {
    if (ended.has(key)) return ended.get(key);
    for (const [k, v] of ended) if (keyMatches(k, key)) return v;
    return undefined;
  };

  async function phoneNode() {
    const nodes = (await req("node.list", {}))?.nodes || [];
    const ok = nodes.filter(
      (x) => /android/i.test(x.platform || "") && (x.commands || []).includes("jarvis.badge"),
    );
    return (ok.find((x) => x.connected) || ok[0])?.nodeId || process.env.PHONE_BADGE_NODE || "";
  }

  function awayMarkers() {
    let names = [];
    try {
      names = fs.readdirSync(AWAY_DIR);
    } catch {
      return [];
    }
    const out = [];
    for (const tail of names) {
      try {
        const lastSeen = Number(fs.readFileSync(path.join(AWAY_DIR, tail), "utf8").trim());
        if (lastSeen > 0) out.push({ tail, lastSeen });
      } catch {
        // gone between the listing and the read
      }
    }
    return out;
  }

  const voiceLog = (file, line) => {
    try {
      fs.appendFileSync(path.join(VOICE_DIR, file), line + "\n");
    } catch {
      // the log is not worth a failed wake
    }
  };

  /** The turn-end step: one wake per answered phone prompt, with the buzz and the line. */
  async function answerPhonePrompts(now) {
    const due = answersDue(awayMarkers(), lastRows, now);
    for (const d of due) {
      fs.writeFileSync(path.join(AWAY_DIR, d.tail), ""); // consumed first: one wake per answer, whatever happens next
      if (!d.away) {
        voiceLog(
          "phone-away.log",
          `${new Date(now).toISOString()}\tturn-end page-alive\t${d.tail}`,
        );
        continue; // the page is on screen: it buzzes itself as the answer lands
      }
      const said = {};
      // 2026-12-01: the phone's "speak new answers while I am away" switch (tinker-ui Config, shared page
      // state). On, and the voice not muted: the answer's line is played as the Pi's own wav, the same voice
      // the PC speaks, and marked heard so no other screen says it again.
      try {
        const ui = readJson(STATE_FILE, {});
        const muted =
          readJson(path.join(HOME, ".openclaw", "data", "jarvis-muted.json"), {}).muted === true;
        if (ui?.choices?.["voice:away:phone"] === "on" && !muted) {
          const heardFile = path.join(VOICE_DIR, "heard.txt");
          let heard = [];
          try {
            heard = fs.readFileSync(heardFile, "utf8").split("\n").filter(Boolean);
          } catch {
            heard = [];
          }
          const rows = fs
            .readFileSync(path.join(VOICE_DIR, "lines.jsonl"), "utf8")
            .split("\n")
            .flatMap((raw) => {
              try {
                return raw.trim() ? [JSON.parse(raw)] : [];
              } catch {
                return [];
              }
            });
          const line = awayLine(rows, new Set(heard), d.tail, d.startedAt);
          if (line) {
            said.wav = `/tinker/api/jarvis-voice/${line.id}`;
            fs.writeFileSync(heardFile, [...heard, line.id].slice(-100).join("\n") + "\n");
          }
        }
      } catch (err) {
        log(`away line for ${d.tail} not found: ${String(err?.message ?? err).slice(0, 160)}`);
      }
      let status = "no phone";
      try {
        // 2026-11-21: no voice off screen. The locked phone buzzes; the line waits for its
        // chat tab on the page (tinker-ui voice-in-browser.ts), which says it when he opens that chat.
        const nodeId = await phoneNode();
        if (nodeId) {
          const invoke = (command, params) =>
            req(
              "node.invoke",
              {
                nodeId,
                command,
                params,
                timeoutMs: 30_000,
                idempotencyKey: `answer-${d.tail}-${now}-${command}`,
              },
              90_000,
            );
          const res = await invoke("jarvis.pack.run", {
            event: "answer",
            data: said,
          });
          if (/handled\\?"\s*:\s*true/.test(JSON.stringify(res ?? ""))) status = "ok pack";
          else {
            // an app with no content pack: the two verbs themselves
            await invoke("jarvis.buzz", {});
            if (said.wav) await invoke("jarvis.play", { url: said.wav });
            else if (said.text) await invoke("jarvis.say", { text: said.text });
            status = "ok";
          }
        }
      } catch (err) {
        status = `failed ${String(err?.message ?? err).slice(0, 160)}`;
      }
      const what = said.text || (said.wav ? `(wav ${said.wav})` : "(buzz only)");
      voiceLog(
        "phone-away.log",
        `${new Date(now).toISOString()}\tturn-end phone\t${d.tail}\t${status}`,
      );
      voiceLog("calls.log", `${new Date(now).toISOString()}\t${status} turn-end\t${what}`);
      log(`answer to ${d.tail}: ${status}; ${what.slice(0, 80)}`);
    }
  }

  async function tick() {
    const now = Date.now();
    await refreshRows(now);
    if (!process.env.PHONE_BADGE_DRY) {
      try {
        await answerPhonePrompts(now);
      } catch (err) {
        log("turn-end step failed:", err.message);
      }
    }
    const unread = unreadTabs(readJson(STATE_FILE, {}), endedAt);
    const titles = unread.map((u) => u.title);
    const sig = JSON.stringify([unread.length, titles]);
    if (process.env.PHONE_BADGE_DRY) {
      log(`unread ${unread.length}:`, titles.join(" | ") || "-");
      process.exit(0);
    }
    if (sig === memo.sig && (memo.ok || now - (memo.at || 0) < RETRY_FAILED_MS)) return;
    const nodeId = await phoneNode();
    if (!nodeId) {
      if (memo.sig !== sig)
        log(`unread ${unread.length}, but no phone advertises jarvis.badge yet (older app)`);
      Object.assign(memo, { sig, ok: false, at: now });
      return;
    }
    try {
      await req(
        "node.invoke",
        {
          nodeId,
          command: "jarvis.badge",
          params: { count: unread.length, titles },
          timeoutMs: 30_000,
          idempotencyKey: `badge-${now}`,
        },
        90_000,
      );
      Object.assign(memo, { sig, ok: true, at: now });
      log(`badge ${unread.length}`, titles.length ? `(${titles.join(" | ")})` : "");
    } catch (err) {
      Object.assign(memo, { sig, ok: false, at: now });
      log(`badge ${unread.length} not delivered:`, String(err.message).slice(0, 200));
    }
    fs.mkdirSync(path.dirname(MEMO), { recursive: true });
    fs.writeFileSync(MEMO, JSON.stringify(memo));
  }

  async function loop() {
    for (;;) {
      try {
        await tick();
      } catch (err) {
        log("tick failed:", err.message);
      }
      await new Promise((r) => setTimeout(r, awayMarkers().length ? AWAY_TICK_MS : TICK_MS));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    log("fatal:", err.message);
    process.exit(1);
  });
}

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
