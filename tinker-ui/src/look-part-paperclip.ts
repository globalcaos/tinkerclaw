// The paperclip (look part `paperclip`, 2026-12-22, from Zen's page, INVENTORY row 31). A button right after the
// microphone opens the file picker; the files chosen go to the box exactly as a drop does: the page's own "drop"
// listener on `.chat-input` (app.ts) takes them into the same queue of waiting files. The page lost its paperclip on
// 2026-12-04 (the architect's order), so this part is off unless a reader switches it on (composer-files.test.ts).
import { lookSlots, type Dispose } from "./look-integrations.js";
import { lookChoicesNow, onLookChange } from "./look-parts.js";
import { lookText } from "./look-settings.js";

export const PAPERCLIP_HINT = "Attach files (you can also drag them here)";

/** A paperclip in line, in the colour of the text around it. */
const CLIP_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l8-8"/></svg>';

/**
 * Hands `files` to the box the way a drop does. A plain event that carries the files: the page's listener reads only
 * `dataTransfer.files`, and a DataTransfer cannot be built in every browser.
 */
export function handFilesToBox(box: Element, files: readonly File[]): void {
  if (!files.length) {
    return;
  }
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { files, types: ["Files"] } });
  box.dispatchEvent(drop);
}

export function registerPaperclip(): Dispose {
  return lookSlots.composerTools.register("paperclip", ({ host }) => {
    const pick = document.createElement("input");
    pick.type = "file";
    pick.multiple = true;
    pick.hidden = true;
    pick.id = "look-paperclip-input";
    const button = document.createElement("button");
    button.type = "button";
    button.id = "look-paperclip";
    button.className = "rec-btn look-paperclip";
    button.innerHTML = CLIP_SVG;
    const words = () => {
      const hint = lookText(lookChoicesNow()?.lang ?? "en", PAPERCLIP_HINT);
      button.title = hint;
      button.setAttribute("aria-label", hint);
    };
    words();
    const choose = () => pick.click();
    const chosen = () => {
      handFilesToBox(host, Array.from(pick.files ?? []));
      // The same file can be chosen again at once.
      pick.value = "";
    };
    button.addEventListener("click", choose);
    pick.addEventListener("change", chosen);
    // The microphone first, then the clip (Zen, 2026-12-17: she pressed the clip meaning the microphone).
    const mic = host.querySelector("#rec-btn");
    if (mic) {
      mic.after(button, pick);
    } else {
      host.append(button, pick);
    }
    const stop = onLookChange((prev, next) => {
      if (prev.lang !== next.lang) {
        words();
      }
    });
    return () => {
      stop();
      button.removeEventListener("click", choose);
      pick.removeEventListener("change", chosen);
      button.remove();
      pick.remove();
    };
  });
}

registerPaperclip();
