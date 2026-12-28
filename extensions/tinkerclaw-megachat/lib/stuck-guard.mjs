/**
 * FORK 2026-12-14 (stuck guard; the owner wants tasks never to get stuck, and each Auto-remind fire to sweep the ones
 * that do). Tasks got stuck four ways on the night of 12-13/14, and a sweep by hand cleaned
 * up after them. This module holds the pure half of the cures; the plugin's hooks (stuck-guard-hooks.ts), the
 * reminder (megachat-reminder.mjs) and the ticket tool (`card stuck`, `sweep`) call it.
 *
 *   1. CLAIMED steps waited for the butler's check and went red on their ticket's quiet clock. Now a claimed step is
 *      never dropped (task-cards.mjs stepDropped), and every root turn woken by a ticket lists that ticket's claimed
 *      steps with their proof and asks for the check in that turn (claimedBlock).
 *   2. GOING steps whose ticket ended its turn with nothing running. At the ticket's turn end the ticket is woken ONCE
 *      per step ("claim, park or continue", nudgeMessage), and the butler is told at its next turn (notes).
 *   3. Tickets dead on a provider error. Resumed ONCE per ticket in RESUME_GAP_MS (resumePlan), then the butler is told.
 *   4. Steps parked by the 12-11 backfill ("filled from history"): listed by every sweep until each is closed.
 *   5. Each Auto-remind fire carries the sweep (sweepText + stuckLines); `openclaw-ticket.mjs sweep <area>` sends the
 *      same blue message into any area's root on his order.
 *   +  A root that hands work to a ticket never ends its turn silent (silentAfterSend; the hook posts the line).
 *   6. A sub-agent ended and its announce never reached the chat that spawned it (ticket mxgkpd19 yielded at 07:07 on
 *      12-14, its helper ended at 07:10, the announce was accepted and never ran; the ticket sat 6 h). Each child end
 *      is kept (orphans) until its parent runs a turn; ORPHAN_GRACE_MS after the end, a parent with nothing running
 *      and no turn since is woken once with every such child (orphanWakeMessage), and the butler is told.
 *
 * The memory of what was already done once lives in `stuck-guard.json` beside the desk file:
 *   { v: 1, nudged: { "<ticket>|<card>|<step>": ms }, resumed: { "<ticket>": ms }, notes: { "<rootKey>": [ {at, text} ] },
 *         orphans: { "<child>|<runId>": { parent, child, endedAt, outcome } } }
 */
import fs from "node:fs";
import path from "node:path";
import { nodeCommand } from "./node-command.mjs";

export const GUARD_MARK = "⟦AGENT:🧭 Stuck guard⟧";
export const BACKFILL_RE = /\(filled from history\)/;
/** A ticket is resumed after a failed turn at most once in this window. */
export const RESUME_GAP_MS = 6 * 3_600_000;
/** A nudge record older than this is forgotten: the step may be nudged again (a new turn, days later). */
export const NUDGE_KEEP_MS = 24 * 3_600_000;
const NOTES_MAX = 20;
/** A child end waits this long for its announce to run in the parent before the guard steps in. */
export const ORPHAN_GRACE_MS = 10 * 60_000;
/** A child end is forgotten after this, woken or not (a parent busy for a day is not waiting on it). */
export const ORPHAN_KEEP_MS = 24 * 3_600_000;
const LABEL_MAX = 80;
export const LISTED_MAX = 12;

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const oneLine = (s, n = LABEL_MAX) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// ─── the groups a sweep works through ───

/**
 * The stuck steps of a board feed (task-cards.mjs boardFeed), by kind:
 *   check     claimed: reported done, the butler has not checked the proof
 *   stopped   going or todo, dropped (its ticket stopped, nothing runs)
 *   backfill  parked by the 12-11 backfill, waiting for the butler to read the ticket's last answer
 *   overdue   parked past its until date
 * Cards done or dismissed are skipped. Each entry: { card, step, label, ticket, proof, cardLine, waitsFor, quietMs };
 * `proof` is the step's own ("" when none), `cardLine` the card's sentence and link, never shown as proof.
 */
export function stuckGroups(feed) {
  const out = { check: [], stopped: [], backfill: [], overdue: [] };
  for (const c of Array.isArray(feed?.cards) ? feed.cards : []) {
    if (c.dismissedAt != null || c.doneAt != null) {
      continue;
    }
    for (const s of Array.isArray(c.steps) ? c.steps : []) {
      const e = {
        card: c.id,
        step: s.id,
        label: oneLine(s.label || s.ask),
        ticket: s.ticket?.key ?? "",
        // FORK 2026-12-25: the step's own proof only (`--claimed --proof`). The card's sentence was shown here as the
        // proof of a bare claim, and it was about another step; it now rides separately, marked as the card's line.
        proof: typeof s.proof === "string" ? s.proof.trim() : "",
        cardLine: [c.line, c.link?.href].filter(Boolean).join(", "),
        waitsFor: s.waitsFor ?? "",
        quietMs: s.dropped?.quietMs ?? 0,
      };
      if (s.state === "claimed") {
        out.check.push(e);
      } else if ((s.state === "going" || s.state === "todo") && s.dropped) {
        out.stopped.push(e);
      } else if (s.state === "parked" && BACKFILL_RE.test(s.waitsFor ?? "")) {
        out.backfill.push(e);
      } else if (s.state === "parked" && s.dropped) {
        out.overdue.push(e);
      }
    }
  }
  out.stopped.sort((a, b) => b.quietMs - a.quietMs);
  return out;
}

export const stuckCount = (g) =>
  g.check.length + g.stopped.length + g.backfill.length + g.overdue.length;

const hours = (ms) =>
  ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h`;

/** One line per step, in the `- CARD · STEP · …` shape the page turns into links (reminder-line.ts). */
export function stuckLine(kind, e) {
  const tail =
    kind === "check"
      ? e.proof
        ? `proof: ${oneLine(e.proof, 140)}`
        : `no proof given${e.cardLine ? ` (card's line, not proof: ${oneLine(e.cardLine, 100)})` : ""}`
      : kind === "stopped"
        ? `quiet ${hours(e.quietMs)}`
        : kind === "overdue"
          ? `waits for: ${oneLine(e.waitsFor, 100)}`
          : "parked by the 12-11 backfill";
  return `- ${e.card} · ${e.step} · ${kind} · ${tail} · ${e.label}`;
}

/** The lines of every group, at most `max` per group, each group with its "and N more". */
export function stuckLines(g, max = LISTED_MAX) {
  const out = [];
  for (const kind of ["check", "stopped", "overdue", "backfill"]) {
    const list = g[kind];
    for (const e of list.slice(0, max)) {
      out.push(stuckLine(kind, e));
    }
    if (list.length > max) {
      out.push(`- and ${list.length - max} more ${kind} steps (card stuck <area> lists them all)`);
    }
  }
  return out;
}

/** The sweep's instructions, the 06:47-06:54 sweep of 2026-12-14 written down once. */
export function sweepText({ area, cli }) {
  return [
    `Stuck sweep for ${area} (the owner, 2026-12-14: tasks must not stay stuck). Hand it to ONE triage ticket of this area in your first action, and post one visible line naming that ticket; never answer NO_REPLY after starting it.`,
    `Every stuck step: \`${nodeCommand(cli)} card stuck ${area}\`. Per kind:`,
    `- check: verify the proof where the owner sees it (develop, live bundle, file). Proven: \`card step <card> <s> --done --proof "…"\`. Not proven: \`--again "<what is missing>"\` and send that to the ticket.`,
    `- stopped: read the ticket's last answer (\`read <ticket> 2\`). Done and proven: --done. Overtaken: --done with the proof of what replaced it. Unfinished: send the ticket a full brief (his words + definition of done) and \`card reopen\`.`,
    `- backfill: the same as stopped; never leave it parked "filled from history".`,
    `- overdue: check the wait; park again with the true date, or unblock it.`,
    `A GPT ticket stuck twice on "reasoning hydration failed": seat check, then pin Sonnet. Only real owner decisions (money, sends to people, deletes, his taste) become \`need add\` with a recommended option. Never drop a card. At most 5 tickets woken at once.`,
  ].join("\n");
}

// ─── cause 1: the butler checks claims in the turn the ticket wakes it ───

const FROM_RE = /⟦FROM⟧\s+(\S+)/u;

/** The ticket key a root's prompt was woken by (the wake's `⟦FROM⟧ <key>` line), or "". */
export function wokenBy(prompt) {
  return FROM_RE.exec(String(prompt ?? ""))?.[1] ?? "";
}

/** FORK 2026-12-28 (joined wakes): every ticket key a root's prompt was woken by, in order (a joined row has several). */
export function wokenByAll(prompt) {
  const keys = [...String(prompt ?? "").matchAll(new RegExp(FROM_RE.source, "gu"))].map(
    (m) => m[1],
  );
  return [...new Set(keys)];
}

/**
 * The block a root reads at the start of a turn: the claimed steps waiting for its check (the waking ticket's first),
 * and the guard's notes for it. "" when there is nothing.
 */
export function claimedBlock({ check, fromTicket, notes = [], cli }) {
  // one key, or every key of a joined wake (wokenByAll)
  const woke = new Set([fromTicket].flat().filter(Boolean));
  const mine = check.filter((e) => woke.has(e.ticket));
  const rest = check.filter((e) => !woke.has(e.ticket));
  const out = [];
  if (mine.length || rest.length) {
    out.push(
      "## Claimed steps waiting for YOUR check (stuck guard)",
      "Each step below is reported done and its proof is unchecked. Check it now on the live surface, then close the step.",
      `\`${nodeCommand(cli)} card step <card> <s> --done --proof "…"\`, or \`--again "<what is missing>"\` and send that to the ticket.`,
    );
    if (mine.length) {
      out.push("From the ticket that woke you:", ...mine.map((e) => stuckLine("check", e)));
    }
    if (rest.length) {
      out.push(
        mine.length ? "Also waiting:" : "Waiting:",
        ...rest.slice(0, LISTED_MAX).map((e) => stuckLine("check", e)),
      );
      if (rest.length > LISTED_MAX) {
        out.push(`- and ${rest.length - LISTED_MAX} more`);
      }
    }
  }
  if (notes.length) {
    out.push(
      "## Stuck guard notes since your last turn",
      ...notes.map((n) => `- ${new Date(n.at).toISOString().slice(11, 16)}Z ${n.text}`),
    );
  }
  return out.join("\n");
}

// ─── cause 2: a ticket's turn ended with its step still going ───

/** The going or todo steps of one ticket on a board feed, cards done or dismissed skipped. */
export function goingStepsOf(feed, ticketKey) {
  const out = [];
  for (const c of Array.isArray(feed?.cards) ? feed.cards : []) {
    if (c.dismissedAt != null || c.doneAt != null) {
      continue;
    }
    for (const s of Array.isArray(c.steps) ? c.steps : []) {
      if ((s.state === "going" || s.state === "todo") && s.ticket?.key === ticketKey) {
        out.push({ card: c.id, step: s.id, label: oneLine(s.label || s.ask) });
      }
    }
  }
  return out;
}

export const nudgeKey = (ticket, card, step) => `${ticket}|${card}|${step}`;

/** The steps not nudged in the last NUDGE_KEEP_MS. */
export function stepsToNudge(steps, ticketKey, state, now) {
  return steps.filter((s) => {
    const at = state.nudged[nudgeKey(ticketKey, s.card, s.step)];
    return !(isNum(at) && now - at < NUDGE_KEEP_MS);
  });
}

export function nudgeMessage(steps, cli) {
  return [
    `${GUARD_MARK} Your turn ended and nothing runs, but ${steps.length === 1 ? "this step is" : "these steps are"} still going:`,
    ...steps.map((s) => `- ${s.card} · ${s.step} · ${s.label}`),
    "Do one for each, now:",
    `- finished: \`${nodeCommand(cli)} card step <card> <s> --claimed\`, and say in your reply where it is proven (the butler checks it and marks it done)`,
    `- waiting on something outside: \`… --parked --waits-for "<what, and until when>"\``,
    "- not finished and nothing blocks it: continue the work.",
    "This wake comes once per step; the butler is told.",
  ].join("\n");
}

// ─── cause 3: a ticket's turn died on a provider error ───

const LIMIT_ERR_RE = /rate[_ ]limit|usage limit|resets at|quota|429/i;
const HYDRATION_RE = /reasoning hydration failed|encrypted content .* could not be verified/i;
/** Errors no resend can cure. */
const FINAL_ERR_RE =
  /context (length|window|overflow)|prompt is too long|invalid model|unknown model|abort|cancel|interrupt|shut ?down|restart|drain/i;

/** hydration | limit | final (an owner Stop, a restart, an error no resend cures) | other. */
export function errorKind(error) {
  const e = String(error ?? "");
  if (FINAL_ERR_RE.test(e) && !HYDRATION_RE.test(e)) {
    return "final";
  }
  if (HYDRATION_RE.test(e)) {
    return "hydration";
  }
  if (LIMIT_ERR_RE.test(e)) {
    return "limit";
  }
  return "other";
}

/**
 * What to do once a ticket's turn failed. `pinned` is the ticket's own model pin ("" = Auto), `seatRoom` whether the
 * Claude seat has a window open (null = unknown). -> { act: "resend" | "pin-and-resend" | "tell", why, pin? }
 * Once per ticket in RESUME_GAP_MS; a second failure inside it only tells the butler.
 */
export function resumePlan({ error, pinned, seatRoom, lastResumedAt, now, sonnet }) {
  const kind = errorKind(error);
  if (isNum(lastResumedAt) && now - lastResumedAt < RESUME_GAP_MS) {
    return { act: "tell", kind, why: "already resumed once in the last 6 h" };
  }
  if (kind === "final") {
    return { act: "tell", kind, why: "a resend cannot cure this error" };
  }
  if (kind === "hydration") {
    // The broken item sits in the GPT history: the same route fails again. Sonnet reads the transcript cleanly.
    if (seatRoom !== true) {
      return { act: "tell", kind, why: "the Claude seat has no open window for a Sonnet pin" };
    }
    return {
      act: "pin-and-resend",
      kind,
      pin: sonnet,
      why: "GPT reasoning item cannot be read back",
    };
  }
  if (kind === "limit" && pinned) {
    return {
      act: "tell",
      kind,
      why: `pinned to ${pinned}, which is at its limit; the wake resends at the reset`,
    };
  }
  return {
    act: "resend",
    kind,
    why: pinned ? `resend on its pin ${pinned}` : "resend on Auto (admitted route)",
  };
}

export function resumeMessage(error) {
  return [
    `${GUARD_MARK} Your last turn failed on a provider error and was resumed once by the stuck guard:`,
    oneLine(error, 300),
    "Continue the task from where it stopped. If it cannot continue, park the step with what it waits for.",
  ].join("\n");
}

// ─── the root ended silent after starting work ───

const SILENT_RE = /^\s*(NO_REPLY|HEARTBEAT_OK)?\s*$/;

/** True when a root's last reply is empty or NO_REPLY. */
export function isSilentReply(text) {
  return SILENT_RE.test(String(text ?? ""));
}

/**
 * The ticket wakes this root armed during its turn: records (openclaw-ticket.mjs readWakeRecords) whose rootKey is
 * the root and whose armedAt falls in [startedAt, endedAt + 5 s].
 */
export function wakesArmedInTurn(records, rootKey, startedAt, endedAt) {
  return records.filter(
    (r) =>
      isObj(r) &&
      r.rootKey === rootKey &&
      isNum(r.armedAt) &&
      r.armedAt >= startedAt - 1000 &&
      r.armedAt <= endedAt + 5000,
  );
}

/** The line the guard posts for a silent root: what started and in which ticket. */
export function startedLine(records) {
  const parts = records.map((r) => {
    const argv = Array.isArray(r.argv) ? r.argv : [];
    const i = argv.indexOf("--label");
    const label = i >= 0 ? argv[i + 1] : "";
    const j = argv.indexOf("--message");
    const task =
      j >= 0 ? /⟦TASK⟧\s*([^\n]+)/u.exec(argv[j + 1] ?? "")?.[1]?.replaceAll("$$", "$") : "";
    const name = label || r.ticketKey;
    return task ? `${name}: ${oneLine(task, 160)}` : name;
  });
  return `🤖 Started in ${parts.length === 1 ? "ticket" : "tickets"} ${parts.join("; ")}. I report here when it ends.`;
}

// ─── the guard's memory ───

/** The owner's off switch for everything the guard SENDS (nudges, resends, orphan wakes), beside the desk file. */
export function switchFile(deskFile) {
  return path.join(path.dirname(deskFile), "stuck-guard-switch.json");
}

/**
 * FORK 2026-12-16 (the owner, 19:53: no timed prompt into any chat while Opus runs on paid credits). False only when
 * the switch file says `"send": false`; a missing or unreadable file keeps the guard sending, as before. The checks,
 * the notes to the butler and the claimed block are not sends and run either way.
 */
export function sendingOn(deskFile) {
  try {
    return JSON.parse(fs.readFileSync(switchFile(deskFile), "utf8"))?.send !== false;
  } catch {
    return true;
  }
}

export function guardFile(deskFile) {
  return path.join(path.dirname(deskFile), "stuck-guard.json");
}

export function readGuard(deskFile) {
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(guardFile(deskFile), "utf8"));
  } catch {}
  const pick = (k) => (isObj(doc?.[k]) ? doc[k] : {});
  return {
    v: 1,
    nudged: { ...pick("nudged") },
    resumed: { ...pick("resumed") },
    notes: { ...pick("notes") },
    orphans: { ...pick("orphans") },
  };
}

/** Read, change, write (temp + rename); old nudge and resume records are pruned on the way. */
export function changeGuard(deskFile, change, now) {
  const g = readGuard(deskFile);
  change(g);
  for (const [k, at] of Object.entries(g.nudged)) {
    if (!isNum(at) || now - at >= NUDGE_KEEP_MS) {
      delete g.nudged[k];
    }
  }
  for (const [k, at] of Object.entries(g.resumed)) {
    if (!isNum(at) || now - at >= NUDGE_KEEP_MS) {
      delete g.resumed[k];
    }
  }
  for (const [k, o] of Object.entries(g.orphans)) {
    if (!isObj(o) || !isNum(o.endedAt) || now - o.endedAt >= ORPHAN_KEEP_MS) {
      delete g.orphans[k];
    }
  }
  const file = guardFile(deskFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${now}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(g, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return g;
}

/** Queue a note for a root's next turn (at most NOTES_MAX kept, the newest). */
export function addNote(deskFile, rootKey, text, now) {
  return changeGuard(
    deskFile,
    (g) => {
      const list = Array.isArray(g.notes[rootKey]) ? g.notes[rootKey] : [];
      g.notes[rootKey] = [...list, { at: now, text: oneLine(text, 300) }].slice(-NOTES_MAX);
    },
    now,
  );
}

/** The root's queued notes, removed from the file. */
export function takeNotes(deskFile, rootKey, now) {
  let taken = [];
  const g = readGuard(deskFile);
  if (!Array.isArray(g.notes[rootKey]) || !g.notes[rootKey].length) {
    return [];
  }
  changeGuard(
    deskFile,
    (x) => {
      taken = Array.isArray(x.notes[rootKey]) ? x.notes[rootKey] : [];
      delete x.notes[rootKey];
    },
    now,
  );
  return taken.filter((n) => isObj(n) && isNum(n.at) && typeof n.text === "string");
}

// ─── cause 6: a child's end that never reached its parent ───

/** Only a human-visible chat is a parent worth waking: a Tinker chat (ticket or root), never a sub-agent. */
export function orphanParentOk(parent) {
  return (
    typeof parent === "string" && parent.includes(":tinker:") && !parent.includes(":subagent:")
  );
}

/**
 * Did the parent run since the child ended? turnAt: the guard's own record of the parent's last turn start, complete
 * from seenSince (this gateway's start). An end seen live is judged by turnAt alone: the session row moves on small
 * writes too, and would hide the lost announce. Only an end from before a restart falls back to the row (lastAt),
 * and then only a full minute after the end.
 */
export function parentRanSince({ turnAt, lastAt, endedAt, seenSince }) {
  if (isNum(turnAt) && turnAt >= endedAt) {
    return true;
  }
  if (isNum(seenSince) && endedAt >= seenSince) {
    return false;
  }
  return isNum(lastAt) && lastAt >= endedAt + 60_000;
}

/** The orphans of one parent that are due: past the grace and not yet woken. */
export function dueOrphans(g, parent, now) {
  return Object.entries(g.orphans ?? {})
    .filter(([, o]) => isObj(o) && o.parent === parent && !isNum(o.wokenAt))
    .filter(([, o]) => isNum(o.endedAt) && now - o.endedAt >= ORPHAN_GRACE_MS)
    .map(([k, o]) => ({ k, ...o }));
}

export function orphanWakeMessage(children) {
  const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
  const lines = children.map(
    (c) => `- ${c.child} ended at ${hhmm(c.endedAt)} (${c.outcome || "ok"})`,
  );
  return [
    GUARD_MARK,
    `Your sub-agent${children.length === 1 ? "" : "s"} ended, and the result never reached this chat:`,
    ...lines,
    "Read each one with sessions_history (or the report file it was told to write), then go on with your task: claim the step with proof, park it with what it waits for, or continue.",
  ].join("\n");
}
