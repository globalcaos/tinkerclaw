// The ⚙ at the foot of the left column: the options a reader changes often, and the way to every page the column no
// longer shows.
// 2026-12-05 (mega-chat v2, bible §5.88): the top bar's ⚙ and the column's Config button became this one button. Its
// card kept the look's choices and "All settings…", and gained the voice and fractal switches (the 🔊 and 🌿 of the top
// bar). Its "More pages" list went back to the column on 2026-12-13 (the architect): the pages stand there as icons again.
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

export function mountSettingsButton(
  column: HTMLElement,
  page: {
    text: (english: string) => string;
    /** The look's own choices; none on an install that switched the look off. */
    fillLook?: (card: HTMLElement) => void;
    switches?: readonly SettingsSwitch[];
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
