// FORK 2026-10-19 (the owner: phone app) — Tinker phone mode.
//
// The owner may have only a phone (a ~412 CSS px wide screen),
// and the Jarvis app is a WebView of this very page through the phone door. The desktop layout is
// a three-column grid with a 420px right rail, which does not fit. Phone mode keeps every piece
// of it and rearranges it for one hand:
//   - one chat at a time, under a compact header: the chat dropdown;
//   - the left nav rail becomes a drawer (its rim tab, or swipe in from the left edge), with the
//     topbar toolbox moved into it so no toggle is lost;
//   - the right panels become a drawer (its rim tab, or swipe in from the right edge), and the
//     tickets rail another one above it (2026-12-06);
//   - exec mode slides in from the left over the chat (its own rim tab, below the nav one);
//   - the dropdown lists EVERY tab of the desktop tab bar, the same array, to switch, close or
//     open a chat. The desktop tab bar is still rendered, just not shown.
//
// On when the viewport is narrow (max-width 820px), when the Android app marked the page
// (html.jarvis-app), or with ?phone=1 (sticky for this browser tab; ?phone=0 clears it). It
// toggles live, so folding and unfolding the flip phone switches layouts without a reload. Off, it
// adds nothing visible: the elements it creates carry `hidden`, every rule in phone.css is
// scoped under body.phone, and no node is moved until it switches on.
//
// app.ts wires it with an import, one initPhoneMode() after the skeleton is built and one
// phoneTabsChanged() at the end of renderTabs(). window.__jarvisBack() is what the app calls on
// the Android Back key.

import { mountPanelHandle } from "../panels/panel-handle.js";
import {
  reminderHint,
  reminderSwitchHtml,
  tasksBadgeHtml,
  type ReminderState,
} from "../tasks-wiring.js";
import { ZEN_ICON_PATHS, zenTitleHtml } from "../zen-link.js";
import { closePdfReader, openPdfReader, showPdfReader } from "./pdf-reader.js";

export type PhoneTab = { id: string; title: string };

export interface PhoneModeDeps {
  getTabs(): readonly PhoneTab[];
  getActiveTabId(): string;
  isRunning(tabId: string): boolean;
  /** FORK 2026-10-27 — a turn finished in this chat and the owner has not seen it yet. */
  isUnread?(tabId: string): boolean;
  /**
   * FORK 2026-12-06 (tinker-ui.md §5.8BI) — this chat's unread result waits for the OWNER: unread, and not a butler
   * ticket (its area's root chat reads that one). Only the header dot reads it; the rows keep `isUnread`. Absent:
   * `isUnread`.
   */
  waitsForOwner?(tabId: string): boolean;
  switchToTab(id: string): void;
  /** FORK 2026-12-24 (phone menu): the desktop area tab's click, the area's mega-chat, opened again when it is closed. */
  openArea?(areaId: string): void;
  /** FORK 2026-12-24 (phone menu): one line per pick in the menu, for the page-load log (no desk names or ids). */
  reportMenu?(detail: string): void;
  /** The same close path as the desktop tab ✕ (chained pairs close together). */
  closeTab(id: string): void;
  /** The same path as the desktop #tab-add button. */
  newMegaChat(): void;
  /** Make the sessions panel ready to show (expanded); phone mode opens the drawer around it. */
  openSessions(): void;
  /**
   * FORK 2026-12-11 — the exec (Graphs) panel, built closed on first use, as the desktop handle builds it before its
   * first opening. An edge swipe slides it in under the finger like the other drawers. Absent: only the tab follows.
   */
  execPanel?(): HTMLElement | null;
  /** The desktop tab's right-click menu (rename, auto-name, clone, chain, delete), at x/y. */
  openTabMenu?(id: string, x: number, y: number): void;
  /** The desktop logo's "New session": the viewed chat starts a fresh session. */
  resetSession?(): void;
  /** True for the chat Zen Mail hands its card prompts to: its icon stands in for the title. */
  isZenTab?(id: string): boolean;
  /** FORK 2026-11-03 — the desktop tab's look: icon apart from the words, frozen name, job, waiting. */
  tabLook?(id: string): TabLook | null;
  /** An escaped label with the drawing of the install's emblem in place of its emoji (look.ts). */
  label?(html: string): string;
  /**
   * FORK 2026-12-05 (mega-chat phase 2) — with the area tabs on: the areas holding an open chat, in area order, each
   * with its chats in tab order. The dropdown lists the chats under their area's heading. Null or absent: one flat list.
   */
  toggleChart?(id: string): void;
  closeChart?(): boolean;
  reportChartVisibility?(detail: string): void;
  reportChartTap?(detail: string): void;
  /** FORK 2026-12-11 (tasks panel): the area's board of tasks, shown with the Gantt button; Back closes it first. */
  toggleTasks?(id: string): void;
  closeTasks?(): boolean;
  /** The board's new count and dot for the button, or null (nothing read). */
  tasksBadge?(): { count: number; dot: "red" | "gold" | null; total: number } | null;
  /** FORK 2026-12-12 (mega-chat reminder): the Auto-remind switch of the root's area; null while unread. */
  reminder?(): ReminderState | null;
  setReminder?(on: boolean): void;
  areaGroups?(): readonly PhoneAreaGroup[] | null;
  /**
   * FORK 2026-12-06 — what waits for the owner in an area, read from the pending panel's own list (tinker-ui.md
   * §5.8BK), each entry once: `blocked` = the guard's holds and proofs of its tickets (a step waits for an Allow; since
   * 2026-12-10 a refusal or a send-back is a notice, not an entry), `asks` = the guard's questions, `pending` = the store's open decisions. The folded area's
   * summary shows them, so its blocked + waiting is the panel's count and the two never disagree.
   */
  areaWaits?(areaId: string): { blocked: number; asks: number; pending: number } | null;
}

export type PhoneAreaGroup = {
  id: string;
  name: string;
  icon: string;
  tabIds: readonly string[];
  /** FORK 2026-12-05 (lane root, §5.8BI): the area's root chat, its mega-chat: the area's header row; it never closes. */
  rootId?: string | null;
};

export type TabLook = {
  icon: string;
  words: string;
  frozen: boolean;
  job: boolean;
  pending: boolean;
};

/** Icon (with the job gear or waiting hourglass behind it) and words, as the desktop tab draws them. */
export function tabLookHtml(
  look: TabLook,
  escape: (s: string) => string,
  label: (html: string) => string = (html) => html,
): string {
  const behind = look.job
    ? `<span class="tab-job-gear" aria-label="background job">⚙</span>`
    : look.pending
      ? `<span class="tab-wait-glass" aria-label="waiting for the model">⏳</span>`
      : "";
  return (
    `<span class="tab-icon">${behind}<span class="tab-icon-glyph">${label(escape(look.icon))}</span></span>` +
    `<span class="phone-title-words">${escape(look.words)}</span>`
  );
}

export const PHONE_MEDIA_QUERY = "(max-width: 820px)";
/** sessionStorage key that keeps ?phone=1 for the rest of this browser tab. */
export const PHONE_STICKY_KEY = "tinker.phoneMode";
/** FORK 2026-12-05 — localStorage key: the areas whose tickets are folded under their mega-chat in the chat list. */
export const PHONE_FOLD_KEY = "tinker.phoneFoldedAreas";
/** A drawer gesture starts only this close to its screen edge. */
export const EDGE_BAND_PX = 48;
/** Movement before the gesture commits to an axis; below it nothing is decided. */
export const AXIS_LOCK_PX = 10;
/** Dragged past this fraction of the drawer's width, a released drawer stays open. */
export const OPEN_FRACTION = 0.35;
/** A flick faster than this (px/ms) decides on its own, whatever the distance. */
export const FLICK_PX_PER_MS = 0.4;
/** With a field focused, the screen this much shorter than its tallest means the keyboard is up. */
export const KEYBOARD_MIN_PX = 150;
/** A rim tab ignores a press this soon after a drawer swipe ends: that click belongs to the swipe. */
export const TAB_AFTER_SWIPE_MS = 400;

type Side = "left" | "right";

// ─── pure rules (unit-tested) ───────────────────────────────────────────────

/** `?phone=1` → true, `?phone=0` → false, otherwise null (no opinion). */
export function phoneQueryFlag(search: string): boolean | null {
  const v = new URLSearchParams(search).get("phone");
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return null;
}

export function phoneModeWanted(s: { narrow: boolean; inApp: boolean; sticky: boolean }): boolean {
  return s.narrow || s.inApp || s.sticky;
}

/** Which edge band a touch at `x` started in, if any. */
export function edgeOf(x: number, viewportWidth: number, band = EDGE_BAND_PX): Side | null {
  if (x <= band) return "left";
  if (x >= viewportWidth - band) return "right";
  return null;
}

export type EdgeTarget = "nav" | "exec" | "tickets" | "panels";

/**
 * FORK 2026-12-06 — what a drag in from an edge opens, by the half of the screen it starts in: the upper tab's panel from
 * the top half, the lower tab's from the bottom half, on both sides. Without tickets the right edge is all panels.
 */
export function edgeTarget(
  side: Side,
  y: number,
  viewportHeight: number,
  hasTickets: boolean,
): EdgeTarget {
  const top = y < viewportHeight / 2;
  if (side === "left") {
    return top ? "nav" : "exec";
  }
  return top && hasTickets ? "tickets" : "panels";
}

/** The axis a gesture commits to once it has moved far enough, else null. */
export function lockAxis(dx: number, dy: number, threshold = AXIS_LOCK_PX): "x" | "y" | null {
  if (Math.hypot(dx, dy) < threshold) return null;
  return Math.abs(dx) > Math.abs(dy) ? "x" : "y";
}

/**
 * How open a drawer is (0..1) after a horizontal drag of `dx` px, for the side it lives on and
 * whether it started open.
 */
export function dragProgress(side: Side, startOpen: boolean, dx: number, width: number): number {
  const towardOpen = side === "left" ? dx : -dx;
  const p = (startOpen ? 1 : 0) + towardOpen / Math.max(width, 1);
  return Math.min(1, Math.max(0, p));
}

/**
 * Open or closed when the finger lifts. `velocityOpen` is px/ms in the OPENING direction. A flick
 * decides alone; otherwise a closed drawer opens past OPEN_FRACTION of its width and an open one
 * closes once pushed back by the same fraction.
 */
export function settleDrawer(progress: number, velocityOpen: number, startOpen: boolean): boolean {
  if (velocityOpen > FLICK_PX_PER_MS) return true;
  if (velocityOpen < -FLICK_PX_PER_MS) return false;
  return startOpen ? progress > 1 - OPEN_FRACTION : progress > OPEN_FRACTION;
}

/**
 * The on-screen keyboard is up: a field has the focus AND the visible screen lost at least
 * KEYBOARD_MIN_PX of its tallest height. Focus alone is not enough: the page focuses the composer
 * when it loads, with no keyboard shown.
 */
export function keyboardUp(
  editing: boolean,
  height: number,
  tallest: number,
  min = KEYBOARD_MIN_PX,
): boolean {
  return editing && tallest - height >= min;
}

/** Inline colour of a running tab's glow, from the desktop tab bar renderTabs just drew. */
export function glowColorFromStyle(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  // renderTabs writes `${hex}80` (50% alpha) for the glow; the dot wants the solid colour.
  const m = /^(#[0-9a-f]{6})[0-9a-f]{2}$/i.exec(v);
  return m ? m[1] : v;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── the controller ─────────────────────────────────────────────────────────

export interface PhoneModeController {
  isActive(): boolean;
  /** Re-evaluate whether phone mode should be on (media query, app class, sticky flag). */
  refresh(): void;
  render(): void;
  openDrawer(side: Side): void;
  closeAll(): boolean;
  toggleSheet(open?: boolean): void;
  /** What window.__jarvisBack does: close the top layer, true if something was open. */
  back(): boolean;
  destroy(): void;
}

let current: PhoneModeController | null = null;

// FORK 2026-10-23: the icon row had no cohesive style. The dropdown's
// buttons were a text +, colour emoji 📄 📬 and text ✈ ⚙ ⌨. Now one line set: 24-unit grid, the stroke
// width and round joins set once in phone.css, colour from currentColor. Zen Mail = an envelope with a
// bonsai on top, the same drawing as its favicon (apps/zen-mail/ui/index.html).
const TOOL_ICONS: Record<string, string> = {
  new: '<path d="M12 5v14M5 12h14"/>',
  pdf:
    '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>' +
    '<path d="M8.5 12.5h7M8.5 15.5h7M8.5 18h4"/>',
  zen: ZEN_ICON_PATHS,
  trip:
    '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5' +
    'c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06' +
    "a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0" +
    "-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09" +
    "A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65" +
    " 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 " +
    '2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  terminal:
    '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15h4.5"/>',
};
TOOL_ICONS.pagesettings = TOOL_ICONS.settings;
const tool = (act: string, label: string): string =>
  `<button type="button" class="phone-sheet-tool" data-phone-act="${act}" aria-label="${label}" title="${label}">` +
  `<svg viewBox="0 0 24 24" aria-hidden="true">${TOOL_ICONS[act]}</svg></button>`;

/** Call at the end of renderTabs(): the dropdown and header follow the desktop tab array. */
export function phoneTabsChanged(): void {
  current?.render();
}

type Drag = {
  pointerId: number;
  side: Side;
  /** What the drag opens or closes; for "exec" no drawer follows, only its tab. */
  target: EdgeTarget;
  startOpen: boolean;
  x0: number;
  y0: number;
  axis: "x" | "y" | null;
  width: number;
  el: HTMLElement;
  /** "exec" only: the panel that follows the finger (deps.execPanel), once the drag is ours. */
  panel: HTMLElement | null;
  progress: number;
  samples: Array<{ x: number; t: number }>;
};

export function initPhoneMode(
  deps: PhoneModeDeps,
  opts: { doc?: Document; win?: Window } = {},
): PhoneModeController {
  current?.destroy();
  const doc = opts.doc ?? document;
  const win = opts.win ?? window;
  const body = doc.body;
  const app = doc.getElementById("app");
  const sidebar = doc.querySelector<HTMLElement>("nav.sidebar");
  const rightPanels = doc.querySelector<HTMLElement>(".right-panels");

  // ?phone=1 / ?phone=0 set or clear the sticky flag for this browser tab.
  const flag = phoneQueryFlag(win.location?.search ?? "");
  try {
    if (flag === true) win.sessionStorage.setItem(PHONE_STICKY_KEY, "1");
    if (flag === false) win.sessionStorage.removeItem(PHONE_STICKY_KEY);
  } catch {
    /* blocked storage: the query flag still applies to this load */
  }
  const sticky = (): boolean => {
    try {
      return win.sessionStorage.getItem(PHONE_STICKY_KEY) === "1";
    } catch {
      return flag === true;
    }
  };
  const mq = typeof win.matchMedia === "function" ? win.matchMedia(PHONE_MEDIA_QUERY) : null;

  // The header: the chat dropdown. `hidden` until phone mode is on. 2026-12-05: ☰, ⋯ and 🎯 left it
  // for the rim tabs below; their buttons stay in the markup, hidden by phone.css, so code and tests
  // that press them by id still reach the same paths.
  const header = doc.createElement("header");
  header.className = "phone-header";
  header.id = "phone-header";
  header.hidden = true;
  header.innerHTML =
    `<button type="button" class="phone-hbtn" id="phone-menu-btn" aria-label="Menu">☰</button>` +
    `<button type="button" class="phone-chat-btn" id="phone-chat-btn" aria-haspopup="listbox" aria-expanded="false">` +
    `<span class="phone-run-dot" aria-hidden="true"></span><span class="phone-chat-title"></span>` +
    `<span class="phone-caret" aria-hidden="true">▾</span>` +
    // FORK 2026-10-27 — another chat has an unread result: the dropdown is where to find it.
    `<span class="phone-unread-dot phone-unread-elsewhere" aria-label="unread result in another chat" hidden></span></button>` +
    // FORK 2026-12-13 (compact head, the owner 11:49): the Gantt is its icon (phone.css glyph), Tasks its number,
    // Auto-remind its toggle (long press: the interval).
    `<button type="button" class="phone-gantt" id="phone-gantt" aria-label="Gantt" aria-controls="phone-area-chart" hidden></button>` +
    // FORK 2026-12-11 (tasks panel): Tasks beside the Gantt, the same chats; its badge is drawn in render().
    `<button type="button" class="phone-gantt phone-tasks" id="phone-tasks" aria-controls="phone-tasks-pane" hidden><span class="tasks-btn-badge"></span></button>` +
    // FORK 2026-12-12 (mega-chat reminder): the Auto-remind switch right of Tasks, shown with it.
    reminderSwitchHtml({ id: "phone-remind", state: null, phone: true, hidden: true }) +
    // FORK 2026-10-19 (the owner: phone app) — the trip corner lives here inside the Jarvis app, so no
    // floating button covers the chat. Hidden in a plain browser (no JarvisNative).
    `<button type="button" class="phone-hbtn" id="phone-trip-btn" aria-label="Trip" hidden>✈</button>` +
    // FORK 2026-10-19: app settings were missing or unreachable — the app's own settings
    // (door addresses, version, Check for update). App only, like the trip button.
    `<button type="button" class="phone-hbtn" id="phone-settings-btn" aria-label="App settings" hidden>⚙</button>` +
    // 2026-10-19: exec mode lived in the header on the phone. 2026-12-05: hidden, an alias of the exec
    // rim tab (#phone-tab-exec), which presses the exec panel's own handle (#rim-exec).
    `<button type="button" class="phone-hbtn" id="phone-exec-btn" aria-label="Exec mode">🎯</button>` +
    `<button type="button" class="phone-hbtn" id="phone-new-btn" aria-label="New mega-chat">+</button>` +
    `<button type="button" class="phone-hbtn" id="phone-more-btn" aria-label="Panels">⋯</button>`;
  if (app) app.insertBefore(header, app.firstChild);
  const tripBtn = header.querySelector<HTMLElement>("#phone-trip-btn");
  // 2026-10-20: ✈ and ⚙ live in the tab dropdown's bottom row now.
  if (tripBtn) tripBtn.hidden = true;
  const settingsBtn = header.querySelector<HTMLElement>("#phone-settings-btn");
  if (settingsBtn) settingsBtn.hidden = true;

  const backdrop = doc.createElement("div");
  backdrop.className = "phone-backdrop";
  backdrop.hidden = true;
  body.appendChild(backdrop);

  const sheet = doc.createElement("div");
  sheet.className = "phone-sheet";
  sheet.id = "phone-sheet";
  sheet.setAttribute("role", "listbox");
  sheet.hidden = true;
  body.appendChild(sheet);

  // Where the topbar toolbox lives on desktop, so switching off puts it back exactly.
  const tools = doc.querySelector<HTMLElement>(".topbar-controls");
  let toolsHome: { parent: Node; next: Node | null } | null = null;
  // 2026-12-05: the gateway lamp and the Jev ring (status-lights.ts) leave the desktop's bottom-left corner for the
  // drawer's foot, after the toolbox: where the gateway's word and the Jev chip were.
  const lights = doc.getElementById("status-lights");
  let lightsHome: { parent: Node; next: Node | null } | null = null;
  // FORK 2026-12-07 (need: ⏸ ▶ ⏹ can be touched on the phone while the voice reads): the reading controls leave the
  // toolbox, which lives in the closed left drawer, for the page itself, under the header (phone.css).
  const voiceCtl = doc.getElementById("tb-voice-ctl");
  let voiceCtlHome: { parent: Node; next: Node | null } | null = null;
  const toolsSlot = doc.createElement("div");
  toolsSlot.className = "phone-drawer-tools";
  toolsSlot.hidden = true;
  // 2026-10-19: no "New session in this chat" in the phone drawer.

  let active = false;
  let leftOpen = false;
  let rightOpen = false;
  // FORK 2026-12-06: tickets and the panels are both on the right, each behind its own tab, as nav and exec are on the
  // left. The tickets rail (app.ts) is a drawer of its own behind the upper tab; the panels drawer has the lower one.
  let ticketsOpen = false;
  let sheetOpen = false;
  // FORK 2026-12-05 (the chat menu folds an area's chats under its mega-chat): the areas whose
  // tickets are folded under the root's row. Kept on this phone across reloads; unknown ids are harmless.
  const folded = new Set<string>();
  try {
    const saved: unknown = JSON.parse(win.localStorage.getItem(PHONE_FOLD_KEY) ?? "[]");
    if (Array.isArray(saved)) for (const id of saved) if (typeof id === "string") folded.add(id);
  } catch {
    // no storage or a bad value: every area starts unfolded
  }
  const saveFolded = (): void => {
    try {
      win.localStorage.setItem(PHONE_FOLD_KEY, JSON.stringify([...folded]));
    } catch (err) {
      console.error("[phone] could not remember the folded areas", err);
    }
  };
  let drag: Drag | null = null;
  let dragEndedAt = Number.NEGATIVE_INFINITY;
  const now = (): number => win.performance?.now() ?? Date.now();

  // ── rim tabs (2026-12-05, mega-chat v2 on the phone) ──
  // The desktop's panel handles (panels/panel-handle.ts, same wood and chevron) sized for a thumb: one
  // on the left drawer's outer rim, one on the right drawer's, and exec mode's on the left below the
  // first. A closed panel leaves its tab at the screen's edge; an open one carries it on its rim
  // (phone.css). Swipes, the backdrop and Back work as before; the tabs are one more way in and out.
  const chatShown = (): boolean =>
    doc.querySelector('.nav-btn[data-tab="chat"]')?.classList.contains("nav-active") ?? true;
  /** Exec mode is on (the #app class #rim-exec keeps, its only state) and its panel is on screen. */
  const execShown = (): boolean => Boolean(app?.classList.contains("exec-mode")) && chatShown();
  /** The tickets drawer exists while the area switch is on: #app.tk-on, which app.ts sets, and the rail it mounts. */
  const ticketsRail = (): HTMLElement | null => doc.getElementById("tickets-rail");
  const ticketsAvailable = (): boolean =>
    Boolean(app?.classList.contains("tk-on")) && ticketsRail() !== null;
  const setExec = (open: boolean): void => {
    leftOpen = rightOpen = ticketsOpen = sheetOpen = false;
    // From another page the tab brings the chat back with exec mode on, whatever it was.
    if (open) {
      showChatView();
    }
    if (Boolean(app?.classList.contains("exec-mode")) !== open) {
      doc.getElementById("rim-exec")?.click();
    }
    syncClasses();
  };
  const rimTab = (
    id: string,
    name: string,
    edge: "left" | "right",
    isOpen: () => boolean,
    setOpen: (open: boolean) => void,
  ) => {
    const tab = mountPanelHandle(body, {
      id,
      name,
      edge,
      isOpen: () => active && isOpen(),
      setOpen: (open) => {
        // A swipe already opened or closed its drawer: a click that ends it is not a press.
        if (active && now() - dragEndedAt >= TAB_AFTER_SWIPE_MS) {
          setOpen(open);
        }
      },
    });
    tab.el.classList.add("phone-rim-tab");
    // app.ts shows a data-hint on mouseover, which a tap fires too: no tooltip on a phone.
    delete tab.el.dataset.hint;
    tab.el.hidden = true;
    return tab;
  };
  const navTab = rimTab(
    "phone-tab-nav",
    "Menu",
    "right",
    () => leftOpen,
    (open) => (open ? openDrawer("left") : closeAll()),
  );
  const panelsTab = rimTab(
    "phone-tab-panels",
    "Panels",
    "left",
    () => rightOpen,
    (open) => (open ? openDrawer("right") : closeAll()),
  );
  const execTab = rimTab("phone-tab-exec", "Exec mode", "right", execShown, setExec);
  execTab.el.setAttribute("aria-controls", "exec-panel");
  const ticketsTab = rimTab(
    "phone-tab-tickets",
    "Workers",
    "left",
    () => ticketsOpen,
    (open) => (open ? openTickets() : closeAll()),
  );
  ticketsTab.el.setAttribute("aria-controls", "tickets-rail");
  const rimTabs = [navTab, panelsTab, execTab, ticketsTab];
  /** The nav drawer is as wide as its content (phone.css), so its tab's open place is measured. */
  const syncNavWidth = (): void => {
    if (active && sidebar) {
      body.style.setProperty("--phone-nav-w", `${sidebar.offsetWidth}px`);
    } else {
      body.style.removeProperty("--phone-nav-w");
    }
  };
  const navResize = typeof ResizeObserver === "function" ? new ResizeObserver(syncNavWidth) : null;
  if (navResize && sidebar) {
    navResize.observe(sidebar);
  }

  // The keyboard covers the lower screen and the tabs would float over what is typed: they hide while
  // it is up (phone.css, body.phone-keyboard).
  const NOT_TYPED = /^(button|checkbox|radio|range|color|file|submit|reset|image|hidden)$/i;
  const editing = (): boolean => {
    const el = doc.activeElement as HTMLElement | null;
    if (!el || el === body) {
      return false;
    }
    if (el.isContentEditable || el.tagName === "TEXTAREA") {
      return true;
    }
    return el.tagName === "INPUT" && !NOT_TYPED.test((el as HTMLInputElement).type);
  };
  let tallest = { w: -1, h: 0 };
  const syncKeyboard = (): void => {
    const vv = win.visualViewport;
    const h = Math.min(
      win.innerHeight,
      vv ? vv.height * (vv.scale || 1) : Number.POSITIVE_INFINITY,
    );
    // A turn of the phone changes the width: the tallest height starts over.
    if (win.innerWidth !== tallest.w) {
      tallest = { w: win.innerWidth, h };
    } else {
      tallest.h = Math.max(tallest.h, h);
    }
    body.classList.toggle("phone-keyboard", active && keyboardUp(editing(), h, tallest.h));
  };
  // focusout runs before the focus has moved on: read it once it has.
  const onFocusChange = (): void => {
    win.setTimeout(syncKeyboard, 0);
  };

  // FORK 2026-10-23: during a download the drop-down options were not clickable; the download
  // message now sits at the bottom of the drop-down. Inside
  // the Jarvis app the page tells the app when this sheet opens: the app's update banner steps aside
  // and its line comes back as a "jarvis-native" {ev:"update"} event, shown in the sheet's footer.
  type SheetNative = { sheet?: (open: boolean) => void };
  let updateLine = "";
  let nativeSheet = false;
  let sheetPoll: number | null = null;
  const tellNativeSheet = (open: boolean): void => {
    const n = (win as Window & { JarvisNative?: SheetNative }).JarvisNative;
    if (!n?.sheet || open === nativeSheet) return;
    nativeSheet = open;
    n.sheet(open);
    if (open) sheetPoll = win.setInterval(() => n.sheet?.(true), 1500);
    else if (sheetPoll !== null) {
      win.clearInterval(sheetPoll);
      sheetPoll = null;
    }
  };
  win.addEventListener("jarvis-native", (e) => {
    const d = (e as CustomEvent<{ ev?: string; line?: string }>).detail;
    if (d?.ev !== "update") return;
    updateLine = typeof d.line === "string" ? d.line : "";
    const foot = sheet.querySelector<HTMLElement>(".phone-sheet-update");
    if (foot) {
      foot.textContent = updateLine;
      foot.hidden = !updateLine;
    }
  });

  const syncClasses = (): void => {
    tellNativeSheet(active && sheetOpen);
    body.classList.toggle("phone-left-open", active && leftOpen);
    // The area switch went off (no #app.tk-on): the tickets drawer and its tab go with it.
    const tickets = active && ticketsAvailable();
    if (!tickets) {
      ticketsOpen = false;
    }
    ticketsTab.el.hidden = !tickets;
    body.classList.toggle("phone-right-open", active && rightOpen);
    body.classList.toggle("phone-tickets-open", active && ticketsOpen);
    body.classList.toggle("phone-sheet-open", active && sheetOpen);
    header
      .querySelector("#phone-chat-btn")
      ?.setAttribute("aria-expanded", sheetOpen ? "true" : "false");
    const exec = active && execShown();
    body.classList.toggle("phone-exec-open", exec);
    header.querySelector("#phone-exec-btn")?.classList.toggle("tb-active", exec);
    for (const tab of rimTabs) {
      tab.sync();
    }
  };

  const setActive = (on: boolean): void => {
    if (on === active) return;
    active = on;
    if (!on) {
      leftOpen = rightOpen = ticketsOpen = sheetOpen = false;
      endDrag(false);
    }
    body.classList.toggle("phone", on);
    header.hidden = !on;
    backdrop.hidden = !on;
    sheet.hidden = !on;
    toolsSlot.hidden = !on;
    for (const tab of rimTabs) {
      tab.el.hidden = !on;
    }
    if (tools && sidebar) {
      if (on) {
        if (tools.parentNode && tools.parentNode !== toolsSlot) {
          toolsHome = { parent: tools.parentNode, next: tools.nextSibling };
        }
        sidebar.appendChild(toolsSlot);
        toolsSlot.appendChild(tools);
      } else if (toolsHome) {
        toolsHome.parent.insertBefore(tools, toolsHome.next);
        toolsSlot.remove();
      }
    }
    if (voiceCtl) {
      if (on) {
        if (voiceCtl.parentNode && voiceCtl.parentNode !== body) {
          voiceCtlHome = { parent: voiceCtl.parentNode, next: voiceCtl.nextSibling };
        }
        body.appendChild(voiceCtl);
      } else if (voiceCtlHome) {
        voiceCtlHome.parent.insertBefore(voiceCtl, voiceCtlHome.next);
        voiceCtlHome = null;
      }
    }
    if (lights && sidebar) {
      if (on) {
        if (lights.parentNode && lights.parentNode !== toolsSlot) {
          lightsHome = { parent: lights.parentNode, next: lights.nextSibling };
        }
        sidebar.appendChild(toolsSlot);
        toolsSlot.appendChild(lights);
      } else if (lightsHome) {
        lightsHome.parent.insertBefore(lights, lightsHome.next);
        lightsHome = null;
      }
    }
    syncNavWidth();
    syncKeyboard();
    syncClasses();
    render();
  };

  const wanted = (): boolean =>
    phoneModeWanted({
      narrow: mq?.matches ?? false,
      inApp: doc.documentElement.classList.contains("jarvis-app"),
      sticky: sticky(),
    });
  const refresh = (): void => setActive(wanted());

  const runColor = (tabId: string): string | null => {
    for (const el of doc.querySelectorAll<HTMLElement>("#tab-bar-scroll [data-tab-id]")) {
      if (el.dataset.tabId === tabId) {
        return glowColorFromStyle(el.style.getPropertyValue("--glow-color"));
      }
    }
    return null;
  };

  let chartReportFrame = 0;
  let lastChartDetail = "";
  function render(): void {
    if (!active) return;
    const tabs = deps.getTabs();
    const activeId = deps.getActiveTabId();
    const activeTab = tabs.find((t) => t.id === activeId);
    const gantt = header.querySelector<HTMLButtonElement>("#phone-gantt")!;
    const chartGroups = deps.areaGroups?.();
    const group = chartGroups?.find((g) => g.rootId === activeId);
    gantt.hidden = !group || !deps.toggleChart;
    if (group) gantt.setAttribute("aria-label", `${group.name} Gantt`);
    // FORK 2026-12-11 (tasks panel): the Gantt's own rule, so desk and phone show it together.
    const tasks = header.querySelector<HTMLButtonElement>("#phone-tasks")!;
    tasks.hidden = !group || !deps.toggleTasks;
    // FORK 2026-12-18 (subjects weave): the count opens the Docket face of the pane; it stays a number.
    if (group) tasks.setAttribute("aria-label", `${group.name} Docket`);
    const tasksBadge = tasks.querySelector<HTMLElement>(".tasks-btn-badge")!;
    const badgeHtml = tasksBadgeHtml((group && deps.tasksBadge?.()) || { count: 0, dot: null });
    if (tasksBadge.innerHTML !== badgeHtml) tasksBadge.innerHTML = badgeHtml;
    // FORK 2026-12-12 (mega-chat reminder): the switch shows exactly with Tasks; its state from the page's cache.
    const remind = header.querySelector<HTMLElement>(".phone-remind")!;
    remind.hidden = tasks.hidden;
    const remindState = remind.hidden ? null : (deps.reminder?.() ?? null);
    const remindInput = remind.querySelector<HTMLInputElement>("#phone-remind")!;
    remindInput.checked = Boolean(remindState?.on);
    remindInput.disabled = !remindState;
    remind.dataset.hint = reminderHint(remindState);
    // Temporary handset diagnostic: only the eligibility flags and whether the button can be hit.
    if (deps.reportChartVisibility) {
      win.cancelAnimationFrame(chartReportFrame);
      chartReportFrame = win.requestAnimationFrame(() => {
        if (!active) return;
        const { x, y, width, height } = gantt.getBoundingClientRect();
        const hit =
          width > 0 &&
          height > 0 &&
          gantt.contains(doc.elementFromPoint(x + width / 2, y + height / 2));
        const detail = `areas=${Boolean(chartGroups)} activeTab=${Boolean(activeTab)} rootMatch=${Boolean(group)} hidden=${gantt.hidden} box=${Math.round(width)}x${Math.round(height)} hit=${hit}`;
        if (detail === lastChartDetail) return;
        lastChartDetail = detail;
        deps.reportChartVisibility?.(detail);
      });
    }
    const titleEl = header.querySelector<HTMLElement>(".phone-chat-title");
    if (titleEl) {
      const look = activeTab ? deps.tabLook?.(activeTab.id) : null;
      if (activeTab && deps.isZenTab?.(activeTab.id))
        titleEl.innerHTML = zenTitleHtml(activeTab.title, esc);
      else if (look) titleEl.innerHTML = tabLookHtml(look, esc, deps.label);
      else titleEl.textContent = activeTab?.title ?? "Chat";
      titleEl.classList.toggle("phone-frozen", Boolean(look?.frozen));
    }
    const dot = header.querySelector<HTMLElement>(".phone-run-dot");
    if (dot) {
      const on = Boolean(activeTab && deps.isRunning(activeTab.id));
      dot.classList.toggle("on", on);
      const c = on && activeTab ? runColor(activeTab.id) : null;
      if (c) dot.style.setProperty("--run", c);
      else dot.style.removeProperty("--run");
    }
    const elsewhere = header.querySelector<HTMLElement>(".phone-unread-elsewhere");
    if (elsewhere) {
      const waits = (id: string) =>
        deps.waitsForOwner ? deps.waitsForOwner(id) : Boolean(deps.isUnread?.(id));
      elsewhere.hidden = !tabs.some((t) => t.id !== activeId && waits(t.id));
    }
    // 2026-10-21: the row of buttons goes at the TOP of the list, and gains the PDF reader
    // on the file read last. Before: the list ended in it (2026-10-20). 📄 works in a plain browser
    // too (tinker-prod-ui serves the reader under /pdf/); ✈ ⚙ ⌨ need the Jarvis app.
    const inApp = Boolean((win as Window & { JarvisNative?: unknown }).JarvisNative);
    let rows =
      `<div class="phone-sheet-row phone-sheet-tools" role="presentation">` +
      tool("new", "New mega-chat") +
      tool("pdf", "PDF reader") +
      // 2026-10-21: Zen Mail like the PDF reader: tinker-prod-ui serves it under /zen/.
      tool("zen", "Zen Mail") +
      (inApp
        ? tool("trip", "Trip") + tool("settings", "App settings") + tool("terminal", "Pi terminal")
        : // FORK 2026-12-23: a plain phone browser has no app settings, and the column's ⚙ is off-screen; this
          // opens that ⚙ card (the Español switch, the look) from the list.
          tool("pagesettings", "Settings")) +
      `</div>`;
    const rowHtml = (t: PhoneTab, head = "", fold = ""): string => {
      const running = deps.isRunning(t.id);
      const c = running ? runColor(t.id) : null;
      const isActive = t.id === activeId;
      // A Zen chat shows only its icon; as an area's header it shows the icon AND its name (the header names the area).
      const zen = Boolean(deps.isZenTab?.(t.id));
      const look = zen && !head ? null : (deps.tabLook?.(t.id) ?? null);
      const unread = Boolean(deps.isUnread?.(t.id));
      const rowCls =
        (isActive ? " active" : "") +
        (look && unread ? " phone-unread" : "") +
        (look?.frozen ? " phone-frozen" : "") +
        (head ? " phone-sheet-head" : "");
      const titleHtml =
        zen && !head
          ? zenTitleHtml(t.title, esc)
          : (zen ? zenTitleHtml("", esc) : "") +
            (look ? tabLookHtml(look, esc, deps.label) : esc(t.title));
      return (
        `<div class="phone-sheet-row${rowCls}" role="option" aria-selected="${isActive}" data-phone-tab="${esc(t.id)}"` +
        (head ? ` data-phone-area="${esc(head)}"` : "") +
        `>` +
        `<span class="phone-run-dot${running ? " on" : ""}"${c ? ` style="--run:${esc(c)}"` : ""} aria-hidden="true"></span>` +
        `<span class="phone-sheet-title">${titleHtml}</span>` +
        // FORK 2026-11-03 — unread is a green glow under the icon now; the dot stays only where no icon is drawn.
        (unread && !look
          ? `<span class="phone-unread-dot" aria-label="unread result"></span>`
          : "") +
        (deps.openTabMenu
          ? `<button type="button" class="phone-sheet-more" data-phone-menu="${esc(t.id)}" aria-label="Chat actions">⋯</button>`
          : "") +
        // An area's mega-chat is its header row: it never closes, and its ✕ slot holds the area's fold.
        (fold ||
          (t.id === "tab-main" || head
            ? `<span class="phone-sheet-close-spacer"></span>`
            : `<button type="button" class="phone-sheet-close" data-phone-close="${esc(t.id)}" aria-label="Close chat">✕</button>`)) +
        `</div>`
      );
    };
    // FORK 2026-12-06 (a fold button that is easy to see): a pill with the area's chat count and
    // ▾ (open) or ▸ (folded), always shown, on the area's header row.
    const foldHtml = (areaId: string, isFolded: boolean, n: number): string => {
      const label = isFolded
        ? `Show the ${n} chat${n === 1 ? "" : "s"} of this area`
        : `Fold the ${n} chat${n === 1 ? "" : "s"} into the mega-chat`;
      return (
        `<button type="button" class="phone-sheet-fold${isFolded ? " folded" : ""}" ` +
        `data-phone-fold="${esc(areaId)}" aria-expanded="${!isFolded}" aria-label="${label}" title="${label}">` +
        `<span class="phone-fold-count">${n}</span>` +
        `<span class="phone-fold-chev" aria-hidden="true">${isFolded ? "▸" : "▾"}</span>` +
        `</button>`
      );
    };
    // FORK 2026-12-06 (a folded area still tells what is inside): the folded chats in counts,
    // from the signals the rest of the page draws: thinking = the run set (the row's run dot), blocked = an open guard
    // hold or proof (an Allow waits; a refusal or a send-back is a notice, not an entry, since 2026-12-10), waiting = an open guard ask (a question for him) or an open
    // decision of the pending panel's store (§5.8BK), new = unread
    // (the green glow). Counts at zero are left out. A tap on the line unfolds the area.
    // FORK 2026-12-06 (pending decisions): blocked and waiting count the panel's entries, not chats, so they add up to
    // the panel's count (two decisions on one ticket are 2 waiting); thinking and new still count chats.
    const summaryHtml = (areaId: string, chats: readonly PhoneTab[]): string => {
      const count = (f: (t: PhoneTab) => boolean): number => chats.filter(f).length;
      const thinking = count((t) => deps.isRunning(t.id));
      const waits = deps.areaWaits?.(areaId);
      const blocked = waits?.blocked ?? 0;
      const waiting = (waits?.asks ?? 0) + (waits?.pending ?? 0);
      const fresh = count((t) => Boolean(deps.isUnread?.(t.id)));
      const runner = chats.find((t) => deps.isRunning(t.id));
      const c = runner ? runColor(runner.id) : null;
      const part = (n: number, words: string, cls: string): string =>
        n > 0 ? `<span class="phone-sum-part ${cls}"><b>${n}</b> ${words}</span>` : "";
      const parts =
        `<span class="phone-sum-part phone-sum-chats"><b>${chats.length}</b> chat${chats.length === 1 ? "" : "s"}</span>` +
        part(thinking, "thinking", "phone-sum-thinking") +
        part(blocked, "blocked", "phone-sum-blocked") +
        part(waiting, "waiting", "phone-sum-waiting") +
        part(fresh, "new", "phone-sum-new") +
        (thinking + blocked + waiting + fresh === 0
          ? `<span class="phone-sum-part phone-sum-quiet">all quiet</span>`
          : "");
      return (
        `<div class="phone-sheet-sum" role="button" data-phone-fold="${esc(areaId)}" data-phone-sum="${esc(areaId)}"` +
        (c ? ` style="--run:${esc(c)}"` : "") +
        `>${parts}</div>`
      );
    };
    // FORK 2026-12-05 (mega-chat phase 2): grouped under the areas when the area tabs are on.
    // FORK 2026-12-06: the mega-chat's row IS the area's header (its name shows once); an area whose mega-chat is not
    // open, or has no root link at all (a tab can lose it), keeps a plain heading as header. Either way it folds.
    const groups = deps.areaGroups?.() ?? null;
    if (groups) {
      const byId = new Map(tabs.map((t) => [t.id, t]));
      for (const g of groups) {
        const own = g.tabIds
          .map((id) => byId.get(id))
          .filter((t): t is PhoneTab => t !== undefined);
        const rootTab = g.rootId ? own.find((t) => t.id === g.rootId) : undefined;
        const tickets = own.filter((t) => t !== rootTab);
        const isFolded = tickets.length > 0 && folded.has(g.id);
        const fold = tickets.length > 0 ? foldHtml(g.id, isFolded, tickets.length) : "";
        if (rootTab) {
          rows += rowHtml(rootTab, g.id, fold);
        } else {
          // FORK 2026-12-24 (phone menu): an area whose mega-chat is not open (no chat open at all, or only tickets) is
          // still listed, as on the desktop's area bar, and a tap on its heading opens its mega-chat as the area tab does.
          // Before, such an area was left out, or drawn as a heading a tap went through.
          rows +=
            `<div class="phone-sheet-area" role="button" data-phone-area="${esc(g.id)}" data-phone-open-area="${esc(g.id)}">` +
            `<span class="tab-icon"><span class="tab-icon-glyph">${deps.label ? deps.label(esc(g.icon)) : esc(g.icon)}</span></span>` +
            `<span class="phone-sheet-area-name">${esc(g.name)}</span>` +
            fold +
            `</div>`;
        }
        if (isFolded) {
          rows += summaryHtml(g.id, tickets);
        } else {
          for (const t of tickets) {
            rows += rowHtml(t);
          }
        }
      }
    } else {
      for (const t of tabs) {
        rows += rowHtml(t);
      }
    }
    // 2026-10-20: "All chats…" is redundant (the right drawer lists them). ✈ ⚙ ⌨ moved from
    // the header into the button row above (the terminal is served by the phone door, so it opens
    // even when the gateway hangs).
    sheet.innerHTML =
      `<div class="phone-sheet-list${groups ? " grouped" : ""}">${rows}</div>` +
      `<div class="phone-sheet-update" role="status"${updateLine ? "" : " hidden"}>${esc(updateLine)}</div>`;
  }

  /** A pick from the dropdown is a chat: leave an alt view (overview, cron…) for the chat. */
  const showChatView = (): void => {
    const chatNav = doc.querySelector<HTMLElement>('.nav-btn[data-tab="chat"]');
    if (chatNav && !chatNav.classList.contains("nav-active")) chatNav.click();
  };

  const closeAll = (): boolean => {
    const had = leftOpen || rightOpen || ticketsOpen || sheetOpen;
    leftOpen = rightOpen = ticketsOpen = sheetOpen = false;
    syncClasses();
    return had;
  };

  /** "right" is the panels drawer (Projects, Models…): the sheet's "all" needs the sessions panel there. */
  const openDrawer = (side: Side): void => {
    if (!active) return;
    sheetOpen = ticketsOpen = false;
    leftOpen = side === "left";
    rightOpen = side === "right";
    syncClasses();
  };

  const openTickets = (): void => {
    if (!active || !ticketsAvailable()) return;
    sheetOpen = leftOpen = rightOpen = false;
    ticketsOpen = true;
    syncClasses();
  };

  const toggleSheet = (open?: boolean): void => {
    if (!active) return;
    const next = open ?? !sheetOpen;
    leftOpen = rightOpen = ticketsOpen = false;
    sheetOpen = next;
    if (next) render();
    syncClasses();
  };

  /** Exec mode lies under the drawers and the dropdown, so Back closes it after them, as its tab would. */
  const closeExec = (): boolean => {
    if (!active || !execShown()) {
      return false;
    }
    setExec(false);
    return !app?.classList.contains("exec-mode");
  };
  // The PDF reader layer sits over everything, so Back closes it first.
  const back = (): boolean =>
    closePdfReader(doc) ||
    (active ? closeAll() || deps.closeTasks?.() || deps.closeChart?.() || closeExec() : false);

  // FORK 2026-12-12 (mega-chat reminder): a turn of the Auto-remind switch.
  const onHeaderChange = (e: Event): void => {
    const input = e.target as HTMLInputElement;
    if (input.id === "phone-remind") deps.setReminder?.(input.checked);
  };

  // ── clicks ──
  const onHeaderClick = (e: Event): void => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("button");
    if (!btn) return;
    if (btn.id === "phone-gantt") {
      deps.reportChartTap?.(`stage=click trusted=${e.isTrusted}`);
      closeAll();
      showChatView();
      deps.toggleChart?.(deps.getActiveTabId());
    } else if (btn.id === "phone-tasks") {
      closeAll();
      showChatView();
      deps.toggleTasks?.(deps.getActiveTabId());
    } else if (btn.id === "phone-menu-btn") {
      if (leftOpen) closeAll();
      else openDrawer("left");
    } else if (btn.id === "phone-more-btn") {
      if (rightOpen) closeAll();
      else openDrawer("right");
    } else if (btn.id === "phone-chat-btn") {
      toggleSheet();
    } else if (btn.id === "phone-trip-btn") {
      closeAll();
      (
        win as Window & { JarvisNative?: { openNative?: (s: string) => void } }
      ).JarvisNative?.openNative?.("trip");
    } else if (btn.id === "phone-exec-btn") {
      // The hidden alias of the exec tab: the same press.
      execTab.el.click();
    } else if (btn.id === "phone-settings-btn") {
      closeAll();
      (
        win as Window & { JarvisNative?: { openNative?: (s: string) => void } }
      ).JarvisNative?.openNative?.("settings");
    } else if (btn.id === "phone-new-btn") {
      closeAll();
      showChatView();
      deps.newMegaChat();
    }
  };
  // What a tap on the sheet means, read off the element it landed on.
  type SheetHit = { kind: "fold" | "close" | "menu" | "act" | "area" | "tab"; id: string };
  const sheetHit = (target: EventTarget | null): SheetHit | null => {
    const t = (target as Node | null)?.nodeType === 1 ? (target as HTMLElement) : null;
    if (!t || !sheet.contains(t)) return null;
    const fold = t.closest<HTMLElement>("[data-phone-fold]");
    if (fold) return { kind: "fold", id: fold.dataset.phoneFold ?? "" };
    const close = t.closest<HTMLElement>("[data-phone-close]");
    if (close) return { kind: "close", id: close.dataset.phoneClose ?? "" };
    const menu = t.closest<HTMLElement>("[data-phone-menu]");
    if (menu) return { kind: "menu", id: menu.dataset.phoneMenu ?? "" };
    const act = t.closest<HTMLElement>("[data-phone-act]");
    if (act) return { kind: "act", id: act.dataset.phoneAct ?? "" };
    const area = t.closest<HTMLElement>("[data-phone-open-area]");
    if (area) return { kind: "area", id: area.dataset.phoneOpenArea ?? "" };
    const row = t.closest<HTMLElement>("[data-phone-tab]");
    if (row) return { kind: "tab", id: row.dataset.phoneTab ?? "" };
    return null;
  };
  // renderTabs rebuilds the sheet on every run-state change. A rebuild between the finger going
  // down and coming up sends the click to the sheet itself, with no row under it, so the row the
  // finger went down on is remembered and used when the click finds nothing.
  let pressed: { hit: SheetHit; at: number } | null = null;
  const onSheetPointerDown = (e: PointerEvent): void => {
    const hit = sheetHit(e.target);
    pressed = hit ? { hit, at: e.timeStamp } : null;
  };
  const onSheetClick = (e: Event): void => {
    let hit = sheetHit(e.target);
    if (!hit && pressed && e.timeStamp - pressed.at < 1_000) hit = pressed.hit;
    pressed = null;
    if (!hit) return;
    if (hit.kind === "fold") {
      e.stopPropagation(); // a fold is not a pick: the mega-chat does not open and the sheet stays open
      if (folded.has(hit.id)) folded.delete(hit.id);
      else folded.add(hit.id);
      saveFolded();
      render();
      return;
    }
    if (hit.kind === "close") {
      e.stopPropagation();
      deps.closeTab(hit.id);
      return; // the sheet stays open; renderTabs re-renders it through phoneTabsChanged
    }
    if (hit.kind === "menu") {
      // stopPropagation: the app closes its tab menu on any click that reaches the document
      e.stopPropagation();
      const r = [...sheet.querySelectorAll<HTMLElement>("[data-phone-menu]")]
        .find((b) => b.dataset.phoneMenu === hit?.id)
        ?.getBoundingClientRect();
      // FORK 2026-10-27: the drop-down must not contract while its options are visible: the sheet stays open under the menu (menu z-index 1300 > sheet 1150).
      deps.openTabMenu?.(hit.id, r ? r.left - 160 : 16, r ? r.bottom : 64);
      return;
    }
    const act = hit.kind === "act" ? hit.id : undefined;
    if (act === "new") {
      closeAll();
      showChatView();
      deps.newMegaChat();
      return;
    }
    if (act === "pdf") {
      closeAll();
      openPdfReader(null, fetch, doc).catch((err: unknown) => {
        console.error("[phone] opening the PDF reader failed", err);
        win.alert(
          `The PDF reader did not open: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return;
    }
    if (act === "zen") {
      closeAll();
      showPdfReader("/zen/", doc, "Zen Mail");
      return;
    }
    if (act === "pagesettings") {
      closeAll();
      // Next tick: the card shuts on any click outside it, and this tap is still bubbling.
      win.setTimeout(() => doc.getElementById("nav-settings")?.click(), 0);
      return;
    }
    if (act === "trip" || act === "settings" || act === "terminal") {
      closeAll();
      (
        win as Window & { JarvisNative?: { openNative?: (s: string) => void } }
      ).JarvisNative?.openNative?.(act);
      return;
    }
    if (act === "all") {
      showChatView();
      openDrawer("right");
      deps.openSessions();
      doc.getElementById("sessions-panel")?.scrollIntoView?.({ block: "start" });
      return;
    }
    if (hit.kind === "area") {
      closeAll();
      showChatView();
      const areaId = hit.id;
      deps.openArea?.(areaId);
      // Leaving a ticket, the mega-chat comes on screen after a 150 ms slide (app.ts showAreaRoot). Success is that
      // area's own mega-chat on screen, not merely another chat.
      win.setTimeout(() => {
        const root = deps.areaGroups?.()?.find((g) => g.id === areaId)?.rootId ?? null;
        reportMenuTap("area", root !== null && deps.getActiveTabId() === root);
      }, 400);
      return;
    }
    if (hit.kind === "tab") {
      closeAll();
      showChatView();
      const before = deps.getActiveTabId();
      deps.switchToTab(hit.id);
      const after = deps.getActiveTabId();
      reportMenuTap("row", after === hit.id, before === hit.id ? "already on screen" : "");
    }
  };
  // FORK 2026-12-24 (phone menu): every pick in the menu says whether the chat on screen changed, to the console and
  // to the page-load log (deps.reportMenu), so "a tap did nothing" is a log line, never a silence. No desk names or ids.
  const reportMenuTap = (kind: "row" | "area", switched: boolean, note = ""): void => {
    const groups = deps.areaGroups?.() ?? null;
    const detail =
      `stage=${kind} switched=${switched}` +
      (groups ? ` areas=${groups.length}` : "") +
      ` online=${win.navigator?.onLine !== false}` +
      (note ? ` note=${note.replace(/\s+/g, "-")}` : "");
    if (switched || note) console.info(`[phone] menu ${detail}`);
    else console.error(`[phone] menu tap did not switch the chat: ${detail}`);
    deps.reportMenu?.(detail);
  };
  const onBackdropClick = (): void => {
    closeAll();
  };
  // A view picked in the left drawer is a destination: close the drawer behind it. The toolbox
  // toggles in the same drawer are not, so they leave it open.
  const onSidebarClick = (e: Event): void => {
    const t = e.target as HTMLElement;
    if (active && t.closest('[data-phone-act="reset"]')) {
      closeAll();
      showChatView();
      deps.resetSession?.();
      return;
    }
    // The projects' list (projects.ts) opens inside the drawer; a project picked in it is a destination.
    // 2026-12-05: the ⚙ and the 🥠 at the drawer's foot open a card beside it (.nav-card-btn), not a view.
    if (
      active &&
      leftOpen &&
      t.closest(".nav-btn:not(#projects-btn, .nav-card-btn), .project-open")
    ) {
      closeAll();
    }
  };
  // A chat picked in the sessions panel opens it: the right drawer gets out of the way. Its
  // controls (delete, pause, the panel header folds) are not picks and leave it open.
  const onRightClick = (e: Event): void => {
    const t = e.target as HTMLElement;
    if (!active || !rightOpen) return;
    // 2026-12-06: the tickets' "+" and the Projects' "+ New chat" open a new chat, and that is a
    // destination too. The drawer covers the whole screen, so the chat opened behind it with nothing
    // to see, the tap was repeated, and each tap left one more empty "New chat" (three in ten seconds).
    const newChat = t.closest("[data-tk-new], [data-proj-new-chat]");
    if (!newChat && t.closest("button, a, input, select")) return;
    if (newChat || t.closest("#sessions-list .session-row[data-session-key]")) {
      // after the app's own handler has run on this click
      win.setTimeout(() => {
        closeAll();
        showChatView();
      }, 0);
    }
  };
  // FORK 2026-12-06 — the tickets drawer. A card (a chat or a job), the head's "+" and a wake chip are destinations: the
  // drawer gets out of the way and the chat shows. Before, "+" made the new chat BEHIND the open drawer with nothing to
  // show for it (08:44: three chats in nine seconds). "+n" shows the area in Projects, which is in the panels drawer.
  // Every control on a card (Close, Rename and its field, Slave, Gantt, a job's ×, "clear") leaves the drawer open.
  const TICKET_CONTROL = ".tk-rename, button, a, input, select, textarea, [role='switch']";
  const TICKET_PLACE = "[data-tk-new], [data-tk-wake], [data-tk-more]";
  const onTicketsClick = (e: Event): void => {
    const t = (e.target as Node | null)?.nodeType === 1 ? (e.target as HTMLElement) : null;
    if (!active || !ticketsOpen || !t?.closest("#tickets-rail")) return;
    const ctl = t.closest<HTMLElement>(TICKET_CONTROL);
    if (ctl && !ctl.matches(TICKET_PLACE)) return;
    // after the app's own handler has run on this click (capture: it may redraw the rail)
    if (t.closest("[data-tk-more]")) {
      win.setTimeout(() => openDrawer("right"), 0);
    } else if (t.closest("[data-tk-new], [data-tk-wake], [data-tk-job], [data-tk-tab]")) {
      win.setTimeout(() => {
        closeAll();
        showChatView();
      }, 0);
    }
  };
  const onKey = (e: KeyboardEvent): void => {
    // 2026-10-25: the reader layer lost its ✕; Escape closes it first, like the phone's Back.
    if (e.key === "Escape" && (closePdfReader(doc) || active)) closeAll();
  };

  // ── edge-swipe gestures ──
  // Pointer events, all passive: nothing here ever calls preventDefault. phone.css gives the
  // scrolling surfaces `touch-action: pan-y pinch-zoom`, so a horizontal drag stays with us while
  // a vertical one scrolls as usual (the browser cancels our pointer and we let go).
  const drawerEl = (target: EdgeTarget): HTMLElement | null =>
    target === "nav"
      ? sidebar
      : target === "panels"
        ? rightPanels
        : target === "tickets"
          ? ticketsRail()
          : execTab.el;
  const dragClass = (target: EdgeTarget): string | null =>
    target === "nav"
      ? "phone-left-drag"
      : target === "panels"
        ? "phone-right-drag"
        : target === "tickets"
          ? "phone-tickets-drag"
          : null;

  const scrollsSideways = (target: EventTarget | null): boolean => {
    let el = (target as Node | null)?.nodeType === 1 ? (target as HTMLElement) : null;
    while (el && el !== body) {
      if (el.scrollWidth > el.clientWidth + 1) {
        const ox = win.getComputedStyle(el).overflowX;
        if (ox === "auto" || ox === "scroll") return true;
      }
      el = el.parentElement;
    }
    return false;
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (!active || drag || e.pointerType === "mouse" || sheetOpen) return;
    const vw = win.innerWidth;
    const edge = edgeOf(e.clientX, vw);
    let side: Side;
    let target: EdgeTarget;
    let startOpen: boolean;
    if (leftOpen || rightOpen || ticketsOpen) {
      // An open drawer closes from anywhere, whichever half the finger is in.
      side = leftOpen ? "left" : "right";
      target = leftOpen ? "nav" : rightOpen ? "panels" : "tickets";
      startOpen = true;
      if (!edge && scrollsSideways(e.target)) return;
    } else {
      if (!edge) return;
      side = edge;
      target = edgeTarget(edge, e.clientY, win.innerHeight, ticketsAvailable());
      // Exec mode already on screen: a drag from the lower left is not ours (and not the nav drawer's either).
      if (target === "exec" && execShown()) return;
      startOpen = false;
    }
    const el = drawerEl(target);
    if (!el) return;
    drag = {
      pointerId: e.pointerId,
      side,
      target,
      startOpen,
      x0: e.clientX,
      y0: e.clientY,
      axis: null,
      width:
        target === "exec"
          ? Math.min(vw * 0.8, 320)
          : el.getBoundingClientRect().width || Math.min(vw * 0.8, 320),
      el,
      panel: null,
      progress: startOpen ? 1 : 0,
      samples: [{ x: e.clientX, t: e.timeStamp }],
    };
  };

  const dragTab = (target: EdgeTarget): HTMLElement =>
    target === "nav"
      ? navTab.el
      : target === "panels"
        ? panelsTab.el
        : target === "tickets"
          ? ticketsTab.el
          : execTab.el;
  const applyDrag = (d: Drag): void => {
    if (d.target === "exec") {
      // 2026-12-11: the panel slides in under the finger, its tab on the panel's rim, as the other drawers do. Before,
      // only the tab moved and the panel came in on release, so the drawer looked empty while it was pulled.
      const rim = Math.max(0, d.progress * d.width);
      d.el.style.transform = `translateX(${Math.min(rim, win.innerWidth - 18)}px)`;
      if (d.panel) {
        d.panel.style.transform = `translateX(${rim - d.width}px)`;
      }
      return;
    }
    const off = (1 - d.progress) * d.width * 1.05;
    d.el.style.transform = `translateX(${d.side === "left" ? -off : off}px)`;
    // The tab rides the drawer's rim under the finger, held at the screen's edge until the rim is in view.
    const rim = Math.max(0, d.width - off);
    dragTab(d.target).style.transform = `translateX(${d.side === "left" ? rim : -rim}px)`;
    backdrop.style.opacity = String(d.progress);
  };

  const onPointerMove = (e: PointerEvent): void => {
    const d = drag;
    if (!d || e.pointerId !== d.pointerId) return;
    const dx = e.clientX - d.x0;
    const dy = e.clientY - d.y0;
    if (d.axis === null) {
      d.axis = lockAxis(dx, dy);
      if (d.axis === null) return;
      const towardOpen = d.side === "left" ? dx > 0 : dx < 0;
      // Vertical, or the wrong way (opening a closed drawer away from its edge, or pushing an
      // open one further open): not ours.
      if (d.axis === "y" || towardOpen === d.startOpen) {
        drag = null;
        return;
      }
      body.classList.add("phone-dragging");
      const cls = dragClass(d.target);
      if (cls) {
        body.classList.add(cls);
      } else {
        // the exec tab's own slide (phone.css) would trail the finger
        d.el.style.transition = "none";
        // The panel is the screen's width (phone.css): built closed if new, shown, unclipped, no slide of its own.
        d.panel = deps.execPanel?.() ?? null;
        if (d.panel) {
          d.width = win.innerWidth;
          d.panel.style.transition = "none";
          d.panel.style.clipPath = "none";
          d.panel.style.visibility = "visible";
        }
      }
    }
    d.progress = dragProgress(d.side, d.startOpen, dx, d.width);
    d.samples.push({ x: e.clientX, t: e.timeStamp });
    if (d.samples.length > 6) d.samples.shift();
    applyDrag(d);
  };

  function endDrag(settle: boolean, e?: PointerEvent): void {
    const d = drag;
    drag = null;
    if (!d || d.axis !== "x") return;
    let open = d.startOpen;
    if (settle) {
      const s = d.samples;
      const last = e ? { x: e.clientX, t: e.timeStamp } : s[s.length - 1];
      const ref = s.find((p) => last.t - p.t <= 100) ?? s[0];
      const dt = Math.max(last.t - ref.t, 1);
      const v = (last.x - ref.x) / dt;
      open = settleDrawer(d.progress, d.side === "left" ? v : -v, d.startOpen);
    }
    body.classList.remove(
      "phone-dragging",
      "phone-left-drag",
      "phone-right-drag",
      "phone-tickets-drag",
    );
    d.el.style.transform = "";
    dragTab(d.target).style.transform = "";
    dragEndedAt = now();
    if (d.target === "exec") {
      d.el.style.transition = "";
      if (open) {
        setExec(true);
      }
      // Back to the stylesheet, which slides it the rest of the way open, or back out.
      if (d.panel) {
        for (const prop of ["transform", "transition", "clip-path", "visibility"]) {
          d.panel.style.removeProperty(prop);
        }
      }
      return;
    }
    backdrop.style.opacity = "";
    if (open) {
      sheetOpen = leftOpen = rightOpen = ticketsOpen = false;
    }
    if (d.target === "nav") leftOpen = open;
    else if (d.target === "panels") rightOpen = open;
    else ticketsOpen = open;
    syncClasses();
  }

  const onPointerUp = (e: PointerEvent): void => {
    if (drag && e.pointerId === drag.pointerId) endDrag(true, e);
  };
  const onPointerCancel = (e: PointerEvent): void => {
    if (drag && e.pointerId === drag.pointerId) endDrag(true);
  };

  const onMq = (): void => refresh();
  const appClassObserver =
    typeof MutationObserver === "function" ? new MutationObserver(onMq) : null;
  // Exec mode and the page shown change outside this module (#rim-exec, the nav buttons): the exec
  // tab follows both.
  const execObserver =
    typeof MutationObserver === "function" ? new MutationObserver(() => syncClasses()) : null;

  header.addEventListener("click", onHeaderClick);
  header.addEventListener("change", onHeaderChange);
  sheet.addEventListener("click", onSheetClick);
  sheet.addEventListener("pointerdown", onSheetPointerDown, { passive: true });
  backdrop.addEventListener("click", onBackdropClick);
  sidebar?.addEventListener("click", onSidebarClick);
  // capture: the panel's own handler re-renders the list, detaching the row before bubbling ends
  rightPanels?.addEventListener("click", onRightClick, true);
  doc.addEventListener("click", onTicketsClick, true);
  doc.addEventListener("keydown", onKey);
  doc.addEventListener("pointerdown", onPointerDown, { passive: true });
  doc.addEventListener("pointermove", onPointerMove, { passive: true });
  doc.addEventListener("pointerup", onPointerUp, { passive: true });
  doc.addEventListener("pointercancel", onPointerCancel, { passive: true });
  doc.addEventListener("focusin", onFocusChange);
  doc.addEventListener("focusout", onFocusChange);
  mq?.addEventListener?.("change", onMq);
  win.addEventListener("resize", onMq);
  win.addEventListener("resize", syncKeyboard);
  win.visualViewport?.addEventListener("resize", syncKeyboard);
  // FORK 2026-10-19 (the owner: phone app) — inside the Jarvis app's WebView every vh unit (vh, dvh, svh,
  // lvh) resolves to 0 while innerHeight is right (measured on WebView 155), which drew #app at 0 px:
  // a black screen. phone.css sizes heights from --phone-vh, kept here from innerHeight.
  const syncPhoneVh = () => {
    if (win.innerHeight > 0)
      doc.documentElement.style.setProperty("--phone-vh", `${win.innerHeight}px`);
  };
  syncPhoneVh();
  // FORK 2026-10-22 (a review PDF opened grey and broken in the app). A tapped
  // http link to the viewer (/pdf/viewer/…) loaded it as the whole WebView page, where every vh is 0
  // (above), so its pages and dialogs collapsed. Open it in the reader layer's iframe instead, where
  // vh is right (client log: 100vh = 882 framed). Same-origin or door-host links only.
  const onViewerLink = (e: MouseEvent): void => {
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a) return;
    let u: URL;
    try {
      u = new URL(a.href, win.location.href);
    } catch {
      return;
    }
    if (!/^\/pdf\/viewer\/web\/viewer\.html$/.test(u.pathname)) return;
    // Phone layout only (2026-11-12): on a wide page this took the click too and laid the reader over the
    // whole chat, where nothing closes it but the browser's Back button. There the link opens its new tab.
    if (!active) return;
    if (u.host !== win.location.host && u.hostname !== win.location.hostname) return;
    e.preventDefault();
    e.stopPropagation();
    console.info("[phone] viewer link opened in the reader layer", u.pathname + u.search);
    showPdfReader(u.pathname + u.search, doc);
  };
  doc.addEventListener("click", onViewerLink, true);
  win.addEventListener("resize", syncPhoneVh);
  win.visualViewport?.addEventListener("resize", syncPhoneVh);
  appClassObserver?.observe(doc.documentElement, { attributes: true, attributeFilter: ["class"] });
  const chatNav = doc.querySelector('.nav-btn[data-tab="chat"]');
  for (const el of [app, chatNav]) {
    if (el) {
      execObserver?.observe(el, { attributes: true, attributeFilter: ["class"] });
    }
  }

  const w = win as Window & { __jarvisBack?: () => boolean };
  w.__jarvisBack = back;

  const controller: PhoneModeController = {
    isActive: () => active,
    refresh,
    render,
    openDrawer,
    closeAll,
    toggleSheet,
    back,
    destroy: () => {
      setActive(false);
      header.removeEventListener("click", onHeaderClick);
      header.removeEventListener("change", onHeaderChange);
      sheet.removeEventListener("click", onSheetClick);
      sheet.removeEventListener("pointerdown", onSheetPointerDown);
      backdrop.removeEventListener("click", onBackdropClick);
      sidebar?.removeEventListener("click", onSidebarClick);
      rightPanels?.removeEventListener("click", onRightClick, true);
      doc.removeEventListener("click", onTicketsClick, true);
      doc.removeEventListener("keydown", onKey);
      doc.removeEventListener("click", onViewerLink, true);
      doc.removeEventListener("pointerdown", onPointerDown);
      doc.removeEventListener("pointermove", onPointerMove);
      doc.removeEventListener("pointerup", onPointerUp);
      doc.removeEventListener("pointercancel", onPointerCancel);
      doc.removeEventListener("focusin", onFocusChange);
      doc.removeEventListener("focusout", onFocusChange);
      mq?.removeEventListener?.("change", onMq);
      win.removeEventListener("resize", onMq);
      win.removeEventListener("resize", syncKeyboard);
      win.visualViewport?.removeEventListener("resize", syncKeyboard);
      appClassObserver?.disconnect();
      execObserver?.disconnect();
      navResize?.disconnect();
      header.remove();
      backdrop.remove();
      sheet.remove();
      for (const tab of rimTabs) {
        tab.el.remove();
      }
      if (w.__jarvisBack === back) delete w.__jarvisBack;
      if (current === controller) current = null;
    },
  };
  current = controller;
  refresh();
  return controller;
}
