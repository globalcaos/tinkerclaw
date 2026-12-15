/**
 * FORK 2026-12-13 (bring-up sources, shared objective t-mxltzv1y971s): the read-only adapter that turns the three
 * places where something can wait for the owner into BringUpCandidates for selectBringUp (bring-up.mjs).
 *
 * Sources, all read-only:
 *   - task cards: boardFeed(...).cards (task-cards.mjs), already read by the caller;
 *   - pending decisions: the open items of pending-decisions.mjs, already read by the caller, each with its area;
 *   - Zen Mail: the local SQLite file (apps/zen-mail/common.py: $ZEN_MAIL_DATA/zen.db, default
 *     ~/.local/share/zen-mail/zen.db), opened readOnly, metadata only. No path = Zen disabled.
 * Nothing here writes a file or a database, sends, calls the network or logs a title, a sender or an address.
 *
 * One objective per subject:
 *   - a card is `task:<cardId>`;
 *   - a pending decision whose ticket is the ticket of one of a card's steps joins that card's objective, else it is
 *     `decision:<itemId>`;
 *   - a Zen topic joins a card only when the link is explicit: the card's link is `/zen/?card=<topicId>`, or the
 *     topic's conv is `task:<cardId>`. Otherwise it is `zen:<topicId>`.
 *
 * What may be said (bring-up.mjs isMeaningful): a verified result, a blocker only he can lift, a decision, or a dated
 * deadline with a consequence. Everything else is emitted as quiet (progress / routine) or with answered / muted so
 * a decision kept open in the ledger can close; nothing is invented: a card has no deadline unless a linked decision
 * or Zen topic carries a real date.
 *
 * Revision = the time of the last REAL change, never a sync stamp: a card's step changes, done, dismissed or
 * reopened (not its line or Discuss marks); a decision's filing time; a Zen topic's last mail or watch answer (not
 * `updated`, which every triage pass moves).
 *
 * Privacy: a Zen line never carries the subject or the sender, only what kind of thing waits (a redacted line). A
 * Zen topic marked private, missing its account, or coalesced into a card of another area is private, so lineFor
 * says only "one item in <area> needs you". Text from cards and decisions loses URLs, and a command-shaped text is
 * replaced by a neutral title, so content cannot plant a link or an instruction in the butler's line.
 */
import { fromZenTopic } from "./bring-up.mjs";
import { isCommandShaped } from "./pending-decisions.mjs";

export const SOURCE_LIMITS = Object.freeze({
  resultFreshMs: 48 * 3_600_000, // a verified result older than this is backlog, not news
  zenDecisionFreshMs: 14 * 86_400_000, // an undated Zen decision whose last mail is older is backlog
  zenWindowMs: 30 * 86_400_000, // rows looked at: recent mail, recent change, or a deadline not long past
  zenRows: 400,
});

const ZEN_TOPIC_COLS = [
  "id",
  "acct",
  "conv",
  "sender",
  "need",
  "deadline",
  "importance",
  "noise",
  "private",
  "state",
  "later_until",
  "last_date",
  "updated",
  "extra",
];
const ZEN_SENDER_COLS = ["acct", "addr", "state"];

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const str = (x) => (typeof x === "string" ? x.trim() : "");
/** Same as task-cards.mjs canon: "" or an `agent:` key stays, else `agent:main:` is implied. */
const canon = (k) => {
  const t = str(k);
  return !t || t.startsWith("agent:") ? t : `agent:main:${t}`;
};
/** An ISO time (any fraction length) or ms as ms; anything else NaN. */
const ms = (x) => {
  if (isNum(x)) {
    return x;
  }
  const s = str(x).replace(/(\.\d{3})\d+/, "$1");
  return s ? Date.parse(s) : NaN;
};
const maxMs = (...xs) => xs.reduce((m, x) => (isNum(x) && x > m ? x : m), 0);

/** Text from a card or a decision, safe for the butler's line: no URL, no command. */
function safeText(s, fallback) {
  const t = str(s)
    .replace(/\b(?:https?|file|ftp):\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return !t || isCommandShaped(t) ? fallback : t;
}

/** The topic id of a Zen Mail card link (`/zen/?card=<id>`, relative or absolute), else "". */
export function zenTopicOfHref(href) {
  const h = str(href);
  if (!h) {
    return "";
  }
  let u;
  try {
    u = new URL(h, "http://local.invalid");
  } catch {
    return "";
  }
  if (!/^\/zen\/?$/.test(u.pathname)) {
    return "";
  }
  const id = str(u.searchParams.get("card"));
  return /^[A-Za-z0-9:._-]{1,120}$/.test(id) ? id : "";
}

// ── task cards ──

function cardRevision(card) {
  const steps = Array.isArray(card.steps) ? card.steps : [];
  const reopened = Array.isArray(card.reopened) ? card.reopened.map((r) => r?.at) : [];
  return maxMs(
    card.createdAt,
    card.doneAt,
    card.dismissedAt,
    ...reopened,
    ...steps.map((s) => s?.changedAt),
  );
}

/** One feed card as a candidate. */
export function fromTaskCard(card, { now }) {
  const steps = Array.isArray(card.steps) ? card.steps : [];
  const base = {
    source: "task",
    sourceId: str(card.id),
    objective: `task:${str(card.id)}`,
    revision: cardRevision(card),
    area: str(card.area),
    title: safeText(card.title, "A task"),
  };
  if (isNum(card.dismissedAt)) {
    return { ...base, kind: "routine", muted: true }; // he closed it; a decision kept for it closes too
  }
  const needs = steps.find((s) => s?.state === "needs-you");
  if (needs) {
    return {
      ...base,
      kind: "blocker",
      ownerOnly: true,
      consequence: safeText(needs.need, "it waits for you"),
    };
  }
  if (card.outcome === "verified" && card.state === "done" && card.unchecked !== true) {
    const doneAt = isNum(card.doneAt) ? card.doneAt : NaN;
    const fresh = isNum(doneAt) && now - doneAt <= SOURCE_LIMITS.resultFreshMs;
    const proved = steps.length > 0 && steps.every((s) => s?.state === "done" && str(s.proof));
    if (fresh && proved) {
      return { ...base, kind: "result", verified: true, consequence: "done, with proof" };
    }
    return { ...base, kind: "routine" }; // old news or not every ask proved: backlog, quiet
  }
  // running, review (claimed or filled in afterwards), parked, dropped: progress, never said
  return { ...base, kind: card.state === "parked" ? "routine" : "progress" };
}

// ── pending decisions ──

/** One pending-decisions item as a candidate; `objective` is the card's when its ticket is a card's step. */
export function fromDecision(item, { objective, area }) {
  const before = ms(item.before);
  return {
    source: "decision",
    sourceId: str(item.id),
    objective: objective || `decision:${str(item.id)}`,
    revision: maxMs(ms(item.at)),
    kind: "decision",
    area: area || str(item.area),
    title: safeText(item.title, "A decision waits for you"),
    consequence: "your decision is due",
    ...(isNum(before) ? { before } : {}),
    answered: str(item.state) !== "" && item.state !== "open",
  };
}

// ── Zen Mail ──

const ZEN_REDACTED = {
  decision: "A mail asks for your decision",
  deadline: "A dated mail is waiting on you",
  result: "An answer you were waiting for arrived",
  routine: "A mail item",
};

function hasCols(db, table, cols) {
  const have = new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((c) => c.name),
  );
  return cols.every((c) => have.has(c));
}

/**
 * The bounded metadata rows of a Zen Mail database, read-only. Throws "zen-unavailable" or "zen-schema" (codes, no
 * path or content) so the caller fails closed. Never reads bodies, summaries, drafts, facts or titles.
 */
export async function readZenRows(zenDbPath, now) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    throw new Error("zen-unavailable");
  }
  let db;
  try {
    db = new DatabaseSync(zenDbPath, { readOnly: true });
  } catch {
    throw new Error("zen-unavailable");
  }
  try {
    if (!hasCols(db, "topics", ZEN_TOPIC_COLS) || !hasCols(db, "senders", ZEN_SENDER_COLS)) {
      throw new Error("zen-schema");
    }
    const since = new Date(now - SOURCE_LIMITS.zenWindowMs).toISOString();
    const dayFloor = since.slice(0, 10);
    const cols = ZEN_TOPIC_COLS.map((c) => `t.${c}`).join(", ");
    return db
      .prepare(
        `SELECT ${cols}, s.state AS sender_state FROM topics t
           LEFT JOIN senders s ON s.acct = t.acct AND s.addr = t.sender
          WHERE t.last_date >= ? OR t.updated >= ? OR t.deadline >= ?
          ORDER BY t.updated DESC LIMIT ?`,
      )
      .all(since, since, dayFloor, SOURCE_LIMITS.zenRows);
  } catch (e) {
    throw new Error(e?.message === "zen-schema" ? "zen-schema" : "zen-unavailable");
  } finally {
    db.close();
  }
}

/** One Zen row as a candidate; link = { objective, area, private } when the topic is explicitly a card's. */
export function fromZenRow(row, { zenArea, link, now }) {
  let extra = {};
  try {
    extra = JSON.parse(row.extra || "{}") || {};
  } catch {
    extra = {};
  }
  const watch = isObj(extra.watch) ? extra.watch : null;
  const hit = watch && !watch.standing && isObj(watch.hit) ? watch.hit : null;
  const state = str(row.state);
  const base = fromZenTopic(
    { ...row, title: "" },
    { area: link?.area || zenArea, senderMuted: str(row.sender_state) === "muted" },
  );
  const lastMail = ms(row.last_date);
  const hitAt = hit ? ms(hit.found) : NaN;
  let kind = base.kind;
  let consequence = base.consequence;
  let verified;
  if (hit && isNum(hitAt) && now - hitAt <= SOURCE_LIMITS.resultFreshMs) {
    kind = "result"; // a one-answer watch fulfilled by a real message
    verified = true;
    consequence = "open Zen Mail for it";
  } else if (kind === "decision" && !base.before) {
    // an undated decision is news only while its mail is recent
    if (!(isNum(lastMail) && now - lastMail <= SOURCE_LIMITS.zenDecisionFreshMs)) {
      kind = "routine";
    }
  }
  if (extra.task_done) {
    kind = "routine"; // triage found it already done; closing it stays his click
  }
  const replaced = state === "merged" || state === "removed" || Boolean(extra.merged_into);
  const unsure = !str(row.acct);
  return {
    ...base,
    source: "zen",
    sourceId: str(row.id),
    objective: link?.objective || base.objective,
    revision: maxMs(lastMail, hitAt),
    kind,
    title: ZEN_REDACTED[kind] || ZEN_REDACTED.routine,
    consequence,
    ...(verified ? { verified } : {}),
    private: base.private || unsure || link?.private === true,
    answered: base.answered || replaced,
    phoneAuthorized: false,
  };
}

/**
 * All bring-up candidates from the three sources. Each has `source` ("task" | "decision" | "zen") and `sourceId` (the
 * native id) besides the BringUpCandidate fields. Zen is read only when `zenDbPath` and `zenArea` are given; a Zen
 * failure drops only Zen (fail closed) and is reported through `log` as a code.
 */
export async function collectBringUps({
  cards = [],
  decisions = [],
  now,
  zenDbPath,
  zenArea,
  log,
} = {}) {
  if (!isNum(now)) {
    throw new Error("collectBringUps: now (ms) is required");
  }
  const out = [];
  const byTicket = new Map(); // canon ticket key -> card
  const byZen = new Map(); // zen topic id -> card
  const cardIds = new Map(); // card id -> card
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!isObj(card) || !str(card.id) || !str(card.area)) {
      continue;
    }
    cardIds.set(str(card.id), card);
    for (const s of Array.isArray(card.steps) ? card.steps : []) {
      const k = canon(s?.ticket?.key);
      if (k && !byTicket.has(k)) {
        byTicket.set(k, card);
      }
    }
    const z = zenTopicOfHref(card.link?.href);
    if (z) {
      byZen.set(z, card);
    }
    out.push(fromTaskCard(card, { now }));
  }

  for (const item of Array.isArray(decisions) ? decisions : []) {
    if (!isObj(item) || !str(item.id) || !str(item.area)) {
      continue;
    }
    const card = byTicket.get(canon(item.ticket));
    out.push(fromDecision(item, card ? { objective: `task:${card.id}`, area: card.area } : {}));
  }

  if (str(zenDbPath) && str(zenArea)) {
    let rows = [];
    try {
      rows = await readZenRows(zenDbPath, now);
    } catch (e) {
      log?.(`bring-up-sources: ${e.message}`);
      rows = [];
    }
    for (const row of rows) {
      const conv = str(row.conv);
      const card =
        byZen.get(str(row.id)) ||
        (conv.startsWith("task:") ? cardIds.get(conv.slice(5)) : undefined);
      const link = card
        ? { objective: `task:${card.id}`, area: card.area, private: card.area !== zenArea }
        : null;
      out.push(fromZenRow(row, { zenArea, link, now }));
    }
  }
  return out;
}
