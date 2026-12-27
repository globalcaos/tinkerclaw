// The parts of the look (2026-12-22, from Zen's page): small changes a reader switches on one by one in the ⚙ card, each
// off unless the reader or the install switches it on. This file is the list, the body class each part puts on the page,
// and the one change event every part listens to. look.ts keeps the choices and publishes each change here; a part's
// own module (look-integrations.ts slots) asks `lookPart(id)` and subscribes with `onLookChange`.
import type { LookChoices } from "./look-settings.js";

export type LookPartGroup = "top" | "left" | "right" | "box" | "look";

export type LookPart = {
  id: LookPartId;
  group: LookPartGroup;
  /** The body class while it is on. Written out (not built from the id) so a stylesheet's name can be found here. */
  cls: string;
  /** In English; the card puts it in the reader's language (look-settings.ts SPANISH). */
  label: string;
  hint: string;
  /** Rows of the inventory this part carries (keep/mia-ui-absorb-1222/INVENTORY.md). */
  items: readonly number[];
};

export const LOOK_PART_IDS = [
  "quietTabs",
  "noAreaBar",
  "newTabNoName",
  "projectTabs",
  "topRight",
  "noTimeline",
  "barPages",
  "projectEdit",
  "assistantsPop",
  "controlInSettings",
  "quietRight",
  "modelTable",
  "modelList",
  "activityLine",
  "pdfViewer",
  "noTicketRail",
  "paperclip",
  "hourGreeting",
  "lineIcons",
] as const;
export type LookPartId = (typeof LOOK_PART_IDS)[number];
export type LookParts = Record<LookPartId, boolean>;

/** The groups of the ⚙ card, in their order, with their headings. */
export const LOOK_PART_GROUPS: ReadonlyArray<{ id: LookPartGroup; label: string }> = [
  { id: "top", label: "Top of the page" },
  { id: "left", label: "Left column" },
  { id: "right", label: "Right column" },
  { id: "box", label: "The box" },
  { id: "look", label: "Look" },
];

export const LOOK_PARTS: readonly LookPart[] = [
  {
    id: "quietTabs",
    group: "top",
    cls: "look-part-quiet-tabs",
    label: "Quiet tabs",
    hint: "Tabs show no counts, no thinking and no to-review marks",
    items: [1],
  },
  {
    id: "noAreaBar",
    group: "top",
    cls: "look-part-no-area-bar",
    label: "Hide the area bar",
    hint: "No row with Main, the mega-chat and the Gantt under the tabs",
    items: [2],
  },
  {
    id: "newTabNoName",
    group: "top",
    cls: "look-part-new-tab-no-name",
    label: "New tab without a name",
    hint: "+ opens a new tab at once; a right click renames it",
    items: [3],
  },
  {
    id: "projectTabs",
    group: "top",
    cls: "look-part-project-tabs",
    label: "Projects open as tabs",
    hint: "A project opens in its own tab, or goes to the tab it already has",
    items: [4],
  },
  {
    id: "topRight",
    group: "top",
    cls: "look-part-top-right",
    label: "Controls at top right",
    hint: "The Jev ring, the gateway light, the fortune and ⚙ move to the top right corner",
    items: [6, 7, 8],
  },
  {
    id: "noTimeline",
    group: "top",
    cls: "look-part-no-timeline",
    label: "Hide the timeline",
    hint: "No timeline button, and the bottom panel stays closed",
    items: [9],
  },
  {
    id: "barPages",
    group: "left",
    cls: "look-part-bar-pages",
    label: "Pages in the bar",
    hint: "Recipes, Token spend and Secrets stay in the left bar, without More",
    items: [12],
  },
  {
    id: "projectEdit",
    group: "left",
    cls: "look-part-project-edit",
    label: "Create and rename projects",
    hint: "A New project row, Rename in a project's menu, and Make a project in a tab's menu",
    items: [15, 16, 17],
  },
  {
    id: "assistantsPop",
    group: "left",
    cls: "look-part-assistants-pop",
    label: "Assistants as a pop-up",
    hint: "My assistants opens in a small window at the top left and keeps the chat in view",
    items: [20, 21],
  },
  {
    id: "controlInSettings",
    group: "left",
    cls: "look-part-control-in-settings",
    label: "Control panel in Settings",
    hint: "The control panel opens from this card, not from an arrow on the edge",
    items: [22],
  },
  {
    id: "quietRight",
    group: "right",
    cls: "look-part-quiet-right",
    label: "Quiet right column",
    hint: "One font, plain titles, red only for what cannot be used",
    items: [23],
  },
  {
    id: "modelTable",
    group: "right",
    cls: "look-part-model-table",
    label: "Models as a table",
    hint: "Status, price, quota and tokens of the last 7 days, the first five until More",
    items: [25],
  },
  {
    id: "modelList",
    group: "right",
    cls: "look-part-model-list",
    label: "Model choice as a list",
    hint: "Models by intelligence, the recommended one first, quick buttons above",
    items: [26, 27],
  },
  {
    id: "activityLine",
    group: "right",
    cls: "look-part-activity-line",
    label: "Activity timeline",
    hint: "What ran, left to right, with arrows to page back",
    items: [28],
  },
  {
    id: "pdfViewer",
    group: "right",
    cls: "look-part-pdf-viewer",
    label: "PDF beside the chat",
    hint: "A PDF of the chat opens on the right; each tab keeps its own document",
    items: [29],
  },
  {
    id: "noTicketRail",
    group: "right",
    cls: "look-part-no-ticket-rail",
    label: "Hide the ticket rail",
    hint: "No ticket handle on the right edge",
    items: [30],
  },
  {
    id: "paperclip",
    group: "box",
    cls: "look-part-paperclip",
    label: "Paperclip",
    hint: "A paperclip after the microphone picks files to send",
    items: [31],
  },
  {
    id: "hourGreeting",
    group: "box",
    cls: "look-part-hour-greeting",
    label: "Greeting by the hour",
    hint: "An empty chat says good morning, good afternoon or good evening",
    items: [33],
  },
  {
    id: "lineIcons",
    group: "look",
    cls: "look-part-line-icons",
    label: "Line icons",
    hint: "Drawn icons in the theme colour for projects, tabs, assistants and this card",
    items: [39, 40],
  },
];

/** Every part off: the page as it ships. */
export function partsOff(): LookParts {
  return Object.fromEntries(LOOK_PART_IDS.map((id) => [id, false])) as LookParts;
}

/** `base` with every boolean of `raw` laid over it; anything else in `raw` is ignored. */
export function readParts(raw: unknown, base: LookParts = partsOff()): LookParts {
  const out = { ...base };
  if (raw && typeof raw === "object") {
    for (const id of LOOK_PART_IDS) {
      const value = (raw as Record<string, unknown>)[id];
      if (typeof value === "boolean") {
        out[id] = value;
      }
    }
  }
  return out;
}

export function sameParts(a: LookParts, b: LookParts): boolean {
  return LOOK_PART_IDS.every((id) => a[id] === b[id]);
}

/** Only the parts that differ from `base`: what a reader's store keeps. */
export function partsDiff(parts: LookParts, base: LookParts): Partial<LookParts> {
  return Object.fromEntries(
    LOOK_PART_IDS.filter((id) => parts[id] !== base[id]).map((id) => [id, parts[id]]),
  );
}

/** Puts each part's class on the body when it is on, and takes it off when it is not. */
export function applyPartClasses(parts: LookParts, body: HTMLElement = document.body): void {
  for (const part of LOOK_PARTS) {
    body.classList.toggle(part.cls, parts[part.id]);
  }
}

// ── the current choices and their one change event ──

type Listener = (prev: LookChoices, next: LookChoices) => void;
let current: LookChoices | null = null;
const listeners = new Set<Listener>();

/** Is this part on for the reader now? False on an install without the look. */
export function lookPart(id: LookPartId): boolean {
  return current?.parts[id] === true;
}

/** The reader's choices now; null until look.ts has started (or on an install without the look). */
export function lookChoicesNow(): LookChoices | null {
  return current;
}

/** Called after every change of the choices, with the whole object before and after. Returns the way to stop. */
export function onLookChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The ids of the parts that changed, for a listener that only cares about parts. Returns the way to stop. */
export function onLookParts(fn: (changed: LookPartId[]) => void): () => void {
  return onLookChange((prev, next) => {
    const changed = LOOK_PART_IDS.filter((id) => prev.parts[id] !== next.parts[id]);
    if (changed.length) {
      fn(changed);
    }
  });
}

/**
 * look.ts only: the choices on the page now. At the start (`first`) they are set without an event: nothing was drawn
 * before. Every later call tells each listener. A listener that throws is logged and the others still run.
 */
export function publishLook(next: LookChoices, first = false): void {
  const prev = current;
  current = next;
  if (first || !prev) {
    return;
  }
  for (const fn of [...listeners]) {
    // An earlier listener may have unmounted this part during the same change.
    if (!listeners.has(fn)) continue;
    try {
      fn(prev, next);
    } catch (err) {
      console.error("[look] a listener of the look's change failed", err);
    }
  }
}

/** Tests only: back to no look and no listener. */
export function resetLookPartsForTest(): void {
  current = null;
  listeners.clear();
}
