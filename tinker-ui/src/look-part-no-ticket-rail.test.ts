import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { RAIL_SHOWN_CLASS, registerNoTicketRail } from "./look-part-no-ticket-rail.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, readLookSetting } from "./look-settings.js";
import { FLAGS_KEY } from "./panels/ui-state.js";

// Look part noTicketRail (row 30, from Zen's page): no handle on the right edge and the Workers rail shut by the
// stylesheet while the part is on; the ⚙ card shows it again by a page class. Owner rule (review D #1): the part never
// presses the rail's handle, so the reader's saved rail choice (`topbar:tickets` in the flags map, mirrored to the
// server) is the same after ON -> OFF as before.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
}

/** Each time the part asks the page to draw the rail again (app.ts updateTicketsRail through refreshRail). */
let refreshes = 0;
const app = { text: (s: string) => s, refreshRail: () => (refreshes += 1) } as unknown as LookApp;
const grid = () => document.getElementById("app")!;
const railOpen = () => grid().classList.contains("tk-open");
const peeking = () => document.body.classList.contains(RAIL_SHOWN_CLASS);
const flags = () => localStorage.getItem(FLAGS_KEY);
/** Each press of the page's handle, as app.ts's own handle does: the rail opens or closes and the choice is saved. */
let presses = 0;

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
  localStorage.setItem(FLAGS_KEY, JSON.stringify({ "topbar:tickets": true, "some:other": false }));
  now = base;
  publishLook(now, true);
  presses = 0;
  refreshes = 0;
  document.body.className = "";
  document.body.innerHTML = `<div id="app" class="tk-on tk-open"><button id="rim-tickets"></button><div class="right-panels"></div></div>`;
  document.getElementById("rim-tickets")!.addEventListener("click", () => {
    presses += 1;
    const open = grid().classList.toggle("tk-open");
    const map = JSON.parse(localStorage.getItem(FLAGS_KEY) ?? "{}");
    map["topbar:tickets"] = open;
    localStorage.setItem(FLAGS_KEY, JSON.stringify(map));
  });
  setLookApp(app);
  registerNoTicketRail();
  lookSlots.rightColumn.ready({ app, host: document.querySelector<HTMLElement>(".right-panels")! });
});
afterEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
});

describe("look part noTicketRail", () => {
  it("does nothing while off, and the card has no row for it", () => {
    expect(presses).toBe(0);
    expect(lookSlots.card.items({})).toEqual([]);
  });

  it("ON -> OFF -> ON never presses the handle and leaves topbar:tickets in the flags map as it was", () => {
    const before = flags();
    setParts({ noTicketRail: true });
    expect(presses).toBe(0);
    expect(railOpen()).toBe(true); // the reader's own tk-open is untouched by the part (app.ts decides tk-open)
    setParts({});
    expect(presses).toBe(0);
    expect(railOpen()).toBe(true);
    expect(flags()).toBe(before);
    expect(JSON.parse(flags()!)["topbar:tickets"]).toBe(true);
    setParts({ noTicketRail: true });
    expect(presses).toBe(0);
    expect(flags()).toBe(before);
  });

  it("leaves a closed rail closed both ways", () => {
    grid().classList.remove("tk-open");
    setParts({ noTicketRail: true });
    setParts({});
    expect(presses).toBe(0);
    expect(railOpen()).toBe(false);
  });

  it("the ⚙ card shows and hides the rail by a page class, with no press and no saved flag", () => {
    const before = flags();
    setParts({ noTicketRail: true });
    const [show] = lookSlots.card.items({});
    expect(show.label).toBe("Show the Workers rail");
    show.run();
    expect(peeking()).toBe(true);
    const [hide] = lookSlots.card.items({});
    expect(hide.label).toBe("Hide the Workers rail");
    hide.run();
    expect(peeking()).toBe(false);
    expect(presses).toBe(0);
    expect(flags()).toBe(before);
  });

  it("asks the page to draw the rail again on each card toggle, so the ticket head follows the look", () => {
    const before = flags();
    setParts({ noTicketRail: true });
    expect(refreshes).toBe(0);
    lookSlots.card.items({})[0].run();
    expect(refreshes).toBe(1);
    lookSlots.card.items({})[0].run();
    expect(refreshes).toBe(2);
    setParts({});
    expect(refreshes).toBe(2); // OFF is redrawn by app.ts's own onLookChange listener, not by the part
    expect(presses).toBe(0);
    expect(flags()).toBe(before);
  });

  it("switching the part off drops the card's page class", () => {
    setParts({ noTicketRail: true });
    lookSlots.card.items({})[0].run();
    expect(peeking()).toBe(true);
    setParts({});
    expect(peeking()).toBe(false);
    expect(railOpen()).toBe(true);
    expect(presses).toBe(0);
  });

  it("has no card row on a page without the rail (areas off)", () => {
    grid().className = "";
    setParts({ noTicketRail: true });
    expect(lookSlots.card.items({})).toEqual([]);
    expect(presses).toBe(0);
  });

  it("leaves the phone's drawer alone", () => {
    document.body.classList.add("phone");
    setParts({ noTicketRail: true });
    setParts({});
    expect(presses).toBe(0);
    expect(lookSlots.card.items({})).toEqual([]);
  });

  it("puts the card's words in the reader's language", () => {
    setLookApp({
      text: (s: string) => (s === "Show the Workers rail" ? "Mostrar los tickets" : s),
    } as unknown as LookApp);
    setParts({ noTicketRail: true });
    expect(lookSlots.card.items({})[0].label).toBe("Mostrar los tickets");
  });
  it("app.ts asks the look's rail in all four places that decide whether the rail is on screen", () => {
    const app = readFileSync(path.join(__dirname, "app.ts"), "utf8");
    expect(app).toContain(
      'if (!lookPart("noTicketRail") || ticketsRailPlace === "phone") return ticketsRailOpen;',
    );
    expect(app).toContain(
      'app.classList.toggle("tk-open", (place === "column" || place === "over") && ticketsRailOpenNow());',
    );
    expect(app).toContain(
      'const visible = ticketsRailPlace === "phone" ? ticketsDrawerShown() : ticketsRailOpenNow();',
    );
    expect(
      app.match(
        /\(ticketsRailPlace === "column" \|\| ticketsRailPlace === "over"\) && ticketsRailOpenNow\(\);/g,
      ),
    ).toHaveLength(2);
    // The helper strip shows the rail by look under the part, never through the saved flag.
    expect(app).toContain('document.body.classList.add("look-rail-shown");');
  });
});
