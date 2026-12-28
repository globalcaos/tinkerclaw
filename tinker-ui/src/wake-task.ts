// FORK 2026-12-06 (report acts, round 2; tinker-ui.md §5.8BM) — the task line on a ticket's wake.
//
// A ticket's wake is the row `⟦AGENT:<ticket>⟧ turn finished, continue`; the ticket tool may add a second line
// `⟦TASK⟧ <what he asked for, in his words>` (scripts/openclaw-ticket.mjs, lane BACK's contract C3). The page shows
// that line in his words and never the raw mark. No import from the chat code, so child-trail.ts can use it without a cycle.
// FORK 2026-12-06 (report open, round 3) — the wake may also carry `⟦FROM⟧ <the ticket's session key>` (lane BACK's
// contract C7): the page reads it to offer "Full answer", and never draws it.
import { isCommandLikeChoice } from "./choices-block.js";

/** The mark that opens a wake's task line. */
export const TASK_MARK = "⟦TASK⟧";
/** A task line is cut here. */
export const TASK_MAX_CHARS = 140;
/** The first line of a ticket's wake, as the watcher writes it. */
export const WAKE_LINE = "turn finished, continue";
/** The first line of a ticket's wake when an error cut the turn (wake-on-finish.mjs, 2026-12-21). */
export const CUT_LINE = "turn cut, not finished";

/** The mark that opens a wake's ticket line: `⟦FROM⟧ <session key>`. */
export const FROM_MARK = "⟦FROM⟧";
/** A session key a `⟦FROM⟧` line may carry: the canonical long form. */
export const FROM_KEY_RE = /^agent:[A-Za-z0-9:._-]{1,120}$/;

/** A whole `⟦TASK⟧` or `⟦FROM⟧` line, mark at its head (blanks before it allowed). */
const MARK_LINE_RE = /^[ \t]*(?:⟦TASK⟧|⟦FROM⟧)[^\n]*(?:\n|$)/gm;

function cutTo(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max).trimEnd() : t;
}

/**
 * The task line a ticket's wake carries: one line, 140 characters at most. "" when the row has none, and when it
 * reads as a command (isCommandLikeChoice): Discuss can type it into his composer.
 */
export function reportTask(openerText: string): string {
  let froms = 0;
  for (const line of openerText.split("\n")) {
    const t = line.trimStart();
    // FORK 2026-12-28 (joined wakes): a joined row holds several wakes; the task is the first wake's own, never the
    // next wake's when the first has none.
    if (t.startsWith(FROM_MARK) && ++froms > 1) {
      return "";
    }
    if (t.startsWith(TASK_MARK)) {
      const task = cutTo(t.slice(TASK_MARK.length).replace(/[⟦⟧]/g, ""), TASK_MAX_CHARS);
      return task && !isCommandLikeChoice(task) ? task : "";
    }
  }
  return "";
}

/**
 * The ticket's session key on a wake's first `⟦FROM⟧` line, when it is the canonical long form (FROM_KEY_RE); else "".
 * Only a line that opens with the mark counts: a row that quotes it mid-line names nothing. It is text from a chat, so
 * the page opens it only when it is one of the area's own tickets (report-acts.ts reportTicketOf).
 */
export function reportTicketKey(openerText: string): string {
  for (const line of openerText.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith(FROM_MARK)) {
      const key = t.slice(FROM_MARK.length).trim();
      return FROM_KEY_RE.test(key) ? key : "";
    }
  }
  return "";
}

/**
 * FORK 2026-12-28 (unsorted wakes): the one ticket a wake row comes from: the key when every `⟦FROM⟧` line names the
 * same good key (a joined batch of one ticket's wakes too); "" for none, a bad key or a batch of several tickets.
 */
export function soleTicketKey(openerText: string): string {
  let key = "";
  for (const line of openerText.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith(FROM_MARK)) {
      const k = t.slice(FROM_MARK.length).trim();
      if (!FROM_KEY_RE.test(k) || (key && k !== key)) {
        return "";
      }
      key = k;
    }
  }
  return key;
}

/**
 * FORK 2026-12-28 (joined wakes): every good ticket key on the row's `⟦FROM⟧` lines, in order, each once. The gateway
 * joins wakes of different tickets that waited together into one row.
 */
export function ticketKeysOf(openerText: string): string[] {
  const keys: string[] = [];
  for (const line of openerText.split("\n")) {
    const t = line.trimStart();
    if (t.startsWith(FROM_MARK)) {
      const k = t.slice(FROM_MARK.length).trim();
      if (FROM_KEY_RE.test(k) && !keys.includes(k)) {
        keys.push(k);
      }
    }
  }
  return keys;
}

/** True when the row carries a `⟦FROM⟧` line at all, good key or not. */
export function hasFromLine(openerText: string): boolean {
  return openerText.split("\n").some((line) => line.trimStart().startsWith(FROM_MARK));
}

/**
 * The text with every `⟦TASK⟧` and `⟦FROM⟧` line taken out: what a surface that quotes the row may show. (The name
 * is round 2's; round 3 added the `⟦FROM⟧` line.)
 */
export function stripTaskLine(text: string): string {
  return text.includes(TASK_MARK) || text.includes(FROM_MARK)
    ? text.replace(MARK_LINE_RE, "").replace(/\n+$/, "")
    : text;
}

/**
 * The words the blue row of an agent's prompt shows under its badge (`body`: the text after `⟦AGENT:…⟧`). A wake that
 * carries a task line reads `finished: <task line>` in place of `turn finished, continue` (`cut, not finished: …` when
 * an error cut the turn); every `⟦TASK⟧` and `⟦FROM⟧`
 * line is taken out. A row without either is returned as it is.
 */
export function agentRowBody(body: string): string {
  if (!body.includes(TASK_MARK) && !body.includes(FROM_MARK)) {
    return body;
  }
  // FORK 2026-12-28 (joined wakes): each later wake of a joined row reads `<its label> finished: <its task>`, never
  // its raw `⟦AGENT:…⟧` head.
  // a later wake opens with its own `[Sun 2026-12-27 15:26 GMT+1]` stamp, as the gateway stores it
  const next = /\n[ \t]*(?:\[[^\]\n]*\][ \t]*)?⟦AGENT:([^⟧\n]*)⟧[ \t]*/u.exec(body);
  if (next) {
    const label = next[1].trim();
    const later = agentRowBody(body.slice(next.index + next[0].length));
    return `${agentRowBody(body.slice(0, next.index)).replace(/\n+$/, "")}\n${label ? `${label} ` : ""}${later}`;
  }
  const task = reportTask(body);
  const rest = stripTaskLine(body);
  const nl = rest.indexOf("\n");
  const first = (nl < 0 ? rest : rest.slice(0, nl)).trim();
  if (task && (first === WAKE_LINE || first === CUT_LINE)) {
    return `${first === CUT_LINE ? "cut, not finished" : "finished"}: ${task}${nl < 0 ? "" : rest.slice(nl)}`;
  }
  return rest;
}
