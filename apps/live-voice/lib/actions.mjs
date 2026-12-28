// Voice actions that change something (send a prompt to a worker, stop a worker) run only after a
// confirmation: the voice reads the action back, and a "yes" turn or the on-screen Confirm button with that
// confirmation's id runs it, once, within 60 s, from the same talk session, on a worker of that mega-chat.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CONFIRM_TTL_MS = 60_000;

const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// The WHOLE utterance must be a yes (review 2026-12-28 finding 1): a yes word, then only more yes words or a
// "please"/"sir". "Okay, what else?", "Yeah but change the text" and "Si puedes…" (Spanish "if") are not yes.
const YES_WORD =
  "yes|yeah|yep|yup|sure|confirm|confirmed|correct|do it|go ahead|si|vale|adelante|confirmo|confirmado|de acuerdo|claro|hazlo|ok|okay";
const YES = new RegExp(`^(${YES_WORD})( (${YES_WORD}|please|sir|senor|por favor))*$`);
const NO_START =
  /^(no|nope|cancel|cancel it|don't|dont|never mind|nevermind|cancela|cancelalo|olvidalo|dejalo)\b/;

/** A bare yes in English or Spanish: nothing in it but yes words and "please"/"sir". */
export function isYes(text) {
  return YES.test(norm(text));
}

export function isNo(text) {
  return NO_START.test(norm(text));
}

const HUSH =
  /^(stop|stop it|stop talking|quiet|be quiet|shh+|enough|para|parate|basta|calla|callate|silencio)$/;

/** A bare "stop"/"quiet" said over his own Jarvis: it only stops the playback, it never reaches the brain. */
export function isHush(text) {
  return HUSH.test(norm(text));
}

export class Confirmations {
  constructor({ now = Date.now, ttlMs = CONFIRM_TTL_MS } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.items = new Map();
  }

  /** A new pending action; it replaces any other pending one of the same session. */
  create({ sid, chat, ticket, title, kind, text = "" }) {
    if (kind !== "send" && kind !== "stop") throw new Error(`not a confirmable action: ${kind}`);
    for (const [id, c] of this.items) if (c.sid === sid && !c.used) this.items.delete(id);
    const c = {
      id: crypto.randomUUID(),
      sid,
      chat,
      ticket,
      title,
      kind,
      text,
      expires: this.now() + this.ttlMs,
      used: false,
    };
    this.items.set(c.id, c);
    return { ...c };
  }

  /** The live pending action of a session, or null. */
  pendingFor(sid) {
    for (const c of this.items.values())
      if (c.sid === sid && !c.used && c.expires > this.now()) return { ...c };
    return null;
  }

  /** Take a confirmation to run it: {ok:true, item} once, else {ok:false, reason}. */
  take(id, sid) {
    const c = this.items.get(id);
    if (!c) return { ok: false, reason: "unknown" };
    if (c.sid !== sid) return { ok: false, reason: "wrong-session" };
    if (c.used) return { ok: false, reason: "used" };
    if (c.expires <= this.now()) {
      this.items.delete(id);
      return { ok: false, reason: "expired" };
    }
    c.used = true;
    return { ok: true, item: { ...c } };
  }

  cancel(id, sid) {
    const c = this.items.get(id);
    if (!c || c.sid !== sid || c.used) return false;
    this.items.delete(id);
    return true;
  }

  sweep() {
    const t = this.now();
    for (const [id, c] of this.items) if (c.used || c.expires <= t) this.items.delete(id);
  }
}

/** What the voice says back before running an action. */
export function readBack({ kind, title, text }, lang = "en") {
  if (lang === "es") {
    return kind === "send"
      ? `Enviar a ${title}: ${text}. Diga sí para confirmar.`
      : `¿Parar ${title}? Diga sí para confirmar.`;
  }
  return kind === "send"
    ? `Send to ${title}: ${text}. Say yes to confirm.`
    : `Stop ${title}? Say yes to confirm.`;
}

/**
 * Run a taken confirmation through the ticket CLI as its mega-chat root. `tickets` is that chat's brief ticket
 * list: a ticket that is not in it is refused even with a valid token. Resolves {ok, say?, error?}.
 */
export async function execute(item, { run, tickets }) {
  if (!tickets?.some((t) => t.key === item.ticket))
    return { ok: false, error: "ticket not in this mega-chat" };
  if (item.kind === "stop") {
    const r = await run(["stop", item.ticket], item.chat);
    return r.code === 0
      ? { ok: true }
      : { ok: false, error: `stop exit ${r.code}: ${r.stderr.slice(0, 200)}` };
  }
  if (item.kind !== "send") return { ok: false, error: `not an action: ${item.kind}` };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-voice-send-"));
  const file = path.join(dir, "brief.md");
  try {
    await fs.writeFile(
      file,
      `${item.text}\n\n(Said by the owner by voice, from the live talk page.)\n`,
      { mode: 0o600 },
    );
    const r = await run(["send", item.ticket, file, "--ask", item.text], item.chat);
    return r.code === 0
      ? { ok: true }
      : { ok: false, error: `send exit ${r.code}: ${r.stderr.slice(0, 200)}` };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
