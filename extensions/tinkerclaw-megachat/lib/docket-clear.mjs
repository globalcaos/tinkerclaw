/**
 * FORK 2026-12-22 (docket clearing; owner 2026-12-22 09:19: "the cards keep piling up, there is no intelligence that
 * clears the obsolete ones or groups them"). Which open cards of an area are finished, replaced, or about the same
 * thing as another card, decided by CODE on dated proof. Pure: the caller gives the facts (cli/docket-clear.mjs reads
 * them), this module only decides. task-cards.mjs (clearCard, joinCards, undoClear) writes.
 *
 * Three outcomes, nothing else:
 *   closed  every open step of the card has a dated proof that it is finished:
 *             ticket  its ticket is idle, its last answer is newer than the step and says it merged into develop,
 *                     and develop has a merge between the step and that answer;
 *             merge   a parked step waits for a branch, and develop merged that branch after the step;
 *             board   the same ask (similarStep) is done, with its proof, on another card, after the step.
 *   joined  every open step of the card has a twin among the steps of another open card (the same ask, the same label
 *           or the same decision): it joins the card with more steps (the older one when even).
 *   open    no proof. `why` says what kept it.
 *
 * NEVER: a card that waits for him (a needs-you step, a step tied to a decision, a step parked on him, his Allow,
 * his look), a card he dismissed, restored or put back with Undo (`keepOpen`), a card a butler reopened, a card whose
 * ticket runs now, a dropped or already cleared card. A model never decides here; Zen Mail's evidence index
 * (apps/zen-mail/evidence.py) gives leads for the report only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readStep, similarStep } from "./task-cards.mjs";

/** The owner's id on this host: env TINKERCLAW_OWNER_ID, else the first line of ~/.config/tinkerclaw/owner-id, else "". */
function ownerId() {
  const ok = (s) => (/^[A-Za-z0-9._-]{1,80}$/.test(s) ? s : "");
  const env = ok(process.env.TINKERCLAW_OWNER_ID?.trim() ?? "");
  if (env) return env;
  try {
    return ok(
      fs
        .readFileSync(path.join(os.homedir(), ".config", "tinkerclaw", "owner-id"), "utf8")
        .split("\n")[0]
        .trim(),
    );
  } catch {
    return "";
  }
}

const OPEN = new Set(["todo", "going", "claimed", "needs-you", "parked"]);
/** Words that put a wait on him: his name (this host's owner id), his look, his Allow, "you". */
export const HIM_RE = new RegExp(
  `\\b(${[ownerId().replace(/[.]/g, "\\.")].filter(Boolean).concat("owner", "sir", "he", "him", "his", "you", "your").join("|")})\\b`,
  "i",
);
const MERGED_RE = /\bmerged\s+(?:in)?to\s+develop\b/i;
const NOT_MERGED_RE =
  /\b(?:not|never|nothing)\s+(?:yet\s+)?merged\b|\bunmerged\b|\bnot\s+merged\s+(?:in)?to\s+develop/i;
/** A branch name in a wait: feat/x, fix/x, … or a word of three hyphenated parts (voice-presence-gate). */
const BRANCH_RE =
  /\b(?:feat|fix|chore|docs|refactor|perf|test)\/[\w.-]+|\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/gi;
const MERGE_SLACK_MS = 15 * 60_000;
const QUOTE_MAX = 160;

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

/** Does this step wait for him? */
export function waitsForHim(step) {
  if (step.state === "needs-you" || (typeof step.need === "string" && step.need)) {
    return true;
  }
  return step.state === "parked" && HIM_RE.test(step.waitsFor ?? "");
}

/** The sentence of `text` around `re`, cut to QUOTE_MAX. */
function quoteOf(text, re) {
  const flat = String(text).replace(/\s+/g, " ");
  const m = re.exec(flat);
  if (!m) {
    return flat.slice(0, QUOTE_MAX);
  }
  const start = Math.max(0, flat.lastIndexOf(". ", m.index) + 1);
  const s = flat.slice(start, start + QUOTE_MAX).trim();
  return s.length < flat.length - start ? `${s.slice(0, QUOTE_MAX - 1)}…` : s;
}

/** Branch-like words of a wait, lower case. */
export function branchesIn(text) {
  return [...new Set((String(text ?? "").match(BRANCH_RE) ?? []).map((b) => b.toLowerCase()))];
}

/**
 * The dated proof that one open step is finished, or null.
 *   facts.merges   [{ sha, at, subject }] develop's merges, any order
 *   facts.final    (ticketKey) -> { at, text } | null: the ticket's last answer
 *   facts.live     (ticketKey) -> { busy, job }
 *   cards          the area's cards (for the board twin)
 */
export function stepProof(step, card, cards, facts) {
  const merges = facts.merges ?? [];
  if ((step.state === "todo" || step.state === "going") && step.ticket) {
    const l = facts.live?.(step.ticket.key) ?? {};
    const fin = facts.final?.(step.ticket.key) ?? null;
    if (
      l.busy === false &&
      !l.job &&
      fin &&
      isNum(fin.at) &&
      fin.at > step.changedAt &&
      MERGED_RE.test(fin.text) &&
      !NOT_MERGED_RE.test(fin.text)
    ) {
      const m = merges.find((x) => x.at > step.changedAt && x.at <= fin.at + MERGE_SLACK_MS);
      if (m) {
        return {
          kind: "ticket",
          at: fin.at,
          ref: `${step.ticket.title || step.ticket.key}: "${quoteOf(fin.text, MERGED_RE)}" (merge ${m.sha.slice(0, 11)})`,
          short: "merged into develop, said its worker",
        };
      }
    }
  }
  if (step.state === "parked") {
    for (const b of branchesIn(step.waitsFor)) {
      const m = merges
        .filter((x) => x.at > step.changedAt && x.subject.toLowerCase().includes(b))
        .toSorted((x, y) => x.at - y.at)[0];
      if (m) {
        return {
          kind: "merge",
          at: m.at,
          ref: `${m.sha.slice(0, 11)} ${m.subject}`.slice(0, 300),
          short: `${b} merged into develop`,
        };
      }
    }
  }
  if (step.state === "todo" || step.state === "going" || step.state === "parked") {
    for (const other of cards) {
      if (other.id === card.id || other.dropped) {
        continue;
      }
      const twin = similarStep(other, step.ask);
      if (twin && twin.state === "done" && twin.proof && twin.changedAt > step.changedAt) {
        return {
          kind: "board",
          at: twin.changedAt,
          ref: `${other.title}: ${twin.proof}`.slice(0, 300),
          short: `done in "${other.title}"`,
        };
      }
    }
  }
  return null;
}

/** Why the pass may not touch this card (null: it may look). */
export function guardOf(card, facts) {
  if (card.dropped) {
    return "dropped";
  }
  if (card.cleared) {
    return "already cleared";
  }
  if (card.dismissedAt !== null && card.dismissedAt !== undefined) {
    return "you dismissed it";
  }
  if (card.keepOpen !== null && card.keepOpen !== undefined) {
    return "you kept it open";
  }
  if ((card.reopened ?? []).length) {
    return "reopened on request";
  }
  const open = card.steps.filter((s) => OPEN.has(s.state));
  if (!open.length) {
    return "nothing open";
  }
  if (open.some(waitsForHim)) {
    return "waits for you";
  }
  if (
    open.some((s) => {
      const l = s.ticket ? (facts.live?.(s.ticket.key) ?? {}) : {};
      return l.busy === true || l.job === true;
    })
  ) {
    return "its worker runs now";
  }
  return null;
}

/** Words that name no topic: too common in this board's titles to tell two subjects apart. */
const TITLE_NOISE = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "tinkerclaw",
  "jarvis",
  "chat",
  "card",
]);

/** A title's topic words: lower case, three letters or more, no digits (ticket tails like "c2ja" are not topics). */
export function titleWords(title) {
  return new Set(
    (
      String(title ?? "")
        .toLowerCase()
        .match(/[\p{L}]{3,}/gu) ?? []
    ).filter((w) => !TITLE_NOISE.has(w)),
  );
}

/**
 * The twin of open step `s` among the steps of `b`, or null: the same decision, the same label, or the same ask.
 * FORK 2026-12-22 (round 2): one sentence of his sent to two workers is two jobs, not one topic ("Sister Mac iOS
 * update" was joined into "Tinkerclaw Clawhub Mia ship" on the words "Mac is on, finish the Mia upgrades"). A twin
 * from another worker (or with no worker) counts only when the two cards' titles share a topic word.
 */
function twinOf(s, a, b) {
  if (s.need && b.steps.some((t) => t.need === s.need)) {
    return true;
  }
  const t =
    b.steps.find((x) => x.label && x.label.trim() === s.label.trim()) ?? similarStep(b, s.ask);
  if (!t) {
    return false;
  }
  if (s.ticket?.key && s.ticket.key === t.ticket?.key) {
    return true;
  }
  const words = titleWords(b.title);
  return [...titleWords(a.title)].some((w) => words.has(w));
}

/** Is every open step of `a` the same ask as a step of `b`? */
function twinnedIn(a, b) {
  const open = a.steps.filter((s) => OPEN.has(s.state));
  return open.length > 0 && open.every((s) => twinOf(s, a, b));
}

/** Commit-like words of a proof: 7 to 40 hex characters with a digit and a letter. */
export function commitsIn(text) {
  return [
    ...new Set(
      (String(text ?? "").match(/\b[0-9a-f]{7,40}\b/g) ?? []).filter(
        (w) => /\d/.test(w) && /[a-f]/.test(w),
      ),
    ),
  ];
}

/**
 * FORK 2026-12-22 (round 2): a card filled in afterwards (`unchecked`, "To check") whose every ask is done with its
 * proof. The check the butler owes, done by code: every word of its proofs that is a commit must be in develop
 * (facts.commit(sha) -> { inDevelop, at } | null when it is no commit). Without the commit fact a card that names one
 * stays as it is. -> the dated proof, or `{ why }` when it stays.
 */
export function checkedProof(card, facts) {
  if (!card.unchecked || !card.steps.length) {
    return null;
  }
  if (
    !card.steps.every((s) => s.state === "done" && typeof s.proof === "string" && s.proof.trim())
  ) {
    return null;
  }
  const shas = [...new Set(card.steps.flatMap((s) => commitsIn(s.proof)))];
  if (shas.length && typeof facts.commit !== "function") {
    return { why: "its commits were not looked up" };
  }
  const found = [];
  for (const sha of shas) {
    const c = facts.commit(sha);
    if (c === null || c === undefined) {
      continue;
    }
    if (!c.inDevelop) {
      return { why: `commit ${sha.slice(0, 11)} is not in develop` };
    }
    found.push({ sha, at: c.at });
  }
  const last = card.steps.toSorted((x, y) => y.changedAt - x.changedAt)[0];
  const n = card.steps.length;
  return {
    kind: "proof",
    at: Math.max(last.changedAt, ...found.map((f) => f.at).filter(isNum)),
    ref: `${last.label}: ${last.proof}`.slice(0, 300),
    short:
      `${n === 1 ? "its ask is" : `all ${n} asks are`} done with proof` +
      (found.length
        ? `; ${found.length === 1 ? "its commit is" : `its ${found.length} commits are`} in develop`
        : ""),
  };
}

/**
 * The decisions for one area. cards: readBoard(...).cards (steps as stored); openNeeds: the open decisions' ids
 * (readStep). -> [{ id, title, outcome, why, source?, into? }] for every card that is not finished or out of the work.
 */
export function planClearing({ cards: stored, openNeeds = null, facts = {}, now }) {
  const cards = stored.map((c) => ({ ...c, steps: c.steps.map((s) => readStep(s, openNeeds)) }));
  // A dismissed card is put away by him: not in the pile, never looked at (guardOf says so if asked).
  const inWork = (c) =>
    !c.dropped &&
    !c.cleared &&
    !c.dismissedAt &&
    c.doneAt === null &&
    c.steps.some((s) => OPEN.has(s.state));
  const out = [];
  // "To check": filled in afterwards, every ask done. Closed when its proofs hold; never one he kept or a butler reopened.
  for (const c of cards) {
    // A butler's reopen is answered once every ask is done and a step was finished after it (12-14: s4 re-sent,
    // proven 11 min later); a reopen with nothing done since keeps the card as it is.
    const reopenAt = Math.max(-Infinity, ...(c.reopened ?? []).map((r) => r.at).filter(isNum));
    const lastStep = Math.max(-Infinity, ...c.steps.map((s) => s.changedAt).filter(isNum));
    if (c.dropped || c.cleared || c.dismissedAt || c.keepOpen || reopenAt >= lastStep) {
      continue;
    }
    const runs = c.steps.some((s) => {
      const l = s.ticket ? (facts.live?.(s.ticket.key) ?? {}) : {};
      return l.busy === true || l.job === true;
    });
    const p = runs ? null : checkedProof(c, facts);
    if (!p) {
      continue;
    }
    if (p.why) {
      out.push({ id: c.id, title: c.title, outcome: "open", why: p.why });
      continue;
    }
    out.push({
      id: c.id,
      title: c.title,
      outcome: "closed",
      why: `Done: ${p.short}`.slice(0, 200),
      source: { kind: p.kind, ref: p.ref, at: p.at },
      proofs: [p],
    });
  }
  const looked = new Map();
  for (const c of cards.filter(inWork)) {
    const guard = guardOf(c, facts);
    if (guard) {
      out.push({ id: c.id, title: c.title, outcome: "open", why: guard });
      continue;
    }
    const open = c.steps.filter((s) => OPEN.has(s.state));
    const proofs = open.map((s) => stepProof(s, c, cards, facts));
    if (proofs.every(Boolean)) {
      const last = proofs.toSorted((x, y) => y.at - x.at)[0];
      const kinds = [...new Set(proofs.map((p) => p.short))];
      out.push({
        id: c.id,
        title: c.title,
        outcome: "closed",
        why: `Done: ${kinds.join("; ")}`.slice(0, 200),
        source: { kind: last.kind, ref: last.ref, at: last.at },
        proofs,
      });
      continue;
    }
    looked.set(c.id, c);
    out.push({ id: c.id, title: c.title, outcome: "open", why: "no proof found" });
  }
  // Joins: smaller cards first (fewest steps, then the newest), each into the best twin card still free.
  const closed = new Set(out.filter((d) => d.outcome === "closed").map((d) => d.id));
  const targets = cards.filter((c) => inWork(c) && !closed.has(c.id));
  const taken = new Set();
  const joinedAway = new Set();
  const order = [...looked.values()].toSorted(
    (x, y) => x.steps.length - y.steps.length || y.createdAt - x.createdAt,
  );
  for (const a of order) {
    if (taken.has(a.id)) {
      continue;
    }
    const b = targets
      .filter(
        (t) =>
          t.id !== a.id &&
          !joinedAway.has(t.id) &&
          (t.steps.length > a.steps.length ||
            (t.steps.length === a.steps.length && t.createdAt < a.createdAt)) &&
          twinnedIn(a, t),
      )
      .toSorted((x, y) => y.steps.length - x.steps.length || x.createdAt - y.createdAt)[0];
    if (!b) {
      continue;
    }
    taken.add(b.id);
    joinedAway.add(a.id);
    const d = out.find((x) => x.id === a.id);
    d.outcome = "joined";
    d.into = b.id;
    d.why = `Same topic as "${b.title}": its open steps are asked there too`.slice(0, 200);
    d.source = { kind: "board", ref: `${b.id} ${b.title}`.slice(0, 300), at: now };
  }
  return out;
}
