// Look part noTicketRail (2026-12-22, from Zen's page, INVENTORY row 30): no ticket handle on the right edge, and the
// Workers rail shut while the part is on. app.ts asks ticketsRailOpenNow(), which reads the look's rail while the part
// is on, so tk-open, the ticket head's controls and the helper rows all follow it (opus review 2, finding 1); the rail
// stays one press away in the ⚙ card ("Show the Workers rail"), so nothing the reader relies on is lost.
//
// Owner rule (review D #1, 2026-12-23): the part never presses the rail's handle and never writes a flag. The handle's
// press saves `topbar:tickets`, which the server mirrors to every browser, so a part that pressed it would leave the
// reader's rail shut on a page with every part off. The card's row only toggles `body.look-rail-shown`, a class of this
// page that nothing stores; switching the part off drops it, and the rail is the reader's own open or shut state again.
// The phone has its own drawer for the rail and is left alone.
import { type Dispose, type LookMountCtx, lookApp, lookSlots } from "./look-integrations.js";

/** On <body> while the reader looks at the rail from the ⚙ card. Never stored. */
export const RAIL_SHOWN_CLASS = "look-rail-shown";

const grid = (doc: Document) => doc.getElementById("app");
/** The rail exists on this page now: area mode on a computer (app.ts placeTicketsRail sets tk-on). */
const railOn = (doc: Document) => grid(doc)?.classList.contains("tk-on") === true;
const shown = (doc: Document) => doc.body.classList.contains(RAIL_SHOWN_CLASS);

export function mountNoTicketRail({ host }: LookMountCtx): Dispose {
  const doc = host.ownerDocument;
  // app.ts's onLookChange listener redraws the rail on OFF; it reads the reader's own state then, class or not.
  return () => doc.body.classList.remove(RAIL_SHOWN_CLASS);
}

/** The ⚙ card's row while the part is on and the page has a rail. */
export function railCardItems(doc: Document = document) {
  if (!railOn(doc) || doc.body.classList.contains("phone")) return [];
  const t = (en: string) => lookApp()?.text(en) ?? en;
  return [
    {
      label: t(shown(doc) ? "Hide the Workers rail" : "Show the Workers rail"),
      title: t("The workers of this area, without the handle on the edge"),
      run: () => {
        doc.body.classList.toggle(RAIL_SHOWN_CLASS);
        lookApp()?.refreshRail?.();
      },
    },
  ];
}

export function registerNoTicketRail(): Dispose {
  const offs = [
    lookSlots.rightColumn.register("noTicketRail", mountNoTicketRail),
    lookSlots.card.register("noTicketRail", () => railCardItems()),
  ];
  return () => offs.forEach((off) => off());
}
