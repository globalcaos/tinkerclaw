// Look part topRight (2026-12-22, from Zen's page, INVENTORY rows 6-8): the Jev ring, the gateway lamp, the fortune and
// the ⚙ leave the bottom-left corner and the foot of the left column for the top bar's toolbox, in that order, followed
// by a "Right panel" button that opens and closes the right column (its rim handle hides, styles/look-part-a.css). The
// lamp is a matte 10 px dot there (row 7), and the ⚙ card opens under the gear (row 8, topbar-card.ts).
//
// Each moved node leaves a comment in its place and goes back to it on dispose, so the corner and the column are what
// they were, whatever moved around them meanwhile. The nodes themselves move: their own listeners stay theirs, so one
// press is one answer however often the part goes on and off.
//
// The ring and the lamp move together, as #status-lights (review 2026-12-23, finding 6): its tap listener, which shows a
// light's sentence on the phone, only answers for lights inside it, and #status-say goes along. CSS puts the ring before
// the lamp, and the lights before the fortune. phone-mode.ts moves #status-lights itself: into the left drawer while the phone layout is on, and back to
// wherever it was when that layout began. So the part leaves the lights to phone-mode in the phone layout and takes
// them into the toolbox whenever the desktop layout comes back.
import { type Dispose, type LookMountCtx, lookSlots } from "./look-integrations.js";
import { onLookChange } from "./look-parts.js";

/** Left to right on screen, as on her page; #status-lights holds the ring and the lamp, and is last in the DOM. */
export const TOP_RIGHT_IDS = ["status-lights", "nav-fortune", "nav-settings"] as const;

/** Where #status-lights stands on the page as it ships, while the part keeps it in the toolbox. */
let lightsHome: Comment | null = null;
/** Set when the part went off in the phone layout: the lights go home once phone-mode hands them back. */
let homeAfterPhone: MutationObserver | null = null;

const SIDE_ICON =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/></svg>';

export function mountTopRight({ app, host }: LookMountCtx): Dispose {
  const doc = host.ownerDocument;
  // Looked up in the whole page (review 2026-12-23, finding 3): on a phone load phone-mode.ts has already moved
  // .topbar-controls, the toolbox inside, out of the top bar into the left drawer, and moves it back as one block.
  const toolbox = doc.querySelector<HTMLElement>(".topbar-controls .toolbox");
  if (!toolbox) {
    return () => {};
  }
  homeAfterPhone?.disconnect();
  homeAfterPhone = null;
  const moved: Array<{ node: HTMLElement; mark: Comment }> = [];
  const side = doc.createElement("button");

  const lights = doc.getElementById("status-lights");
  const phone = () => doc.body.classList.contains("phone");
  /**
   * Into the toolbox in the desktop layout only; phone-mode places them in the phone layout. Always the toolbox's last
   * child, shown before the fortune by CSS order: phone-mode puts them back before the sibling they had, and none of the
   * part's own nodes may be that sibling, since they leave when the part goes off.
   */
  const placeLights = () => {
    if (!lights || phone() || lights.parentElement === toolbox) {
      return;
    }
    lightsHome?.remove();
    lightsHome = doc.createComment("look part topRight: #status-lights");
    lights.replaceWith(lightsHome);
    toolbox.append(lights);
  };

  for (const id of TOP_RIGHT_IDS.slice(1)) {
    const node = doc.getElementById(id);
    if (!node || node.parentElement === toolbox) {
      continue;
    }
    const mark = doc.createComment(`look part topRight: #${id}`);
    node.replaceWith(mark);
    toolbox.append(node);
    moved.push({ node, mark });
  }

  side.type = "button";
  side.id = "look-top-side";
  side.className = "topbar-icon-btn";
  const name = () => {
    const label = app.text("Right panel");
    side.dataset.hint = label;
    side.setAttribute("aria-label", label);
  };
  name();
  // The reader's language can change while the part is on: the button says it again in the new one.
  const stopName = onLookChange((prev, next) => {
    if (prev.lang !== next.lang) {
      name();
    }
  });
  side.innerHTML = SIDE_ICON;
  const panel = app.panel("side");
  const press = () => panel.setOpen(!panel.isOpen());
  side.addEventListener("click", press);
  toolbox.append(side);
  placeLights();
  const layout = new MutationObserver(placeLights);
  layout.observe(doc.body, { attributes: true, attributeFilter: ["class"] });

  return () => {
    stopName();
    layout.disconnect();
    side.removeEventListener("click", press);
    side.remove();
    for (const { node, mark } of moved.reverse()) {
      if (mark.isConnected) {
        mark.replaceWith(node);
      } else {
        // The place it came from was drawn again meanwhile: the node stays in the toolbox, still working.
        console.warn(`[look] topRight: #${node.id} has no place to go back to`);
      }
    }
    if (lights && lightsHome) {
      if (lights.parentElement === toolbox) {
        lightsGoHome(lights, toolbox);
      } else if (phone()) {
        // phone-mode holds the lights in the drawer and hands them back to the toolbox, where it found them, when the
        // phone layout ends. They go home at that moment; a new mount of the part first cancels this.
        const later = new MutationObserver(() => {
          if (!phone()) {
            later.disconnect();
            homeAfterPhone = null;
            lightsGoHome(lights, toolbox);
          }
        });
        later.observe(doc.body, { attributes: true, attributeFilter: ["class"] });
        homeAfterPhone = later;
      } else {
        // Something else placed them meanwhile: they stay there.
        lightsHome.remove();
        lightsHome = null;
      }
    }
  };
}

/** The lights back from the toolbox to where they were before the part took them. */
function lightsGoHome(lights: HTMLElement, toolbox: HTMLElement): void {
  if (lights.parentElement !== toolbox) {
    lightsHome?.remove();
  } else if (lightsHome?.isConnected) {
    lightsHome.replaceWith(lights);
  } else {
    console.warn("[look] topRight: #status-lights has no place to go back to");
  }
  lightsHome = null;
}

export function registerTopRight(): Dispose {
  return lookSlots.topRight.register("topRight", mountTopRight);
}
