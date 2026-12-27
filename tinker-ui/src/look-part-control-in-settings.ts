// Look part controlInSettings (2026-12-22, from Zen's page (Mia), INVENTORY row 22): the control panel (Crons, Today,
// Pulse) loses the handle on its rim (styles/look-part-b.css) and opens and closes from a "Control panel" row of the ⚙
// card. The phone keeps its handle. Off, the card has no such row and the handle is back.
import { lookApp, lookSlots } from "./look-integrations.js";

/** Opens the control panel when it is closed, closes it when it is open. It is the chat's panel: opening brings the chat. */
export function toggleControlPanel(): void {
  const app = lookApp();
  if (!app) {
    return;
  }
  const panel = app.panel("exec");
  const open = !panel.isOpen();
  if (open) {
    app.showView("chat");
  }
  panel.setOpen(open);
}

/** Puts the part on the card's slot; the module does it once when it loads. Returns the way to take it off. */
export function registerControlInSettings(): () => void {
  return lookSlots.card.register("controlInSettings", () => {
    const text = (english: string) => lookApp()?.text(english) ?? english;
    return [
      {
        label: text("Control panel"),
        title: text("Tasks, today and activity"),
        run: toggleControlPanel,
      },
    ];
  });
}

registerControlInSettings();
