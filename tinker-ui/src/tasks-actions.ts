// FORK 2026-12-13 (tasks outcomes): the two step actions of the Tasks panel, pure parts. app.ts does the I/O.
// 1. Daa (`data-tasks-daa`): a needs-you step he should not have had to decide. ONE scoped feedback line goes to the
//    owning area's butler (its mega-chat root), only after a fresh read shows the decision still open in that area.
//    The need itself is never answered or closed from here.
// 2. Note (`data-tasks-note`): the Auto-remind line that named this card and step, or, before any did, a short note
//    with the step's status, its blocker or ask and the reminder's prompt file.
import {
  cardOutcome,
  type TaskCard,
  type TaskOutcome,
  type TaskStep,
  type TasksView,
} from "./tasks-panel.js";

/** The words he asked for, word for word. */
export const DAA_TEXT =
  "Daa: I should not have had to decide this. Make the reversible call yourself, record why and continue the " +
  "original task. This is not permission to spend, send, delete or override approvals.";

/** Card, step and need ids as the boards write them; anything else is refused before it reaches a message or a selector. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isTaskId(v: unknown): v is string {
  return typeof v === "string" && ID_RE.test(v);
}

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export type DaaInput = {
  needId: string;
  cardId: string;
  stepId: string;
  /** The area of the mega-chat on screen, read after the fresh decisions read. */
  rootArea: string | null;
  /** The area the tapped panel was drawn for; a switch during the read refuses. */
  panelArea?: string | null;
  /** The card as the last board read has it. */
  card: TaskCard | undefined;
  /** The open decision ids of the card's area, from a read made just now; null when that read failed. */
  openNeedIds: readonly string[] | null;
  /** The area's butler: its mega-chat root session key. */
  butlerKey: string | null;
  /** Needs already sent, or on their way, from this page. */
  done: ReadonlySet<string>;
};

export type DaaPlan =
  | { ok: true; area: string; key: string; text: string; idempotencyKey: string }
  | { ok: false; why: string };

/** Whether the Daa may go, and the one message if so. Every refusal is a plain sentence for the toast. */
export function daaPlan(i: DaaInput): DaaPlan {
  if (!isTaskId(i.needId) || !isTaskId(i.cardId) || !isTaskId(i.stepId)) {
    return { ok: false, why: "Not sent: this step's ids are not valid." };
  }
  if (i.done.has(i.needId)) {
    return { ok: false, why: "Already sent to the butler for this decision." };
  }
  const card = i.card;
  if (!card || card.id !== i.cardId) {
    return { ok: false, why: "Not sent: this card is no longer on the board." };
  }
  if (card.dismissedAt !== null) {
    return { ok: false, why: "Not sent: this card was dismissed." };
  }
  if (
    !i.rootArea ||
    card.area !== i.rootArea ||
    (i.panelArea !== undefined && i.panelArea !== i.rootArea)
  ) {
    return { ok: false, why: "Not sent: this card belongs to another area." };
  }
  const step: TaskStep | undefined = card.steps.find((s) => s.id === i.stepId);
  if (!step) {
    return { ok: false, why: "Not sent: this step is no longer on the card." };
  }
  if (step.need !== i.needId || step.state !== "needs-you") {
    return { ok: false, why: "Not sent: this step no longer waits for this decision." };
  }
  if (i.openNeedIds === null) {
    return { ok: false, why: "Not sent: the open decisions could not be read again. Try again." };
  }
  if (!i.openNeedIds.includes(i.needId)) {
    return { ok: false, why: "Not sent: this decision is no longer open." };
  }
  if (!i.butlerKey) {
    return { ok: false, why: "Not sent: this area's butler chat is not open." };
  }
  return {
    ok: true,
    area: card.area,
    key: i.butlerKey,
    text: `${DAA_TEXT}\n\nCard ${card.id} · step ${step.id} · decision ${i.needId}`,
    idempotencyKey: `tasks-daa-${i.needId}`,
  };
}

/** The open decision ids of one area in a `/api/pending` answer's parsed areas. */
export function openNeedIdsOf(
  areas: Record<string, readonly { id: string; area?: string }[]> | null,
  area: string,
): string[] | null {
  if (!areas) return null;
  return (areas[area] ?? []).map((it) => it.id);
}

export type ReminderStepRef = {
  card: string;
  step: string;
  rest: string;
  /** red / amber / gold; "" when the line has none. */
  level: string;
  /** How long it has been quiet, as the gateway wrote it ("3 h"). */
  quiet: string;
  /** The step's own words. */
  label: string;
};

const STEP_LINE_RE = /^-[ \t]+(\S+)[ \t]+·[ \t]+(\S+)[ \t]+·[ \t]*(.*)$/gmu;

/** The `- CARD · STEP · level · quiet · label` lines of a reminder body (megachat-reminder.mjs reminderMessage). */
export function reminderStepRefs(body: string): ReminderStepRef[] {
  const out: ReminderStepRef[] = [];
  for (const m of body.replace(/\r\n?/g, "\n").matchAll(STEP_LINE_RE)) {
    const card = m[1] ?? "";
    const step = m[2] ?? "";
    if (isTaskId(card) && isTaskId(step)) {
      const rest = (m[3] ?? "").trim();
      const [level = "", quiet = "", ...words] = rest.split(/[ \t]+·[ \t]+/u);
      out.push({
        card,
        step,
        rest,
        level: level.trim(),
        quiet: quiet.trim(),
        label: words.join(" · ").trim(),
      });
    }
  }
  return out;
}

/**
 * One link per step line, back to that card and step on the Tasks panel. The ids stay in data attributes; the button
 * shows the step's words and how long it is quiet. Every string is escaped.
 */
export function reminderStepLinksHtml(refs: readonly ReminderStepRef[]): string {
  if (!refs.length) return "";
  return (
    `<div class="reminder-steps">` +
    refs
      .map((r) => {
        const label = r.label || "Open this step";
        const quiet = r.quiet ? ` · quiet ${r.quiet}` : "";
        return (
          `<button type="button" class="reminder-step-link${r.level ? ` reminder-step-link--${esc(r.level)}` : ""}"` +
          ` data-tasks-open-card="${esc(r.card)}" data-tasks-open-step="${esc(r.step)}"` +
          ` title="Open on the Docket">${esc(label)}${esc(quiet)}</button>`
        );
      })
      .join("") +
    `</div>`
  );
}

const STATE_WORDS: Record<TaskStep["state"], string> = {
  todo: "to do",
  going: "in progress",
  claimed: "in progress",
  "needs-you": "waits for your call",
  parked: "blocked",
  done: "done",
};
const OUTCOME_WORDS: Record<TaskOutcome, string> = {
  decision: "waits for your call",
  blocked: "blocked",
  review: "to check",
  running: "in progress",
  verified: "verified",
};

/**
 * What the step comes to, in plain words, and why: its own outcome first; else the card's blocked or your-call outcome
 * when this is the step the card's blocker box names (tasks-panel.ts blockerHtml picks it the same way); else its state.
 */
export function stepStatus(card: TaskCard, step: TaskStep): { words: string; why: string | null } {
  const proven = step.state === "done" && !!step.proof;
  const own = step.outcome ?? null;
  if (own) {
    return {
      words: OUTCOME_WORDS[own === "verified" && !proven ? "review" : own],
      why: step.reason ?? step.waitsFor ?? null,
    };
  }
  const co = cardOutcome(card);
  if ((co === "blocked" || co === "decision") && step.state !== "done") {
    const open = card.steps.filter((s) => s.state !== "done");
    const stuck =
      open.find((s) => (s.outcome ?? null) === co) ??
      open.find((s) => s.state === (co === "blocked" ? "parked" : "needs-you")) ??
      open.find((s) => s.dropped) ??
      null;
    if (stuck?.id === step.id) {
      return { words: OUTCOME_WORDS[co], why: step.reason ?? card.reason ?? step.waitsFor ?? null };
    }
  }
  return {
    words: STATE_WORDS[step.state] ?? step.state,
    why: step.reason ?? step.waitsFor ?? null,
  };
}

/** The note for a step no reminder has named yet: status, blocker or ask, and the reminder's prompt file. */
export function stepNoteHtml(o: {
  card: TaskCard;
  step: TaskStep;
  promptFile: string | null;
}): string {
  const { card, step } = o;
  const st = stepStatus(card, step);
  const why = st.why ?? (step.need ? "A decision waits for you on the board." : "");
  const rows = [
    `<div class="tasks-note-head">${esc(card.title)} · ${esc(step.label)}</div>`,
    `<div class="tasks-note-row">Status: ${esc(st.words)}` +
      (step.dropped ? ` · quiet (${esc(step.dropped.level)})` : "") +
      `</div>`,
    why ? `<div class="tasks-note-row">Why: ${esc(why)}</div>` : "",
    step.ask ? `<div class="tasks-note-row">Ask: ${esc(step.ask)}</div>` : "",
    `<div class="tasks-note-row tasks-note-quiet">No Auto-remind line has named this step yet.</div>`,
    o.promptFile
      ? `<code class="fs-link user-prompt-link" data-path="${esc(o.promptFile)}" title="Open ${esc(o.promptFile)}">📝 prompt ↗</code>`
      : "",
  ];
  return (
    `<div class="tasks-note" role="dialog" aria-label="Step note" data-note-card="${esc(card.id)}"` +
    ` data-note-step="${esc(step.id)}">${rows.join("")}</div>`
  );
}

const addOnce = (list: readonly string[] | undefined, v: string): string[] =>
  (list ?? []).includes(v) ? [...(list ?? [])] : [...(list ?? []), v];

/**
 * The view that puts one card's step on screen: no filter, the card open, its section's "Show more", the
 * "Done earlier" fold and the card's "+N more" and "✓ N more done" lists unfolded. `where` is the card's place from
 * tasksCardSections (a section state, "earlier" or "dismissed"); a dismissed card or an unknown one gives null.
 */
export function viewForStep(
  view: TasksView,
  where: string | undefined,
  cardId: string,
): TasksView | null {
  if (!where || where === "dismissed") return null;
  const next: TasksView = {
    ...view,
    filter: null,
    openCard: cardId,
    openSteps: addOnce(view.openSteps, cardId),
    openDone: addOnce(view.openDone, cardId),
  };
  if (where === "earlier") next.openEarlier = true;
  else next.openMore = addOnce(view.openMore, where);
  return next;
}

/**
 * Where a link to a card's step lands on the drawn board: the step's row, else its card. A task folded under "N more
 * tasks" draws no row, so a reminder that named it lands on the card (2026-12-14; the Docket lists all tasks, 12-18).
 * Null when the ids are not task ids or the card is not drawn.
 */
export function stepTarget(
  root: ParentNode | null | undefined,
  cardId: string,
  stepId: string,
): HTMLElement | null {
  if (!root || !isTaskId(cardId) || !isTaskId(stepId)) return null;
  return (
    root.querySelector<HTMLElement>(`li[data-tasks-step="${stepId}"][data-card-id="${cardId}"]`) ??
    root.querySelector<HTMLElement>(`[data-tasks-card="${cardId}"]`)
  );
}
