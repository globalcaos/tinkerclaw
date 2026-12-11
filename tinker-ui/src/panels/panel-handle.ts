// FORK 2026-12-05 (mega-chat v2, bible §5.88; tinker-ui.md "Panel handles"): each panel the top bar
// used to show or hide (side panel, timeline, exec panel) opens and closes from a small handle on its
// own rim, the edge that faces the chat.
//
// The handle is a sibling of its panel, not a child: a panel clips what it holds, and a closed panel
// is off screen while its handle must stay in view. The host is the #app grid; base.css places each
// handle on its panel's grid area by id, so the handle rides the same transition as the panel.
// The state lives with the caller (it already persists it through ui-state.ts); this module only
// draws it and asks for the change.

/** The panel rim the handle sits on: the one that faces the chat. */
export type RimEdge = "left" | "right" | "top";

export interface PanelHandleOptions {
  /** Element id of the handle; base.css places the handle by it. */
  id: string;
  /** The panel's name: the tooltip and the accessible name. */
  name: string;
  edge: RimEdge;
  /** Id of the panel element, for aria-controls. */
  controls?: string;
  isOpen(): boolean;
  setOpen(open: boolean): void;
}

export interface PanelHandle {
  readonly el: HTMLButtonElement;
  /** Draws the state again; call it when something other than the handle opened or closed the panel. */
  sync(): void;
}

const CHEVRON =
  '<svg class="rim-chevron" viewBox="0 0 8 12" aria-hidden="true" focusable="false"><path d="M2 1.5 6.5 6 2 10.5"/></svg>';

/** Mounts a handle for one panel in `host`. A native button, so Tab reaches it and Enter or Space toggles it. */
export function mountPanelHandle(host: HTMLElement, opts: PanelHandleOptions): PanelHandle {
  const el = host.ownerDocument.createElement("button");
  el.type = "button";
  el.id = opts.id;
  el.className = `rim-handle rim-handle--${opts.edge}`;
  el.dataset.hint = opts.name;
  el.setAttribute("aria-label", opts.name);
  if (opts.controls) {
    el.setAttribute("aria-controls", opts.controls);
  }
  el.innerHTML = CHEVRON;

  const sync = (): void => {
    const open = opts.isOpen();
    el.setAttribute("aria-expanded", String(open));
    // The chevron turns to point where the panel will go on the next press.
    el.classList.toggle("rim-handle--closed", !open);
  };
  el.addEventListener("click", () => {
    opts.setOpen(!opts.isOpen());
    sync();
  });
  sync();
  host.appendChild(el);
  return { el, sync };
}
