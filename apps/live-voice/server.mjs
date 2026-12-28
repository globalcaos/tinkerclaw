#!/usr/bin/env node
// Live voice for mega-chats: the Pi service behind https://<pi>/live/ (tinker-prod-ui proxies /live/* here and
// strips the prefix). Binds 127.0.0.1 only. Speech goes to Desk1 (lib/desk.mjs), the brain is GPT-6 Luna through
// the local Codex app-server (lib/luna.mjs), the facts come from the ticket CLI (lib/brief.mjs). See README.md.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Confirmations, execute, isHush, isNo, isYes, readBack } from "./lib/actions.mjs";
import { loadAreas, makeBriefSource, resolveTicket } from "./lib/brief.mjs";
import { runTicket } from "./lib/cli.mjs";
import { makeDesk } from "./lib/desk.mjs";
import { progressReport } from "./lib/helper.mjs";
import {
  AppServerClient,
  DEFAULT_URL,
  HELPER_INSTRUCTIONS,
  LunaSession,
  oneShot,
} from "./lib/luna.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOST = "127.0.0.1";
const MAX_AUDIO = 4 * 1024 * 1024;
const MAX_JSON = 16 * 1024;
const MAX_SESSIONS = 16;
const SESSION_IDLE_MS = 30 * 60_000;
const MAX_PENDING = 10;
const METRIC_LINES_PER_MINUTE = 120;
const METRIC_KINDS = new Set([
  "first_word_ms",
  "bargein_ms",
  "ack_ms",
  "turn_ms",
  "asr_ms",
  "brain_ms",
  "tts_ms",
]);
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const SAID = {
  en: {
    done_send: (t) => `Done, sir. Sent to ${t}.`,
    done_stop: (t) => `Done, sir. ${t} is stopped.`,
    failed: "That did not go through, sir. Nothing was changed.",
    cancelled: "Cancelled, sir.",
    expired: "That confirmation expired, sir. Ask again.",
    again: "Say that again, sir.",
    checking: (t) => `Checking ${t}.`,
  },
  es: {
    done_send: (t) => `Hecho, señor. Enviado a ${t}.`,
    done_stop: (t) => `Hecho, señor. ${t} está parado.`,
    failed: "No ha funcionado, señor. No se ha cambiado nada.",
    cancelled: "Cancelado, señor.",
    expired: "Esa confirmación ha caducado, señor. Pídamelo otra vez.",
    again: "Repítamelo, señor.",
    checking: (t) => `Miro ${t}.`,
  },
};
const said = (lang) => SAID[lang === "es" ? "es" : "en"];
const langOf = (v) => (v === "es" ? "es" : "en");

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
  res.end(body);
}
const json = (res, status, obj) =>
  send(res, status, "application/json; charset=utf-8", JSON.stringify(obj));

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON);
  try {
    const v = JSON.parse(buf.toString("utf8") || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {}
  throw Object.assign(new Error("body must be a JSON object"), { status: 400 });
}

/**
 * Only a caller that names this very loopback port gets an answer (review 2026-12-28 finding 4). A page of
 * another site in a browser on this machine arrives under its own domain (DNS rebinding) or with its own
 * Origin. tinker-prod-ui admits the caller with isOwnPage and rewrites Host and Origin to this form.
 */
export function isLoopbackCaller(req) {
  const port = req.socket?.localPort;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(String(req.headers.host ?? ""))) return false;
  const origin = req.headers.origin;
  return origin === undefined || hosts.some((h) => origin === `http://${h}`);
}

/**
 * The request handler and its state. Every outside effect is a dependency, so tests run it with fakes:
 *   areas()                → [{area, title, root}]
 *   briefs.get(root)       → brief, briefs.forget(root)
 *   newLuna()              → {warm(brief), ask(heard, brief, lang)}
 *   helperAsk(text)        → spoken progress text (one-shot Luna)
 *   run(args, root)        → ticket CLI result {code, stdout, stderr}
 *   desk                   → {asr(buf, opts), tts(text, lang)}
 */
export function createApp({
  areas,
  briefs,
  newLuna,
  helperAsk,
  run,
  desk,
  metricsFile = path.join(os.homedir(), ".openclaw", "data", "live-voice-metrics.jsonl"),
  textTurns = false,
  now = Date.now,
  publicDir = path.join(HERE, "public"),
  pruneEveryMs = 60_000,
}) {
  const sessions = new Map();
  const confirmations = new Confirmations({ now });
  let areaCache = { at: 0, list: [] };
  let metricWindow = { minute: -1, lines: 0 };

  async function areaList() {
    if (now() - areaCache.at < 30_000 && areaCache.list.length) return areaCache.list;
    areaCache = { at: now(), list: await areas() };
    return areaCache.list;
  }
  async function areaOf(chat) {
    if (typeof chat !== "string" || !chat) return null;
    return (await areaList()).find((a) => a.root === chat) ?? null;
  }

  function metric(kind, ms) {
    if (!METRIC_KINDS.has(kind) || !Number.isFinite(ms) || ms < 0 || ms > 600_000) return false;
    const minute = Math.floor(now() / 60_000);
    if (metricWindow.minute !== minute) metricWindow = { minute, lines: 0 };
    if (metricWindow.lines >= METRIC_LINES_PER_MINUTE) return false;
    metricWindow.lines += 1;
    fs.mkdirSync(path.dirname(metricsFile), { recursive: true });
    fs.appendFileSync(metricsFile, `${JSON.stringify({ t: now(), kind, ms: Math.round(ms) })}\n`);
    return true;
  }

  function sessionOf(sid) {
    const s = typeof sid === "string" ? sessions.get(sid) : null;
    if (s) s.lastAt = now();
    return s ?? null;
  }

  /** Drop a talk session and release its Luna thread on the shared app-server. */
  function endSession(sid) {
    const s = sessions.get(sid);
    sessions.delete(sid);
    s?.luna.close?.();
  }

  function pruneSessions(room = 0) {
    for (const [sid, s] of sessions) if (now() - s.lastAt > SESSION_IDLE_MS) endSession(sid);
    while (sessions.size > MAX_SESSIONS - room) endSession(sessions.keys().next().value);
    confirmations.sweep();
  }
  const pruneTimer = pruneEveryMs ? setInterval(() => pruneSessions(), pruneEveryMs) : null;
  pruneTimer?.unref();

  function launchProgress(session, ticket, lang) {
    if (session.helping.has(ticket.key)) return;
    session.helping.add(ticket.key);
    progressReport({ ticket, root: session.chat, lang, run, ask: helperAsk })
      .then((say) => {
        session.pending.push({
          id: crypto.randomUUID(),
          say,
          lang,
          ticket: ticket.key,
          title: ticket.title,
          at: now(),
        });
        if (session.pending.length > MAX_PENDING) session.pending.shift();
      })
      .finally(() => session.helping.delete(ticket.key));
  }

  /** Run a confirmation once: {ok, say, done?, reason?}. */
  async function runConfirmed(session, id, lang) {
    const t = confirmations.take(id, session.sid);
    if (!t.ok)
      return {
        ok: false,
        reason: t.reason,
        say: t.reason === "expired" ? said(lang).expired : said(lang).failed,
      };
    const item = t.item;
    if (item.chat !== session.chat)
      return { ok: false, reason: "wrong-chat", say: said(lang).failed };
    const brief = await briefs.get(item.chat);
    const r = await execute(item, { run, tickets: brief.tickets });
    briefs.forget(item.chat);
    if (!r.ok) {
      console.error("[live-voice] action failed", item.kind, item.ticket, r.error);
      return { ok: false, reason: "failed", say: said(lang).failed };
    }
    console.log(`[live-voice] action ${item.kind} ran on ${item.ticket}`);
    const say =
      item.kind === "send" ? said(lang).done_send(item.title) : said(lang).done_stop(item.title);
    return {
      ok: true,
      say,
      done: { id: item.id, kind: item.kind, ticket: item.ticket, title: item.title },
    };
  }

  async function turn(session, heard, lang, asrMs, t0) {
    const out = { heard, say: "", lang, ms: { asr: asrMs, brain: 0, total: 0 } };
    const finish = () => {
      out.ms.total = now() - t0;
      if (heard) {
        metric("turn_ms", out.ms.total);
        if (out.ms.brain) metric("brain_ms", out.ms.brain);
        if (asrMs) metric("asr_ms", asrMs);
      }
      return out;
    };
    if (!heard) return finish();
    // The page sends the next utterance without waiting for this answer, so turns can overlap. A read-back is
    // made only if no newer turn started while Luna was thinking (re-review A, 2026-12-28): otherwise the newer
    // turn never saw it pending, could not cancel it, and a later "yes" to something else would run it.
    const seq = ++session.turnSeq;
    // A spoken yes answers only the turn straight after the read-back (review 2026-12-28 finding 2): a hush,
    // a no or any other turn cancels the pending action, so a later "yes" to something else runs nothing.
    // While he says nothing, the on-screen Confirm button keeps its 60 s: it shows the exact item.
    const pend = confirmations.pendingFor(session.sid);
    if (isHush(heard)) {
      out.hush = true;
      if (pend && confirmations.cancel(pend.id, session.sid)) out.cancelled = pend.id;
      return finish();
    }
    if (pend && isYes(heard)) {
      const r = await runConfirmed(session, pend.id, lang);
      out.say = r.say;
      if (r.done) out.done = r.done;
      return finish();
    }
    if (pend) {
      confirmations.cancel(pend.id, session.sid);
      out.cancelled = pend.id;
      if (isNo(heard)) {
        out.say = said(lang).cancelled;
        return finish();
      }
    }
    const brief = await briefs.get(session.chat);
    const tb = now();
    const reply = await session.luna.ask(heard, brief, lang);
    out.ms.brain = now() - tb;
    out.say = reply.say;
    out.lang = reply.lang;
    session.lang = reply.lang;
    if (reply.error) out.error = reply.error;
    const ticket = reply.action ? resolveTicket(brief, reply.action.ticket) : null;
    if (reply.action && ticket) {
      out.action = { kind: reply.action.kind, ticket: ticket.key, title: ticket.title };
      if (reply.action.kind === "progress") {
        if (!out.say) out.say = said(out.lang).checking(ticket.title);
        launchProgress(session, ticket, out.lang);
      } else if (session.turnSeq !== seq) {
        console.log(
          `[live-voice] dropped ${reply.action.kind} on ${ticket.key}: a newer turn started`,
        );
        out.dropped = true;
        out.say = said(out.lang).again;
      } else {
        const c = confirmations.create({
          sid: session.sid,
          chat: session.chat,
          ticket: ticket.key,
          title: ticket.title,
          kind: reply.action.kind,
          text: reply.action.text ?? "",
        });
        out.say = readBack(c, out.lang);
        out.confirm = {
          id: c.id,
          kind: c.kind,
          ticket: c.ticket,
          title: c.title,
          text: c.text,
          expires: c.expires,
        };
      }
    }
    return finish();
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const q = url.searchParams;
    const m = req.method ?? "GET";
    if (!isLoopbackCaller(req)) return json(res, 403, { error: "not this page" });

    if (m === "GET" && (p === "/" || p === "/index.html")) {
      return send(
        res,
        200,
        "text/html; charset=utf-8",
        fs.readFileSync(path.join(publicDir, "index.html")),
        {
          "content-security-policy": CSP,
        },
      );
    }
    if (m === "GET" && p === "/app.js") {
      return send(
        res,
        200,
        "text/javascript; charset=utf-8",
        fs.readFileSync(path.join(publicDir, "app.js")),
      );
    }
    if (!p.startsWith("/api/")) return json(res, 404, { error: "not found" });

    if (p === "/api/areas" && m === "GET") return json(res, 200, { areas: await areaList() });

    if (p === "/api/brief" && m === "GET") {
      const a = await areaOf(q.get("chat"));
      if (!a) return json(res, 400, { error: "chat must be a mega-chat root" });
      return json(res, 200, await briefs.get(a.root));
    }

    if (p === "/api/session" && m === "POST") {
      const body = await readJson(req);
      const a = await areaOf(body.chat);
      if (!a) return json(res, 400, { error: "chat must be a mega-chat root" });
      pruneSessions(1);
      const sid = crypto.randomUUID();
      const session = {
        sid,
        chat: a.root,
        lang: "en",
        luna: newLuna(),
        pending: [],
        helping: new Set(),
        turnSeq: 0,
        lastAt: now(),
      };
      sessions.set(sid, session);
      session.warming = briefs
        .get(a.root)
        .then((b) => session.luna.warm(b))
        .catch((err) => console.error("[live-voice] warm failed", err));
      return json(res, 200, { sid, chat: a.root, title: a.title });
    }

    if (p === "/api/turn" && m === "POST") {
      const session = sessionOf(q.get("sid"));
      if (!session) return json(res, 400, { error: "unknown sid" });
      const lang = langOf(q.get("lang") ?? session.lang);
      const t0 = now();
      // A read-back nobody heard (the page went away mid-turn) must not wait for a later "yes".
      let gone = false;
      res.on("close", () => {
        if (!res.writableFinished) gone = true;
      });
      const reply = (out) => {
        if (gone && out.confirm) confirmations.cancel(out.confirm.id, session.sid);
        return json(res, 200, out);
      };
      if (q.has("text")) {
        if (!textTurns) return json(res, 403, { error: "text turns are off" });
        await readBody(req, MAX_JSON);
        const heard = q.get("text").trim().slice(0, 500);
        return reply(await turn(session, heard, lang, 0, t0));
      }
      const audio = await readBody(req, MAX_AUDIO);
      if (!audio.length) return json(res, 400, { error: "empty audio" });
      const brief = await briefs.get(session.chat);
      const ta = now();
      let heard;
      try {
        const r = await desk.asr(audio, {
          lang,
          prompt: brief.vocab,
          contentType: req.headers["content-type"] || "application/octet-stream",
        });
        heard = r.text;
      } catch (err) {
        console.error("[live-voice] asr failed", err);
        return json(res, 502, { error: `speech recognition failed: ${err.message}` });
      }
      return reply(await turn(session, heard, lang, now() - ta, t0));
    }

    if (p === "/api/tts" && m === "POST") {
      const body = await readJson(req);
      const session = sessionOf(body.sid);
      if (!session) return json(res, 400, { error: "unknown sid" });
      const text = (typeof body.text === "string" ? body.text : "").trim();
      if (!text || text.length > 600)
        return json(res, 400, { error: "text must be 1-600 characters" });
      try {
        const wav = await desk.tts(text, langOf(body.lang ?? session.lang));
        return send(res, 200, "audio/wav", wav);
      } catch (err) {
        console.error("[live-voice] tts failed", err);
        return json(res, 502, { error: `speech synthesis failed: ${err.message}` });
      }
    }

    if (p === "/api/pending" && m === "GET") {
      const session = sessionOf(q.get("sid"));
      if (!session) return json(res, 400, { error: "unknown sid" });
      return json(res, 200, { items: session.pending.splice(0) });
    }

    if (p === "/api/confirm" && m === "POST") {
      const body = await readJson(req);
      const session = sessionOf(body.sid);
      if (!session) return json(res, 400, { error: "unknown sid" });
      if (typeof body.id !== "string") return json(res, 400, { error: "id required" });
      const lang = session.lang;
      if (body.yes !== true) {
        const ok = confirmations.cancel(body.id, session.sid);
        return json(res, ok ? 200 : 409, { ok, say: ok ? said(lang).cancelled : "" });
      }
      const r = await runConfirmed(session, body.id, lang);
      return json(res, r.ok ? 200 : 409, r);
    }

    if (p === "/api/metrics" && m === "POST") {
      const body = await readJson(req);
      if (!sessionOf(body.sid)) return json(res, 400, { error: "unknown sid" });
      return metric(body.kind, Number(body.ms))
        ? json(res, 200, { ok: true })
        : json(res, 400, { error: "bad metric" });
    }

    return json(res, 404, { error: "not found" });
  }

  const handler = (req, res) => {
    handle(req, res).catch((err) => {
      const status = err?.status ?? 500;
      if (status === 500) console.error("[live-voice] request failed", err);
      if (!res.headersSent) json(res, status, { error: err?.message ?? "error" });
      else res.end();
    });
  };
  const stop = () => {
    if (pruneTimer) clearInterval(pruneTimer);
    for (const sid of [...sessions.keys()]) endSession(sid);
  };
  return { handler, sessions, confirmations, stop };
}

/** Listen on 127.0.0.1 only; resolves the http.Server. */
export function listen(app, port) {
  const server = http.createServer(app.handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => resolve(server));
  });
}

/** The real dependencies: ticket CLI, Desk1, the Codex app-server. */
export function realDeps(env = process.env) {
  const client = new AppServerClient({ url: env.LIVE_VOICE_APP_SERVER || DEFAULT_URL });
  let titles = new Map();
  const areas = async () => {
    const list = await loadAreas();
    titles = new Map(list.map((a) => [a.root, a.title]));
    return list;
  };
  const run = (args, root) => runTicket(args, root);
  return {
    areas,
    briefs: makeBriefSource({ run, titleOf: (root) => titles.get(root) ?? "" }),
    newLuna: () => new LunaSession({ client }),
    helperAsk: (text) => oneShot(client, HELPER_INSTRUCTIONS, text),
    run,
    desk: makeDesk(),
    textTurns: env.LIVE_VOICE_TEXT_TURNS === "1",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.LIVE_VOICE_PORT || 18832);
  const app = createApp(realDeps());
  listen(app, port).then(() => console.log(`[live-voice] listening on http://${HOST}:${port}/`));
}
