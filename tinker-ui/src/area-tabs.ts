// FORK 2026-12-05 (mega-chat phase 2, bible §5.88): what the area tabs, their menu and the chat head look like.
//
// With the area switch on, the tab bar draws one TWO-LINE tab per area instead of one tab per chat: the area's icon and
// name on the first line; on the second, the chats with a result to review and the chats thinking, or how many chats
// the area holds. The chat on screen is named in the CHAT HEAD, a strip at the top of the chat area. Pure string
// builders: app.ts gathers the state (areas.ts, the run state, the unread stamps) and binds the clicks.
import { type Area, type AreaLinePart, type AreaStatus, areaLine, MAIN_AREA_ID } from "./areas.js";
import { lookChoicesNow } from "./look-parts.js";
import { type LookLang, lookText } from "./look-settings.js";
import { dropBeforeId } from "./tab-session-order.js";

type Escape = (s: string) => string;

/** The reader's language now (look.ts); English on an install without the look. */
const langNow = (): LookLang => lookChoicesNow()?.lang ?? "en";

/**
 * An area's name as the page shows it (2026-12-22, from Zen's page): Main keeps its English name in the book and shows
 * "Principal" to a reader in Spanish. Every other name is the reader's own and stays as written.
 */
export function shownAreaName(name: string, lang: LookLang = langNow()): string {
  return name === "Main" ? lookText(lang, name) : name;
}

export type AreaTabView = {
  area: Area;
  status: AreaStatus;
  /** The area of the chat on screen. */
  active: boolean;
  /** The colour of the area's most recent run while any of its chats thinks: the tab's sweep and the dot. */
  runColor: string | null;
  /** The icon, already escaped (an emoji, or the Zen Mail drawing on Main when its chat is the Zen Mail one). */
  iconHtml: string;
  /** One sentence naming the chats (areaHint). */
  hint: string;
};

function pillHtml(p: AreaLinePart, area: Area, runColor: string | null, esc: Escape): string {
  const words = `<span class="area-w"> ${esc(p.words)}</span>`;
  switch (p.kind) {
    case "review":
      return (
        `<span class="area-pill area-pill--review" data-area-review="${esc(area.id)}">` +
        `<span class="area-dot" aria-hidden="true"></span><span class="area-n">${p.n}</span>${words}</span>`
      );
    case "thinking":
      return (
        `<span class="area-pill area-pill--thinking"${runColor ? ` style="--area-think:${esc(runColor)}"` : ""}>` +
        `<span class="area-dot" aria-hidden="true"></span><span class="area-n">${p.n}</span>${words}</span>`
      );
    case "quiet":
      return `<span class="area-pill area-pill--quiet"><span class="area-n">${p.n}</span>${words}</span>`;
    case "empty":
      return `<span class="area-pill area-pill--quiet area-pill--empty">${esc(p.words)}</span>`;
  }
  return "";
}

/** One area tab. The same `.tab` box as a chat tab (wood, radius, the active look, the thinking sweep), two lines tall. */
export function areaTabHtml(v: AreaTabView, esc: Escape): string {
  const classes = ["tab", "area-tab"];
  if (v.active) {
    classes.push("tab-active");
  }
  const thinking = v.status.thinking.length > 0;
  if (thinking) {
    classes.push("tab-thinking");
  }
  if (v.status.review.length > 0) {
    classes.push("area-review");
  }
  // The same three custom properties, at the same alphas, as a thinking chat tab (renderTabs).
  const glow =
    thinking && v.runColor
      ? ` style="--glow-color:${esc(v.runColor)}80;--glow-bg:${esc(v.runColor)}18;--glow-bg2:${esc(v.runColor)}30"`
      : "";
  const line = areaLine(v.status)
    .parts.map((p) => pillHtml(p, v.area, v.runColor, esc))
    .join("");
  return (
    `<div class="${classes.join(" ")}"${glow} data-area-id="${esc(v.area.id)}" data-hint="${esc(v.hint)}">` +
    `<span class="area-l1"><span class="tab-icon"><span class="tab-icon-glyph">${v.iconHtml}</span></span>` +
    `<span class="tab-title">${esc(shownAreaName(v.area.name))}</span></span>` +
    `<span class="area-l2">${line}</span>` +
    `</div>`
  );
}

/** "Work: 5 chats. To review: Offer draft. Thinking: Map import." Plain words; the caller escapes. */
export function areaHint(
  area: Area,
  status: AreaStatus,
  titleOf: (tabId: string) => string,
): string {
  if (status.chats === 0) {
    return `${area.name}: no chat open. A click opens a new one.`;
  }
  let hint = `${area.name}: ${status.chats} ${status.chats === 1 ? "chat" : "chats"}.`;
  if (status.review.length > 0) {
    hint += ` To review: ${status.review.map(titleOf).join(", ")}.`;
  }
  if (status.thinking.length > 0) {
    hint += ` Thinking: ${status.thinking.map(titleOf).join(", ")}.`;
  }
  return hint;
}

/**
 * Where a dragged area tab would land (FORK 2026-12-05, lane drag): the area it goes before, null for the end. The
 * chat tabs' rule (dropBeforeId: the leading half of the tab under the pointer means "before it"), except that nothing
 * lands before Main or a permanent area (`fixed`): such a drop goes right after them. `areaIds` is the bar's order.
 */
export function areaDropBefore(
  areaIds: readonly string[],
  draggedId: string,
  overId: string | null,
  closerToStart: boolean,
  fixed: readonly string[] = [],
): string | null {
  const rest = areaIds.filter((id) => id !== draggedId);
  const before = dropBeforeId(rest, overId, closerToStart);
  const pinned = (id: string) => id === MAIN_AREA_ID || fixed.includes(id);
  return before !== null && pinned(before) ? (rest.find((id) => !pinned(id)) ?? null) : before;
}

export type AreaMenuAction = "new-chat" | "rename" | "new-area" | "left" | "right" | "delete";

/** The right-click menu of an area tab. Main and a permanent area (`place.fixed`) offer only a new chat and a new area. */
export function areaMenuHtml(
  area: Area,
  place: { canLeft: boolean; canRight: boolean; fixed?: boolean },
  esc: Escape,
): string {
  const item = (action: AreaMenuAction, label: string, extra = "") =>
    `<button type="button" data-area-action="${action}" class="exec-context-item${extra}">${label}</button>`;
  const sep = `<div class="exec-context-sep"></div>`;
  if (area.id === MAIN_AREA_ID || place.fixed) {
    return item("new-chat", "＋ New chat here") + item("new-area", "🗂️ New area…");
  }
  return (
    item("new-chat", "＋ New chat here") +
    item("rename", "✏️ Rename…") +
    item("new-area", "🗂️ New area…") +
    sep +
    (place.canLeft ? item("left", "◀ Move left") : "") +
    (place.canRight ? item("right", "▶ Move right") : "") +
    (place.canLeft || place.canRight ? sep : "") +
    item("delete", `🗑 Delete ${esc(area.name)}…`, " exec-context-item-warn")
  );
}

/** "Move to area": every area, the chat's own one marked and not pressable. */
export function moveToAreaMenuHtml(areas: readonly Area[], current: string, esc: Escape): string {
  return (
    `<div class="exec-context-head">Move to area</div>` +
    areas
      .map((a) =>
        a.id === current
          ? `<button type="button" class="exec-context-item" disabled aria-current="true">✓ ${esc(a.icon)} ${esc(a.name)}</button>`
          : `<button type="button" class="exec-context-item" data-move-area="${esc(a.id)}">${esc(a.icon)} ${esc(a.name)}</button>`,
      )
      .join("")
  );
}

/** "Set conversation slave…" in area mode: the other open chats of the same area, no tab click needed. */
export function slavePickMenuHtml(
  candidates: readonly { id: string; title: string }[],
  esc: Escape,
): string {
  if (candidates.length === 0) {
    return (
      `<div class="exec-context-head">Set conversation slave</div>` +
      `<button type="button" class="exec-context-item" disabled>No other chat in this area</button>`
    );
  }
  return (
    `<div class="exec-context-head">Set conversation slave</div>` +
    candidates
      .map(
        (c) =>
          `<button type="button" class="exec-context-item" data-slave-tab="${esc(c.id)}">${esc(c.title)}</button>`,
      )
      .join("")
  );
}

export type ChatHeadView = {
  area: Area;
  /** The area's icon, already escaped. */
  areaIconHtml: string;
  /** The chat's icon and title, as its tab drew them (job gear, hourglass, Zen Mail drawing), already safe HTML. */
  titleHtml: string;
  /** What the chat's tab carried on its box: tab-frozen, tab-renaming, tab-unattached. */
  titleClasses: readonly string[];
  /** Full title for the hover. */
  hint: string;
};

/** Left of the chat head: the area, a small ›, the chat. A double click on the chat renames it. */
export function chatHeadPathHtml(v: ChatHeadView, esc: Escape): string {
  return (
    `<span class="chat-head-area"><span class="chat-head-area-icon">${v.areaIconHtml}</span>` +
    `<span class="chat-head-area-name">${esc(shownAreaName(v.area.name))}</span></span>` +
    `<span class="chat-head-sep" aria-hidden="true">›</span>` +
    `<span class="chat-head-chat${v.titleClasses.map((c) => ` ${c}`).join("")}" data-head-act="title" data-hint="${esc(v.hint)}">${v.titleHtml}</span>`
  );
}

// ─── mega view and ticket view (FORK 2026-12-05, lane root, tinker-ui.md §5.8BI) ───
// The chat on screen is either its area's ROOT chat (the mega-chat: mega view) or one of its tickets (ticket view). The
// view follows from the tab on screen; nothing stores it.

export type ChatView = "mega" | "ticket";

/** What the head (#chat-head, #ticket-head) carries for the chat on screen. */
export type HeadParts = {
  view: ChatView;
  /** 📊 in the head. */
  gantt: boolean;
  /** ✕ in the head. */
  close: boolean;
  /** A double click on the title renames the chat. */
  rename: boolean;
  /** The line of facts under the title. */
  facts: boolean;
  /** The bar under the head (Compact always; the switches and Sleep only while the rail is not on screen). */
  bar: boolean;
  slaveSwitch: boolean;
  ganttSwitch: boolean;
  sleep: boolean;
  plan: boolean;
};

/**
 * The head of the chat on screen. A root shows one calm line: no title, no ✕, no facts, no bar, no plan; the home chat
 * still works itself, so it keeps its 📊. A ticket shows its title, facts, bar and plan; while the tickets rail is on
 * screen its card carries close, rename, Slave and Gantt, so the head drops them, and shows them again when it is not.
 */
export function chatHeadParts(i: {
  root: boolean;
  /** The home chat (Main's root by rule). */
  home: boolean;
  railOnScreen: boolean;
  /** The chat has a Gantt chart to show. */
  hasGantt: boolean;
}): HeadParts {
  if (i.root) {
    return {
      view: "mega",
      gantt: i.home && i.hasGantt,
      close: false,
      rename: false,
      facts: false,
      bar: false,
      slaveSwitch: false,
      ganttSwitch: false,
      sleep: false,
      plan: false,
    };
  }
  const head = !i.railOnScreen;
  return {
    view: "ticket",
    gantt: head && i.hasGantt,
    close: head,
    rename: head,
    facts: true,
    bar: true,
    slaveSwitch: head,
    ganttSwitch: head,
    sleep: head,
    plan: true,
  };
}

/** Mega view, left of the head: the area's icon and name, then a small "mega-chat" label (▾ follows it). */
export function megaHeadPathHtml(v: { area: Area; areaIconHtml: string }, esc: Escape): string {
  return (
    `<span class="chat-head-area chat-head-area--mega"><span class="chat-head-area-icon">${v.areaIconHtml}</span>` +
    `<span class="chat-head-area-name">${esc(shownAreaName(v.area.name))}</span></span>` +
    `<span class="chat-head-mega" data-hint="The chat of the whole area: it opens or wakes a worker for each task">mega-chat</span>`
  );
}

/**
 * Ticket view, left of the head: a real button back to the area's mega-chat, then the ticket's icon and title (large;
 * CSS). The title keeps data-head-act="title": a double click renames it while the head carries rename.
 */
export function ticketHeadPathHtml(v: ChatHeadView, esc: Escape): string {
  return (
    `<button type="button" class="chat-head-back" data-head-act="back" data-hint="${esc(`Back to the mega-chat of ${v.area.name}`)}">` +
    `<span aria-hidden="true">‹</span> ${esc(shownAreaName(v.area.name))}</button>` +
    `<span class="chat-head-chat chat-head-chat--ticket${v.titleClasses.map((c) => ` ${c}`).join("")}" data-head-act="title" data-hint="${esc(v.hint)}">${v.titleHtml}</span>`
  );
}

/**
 * The composer's words: the root takes what he needs in the area, a ticket is talked to directly. In the reader's
 * language since 2026-12-22 (Zen's ask: "Dile a Mia qué necesitas en …"); English unless the look says otherwise.
 */
export function composerPlaceholder(
  view: ChatView,
  agentName: string,
  areaName: string,
  lang: LookLang = langNow(),
): string {
  if (view === "ticket") {
    return lookText(lang, "Talk to this worker directly…");
  }
  const who = agentName.trim();
  // Two sentences, not one with "the agent" put in: Spanish says "al agente", not "a el agente".
  return lookText(
    lang,
    who ? "Tell {who} what you need in {area}…" : "Tell the agent what you need in {area}…",
  )
    .replace("{who}", () => who)
    .replace("{area}", () => shownAreaName(areaName, lang));
}

/** Right of the chat head: 📊 when the chat has a Gantt chart, ⋯ for the chat's menu, ✕ (not on Main's own chat). */
export function chatHeadButtonsHtml(b: {
  gantt: null | { open: boolean };
  canClose: boolean;
}): string {
  return (
    (b.gantt
      ? `<button type="button" class="chat-head-btn${b.gantt.open ? " chat-head-btn--on" : ""}" data-head-act="gantt" aria-pressed="${b.gantt.open}" data-hint="${b.gantt.open ? "Back to the chat" : "Gantt chart of this chat's plan"}">📊</button>`
      : "") +
    `<button type="button" class="chat-head-btn" data-head-act="menu" aria-label="Chat actions" data-hint="Chat actions">⋯</button>` +
    (b.canClose
      ? `<button type="button" class="chat-head-btn chat-head-close" data-head-act="close" aria-label="Close chat" data-hint="Close chat">✕</button>`
      : "")
  );
}

/**
 * Brings an area's tab wholly into view in the tab row; true when it had to scroll (2026-12-22, from Zen's page, row 5).
 * On her page a tab made by "+" stayed hidden at the end of the row although the bar's own render scrolls the active
 * tab into view smoothly. Why that scroll fell short is not proven, so this is a guard, run through
 * revealAreaTabWhenSettled below. A tab already in view, or one that is gone, is left alone.
 */
export function revealAreaTab(scroll: HTMLElement, areaId: string): boolean {
  const tab = [...scroll.querySelectorAll<HTMLElement>("[data-area-id]")].find(
    (el) => el.dataset.areaId === areaId,
  );
  if (!tab) {
    return false;
  }
  const row = scroll.getBoundingClientRect();
  const at = tab.getBoundingClientRect();
  if (at.left >= row.left - 1 && at.right <= row.right + 1) {
    return false;
  }
  tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  return true;
}

/** When revealAreaTabWhenSettled first looks, and how long the row must then stay still. */
export const REVEAL_AFTER_MS = 450;
export const REVEAL_STILL_MS = 100;

/**
 * revealAreaTab once the tab row has settled (review 2026-12-23, finding 2): 450 ms after the tab was made, and only if
 * the row's scrollLeft is the same in two reads 100 ms apart, so it never cuts into the bar's own smooth scroll.
 * `wanted` is asked before each step: the caller's look part still on, the tab still the active one.
 */
export function revealAreaTabWhenSettled(
  getScroll: () => HTMLElement | null,
  areaId: string,
  wanted: () => boolean,
): void {
  if (!wanted()) {
    return;
  }
  window.setTimeout(() => {
    const scroll = getScroll();
    if (!scroll || !wanted()) {
      return;
    }
    const first = scroll.scrollLeft;
    window.setTimeout(() => {
      if (wanted() && getScroll() === scroll && scroll.scrollLeft === first) {
        revealAreaTab(scroll, areaId);
      }
    }, REVEAL_STILL_MS);
  }, REVEAL_AFTER_MS);
}
