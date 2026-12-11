// FORK 2026-12-05 (mega-chat phase 2, bible §5.88 decisions 1 and 7; tinker-ui.md §5.8BG): the HEAD of an opened ticket.
//
// With the area switch on, the chat on screen shows above its messages what it is (one line of facts under its title in
// the chat head), its switches and buttons (the bar), and its plan (the plan block). Every control reuses an act the
// page already has; app.ts gathers the facts, calls these functions and wires the clicks.
//
// Pure: no DOM, no storage, no clock, no gateway.
import { gaugeOf } from "./tickets-rail.js";

type Escape = (s: string) => string;

// ── the subtitle: one muted line of facts under the chat's title ──

export type TicketSubFacts = {
  /** The area the chat is filed in. */
  areaName: string | null;
  /** The session row's creation time (ms), when the row carries one. */
  openedAt: number | null;
  /** The model's short name, as the rail's chip shows it. */
  model: string | null;
  /** Tokens used over the context window, as the rail's gauge reads it. */
  ctx: number | null;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "30 Nov", in the page's own clock zone. */
export function dayMonth(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** The facts the page knows, in order, each left out when unknown. */
export function ticketSubWords(f: TicketSubFacts): string[] {
  const words: string[] = [];
  const area = f.areaName?.trim();
  if (area) {
    words.push(area);
  }
  if (f.openedAt !== null && Number.isFinite(f.openedAt) && f.openedAt > 0) {
    words.push(`open since ${dayMonth(f.openedAt)}`);
  }
  const model = f.model?.trim();
  if (model) {
    words.push(model);
  }
  const gauge = gaugeOf(f.ctx);
  if (gauge !== null) {
    words.push(`context ${gauge} %`);
  }
  return words;
}

/** The line's text, every fact escaped, joined by " · "; "" when nothing is known. */
export function ticketSubHtml(f: TicketSubFacts, esc: Escape): string {
  return ticketSubWords(f).map(esc).join(" · ");
}

// ── the bar: Slave and Gantt switches at the left, Compact and Sleep at the right ──

/** The chat on screen in its chain: the master, a slave (with its master's title), or neither. */
export type TicketChainRole = { role: "master" } | { role: "slave"; masterTitle: string } | null;

export type TicketBarInputs = {
  chain: TicketChainRole;
  /** `available`: the chat has a chart to show (the head's 📊 rule); `open`: its chart covers the chat now. */
  gantt: { available: boolean; open: boolean };
  /** The context panel's COMPACT state for this chat (context-buttons.ts buttonState), passed through. */
  compact: { disabled: boolean; reason?: string; title: string; armed: boolean };
  /** Main's own chat never closes. */
  canSleep: boolean;
  /**
   * FORK 2026-12-05 (lane root, tinker-ui.md §5.8BI): the tickets rail is on screen, so the chat's card carries the
   * Slave and Gantt switches and Close; the bar keeps Compact (and a slave's "slave of" words).
   */
  onCard?: boolean;
};

export type TicketSwitch = { on: boolean; disabled: boolean; hint: string };

export type TicketBarState = {
  /** null: the chat on screen is a slave, and `slaveOf` names its master instead. */
  slave: TicketSwitch | null;
  slaveOf: string | null;
  /** null: the switch is on the chat's card (onCard). */
  gantt: TicketSwitch | null;
  compact: { disabled: boolean; label: string; hint: string };
  sleep: { hint: string } | null;
};

export const NO_PLAN_TO_CHART = "No plan to chart yet";
export const SLEEP_HINT = "Close the tab. The chat is kept; a click in Asleep wakes it.";

/** Compact's label, hint and state from the context panel's COMPACT state: the disabled reason is its hint. */
export function ticketCompactView(c: TicketBarInputs["compact"]): TicketBarState["compact"] {
  return {
    disabled: c.disabled,
    label: c.armed ? "Sure?" : "Compact",
    hint: c.disabled && c.reason ? `Unavailable: ${c.reason}.` : c.title,
  };
}

export function ticketBarState(i: TicketBarInputs): TicketBarState {
  const isSlave = i.chain?.role === "slave";
  const master = i.chain?.role === "master";
  const onCard = i.onCard === true;
  return {
    slave:
      isSlave || onCard
        ? null
        : {
            on: master,
            disabled: false,
            hint: master
              ? "This chat drives a slave. Off releases the chain."
              : "Pick a slave for this chat from the other chats of its area.",
          },
    slaveOf: i.chain?.role === "slave" ? i.chain.masterTitle : null,
    gantt: onCard
      ? null
      : i.gantt.available
        ? {
            on: i.gantt.open,
            disabled: false,
            hint: i.gantt.open ? "Back to the chat" : "Gantt chart of this chat's plan",
          }
        : { on: false, disabled: true, hint: NO_PLAN_TO_CHART },
    compact: ticketCompactView(i.compact),
    sleep: i.canSleep && !onCard ? { hint: SLEEP_HINT } : null,
  };
}

function switchHtml(act: string, label: string, s: TicketSwitch, esc: Escape): string {
  return (
    `<button type="button" class="th-sw${s.on ? " th-sw--on" : ""}" role="switch" aria-checked="${s.on}"` +
    `${s.disabled ? ` aria-disabled="true"` : ""} data-th-act="${act}" data-hint="${esc(s.hint)}">` +
    `<i aria-hidden="true"></i>${esc(label)}</button>`
  );
}

export function ticketBarHtml(s: TicketBarState, esc: Escape): string {
  const left =
    (s.slave
      ? switchHtml("slave", "Slave", s.slave, esc)
      : s.slaveOf !== null
        ? `<span class="th-slave-of">slave of <b>${esc(s.slaveOf)}</b></span>`
        : "") + (s.gantt ? switchHtml("gantt", "Gantt", s.gantt, esc) : "");
  const right =
    `<button type="button" class="th-btn" data-th-act="compact"${s.compact.disabled ? ` aria-disabled="true"` : ""}` +
    ` data-hint="${esc(s.compact.hint)}">${esc(s.compact.label)}</button>` +
    (s.sleep
      ? `<button type="button" class="th-btn" data-th-act="sleep" data-hint="${esc(s.sleep.hint)}">Sleep</button>`
      : "");
  return `<span class="th-left">${left}</span><span class="th-right">${right}</span>`;
}

// ── the plan block ──

export type TicketPlanStepStatus = "pending" | "in_progress" | "done" | "error";
export type TicketPlanStep = { title: string; status: TicketPlanStepStatus; note?: string };
export type TicketPlan = {
  status: "in_progress" | "done" | "aborted";
  steps: readonly TicketPlanStep[];
};

export type PlanRowMark = "done" | "doing" | "todo" | "error";
export type PlanRow = { mark: PlanRowMark; title: string; note: string | null };

/** At most this many rows show at once; a longer plan scrolls inside the block. */
export const PLAN_ROWS_MAX = 8;

/** A plan to show: not closed (a closed plan is null), not aborted, with at least one step. */
export function planIsOpen(plan: TicketPlan | null | undefined): plan is TicketPlan {
  return !!plan && plan.status !== "aborted" && Array.isArray(plan.steps) && plan.steps.length > 0;
}

export function planRows(steps: readonly TicketPlanStep[]): PlanRow[] {
  return steps.map((s) => {
    const note = typeof s.note === "string" ? s.note.trim() : "";
    return {
      mark:
        s.status === "done"
          ? "done"
          : s.status === "in_progress"
            ? "doing"
            : s.status === "error"
              ? "error"
              : "todo",
      title: (s.title ?? "").trim() || "Step",
      note: note || null,
    };
  });
}

export function planCount(steps: readonly TicketPlanStep[]): { done: number; total: number } {
  return { done: steps.filter((s) => s.status === "done").length, total: steps.length };
}

/** Folded at first when every step is done; open while work remains. */
export function planFoldedByDefault(steps: readonly TicketPlanStep[]): boolean {
  return steps.length > 0 && steps.every((s) => s.status === "done");
}

export type PlanBlockView = {
  rows: PlanRow[];
  done: number;
  total: number;
  folded: boolean;
  /** More rows than PLAN_ROWS_MAX: the list scrolls inside the block. */
  scrolls: boolean;
};

/** null when there is no plan to show (no block, no empty frame). */
export function planBlockView(
  plan: TicketPlan | null | undefined,
  stored: boolean | undefined,
): PlanBlockView | null {
  if (!planIsOpen(plan)) {
    return null;
  }
  const { done, total } = planCount(plan.steps);
  return {
    rows: planRows(plan.steps),
    done,
    total,
    folded: stored ?? planFoldedByDefault(plan.steps),
    scrolls: plan.steps.length > PLAN_ROWS_MAX,
  };
}

const MARK_WORDS: Record<PlanRowMark, string> = {
  done: "done",
  doing: "in progress",
  todo: "to do",
  error: "failed",
};

export function planBlockHtml(v: PlanBlockView, esc: Escape): string {
  const rows = v.rows
    .map(
      (r) =>
        `<li class="th-step th-step--${r.mark}"><span class="th-mk" role="img" aria-label="${MARK_WORDS[r.mark]}"></span>` +
        `<span class="th-step-title">${esc(r.title)}</span>` +
        (r.note
          ? `<span class="th-step-note" data-hint="${esc(r.note)}">${esc(r.note)}</span>`
          : "") +
        `</li>`,
    )
    .join("");
  return (
    `<button type="button" class="th-plan-head" data-th-act="fold" aria-expanded="${!v.folded}">` +
    `<span class="th-caret" aria-hidden="true">${v.folded ? "▸" : "▾"}</span><b>Plan</b>` +
    `<span class="th-count">${v.done} of ${v.total} done</span></button>` +
    (v.folded ? "" : `<ol class="th-steps${v.scrolls ? " th-steps--scroll" : ""}">${rows}</ol>`)
  );
}

// ── the fold, kept per chat (a ui-state choice) ──

/** ui-state choice: chat session key → folded, only where the person's choice differs from the default. */
export const TICKET_PLAN_FOLDS_CHOICE = "ticket:plan-folds";
/** The newest choices kept; the oldest go first. */
export const PLAN_FOLDS_MAX = 100;

export function parsePlanFolds(raw: string): Record<string, boolean> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  const out: Record<string, boolean> = {};
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return out;
  }
  for (const [key, folded] of Object.entries(data)) {
    if (key && typeof folded === "boolean") {
      out[key] = folded;
    }
  }
  return out;
}

/** The person folds or opens one chat's plan: a choice equal to the default is dropped, the newest goes last. */
export function withPlanFold(
  folds: Record<string, boolean>,
  key: string,
  folded: boolean,
  foldedByDefault: boolean,
  max = PLAN_FOLDS_MAX,
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(folds)) {
    if (k !== key) {
      next[k] = v;
    }
  }
  if (folded !== foldedByDefault) {
    next[key] = folded;
  }
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) {
    delete next[k];
  }
  return next;
}

export function serializePlanFolds(folds: Record<string, boolean>): string {
  return Object.keys(folds).length ? JSON.stringify(folds) : "{}";
}
