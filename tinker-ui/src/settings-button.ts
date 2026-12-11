// The ⚙ at the foot of the left column: the options a reader changes often, and the way to every page the column no
// longer shows.
// 2026-12-05 (mega-chat v2, bible §5.88): the top bar's ⚙ and the column's Config button became this one button. Its
// card kept the look's choices and "All settings…", and gained the voice and fractal switches (the 🔊 and 🌿 of the top
// bar) and "More pages": the upstream pages that left the column, each pressed through its own hidden button, so it
// opens exactly as it did.
import { toggleTopbarCard } from "./topbar-card.js";

/** An on/off of the card, drawn as a labelled switch that shows its state. */
export type SettingsSwitch = {
  id: string;
  icon: string;
  /** In English; the card puts it in the page's language. */
  label: string;
  on: () => boolean;
  /** A promise that answers false when the change could not be kept. */
  set: (on: boolean) => void | Promise<boolean>;
};

const GEAR_ICON =
  '<svg viewBox="0 0 24 24" style="stroke:#a1a1aa" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';

/** How long a switch shows that its change was not kept. */
const ERROR_MS = 5000;

/** Draws the switches of the open card again; a no-op while none is open. */
let redrawSwitches: (() => void) | null = null;

/** For a state that changed outside the card (the voice's first answer from the gateway, say). */
export function refreshSettingsSwitches(): void {
  redrawSwitches?.();
}

/**
 * The pages that left the column, as their hidden buttons in `#nav-more` (app.ts), in order. Config is not among them:
 * "All settings…" opens it. Users only while its button shows (multi-user mode).
 */
export function morePages(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("#nav-more .nav-btn[data-tab]")].filter(
    (b) => b.dataset.tab !== "config" && b.style.display !== "none",
  );
}

export function mountSettingsButton(
  column: HTMLElement,
  page: {
    text: (english: string) => string;
    /** The look's own choices; none on an install that switched the look off. */
    fillLook?: (card: HTMLElement) => void;
    switches?: readonly SettingsSwitch[];
    /** The hidden buttons of the pages that left the column, in their order (morePages). */
    pages?: () => HTMLElement[];
    openConfig: () => void;
  },
): void {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "nav-settings";
  button.className = "nav-btn nav-card-btn";
  button.dataset.hint = page.text("Settings");
  button.setAttribute("aria-label", page.text("Settings"));
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = GEAR_ICON;
  const toggle = () =>
    toggleTopbarCard(button, "settings-menu", (card) => {
      card.setAttribute("role", "menu");
      if (page.fillLook) {
        page.fillLook(card);
        card.append(document.createElement("hr"));
      }
      if (page.switches?.length) {
        fillSwitches(card, page.switches, page.text);
        card.append(document.createElement("hr"));
      }
      const pages = page.pages?.() ?? [];
      if (pages.length) {
        fillPages(card, pages, page.text, toggle);
        card.append(document.createElement("hr"));
      }
      const all = document.createElement("button");
      all.type = "button";
      all.setAttribute("role", "menuitem");
      all.textContent = page.text("All settings…");
      all.addEventListener("click", () => {
        toggle();
        page.openConfig();
      });
      card.append(all);
    });
  button.addEventListener("click", toggle);
  column.append(button);
}

function fillSwitches(
  card: HTMLElement,
  switches: readonly SettingsSwitch[],
  text: (english: string) => string,
): void {
  const rows = switches.map((sw) => {
    const row = document.createElement("button");
    row.type = "button";
    row.id = sw.id;
    row.className = "settings-switch";
    row.setAttribute("role", "menuitemcheckbox");
    const icon = document.createElement("span");
    icon.className = "settings-switch-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = sw.icon;
    const label = document.createElement("span");
    label.className = "settings-switch-label";
    label.textContent = text(sw.label);
    const state = document.createElement("span");
    state.className = "settings-switch-state";
    state.setAttribute("aria-hidden", "true");
    state.append(document.createElement("b"), document.createElement("span"));
    row.append(icon, label, state);
    row.addEventListener("click", () => {
      const done = sw.set(!sw.on());
      draw();
      void done?.then((kept) => {
        draw();
        if (!kept) {
          row.classList.add("settings-switch-error");
          setTimeout(() => row.classList.remove("settings-switch-error"), ERROR_MS);
        }
      });
    });
    card.append(row);
    return { row, sw, word: state.lastElementChild! };
  });
  const draw = () => {
    for (const { row, sw, word } of rows) {
      const on = sw.on();
      row.setAttribute("aria-checked", String(on));
      word.textContent = text(on ? "on" : "off");
    }
  };
  draw();
  redrawSwitches = () => {
    if (rows[0].row.isConnected) {
      draw();
    }
  };
}

function fillPages(
  card: HTMLElement,
  pages: readonly HTMLElement[],
  text: (english: string) => string,
  close: () => void,
): void {
  const head = document.createElement("h6");
  head.textContent = text("More pages");
  const grid = document.createElement("div");
  grid.className = "settings-pages";
  for (const target of pages) {
    const hint = target.dataset.hint ?? "";
    const entry = document.createElement("button");
    entry.type = "button";
    entry.setAttribute("role", "menuitem");
    entry.dataset.page = target.dataset.tab ?? "";
    // The Users button's hint also names who is signed in; the entry keeps the page's name and shows the rest on hover.
    entry.title = hint;
    if (target.classList.contains("nav-active")) {
      entry.setAttribute("aria-current", "page");
    }
    const icon = target.querySelector("svg")?.cloneNode(true);
    if (icon) {
      entry.append(icon);
    }
    entry.append(hint.split(" · ")[0]);
    // The page's own button, pressed: the left column's click path opens it, as when the button showed.
    entry.addEventListener("click", () => {
      close();
      target.click();
    });
    grid.append(entry);
  }
  card.append(head, grid);
}
