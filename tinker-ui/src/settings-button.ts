// The ⚙ of the top bar: the options a reader changes often, and the way to the full Config view.
import { toggleTopbarCard } from "./topbar-card.js";

export function mountSettingsButton(
  toolbox: HTMLElement,
  page: {
    text: (english: string) => string;
    /** The look's own choices; none on an install that switched the look off. */
    fillLook?: (card: HTMLElement) => void;
    openConfig: () => void;
  },
): void {
  const button = document.createElement("span");
  button.id = "tb-settings";
  button.className = "topbar-icon-btn tb-active";
  button.dataset.hint = page.text("Settings");
  button.textContent = "⚙️";
  const toggle = () =>
    toggleTopbarCard(button, "settings-menu", (card) => {
      card.setAttribute("role", "menu");
      if (page.fillLook) {
        page.fillLook(card);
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
  toolbox.append(button);
}
