// timing-owner.ts — FORK 2026-12-21: which turn a TURN TIMING box belongs to, and where the feed draws it.
//
// The box is the browser's own row: the server never has it, so a reload puts back every box this browser stored for
// the chat (client-rows.ts, up to 400) beside the ~100 rows the server sends, and a trimmed page keeps its boxes. A box
// whose turn is not on the page had no turn to sit in and was drawn above the first prompt: 168 in one stack in one
// work mega-chat (2026-12-21 07:44). The mega-chat draws whatever no exchange holds on top of the topics, so no Dismiss could
// fold them. Two more ways out of its turn: a wake's box is written before the wake's own row reaches the page, and the
// stored anchor is the first 80 characters of the prompt, the same for every wake of one worker.
//
// The rule, applied to the rows as they are painted (`messages` and the store are never touched): a box is drawn in its
// own turn, or not at all while that turn is not on the page. It comes back with its turn when he scrolls back to it.
// The turn is the one whose prompt carries the run's id (the row's `idempotencyKey`, or the bubble's `_clientMsgId`), or
// that holds a row this page watched the run write. Time decides only where no id speaks: a box never joins a turn whose
// prompt names another run. A box already inside its turn stays exactly where it was written.

import { historyPromptKey, historyRowTime } from "./history-reconcile.js";
import { ANCHOR_AT_FIELD, ANCHOR_PROMPT_FIELD } from "./msg-order.js";

type Row = Record<string, unknown>;

export type TimingPlacement<R> = {
  /** The rows to draw, each box in its own turn. The same array when nothing had to move. */
  view: R[];
  /** Boxes of the run that is starting, whose prompt has not reached the page: drawn at the very end. */
  starting: R[];
};

/** A box may be written this long before the server's stamp of its own prompt (two clocks, and the send). */
const PROMPT_SLACK_MS = 120_000;

const isBox = (r: Row): boolean => r?._isPhaseTiming === true;

function boxTime(b: Row): number | null {
  for (const v of [b[ANCHOR_AT_FIELD], b.ts]) {
    if (typeof v === "number" && Number.isFinite(v)) {
      return v;
    }
  }
  return null;
}

/** An assistant row that says something: what a reader calls the answer. */
function speaks(r: Row): boolean {
  if (r.role !== "assistant" || r._isReasoning === true || isBox(r)) {
    return false;
  }
  const c = r.content;
  return Array.isArray(c)
    ? c.some((b: Row) => b?.type === "text" && String(b.text ?? "").trim() !== "")
    : typeof c === "string" && c.trim() !== "";
}

export function placeTimingBoxes<R extends Row>(
  view: R[],
  opts: {
    /** The row opens a turn (chat-units.ts isRunBoundary). */
    isBoundary: (row: R) => boolean;
    /** A prompt's words, for the time rule. */
    textOf: (row: R) => string | null;
    /** The chat's turn is still going. */
    inFlight: boolean;
  },
): TimingPlacement<R> {
  if (!view.some(isBox)) {
    return { view, starting: [] };
  }
  type Turn = {
    from: number;
    key: string | null;
    time: number | null;
    row: R;
    /** A 🌿 section closes a run in it: the reflection has a run id of its own and no prompt. */
    reflects: boolean;
  };
  const turns: Turn[] = [];
  const turnOfRow: number[] = []; // the turn each row stands in, -1 before the first prompt
  const byRun = new Map<string, number>(); // a run's id → the turn holding a row the page saw it write
  let firstTime: number | null = null;
  let headSpeaks = false;
  let lastRow = -1; // the last row that is not a box
  view.forEach((r, i) => {
    if (!isBox(r)) {
      lastRow = i;
      firstTime ??= historyRowTime(r);
      if (r.role === "user" && opts.isBoundary(r)) {
        turns.push({
          from: i,
          key: historyPromptKey(r),
          time: historyRowTime(r),
          row: r,
          reflects: false,
        });
      } else {
        if (turns.length === 0) {
          headSpeaks ||= speaks(r);
        } else if (r.role !== "user" && opts.isBoundary(r)) {
          turns[turns.length - 1].reflects = true;
        }
        for (const id of [r._runId, r._reasoningRunId]) {
          if (typeof id === "string" && id !== "") {
            byRun.set(id, turns.length - 1);
          }
        }
      }
    }
    turnOfRow.push(turns.length - 1);
  });
  const byKey = new Map<string, number>();
  turns.forEach((t, i) => {
    if (t.key !== null) {
      byKey.set(t.key, i);
    }
  });

  /** The box's turn; -1 = the rows before the first prompt; null = not on the page; undefined = nothing to go by. */
  const ownerOf = (b: R): number | null | undefined => {
    const run = typeof b._phaseRunId === "string" ? b._phaseRunId : "";
    const own = run ? (byKey.get(run) ?? byRun.get(run)) : undefined;
    if (own !== undefined) {
      return own;
    }
    const at = boxTime(b);
    if (at === null || firstTime === null || turns.every((t) => t.time === null)) {
      return undefined;
    }
    // Its own prompt by its words, near its time, among the prompts no other run's id claims.
    const words = b[ANCHOR_PROMPT_FIELD];
    let best: number | undefined;
    if (typeof words === "string" && words.trim() !== "") {
      turns.forEach((t, i) => {
        const gap = t.time === null ? Infinity : Math.abs(t.time - at);
        if (
          (!run || t.key === null) &&
          gap <= PROMPT_SLACK_MS &&
          (best === undefined || gap < Math.abs((turns[best].time ?? 0) - at)) &&
          (opts.textOf(t.row) ?? "").includes(words.trim())
        ) {
          best = i;
        }
      });
    }
    if (best !== undefined) {
      return best;
    }
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i].time;
      if (t !== null && t <= at) {
        const mine = !run || turns[i].key === null || b._fractalPass === true || turns[i].reflects;
        return mine ? i : null;
      }
    }
    // Before every prompt on the page: with the answer the page opens on, if no run id says otherwise.
    return !run && headSpeaks && firstTime <= at ? -1 : null;
  };

  // The run that is starting: the page's last row is its box, newer than every prompt, and no prompt carries its id yet.
  const last = view[view.length - 1];
  const lastRun = isBox(last) && typeof last._phaseRunId === "string" ? last._phaseRunId : "";
  const newest = turns[turns.length - 1];
  const startingRun =
    opts.inFlight &&
    lastRun !== "" &&
    newest?.key != null &&
    !byKey.has(lastRun) &&
    !byRun.has(lastRun) &&
    (boxTime(last) ?? 0) >= (newest.time ?? 0)
      ? lastRun
      : null;

  const starting: R[] = [];
  const gone = new Set<number>();
  const afterPrompt = new Map<number, R[]>();
  const atEnd = new Map<number, R[]>();
  const add = (m: Map<number, R[]>, k: number, r: R) => m.set(k, [...(m.get(k) ?? []), r]);
  view.forEach((b, i) => {
    if (!isBox(b)) {
      return;
    }
    if (startingRun !== null && b._phaseRunId === startingRun && i > lastRow) {
      gone.add(i);
      starting.push(b);
      return;
    }
    const own = ownerOf(b);
    if (own === undefined || own === turnOfRow[i]) {
      return;
    }
    gone.add(i);
    if (own === null) {
      return;
    }
    // Written before its prompt reached the page: right under the prompt, where a box always starts. Put back after its
    // turn (a reload): at the turn's end, where a reload puts every box.
    if (own >= 0 && i < turns[own].from) {
      add(afterPrompt, own, b);
    } else {
      add(atEnd, own, b);
    }
  });
  if (gone.size === 0) {
    return { view, starting };
  }
  const out: R[] = [];
  view.forEach((r, i) => {
    const t = turnOfRow[i];
    const opens = t >= 0 && turns[t].from === i;
    if (opens) {
      out.push(...(atEnd.get(t - 1) ?? []));
    }
    if (!gone.has(i)) {
      out.push(r);
    }
    if (opens) {
      out.push(...(afterPrompt.get(t) ?? []));
    }
  });
  out.push(...(atEnd.get(turns.length - 1) ?? []));
  return { view: out, starting };
}

/**
 * The stored boxes, one per run. A page reloaded in the middle of a turn used to open a second box for the same run, so
 * the store holds pairs: put back together, the first box takes the later one's stages. The store keeps both.
 */
export function oneBoxPerRun<T extends { row: Row }>(stored: readonly T[]): T[] {
  const out: T[] = [];
  const at = new Map<string, number>();
  for (const s of stored) {
    const run = isBox(s.row) && typeof s.row._phaseRunId === "string" ? s.row._phaseRunId : "";
    const id = `${run}\n${s.row._fractalPass === true}`;
    const first = run ? at.get(id) : undefined;
    if (first === undefined) {
      if (run) {
        at.set(id, out.length);
      }
      out.push(s);
      continue;
    }
    const entriesOf = (r: Row) =>
      Array.isArray(r._phaseEntries) ? (r._phaseEntries as Array<Row>) : [];
    const seen = new Set<string>();
    const _phaseEntries = [...entriesOf(out[first].row), ...entriesOf(s.row)].filter((e) => {
      const key = `${String(e.label)}\n${String(e.startedAt)}`;
      return !seen.has(key) && !!seen.add(key);
    });
    out[first] = { ...out[first], row: { ...out[first].row, _phaseEntries } };
  }
  return out;
}
