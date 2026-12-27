// Where the parts of the look reach into the page (2026-12-22, from Zen's page). app.ts, projects.ts and look.ts call
// each slot at ONE place, marked `// look part`; a part's own module registers on the slot it needs. A slot runs a
// module only while that module's part is on (look-parts.ts lookPart), and a slot nobody registered on does nothing at
// all: the page is then exactly as it ships.
//
// Four kinds of slot:
// - mount: `register(part, ctx => dispose)`. Mounted when the part goes on (or at `ready`), disposed when it goes off.
//   Dispose puts every moved node back, removes its listeners and observers, and cancels what it started.
// - paint: `register(part, arg => void)`. Runs after each paint of the page's own renderer; when the part goes on or
//   off the renderer draws again from scratch (`ready(repaint)`), so off is the renderer's own DOM.
// - decide: `register(part, arg => answer | undefined)`. The page asks at the moment of use; the first module on that
//   answers wins, `undefined` lets the page do as it always did.
// - items: `register(part, arg => LookMenuItem[])`. Rows added to a menu the page draws.
import { type LookPartId, lookPart, onLookChange } from "./look-parts.js";
import type { EegSample, EegTurnEnd } from "./panels/eeg-trace.js";

export type Dispose = () => void;
export type LookMenuItem = { label: string; run: () => void; title?: string };

/** What the page lends a part's module: plain functions, never its inner state. Set once by app.ts. */
export type LookApp = {
  /** The page's own words in the reader's language now. */
  text: (english: string) => string;
  /** The page can translate a label before a part mounts and takes its snapshot. */
  sourceText?: (node: Text) => string;
  /** The credential every /tinker/api/* address asks for. */
  headers: () => Record<string, string>;
  /** Is the area switch on (one tab per area)? */
  areaMode: () => boolean;
  areas: () => ReadonlyArray<{ id: string; name: string; icon: string }>;
  activeArea: () => string;
  openArea: (id: string) => void;
  /** Adds an area with this name (areas.ts addArea), switches areas on and opens it; its id. */
  addArea: (label: { name: string; icon?: string }) => string;
  /** A new name or icon for an area; its mega-chat takes the name too (app.ts renameAreaBox does the same). */
  renameArea: (id: string, change: { name?: string; icon?: string }) => void;
  /** The box's text, and a new text with the cursor at `caret`. */
  draft: () => string;
  setDraft: (text: string, caret?: number) => void;
  /** The left column's views: "chat", "agents", "recipes", … */
  showView: (view: string) => void;
  renderTabs: () => void;
  /** The three panels with a handle on their rim. */
  panel: (name: "exec" | "timeline" | "side") => {
    isOpen: () => boolean;
    setOpen: (open: boolean) => void;
  };
  /** Lane D (activityLine): the EEG record of the chat on screen, a copy; null with no chat open. */
  activity?: () => { samples: EegSample[]; ends: EegTurnEnd[] } | null;
  /** Lane D (noTicketRail): draw the Workers rail, the ticket head and the helper rows again after the look's rail changed. */
  refreshRail?: () => void;
  /** Keep the chat's resize observer on the current text while the columns move. */
  holdChatPlace?: () => void;
};

let app: LookApp | null = null;
export function setLookApp(next: LookApp): void {
  app = next;
}
/** The page's functions; null before app.ts has lent them (and in a test that did not). */
export function lookApp(): LookApp | null {
  return app;
}

type Resettable = { reset: () => void };
const all: Resettable[] = [];

function logged(slot: string, part: LookPartId, run: () => void): void {
  try {
    run();
  } catch (err) {
    console.error(`[look] slot ${slot}, part ${part} failed`, err);
  }
}

/** Calls `fn` whenever one of the parts `parts()` lists goes on or off. Returns the way to stop. */
function onPartsFlip(parts: () => LookPartId[], fn: () => void): () => void {
  return onLookChange((prev, next) => {
    if (parts().some((id) => prev.parts[id] !== next.parts[id])) {
      fn();
    }
  });
}

export type MountSlot<C> = {
  register: (part: LookPartId, mount: (ctx: C) => Dispose | void) => Dispose;
  /** app.ts, once its elements stand. */
  ready: (ctx: C) => void;
  /** The parts mounted now (tests and diagnosis). */
  mounted: () => LookPartId[];
};

function mountSlot<C>(name: string): MountSlot<C> {
  type Entry = { part: LookPartId; mount: (ctx: C) => Dispose | void; dispose: Dispose | null };
  let entries: Entry[] = [];
  let ctx: C | null = null;
  let stop: (() => void) | null = null;
  const off = (e: Entry) => {
    const dispose = e.dispose;
    e.dispose = null;
    if (dispose) {
      logged(name, e.part, dispose);
    }
  };
  const sync = () => {
    for (const e of entries) {
      const want = ctx !== null && lookPart(e.part);
      if (want && !e.dispose) {
        logged(name, e.part, () => {
          const dispose = e.mount(ctx as C);
          e.dispose = typeof dispose === "function" ? dispose : () => {};
        });
      } else if (!want && e.dispose) {
        off(e);
      }
    }
  };
  const slot: MountSlot<C> = {
    register(part, mount) {
      const e: Entry = { part, mount, dispose: null };
      entries.push(e);
      sync();
      return () => {
        entries = entries.filter((x) => x !== e);
        off(e);
      };
    },
    ready(next) {
      ctx = next;
      stop?.();
      stop = onPartsFlip(() => entries.map((e) => e.part), sync);
      sync();
    },
    mounted: () => entries.filter((e) => e.dispose).map((e) => e.part),
  };
  all.push({
    reset() {
      entries.forEach(off);
      entries = [];
      ctx = null;
      stop?.();
      stop = null;
    },
  });
  return slot;
}

/** The part of the paint and decide slots that redraws the page when one of their parts goes on or off. */
function repaintable<F>(name: string) {
  let entries: Array<{ part: LookPartId; fn: F }> = [];
  /** Every renderer that drew with this slot (projects.ts and a part's own list may share one). */
  let repaints: Array<() => void> = [];
  let stop: (() => void) | null = null;
  const redraw = () => {
    for (const repaint of repaints) {
      try {
        repaint();
      } catch (err) {
        console.error(`[look] slot ${name}: the page's redraw failed`, err);
      }
    }
  };
  all.push({
    reset() {
      entries = [];
      repaints = [];
      stop?.();
      stop = null;
    },
  });
  return {
    on: () => entries.filter((e) => lookPart(e.part)),
    register(part: LookPartId, fn: F): Dispose {
      const e = { part, fn };
      entries.push(e);
      if (lookPart(part)) {
        redraw();
      }
      return () => {
        entries = entries.filter((x) => x !== e);
        if (lookPart(part)) {
          redraw();
        }
      };
    },
    /** A renderer of the page, drawn again when a part of this slot goes on or off. Each one is kept, once. */
    ready(fn: () => void): void {
      if (!repaints.includes(fn)) {
        repaints.push(fn);
      }
      stop?.();
      stop = onPartsFlip(() => entries.map((e) => e.part), redraw);
    },
  };
}

export type PaintSlot<A> = {
  register: (part: LookPartId, paint: (arg: A) => void) => Dispose;
  ready: (repaint: () => void) => void;
  /** The page, at the end of each paint. */
  paint: (arg: A) => void;
  /** Is a part of this slot on now? The page may then add what those parts read (row ids), never otherwise. */
  active: () => boolean;
};

function paintSlot<A>(name: string): PaintSlot<A> {
  const r = repaintable<(arg: A) => void>(name);
  return {
    register: r.register,
    ready: r.ready,
    paint(arg) {
      for (const e of r.on()) {
        logged(name, e.part, () => e.fn(arg));
      }
    },
    active: () => r.on().length > 0,
  };
}

export type DecideSlot<A, R> = {
  register: (part: LookPartId, decide: (arg: A) => R | undefined) => Dispose;
  ready: (repaint: () => void) => void;
  /** The page, at the moment of use: the answer of the first module on that has one, else undefined. */
  decide: (arg: A) => R | undefined;
};

function decideSlot<A, R>(name: string): DecideSlot<A, R> {
  const r = repaintable<(arg: A) => R | undefined>(name);
  return {
    register: r.register,
    ready: r.ready,
    decide(arg) {
      for (const e of r.on()) {
        let answer: R | undefined;
        logged(name, e.part, () => {
          answer = e.fn(arg);
        });
        if (answer !== undefined) {
          return answer;
        }
      }
      return undefined;
    },
  };
}

export type ItemsSlot<A> = {
  register: (part: LookPartId, items: (arg: A) => LookMenuItem[]) => Dispose;
  ready: (repaint: () => void) => void;
  items: (arg: A) => LookMenuItem[];
};

function itemsSlot<A>(name: string): ItemsSlot<A> {
  const r = repaintable<(arg: A) => LookMenuItem[]>(name);
  return {
    register: r.register,
    ready: r.ready,
    items(arg) {
      return r.on().flatMap((e) => {
        let out: LookMenuItem[] = [];
        logged(name, e.part, () => {
          out = e.fn(arg);
        });
        return out;
      });
    },
  };
}

/** Rows a slot added to one of the page's context menus, in that menu's own style; a click closes it, then runs. */
export function appendLookMenuItems(
  menu: HTMLElement,
  items: LookMenuItem[],
  close: () => void,
): void {
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "exec-context-item";
    button.dataset.lookItem = "";
    button.textContent = item.label;
    if (item.title) {
      button.title = item.title;
    }
    button.addEventListener("click", (ev) => {
      ev.stopPropagation();
      close();
      item.run();
    });
    menu.append(button);
  }
}

// ── the slots ──

/** A mount slot's context: the page's functions and the element the part works from. */
export type LookMountCtx<H extends Element = HTMLElement> = { app: LookApp; host: H };

export const lookSlots = {
  // Mount slots: app.ts readies them once, after the rim handles stand.
  /** host `.topbar`. Moves #jev-ring-slot, #gw-lamp, #nav-fortune, #nav-settings and #rim-side up there (row 6). */
  topRight: mountSlot<LookMountCtx>("topRight"),
  /** host the left column's `[data-tab="agents"]` button (rows 20, 21). */
  assistantsButton: mountSlot<LookMountCtx>("assistantsButton"),
  /** host the exec panel's handle `#rim-exec` (row 22); app.panel("exec") opens and closes it. */
  controlPanel: mountSlot<LookMountCtx>("controlPanel"),
  /** host `.right-panels` (rows 23, 30). */
  rightColumn: mountSlot<LookMountCtx>("rightColumn"),
  /** host `.right-panels` (row 28). */
  activity: mountSlot<LookMountCtx>("activity"),
  /** host `.chat-input`, the box's row (row 31). The textarea itself is never replaced. */
  composerTools: mountSlot<LookMountCtx>("composerTools"),

  // Paint slots: called at the end of the page's own paint.
  /** renderTabs, both the chat tabs and the area tabs (rows 1, 3, 5, 39). */
  tabStrip: paintSlot<{ bar: HTMLElement; scroll: HTMLElement; areaMode: boolean }>("tabStrip"),
  /** projects.ts, after the list is filled (rows 15, 18, 39). `close` folds the list. */
  projectRow: paintSlot<{
    list: HTMLElement;
    rows: ReadonlyArray<{ el: HTMLElement; project: { name: string; icon: string } }>;
    close: () => void;
    reload: () => void;
  }>("projectRow"),
  /**
   * updateBudgetPanel, after the models panel's paint (rows 23, 25, 26, 27). While a part of it is on, each model row
   * and each picker chip carries `data-look-model` (its model id, `provider/model`; none on Auto). `tokens7d` is the
   * page's own week of tokens per model id, from sessions.usage; empty until that answer arrives.
   */
  modelPanel: paintSlot<{ panel: HTMLElement; tokens7d?: Readonly<Record<string, number>> }>(
    "modelPanel",
  ),

  // Decide slots.
  /** The "+" of the tab bar: true when a module opened the new tab itself (row 3). */
  newTab: decideSlot<{ anchor: HTMLElement }, true>("newTab"),
  /** A project's ⚙ in the list: true when a module showed its own menu (rows 17, 19). */
  projectMenu: decideSlot<
    { project: { name: string; icon: string }; anchor: HTMLElement; openInstructions: () => void },
    true
  >("projectMenu"),
  /** A row of the projects list pressed: true when a module opened or chose the tab itself (row 4). */
  projectOpen: decideSlot<{ project: { name: string; icon: string } }, true>("projectOpen"),
  /** A file link to a PDF in the chat: true when a module showed it (row 29). */
  pdfLinks: decideSlot<{ path: string; link: HTMLElement }, true>("pdfLinks"),
  /**
   * The icon of a project, a tab, an assistant or a row of the ⚙ card, as HTML (row 39). `icon` is the item's own: a
   * project's icon name from its sheet, a tab's emoji (lane E, 2026-12-22).
   */
  iconFor: decideSlot<
    { kind: "project" | "tab" | "assistant" | "card"; name: string; icon?: string },
    string
  >("iconFor"),
  /** The greeting of an empty chat (row 33). */
  welcome: decideSlot<{ greeting: string }, string>("welcome"),

  // Items slots.
  /** Rows added to a tab's right-click menu: an area tab or a chat tab (row 16). */
  tabMenu: itemsSlot<{ kind: "area" | "chat"; id: string; name: string }>("tabMenu"),
  /** Rows added to the ⚙ card, after the look's own (row 22). */
  card: itemsSlot<Record<string, never>>("card"),
};

export type LookSlotName = keyof typeof lookSlots;

/** Tests only: every slot empty and not ready, and no page functions. */
export function resetLookSlotsForTest(): void {
  all.forEach((s) => s.reset());
  app = null;
}
