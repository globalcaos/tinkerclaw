// FORK 2026-12-11 (tasks panel): the pure parts of the Tasks panel's wiring in app.ts and phone-mode.ts, kept here so a
// test can reach them: the board's address, the button's badge, the Discuss reference and its link to the sent prompt,
// the pending item's own card for a needs-you step, and the view's changes on a tap. No DOM, no fetch.
import type { TasksFeed, TasksView } from "./tasks-panel.js";

/** How often the board is read again while the page shows (the pending panel's re-read). */
export const TASKS_REREAD_MS = 20_000;
/** How long the "Dismissed · Undo" line stays where the card was. */
export const TASKS_UNDO_MS = 8_000;

/** The board of an area, or of every area. */
export function tasksUrl(area: string): string {
  return `/api/tasks?area=${encodeURIComponent(area)}`;
}

/** The feed narrowed to one area's cards: the badge counts the root's own area even while the panel shows them all. */
export function feedOfArea(feed: TasksFeed | null, area: string): TasksFeed | null {
  return feed && { ...feed, cards: feed.cards.filter((c) => c.area === area) };
}

/**
 * FORK 2026-12-13 (compact head: the Tasks button shows only its count): the button is its number of
 * open tasks (0 too) and the dot; the number wears the bright pill while some are new.
 */
export function tasksBadgeHtml(badge: {
  count: number;
  dot: "red" | "gold" | null;
  total?: number;
}): string {
  const dot = badge.dot
    ? `<span class="tasks-btn-dot tasks-btn-dot--${badge.dot}" aria-label="${badge.dot === "red" ? "a topic is blocked" : "a topic needs you"}"></span>`
    : "";
  const total = badge.total ?? 0;
  // FORK 2026-12-18 (subjects weave): a card is a subject on the Docket.
  // FORK 2026-12-22 (docket round 2): the number is what waits for him, nothing else.
  const label = `${total} topic${total === 1 ? "" : "s"} waiting for you${badge.count > 0 ? `, ${badge.count} new` : ""}`;
  return (
    `<span class="tasks-btn-count${badge.count > 0 ? " tasks-btn-count--new" : ""}" aria-label="${label}">${total}</span>` +
    dot
  );
}

// ── Discuss ──

/**
 * What Discuss puts in the composer: the reference on its own line in front of whatever he was typing, the caret at
 * the end. `marker` is the reference without its trailing space: the sent prompt still holding it is the sign he
 * discussed this card.
 */
export function taskDiscussDraft(
  draft: string,
  title: string,
  stepLabel: string | null,
): { text: string; caret: number; marker: string } {
  const marker = stepLabel
    ? `Regarding the task "${stepLabel}" of "${title}":`
    : `Regarding the topic "${title}":`;
  const kept = draft.replace(/^\s+|\s+$/g, "");
  const text = kept ? `${marker}\n${kept}` : `${marker} `;
  return { text, caret: text.length, marker };
}

/** A Discuss waiting for his prompt: the card (and step) it names, the root chat it goes to, the reference line. */
export type TaskDiscussLink = {
  area: string;
  cardId: string;
  stepId: string | null;
  root: string;
  marker: string;
};

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The links kept across a reload (sessionStorage), of a good shape only; never throws. */
export function parseTaskDiscussLinks(raw: string | null): TaskDiscussLink[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(v)) {
      return [];
    }
    return v.flatMap((x): TaskDiscussLink[] => {
      const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
      const l = {
        area: str(o.area),
        cardId: str(o.cardId),
        stepId: str(o.stepId) || null,
        root: str(o.root),
        marker: str(o.marker),
      };
      return l.area && l.cardId && l.root && l.marker ? [l] : [];
    });
  } catch {
    return [];
  }
}

/** A new link replaces an older one for the same card in the same root; at most 20 kept. */
export function withTaskDiscussLink(
  links: readonly TaskDiscussLink[],
  link: TaskDiscussLink,
): TaskDiscussLink[] {
  return [...links.filter((l) => !(l.cardId === link.cardId && l.root === link.root)), link].slice(
    -20,
  );
}

/** The links a prompt sent to `sentKey` answers (it still holds their reference line), and the rest. */
export function taskLinksAnsweredBy(
  links: readonly TaskDiscussLink[],
  sentKey: string,
  text: string,
  keyMatches: (a: string, b: string) => boolean,
): { hit: TaskDiscussLink[]; rest: TaskDiscussLink[] } {
  const hit: TaskDiscussLink[] = [];
  const rest: TaskDiscussLink[] = [];
  for (const l of links) {
    (keyMatches(l.root, sentKey) && text.includes(l.marker) ? hit : rest).push(l);
  }
  return { hit, rest };
}

// ── needs-you ──

const PD_LIST = `<div class="pd-list">`;

/**
 * The cards of the pending panel's own HTML (`panelHtml`), without its head: a needs-you step shows the pending item
 * drawn by the pending panel itself, so its buttons are the same and a tap goes the same road. "" when none.
 */
export function pendingCardsOf(panel: string): string {
  const at = panel.indexOf(PD_LIST);
  if (at < 0 || !panel.endsWith("</div>")) {
    return "";
  }
  return panel.slice(at + PD_LIST.length, -"</div>".length);
}

// ── the view ──

/** A tap on the board that only changes what it shows. */
export type TasksViewAct =
  | { kind: "filter"; filter: string }
  | { kind: "scope"; scope: string }
  | { kind: "card"; id: string }
  | { kind: "done-open"; id: string }
  | { kind: "earlier" }
  | { kind: "dismissed-open" }
  | { kind: "fold"; fold: string }
  | { kind: "more"; section: string }
  | { kind: "steps-more"; id: string };

const STATES: ReadonlySet<string> = new Set(["needs-you", "dropped", "going", "parked", "done"]);

const toggled = (list: readonly string[], id: string): string[] =>
  list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

/** The view after a tap. */
export function tasksViewAfter(view: TasksView, act: TasksViewAct): TasksView {
  switch (act.kind) {
    case "filter":
      // The chip that is on carries "": every card again.
      return {
        ...view,
        filter: STATES.has(act.filter) ? (act.filter as TasksView["filter"]) : null,
      };
    case "scope":
      return act.scope === "all" || act.scope === "area"
        ? { ...view, scope: act.scope, filter: null, openCard: null }
        : view;
    case "card":
      return { ...view, openCard: view.openCard === act.id ? null : act.id };
    case "done-open":
      return { ...view, openDone: toggled(view.openDone, act.id) };
    case "earlier":
      return { ...view, openEarlier: !view.openEarlier };
    case "dismissed-open":
      return { ...view, openDismissed: !view.openDismissed };
    case "fold":
      // FORK 2026-12-22 (docket clearing): "Other open topics", "N quiet topics", "Cleared for you".
      return ["other", "quiet", "cleared"].includes(act.fold)
        ? { ...view, openFolds: toggled(view.openFolds ?? [], act.fold) }
        : view;
    case "more":
      return { ...view, openMore: toggled(view.openMore ?? [], act.section) };
    case "steps-more":
      return { ...view, openSteps: toggled(view.openSteps ?? [], act.id) };
  }
}

// ── auto-remind ──
// FORK 2026-12-12 (mega-chat reminder): the "Auto-remind" switch right of the Tasks button, desk and phone, one state
// per area kept by the server (GET/POST /api/tasks/reminder). The head is redrawn often, so the state lives in this
// cache: read once per area and at most every 60 s, a change is drawn at once and put back when the server refuses it.

/** At most one read of an area's switch per this long. */
export const REMINDER_REREAD_MS = 60_000;

/** The switch of an area. */
export function reminderUrl(area: string): string {
  return `/api/tasks/reminder?area=${encodeURIComponent(area)}`;
}

/** The switch as the server keeps it: on or off, the interval in minutes, and the md prompt it sends. */
export type ReminderState = { on: boolean; everyMin: number; file: string | null };

// FORK 2026-12-13 (reminder interval): the intervals the server takes (megachat-reminder.mjs REMINDER_EVERY_MIN).
export const REMINDER_EVERY_MIN: readonly number[] = [15, 30, 60, 120, 240];
export const REMINDER_DEFAULT_EVERY_MIN = 60;

/** 15 → "15 min", 60 → "1 h", 120 → "2 h". */
export function everyText(min: number): string {
  return min < 60 ? `${min} min` : `${min / 60} h`;
}

/** The GET answer, or null when it is of another shape. An interval off the list (or an older server): 60. */
export function parseReminderState(v: unknown): ReminderState | null {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (o.ok !== true || typeof o.on !== "boolean") {
    return null;
  }
  const everyMin =
    typeof o.everyMin === "number" && REMINDER_EVERY_MIN.includes(o.everyMin)
      ? o.everyMin
      : REMINDER_DEFAULT_EVERY_MIN;
  return { on: o.on, everyMin, file: str(o.file) || null };
}

/**
 * The switch's tooltip. FORK 2026-12-13 (one Auto-remind, the owner 11:54): the one switch also carries memory recall, and
 * its interval sits behind a long press or a right-click.
 */
export function reminderHint(state: ReminderState | null): string {
  const every = everyText(state?.everyMin ?? REMINDER_DEFAULT_EVERY_MIN);
  const what = `Auto-remind: reminds the butler every ${every} when asks drop, and sends memory recall · hold or right-click for the interval`;
  return state?.file ? `${what} · prompt: ${state.file}` : what;
}

const escAttr = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The switch: a checkbox drawn as a track and knob, nothing else (FORK 2026-12-13, compact head: no word, no ⏰ button).
 * A long press or a right-click on the group opens the interval popover (reminderHold). The phone hides and shows the
 * group as one (class phone-remind). Unread (null): off and disabled until the server answers.
 */
export function reminderSwitchHtml(o: {
  id: string;
  state: ReminderState | null;
  phone?: boolean;
  hidden?: boolean;
}): string {
  return (
    `<span class="area-remind-group${o.phone ? " phone-remind" : ""}" data-remind-hold aria-haspopup="menu"` +
    ` data-hint="${escAttr(reminderHint(o.state))}"${o.hidden ? " hidden" : ""}>` +
    `<label class="area-remind">` +
    `<input type="checkbox" role="switch" id="${escAttr(o.id)}" aria-label="Auto-remind"` +
    `${o.state?.on ? " checked" : ""}${o.state ? "" : " disabled"}>` +
    `<span class="area-remind-track" aria-hidden="true"></span>` +
    `</label>` +
    `</span>`
  );
}

/** The interval popover's rows: the five intervals, the current one marked. */
export function reminderEveryPopoverHtml(current: number): string {
  return (
    `<div class="area-remind-pop" role="menu" aria-label="Remind every">` +
    `<div class="area-remind-pop-head" aria-hidden="true">Remind every</div>` +
    REMINDER_EVERY_MIN.map(
      (min) =>
        `<button type="button" role="menuitemradio" class="area-remind-pop-opt${min === current ? " is-current" : ""}"` +
        ` data-every="${min}" aria-checked="${min === current}">` +
        `<span class="area-remind-pop-mark" aria-hidden="true">${min === current ? "✓" : ""}</span>${everyText(min)}</button>`,
    ).join("") +
    `</div>`
  );
}

/** Where the popover's left edge goes: right-aligned under its button, kept 8 px inside the viewport. */
export function popoverLeft(
  anchor: { left: number; right: number },
  width: number,
  viewW: number,
): number {
  const margin = 8;
  const left = anchor.right - width;
  return Math.max(margin, Math.min(left, viewW - width - margin));
}

export type ReminderEveryPopover = {
  /** Open under the switch for that area (or close it when it is open for the same switch). */
  toggle(anchor: HTMLElement, area: string, current: number): void;
  /** Open under the switch; left as it is when already open there (a long press and its contextmenu both ask). */
  show(anchor: HTMLElement, area: string, current: number): void;
  close(): void;
  isOpen(): boolean;
};

/**
 * The popover, one per page, on <body> so a head redraw does not take it away. A tap on an interval saves it
 * (setEvery) and closes; Escape or a tap outside closes. Focus goes to the current row and back to the button.
 */
export function reminderEveryPopover(deps: {
  doc?: Document;
  setEvery(area: string, min: number): void;
}): ReminderEveryPopover {
  const doc = deps.doc ?? document;
  let pop: HTMLElement | null = null;
  let anchorEl: HTMLElement | null = null;

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    }
  };
  const onDown = (e: Event) => {
    const t = e.target as Node | null;
    if (pop && t && !pop.contains(t) && !(anchorEl && anchorEl.contains(t))) {
      close(false);
    }
  };
  function close(refocus = false): void {
    if (!pop) {
      return;
    }
    pop.remove();
    pop = null;
    doc.removeEventListener("keydown", onKey, true);
    doc.removeEventListener("pointerdown", onDown, true);
    anchorEl?.setAttribute("aria-expanded", "false");
    if (refocus && anchorEl?.isConnected) {
      // FORK 2026-12-13 (compact head): the anchor is the switch's group; focus goes back to its input.
      (anchorEl.querySelector<HTMLElement>("input") ?? anchorEl).focus();
    }
    anchorEl = null;
  }
  function open(anchor: HTMLElement, area: string, current: number): void {
    anchorEl = anchor;
    anchor.setAttribute("aria-expanded", "true");
    const holder = doc.createElement("div");
    holder.innerHTML = reminderEveryPopoverHtml(current);
    pop = holder.firstElementChild as HTMLElement;
    pop.addEventListener("click", (e) => {
      const opt = (e.target as HTMLElement).closest<HTMLElement>("[data-every]");
      if (opt) {
        close(true);
        deps.setEvery(area, Number(opt.dataset.every));
      }
    });
    doc.body.append(pop);
    const r = anchor.getBoundingClientRect();
    const viewW = doc.documentElement.clientWidth || doc.defaultView?.innerWidth || 0;
    pop.style.top = `${Math.round(r.bottom + 4)}px`;
    pop.style.left = `${Math.round(popoverLeft(r, pop.offsetWidth, viewW))}px`;
    doc.addEventListener("keydown", onKey, true);
    doc.addEventListener("pointerdown", onDown, true);
    pop.querySelector<HTMLElement>(".is-current")?.focus();
  }
  return {
    toggle(anchor, area, current) {
      const same = pop !== null && anchorEl === anchor;
      close(false);
      if (!same) {
        open(anchor, area, current);
      }
    },
    show(anchor, area, current) {
      if (pop !== null && anchorEl === anchor) {
        return;
      }
      close(false);
      open(anchor, area, current);
    },
    close: () => close(false),
    isOpen: () => pop !== null,
  };
}

// FORK 2026-12-13 (compact head: the interval opens on a long press): a press held this long on
// the switch opens the interval; a shorter one is a plain tap that turns it.
export const REMINDER_HOLD_MS = 500;
/** A finger that moves farther than this is scrolling, not holding. */
const HOLD_SLOP_PX = 10;

/**
 * Long press (touch or mouse) or right-click on any [data-remind-hold] group calls open(group). The click that ends a
 * long press is taken so the switch does not turn. One listener set per page; returns the function that removes it.
 */
export function reminderHold(deps: {
  doc?: Document;
  open(group: HTMLElement): void;
  holdMs?: number;
}): () => void {
  const doc = deps.doc ?? document;
  const holdMs = deps.holdMs ?? REMINDER_HOLD_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let start = { x: 0, y: 0 };
  let swallow = false;
  const groupOf = (t: EventTarget | null): HTMLElement | null =>
    t instanceof Element ? t.closest<HTMLElement>("[data-remind-hold]") : null;
  const usable = (g: HTMLElement): boolean => !g.querySelector("input:disabled");
  const cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const onDown = (e: PointerEvent) => {
    swallow = false;
    cancel();
    const g = groupOf(e.target);
    if (!g || e.button !== 0 || !usable(g)) {
      return;
    }
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => {
      timer = null;
      swallow = true;
      deps.open(g);
    }, holdMs);
  };
  const onMove = (e: PointerEvent) => {
    if (timer && Math.hypot(e.clientX - start.x, e.clientY - start.y) > HOLD_SLOP_PX) {
      cancel();
    }
  };
  const onClick = (e: MouseEvent) => {
    if (swallow && groupOf(e.target)) {
      e.preventDefault();
      e.stopPropagation();
    }
    swallow = false;
  };
  const onMenu = (e: MouseEvent) => {
    const g = groupOf(e.target);
    if (!g) {
      return;
    }
    e.preventDefault();
    if (usable(g)) {
      cancel();
      swallow = true;
      deps.open(g);
    }
  };
  doc.addEventListener("pointerdown", onDown, true);
  doc.addEventListener("pointermove", onMove, true);
  doc.addEventListener("pointerup", cancel, true);
  doc.addEventListener("pointercancel", cancel, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("contextmenu", onMenu, true);
  return () => {
    cancel();
    doc.removeEventListener("pointerdown", onDown, true);
    doc.removeEventListener("pointermove", onMove, true);
    doc.removeEventListener("pointerup", cancel, true);
    doc.removeEventListener("pointercancel", cancel, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("contextmenu", onMenu, true);
  };
}

export type ReminderToggles = {
  /** The cached state of an area; null before its first good read. */
  stateOf(area: string): ReminderState | null;
  /** Read the area's state unless it was read less than REMINDER_REREAD_MS ago or a read or change is on its way. */
  refresh(area: string): void;
  /** Turn the switch: drawn at once, POSTed, put back on a non-200. Resolves true when the server took it. */
  set(area: string, on: boolean): Promise<boolean>;
  /** FORK 2026-12-13 (reminder interval): the same for the interval (minutes, one of REMINDER_EVERY_MIN). */
  setEvery(area: string, min: number): Promise<boolean>;
};

export function reminderToggles(deps: {
  /** The headers every Tasks call carries (the device seat). */
  headers(): Record<string, string>;
  /** An area's state changed: redraw its switches. */
  changed(area: string): void;
  /** A change the server refused, in words for a toast. */
  failed?(why: string): void;
  now?(): number;
  fetch?: typeof fetch;
}): ReminderToggles {
  const cache = new Map<string, ReminderState>();
  const readAt = new Map<string, number>();
  const busy = new Set<string>();
  const now = deps.now ?? Date.now;
  const go = (url: string, init: RequestInit) => (deps.fetch ?? fetch)(url, init);

  return {
    stateOf: (area) => cache.get(area) ?? null,
    refresh(area) {
      const at = readAt.get(area);
      if (busy.has(area) || (at !== undefined && now() - at < REMINDER_REREAD_MS)) {
        return;
      }
      readAt.set(area, now());
      busy.add(area);
      void go(reminderUrl(area), {
        cache: "no-store",
        headers: { Accept: "application/json", ...deps.headers() },
      })
        .then(async (res) =>
          res.ok ? parseReminderState(await res.json().catch(() => null)) : null,
        )
        .catch(() => null)
        .then((state) => {
          busy.delete(area);
          if (state) {
            cache.set(area, state);
            deps.changed(area);
          }
        });
    },
    set: (area, on) => save(area, { on }, "Auto-remind"),
    setEvery: (area, everyMin) => save(area, { everyMin }, "The reminder interval"),
  };

  // FORK 2026-12-13 (reminder interval): one save for the switch and the interval: drawn at once, put back on a
  // non-200. The interval keeps the cached switch (unread: off) and the switch keeps the cached interval.
  async function save(
    area: string,
    change: { on: boolean } | { everyMin: number },
    what: string,
  ): Promise<boolean> {
    const before = cache.get(area);
    cache.set(area, {
      on: before?.on ?? false,
      everyMin: before?.everyMin ?? REMINDER_DEFAULT_EVERY_MIN,
      file: before?.file ?? null,
      ...change,
    });
    busy.add(area);
    deps.changed(area);
    let status = 0;
    try {
      const res = await go("/api/tasks/reminder", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...deps.headers() },
        body: JSON.stringify({ area, ...change }),
      });
      status = res.status;
    } catch {
      status = 0;
    }
    busy.delete(area);
    if (status === 200) {
      return true;
    }
    if (before) {
      cache.set(area, before);
    } else {
      cache.delete(area);
    }
    deps.changed(area);
    deps.failed?.(`${what} was not saved (${status ? `HTTP ${status}` : "no answer"})`);
    return false;
  }
}
