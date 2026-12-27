// Look part projectTabs (2026-12-22, from Zen's page, INVENTORY row 4): projects open as tabs. A project pressed in the
// list (projects.ts, slot `projectOpen`):
// - that already has a tab (an area of the same name) goes to it, and nothing else opens (her 19 Dec change);
// - pressed while a "New tab" is on screen (look-part-new-tab-no-name.ts) gives that tab its name and icon;
// - pressed anywhere else opens a tab of its own.
// In the last two cases the page then goes on as always and opens the project's chat, now in that tab. Several chats of
// one project can live in its tab. With the area tabs off, the page does as it always did.
import { type Dispose, lookApp, lookSlots } from "./look-integrations.js";
import { isUnnamedNewTab } from "./look-part-new-tab-no-name.js";
import { lookPart } from "./look-parts.js";
import { type Project, projectEmoji } from "./projects-settings.js";

/** How long to wait for the page to show a tab it is still sliding to (app.ts showAreaRoot: 150 ms). */
const WAIT_STEP_MS = 50;
const WAIT_STEPS = 20;

/** A project whose row is pressed again by this module: the page then opens its chat as usual. */
let passing: string | null = null;

function rowButton(name: string): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>("#projects-list .project-open")].find(
      (b) => b.title === name,
    ) ?? null
  );
}

export function openProjectTab(project: Project): true | undefined {
  const app = lookApp();
  if (!app || !app.areaMode()) {
    return undefined;
  }
  if (passing === project.name) {
    passing = null;
    return undefined;
  }
  const areas = app.areas();
  const same = areas.find((a) => a.name === project.name);
  if (same) {
    if (same.id !== app.activeArea()) {
      app.openArea(same.id);
    }
    return true;
  }
  const icon = projectEmoji(project);
  const active = areas.find((a) => a.id === app.activeArea());
  let id: string;
  if (active && isUnnamedNewTab(active)) {
    app.renameArea(active.id, { name: project.name, icon });
    id = active.id;
  } else {
    id = app.addArea({ name: project.name, icon });
  }
  if (app.activeArea() === id) {
    return undefined;
  }
  // The page is still leaving a ticket for the new tab (a 150 ms slide): the chat would land in the tab being left.
  // Press the row again once the tab is on screen; that press passes straight through to the page. projects.ts asks
  // the slot inside the click, so the pass is used or dropped by the time click() returns (review finding 5). The wait
  // stops when the part goes off (amendment 4).
  let steps = 0;
  const wait = () => {
    if (!lookPart("projectTabs")) {
      return;
    }
    if (app.activeArea() === id) {
      const button = rowButton(project.name);
      if (button) {
        passing = project.name;
        try {
          button.click();
        } finally {
          passing = null;
        }
      }
    } else if (++steps < WAIT_STEPS) {
      window.setTimeout(wait, WAIT_STEP_MS);
    } else {
      console.warn(`[look] projectTabs: the tab of ${project.name} never came on screen`);
    }
  };
  window.setTimeout(wait, WAIT_STEP_MS);
  return true;
}

export function registerProjectTabs(): Dispose {
  return lookSlots.projectOpen.register("projectTabs", ({ project }) => openProjectTab(project));
}
