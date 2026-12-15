/**
 * FORK 2026-12-11 (tasks panel): the board of tasks, one store per area, and every pure computation of it.
 *
 * A card is one subject he asked for; its steps are the asks, each with the ticket that works on it. The ticket
 * tool writes the cards (openclaw-ticket.mjs), the page server serves them (task-cards-api.mjs, boardFeed) and the
 * backfill fills them once; all run this module, so they agree on shapes, limits, dropped and the feed.
 *
 * Files: <dir of the desk file>/task-cards/<areaId>.json = { v: 1, area, cards: [card, …] }, private data (never
 * in the repo, never logged in full); `_seen.json` = { v: 1, at } (when he last opened the panel). Writes: read,
 * change, write a temp file, rename, under a short lock (the same lock as pending-decisions.mjs). Readers never
 * lock. Each write prunes: dropped cards after a day, done or dismissed cards after 14 days, then the oldest done
 * cards above 300.
 *
 * Dropped is computed, never stored: a step that should move and where nothing runs (stepDropped). The `dropped`
 * field of a card is something else: `card drop`, a card made by mistake, never shown again.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isAreaId, openItems } from "./pending-decisions.mjs";

export const LIMITS = Object.freeze({
  title: 60,
  line: 140,
  label: 60,
  ask: 4000,
  proof: 300,
  waitsFor: 200,
  href: 1000,
  steps: 40,
  cards: 300,
});
export const LINK_KINDS = Object.freeze(["doc", "page", "app", "picture", "draft", "answer"]);
export const STEP_STATES = Object.freeze([
  "todo",
  "going",
  "claimed",
  "needs-you",
  "parked",
  "done",
]);
export const DROP_AMBER_MS = 30 * 60_000;
export const DROP_RED_MS = 2 * 3_600_000;
export const DONE_KEEP_MS = 14 * 86_400_000;
const DROPPED_KEEP_MS = 86_400_000;
const WHY_MAX = 200;
const KEY_MAX = 300;
const DISCUSSED_KEEP = 20;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
// The leading `_` keeps these out of the area ids (isAreaId).
const SEEN = "_seen.json";
const OPEN_STATES = new Set(["todo", "going", "claimed"]);
const CARD_ORDER = ["needs-you", "dropped", "going", "parked", "done"];

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const clean = (s) => (typeof s === "string" ? s.trim() : "");
const isNum = (x) => typeof x === "number" && Number.isFinite(x);

/** trim; "" or an `agent:` key stays; else `agent:main:` is implied (as openclaw-ticket.mjs canon). */
const canon = (k) => {
  const t = clean(k);
  return !t || t.startsWith("agent:") ? t : `agent:main:${t}`;
};

export function taskCardsDirFor(deskFile) {
  return path.join(path.dirname(deskFile), "task-cards");
}

const areaFile = (dir, area) => path.join(dir, `${area}.json`);

// ─── links ───

/** null when the link is good, else the why ("bad-link", "too-long"). */
function checkLink(link) {
  if (!isObj(link) || !LINK_KINDS.includes(link.kind)) {
    return "bad-link";
  }
  const label = clean(link.label);
  const href = clean(link.href);
  if (!label || !href) {
    return "bad-link";
  }
  if (label.length > LIMITS.label || href.length > LIMITS.href) {
    return "too-long";
  }
  // An http(s) URL, a page-relative URL (`/…`, not `//host`), or a file path (`/…`, `~/…`); no control characters.
  // oxlint-disable-next-line no-control-regex -- control characters are what this refuses.
  if (/[\u0000-\u001f\u007f]/.test(href)) {
    return "bad-link";
  }
  if (!/^https?:\/\/[^/\s]/i.test(href) && !/^\/(?!\/)/.test(href) && !href.startsWith("~/")) {
    return "bad-link";
  }
  return null;
}

const linkOf = (link) => ({ kind: link.kind, label: clean(link.label), href: clean(link.href) });

/** "<kind>|<label>|<href>" -> Link, or null when any part is bad. The href may hold `|`. */
export function parseLink(spec) {
  const s = String(spec ?? "");
  const a = s.indexOf("|");
  const b = a < 0 ? -1 : s.indexOf("|", a + 1);
  if (b < 0) {
    return null;
  }
  const link = { kind: s.slice(0, a).trim(), label: s.slice(a + 1, b), href: s.slice(b + 1) };
  return checkLink(link) ? null : linkOf(link);
}

// ─── reading ───

function normStep(s) {
  return {
    ...s,
    label: typeof s.label === "string" ? s.label : "",
    ask: typeof s.ask === "string" ? s.ask : "",
    asked: Number.isInteger(s.asked) && s.asked >= 1 ? s.asked : 1,
    waitsFor: typeof s.waitsFor === "string" ? s.waitsFor : null,
    until: isNum(s.until) ? s.until : null,
    need: typeof s.need === "string" ? s.need : null,
    ticket: isObj(s.ticket) && typeof s.ticket.key === "string" ? s.ticket : null,
    proof: typeof s.proof === "string" ? s.proof : null,
    changedAt: isNum(s.changedAt) ? s.changedAt : 0,
  };
}

function normCard(c) {
  return {
    ...c,
    line: typeof c.line === "string" ? c.line : "",
    lineAt: isNum(c.lineAt) ? c.lineAt : null,
    link: isObj(c.link) && !checkLink(c.link) ? c.link : null,
    steps: (Array.isArray(c.steps) ? c.steps : [])
      .filter((s) => isObj(s) && typeof s.id === "string" && STEP_STATES.includes(s.state))
      .map(normStep),
    createdAt: isNum(c.createdAt) ? c.createdAt : 0,
    changedAt: isNum(c.changedAt) ? c.changedAt : 0,
    doneAt: isNum(c.doneAt) ? c.doneAt : null,
    dismissedAt: isNum(c.dismissedAt) ? c.dismissedAt : null,
    dismissedBy: isNum(c.dismissedAt) ? "owner" : null,
    unchecked: c.unchecked === true,
    dropped: isObj(c.dropped) && isNum(c.dropped.at) ? c.dropped : null,
    by: typeof c.by === "string" ? c.by : "",
    reopened: Array.isArray(c.reopened) ? c.reopened.filter(isObj) : [],
    discussed: Array.isArray(c.discussed) ? c.discussed.filter(isObj) : [],
  };
}

/** { status: "absent" | "ok" | "malformed" | "unreadable", cards }. */
function readDoc(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { status: e?.code === "ENOENT" ? "absent" : "unreadable", cards: [] };
  }
  try {
    const doc = JSON.parse(raw);
    if (isObj(doc) && doc.v === 1 && Array.isArray(doc.cards)) {
      const cards = doc.cards
        .filter((c) => isObj(c) && typeof c.id === "string" && typeof c.title === "string")
        .map(normCard);
      return { status: "ok", cards };
    }
  } catch {}
  return { status: "malformed", cards: [] };
}

/** The area files of the directory, by id, in name order. */
export function areasOf(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json") && isAreaId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .toSorted();
}

/** The area's board; a missing, unreadable or malformed file (or a bad area id) reads as no cards. */
export function readBoard(dir, area) {
  if (!isAreaId(area)) {
    return { v: 1, area, cards: [] };
  }
  const cards = readDoc(areaFile(dir, area)).cards;
  for (const c of cards) {
    c.area = area;
  }
  return { v: 1, area, cards };
}

export function findCard(dir, cardId) {
  for (const area of areasOf(dir)) {
    const card = readBoard(dir, area).cards.find((c) => c.id === cardId);
    if (card) {
      return { area, card };
    }
  }
  return null;
}

// ─── writing ───

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run fn under `<file>.lock`; null when the lock stayed taken for 2 s. A lock older than 10 s is stale. */
function withLock(file, fn) {
  const lock = `${file}.lock`;
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lock, "wx");
    } catch (e) {
      if (e?.code !== "EEXIST") {
        throw e;
      }
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // released meanwhile
      }
      if (Date.now() >= until) {
        return null;
      }
      sleepSync(25);
      continue;
    }
    try {
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return { value: fn() };
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }
}

function writeJson(file, doc) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Dropped cards after a day, done or dismissed cards after 14 days; then above the cap, the oldest done first. */
function prune(cards, now) {
  const kept = cards.filter(
    (c) =>
      !(c.dropped && now - c.dropped.at > DROPPED_KEEP_MS) &&
      !(c.doneAt !== null && now - c.doneAt > DONE_KEEP_MS) &&
      !(c.dismissedAt !== null && now - c.dismissedAt > DONE_KEEP_MS),
  );
  return capCards(kept, LIMITS.cards);
}

/** At most `max` cards: dropped and done cards go first, the oldest first. */
function capCards(cards, max) {
  if (cards.length <= max) {
    return cards;
  }
  const endOf = (c) => (c.dropped ? c.dropped.at : c.doneAt);
  const gone = new Set(
    cards
      .filter((c) => c.dropped || c.doneAt !== null)
      .toSorted((a, b) => endOf(a) - endOf(b))
      .slice(0, cards.length - max)
      .map((c) => c.id),
  );
  return cards.filter((c) => !gone.has(c.id));
}

/** doneAt: set when every step (at least one) is done, kept when it already was; else null. */
function settleDone(card, now) {
  const all = card.steps.length > 0 && card.steps.every((s) => s.state === "done");
  card.doneAt = all ? (card.doneAt ?? now) : null;
}

/**
 * Read, change, write the area file under the lock. change(cards) -> { cards, result }, { unchanged, result } or { refuse }.
 * -> the result, or { ok: false, why } ("bad-area", "busy", "unreadable", or the refusal).
 */
function mutateArea(dir, area, now, change) {
  if (!isAreaId(area)) {
    return { ok: false, why: "bad-area" };
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = areaFile(dir, area);
  const done = withLock(file, () => {
    const cur = readDoc(file);
    if (cur.status === "unreadable") {
      return { ok: false, why: "unreadable" };
    }
    const r = change(structuredClone(cur.cards));
    if (r.refuse) {
      return { ok: false, why: r.refuse };
    }
    if (r.unchanged) {
      return r.result;
    }
    if (cur.status === "malformed") {
      fs.copyFileSync(file, `${file}.bad-${now}`);
    }
    writeJson(file, { v: 1, area, cards: prune(r.cards, now) });
    return r.result;
  });
  return done ? done.value : { ok: false, why: "busy" };
}

/** Change one card. fn(card) -> undefined or null (ok), a why string (refused), { step } (changed) or { reuse } (unchanged). */
function mutateCard(dir, area, cardId, now, fn, { touch = true } = {}) {
  return mutateArea(dir, area, now, (cards) => {
    const card = cards.find((c) => c.id === cardId);
    if (!card) {
      return { refuse: "no-such" };
    }
    const r = fn(card);
    if (typeof r === "string") {
      return { refuse: r };
    }
    if (r?.reuse) {
      return { unchanged: true, result: { ok: true, card, step: r.reuse, reused: true } };
    }
    settleDone(card, now);
    if (touch) {
      card.changedAt = now;
    }
    const out = { ok: true, card: { ...card, area } };
    if (r?.step) {
      out.step = card.steps.find((s) => s.id === r.step);
    }
    return { cards, result: out };
  });
}

const newId = (now) =>
  `t-${Math.max(0, Math.floor(now)).toString(36)}${crypto
    .randomInt(36 ** 4)
    .toString(36)
    .padStart(4, "0")}`;

/** null when the ticket is absent or good; "bad-ticket" or "too-long" otherwise. */
function checkTicket(t) {
  if (t === undefined || t === null) {
    return null;
  }
  if (!isObj(t) || !clean(t.key)) {
    return "bad-ticket";
  }
  if (clean(t.key).length > KEY_MAX || clean(t.title).length > WHY_MAX) {
    return "too-long";
  }
  return null;
}

export function addCard(dir, area, input, now) {
  const title = clean(input?.title);
  if (!title) {
    return { ok: false, why: "empty" };
  }
  if (title.length > LIMITS.title) {
    return { ok: false, why: "too-long" };
  }
  const link = input?.link ?? null;
  const bad = link === null ? null : checkLink(link);
  if (bad) {
    return { ok: false, why: bad };
  }
  return mutateArea(dir, area, now, (cards) => {
    let kept = prune(cards, now);
    if (kept.length >= LIMITS.cards) {
      kept = capCards(kept, LIMITS.cards - 1);
      if (kept.length >= LIMITS.cards) {
        return { refuse: "full" };
      }
    }
    const card = {
      id: newId(now),
      area,
      title,
      line: "",
      lineAt: null,
      link: link === null ? null : linkOf(link),
      steps: [],
      createdAt: now,
      changedAt: now,
      doneAt: null,
      dismissedAt: null,
      dismissedBy: null,
      unchecked: input?.unchecked === true,
      dropped: null,
      by: clean(input?.by),
      reopened: [],
      discussed: [],
    };
    kept.push(card);
    return { cards: kept, result: { ok: true, card: { ...card } } };
  });
}

export function addStep(dir, area, cardId, input, now) {
  const label = clean(input?.label);
  const ask = typeof input?.ask === "string" ? input.ask.trim() : "";
  const state = input?.state ?? "going";
  if (!label) {
    return { ok: false, why: "empty" };
  }
  if (label.length > LIMITS.label || ask.length > LIMITS.ask) {
    return { ok: false, why: "too-long" };
  }
  // A step starts open; done, parked and needs-you carry their reason and go through setStep.
  if (!OPEN_STATES.has(state)) {
    return { ok: false, why: "bad-state" };
  }
  const badTicket = checkTicket(input?.ticket);
  if (badTicket) {
    return { ok: false, why: badTicket };
  }
  const asked = input?.asked ?? 1;
  const askedAt = input?.askedAt ?? now;
  if (!Number.isInteger(asked) || asked < 1 || !isNum(askedAt)) {
    return { ok: false, why: "bad-number" };
  }
  return mutateCard(dir, area, cardId, now, (card) => {
    // A ticket can file its brief while the root is still attaching it. Check inside the
    // board lock, not on the caller's snapshot. Same-writer subtasks can share the brief.
    const t = input?.ticket;
    const filedBy = input?.filedBy;
    if (t && ask && state === "going" && (filedBy === "root" || filedBy === "ticket")) {
      const peer = filedBy === "root" ? "ticket" : "root";
      const matches = card.steps.filter(
        (s) =>
          s.filedBy === peer &&
          s.state === "going" &&
          s.ticket?.key === clean(t.key) &&
          s.ask === ask,
      );
      if (matches.length === 1) {
        return { reuse: matches[0] };
      }
    }
    if (card.steps.length >= LIMITS.steps) {
      return "full";
    }
    const n = 1 + Math.max(0, ...card.steps.map((s) => Number(/^s(\d+)$/.exec(s.id)?.[1] ?? 0)));
    card.steps.push({
      ...(t && filedBy ? { filedBy } : {}),
      id: `s${n}`,
      label,
      ask,
      askedAt,
      asked,
      state,
      waitsFor: null,
      until: null,
      need: null,
      ticket: t ? { key: clean(t.key), title: clean(t.title) } : null,
      proof: null,
      changedAt: now,
    });
    return { step: `s${n}` };
  });
}

/** The step change checked. -> { apply(step) } or { why }. */
function checkChange(change, now) {
  if (!isObj(change)) {
    return { why: "bad-state" };
  }
  if (change.again === true) {
    const ask = change.ask === undefined ? null : String(change.ask).trim();
    if (ask !== null && ask.length > LIMITS.ask) {
      return { why: "too-long" };
    }
    return {
      apply(s) {
        s.asked += 1;
        s.askedAt = now;
        if (ask) {
          s.ask = ask;
        }
        if (s.state === "done" || s.state === "parked") {
          toState(s, "going");
        }
      },
    };
  }
  const st = change.state;
  if (OPEN_STATES.has(st)) {
    return { apply: (s) => toState(s, st) };
  }
  if (st === "done") {
    const proof = clean(change.proof);
    if (!proof) {
      return { why: "no-proof" };
    }
    if (proof.length > LIMITS.proof) {
      return { why: "too-long" };
    }
    return { apply: (s) => toState(s, "done", { proof }) };
  }
  if (st === "parked") {
    const waitsFor = clean(change.waitsFor);
    if (!waitsFor) {
      return { why: "no-waits-for" };
    }
    if (waitsFor.length > LIMITS.waitsFor) {
      return { why: "too-long" };
    }
    const until = change.until ?? null;
    if (until !== null && !isNum(until)) {
      return { why: "bad-number" };
    }
    return { apply: (s) => toState(s, "parked", { waitsFor, until }) };
  }
  if (st === "needs-you") {
    const need = clean(change.need);
    if (!need) {
      return { why: "no-need" };
    }
    if (need.length > KEY_MAX) {
      return { why: "too-long" };
    }
    return { apply: (s) => toState(s, "needs-you", { need }) };
  }
  return { why: "bad-state" };
}

/** A state and its reason; the reasons of other states are cleared. */
function toState(s, state, extra = {}) {
  s.state = state;
  s.proof = extra.proof ?? null;
  s.waitsFor = extra.waitsFor ?? null;
  s.until = extra.until ?? null;
  s.need = extra.need ?? null;
}

export function setStep(dir, area, cardId, stepId, change, now) {
  const c = checkChange(change, now);
  if (c.why) {
    return { ok: false, why: c.why };
  }
  return mutateCard(dir, area, cardId, now, (card) => {
    const step = card.steps.find((s) => s.id === stepId);
    if (!step) {
      return "no-such";
    }
    c.apply(step);
    step.changedAt = now;
    return { step: stepId };
  });
}

export function setLink(dir, area, cardId, link, now) {
  const bad = link === null ? null : checkLink(link);
  if (bad) {
    return { ok: false, why: bad };
  }
  return mutateCard(dir, area, cardId, now, (card) => {
    card.link = link === null ? null : linkOf(link);
  });
}

export function sayCard(dir, area, cardId, input, now) {
  const line = clean(input?.line);
  if (line.length > LIMITS.line) {
    return { ok: false, why: "too-long" };
  }
  const link = input?.link;
  const bad = link === undefined || link === null ? null : checkLink(link);
  if (bad) {
    return { ok: false, why: bad };
  }
  return mutateCard(dir, area, cardId, now, (card) => {
    card.line = line;
    card.lineAt = now;
    if (link !== undefined) {
      card.link = link === null ? null : linkOf(link);
    }
  });
}

export function dropCard(dir, area, cardId, why, now) {
  const w = clean(why);
  if (w.length > WHY_MAX) {
    return { ok: false, why: "too-long" };
  }
  return mutateCard(dir, area, cardId, now, (card) => {
    card.dropped = { why: w, at: now };
  });
}

// His acts (dismiss, restore, discuss, clear the unchecked mark) are not news to him: changedAt stays.
export function dismissCard(dir, area, cardId, now) {
  return mutateCard(
    dir,
    area,
    cardId,
    now,
    (card) => {
      card.dismissedAt = now;
      card.dismissedBy = "owner";
    },
    { touch: false },
  );
}

export function restoreCard(dir, area, cardId, now) {
  return mutateCard(
    dir,
    area,
    cardId,
    now,
    (card) => {
      card.dismissedAt = null;
      card.dismissedBy = null;
    },
    { touch: false },
  );
}

/**
 * The butler puts a card back, with a written reason. FORK 2026-12-14: one reopen for all three ways a card leaves
 * the work: dismissed (by him), dropped (`card drop`, made by mistake) and Dropped on the board (open steps quiet):
 * it clears the first two and starts the quiet clock of every open step again now. `was` says which applied;
 * none of them -> "nothing-to-reopen".
 */
export function reopenCard(dir, area, cardId, why, now) {
  const w = clean(why);
  if (!w) {
    return { ok: false, why: "no-why" };
  }
  if (w.length > WHY_MAX) {
    return { ok: false, why: "too-long" };
  }
  let was = null;
  const r = mutateCard(dir, area, cardId, now, (card) => {
    const restarted = card.steps.filter((s) => OPEN_STATES.has(s.state)).map((s) => s.id);
    was = {
      dismissed: card.dismissedAt !== null,
      dropped: isObj(card.dropped),
      restarted,
    };
    if (!was.dismissed && !was.dropped && !restarted.length) {
      return "nothing-to-reopen";
    }
    card.dismissedAt = null;
    card.dismissedBy = null;
    card.dropped = null;
    for (const s of card.steps) {
      if (OPEN_STATES.has(s.state)) {
        s.changedAt = now;
      }
    }
    card.reopened.push({ at: now, why: w });
  });
  return r.ok ? { ...r, was } : r;
}

/** He sent a Discuss of the card (or of one step); the sweep reads it. The last 20 are kept. */
export function noteDiscussed(dir, area, cardId, stepId, now) {
  return mutateCard(
    dir,
    area,
    cardId,
    now,
    (card) => {
      const step = stepId ?? null;
      if (step !== null && !card.steps.some((s) => s.id === step)) {
        return "no-such";
      }
      card.discussed = [...card.discussed, { at: now, step }].slice(-DISCUSSED_KEEP);
      return null;
    },
    { touch: false },
  );
}

export function clearUnchecked(dir, area, cardId, now) {
  return mutateCard(
    dir,
    area,
    cardId,
    now,
    (card) => {
      card.unchecked = false;
    },
    { touch: false },
  );
}

/** The newest card (not dropped, not done, not dismissed) with a step of that ticket. */
export function openCardForTicket(dir, area, ticketKey) {
  const k = canon(ticketKey);
  if (!k) {
    return null;
  }
  const hits = readBoard(dir, area).cards.filter(
    (c) =>
      !c.dropped &&
      c.doneAt === null &&
      c.dismissedAt === null &&
      c.steps.some((s) => s.ticket && canon(s.ticket.key) === k),
  );
  return hits.toSorted((a, b) => b.changedAt - a.changedAt || b.createdAt - a.createdAt)[0] ?? null;
}

/**
 * FORK 2026-12-14 (Daa live): a decision filed for a ticket puts that ticket's newest todo or going step (on a card
 * not dropped, done or dismissed) on the board as needs-you, so the board shows the decision and its Daa box with no
 * second call. Measured 12-11 to 12-14: 11 decisions filed, none linked by hand. -> { card, step } or null.
 */
export function linkNeed(dir, area, ticketKey, needId, now) {
  const k = canon(ticketKey);
  if (!k) {
    return null;
  }
  let best = null;
  for (const c of readBoard(dir, area).cards) {
    if (c.dropped || c.doneAt !== null || c.dismissedAt !== null) {
      continue;
    }
    for (const s of c.steps) {
      // A decision filed again (same id) keeps the step that already waits for it.
      if (s.state === "needs-you" && s.need === needId) {
        return { card: c.id, step: s.id, already: true };
      }
      if (
        s.ticket &&
        canon(s.ticket.key) === k &&
        (s.state === "todo" || s.state === "going") &&
        (!best || s.changedAt > best.s.changedAt)
      ) {
        best = { c, s };
      }
    }
  }
  if (!best) {
    return null;
  }
  const r = setStep(dir, area, best.c.id, best.s.id, { state: "needs-you", need: needId }, now);
  return r?.ok ? { card: best.c.id, step: best.s.id } : null;
}

// ─── repeats ───

const STOP = new Set(
  "the and for with that this you are not but have from was will can all any its our your his her".split(
    " ",
  ),
);

const wordsOf = (s) =>
  new Set(
    (
      String(s ?? "")
        .toLowerCase()
        .match(/[a-z0-9]{3,}/g) ?? []
    ).filter((w) => !STOP.has(w)),
  );

/** The best repeat of `ask` among the steps: { step, score } or null. */
function bestRepeat(steps, ask) {
  const a = wordsOf(ask);
  let best = null;
  for (const step of steps) {
    const b = wordsOf(step.ask);
    if (!a.size || !b.size) {
      continue;
    }
    let shared = 0;
    for (const w of a) {
      shared += b.has(w) ? 1 : 0;
    }
    const score = shared / Math.min(a.size, b.size);
    if (shared >= 3 && score >= 0.6 && (!best || score > best.score)) {
      best = { step, score };
    }
  }
  return best;
}

/** A step of the card that asks nearly the same: ≥60% of the shorter ask's words and at least 3 shared. */
export function similarStep(card, ask) {
  return bestRepeat(Array.isArray(card?.steps) ? card.steps : [], ask)?.step ?? null;
}

/** The repeat of `ask` among the steps of the area's dismissed cards: { card, step } or null. */
export function dismissedSimilar(dir, area, ask) {
  let best = null;
  for (const card of readBoard(dir, area).cards) {
    if (card.dismissedAt === null || card.dropped) {
      continue;
    }
    const r = bestRepeat(card.steps, ask);
    if (r && (!best || r.score > best.score)) {
      best = { card, step: r.step, score: r.score };
    }
  }
  return best ? { card: best.card, step: best.step } : null;
}

// ─── seen ───

export function readSeen(dir) {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, SEEN), "utf8"));
    return isObj(doc) && isNum(doc.at) ? doc.at : 0;
  } catch {
    return 0;
  }
}

export function markSeen(dir, now) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SEEN);
  const done = withLock(file, () => writeJson(file, { v: 1, at: now }));
  return done ? { ok: true, at: now } : { ok: false, why: "busy" };
}

// ─── nothing runs for it ───

/** A running row older than this is a crashed run, not work: it no longer keeps its parent busy. */
export const CHILD_FRESH_MS = 6 * 3_600_000;

/**
 * FORK 2026-12-14 (the release desk read as Dropped while its three sub-agents ran): the chats with work in flight
 * below them. A running session row (`run.live`, else status "running") updated in the last CHILD_FRESH_MS makes
 * every chat up its `spawnedBy` chain busy, 4 levels at most: a ticket that spawned sub-agents and waits for them is
 * working. rows: [key, row] pairs (sessions.json entries or sessions.list rows by key).
 */
export function busyParents(rows, now) {
  const byKey = new Map();
  for (const [k, r] of rows ?? []) {
    if (isObj(r)) {
      byKey.set(canon(k), r);
    }
  }
  const out = new Set();
  const parentOf = (r) => (typeof r?.spawnedBy === "string" ? canon(r.spawnedBy) : "");
  for (const r of byKey.values()) {
    const running = isObj(r.run) ? r.run.live === true : r.status === "running";
    if (!running || !isNum(r.updatedAt) || now - r.updatedAt >= CHILD_FRESH_MS) {
      continue;
    }
    let up = parentOf(r);
    for (let i = 0; up && i < 4 && !out.has(up); i += 1) {
      out.add(up);
      up = parentOf(byKey.get(up));
    }
  }
  return out;
}

/** How long nothing ran; null when something runs or when there is no data (never claim a drop on none). */
export function quietMs({ busy, lastAt, job, now }) {
  if (busy === true || job === true) {
    return null;
  }
  if (!isNum(lastAt)) {
    return null;
  }
  return Math.max(0, now - lastAt);
}

/** Chats with a long job running now: `lj-<id>/state.json` moved in the last 6 h and says running. */
export function runningJobChats(root, now) {
  const out = new Set();
  let names = [];
  try {
    names = fs.readdirSync(root).filter((n) => n.startsWith("lj-"));
  } catch {
    return out;
  }
  for (const n of names) {
    const file = path.join(root, n, "state.json");
    try {
      if (now - fs.statSync(file).mtimeMs > 6 * 3_600_000) {
        continue;
      }
      const st = JSON.parse(fs.readFileSync(file, "utf8"));
      if (st?.status === "running" && typeof st.session === "string") {
        out.add(canon(st.session));
      }
    } catch {} // a job writing its state right now; the next sweep reads it
  }
  return out;
}

const levelOf = (q) =>
  q >= DROP_RED_MS
    ? { quietMs: q, level: "red" }
    : q >= DROP_AMBER_MS
      ? { quietMs: q, level: "amber" }
      : null;

function liveOf(live, key) {
  let l;
  try {
    l = live(key);
  } catch {
    l = null;
  }
  return {
    busy: typeof l?.busy === "boolean" ? l.busy : null,
    lastAt: isNum(l?.lastAt) ? l.lastAt : null,
    job: l?.job === true,
  };
}

/** FORK 2026-12-14: the ids of the decisions still open on the panel (any area), or null when they cannot be read. */
export function openNeedSet(pendingDir) {
  try {
    return new Set(
      Object.values(openItems(pendingDir))
        .flat()
        .map((i) => i.id),
    );
  } catch {
    return null;
  }
}

/**
 * FORK 2026-12-14: a step as the board reads it. A needs-you step whose decision has left the panel (answered,
 * dropped or dismissed) reads as going, so its ticket's live state shows again and an idle ticket turns it dropped;
 * the store keeps it until the butler moves it. openNeeds null or undefined: the step as stored.
 */
export function readStep(step, openNeeds) {
  return step.state === "needs-you" && openNeeds && !openNeeds.has(step.need)
    ? { ...step, state: "going", need: null }
    : step;
}

/** A step that should move and where nothing runs: { quietMs, level } or null. */
export function stepDropped(step, now, live) {
  if (step.state === "parked") {
    return isNum(step.until) && now > step.until
      ? { quietMs: now - step.until, level: "red" }
      : null;
  }
  if (!OPEN_STATES.has(step.state)) {
    return null;
  }
  // FORK 2026-12-14 (stuck guard, cause 1): a claimed step waits for the BUTLER's check, not for its ticket. The
  // ticket's quiet clock turned it red after 2 h and dropped the release card twice (03:06, 05:10). The butler is
  // told at the ticket's wake and at every reminder (stuck-guard.mjs); the step stays "review" on the board.
  if (step.state === "claimed") {
    return null;
  }
  if (step.ticket) {
    const l = liveOf(live, step.ticket.key);
    const q = quietMs({
      busy: l.busy,
      job: l.job,
      now,
      lastAt: Math.max(l.lastAt ?? -Infinity, step.changedAt),
    });
    return q === null ? null : levelOf(q);
  }
  if (step.state === "going" || step.state === "todo") {
    const q = now - step.changedAt;
    return q >= DROP_RED_MS ? { quietMs: q, level: "red" } : null;
  }
  return null;
}

/** The card's state from its steps, first match: needs-you, dropped, going, parked, done. No steps: going. */
export function cardState(card, now, live) {
  const steps = card.steps ?? [];
  if (!steps.length) {
    return "going";
  }
  if (steps.some((s) => s.state === "needs-you")) {
    return "needs-you";
  }
  if (steps.some((s) => stepDropped(s, now, live))) {
    return "dropped";
  }
  if (steps.some((s) => OPEN_STATES.has(s.state))) {
    return "going";
  }
  if (steps.some((s) => s.state === "parked")) {
    return "parked";
  }
  return "done";
}

// ─── outcome: what is true of the work, derived on read ───

/** Worst first: a card shows its worst step, so one finished step never hides a blocker. */
export const OUTCOME_ORDER = Object.freeze([
  "decision",
  "blocked",
  "review",
  "running",
  "verified",
]);

const cut = (s, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * One step's outcome and its plain reason. Verified only from a done step with a proof on a checked card;
 * running only when its ticket's chat is busy or a long job runs for it; any other unfinished step is blocked.
 */
export function stepOutcome(step, card, now, live) {
  if (step.state === "needs-you") {
    return {
      outcome: "decision",
      reason: cut(step.need ? `Needs you: ${step.need}` : "Needs you"),
    };
  }
  if (step.state === "done") {
    if (!clean(step.proof)) {
      return { outcome: "review", reason: "Marked done without proof" };
    }
    if (card?.unchecked) {
      return { outcome: "review", reason: "Filled in afterwards, not checked yet" };
    }
    return { outcome: "verified", reason: cut(`Proof: ${step.proof}`) };
  }
  if (step.state === "claimed") {
    return { outcome: "review", reason: "Reported done, proof not checked yet" };
  }
  if (step.state === "parked") {
    const late = isNum(step.until) && now > step.until;
    return {
      outcome: "blocked",
      reason: cut(`${late ? "Wait overdue" : "Waits for"}: ${step.waitsFor ?? "unknown"}`),
    };
  }
  if (step.ticket) {
    const l = liveOf(live, step.ticket.key);
    if (l.busy === true || l.job) {
      return {
        outcome: "running",
        reason: cut(`Running in ${step.ticket.title || step.ticket.key}`),
      };
    }
    if (l.busy === false) {
      return {
        outcome: "blocked",
        reason: cut(`Stopped: nothing runs in ${step.ticket.title || step.ticket.key}`),
      };
    }
    return {
      outcome: "blocked",
      reason: cut(`Unknown: no live state for ${step.ticket.title || step.ticket.key}`),
    };
  }
  return { outcome: "blocked", reason: "Stopped: no ticket or job runs for it" };
}

/** The card's outcome: its worst step's. No steps: blocked, nothing has been asked of it yet. */
export function cardOutcome(card, now, live) {
  const steps = card.steps ?? [];
  if (!steps.length) {
    return { outcome: "blocked", reason: "No asks recorded yet" };
  }
  let worst = null;
  for (const s of steps) {
    const o = stepOutcome(s, card, now, live);
    if (!worst || OUTCOME_ORDER.indexOf(o.outcome) < OUTCOME_ORDER.indexOf(worst.o.outcome)) {
      worst = { o, s };
    }
  }
  if (worst.o.outcome === "verified") {
    return {
      outcome: "verified",
      reason: steps.length > 1 ? `All ${steps.length} asks done with proof` : worst.o.reason,
    };
  }
  return { outcome: worst.o.outcome, reason: cut(`${worst.s.label}: ${worst.o.reason}`) };
}

// ─── the feed ───

const isFamily = (f) =>
  isObj(f) && typeof f.id === "string" && typeof f.name === "string" && typeof f.color === "string";

function familiesSafe(familiesOf, area) {
  try {
    const r = familiesOf?.(area);
    return isObj(r)
      ? {
          domains: Array.isArray(r.domains) ? r.domains.filter(isFamily) : [],
          lanes: isObj(r.lanes) ? r.lanes : {},
        }
      : null;
  } catch {
    return null;
  }
}

/** The Feed v1 of one area or of all (DESIGN section 4). openNeeds: openNeedSet's ids (readStep), or none. */
export function boardFeed({ dir, areas, area, now, live, familiesOf, openNeeds = null }) {
  const seenAt = readSeen(dir);
  const shown = (Array.isArray(areas) ? areas : []).filter(
    (a) => isObj(a) && isAreaId(a.id) && (area === "all" || a.id === area),
  );
  const families = new Map();
  const cards = [];
  for (const a of shown) {
    const fam = familiesSafe(familiesOf, a.id);
    const ids = new Set();
    for (const d of fam?.domains ?? []) {
      ids.add(d.id);
      if (!families.has(d.id)) {
        families.set(d.id, { id: d.id, name: d.name, color: d.color });
      }
    }
    for (const stored of readBoard(dir, a.id).cards) {
      if (stored.dropped) {
        continue;
      }
      const c = { ...stored, steps: stored.steps.map((s) => readStep(s, openNeeds)) };
      if (c.dismissedAt !== null && now - c.dismissedAt >= DONE_KEEP_MS) {
        continue;
      }
      if (c.doneAt !== null && now - c.doneAt >= DONE_KEEP_MS) {
        continue;
      }
      const withTicket = c.steps.findLast((s) => s.ticket);
      const famId = withTicket ? fam?.lanes[withTicket.ticket.key] : undefined;
      const steps = [];
      for (const s of c.steps) {
        steps.push({ ...s, dropped: stepDropped(s, now, live), ...stepOutcome(s, c, now, live) });
      }
      cards.push({
        id: c.id,
        area: a.id,
        title: c.title,
        state: cardState(c, now, live),
        ...cardOutcome(c, now, live),
        line: c.line,
        lineAt: c.lineAt,
        link: c.link,
        family: typeof famId === "string" && ids.has(famId) ? famId : null,
        createdAt: c.createdAt,
        changedAt: c.changedAt,
        doneAt: c.doneAt,
        dismissedAt: c.dismissedAt,
        dismissedBy: c.dismissedBy,
        reopened: c.reopened,
        discussed: c.discussed,
        new: c.changedAt > seenAt,
        unchecked: c.unchecked,
        steps,
      });
    }
  }
  cards.sort(
    (x, y) =>
      CARD_ORDER.indexOf(x.state) - CARD_ORDER.indexOf(y.state) ||
      y.changedAt - x.changedAt ||
      (x.id < y.id ? -1 : x.id > y.id ? 1 : 0),
  );
  return {
    v: 1,
    now,
    seenAt,
    areas: shown.map((a) => ({ id: a.id, name: String(a.name ?? a.id) })),
    families: [...families.values()],
    cards,
  };
}
