// The ⚙ at the foot of the left column: the options a reader changes often, and the way to every page the column no
// longer shows.
// 2026-12-05 (mega-chat v2, bible §5.88): the top bar's ⚙ and the column's Config button became this one button. Its
// card kept the look's choices and "All settings…", and gained the voice and fractal switches (the 🔊 and 🌿 of the top
// bar). Its "More pages" list went back to the column on 2026-12-13: the pages stand there as icons again.
import { refillTopbarCard, toggleTopbarCard } from "./topbar-card.js";

/** An on/off of the card, drawn as a labelled switch that shows its state. */
export type SettingsSwitch = {
  id: string;
  icon: string;
  /** In English; the card puts it in the page's language. */
  label: string;
  on: () => boolean;
  /** A promise that answers false when the change could not be kept. */
  set: (on: boolean) => void | Promise<boolean>;
  /**
   * 2026-12-24: a row with choices (the language) shows its value by name and opens the list under it on a press,
   * instead of switching on and off. The labels are shown as written (each language by its own name).
   */
  choices?: readonly { value: string; label: string }[];
  value?: () => string;
  pick?: (value: string) => void | Promise<boolean>;
};

const GEAR_ICON =
  '<svg viewBox="0 0 24 24" style="stroke:#a1a1aa" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>';

/** How long a switch shows that its change was not kept. */
const ERROR_MS = 5000;

/** Draws the switches of the open card again; a no-op while none is open. */
let redrawSwitches: (() => void) | null = null;

/** Writes the ⚙ button's own words again, in the page's language now. */
let redrawButton: (() => void) | null = null;

/** For a state that changed outside the card (the voice's first answer from the gateway, say, or the language). */
export function refreshSettingsSwitches(): void {
  redrawButton?.();
  redrawSwitches?.();
}

/** After the language changed: the button's words and every row of an open card (look, switches, groups). */
export function refreshSettingsLanguage(): void {
  redrawButton?.();
  refillTopbarCard("settings-menu");
}

export function mountSettingsButton(
  column: HTMLElement,
  page: {
    text: (english: string) => string;
    /** The look's own choices; none on an install that switched the look off. */
    fillLook?: (card: HTMLElement) => void;
    switches?: readonly SettingsSwitch[];
    /** FORK 2026-12-22: groups with their own heading, one per feature (the Jarvis figure first), drawn after the
     *  switches. Each fills its own element; the look's choices stay in fillLook. */
    groups?: readonly ((group: HTMLElement) => void)[];
    openConfig: () => void;
  },
): void {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "nav-settings";
  button.className = "nav-btn nav-card-btn";
  redrawButton = () => {
    button.dataset.hint = page.text("Settings");
    button.setAttribute("aria-label", page.text("Settings"));
  };
  redrawButton();
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = GEAR_ICON;
  const fillCard = (card: HTMLElement) => {
    card.setAttribute("role", "menu");
    if (page.fillLook) {
      page.fillLook(card);
      card.append(document.createElement("hr"));
    }
    if (page.switches?.length) {
      fillSwitches(card, page.switches, page.text);
      card.append(document.createElement("hr"));
    }
    for (const fill of page.groups ?? []) {
      const group = document.createElement("div");
      group.className = "settings-group";
      fill(group);
      card.append(group, document.createElement("hr"));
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
    if (document.body.classList.contains("phone")) {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "settings-close";
      close.setAttribute("role", "menuitem");
      close.textContent = page.text("Close");
      close.addEventListener("click", toggle);
      card.append(close);
    }
  };
  const toggle = () => toggleTopbarCard(button, "settings-menu", fillCard);
  button.addEventListener("click", toggle);
  column.append(button);
}

/**
 * One switch row of the card: icon, label and the on/off word (2026-12-22: also the look's parts, look.ts). `draw`
 * shows its state again; a press draws it at once and again when the change was kept or refused.
 */
export function settingsSwitchRow(
  sw: SettingsSwitch,
  text: (english: string) => string,
  /** What a press draws again; the row alone when left out. */
  redraw?: () => void,
): { row: HTMLButtonElement; draw: () => void; list?: HTMLElement } {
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
  const word = state.lastElementChild!;
  const showDone = (done: void | Promise<boolean>, draw: () => void) => {
    (redraw ?? draw)();
    void done?.then((kept) => {
      (redraw ?? draw)();
      if (!kept) {
        row.classList.add("settings-switch-error");
        setTimeout(() => row.classList.remove("settings-switch-error"), ERROR_MS);
      }
    });
  };
  const { choices, value, pick } = sw;
  if (choices && value && pick) {
    // The list opens under the row, inside the same card; one press on a name picks it and folds the list.
    row.setAttribute("role", "menuitem");
    row.setAttribute("aria-controls", sw.id + "-choices");
    state.removeAttribute("aria-hidden");
    row.setAttribute("aria-expanded", "false");
    word.setAttribute("data-no-translate", "");
    const list = document.createElement("div");
    list.className = "settings-choices";
    list.id = sw.id + "-choices";
    list.setAttribute("aria-labelledby", sw.id);
    list.setAttribute("role", "group");
    list.setAttribute("data-no-translate", "");
    list.hidden = true;
    for (const c of choices) {
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = "settings-choice";
      opt.dataset.value = c.value;
      opt.setAttribute("role", "menuitemradio");
      opt.textContent = c.label;
      opt.addEventListener("click", (ev) => {
        ev.stopPropagation();
        list.hidden = true;
        row.setAttribute("aria-expanded", "false");
        row.focus({ preventScroll: true });
        showDone(pick(c.value), draw);
      });
      list.append(opt);
    }
    const draw = () => {
      const now = value();
      word.textContent = choices.find((c) => c.value === now)?.label ?? now;
      for (const opt of list.children) {
        opt.setAttribute("aria-checked", String((opt as HTMLElement).dataset.value === now));
      }
    };
    row.addEventListener("click", () => {
      list.hidden = !list.hidden;
      row.setAttribute("aria-expanded", String(!list.hidden));
    });
    draw();
    return { row, draw, list };
  }
  const draw = () => {
    const on = sw.on();
    row.setAttribute("aria-checked", String(on));
    word.textContent = text(on ? "on" : "off");
  };
  row.addEventListener("click", () => showDone(sw.set(!sw.on()), draw));
  draw();
  return { row, draw };
}

function fillSwitches(
  card: HTMLElement,
  switches: readonly SettingsSwitch[],
  text: (english: string) => string,
): void {
  const rows = switches.map((sw) => {
    const made = settingsSwitchRow(sw, text, () => draw());
    card.append(made.row);
    if (made.list) card.append(made.list);
    return { ...made, sw };
  });
  const draw = () => rows.forEach((r) => r.draw());
  draw();
  redrawSwitches = () => {
    if (rows[0].row.isConnected) {
      for (const { row, sw } of rows) {
        row.querySelector(".settings-switch-label")!.textContent = text(sw.label);
      }
      draw();
    }
  };
}
