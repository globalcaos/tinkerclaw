/**
 * FORK 2026-12-06 (pending decisions): the decisions that wait for the owner, one store per area.
 *
 * He reads only an area's mega-chat now, not its tickets. A question a ticket has for him is filed here
 * (`openclaw-ticket.mjs need add`); the page shows the open ones in a panel at the top of the mega-chat,
 * each with its options as buttons, and a tap sends the option's text into the TICKET's chat as his prompt.
 * This module is the store and the page server's part of it (createPendingApi), so the tool, the server and
 * the tests run the same code.
 *
 * Files: <dir of the desk file>/pending-decisions/<areaId>.json = { v: 1, items: [item, …] }, private data
 * (never in the repo, never logged in full). An item:
 *   { id: "n-<time base36><4 random base36>", area, ticket, title, why, options: [{label, text}] (2 to 4),
 *     recommended: index | null, before: ISO | null, by, at,
 *     state: "open" | "answered" | "dropped" | "dismissed",
 *     answer?: {option, text, at} | {discuss: true, at}, round?: n (times he undid an answer),
 *     dropped?: {at, by, why?}, dismissed?: {at}, again?: "<why it is back>" }
 * Writes: read, change, write a temp file, rename, under a short lock (the tool and the page server both
 * write). Each write prunes answered, dropped and dismissed items older than 14 days. A malformed file reads
 * as empty and is copied to `.bad-<ms>` before the first write over it.
 *
 * FORK 2026-12-06 (need dismiss, contract C8): he closes a card he will not answer with Dismiss on the panel.
 * Dismissed is seen, not answered: nothing reaches the ticket. A dismissed item makes addItem refuse the same
 * ticket and title again unless the input says why it is back (`again`). A guard's held step is no item, so its
 * card is only hidden, in `_hidden.json` = { v: 1, hidden: { <areaId>: { <guard id>: { at, ticket, title } } } };
 * the step stays held.
 *
 * FORK 2026-12-06 (report acts): the owner's Read marks on the butler's answers live here too, in `_read.json`
 * = { v: 1, read: { <session key>: { <message key>: <mark> } } }. The desk file's choices are
 * last-writer-wins per page, so a mark set on the phone would be wiped by the desktop; here it is one shared file.
 * A mark is { at, by: "owner" | "butler", why?, note?, title?, task? } (round 1 wrote a bare ms, read as the
 * owner's): his Dismiss, or the butler folding a report with a reason (openclaw-ticket.mjs `report collapse`).
 * The message key of a report is reportKeyOf, the page's own key, so the tool and the page name it alike.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const LIMITS = Object.freeze({
  title: 80,
  why: 600,
  label: 40,
  text: 300,
  minOptions: 2,
  maxOptions: 4,
  openPerArea: 30,
});
const KEEP_MS = 14 * 86_400_000;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 10_000;
const AREA_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KEY_MAX = 300;
// Each root's last sweep. The leading `_` keeps it out of the area ids (AREA_RE): an area named "Sweeps" has the id
// `sweeps`, and a plain sweeps.json would be that area's item file.
const SWEEPS = "_sweeps.json";
// FORK 2026-12-06 (report acts): the Read marks, kept out of the area ids by the same `_`.
const READ = "_read.json";
export const READ_LIMITS = Object.freeze({ perSession: 400, keepMs: 90 * 86_400_000 });
const MESSAGE_KEY_RE = /^[A-Za-z0-9:._-]{1,96}$/;
// FORK 2026-12-06 (need dismiss, C8): the guard cards he hid, kept out of the area ids by the same `_`.
const HIDDEN = "_hidden.json";
export const HIDDEN_LIMITS = Object.freeze({ perArea: 200, keepMs: 14 * 86_400_000, title: 120 });
const GUARD_ID_RE = /^[A-Za-z0-9:._-]{1,120}$/;
const TOPIC_DISMISSALS = "_topic-dismissals.json";
const isTopic = (id) => typeof id === "string" && /^t-[0-9a-z]{4,24}$/.test(id);
/** The longest `again` line an item keeps. */
export const AGAIN_MAX = 200;
/** How long GET /api/pending lists a dismissed item, so the page can offer to restore it. */
export const DISMISSED_SHOW_MS = 48 * 3_600_000;

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const clean = (s) => (typeof s === "string" ? s.trim() : "");
const iso = (now) => new Date(now).toISOString();

export const isAreaId = (id) => typeof id === "string" && AREA_RE.test(id);

export function pendingDirFor(deskFile) {
  return path.join(path.dirname(deskFile), "pending-decisions");
}

const areaFile = (dir, areaId) => path.join(dir, `${areaId}.json`);

// ─── the option grammar and the command guard ───

// Copied from tinker-ui/src/choices-block.ts (isCommandLikeChoice, parseChoices): change both together,
// and keep the test table in pending-decisions.test.mjs equal to the one in choices-block.test.ts.
/** A guard grant: the whole word `allow`, then a token that holds a hyphen or a digit. */
const GRANT_RE = /\ballow\s+\S*[-\d]/i;
/** The gateway's own test for a command token anywhere in a message (src/auto-reply/command-detection.ts). */
const COMMAND_TOKEN_RE = /(?:^|\s)[/!][a-z]/i;

/**
 * True when a text holds a command, which a tap must never send as the owner's prompt: it starts with `/`
 * or `!` (a page or gateway command, a path, or `!cmd`, which the gateway runs as a shell command), it has
 * a `/word` or `!word` after a space (the gateway applies inline directives such as `/elevated` anywhere in
 * a message), or it holds a guard grant (`allow JEV-…`, `allow AEGIS-…`, any `allow <token with a hyphen or
 * digit>`). The guards read his prompt as evidence and his `allow <code>` releases a held step, so an agent
 * must never file such an option. Leading spaces and zero-width marks are skipped first.
 */
export function isCommandShaped(text) {
  const t = String(text ?? "").replace(/^[\s​-‏⁠]+/, "");
  return /^[/!]/.test(t) || COMMAND_TOKEN_RE.test(t) || GRANT_RE.test(t);
}

/**
 * One option line of a `choices` block: a leading `*` marks the recommended one; `label => text` sends
 * `text`; with no `=>` (or an empty side) the text is the label. An empty line gives empty strings.
 */
export function parseOptionLine(line) {
  let rest = String(line ?? "").trim();
  let recommended = false;
  if (rest.startsWith("*")) {
    rest = rest.slice(1).trimStart();
    recommended = true;
  }
  const arrow = rest.indexOf("=>");
  const label = arrow < 0 ? "" : rest.slice(0, arrow).trim();
  const text = arrow < 0 ? "" : rest.slice(arrow + 2).trim();
  return label && text ? { label, text, recommended } : { label: rest, text: rest, recommended };
}

// ─── reading ───

/** { status: "absent" | "ok" | "malformed" | "unreadable", items }. */
function readDoc(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { status: e?.code === "ENOENT" ? "absent" : "unreadable", items: [] };
  }
  try {
    const doc = JSON.parse(raw);
    if (isObj(doc) && doc.v === 1 && Array.isArray(doc.items)) {
      return { status: "ok", items: doc.items.filter((i) => isObj(i) && typeof i.id === "string") };
    }
  } catch {}
  return { status: "malformed", items: [] };
}

/** The area's document; a missing, unreadable or malformed file (or a bad area id) is empty, never a throw. */
export function readArea(dir, areaId) {
  if (!isAreaId(areaId)) {
    return { v: 1, items: [] };
  }
  return { v: 1, items: readDoc(areaFile(dir, areaId)).items };
}

/** Items with an answer-before time first (soonest first), then the oldest filed first. */
export function sortOpen(items) {
  const t = (s) => {
    const n = Date.parse(s ?? "");
    return Number.isFinite(n) ? n : null;
  };
  return items.toSorted((a, b) => {
    const ab = t(a.before);
    const bb = t(b.before);
    if (ab !== null || bb !== null) {
      if (ab === null) {
        return 1;
      }
      if (bb === null) {
        return -1;
      }
      if (ab !== bb) {
        return ab - bb;
      }
    }
    return (t(a.at) ?? 0) - (t(b.at) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

/** The area files of the directory, by id, in name order. */
export function areaIds(dir) {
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

/** { <areaId>: [open items, sorted] } for every area file. */
export function openItems(dir) {
  const out = {};
  for (const id of areaIds(dir)) {
    out[id] = sortOpen(readArea(dir, id).items.filter((i) => i.state === "open"));
  }
  return out;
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

/** When an item left the panel: its answer, its drop or its dismissal; else when it was filed. */
export const endedAt = (i) =>
  Date.parse(
    i.state === "answered"
      ? i.answer?.at
      : i.state === "dropped"
        ? i.dropped?.at
        : i.state === "dismissed"
          ? i.dismissed?.at
          : "",
  ) ||
  Date.parse(i.at ?? "") ||
  0;

/** Answered, dropped and dismissed items older than 14 days leave the file. */
export function prune(items, now) {
  return items.filter((i) => i.state === "open" || now - endedAt(i) < KEEP_MS);
}

/**
 * Read, change, write the area file under the lock. change(items) -> { items, result } or { refuse }.
 * -> the result, or { ok: false, why } ("bad-area", "busy", "unreadable", or the refusal).
 */
function mutateArea(dir, areaId, now, change) {
  if (!isAreaId(areaId)) {
    return { ok: false, why: "bad-area" };
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = areaFile(dir, areaId);
  const done = withLock(file, () => {
    const cur = readDoc(file);
    if (cur.status === "unreadable") {
      return { ok: false, why: "unreadable" };
    }
    const r = change(cur.items.map((i) => ({ ...i })));
    if (r.refuse) {
      return { ok: false, why: r.refuse, ...r.extra };
    }
    if (cur.status === "malformed") {
      fs.copyFileSync(file, `${file}.bad-${now}`);
    }
    writeJson(file, { v: 1, items: prune(r.items, now) });
    return r.result;
  });
  return done ? done.value : { ok: false, why: "busy" };
}

const newId = (now) =>
  `n-${Math.max(0, Math.floor(now)).toString(36)}${crypto
    .randomInt(36 ** 4)
    .toString(36)
    .padStart(4, "0")}`;

const tooLong = (what, s, max) => `${what} is ${s.length} characters, ${max} at most`;

/** The item input checked against every limit. -> { item fields } or { why }. */
export function checkInput(input, now) {
  const area = clean(input?.area);
  const ticket = clean(input?.ticket);
  const by = clean(input?.by);
  const title = clean(input?.title);
  const why = clean(input?.why);
  if (!isAreaId(area)) {
    return { why: `the area id ${JSON.stringify(area)} is not a slug` };
  }
  if (!ticket || ticket.length > KEY_MAX) {
    return { why: "the ticket key is missing" };
  }
  if (!by || by.length > KEY_MAX) {
    return { why: "the filer's session key is missing" };
  }
  if (!title) {
    return { why: "the title is empty" };
  }
  if (title.length > LIMITS.title) {
    return { why: tooLong("the title", title, LIMITS.title) };
  }
  // The Discuss button types the title into his prompt, so it follows the options' rule.
  if (isCommandShaped(title)) {
    return {
      why: `the title "${title.slice(0, 60)}" holds a command (a word that starts with / or !, or "allow" and a code); Discuss types it into his prompt, so write it in plain words`,
    };
  }
  if (!why) {
    return { why: "the why is empty: say in two or three sentences what he is deciding" };
  }
  if (why.length > LIMITS.why) {
    return { why: tooLong("the why", why, LIMITS.why) };
  }
  const raw = Array.isArray(input?.options) ? input.options : [];
  if (raw.length < LIMITS.minOptions || raw.length > LIMITS.maxOptions) {
    return {
      why: `${raw.length} options: give ${LIMITS.minOptions} to ${LIMITS.maxOptions}`,
    };
  }
  const options = [];
  for (const [i, o] of raw.entries()) {
    const n = `option ${i + 1}`;
    const label = clean(o?.label);
    const text = clean(o?.text);
    if (!label || !text) {
      return { why: `${n} is empty` };
    }
    if (label.length > LIMITS.label) {
      return {
        why: `${n}: ${tooLong("its label", label, LIMITS.label)}; write "short label => the full text"`,
      };
    }
    if (text.length > LIMITS.text) {
      return { why: `${n}: ${tooLong("its text", text, LIMITS.text)}` };
    }
    if (isCommandShaped(text)) {
      return {
        why: `${n}: its text "${text.slice(0, 60)}" is a command (it starts with / or !, has a word that starts with / or !, or holds "allow" and a code); a tap sends it as his own prompt, so an option may never be one. Name a file without its leading slash`,
      };
    }
    options.push({ label, text });
  }
  const rec = input?.recommended ?? null;
  if (rec !== null && !(Number.isInteger(rec) && rec >= 0 && rec < options.length)) {
    return { why: `the recommended option ${rec} is not one of the ${options.length}` };
  }
  let before = null;
  if (input?.before != null && input.before !== "") {
    const t = Date.parse(input.before);
    if (!Number.isFinite(t)) {
      return { why: `the answer-before time ${JSON.stringify(input.before)} is not a time` };
    }
    if (t <= now) {
      return { why: `the answer-before time ${iso(t)} is in the past` };
    }
    before = iso(t);
  }
  return { fields: { area, ticket, title, why, options, recommended: rec, before, by } };
}

/** A copy of the item without the fields of a state it left. */
const without = (item, ...fields) => {
  const out = { ...item };
  for (const f of fields) {
    delete out[f];
  }
  return out;
};

/**
 * File an item. An OPEN item of the same ticket with the same title (trimmed, any case) is replaced in place:
 * same id, new `at`. -> { ok: true, item, replaced } or { ok: false, why }.
 *
 * FORK 2026-12-06 (need dismiss, C8): with no open one, a DISMISSED item of the same ticket and title refuses
 * it, { ok: false, why: "dismissed", at, id }, so an agent does not file again by habit what he set aside. With
 * `again` (one line, why it is back: oneLine, 200 characters; empty or a command is "bad-again") the dismissed
 * item is reopened in place, same id, new `at`, the new fields and `again`: { ok: true, item, reopened: true }.
 * An `again` with nothing dismissed is not stored; an open item replaced keeps the `again` it had only when the
 * new input carries one too.
 */
export function addItem(dir, input, now) {
  const checked = checkInput(input, now);
  if (checked.why) {
    return { ok: false, why: checked.why };
  }
  const f = checked.fields;
  let again = null;
  if (input?.again !== undefined && input?.again !== null) {
    again = oneLine(input.again, AGAIN_MAX);
    if (!again) {
      return { ok: false, why: "bad-again" };
    }
  }
  const same = (i) =>
    i.ticket === f.ticket && clean(i.title).toLowerCase() === f.title.toLowerCase();
  return mutateArea(dir, f.area, now, (items) => {
    const at = iso(now);
    const idx = items.findIndex((i) => i.state === "open" && same(i));
    if (idx >= 0) {
      const kept = again && items[idx].again ? { again: items[idx].again } : {};
      const item = { id: items[idx].id, ...f, at, state: "open", ...kept };
      items[idx] = item;
      return { items, result: { ok: true, item, replaced: true } };
    }
    const open = items.filter((i) => i.state === "open").length;
    const full = {
      refuse: `the panel of this area already holds ${open} open items, ${LIMITS.openPerArea} at most: drop one first`,
    };
    const gone = items
      .map((i, n) => [i, n])
      .filter(([i]) => i.state === "dismissed" && same(i))
      .toSorted(([a], [b]) => endedAt(b) - endedAt(a))[0];
    if (gone) {
      const [old, n] = gone;
      if (!again) {
        return {
          refuse: "dismissed",
          extra: { at: old.dismissed?.at ?? iso(endedAt(old)), id: old.id },
        };
      }
      if (open >= LIMITS.openPerArea) {
        return full;
      }
      const item = { id: old.id, ...f, at, state: "open", again };
      items[n] = item;
      return { items, result: { ok: true, item, reopened: true } };
    }
    if (open >= LIMITS.openPerArea) {
      return full;
    }
    const item = { id: newId(now), ...f, at, state: "open" };
    return { items: [...items, item], result: { ok: true, item, replaced: false } };
  });
}

/**
 * Mark an open item answered with option `optionIndex`, or with `"discuss"`: FORK 2026-12-08 (needs undo) his own reply
 * in the mega-chat, sent from a Discuss draft and taken by the gateway, answers it too (no option text is recorded).
 * -> { ok, item } or { ok: false, why }.
 */
export function answerItem(dir, areaId, id, optionIndex, now, revision) {
  return mutateArea(dir, areaId, now, (items) => {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) {
      return { refuse: "no-such" };
    }
    if (items[i].state !== "open") {
      return { refuse: "not-open" };
    }
    if (revision && (items[i].at !== revision.at || (items[i].round ?? 0) !== revision.round)) {
      return { refuse: "stale" };
    }
    const opts = Array.isArray(items[i].options) ? items[i].options : [];
    const discuss = optionIndex === "discuss";
    if (
      !discuss &&
      (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= opts.length)
    ) {
      return { refuse: "bad-option" };
    }
    const item = {
      ...without(items[i], "again"),
      state: "answered",
      answer: discuss
        ? { discuss: true, at: iso(now) }
        : { option: optionIndex, text: opts[optionIndex].text, at: iso(now) },
    };
    items[i] = item;
    return { items, result: { ok: true, item } };
  });
}

/**
 * FORK 2026-12-08 (needs undo): his Undo of an answer. Only the answer the page took is undone: `at` must be that
 * answer's time, else a later act came first ("stale"). An open item with the same ticket and title (the ticket filed
 * it again meanwhile) refuses it ("replaced"). The item is open again with `round` one higher, so a new tap on the
 * same option sends with a new idempotency key. Nothing already sent is taken back. -> { ok: true, item } or
 * { ok: false, why } ("no-such", "not-answered", "stale", "replaced", "full", "bad-area", "busy", "unreadable").
 */
export function reopenItem(dir, areaId, id, at, now) {
  return mutateArea(dir, areaId, now, (items) => {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) {
      return { refuse: "no-such" };
    }
    const cur = items[i];
    if (cur.state !== "answered") {
      return { refuse: "not-answered" };
    }
    if (typeof at !== "string" || cur.answer?.at !== at) {
      return { refuse: "stale" };
    }
    const title = clean(cur.title).toLowerCase();
    if (
      items.some(
        (x) =>
          x.state === "open" && x.ticket === cur.ticket && clean(x.title).toLowerCase() === title,
      )
    ) {
      return { refuse: "replaced" };
    }
    if (items.filter((x) => x.state === "open").length >= LIMITS.openPerArea) {
      return { refuse: "full" };
    }
    const round = Number.isInteger(cur.round) && cur.round > 0 ? cur.round + 1 : 1;
    const item = { ...without(cur, "answer"), state: "open", round };
    items[i] = item;
    return { items, result: { ok: true, item } };
  });
}

/**
 * Take an open item off the panel; a dismissed one may be dropped too (C8). -> { ok, item } or { ok: false, why:
 * "no-such" | "not-open" }.
 */
export function dropItem(dir, areaId, id, by, why, now) {
  return mutateArea(dir, areaId, now, (items) => {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) {
      return { refuse: "no-such" };
    }
    if (items[i].state !== "open" && items[i].state !== "dismissed") {
      return { refuse: "not-open" };
    }
    const reason = clean(why).slice(0, LIMITS.why);
    const item = {
      ...without(items[i], "again", "dismissed"),
      state: "dropped",
      dropped: { at: iso(now), by: clean(by), ...(reason ? { why: reason } : {}) },
    };
    items[i] = item;
    return { items, result: { ok: true, item } };
  });
}

/**
 * FORK 2026-12-06 (need dismiss, C8): his Dismiss on a card of the panel. Seen, not answered: the item leaves the
 * panel and nothing reaches the ticket. -> { ok: true, item } or { ok: false, why } ("no-such", "not-open",
 * "stale", "bad-area", "busy", "unreadable"). With a revision, compare the filed time and round under lock.
 */
export function dismissItem(dir, areaId, id, now, revision) {
  return mutateArea(dir, areaId, now, (items) => {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) {
      return { refuse: "no-such" };
    }
    if (items[i].state !== "open") {
      return { refuse: "not-open" };
    }
    if (revision && (items[i].at !== revision.at || (items[i].round ?? 0) !== revision.round)) {
      return { refuse: "stale" };
    }
    const item = { ...without(items[i], "again"), state: "dismissed", dismissed: { at: iso(now) } };
    items[i] = item;
    return { items, result: { ok: true, item } };
  });
}

/**
 * FORK 2026-12-06 (need dismiss, C8): his undo of a Dismiss. The item is open again with its fields and its `at`
 * as they were. FORK 2026-12-08 (needs undo): with `at`, only the dismissal made at that time is undone ("stale"
 * otherwise). -> { ok: true, item } or { ok: false, why } ("no-such", "not-dismissed", "stale", "full", "bad-area",
 * "busy", "unreadable").
 */
export function restoreItem(dir, areaId, id, now, at) {
  return mutateArea(dir, areaId, now, (items) => {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) {
      return { refuse: "no-such" };
    }
    if (items[i].state !== "dismissed") {
      return { refuse: "not-dismissed" };
    }
    if (at !== undefined && items[i].dismissed?.at !== at) {
      return { refuse: "stale" };
    }
    if (items.filter((x) => x.state === "open").length >= LIMITS.openPerArea) {
      return { refuse: "full" };
    }
    const item = { ...without(items[i], "dismissed"), state: "open" };
    items[i] = item;
    return { items, result: { ok: true, item } };
  });
}

/** { <areaId>: [items dismissed in the last 48 hours, the newest first] } for every area file. */
export function recentlyDismissed(dir, now) {
  const out = {};
  for (const id of areaIds(dir)) {
    out[id] = readArea(dir, id)
      .items.filter((i) => i.state === "dismissed" && now - endedAt(i) < DISMISSED_SHOW_MS)
      .toSorted((a, b) => endedAt(b) - endedAt(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return out;
}

/** Where an item id lives: its area id, or null. */
export function findItem(dir, id) {
  for (const area of areaIds(dir)) {
    const item = readArea(dir, area).items.find((i) => i.id === id);
    if (item) {
      return { area, item };
    }
  }
  return null;
}

/** The sweeps file: { roots, unswept }, each {} when the file does not hold it. */
function readSweeps(file) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return {
    roots: isObj(doc?.roots) ? doc.roots : {},
    unswept: isObj(doc?.unswept) ? doc.unswept : {},
  };
}

const sweepTime = (roots, rootKey) => {
  const t = Date.parse(roots[rootKey] ?? "");
  return Number.isFinite(t) ? t : null;
};

/**
 * What this root's next sweep looks back to: `previous`, the time of its previous sweep (ms, or null for none), and
 * `unswept`, the older mark of each ticket whose history that sweep could not read: { <ticket key>: <ms or null> }.
 */
export function sweepMarksOf(dir, rootKey) {
  const { roots, unswept } = readSweeps(path.join(dir, SWEEPS));
  return { previous: sweepTime(roots, rootKey), unswept: { ...unswept[rootKey] } };
}

/**
 * The butler's sweep mark: the time of this root's previous sweep (ms, or null for none), and this sweep's
 * time stored in its place, with the tickets it leaves unswept (sweepMarksOf). -> { previous } ; previous is null
 * when the mark could not be taken either.
 */
export function takeSweepMark(dir, rootKey, now, unswept = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SWEEPS);
  const done = withLock(file, () => {
    const doc = readSweeps(file);
    const left = without(doc.unswept, rootKey);
    if (Object.keys(unswept).length) {
      left[rootKey] = unswept;
    }
    writeJson(file, {
      v: 1,
      roots: { ...doc.roots, [rootKey]: iso(now) },
      ...(Object.keys(left).length ? { unswept: left } : {}),
    });
    return sweepTime(doc.roots, rootKey);
  });
  return { previous: done ? done.value : null };
}

// ─── the Read marks ───

const isSessionKey = (k) => typeof k === "string" && k.trim() !== "" && k.length <= KEY_MAX;
export const isMessageKey = (k) => typeof k === "string" && MESSAGE_KEY_RE.test(k);

// FORK 2026-12-06 (report acts, round 2): a mark says who folded the report and, for the butler, why. He reads
// the butler's folds as a hint and the butler reads his dismissals as "seen": both need the name of the report.
/** Why the butler may fold a report. */
export const MARK_WHYS = Object.freeze(["obsolete", "answered", "overtaken"]);
/** The longest text each field of a mark keeps. */
export const MARK_TEXT_MAX = Object.freeze({ note: 200, title: 120, task: 140 });

/**
 * A text for one line: whitespace collapsed, cut to `max` characters (at a word end with `wordEnd`, when the
 * cut falls inside a word that does not start the text). "" for a non-string, an empty text, or a text that
 * reads as a command (isCommandShaped): it would be shown to the butler and to him as words, never run.
 */
export function oneLine(text, max, { wordEnd = false } = {}) {
  const t = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!t || isCommandShaped(t)) {
    return "";
  }
  if (t.length <= max) {
    return t;
  }
  let cut = t.slice(0, max);
  if (wordEnd && t[max] !== " ") {
    const sp = cut.lastIndexOf(" ");
    if (sp > 0) {
      cut = cut.slice(0, sp);
    }
  }
  return cut.trimEnd();
}

/** A stored mark as { at, by, why?, note?, title?, task? }, or null when it is not one. A number is round 1's. */
function markOf(v) {
  if (Number.isFinite(v)) {
    return { at: v, by: "owner" };
  }
  if (!isObj(v) || !Number.isFinite(v.at)) {
    return null;
  }
  const by = v.by === "butler" ? "butler" : "owner";
  const m = { at: v.at, by };
  if (by === "butler") {
    if (!MARK_WHYS.includes(v.why)) {
      return null;
    }
    m.why = v.why;
    const note = oneLine(v.note, MARK_TEXT_MAX.note);
    if (note) {
      m.note = note;
    }
  }
  for (const f of ["title", "task"]) {
    const t = oneLine(v[f], MARK_TEXT_MAX[f]);
    if (t) {
      m[f] = t;
    }
  }
  return m;
}

/** Two marks say the same, whatever their times. */
const sameMark = (a, b) =>
  a.by === b.by && a.why === b.why && a.note === b.note && a.title === b.title && a.task === b.task;

/** { status, read: Map<session, Map<message key, mark>> } with every bad entry left out. */
function readMarksDoc(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { status: e?.code === "ENOENT" ? "absent" : "unreadable", read: new Map() };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {}
  if (!isObj(doc) || doc.v !== 1 || !isObj(doc.read)) {
    return { status: "malformed", read: new Map() };
  }
  // Maps, and objects built by Object.fromEntries: a key such as `__proto__` stays a plain key.
  const read = new Map();
  for (const [session, marks] of Object.entries(doc.read)) {
    if (!isSessionKey(session) || !isObj(marks)) {
      continue;
    }
    const kept = [];
    for (const [k, v] of Object.entries(marks)) {
      const m = isMessageKey(k) ? markOf(v) : null;
      if (m) {
        kept.push([k, m]);
      }
    }
    if (kept.length) {
      read.set(session, new Map(kept));
    }
  }
  return { status: "ok", read };
}

/** Marks by time, oldest first (the key breaks a tie). */
const byTime = (marks) =>
  [...marks].toSorted(([ka, a], [kb, b]) => a.at - b.at || (ka < kb ? -1 : ka > kb ? 1 : 0));

/** { <session key>: [message keys, oldest mark first] }; a missing or malformed file is {}, never a throw. */
export function readMarks(dir) {
  return Object.fromEntries(
    [...readMarksDoc(path.join(dir, READ)).read].map(([session, marks]) => [
      session,
      byTime(marks).map(([k]) => k),
    ]),
  );
}

/**
 * { <session key>: { <message key>: { at, by, why?, note?, title?, task? } } }, oldest mark first; a round-1
 * mark (a number) reads as { at, by: "owner" }. A missing or malformed file is {}, never a throw.
 */
export function readMarkInfo(dir) {
  return Object.fromEntries(
    [...readMarksDoc(path.join(dir, READ)).read].map(([session, marks]) => [
      session,
      Object.fromEntries(byTime(marks)),
    ]),
  );
}

/** The mark `meta` asks for, or { why } when it cannot be one. */
function markFromMeta(meta, now) {
  const m = isObj(meta) ? meta : {};
  if (m.by !== undefined && m.by !== "owner" && m.by !== "butler") {
    return { why: "bad-by" };
  }
  if (m.by === "butler" && !MARK_WHYS.includes(m.why)) {
    return { why: "bad-why" };
  }
  const mark = markOf({ ...m, at: now, by: m.by ?? "owner" });
  return mark ? { mark } : { why: "bad-why" };
}

/**
 * Fold one report (`read: true`) or unfold it (`false`). `meta` = { by?, why?, note?, title?, task? }: no meta,
 * or no `by`, is the owner's mark; a butler's mark needs a `why` of MARK_WHYS. Texts are cleaned (oneLine), never
 * refused. A mark set again replaces the one there; when it says the same (by, why and the texts) nothing
 * changes and it keeps its first time. Each write drops the marks older than 90 days and keeps at most 400 per
 * session, the oldest going first. -> { ok: true, changed } or { ok: false, why } ("bad-session", "bad-key",
 * "bad-read", "bad-by", "bad-why", "busy", "unreadable").
 */
export function setRead(dir, sessionKey, messageKey, read, now, meta) {
  if (!isSessionKey(sessionKey)) {
    return { ok: false, why: "bad-session" };
  }
  if (!isMessageKey(messageKey)) {
    return { ok: false, why: "bad-key" };
  }
  if (typeof read !== "boolean") {
    return { ok: false, why: "bad-read" };
  }
  const want = read ? markFromMeta(meta, now) : {};
  if (want.why) {
    return { ok: false, why: want.why };
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, READ);
  const done = withLock(file, () => {
    const cur = readMarksDoc(file);
    if (cur.status === "unreadable") {
      return { ok: false, why: "unreadable" };
    }
    let pruned = false;
    const next = new Map();
    for (const [session, marks] of cur.read) {
      const kept = [...marks].filter(([, m]) => now - m.at < READ_LIMITS.keepMs);
      pruned ||= kept.length !== marks.size;
      if (kept.length) {
        next.set(session, new Map(kept));
      }
    }
    const mine = next.get(sessionKey) ?? new Map();
    const had = mine.get(messageKey);
    const changed = read ? !had || !sameMark(had, want.mark) : !!had;
    if (read && changed) {
      // the new mark stays; the oldest of the others go past the cap
      mine.delete(messageKey);
      const others = byTime(mine).slice(-(READ_LIMITS.perSession - 1));
      next.set(sessionKey, new Map([...others, [messageKey, want.mark]]));
    } else if (!read && had) {
      mine.delete(messageKey);
      if (mine.size === 0) {
        next.delete(sessionKey);
      }
    }
    if (changed || pruned) {
      if (cur.status === "malformed") {
        fs.copyFileSync(file, `${file}.bad-${now}`);
      }
      const doc = [...next].map(([session, marks]) => [session, Object.fromEntries(marks)]);
      writeJson(file, { v: 1, read: Object.fromEntries(doc) });
    }
    return { ok: true, changed };
  });
  return done ? done.value : { ok: false, why: "busy" };
}

// ─── the receipts: has he seen a report, and has he read it (FORK 2026-12-13, response receipts) ───

// FORK 2026-12-13 (response receipts, objective card t-mxltzv1y971s): a fold is not a reading. The butler folds a
// report it thinks is settled, and his Dismiss folds one he has read; the page could not tell "he has read it" from
// "it was put away". A receipt is his own act on a page, kept apart from the fold mark: `glimpsed` (the page saw him
// look at the report's head long enough) or `read` (his Read tick, or his Dismiss). A receipt is tied to the report
// key, which changes when the answer's words change, so a new answer is unread again. Only a page writes one; the
// butler's `report collapse` and any other automatic fold never do.
//
// `_receipts.json` = { v: 1, receipts: { <session key>: { <report key>: <receipt> } }, ids: { <id>: <ms> } }.
// A receipt = { state: "glimpsed" | "read", at, by: "owner", user, glimpsedAt? }: `user` is the seat whose store
// this is ("owner" for the owner's own desk); `glimpsedAt` keeps the glimpse a `read` replaced, so an Undo of the
// tick goes back to it. `ids` remembers each write's idempotency key, so a page that sends again after a lost answer
// writes once.
const RECEIPTS = "_receipts.json";
export const RECEIPT_LIMITS = Object.freeze({
  perSession: 400,
  keepMs: 90 * 86_400_000,
  ids: 2_000,
  idKeepMs: 7 * 86_400_000,
});
export const RECEIPT_STATES = Object.freeze(["glimpsed", "read"]);
const RECEIPT_ID_RE = /^[A-Za-z0-9._:-]{8,80}$/;
const USER_RE = /^[A-Za-z0-9._:@-]{1,120}$/;
export const isReceiptId = (id) => typeof id === "string" && RECEIPT_ID_RE.test(id);

/** A stored receipt, or null when it is not one. */
function receiptOf(v) {
  if (!isObj(v) || !RECEIPT_STATES.includes(v.state) || !Number.isFinite(v.at)) {
    return null;
  }
  const r = {
    state: v.state,
    at: v.at,
    by: "owner",
    user: typeof v.user === "string" && USER_RE.test(v.user) ? v.user : "owner",
  };
  if (v.state === "read" && Number.isFinite(v.glimpsedAt)) {
    r.glimpsedAt = v.glimpsedAt;
  }
  return r;
}

/** { status, receipts: Map<session, Map<key, receipt>>, ids: Map<id, ms> }, every bad entry left out. */
function readReceiptsDoc(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return {
      status: e?.code === "ENOENT" ? "absent" : "unreadable",
      receipts: new Map(),
      ids: new Map(),
    };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {}
  if (!isObj(doc) || doc.v !== 1 || !isObj(doc.receipts)) {
    return { status: "malformed", receipts: new Map(), ids: new Map() };
  }
  const receipts = new Map();
  for (const [session, byKey] of Object.entries(doc.receipts)) {
    if (!isSessionKey(session) || !isObj(byKey)) {
      continue;
    }
    const kept = [];
    for (const [k, v] of Object.entries(byKey)) {
      const r = isMessageKey(k) ? receiptOf(v) : null;
      if (r) {
        kept.push([k, r]);
      }
    }
    if (kept.length) {
      receipts.set(session, new Map(kept));
    }
  }
  const ids = new Map(
    Object.entries(isObj(doc.ids) ? doc.ids : {}).filter(
      ([id, at]) => isReceiptId(id) && Number.isFinite(at),
    ),
  );
  return { status: "ok", receipts, ids };
}

/**
 * { <session key>: { <report key>: { state, at } } }, what the page reads (GET /api/pending, `event: pending`,
 * field `receipts`). A missing or malformed file is {}, never a throw.
 */
export function readReceipts(dir) {
  return Object.fromEntries(
    [...readReceiptsDoc(path.join(dir, RECEIPTS)).receipts].map(([session, byKey]) => [
      session,
      Object.fromEntries(byTime(byKey).map(([k, r]) => [k, { state: r.state, at: r.at }])),
    ]),
  );
}

/**
 * His receipt on one report. `state`: "glimpsed" (the page saw him look), "read" (his tick or his Dismiss), or
 * "none" (the Undo of his tick). Rules: a glimpse never lowers a read, and a second glimpse keeps the first one's
 * time; "none" takes away only a read, back to the glimpse it replaced when there was one, else to nothing; it never
 * takes away a glimpse. `id`, when given, is the write's idempotency key: an id already taken changes nothing.
 * `user` is the seat ("owner" for the owner's desk). Each write drops receipts older than 90 days and keeps at most
 * 400 per session, and forgets ids older than 7 days (2000 at most).
 * -> { ok: true, changed, state } (state: what the report has now, "unseen" for none) or { ok: false, why }
 * ("bad-session", "bad-key", "bad-state", "bad-id", "busy", "unreadable").
 */
export function setReceipt(dir, sessionKey, messageKey, state, now, { id, user } = {}) {
  if (!isSessionKey(sessionKey)) {
    return { ok: false, why: "bad-session" };
  }
  if (!isMessageKey(messageKey)) {
    return { ok: false, why: "bad-key" };
  }
  if (state !== "glimpsed" && state !== "read" && state !== "none") {
    return { ok: false, why: "bad-state" };
  }
  if (id !== undefined && id !== null && !isReceiptId(id)) {
    return { ok: false, why: "bad-id" };
  }
  const who = typeof user === "string" && USER_RE.test(user) ? user : "owner";
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, RECEIPTS);
  const done = withLock(file, () => {
    const cur = readReceiptsDoc(file);
    if (cur.status === "unreadable") {
      return { ok: false, why: "unreadable" };
    }
    let pruned = false;
    const next = new Map();
    for (const [session, byKey] of cur.receipts) {
      const kept = [...byKey].filter(([, r]) => now - r.at < RECEIPT_LIMITS.keepMs);
      pruned ||= kept.length !== byKey.size;
      if (kept.length) {
        next.set(session, new Map(kept));
      }
    }
    const ids = new Map([...cur.ids].filter(([, at]) => now - at < RECEIPT_LIMITS.idKeepMs));
    pruned ||= ids.size !== cur.ids.size;
    const mine = next.get(sessionKey) ?? new Map();
    const had = mine.get(messageKey) ?? null;
    const stateOf = (r) => r?.state ?? "unseen";
    if (id && ids.has(id)) {
      return { ok: true, changed: false, state: stateOf(had), repeat: true };
    }
    let want = had;
    if (state === "glimpsed" && !had) {
      want = { state: "glimpsed", at: now, by: "owner", user: who };
    } else if (state === "read" && had?.state !== "read") {
      want = {
        state: "read",
        at: now,
        by: "owner",
        user: who,
        ...(had?.state === "glimpsed" ? { glimpsedAt: had.at } : {}),
      };
    } else if (state === "none" && had?.state === "read") {
      want = Number.isFinite(had.glimpsedAt)
        ? { state: "glimpsed", at: had.glimpsedAt, by: "owner", user: had.user }
        : null;
    }
    const changed = want !== had;
    if (changed) {
      mine.delete(messageKey);
      if (want) {
        const others = byTime(mine).slice(-(RECEIPT_LIMITS.perSession - 1));
        next.set(sessionKey, new Map([...others, [messageKey, want]]));
      } else if (mine.size === 0) {
        next.delete(sessionKey);
      } else {
        next.set(sessionKey, mine);
      }
    }
    if (id) {
      ids.set(id, now);
    }
    if (changed || pruned || id) {
      if (cur.status === "malformed") {
        fs.copyFileSync(file, `${file}.bad-${now}`);
      }
      const keptIds = [...ids].toSorted((a, b) => a[1] - b[1]).slice(-RECEIPT_LIMITS.ids);
      const doc = [...next].map(([session, byKey]) => [session, Object.fromEntries(byKey)]);
      writeJson(file, {
        v: 1,
        receipts: Object.fromEntries(doc),
        ids: Object.fromEntries(keptIds),
      });
    }
    return { ok: true, changed, state: stateOf(want) };
  });
  return done ? done.value : { ok: false, why: "busy" };
}

// ─── the guard cards he hid (C8) ───

// FORK 2026-12-06 (need dismiss, C8): a guard's held step is no store item; the page draws its card from the guard's
// own list. His Dismiss there only hides the card, on every page and across a reload, so the hiding lives here
// beside the Read marks. The step stays held: nothing is released or refused.

export const isGuardId = (id) => typeof id === "string" && GUARD_ID_RE.test(id);

/** A stored entry as { at (ms), ticket, title }, or null when it is not one. */
function hiddenOf(v) {
  if (!isObj(v) || !Number.isFinite(v.at) || !isSessionKey(v.ticket)) {
    return null;
  }
  return { at: v.at, ticket: v.ticket, title: oneLine(v.title, HIDDEN_LIMITS.title) };
}

/** { status, hidden: Map<areaId, Map<guard id, entry>> } with every bad entry left out. */
function readHiddenDoc(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { status: e?.code === "ENOENT" ? "absent" : "unreadable", hidden: new Map() };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {}
  if (!isObj(doc) || doc.v !== 1 || !isObj(doc.hidden)) {
    return { status: "malformed", hidden: new Map() };
  }
  const hidden = new Map();
  for (const [area, guards] of Object.entries(doc.hidden)) {
    if (!isAreaId(area) || !isObj(guards)) {
      continue;
    }
    const kept = [];
    for (const [id, v] of Object.entries(guards)) {
      const h = isGuardId(id) ? hiddenOf(v) : null;
      if (h) {
        kept.push([id, h]);
      }
    }
    if (kept.length) {
      hidden.set(area, new Map(kept));
    }
  }
  return { status: "ok", hidden };
}

/**
 * { <areaId>: { <guard id>: { at: ISO, ticket, title } } }, the oldest hidden first. A missing or malformed file
 * is {}, never a throw.
 */
export function hiddenGuards(dir) {
  return Object.fromEntries(
    [...readHiddenDoc(path.join(dir, HIDDEN)).hidden].map(([area, guards]) => [
      area,
      Object.fromEntries(byTime(guards).map(([id, h]) => [id, { ...h, at: iso(h.at) }])),
    ]),
  );
}

/** Write the hidden guards: a change(map) -> changed, under the lock; prunes and caps each write. */
function mutateHidden(dir, now, change) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, HIDDEN);
  const done = withLock(file, () => {
    const cur = readHiddenDoc(file);
    if (cur.status === "unreadable") {
      return { ok: false, why: "unreadable" };
    }
    let pruned = false;
    const next = new Map();
    for (const [area, guards] of cur.hidden) {
      const kept = [...guards].filter(([, h]) => now - h.at < HIDDEN_LIMITS.keepMs);
      pruned ||= kept.length !== guards.size;
      if (kept.length) {
        next.set(area, new Map(kept));
      }
    }
    const changed = change(next);
    if (changed || pruned) {
      if (cur.status === "malformed") {
        fs.copyFileSync(file, `${file}.bad-${now}`);
      }
      const doc = [...next].map(([area, guards]) => [area, Object.fromEntries(guards)]);
      writeJson(file, { v: 1, hidden: Object.fromEntries(doc) });
    }
    return { ok: true, changed };
  });
  return done ? done.value : { ok: false, why: "busy" };
}

/**
 * Hide one guard's card in an area. meta = { ticket (the chat whose step it holds, a session key), title }; the
 * title is cleaned (oneLine, 120; a command-shaped one is stored as ""). Hidden again with the same ticket and
 * title changes nothing and keeps its first time; with another, the entry is replaced. At most 200 per area, the
 * oldest going first; entries older than 14 days leave at each write. -> { ok: true, changed } or { ok: false,
 * why } ("bad-area", "bad-id", "bad-session", "busy", "unreadable").
 */
export function hideGuard(dir, areaId, guardId, meta, now) {
  if (!isAreaId(areaId)) {
    return { ok: false, why: "bad-area" };
  }
  if (!isGuardId(guardId)) {
    return { ok: false, why: "bad-id" };
  }
  const m = isObj(meta) ? meta : {};
  if (!isSessionKey(m.ticket)) {
    return { ok: false, why: "bad-session" };
  }
  const entry = { at: now, ticket: m.ticket, title: oneLine(m.title, HIDDEN_LIMITS.title) };
  return mutateHidden(dir, now, (next) => {
    const mine = next.get(areaId) ?? new Map();
    const had = mine.get(guardId);
    if (had && had.ticket === entry.ticket && had.title === entry.title) {
      return false;
    }
    mine.delete(guardId);
    const others = byTime(mine).slice(-(HIDDEN_LIMITS.perArea - 1));
    next.set(areaId, new Map([...others, [guardId, entry]]));
    return true;
  });
}

/** Show a guard's card again. -> { ok: true, changed } or { ok: false, why } as hideGuard. */
export function showGuard(dir, areaId, guardId, now) {
  if (!isAreaId(areaId)) {
    return { ok: false, why: "bad-area" };
  }
  if (!isGuardId(guardId)) {
    return { ok: false, why: "bad-id" };
  }
  return mutateHidden(dir, now, (next) => {
    const mine = next.get(areaId);
    if (!mine?.has(guardId)) {
      return false;
    }
    mine.delete(guardId);
    if (mine.size === 0) {
      next.delete(areaId);
    }
    return true;
  });
}

// ─── the report's key (a port of tinker-ui/src/report-acts.ts and the feed's grouping in chat-units.ts) ───

// FORK 2026-12-06 (report acts, round 2): the butler folds a report by its key, so the tool must name a report
// as the page does. Ported from report-acts.ts (reportKey, rowText, reportTitle's first line), chat-units.ts
// (isRunBoundary, the answer rows, isReportOpener, two openers back to back), reply-grouping.ts
// (narrationIndices) and app.ts (extractUserText, normalizeHistoryRenderBlocks). Change both together; the
// vectors in pending-decisions.test.mjs are the page's too.

/** 32-bit FNV-1a over UTF-16 units, unsigned. */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 32-bit djb2 (xor form), unsigned. */
function djb2(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h, 33) ^ s.charCodeAt(i);
  }
  return h >>> 0;
}

/** The page's reportKey: `rp:` and two hashes and the length of the answer's text with no whitespace. */
export function reportKeyOf(answerText) {
  const t = String(answerText ?? "").replace(/\s+/g, "");
  if (!t) {
    return null;
  }
  return `rp:${fnv1a(t).toString(36)}.${djb2(t).toString(36)}.${t.length.toString(36)}`;
}

/** A row's content blocks with the tool blocks named as the page names them; [] for a string content. */
function blocksOf(row) {
  const c = row?.content;
  if (!Array.isArray(c)) {
    return [];
  }
  return c.map((b) => {
    if (!isObj(b)) {
      return b;
    }
    const t = typeof b.type === "string" ? b.type.trim().toLowerCase() : "";
    if (t === "toolcall" || t === "tool_call" || t === "tooluse") {
      return { ...b, type: "tool_use" };
    }
    return t === "toolresult" ? { ...b, type: "tool_result" } : b;
  });
}

/** report-acts.ts rowText: the text blocks joined, or the string content. */
// FORK 2026-12-17 (mega-chat subjects, tinker-ui.md §5.8CA): the butler ends an answer with `⟦subject:<card id>⟧`
// (or `… final⟧`) on its last line. The page keys a report on the answer WITHOUT that line (tinker-ui
// subject-groups.ts rowWithoutSubject), so the keys here drop it the same way: on an assistant row, the last
// non-empty text block loses its last line when that line is a whole marker.
const SUBJECT_MARK_LINE_RE = /^⟦subject:t-[0-9a-z]{4,24}(?:\s+final)?⟧$/;

/** subject-groups.ts splitSubjectMarker's text, for a complete marker (a server row is never mid-stream). */
export function stripSubjectMarker(text) {
  const end = text.trimEnd();
  const nl = end.lastIndexOf("\n");
  if (!end || !SUBJECT_MARK_LINE_RE.test(end.slice(nl + 1).trim())) {
    return text;
  }
  return nl < 0 ? "" : end.slice(0, nl).trimEnd();
}

function rowWords(row) {
  const c = row?.content;
  const own = roleOf(row) === "assistant";
  if (typeof c === "string") {
    return own ? stripSubjectMarker(c) : c;
  }
  const texts = blocksOf(row)
    .filter((b) => b?.type === "text")
    .map((b) => String(b.text ?? ""));
  if (own) {
    const k = texts.findLastIndex((t) => t.trim());
    if (k >= 0) {
      texts[k] = stripSubjectMarker(texts[k]);
    }
  }
  return texts.join("\n");
}

const roleOf = (row) => String(row?.role ?? "").toLowerCase();
const SYSTEM_INJECTED_RE =
  /^\[.*?\]\s*OpenClaw runtime context \(internal\):|^OpenClaw runtime context \(internal\):/;

/** app.ts extractUserText: the first text, its leading `System:` lines off; null when nothing is left. */
function userText(row) {
  const c = row?.content;
  let raw = "";
  if (Array.isArray(c) && c.length > 0) {
    raw = c.find((b) => b?.type === "text" && String(b.text ?? "").trim())?.text ?? "";
  } else if (typeof c === "string") {
    raw = c;
  }
  if (!raw.trim()) {
    return null;
  }
  const lines = raw.split("\n");
  let k = 0;
  while (k < lines.length && (lines[k].startsWith("System:") || lines[k].trim() === "")) {
    k++;
  }
  const text = lines.slice(k).join("\n").trim();
  return !text || SYSTEM_INJECTED_RE.test(text) ? null : text;
}

const FRACTAL_OPENER_RE =
  /^\s*#{0,4}\s*(?:\*\*|__)?\s*🌿\s*(?:\*\*|__)?\s*FRACTAL(?:\s+ACTION)?\s*:?/i;
const firstTextOf = (row) =>
  String(
    blocksOf(row).find((b) => b?.type === "text" && b.text)?.text ??
      (typeof row?.content === "string" ? row.content : ""),
  );

/** chat-units.ts isRunBoundary: a prompt row (not only tool results, with words), or a 🌿 section. */
function isBoundary(row) {
  if (row?._resetDivider === true || FRACTAL_OPENER_RE.test(firstTextOf(row))) {
    return true;
  }
  if (roleOf(row) !== "user") {
    return false;
  }
  const c = blocksOf(row);
  if (c.length > 0 && c.every((b) => b?.type === "tool_result")) {
    return false;
  }
  return userText(row) !== null;
}

const RECALL_PACK_HEAD = /^\s*## (?:Retrieved Memory Context|From the Shared Memory Bank)\b/;
const STAMP_AT_LINE_START = /\n\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} [^\]]*\]\s*/;
const SENDER_BLOCK = /^\s*Sender \(untrusted metadata\):\s*```json[\s\S]*?```\s*/;
const ABORT_NOTE = /^\s*Note: The previous agent run was aborted by the user\.[^\n]*/;
const PROMPT_STAMP = /^\s*\[[^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\]/;
/** src/shared/prompt-envelope.ts AGENT_OPENING and BG_TURN: a turn no person wrote. */
const AGENT_OPENING =
  /^(?:⟦(?:AGENT|OVERSEER)\b|\[System\b|\[inject(?:ed)?\b|<cross-session-message\b|<task-notification\b|<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>|\[Subagent Context\]|🤖)/i;
const BG_TURN = /\[bg-turn bgt-[a-z0-9-]+\]/;

/** An opener's words with the recall pack, the sender block, the abort note and the stamps taken off. */
function openerHead(text) {
  let s = text;
  if (RECALL_PACK_HEAD.test(s)) {
    const st = STAMP_AT_LINE_START.exec(s);
    s = st ? s.slice(st.index + st[0].length) : s;
  }
  for (;;) {
    const next = s.replace(SENDER_BLOCK, "").replace(ABORT_NOTE, "").replace(PROMPT_STAMP, "");
    if (next === s) {
      return s.trimStart();
    }
    s = next;
  }
}

/**
 * injected-context.ts detectInjectedContext: a row the system stored whole as a user turn, known by its producer's
 * fixed opening (the moral code, the summary after a compaction, a triage brief, a cron reminder, the reply-mode
 * frame, a task notification). The page draws it as not his, so it opens a report there.
 */
const INJECTED_OPENINGS = [
  '<moral_code source="tinkerclaw">',
  "This session is being continued from a previous conversation",
  "# FRACTAL TRIAGE",
  "A scheduled reminder has been triggered",
  "[reply-mode]",
  "<task-notification>",
];
/** system-notice.ts unwrap: the delivery stamp and Thalamus's advice that may stand before a notice. */
const DELIVERY_STAMP = /^\s*\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} [^\]]*\]\s*/;
const THALAMUS_ADVICE =
  /^\s*(These enhancements may fit this task[\s\S]*?None of these may fit; use your own judgment\.)\s*/;
const NOTICE_MARK = /^\[System(?:\s*[·:]\s*([^\]]+))?\]/;

/** system-notice.ts unwrap: the text after the recall pack, the delivery stamp and Thalamus's advice. */
function noticeText(text) {
  let s = text;
  if (RECALL_PACK_HEAD.test(s)) {
    const st = STAMP_AT_LINE_START.exec(s);
    s = st ? s.slice(st.index + st[0].length) : s;
  }
  s = s.replace(DELIVERY_STAMP, "").trimStart();
  const advice = THALAMUS_ADVICE.exec(s);
  return advice ? s.slice(advice[0].length).replace(DELIVERY_STAMP, "").trimStart() : s;
}

/**
 * A prompt row an agent or the system wrote: a report opens with it. chat-units.ts promptAuthorOf's four tests:
 * injected context, a `[System]` notice, another session's message (both behind Thalamus's advice too), an agent's
 * prompt. Missing the first one keyed no report where the page had one after each compaction (2026-12-06).
 */
function isOpener(row) {
  if (!isBoundary(row) || roleOf(row) !== "user") {
    return false;
  }
  const t = userText(row);
  const lead = t.trimStart();
  if (INJECTED_OPENINGS.some((o) => lead.startsWith(o))) {
    return true;
  }
  const rest = noticeText(t);
  const mark = NOTICE_MARK.exec(rest);
  if (
    (mark && rest.slice(mark[0].length).trim()) ||
    /^<cross-session-message\b[^>]*>/.test(rest.trim())
  ) {
    return true;
  }
  return AGENT_OPENING.test(openerHead(t)) || BG_TURN.test(t);
}

/** reply-grouping.ts narrationIndices, for a served run (no send-back checks). */
function narrationOf(kinds) {
  let cutoff = kinds.length;
  kinds.forEach((k, i) => {
    if (k.text) {
      cutoff = i + 1;
    }
  });
  let lastTool = -1;
  for (let i = 0; i < cutoff; i++) {
    if (kinds[i].tool) {
      lastTool = i;
    }
  }
  if (lastTool < 0) {
    return new Set();
  }
  let best = -1;
  let bestLen = 0;
  let tied = false;
  kinds.forEach((k, i) => {
    if (!k.text || k.len <= 0) {
      return;
    }
    if (k.len > bestLen) {
      [best, bestLen, tied] = [i, k.len, false];
    } else if (k.len === bestLen) {
      tied = true;
    }
  });
  const dominant = tied ? -1 : best;
  const out = new Set();
  kinds.forEach((k, i) => {
    if (i !== dominant && k.text && i < lastTool && !k.spoken) {
      out.add(i);
    }
  });
  return out;
}

const hasWords = (row) =>
  blocksOf(row).some((b) => b?.type === "text" && String(b.text ?? "").trim()) ||
  (typeof row?.content === "string" && row.content.trim() !== "");

/** The answer rows of one run (rows from..to-1): the assistant rows with words that are not narration. */
function answerRows(rows, from, to) {
  const kinds = [];
  for (let j = from; j < to; j++) {
    const m = rows[j];
    const c = blocksOf(m);
    const first = firstTextOf(m);
    const text =
      roleOf(m) === "assistant" &&
      hasWords(m) &&
      !FRACTAL_OPENER_RE.test(first) &&
      !first.includes("# FRACTAL REFLECTION") &&
      !(m._isWarning || m._isError || m._isOverloadRetry || m._isPrefrontal) &&
      !(m._isPhaseTiming || m._isReasoning);
    const firstBlock = String(c.find((b) => b?.type === "text")?.text ?? "");
    kinds.push({
      text,
      spoken: text && /^\s*\*\*[^*\n]{1,40}:\*\*\s*\*[^*\s]/.test(firstBlock),
      tool: c.some((b) => b?.type === "tool_use" || b?.type === "tool_result"),
      len: c
        .filter((b) => b?.type === "text")
        .reduce((n, b) => n + String(b.text ?? "").trim().length, 0),
    });
  }
  const narration = narrationOf(kinds);
  const out = [];
  for (let j = from; j < to; j++) {
    const m = rows[j];
    if (narration.has(j - from) || m._isReasoning || m._isPhaseTiming) {
      continue;
    }
    if (roleOf(m) === "assistant" && hasWords(m)) {
      out.push(m);
    }
  }
  return out;
}

/** A served row's time in ms, as the page reads it (history-reconcile.ts historyRowTime), or null. */
function rowTime(row) {
  for (const v of [row?.timestamp, row?.createdAtMs]) {
    if (Number.isFinite(v) && v > 0) {
      return v;
    }
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    if (Number.isFinite(t)) {
      return t;
    }
  }
  return null;
}

const AGENT_LABEL_RE = /^⟦AGENT(?::([^⟧]{1,60}))?⟧/;
const SYSTEM_MARK_RE = /^\[System\b/;
/** The mark of a wake's task line (round 2, contract C3). */
export const TASK_MARK = "⟦TASK⟧";
const TASK_LINE_RE = /^\s*⟦TASK⟧[ \t]*(.*)$/m;
// FORK 2026-12-06 (report open, contract C7): a ticket's wake names its ticket on a line `⟦FROM⟧ <key>`, so the
// page can put the ticket's chat on screen from the report. The line is never words of the report.
/** The mark of a wake's ticket line. */
export const FROM_MARK = "⟦FROM⟧";
/** A key a `⟦FROM⟧` line may carry: the canonical long form, nothing else on the line. */
export const FROM_KEY_RE = /^agent:[A-Za-z0-9:._-]{1,120}$/;
const FROM_LINE_RE = /^\s*⟦FROM⟧[ \t]*(.*?)[ \t]*$/m;
/** The ticket key on an opener's first `⟦FROM⟧` line, or null (no line, or a key that fails FROM_KEY_RE). */
export function fromKeyOf(text) {
  const k = FROM_LINE_RE.exec(String(text ?? ""))?.[1] ?? "";
  return FROM_KEY_RE.test(k) ? k : null;
}

/**
 * FORK 2026-12-28 (joined wakes): every wake a prompt row carries, in order -> [{ from, task }]. The gateway joins
 * wakes of different tickets that waited together into one row (queue/drain.ts ticketWakeKey), so a row may hold
 * several `⟦FROM⟧` lines; each wake's `⟦TASK⟧` line follows its own `⟦FROM⟧` line. A key that fails FROM_KEY_RE
 * is left out, and a ticket named twice is listed once (its last task kept).
 */
export function wakesOf(text) {
  const out = [];
  let last = null;
  for (const line of String(text ?? "").split("\n")) {
    const t = line.trim();
    if (t.startsWith(FROM_MARK)) {
      const k = t.slice(FROM_MARK.length).trim();
      last = FROM_KEY_RE.test(k) ? (out.find((w) => w.from === k) ?? { from: k, task: "" }) : null;
      if (last && !out.includes(last)) {
        out.push(last);
      }
    } else if (last && /^⟦TASK⟧/u.test(t)) {
      last.task = t.replace(/^⟦TASK⟧[ \t]*/u, "");
    }
  }
  return out;
}

/** Who opened the report: the label in `⟦AGENT:…⟧`, "Overseer", "System", or "Agent" for another opener. */
/** report-acts.ts dismissFields for a prompt he typed: "He asked: " and its first line of words. */
function hisLine(head) {
  const first = head
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return oneLine(first ? `He asked: ${first}` : "He asked", MARK_TEXT_MAX.title);
}

function fromOf(head) {
  const a = AGENT_LABEL_RE.exec(head);
  if (a) {
    return (a[1] ?? "").trim() || "Agent";
  }
  if (head.startsWith("⟦OVERSEER⟧")) {
    return "Overseer";
  }
  if (SYSTEM_MARK_RE.test(head)) {
    return "System";
  }
  const x = /^<cross-session-message\b[^>]*\bfrom(?:-name)?="([^"]+)"/.exec(head);
  return x ? x[1] : "Agent";
}

const POINTS_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const POINTS_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const SPEAKER_RE = /^(\*\*|__)[^*_\n]{1,40}?(?::\1|\1:)\s*/;

/** tickets-rail.ts plainFirstLine on one line: the markdown and a leading speaker mark off. */
function plainLine(line) {
  return line
    .trim()
    .replace(SPEAKER_RE, "")
    .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`+)/g, "")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s.,;:!?)]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The report's title, as the page folds it (report-acts.ts reportTitle, in short): the first line of its last
 * `points` block, else its first heading, else its first plain line outside the fences; cut to 120.
 */
function titleOf(source) {
  const outside = [];
  let points = null;
  let open = null;
  for (const line of source.split("\n")) {
    if (open) {
      const close = POINTS_CLOSE_RE.exec(line);
      if (close && close[1][0] === open.mark[0] && close[1].length >= open.mark.length) {
        const first = open.info === "points" ? open.body.find((l) => l.trim()) : undefined;
        if (first) {
          points = first.replace(/\s*\[(n-[A-Za-z0-9_.:-]{1,80})\]\s*$/, "");
        }
        open = null;
      } else {
        open.body.push(line);
      }
      continue;
    }
    const start = POINTS_OPEN_RE.exec(line);
    if (start && !(start[1][0] === "`" && start[2].includes("`"))) {
      open = { mark: start[1], info: start[2].trim(), body: [] };
      continue;
    }
    outside.push(line);
  }
  const heading = outside.find((l) => /^ {0,3}#{1,6}\s+\S/.test(l));
  const plain =
    points ??
    (heading !== undefined ? heading.replace(/\s#+\s*$/, "") : undefined) ??
    outside.find((l) => l.trim() && !/^[-*_=|]{3,}$/.test(l.trim()) && plainLine(l)) ??
    "";
  return oneLine(plainLine(plain), MARK_TEXT_MAX.title);
}

/**
 * The reports of a root chat, oldest first, from its chat.history rows: an exchange opened by a prompt (his own
 * since 2026-12-11, an agent's or the system's), and the rows after it up to the next prompt. -> [{ key, at, label, from, task, title, answered }]
 *   key: the page's key of its answer (reportKeyOf), null while it has no complete answer;
 *   at: the time of its last answer row (or of its opener), ms or null; label: who opened it (fromOf), or
 *   "He asked: <first line>" for a prompt he typed (hisLine); his prompt gives no task line;
 *   from: the ticket's key on the opener's `⟦FROM⟧` line (fromKeyOf), or null;
 *   wakes: every ticket of the row with its own task, in order (wakesOf): a joined row has several;
 *   task: the opener's `⟦TASK⟧` line, or ""; title: the answer's first plain line (titleOf), or "";
 *   answered: it has an answer.
 * `tailInFlight`: the chat's turn is still going, so its last exchange is not complete (the butler calling
 * this from its own turn).
 */
export function reportsOf(rows, { tailInFlight = false } = {}) {
  const view = Array.isArray(rows) ? rows.filter(isObj) : [];
  const out = [];
  const bounds = [];
  // the wakes of openers answered by the next exchange (see below): they belong to that exchange's report
  let carried = [];
  view.forEach((r, i) => {
    if (isBoundary(r)) {
      bounds.push(i);
    }
  });
  for (let b = 0; b < bounds.length; b++) {
    const at = bounds[b];
    const next = b + 1 < bounds.length ? bounds[b + 1] : view.length;
    // FORK 2026-12-11 (acts on every answer): any prompt opens one, his own too (chat-units.ts opensAnswerWithActs), so
    // the butler can fold an obsolete answer of either kind.
    if (roleOf(view[at]) !== "user") {
      continue;
    }
    const his = !isOpener(view[at]);
    // two openers back to back: the first is answered by the second's exchange (chat-units.ts joinsNext)
    if (!his && next === at + 1 && next < view.length && isOpener(view[next])) {
      carried.push(...wakesOf(userText(view[at])));
      continue;
    }
    const opener = userText(view[at]);
    const answers = answerRows(view, at + 1, next);
    const last = next === view.length;
    const source = answers.map(rowWords).join("\n\n");
    const complete = answers.length > 0 && !(last && tailInFlight);
    const head = openerHead(opener);
    const task = his ? "" : (TASK_LINE_RE.exec(opener)?.[1] ?? "");
    const wakeList = carried;
    carried = [];
    out.push({
      key: complete ? reportKeyOf(source) : null,
      at: rowTime(answers.at(-1) ?? view[at]),
      label: his ? hisLine(head) : fromOf(head),
      from: his ? null : fromKeyOf(opener),
      // FORK 2026-12-28 (joined wakes): every ticket of a joined row, with its own task (wakesOf); [] for his prompt.
      wakes: his
        ? []
        : [...wakeList, ...wakesOf(opener)]
            .filter((w, i, all) => all.findIndex((x) => x.from === w.from) === i)
            .map((w) => ({ from: w.from, task: oneLine(w.task, MARK_TEXT_MAX.task) })),
      task: oneLine(task, MARK_TEXT_MAX.task),
      title: answers.length ? titleOf(source) : "",
      answered: answers.length > 0,
    });
  }
  return out;
}

// ─── the page server's part ───

const MAX_BODY = 4 * 1024;

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        // the rest is drained and dropped, so the 413 still reaches the page
        chunks.length = 0;
        reject(Object.assign(new Error("too large"), { code: "OVERFLOW" }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// A topic fold is independent of task status and of the receipts on individual answers.
// The revision orders snapshots from the stream, a concurrent GET and the POST response.
// Zero records an explicit reopen, so an older browser cannot import the topic as closed again.
function topicDismissals(dir) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(dir, TOPIC_DISMISSALS), "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return { rev: 0, areas: {} };
    return null;
  }
  if (!isObj(doc) || !Number.isSafeInteger(doc.rev) || doc.rev < 0 || !isObj(doc.areas))
    return null;
  for (const [area, marks] of Object.entries(doc.areas)) {
    if (!isAreaId(area) || !isObj(marks)) return null;
    for (const [id, at] of Object.entries(marks)) {
      if (!isTopic(id) || !Number.isSafeInteger(at) || at < 0) return null;
    }
  }
  return doc;
}

function changeTopicDismissals(dir, body) {
  const { area, topic, dismissed, importTopics } = body;
  const importing = importTopics !== undefined;
  if (
    !isAreaId(area) ||
    body.id !== undefined ||
    body.guard !== undefined ||
    body.at !== undefined ||
    (importing
      ? topic !== undefined || dismissed !== undefined || !isObj(importTopics)
      : !isTopic(topic) || typeof dismissed !== "boolean")
  )
    return { why: "bad-body" };
  const entries = importing ? Object.entries(importTopics) : [];
  if (
    importing &&
    (!entries.length ||
      entries.some(([id, at]) => !isTopic(id) || !Number.isSafeInteger(at) || at <= 0))
  ) {
    return { why: "bad-body" };
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, TOPIC_DISMISSALS);
  const done = withLock(file, () => {
    const doc = topicDismissals(dir);
    if (!doc) return { why: "unreadable" };
    const now = Date.now();
    const marks = new Map(Object.entries(Object.hasOwn(doc.areas, area) ? doc.areas[area] : {}));
    if (importing) {
      // Put legacy marks first. They never evict a more recent, shared choice.
      const fresh = entries
        .filter(([id]) => !marks.has(id))
        .map(([id, at]) => [id, Math.min(at, now)]);
      if (!fresh.length) return { doc, changed: false };
      doc.areas[area] = Object.fromEntries([...fresh, ...marks].slice(-200));
    } else {
      marks.delete(topic);
      marks.set(topic, dismissed ? now : 0);
      doc.areas[area] = Object.fromEntries([...marks].slice(-200));
    }
    doc.rev++;
    writeJson(file, doc);
    return { doc, changed: true };
  });
  return done ? done.value : { why: "busy" };
}

/** A cheap fingerprint of the area files, the Read marks and the hidden guards (name, size, mtime): what the 5 s
 *  check compares. */
function dirStamp(dir) {
  return [...areaIds(dir).map((id) => `${id}.json`), READ, HIDDEN, RECEIPTS, TOPIC_DISMISSALS]
    .map((name) => {
      try {
        const s = fs.statSync(path.join(dir, name));
        return `${name}:${s.size}:${s.mtimeMs}`;
      } catch {
        return `${name}:-`;
      }
    })
    .join("|");
}

/**
 * The page server's routes and pushes, so the real server and a test harness run the same code.
 *   deskFileForSeat(seat) -> the desk file of that seat (null seat = the owner's), or null when the request
 *     must name a seat (hive mode); seatOf(req) -> the seat or null; log(line).
 *   handle(req, res, url) -> true when it answered (GET /api/pending, POST /api/pending/answer, POST
 *     /api/pending/read, POST /api/pending/receipt, POST /api/pending/dismiss).
 *   pageOpened({ res, seat }) -> an open page's event stream: it gets `event: pending` now and on every change
 *     of its desk's store (the server's own write, or a file the tool wrote: fs.watch, 150 ms debounce, and a
 *     check of the files every 5 s because a watch can miss a rename).
 */
export function createPendingApi({
  deskFileForSeat,
  seatOf,
  log = () => {},
  pollMs = 5_000,
  debounceMs = 150,
}) {
  const pages = new Set();
  const dirs = new Map(); // dir -> { watcher, timer, stamp }
  const dirOfSeat = (seat) => {
    const desk = deskFileForSeat(seat ?? null);
    return desk ? pendingDirFor(desk) : null;
  };
  // FORK 2026-12-06 (report acts): the Read marks travel beside the areas, so every page folds the same answers.
  // Round 2: `marks` says who folded each one and why (readMarkInfo); `read` stays as round 1's pages read it.
  // C8: the items he dismissed in the last 48 hours (the page offers to restore them) and every guard card he hid.
  const bodyOf = (dir) => ({
    areas: openItems(dir),
    read: readMarks(dir),
    marks: readMarkInfo(dir),
    dismissed: recentlyDismissed(dir, Date.now()),
    hidden: hiddenGuards(dir),
    // FORK 2026-12-13 (response receipts): his glimpse and read receipts, the same on every page and device.
    receipts: readReceipts(dir),
    topicDismissals: topicDismissals(dir),
  });
  const eventOf = (dir) => `event: pending\ndata: ${JSON.stringify(bodyOf(dir))}\n\n`;

  function push(dir) {
    const d = dirs.get(dir);
    if (d) {
      d.stamp = dirStamp(dir);
    }
    const ev = eventOf(dir);
    let n = 0;
    for (const p of pages) {
      if (p.dir === dir) {
        p.res.write(ev);
        n += 1;
      }
    }
    return n;
  }

  function changed(dir) {
    const d = dirs.get(dir);
    if (d && dirStamp(dir) !== d.stamp) {
      push(dir);
    }
  }

  function watch(dir) {
    if (dirs.has(dir)) {
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const d = { watcher: null, timer: null, stamp: dirStamp(dir) };
    dirs.set(dir, d);
    try {
      d.watcher = fs.watch(dir, { persistent: false }, () => {
        clearTimeout(d.timer);
        d.timer = setTimeout(() => changed(dir), debounceMs);
      });
      d.watcher.on("error", () => undefined);
    } catch {
      // the 5 s check still sees every change
    }
  }

  const poll = setInterval(() => {
    for (const dir of dirs.keys()) {
      changed(dir);
    }
  }, pollMs);
  poll.unref?.();

  async function answer(req, res, dir) {
    if (req.method !== "POST") {
      return sendJson(res, 405, { ok: false, why: "method" });
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, MAX_BODY)).toString("utf8"));
    } catch (e) {
      return sendJson(res, e?.code === "OVERFLOW" ? 413 : 400, { ok: false, why: "bad-body" });
    }
    // FORK 2026-12-08 (needs undo): `{ area, id, option }` (a tap), `{ area, id, discuss: true }` (his reply from a
    // Discuss draft, taken by the gateway) or `{ area, id, undo: true, at }` (his Undo of the answer made at `at`).
    const { area, id, option, discuss, undo, at, round } = isObj(body) ? body : {};
    const byOption = Number.isInteger(option) && option >= 0 && discuss === undefined;
    const byDiscuss = discuss === true && option === undefined && undo === undefined;
    const isUndo = undo === true && option === undefined && discuss === undefined;
    if (
      !isAreaId(area) ||
      typeof id !== "string" ||
      !id ||
      (isUndo ? typeof at !== "string" || !at : !byOption && !byDiscuss) ||
      (!isUndo && undo !== undefined) ||
      (byDiscuss &&
        (at !== undefined || round !== undefined) &&
        (typeof at !== "string" || !at || !Number.isInteger(round) || round < 0))
    ) {
      return sendJson(res, 400, { ok: false, why: "bad-body" });
    }
    const r = isUndo
      ? reopenItem(dir, area, id, at, Date.now())
      : answerItem(
          dir,
          area,
          id,
          byDiscuss ? "discuss" : option,
          Date.now(),
          byDiscuss && at !== undefined ? { at, round } : undefined,
        );
    if (!r.ok) {
      const status =
        r.why === "not-open" ||
        r.why === "not-answered" ||
        r.why === "stale" ||
        r.why === "replaced" ||
        r.why === "full"
          ? 409
          : r.why === "no-such"
            ? 404
            : r.why === "busy"
              ? 503
              : r.why === "unreadable"
                ? 500
                : 400;
      return sendJson(res, status, { ok: false, why: r.why });
    }
    watch(dir);
    const n = push(dir);
    const what = isUndo ? "reopened" : byDiscuss ? "answered-discuss" : "answered";
    const opt = byOption ? ` option=${option}` : "";
    log(`[pending] ${what} area=${area} id=${id}${opt} pages=${n}`);
    return sendJson(res, 200, isUndo ? { ok: true } : { ok: true, at: r.item.answer.at });
  }

  // FORK 2026-12-06 (report acts): the owner's Read button on a butler's answer, on or off. Round 2: his Dismiss,
  // with the report's title and task when the page sends them (the butler's sweep names what he dismissed).
  async function markRead(req, res, dir, seat) {
    if (req.method !== "POST") {
      return sendJson(res, 405, { ok: false, why: "method" });
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, MAX_BODY)).toString("utf8"));
    } catch (e) {
      return sendJson(res, e?.code === "OVERFLOW" ? 413 : 400, { ok: false, why: "bad-body" });
    }
    const { session, key, read, title, task } = isObj(body) ? body : {};
    if (!isSessionKey(session) || !isMessageKey(key) || typeof read !== "boolean") {
      return sendJson(res, 400, { ok: false, why: "bad-body" });
    }
    // Over HTTP a mark is always his: a `by`, `why` or `note` in the body is not read.
    const meta = { by: "owner" };
    if (typeof title === "string") {
      meta.title = title;
    }
    if (typeof task === "string") {
      meta.task = task;
    }
    const now = Date.now();
    const r = setRead(dir, session, key, read, now, meta);
    if (!r.ok) {
      const status = r.why === "busy" ? 503 : r.why === "unreadable" ? 500 : 400;
      return sendJson(res, status, { ok: false, why: r.why });
    }
    // FORK 2026-12-13 (response receipts): his Dismiss is also his read receipt. Opening the fold again takes the
    // fold away only; the receipt stays until he unticks Read. The butler's folds never come through here.
    let receipt = { changed: false };
    if (read) {
      receipt = setReceipt(dir, session, key, "read", now, { user: seat ?? "owner" });
      if (!receipt.ok) {
        log(`[pending] read receipt not written: ${receipt.why}`);
      }
    }
    let n = 0;
    if (r.changed || receipt.changed) {
      watch(dir);
      n = push(dir);
    }
    log(`[pending] read session=${session.slice(-12)} ${read ? "on" : "off"} pages=${n}`);
    return sendJson(res, 200, { ok: true });
  }

  // FORK 2026-12-13 (response receipts): his receipt on one report, { session, key, state, id }. `state` is
  // "glimpsed" (the page's glimpse detector), "read" (his Read tick) or "none" (unticking it). `id` makes a resend
  // after a lost answer write once. Over HTTP a receipt is always the seat's own act (`by: "owner"`).
  async function markReceipt(req, res, dir, seat) {
    if (req.method !== "POST") {
      return sendJson(res, 405, { ok: false, why: "method" });
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, MAX_BODY)).toString("utf8"));
    } catch (e) {
      return sendJson(res, e?.code === "OVERFLOW" ? 413 : 400, { ok: false, why: "bad-body" });
    }
    const { session, key, state, id } = isObj(body) ? body : {};
    if (
      !isSessionKey(session) ||
      !isMessageKey(key) ||
      !["glimpsed", "read", "none"].includes(state) ||
      !isReceiptId(id)
    ) {
      return sendJson(res, 400, { ok: false, why: "bad-body" });
    }
    const r = setReceipt(dir, session, key, state, Date.now(), { id, user: seat ?? "owner" });
    if (!r.ok) {
      const status = r.why === "busy" ? 503 : r.why === "unreadable" ? 500 : 400;
      return sendJson(res, status, { ok: false, why: r.why });
    }
    let n = 0;
    if (r.changed) {
      watch(dir);
      n = push(dir);
    }
    log(
      `[pending] receipt session=${session.slice(-12)} ${state} now=${r.state}${r.repeat ? " repeat" : ""} pages=${n}`,
    );
    return sendJson(res, 200, { ok: true, state: r.state });
  }

  // FORK 2026-12-06 (need dismiss, C8): his Dismiss on a card of the panel, and its undo. A store item is
  // dismissed or restored; a guard's card is only hidden or shown, its step stays held.
  async function dismiss(req, res, dir) {
    if (req.method !== "POST") {
      return sendJson(res, 405, { ok: false, why: "method" });
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, MAX_BODY)).toString("utf8"));
    } catch (e) {
      return sendJson(res, e?.code === "OVERFLOW" ? 413 : 400, { ok: false, why: "bad-body" });
    }
    if (isObj(body) && (body.topic !== undefined || body.importTopics !== undefined)) {
      const result = changeTopicDismissals(dir, body);
      if (result.why) {
        const status = result.why === "busy" ? 503 : result.why === "unreadable" ? 500 : 400;
        return sendJson(res, status, { ok: false, why: result.why });
      }
      if (result.changed) {
        watch(dir);
        push(dir);
      }
      return sendJson(res, 200, { ok: true, topicDismissals: result.doc });
    }
    const { area, id, guard, dismissed, ticket, title, at } = isObj(body) ? body : {};
    const isItem = typeof id === "string" && id !== "" && guard === undefined;
    const isGuard = isGuardId(guard) && id === undefined;
    // FORK 2026-12-08 (needs undo): a Put back may name the dismissal it undoes (`at`, from the Dismiss's answer).
    const atOk = at === undefined || (typeof at === "string" && at !== "" && !dismissed && isItem);
    if (!isAreaId(area) || typeof dismissed !== "boolean" || (!isItem && !isGuard) || !atOk) {
      return sendJson(res, 400, { ok: false, why: "bad-body" });
    }
    const now = Date.now();
    const r = isItem
      ? dismissed
        ? dismissItem(dir, area, id, now)
        : restoreItem(dir, area, id, now, at)
      : dismissed
        ? hideGuard(
            dir,
            area,
            guard,
            { ticket, title: typeof title === "string" ? title : "" },
            now,
          )
        : showGuard(dir, area, guard, now);
    if (!r.ok) {
      const status =
        r.why === "not-open" || r.why === "not-dismissed" || r.why === "full" || r.why === "stale"
          ? 409
          : r.why === "no-such"
            ? 404
            : r.why === "busy"
              ? 503
              : r.why === "unreadable"
                ? 500
                : 400;
      return sendJson(res, status, { ok: false, why: status === 400 ? "bad-body" : r.why });
    }
    let n = 0;
    if (isItem || r.changed) {
      watch(dir);
      n = push(dir);
    }
    const what = isItem
      ? dismissed
        ? "dismissed"
        : "restored"
      : dismissed
        ? "guard-hidden"
        : "guard-shown";
    log(`[pending] ${what} area=${area} id=${isItem ? id : guard} pages=${n}`);
    return sendJson(
      res,
      200,
      isItem && dismissed ? { ok: true, at: r.item.dismissed.at } : { ok: true },
    );
  }

  const ROUTES = new Set([
    "/api/pending",
    "/api/pending/answer",
    "/api/pending/read",
    "/api/pending/receipt",
    "/api/pending/dismiss",
  ]);

  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (!ROUTES.has(pathname)) {
      return false;
    }
    try {
      const seat = seatOf(req);
      const dir = dirOfSeat(seat);
      if (!dir) {
        sendJson(res, 400, { error: "X-Tinker-Seat required" });
        return true;
      }
      if (pathname === "/api/pending/answer") {
        await answer(req, res, dir);
        return true;
      }
      if (pathname === "/api/pending/read") {
        await markRead(req, res, dir, seat);
        return true;
      }
      if (pathname === "/api/pending/receipt") {
        await markReceipt(req, res, dir, seat);
        return true;
      }
      if (pathname === "/api/pending/dismiss") {
        await dismiss(req, res, dir);
        return true;
      }
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      sendJson(res, 200, bodyOf(dir));
    } catch (e) {
      log(`[pending] ${pathname} failed: ${e?.message ?? e}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, why: "error" });
      }
    }
    return true;
  }

  function pageOpened(page) {
    const dir = dirOfSeat(page?.seat ?? null);
    if (!dir || !page?.res) {
      return;
    }
    const p = { res: page.res, dir };
    try {
      watch(dir);
      pages.add(p);
      page.res.on("close", () => pages.delete(p));
      page.res.write(eventOf(dir));
    } catch (e) {
      log(`[pending] page stream failed: ${e?.message ?? e}`);
    }
  }

  function close() {
    clearInterval(poll);
    for (const d of dirs.values()) {
      clearTimeout(d.timer);
      d.watcher?.close();
    }
    dirs.clear();
    pages.clear();
  }

  return { handle, pageOpened, close };
}
