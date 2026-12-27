/**
 * FORK 2026-12-13 (one butler, shared objective t-mxltzv1y971s): the HTTP door of the bring-up line, POST /api/bring-up.
 * The policy is bring-up.mjs (selectBringUp); the sources are bring-up-sources.mjs (collectBringUps); this module only
 * decides who may ask, leases the one item, and keeps the ledger.
 *
 *   POST /api/bring-up {op:"offer",   sessionKey}        -> { item: null | { token, line, source, sourceId, area } }
 *   POST /api/bring-up {op:"glimpse", sessionKey, token} -> { ok: true }   (the page kept the line on screen long enough)
 *   POST /api/bring-up {op:"ack",     sessionKey, token} -> { ok: true }   (his "got it")
 *   POST /api/bring-up {op:"undo",    sessionKey, token} -> { ok: true }   (takes that ack back)
 *
 * Who: the owner only. `isOwner(req)` is the server's check (owner desk, no seat, this page; a phone-door device must be
 * an owner device). Anything else is 403 before a byte of the body is read. No client field carries authority: the
 * area is the area whose root chat is `sessionKey` in the desk's area book; a key that is no area's root gets no item.
 *
 * One at a time, across devices: an offer takes a short lease (leaseMs) under an opaque token. While a lease is out no
 * other offer gets an item. An offer is NOT a glimpse: the ledger changes only on glimpse (dwell feedback from the page),
 * ack and undo. A lease never glimpsed expires and the item is offered again (a page that died, a reconnect).
 * glimpse/ack re-collect and refuse (409 stale) when the item changed revision, was answered, expired, was muted or
 * snoozed. An ack (Read/Dismiss) may come straight on the offered token, before the 2.5 s dwell posted a glimpse: it
 * then records the glimpse and the ack in one write. A glimpse that arrives after that ack is a no-op 200.
 * The one last reminder: when the selector spent an item's last reminder on this offer (ledger `reminded`), the lease
 * carries that, and the glimpse (or the early ack) writes `reminded`, so the reminder is said once, not at each offer.
 * Privacy and open: only local items carry native ids. Unassigned Zen topics reach private roots as a generic Zen link. A private one
 * comes back as the redacted line of lineFor. Every offered item carries an open target the page accepts (a task's
 * card id on the area's board, a Zen topic id, a decision id); a meaningful item without one is never offered, so a dead line cannot
 * hold the lease.
 * Nothing here sends, mails, phones or schedules; the source actions (answer a decision, dismiss a card) stay theirs.
 *
 * Ledger: <dir of the desk file>/bring-up/ledger.json, the BringUpLedger of bring-up.mjs, written atomically. Mutations
 * run one after another (a promise chain), so two racing offers cannot both win.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectBringUps, fromTaskCard } from "./bring-up-sources.mjs";
import { acknowledge, BRING_UP_DEFAULTS, isMeaningful, selectBringUp } from "./bring-up.mjs";
import { rootedAreas } from "./megachat-reminder.mjs";
import { openItems, pendingDirFor, readArea } from "./pending-decisions.mjs";
import { bookAreas, createLiveness } from "./task-cards-api.mjs";
import { areasOf, boardFeed, taskCardsDirFor } from "./task-cards.mjs";
import {
  nativeNoticeRef,
  noticeSelectionLedger,
  noticeStopped,
  readNoticeLedger,
  setChatQuiet,
  sharedQuiet,
  stepNotice,
} from "./zen-notice.mjs";

export const BRING_UP_ROUTE = "/api/bring-up";
export const BRING_UP_LIMITS = Object.freeze({
  body: 2 * 1024,
  leaseMs: 90_000, // an offer the page never confirms comes back after this
  shownMs: BRING_UP_DEFAULTS.quietMs, // a glimpsed line can be acked this long
  undoMs: 10 * 60_000,
});
const OPS = new Set(["offer", "glimpse", "ack", "undo"]);
const SOURCES = new Set(["zen", "task", "decision"]);
const KEY_RE = /^[A-Za-z0-9._:@+-]{1,200}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

// The page's open-target formats (tinker-ui/src/bring-up.ts validSourceId); an item failing them is never shown there.
const ZEN_ID_RE = /^[A-Za-z0-9_.-]{1,40}:[A-Za-z0-9_.-]{1,80}$/;
const NEED_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const canon = (k) => (k.startsWith("agent:") ? k : `agent:main:${k}`);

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
    let over = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        return;
      }
      if (!over) chunks.push(c);
    });
    req.on("end", () =>
      over
        ? reject(Object.assign(new Error("too large"), { code: "OVERFLOW" }))
        : resolve(Buffer.concat(chunks)),
    );
    req.on("error", reject);
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Where a candidate came from: its own `source`/`sourceId`, else the "<source>:<id>" of its objective. */
export function sourceOf(c) {
  const [head, ...rest] = String(c?.objective ?? "").split(":");
  const source = SOURCES.has(c?.source) ? c.source : SOURCES.has(head) ? head : "task";
  const sourceId =
    typeof c?.sourceId === "string" && c.sourceId
      ? c.sourceId
      : rest.length
        ? rest.join(":")
        : String(c?.objective ?? "");
  return { source, sourceId };
}

/** The task card ids the boards write (tasks-actions.ts isTaskId); the page opens the card, never a ticket key. */
const CARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** What the page opens for a candidate, in the format it accepts; "" when there is none. A task opens its card on
 * the area's board (bring-up.ts validSourceId, app.ts openBringUpTaskCard), so it needs a card that is on the board. */
export function openTarget(c, onBoard = new Set()) {
  const { source, sourceId } = sourceOf(c);
  if (source === "zen") return ZEN_ID_RE.test(sourceId) ? sourceId : "";
  if (source === "task") {
    return CARD_ID_RE.test(sourceId) && !sourceId.startsWith("agent:") && onBoard.has(sourceId)
      ? sourceId
      : "";
  }
  return NEED_ID_RE.test(sourceId) ? sourceId : "";
}

/** The area whose root chat is this session key, from the desk's area book; null when none. */
export function areaOfSession(desk, sessionKey) {
  const key = canon(sessionKey);
  return rootedAreas(desk).find((a) => a.rootKey === key) ?? null;
}

/** The candidate still standing for a lease: same objective, same revision, still meaningful and open. */
function stillValid(candidates, lease, now) {
  const mine = candidates.filter((c) => c?.objective === lease.objective);
  if (!mine.length) return false;
  const newest = mine.reduce((a, b) => (b.revision > a.revision ? b : a));
  if (newest.revision > lease.revision && isMeaningful(newest)) return false;
  if (newest.answered === true || newest.muted === true) return false;
  if (Number.isFinite(newest.expiresAt) && newest.expiresAt <= now) return false;
  const live = (c) =>
    c.revision === lease.revision &&
    c.noticeRef?.key === lease.noticeRef?.key &&
    c.noticeRef?.evidence === lease.noticeRef?.evidence &&
    (!lease.noticeRef || (c.source === lease.source && c.sourceId === lease.sourceId)) &&
    c.taskStepId === lease.taskStepId &&
    c.taskRevision === lease.taskRevision &&
    !c.answered &&
    !c.muted &&
    isMeaningful(c) &&
    !(Number.isFinite(c.expiresAt) && c.expiresAt <= now) &&
    !(Number.isFinite(c.notBefore) && now < c.notBefore);
  return mine.some(live);
}

// Exact aliases share selection marks, but neither a sibling blocker nor another decision
// on the same card should inherit the numeric marks of this decision.
function noticeCandidate(c, ref) {
  return {
    ...c,
    objective: `panel-line:${c.area}:${ref.id}`,
    revision: ref.revision,
    noticeRef: ref,
  };
}

/** The ledger after the line of `held` was seen at `t`: glimpse marks, the open line, and a spent last reminder. */
function withGlimpse(doc, held, t) {
  const objectives = isObj(doc?.objectives) ? { ...doc.objectives } : {};
  const e = { ...(isObj(objectives[held.objective]) ? objectives[held.objective] : {}) };
  e.latest = Math.max(Number.isFinite(e.latest) ? e.latest : -Infinity, held.revision);
  Object.assign(e, { glimpsed: held.revision, glimpsedAt: t, glimpsedIn: held.sessionKey, at: t });
  if (held.noticeRef) e.decisionEvidence = held.noticeRef;
  else delete e.decisionEvidence;
  if (held.reminder)
    e.reminded = Math.max(Number.isFinite(e.reminded) ? e.reminded : -Infinity, held.revision);
  objectives[held.objective] = e;
  return { v: 1, open: { objective: held.objective, at: t }, objectives };
}

/**
 * deskFile(): the owner's desk file (null = refuse). isOwner(req): the server's owner check (sync or async).
 * collect(input): collectBringUps of bring-up-sources.mjs by default. zenDbPath: the owner's Zen Mail sqlite (null =
 * no Zen); zenArea: the area Zen Mail items belong to. now, randomToken, gather: for tests.
 */
export function createBringUpApi({
  deskFile,
  isOwner,
  collect = collectBringUps,
  zenDbPath = process.env.ZEN_MAIL_DATA
    ? path.join(process.env.ZEN_MAIL_DATA, "zen.db")
    : path.join(os.homedir(), ".local", "share", "zen-mail", "zen.db"),
  zenArea = "main",
  gather,
  now = Date.now,
  randomToken = () => crypto.randomBytes(18).toString("base64url"),
  limits = {},
  log = () => {},
}) {
  const L = { ...BRING_UP_LIMITS, ...limits };
  let lease = null; // { token, objective, revision, sessionKey, until }
  const shown = new Map(); // token -> { objective, revision, sessionKey, until }
  const acked = new Map(); // token -> { objective, prev, until }
  let chain = Promise.resolve();
  const serial = (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };

  const liveness = createLiveness();
  const ledgerFile = (desk) => path.join(path.dirname(desk), "bring-up", "ledger.json");

  /** Board cards and open decisions (with their area) of the owner's desk. */
  function defaultGather(desk, t) {
    const doc = readJson(desk) ?? {};
    const dir = taskCardsDirFor(desk);
    const areas = bookAreas(doc);
    const known = new Set(areas.map((a) => a.id));
    for (const id of areasOf(dir)) if (!known.has(id)) areas.push({ id, name: id });
    const cards = boardFeed({
      dir,
      areas,
      area: "all",
      now: t,
      live: liveness.at(t),
      familiesOf: () => null,
    }).cards;
    const decisions = Object.entries(openItems(pendingDirFor(desk))).flatMap(([area, items]) =>
      items.map((i) => ({ ...i, area })),
    );
    return { cards, decisions };
  }

  async function sourcesFor(desk, t, area, root) {
    const { cards = [], decisions = [] } = (await (gather ?? defaultGather)(desk, t)) ?? {};
    const out = await collect({ cards, decisions, now: t, zenDbPath, zenArea, log });
    const onBoard = new Set();
    const areaCards = new Map();
    for (const card of Array.isArray(cards) ? cards : []) {
      if (typeof card?.id !== "string") continue;
      onBoard.add(card.id);
      if (card.area === area) areaCards.set(card.id, card);
    }
    const ledger = readNoticeLedger(desk);
    let currentPanel;
    const panel = () => (currentPanel ??= readArea(pendingDirFor(desk), area).items);
    const candidates = (Array.isArray(out) ? out : []).flatMap((c) => {
      if (c?.source === "task" && c.kind === "blocker" && c.area === area) {
        const card = areaCards.get(c.sourceId);
        const blockers = Array.isArray(card?.steps)
          ? card.steps.filter((s) => s?.state === "needs-you")
          : [];
        if (!blockers.length) return [c];
        for (const step of blockers) {
          const match = stepNotice(panel(), area, step.need);
          if (match && noticeStopped(ledger, match.ref, t, root)) continue;
          const consequence =
            step === blockers[0]
              ? c.consequence
              : fromTaskCard({ ...card, steps: [step] }, { now: t }).consequence;
          const blocker = { ...c, consequence, taskStepId: step.id, taskRevision: c.revision };
          return [
            match ? noticeCandidate({ ...blocker, before: match.ref.before }, match.ref) : blocker,
          ];
        }
        return [];
      }
      if (c?.source !== "decision") return [c];
      if (c.area !== area) return [];
      const ref = nativeNoticeRef(decisions, c);
      // Only real, current panel rows participate in shared quiet. The gather seam can supply
      // synthetic legacy candidates. Do not copy a panel decision into a different area's chat.
      if (!ref) return gather ? [c] : [];
      const current = nativeNoticeRef(panel(), c);
      if (current?.evidence !== ref.evidence || noticeStopped(ledger, ref, t, root)) return [];
      return [noticeCandidate(c, ref)];
    });
    return { candidates, onBoard };
  }
  const candidatesFor = async (desk, t, held) =>
    (await sourcesFor(desk, t, held.area, held.sessionKey)).candidates;

  async function offer(desk, sessionKey) {
    const t = now();
    if (lease && lease.until > t) return { item: null }; // one out at a time, on any device
    lease = null;
    const doc = readJson(desk) ?? {};
    const area = areaOfSession(doc, sessionKey);
    if (!area) return { item: null };
    const { candidates: all, onBoard } = await sourcesFor(desk, t, area.id, area.rootKey);
    // The global home (main) is not an area root. Unlinked Zen alerts would otherwise
    // never reach any private root. Do not send a native id or account across areas.
    const globalZen = (c) =>
      c?.area === "main" && sourceOf(c).source === "zen" && c.objective?.startsWith("zen:");
    const candidates = all.filter(
      (c) =>
        (c?.area === area.id || globalZen(c)) &&
        (!isMeaningful(c) || openTarget(c, onBoard) !== ""),
    );
    const before = noticeSelectionLedger(readJson(ledgerFile(desk)), candidates);
    const r = selectBringUp({
      candidates,
      ledger: before,
      chat: { sessionKey: canon(sessionKey), area: area.id, private: true, naturalBreak: true },
      now: t,
      opts: {
        areaName: (id) =>
          id === "main" ? "Zen Mail" : (bookAreas(doc).find((a) => a.id === id)?.name ?? id),
      },
    });
    if (!r.say) return { item: null }; // r.ledger is NOT kept: an offer is not a glimpse
    const same = candidates.filter(
      (x) => x.objective === r.say.objective && x.revision === r.say.revision,
    );
    // With grouped candidates, the same revision can belong to a task and a decision. Match
    // selector's order (first eligible in input order at that revision), including its time gate.
    const c =
      same.find(
        (x) =>
          isMeaningful(x) &&
          openTarget(x, onBoard) &&
          !(Number.isFinite(x.expiresAt) && x.expiresAt <= t),
      ) ?? null;
    if (!c) return { item: null }; // nothing the page can show and open
    const { source, sourceId } = sourceOf(c);
    const was = before?.objectives?.[r.say.objective]?.reminded;
    const reminder =
      r.ledger.objectives[r.say.objective]?.reminded === r.say.revision && was !== r.say.revision;
    const token = randomToken();
    lease = {
      token,
      objective: r.say.objective,
      revision: r.say.revision,
      sessionKey: canon(sessionKey),
      area: area.id,
      noticeRef: c.noticeRef,
      source,
      sourceId,
      taskStepId: c.taskStepId,
      taskRevision: c.taskRevision,
      reminder,
      until: t + L.leaseMs,
    };
    log(
      `[bring-up] offer ${source} area=${c.area}${reminder ? " last-reminder" : ""} lease=${L.leaseMs}ms`,
    );
    const redacted = globalZen(c);
    const line = redacted
      ? r.say.line.replace("Open that area for it.", "Open Zen Mail.")
      : r.say.line;
    return {
      item: { token, line, source, sourceId: redacted ? "" : openTarget(c, onBoard), area: c.area },
    };
  }

  async function glimpse(desk, sessionKey, token) {
    const t = now();
    const done = acked.get(token);
    if (done && done.sessionKey === canon(sessionKey)) return [200, { ok: true }]; // acked first: nothing more to mark
    if (!lease || lease.token !== token || lease.until <= t)
      return [409, { ok: false, why: "no-lease" }];
    if (lease.sessionKey !== canon(sessionKey)) return [409, { ok: false, why: "other-chat" }];
    const held = lease;
    lease = null;
    if (!stillValid(await candidatesFor(desk, t, held), held, t))
      return [409, { ok: false, why: "stale" }];
    const before = held.noticeRef ? readNoticeLedger(desk) : readJson(ledgerFile(desk));
    if (held.noticeRef && (!before || sharedQuiet(before, held.noticeRef, t)))
      return [409, { ok: false, why: "stale" }];
    writeJson(ledgerFile(desk), withGlimpse(noticeSelectionLedger(before, [held]), held, t));
    shown.set(token, { ...held, until: t + L.shownMs });
    return [200, { ok: true }];
  }

  async function ack(desk, sessionKey, token) {
    const t = now();
    const key = canon(sessionKey);
    // Read/Dismiss inside the dwell: the offered token itself, same chat, lease still out
    const early = lease && lease.token === token && lease.until > t ? lease : null;
    const s = early ?? shown.get(token);
    if (!s || s.until <= t) {
      const done = acked.get(token);
      if (done && done.sessionKey === key && done.until > t) return [200, { ok: true }]; // a double click
      return [409, { ok: false, why: "not-shown" }];
    }
    if (s.sessionKey !== key) return [409, { ok: false, why: "other-chat" }];
    if (early) lease = null;
    else shown.delete(token);
    if (!stillValid(await candidatesFor(desk, t, s), s, t))
      return [409, { ok: false, why: "stale" }];
    const file = ledgerFile(desk);
    const current = s.noticeRef ? readNoticeLedger(desk) : readJson(file);
    if (s.noticeRef && (!current || sharedQuiet(current, s.noticeRef, t)))
      return [409, { ok: false, why: "stale" }];
    const before = noticeSelectionLedger(current, [s]);
    const prev = before?.objectives?.[s.objective]?.acked;
    const prevOpen = isObj(before?.open) ? before.open : null;
    const seen = early ? withGlimpse(before, s, t) : before;
    const next = acknowledge(seen, s.objective, s.revision, t);
    setChatQuiet(next, s.noticeRef, t, token);
    writeJson(file, next);
    acked.set(token, {
      ...s,
      prev,
      open: early ? { objective: s.objective, at: t } : prevOpen,
      until: t + L.undoMs,
    });
    return [200, { ok: true }];
  }

  async function undo(desk, sessionKey, token) {
    const t = now();
    const a = acked.get(token);
    if (!a || a.until <= t) return [409, { ok: false, why: "nothing-to-undo" }];
    if (a.sessionKey !== canon(sessionKey)) return [409, { ok: false, why: "other-chat" }];
    acked.delete(token);
    const file = ledgerFile(desk);
    const doc = readJson(file);
    const e = doc?.objectives?.[a.objective];
    const ref = a.noticeRef;
    const current =
      ref && stepNotice(readArea(pendingDirFor(desk), a.area).items, a.area, ref.id)?.ref;
    if (
      !isObj(e) ||
      e.acked !== a.revision ||
      e.latest !== a.revision ||
      (ref &&
        (e.decisionEvidence?.key !== ref.key ||
          e.decisionEvidence.evidence !== ref.evidence ||
          current?.evidence !== ref.evidence))
    )
      return [409, { ok: false, why: "stale" }];
    if (Number.isFinite(a.prev)) e.acked = a.prev;
    else delete e.acked;
    e.at = t;
    // the line is unacknowledged again: it holds back other lines as before the ack
    setChatQuiet(doc, a.noticeRef, t, token, true);
    if (
      !isObj(doc.open) &&
      a.open?.objective === a.objective &&
      (!a.noticeRef || !sharedQuiet(doc, a.noticeRef, t))
    )
      doc.open = { ...a.open };
    writeJson(file, doc);
    shown.set(token, { ...a, until: t + L.shownMs });
    return [200, { ok: true }];
  }

  async function handle(req, res) {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    let owner = false;
    try {
      owner = (await isOwner(req)) === true;
    } catch (e) {
      log(`[bring-up] owner check failed: ${e?.message ?? e}`);
    }
    if (!owner) {
      req.resume();
      sendJson(res, 403, { error: "owner only" });
      return true;
    }
    const desk = deskFile();
    if (!desk) {
      req.resume();
      sendJson(res, 403, { error: "owner only" });
      return true;
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, L.body)).toString("utf8") || "null");
    } catch (e) {
      sendJson(res, e?.code === "OVERFLOW" ? 413 : 400, { ok: false, why: "bad-body" });
      return true;
    }
    const op = body?.op;
    const sessionKey = body?.sessionKey;
    if (
      !isObj(body) ||
      !OPS.has(op) ||
      typeof sessionKey !== "string" ||
      !KEY_RE.test(sessionKey)
    ) {
      sendJson(res, 400, { ok: false, why: "bad-request" });
      return true;
    }
    if (op !== "offer" && (typeof body.token !== "string" || !TOKEN_RE.test(body.token))) {
      sendJson(res, 400, { ok: false, why: "bad-token" });
      return true;
    }
    try {
      const out = await serial(async () => {
        const t = now();
        for (const map of [shown, acked]) {
          for (const [k, v] of map) if (v.until <= t) map.delete(k);
        }
        if (!areaOfSession(readJson(desk) ?? {}, sessionKey))
          return op === "offer" ? [200, { item: null }] : [409, { ok: false, why: "other-chat" }];
        if (op === "offer") return [200, await offer(desk, sessionKey)];
        if (op === "glimpse") return glimpse(desk, sessionKey, body.token);
        if (op === "ack") return ack(desk, sessionKey, body.token);
        return undo(desk, sessionKey, body.token);
      });
      sendJson(res, out[0], out[1]);
    } catch (e) {
      log(`[bring-up] ${op} failed: ${e?.message ?? e}`);
      // fail closed: an offer that could not be worked out brings nothing up
      sendJson(
        res,
        op === "offer" ? 200 : 500,
        op === "offer" ? { item: null } : { ok: false, why: "error" },
      );
    }
    return true;
  }

  return { handle };
}
