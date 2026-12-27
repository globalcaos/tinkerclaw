// Look part newTabNoName (2026-12-22, from Zen's page, INVENTORY row 3): "+" opens a new tab at once, named "New tab"
// in the reader's language, without asking for a name. The tab's right-click menu renames it (app.ts
// openAreaContextMenu, "Rename…"), as for every area tab. The page makes it the same way as a named "+" (the facade's
// addArea is app.ts createMegaChatFromTabBar without the name box), and brings it into view (row 5).
import { type Dispose, lookApp, lookSlots } from "./look-integrations.js";
import { lookPart } from "./look-parts.js";
import { lookText } from "./look-settings.js";
import { UI_LANGS } from "./ui-lang-packs.js";

/** The name of a tab made by "+" with this part on; Spanish in look-settings.ts SPANISH. */
export const NEW_TAB_NAME = "New tab";

/** The ids of the tabs "+" made here in this page load. */
const made = new Set<string>();

/** Is this the name a tab gets from "+" here, in any loaded language? */
export function isNewTabName(name: string): boolean {
  return name === NEW_TAB_NAME || UI_LANGS.some((l) => name === lookText(l.code, NEW_TAB_NAME));
}

/**
 * Is this a tab "+" made here that nobody has named yet? (look-part-project-tabs.ts, review finding 7) Known by its id
 * when this part made it in this page load. After a reload only its name is left, and that counts only while the part
 * is on, so with the part off a tab the reader named "New tab" on purpose is never taken over.
 */
export function isUnnamedNewTab(area: { id: string; name: string }): boolean {
  return isNewTabName(area.name) && (made.has(area.id) || lookPart("newTabNoName"));
}

export function registerNewTabNoName(): Dispose {
  return lookSlots.newTab.register("newTabNoName", () => {
    const app = lookApp();
    if (!app) {
      return undefined;
    }
    made.add(app.addArea({ name: app.text(NEW_TAB_NAME) }));
    return true;
  });
}
