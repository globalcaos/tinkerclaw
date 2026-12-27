import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest } from "./look-integrations.js";
import { TOP_RIGHT_IDS, registerTopRight } from "./look-part-top-right.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";
import { mountSettingsButton } from "./settings-button.js";
import { mountStatusLights } from "./status-lights.js";
import { closeTopbarCard } from "./topbar-card.js";

// Look part topRight (rows 6-8, from Zen's page): the ring, the lamp, the fortune and ⚙ go to the top bar with a
// "Right panel" button; off puts every node back where it was. The ring and the lamp go as #status-lights, one node
// (review finding 6), which phone-mode.ts also moves.

const src = [
  process.cwd(),
  join(process.cwd(), "tinker-ui", "src"),
  import.meta.dirname ?? "",
].find((p) => p && existsSync(join(p, "look-part-a.ts")))!;
/** The CSS `order` lane A gives a toolbox child by id (0 when none). */
const cssOrder = (() => {
  const css = readFileSync(join(src, "styles", "look-part-a.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const order = new Map<string, number>();
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const value = /(?:^|;)\s*order:\s*(-?\d+)/.exec(body)?.[1];
    if (value === undefined) {
      continue;
    }
    for (const sel of selectors.split(",")) {
      const id = /^body\.look-part-top-right \.toolbox #([\w-]+)$/.exec(sel.trim())?.[1];
      if (id) {
        order.set(id, Number(value));
      }
    }
  }
  return (id: string) => order.get(id) ?? 0;
})();

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
}

let sideOpen = true;
const setOpen = vi.fn((open: boolean) => {
  sideOpen = open;
});
const app = {
  text: (s: string) => lookText(now.lang === "es" ? "es" : "en", s),
  panel: () => ({ isOpen: () => sideOpen, setOpen }),
} as unknown as LookApp;

const PAGE = `<div class="topbar"><div class="topbar-controls"><div class="toolbox"><span id="tb-voice-ctl"></span></div><span id="amy-dot-host"></span></div></div>
<nav class="sidebar"><button data-tab="chat"></button><div class="nav-foot" id="nav-foot"><button id="nav-fortune">🥠</button></div></nav>
<div class="status-lights" id="status-lights"><span class="gw-lamp" id="gw-lamp"></span><span class="jev-ring-slot" id="jev-ring-slot"></span><span id="status-say" hidden></span></div>`;

let original = "";
beforeEach(() => {
  document.body.className = "";
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  publishLook(now, true);
  sideOpen = true;
  setOpen.mockClear();
  document.body.innerHTML = PAGE;
  // The real ⚙, so a press opens or closes its real card.
  mountSettingsButton(document.getElementById("nav-foot")!, {
    text: (s) => s,
    openConfig: () => {},
  });
  original = document.body.innerHTML;
  registerTopRight();
  lookSlots.topRight.ready({ app, host: document.querySelector<HTMLElement>(".topbar")! });
});
afterEach(() => {
  document.body.className = "";
  closeTopbarCard();
  resetLookPartsForTest();
  resetLookSlotsForTest();
  vi.restoreAllMocks();
});

/** A box at x, y of this width and height, as getBoundingClientRect gives it. */
function rect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    width,
    height,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    toJSON: () => ({}),
  };
}

const toolboxIds = () => [...document.querySelector(".toolbox")!.children].map((el) => el.id);
/** The toolbox as it shows on screen: flex children sorted by their CSS order (a stable sort keeps the DOM order). */
const shownIds = () => toolboxIds().sort((a, b) => cssOrder(a) - cssOrder(b));
const lights = () => document.getElementById("status-lights")!;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** What phone-mode.ts does with the toolbox block and the lights when the phone layout comes and goes. */
function phoneLayout() {
  // phone-mode.ts retains this node while its drawer is detached from the document.
  const statusLights = lights();
  const drawer = document.createElement("div");
  drawer.className = "phone-drawer-tools";
  type Home = { parent: Node; next: Node | null };
  let toolsHome: Home | null = null;
  let lightsHome: Home | null = null;
  return {
    on() {
      const controls = document.querySelector<HTMLElement>(".topbar-controls")!;
      document.body.classList.add("phone");
      toolsHome = { parent: controls.parentNode!, next: controls.nextSibling };
      document.querySelector("nav")!.append(drawer);
      drawer.append(controls);
      lightsHome = { parent: statusLights.parentNode!, next: statusLights.nextSibling };
      drawer.append(statusLights);
    },
    off() {
      const controls = document.querySelector<HTMLElement>(".topbar-controls")!;
      document.body.classList.remove("phone");
      toolsHome!.parent.insertBefore(controls, toolsHome!.next);
      drawer.remove();
      lightsHome!.parent.insertBefore(statusLights, lightsHome!.next);
    },
  };
}
const card = () => document.getElementById("settings-menu");

describe("look part topRight", () => {
  it("does nothing while off", () => {
    expect(document.body.innerHTML).toBe(original);
    expect(lookSlots.topRight.mounted()).toEqual([]);
  });

  it("moves ring, lamp, fortune and ⚙ into the toolbox, shown in her order, then the Right panel button", () => {
    setParts({ topRight: true });
    // The lights are the toolbox's last child (phone-mode puts them back before the sibling they had) ...
    expect(toolboxIds()).toEqual([
      "tb-voice-ctl",
      "nav-fortune",
      "nav-settings",
      "look-top-side",
      "status-lights",
    ]);
    // ... and CSS order shows them before the fortune; inside them the ring comes before the lamp.
    expect(shownIds()).toEqual(["tb-voice-ctl", ...TOP_RIGHT_IDS, "look-top-side"]);
    expect(cssOrder("jev-ring-slot")).toBeLessThan(cssOrder("gw-lamp"));
    // The ring, the lamp and the status line stay inside the lights; the guard's dot stays where it is.
    for (const id of ["gw-lamp", "jev-ring-slot", "status-say"]) {
      expect(document.getElementById(id)!.parentElement!.id).toBe("status-lights");
    }
    expect(document.getElementById("amy-dot-host")!.parentElement!.className).toBe(
      "topbar-controls",
    );
  });

  it("ON -> OFF -> ON: off gives back the exact page, and each press is one answer", () => {
    setParts({ topRight: true });
    setParts({});
    expect(document.body.innerHTML).toBe(original);
    expect(document.getElementById("look-top-side")).toBeNull();

    setParts({ topRight: true });
    const gear = document.getElementById("nav-settings")!;
    gear.click();
    expect(card()).not.toBeNull(); // one toggle: open
    gear.click();
    expect(card()).toBeNull(); // the second press closes it
    document.getElementById("look-top-side")!.click();
    expect(setOpen).toHaveBeenCalledTimes(1);
    expect(setOpen).toHaveBeenLastCalledWith(false);
    document.getElementById("look-top-side")!.click();
    expect(setOpen).toHaveBeenCalledTimes(2);
    expect(setOpen).toHaveBeenLastCalledWith(true);

    setParts({});
    expect(document.body.innerHTML).toBe(original);
  });

  it("opens the ⚙ card under the gear in the top bar (row 8)", () => {
    setParts({ topRight: true });
    const gear = document.getElementById("nav-settings")!;
    vi.spyOn(gear, "getBoundingClientRect").mockReturnValue(rect(960, 10, 36, 30));
    // jsdom lays nothing out: a 300 px card, so "right edges level" is really checked (review finding 8).
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300);
    gear.click();
    expect(card()!.style.top).toBe("48px");
    // The gear's right edge is at 996 px: the card's left is 996 - 300 (jsdom's window is 1024 px wide).
    expect(window.innerWidth).toBeGreaterThanOrEqual(1004);
    expect(card()!.style.left).toBe("696px");
  });

  it("keeps the card beside the column while off (develop's placement)", () => {
    const gear = document.getElementById("nav-settings")!;
    vi.spyOn(gear, "getBoundingClientRect").mockReturnValue(rect(6, 600, 36, 36));
    vi.spyOn(gear.closest("nav")!, "getBoundingClientRect").mockReturnValue(rect(0, 0, 48, 700));
    gear.click();
    expect(card()!.style.left).toBe("56px");
    expect(card()!.style.maxHeight).toBe("");
  });

  it("moves what exists and leaves a node alone when its place was drawn again", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    document.getElementById("nav-fortune")!.remove();
    setParts({ topRight: true });
    expect(toolboxIds()).toEqual([
      "tb-voice-ctl",
      "nav-settings",
      "look-top-side",
      "status-lights",
    ]);
    // The corner was drawn again: the lights' mark is gone (the ⚙'s mark in the column stays).
    for (const node of [...document.body.childNodes]) {
      if (node.nodeType === Node.COMMENT_NODE) {
        node.remove();
      }
    }
    setParts({});
    expect(lights().parentElement!.className).toBe("toolbox");
    expect(document.getElementById("nav-settings")!.parentElement!.id).toBe("nav-foot");
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("works on a phone load: the toolbox and the lights sit in the left drawer, the top bar later", async () => {
    // phone-mode.ts runs before the slot is ready: .topbar-controls, toolbox inside, and the lights are in the drawer.
    resetLookSlotsForTest();
    const phoneMode = phoneLayout();
    phoneMode.on();
    registerTopRight();
    lookSlots.topRight.ready({ app, host: document.querySelector<HTMLElement>(".topbar")! });
    setParts({ topRight: true });
    expect(lookSlots.topRight.mounted()).toEqual(["topRight"]);
    // The phone keeps the lights where phone-mode put them; fortune and ⚙ join the toolbox.
    expect(lights().parentElement!.className).toBe("phone-drawer-tools");
    expect(toolboxIds()).toEqual(["tb-voice-ctl", "nav-fortune", "nav-settings", "look-top-side"]);
    // The window turns wide: phone-mode puts the block back in the top bar and the lights in their corner; the part
    // takes the lights into the toolbox.
    phoneMode.off();
    await flush();
    expect(shownIds()).toEqual(["tb-voice-ctl", ...TOP_RIGHT_IDS, "look-top-side"]);
    setParts({});
    expect(document.body.innerHTML).toBe(original);
  });

  it("leaves the lights to phone-mode in the phone layout, and off there sends them home when it ends", async () => {
    const phoneMode = phoneLayout();
    setParts({ topRight: true });
    phoneMode.on();
    await flush();
    expect(lights().parentElement!.className).toBe("phone-drawer-tools");
    phoneMode.off(); // phone-mode hands them back to the toolbox, where it found them
    await flush();
    expect(shownIds()).toEqual(["tb-voice-ctl", ...TOP_RIGHT_IDS, "look-top-side"]);

    phoneMode.on();
    await flush();
    setParts({}); // off in the phone layout: fortune and ⚙ go home now, the lights stay in the drawer
    expect(lights().parentElement!.className).toBe("phone-drawer-tools");
    phoneMode.off(); // phone-mode puts them back in the toolbox; the part's leftover watch takes them home
    await flush();
    expect(document.body.innerHTML).toBe(original);
  });

  it("a tap on the lamp still shows its sentence on the phone with the part on", async () => {
    mountStatusLights(lights()); // the real lights, with their tap listener
    original = document.body.innerHTML;
    setParts({ topRight: true });
    const phoneMode = phoneLayout();
    phoneMode.on();
    await flush();
    const say = document.getElementById("status-say")!;
    document.getElementById("gw-lamp")!.click();
    expect(say.hidden).toBe(false);
    expect(say.textContent).toBe(document.getElementById("gw-lamp")!.dataset.hint);
    say.hidden = true; // as after its 3 s
    say.textContent = "";
    phoneMode.off();
    await flush();
    setParts({});
    expect(document.body.innerHTML).toBe(original);
  });

  it("says Right panel again when the reader changes language while it is on", () => {
    setParts({ topRight: true });
    const side = () => document.getElementById("look-top-side")!;
    expect(side().getAttribute("aria-label")).toBe("Right panel");
    now = { ...now, lang: "es" };
    publishLook(now, false);
    expect(side().getAttribute("aria-label")).toBe("Panel derecho");
    expect(side().dataset.hint).toBe("Panel derecho");
  });
});
