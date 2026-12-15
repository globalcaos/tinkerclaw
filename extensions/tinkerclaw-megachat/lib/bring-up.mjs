/**
 * FORK 2026-12-13 (bring-up selection, shared objective t-mxltzv1y971s): what the one butler brings up, and where.
 * the architect 13:38: he rarely opens Zen Mail, misses answers, wants less talk and one butler across chats.
 *
 * Pure policy, no I/O, no sends. The caller feeds it candidates (any source; `fromZenTopic` maps a Zen Mail topic)
 * and the ledger it returned last time, and gets back at most ONE "By the way" line for the chat at hand, the
 * decisions to keep open in the pending panel, the ones to close, at most one phone RECOMMENDATION, and the new ledger.
 * Nothing here sends, calls, writes a mailbox or edits a prompt; wiring it into a loop is the caller's step.
 *
 * A candidate: { objective, revision, kind, area, title, consequence?, verified?, ownerOnly?, before?, expiresAt?,
 *   notBefore?, leadMs?, private?, answered?, muted?, phoneAuthorized? }  (times in ms)
 *   kind: "result" (said only when verified), "blocker" (only when ownerOnly), "decision", "deadline" (only with a
 *   consequence), "progress" and "routine" (never said). Several candidates of one objective coalesce to the latest
 *   meaningful one; the flags (answered, muted, expiry) are read from the newest candidate of the objective.
 * The chat: { sessionKey, area, private, naturalBreak }. Only a private chat at a natural break gets a line.
 * The ledger: { v: 1, open: { objective, at } | null, objectives: { <objective>: { latest, glimpsed?, glimpsedAt?,
 *   glimpsedIn?, reminded?, acked?, phoned?, decision?, at } } }. A glimpse (the line was shown) is not an acknowledgment
 *   (acknowledge()); neither closes a decision, only an answer or the expiry does.
 */

export const BRING_UP_DEFAULTS = Object.freeze({
  leadMs: 24 * 3_600_000, // a dated item is said no earlier than this before its time: the latest useful moment
  quietMs: 4 * 3_600_000, // an unacknowledged line holds back any OTHER line for this long
  phoneLeadMs: 2 * 3_600_000, // a phone recommendation only this close to the time, and only where alerts are allowed
  keepMs: 30 * 86_400_000, // ledger entries not seen for this long are dropped
  timeZone: "Europe/Madrid",
});
const TITLE_MAX = 120;

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const str = (x) => (typeof x === "string" ? x.trim() : "");
const oneLine = (s, max) => {
  const t = str(s).replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** True when this candidate is worth a line at all; routine progress is never said. */
export function isMeaningful(c) {
  switch (c.kind) {
    case "result":
      return c.verified === true;
    case "blocker":
      return c.ownerOnly === true;
    case "decision":
      return true;
    case "deadline":
      return str(c.consequence) !== "";
    default:
      return false;
  }
}

function validCandidate(c) {
  return (
    isObj(c) &&
    str(c.objective) !== "" &&
    isNum(c.revision) &&
    str(c.kind) !== "" &&
    str(c.area) !== ""
  );
}

/** "Mon 14 Dec 09:00" in the time zone. */
export function whenWords(ms, timeZone = BRING_UP_DEFAULTS.timeZone) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(new Date(ms))
    .replace(",", "");
}

/** The line. Same area and not private: the title and its consequence. Otherwise only that the other area has
 *  something, and by when: no title, no sender, no consequence crosses. */
export function lineFor(c, chat, { timeZone = BRING_UP_DEFAULTS.timeZone, areaName } = {}) {
  const by = isNum(c.before) ? ` before ${whenWords(c.before, timeZone)}` : "";
  if (c.private === true || c.area !== chat.area) {
    const where = str(areaName?.(c.area)) || c.area;
    return `By the way: one item in ${where} needs you${by}. Open that area for it.`;
  }
  const cons = oneLine(c.consequence, TITLE_MAX);
  return `By the way: ${oneLine(c.title, TITLE_MAX)}${cons ? `: ${cons}` : ""}${by}.`;
}

function normLedger(ledger) {
  const objectives = {};
  for (const [k, v] of Object.entries(isObj(ledger?.objectives) ? ledger.objectives : {})) {
    if (isObj(v)) {
      objectives[k] = { ...v };
    }
  }
  const open =
    isObj(ledger?.open) && str(ledger.open.objective) && isNum(ledger.open.at)
      ? { ...ledger.open }
      : null;
  return { v: 1, open, objectives };
}

/** He acknowledged the line (or the card) at this revision. A decision stays open: only an answer closes it. */
export function acknowledge(ledger, objective, revision, now) {
  const out = normLedger(ledger);
  const e = (out.objectives[objective] ??= { latest: revision, at: now });
  e.acked = Math.max(isNum(e.acked) ? e.acked : -Infinity, revision);
  e.at = now;
  if (out.open?.objective === objective) {
    out.open = null;
  }
  return out;
}

const KIND_ORDER = { blocker: 0, decision: 1, deadline: 2, result: 3 };
const ACTIONABLE = new Set(["blocker", "decision", "deadline"]);

/**
 * One pass. Returns { say: { objective, revision, sessionKey, line } | null, phone: { objective, revision } | null,
 * persist: [{ objective, revision, area, title, before }], resolve: [objective], why: { <objective>: reason },
 * ledger }. Reasons: stale, answered, expired, muted, routine, acknowledged, glimpsed, deferred, snoozed, eligible.
 */
export function selectBringUp({ candidates = [], ledger, chat, now, opts = {} }) {
  const o = { ...BRING_UP_DEFAULTS, ...opts };
  const next = normLedger(ledger);
  const why = {};
  const persist = [];
  const resolve = [];
  const eligible = [];
  const urgent = new Set(); // critical: unacknowledged, actionable, inside the last window before its time
  let phone = null;

  const groups = new Map();
  for (const c of candidates) {
    if (!validCandidate(c)) {
      continue;
    }
    const list = groups.get(c.objective) ?? [];
    list.push(c);
    groups.set(c.objective, list);
  }

  for (const [obj, list] of groups) {
    const e = (next.objectives[obj] ??= { latest: -Infinity, at: now });
    const fresh = list.filter((c) => c.revision >= e.latest);
    if (!fresh.length) {
      why[obj] = "stale"; // a retry of something older than what was already seen
      continue;
    }
    fresh.sort((a, b) => b.revision - a.revision);
    const newest = fresh[0];
    e.latest = newest.revision;
    e.at = now;
    const closeDecision = (reason) => {
      why[obj] = reason;
      if (isNum(e.decision)) {
        resolve.push(obj);
        delete e.decision;
      }
      if (next.open?.objective === obj) {
        next.open = null;
      }
    };
    if (newest.answered === true) {
      closeDecision("answered");
      continue;
    }
    if (isNum(newest.expiresAt) && newest.expiresAt <= now) {
      closeDecision("expired");
      continue;
    }
    if (newest.muted === true) {
      closeDecision("muted");
      continue;
    }
    // an ask past its own expiry is never said, phoned or kept open, even when a newer update of the same
    // objective (with no expiry of its own) arrives: the update does not revive it
    const expired = (c) => isNum(c.expiresAt) && c.expiresAt <= now;
    const pick = fresh.find((c) => isMeaningful(c) && !expired(c));
    if (!pick) {
      if (fresh.some((c) => isMeaningful(c) && expired(c))) {
        closeDecision("expired");
      } else {
        why[obj] = "routine";
      }
      continue;
    }
    if (pick.kind === "decision") {
      // kept open apart from any line or acknowledgment, until answered or expired
      e.decision = pick.revision;
      persist.push({
        objective: obj,
        revision: pick.revision,
        area: pick.area,
        title: oneLine(pick.title, TITLE_MAX),
        before: isNum(pick.before) ? pick.before : null,
      });
    } else if (isNum(e.decision) && fresh.some((c) => c.kind === "decision" && expired(c))) {
      closeDecision("expired"); // its decision expired; a later update of the objective does not keep it open
    }
    if (isNum(e.acked) && pick.revision <= e.acked) {
      why[obj] = "acknowledged";
      continue;
    }
    if (isNum(pick.notBefore) && now < pick.notBefore) {
      why[obj] = "snoozed"; // he put it off: no line and no phone until then
      continue;
    }
    const lead = isNum(pick.leadMs) ? pick.leadMs : o.leadMs;
    const windowStart = isNum(pick.before) ? pick.before - o.phoneLeadMs : Infinity;
    const critical = ACTIONABLE.has(pick.kind) && now >= windowStart && now < pick.before;
    if (
      critical &&
      pick.phoneAuthorized === true &&
      !(isNum(e.phoned) && pick.revision <= e.phoned) &&
      (!phone || pick.before < phone.before)
    ) {
      phone = { objective: obj, revision: pick.revision, before: pick.before };
    }
    if (isNum(e.glimpsed) && pick.revision <= e.glimpsed) {
      // already shown at this revision. Only an unacknowledged critical one gets ONE last reminder near its
      // cutoff, and only if the earlier glimpse came before that window (no immediate repeat).
      const reminded = isNum(e.reminded) && pick.revision <= e.reminded;
      const glimpsedEarly = !isNum(e.glimpsedAt) || e.glimpsedAt < windowStart;
      if (!(critical && !reminded && glimpsedEarly)) {
        why[obj] = "glimpsed";
        continue;
      }
    }
    if (isNum(pick.before) && now < pick.before - lead) {
      why[obj] = "deferred";
      continue;
    }
    if (critical) {
      urgent.add(obj);
    }
    why[obj] = "eligible";
    eligible.push(pick);
  }

  if (phone) {
    next.objectives[phone.objective].phoned = phone.revision;
    phone = { objective: phone.objective, revision: phone.revision };
  }

  let say = null;
  // priority first, then the quiet rule: while a line is unacknowledged only a new change of THAT objective or a
  // critical last reminder may follow; an unrelated change never slips in because the open one moved
  const quiet = next.open && now - next.open.at < o.quietMs;
  const allowed = quiet
    ? eligible.filter((c) => c.objective === next.open.objective || urgent.has(c.objective))
    : eligible;
  if (chat?.private === true && chat.naturalBreak === true && allowed.length) {
    allowed.sort(
      (a, b) =>
        Number(urgent.has(b.objective)) - Number(urgent.has(a.objective)) ||
        (isNum(a.before) ? a.before : Infinity) - (isNum(b.before) ? b.before : Infinity) ||
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
        b.revision - a.revision,
    );
    const c = allowed[0];
    say = {
      objective: c.objective,
      revision: c.revision,
      sessionKey: chat.sessionKey,
      line: lineFor(c, chat, o),
    };
    const entry = next.objectives[c.objective];
    Object.assign(entry, {
      glimpsed: c.revision,
      glimpsedAt: now,
      glimpsedIn: chat.sessionKey,
    });
    if (urgent.has(c.objective)) {
      entry.reminded = c.revision; // the one last reminder of this revision is spent
    }
    next.open = { objective: c.objective, at: now };
  }

  for (const [k, v] of Object.entries(next.objectives)) {
    if (!isNum(v.at) || now - v.at > o.keepMs) {
      delete next.objectives[k];
    }
  }
  return { say, phone, persist, resolve, why, ledger: next };
}

// ── Zen Mail (read-only metadata: a `topics` row, its sender's state, its escalation) ──

const ANSWERED_STATES = new Set(["waiting", "done", "approved", "merged", "removed"]);
const ACT_NEEDS = new Set(["reply", "decide", "act", "seize"]);
const NEED_WORDS = {
  reply: "a reply is due",
  decide: "your decision is due",
  act: "it is yours to do",
  seize: "the chance closes",
};

/** Wall-clock hh:mm on a YYYY-MM-DD date in the time zone, as ms. */
export function localTimeMs(date, hh, mm, timeZone = BRING_UP_DEFAULTS.timeZone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(date));
  if (!m) {
    return null;
  }
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], hh, mm);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(guess));
  const n = (t) => Number(parts.find((p) => p.type === t)?.value);
  const shown = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"));
  return guess - (shown - guess);
}

/**
 * A Zen Mail topic as a candidate. `row` is a `topics` row (id, title, need, deadline, importance, private, state,
 * noise, later_until, updated, extra); `senderMuted` its sender's `senders.state === "muted"`; `alertsAllowed` is
 * true only where escalate.py's phone alerts are already switched on. Only a dated topic that wants something from
 * him, or a decision, can be said; everything else stays on the Zen Mail list as routine.
 */
export function fromZenTopic(
  row,
  { area, senderMuted = false, alertsAllowed = false, timeZone } = {},
) {
  const tz = timeZone || BRING_UP_DEFAULTS.timeZone;
  const need = str(row?.need);
  const dated = /^\d{4}-\d{2}-\d{2}/.test(str(row?.deadline));
  const wants = ACT_NEEDS.has(need) && !row?.noise;
  const kind =
    need === "decide" && !row?.noise ? "decision" : dated && wants ? "deadline" : "routine";
  let esc = {};
  try {
    esc = JSON.parse(row?.extra || "{}")?.esc || {};
  } catch {
    esc = {};
  }
  const later = Date.parse(str(row?.later_until));
  return {
    objective: `zen:${row?.id}`,
    revision: Date.parse(str(row?.updated)) || 0,
    kind,
    area,
    title: str(row?.title),
    consequence: wants ? NEED_WORDS[need] : "",
    before: dated ? localTimeMs(row.deadline, 9, 0, tz) : undefined,
    expiresAt: dated ? localTimeMs(row.deadline, 23, 59, tz) : undefined,
    notBefore: row?.state === "later" && Number.isFinite(later) ? later : undefined,
    private: Boolean(row?.private),
    answered: ANSWERED_STATES.has(str(row?.state)),
    muted: senderMuted === true || Boolean(row?.noise),
    phoneAuthorized: alertsAllowed === true && (esc.level || 0) >= 3 && (row?.importance || 0) >= 2,
  };
}
