// A small card beside a button of the left column (the fortune, the settings). One at a time; a click elsewhere,
// Escape or a second press of its button closes it. Nothing is listened to until the first card opens.
// 2026-12-05 (mega-chat v2, bible §5.88): both buttons moved from the top bar to the foot of the left column, so the
// card opens to the right of the column with its bottom edge level with the button's, instead of under the top bar.

let open: {
  card: HTMLElement;
  button: HTMLElement;
  fill: (card: HTMLElement) => void;
  place: () => void;
} | null = null;
let listening = false;

export function closeTopbarCard(): void {
  open?.button.setAttribute("aria-expanded", "false");
  open?.card.remove();
  open = null;
}

/**
 * The open card with this id drawn again where it stands (2026-12-22: the reader switched the page's language while the
 * ⚙ card was open). Nothing when another card, or none, is open.
 */
export function refillTopbarCard(id: string): void {
  if (open?.card.id !== id) {
    return;
  }
  const { card, fill, place } = open;
  // 2026-12-23 (review of lane E, finding 1): the reader pressed a button inside an open fold. The card drawn anew keeps
  // the folds that were open, the focus and its own scroll, and stands again where its new height puts it.
  const folds = new Set(
    [...card.querySelectorAll<HTMLElement>("details[open][data-group]")].map(
      (d) => d.dataset.group,
    ),
  );
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && card.contains(active) ? active : null;
  // Rows without an id are found again by their place among the card's buttons and folds.
  const focusable = () => [
    ...card.querySelectorAll<HTMLElement>("button, summary, input, a[href]"),
  ];
  const focusId = focused?.id || null;
  const focusAt = focused ? focusable().indexOf(focused) : -1;
  const scroll = card.scrollTop;
  card.replaceChildren();
  fill(card);
  for (const fold of card.querySelectorAll<HTMLDetailsElement>("details[data-group]")) {
    if (folds.has(fold.dataset.group)) {
      fold.open = true;
    }
  }
  place();
  card.scrollTop = scroll;
  if (focused) {
    const byId = focusId ? document.getElementById(focusId) : null;
    const again = byId && card.contains(byId) ? byId : focusable()[focusAt];
    again?.focus();
  }
}

function listen(): void {
  if (listening) {
    return;
  }
  listening = true;
  document.addEventListener("click", (e) => {
    const path = e.composedPath();
    if (open && !path.includes(open.card) && !path.includes(open.button)) {
      closeTopbarCard();
    }
  });
  // Capture: with a card open, Escape closes the card and does nothing else on the page.
  document.addEventListener(
    "keydown",
    (e) => {
      if (open && e.key === "Escape") {
        e.stopPropagation();
        closeTopbarCard();
      }
    },
    true,
  );
}

/** Where an open card stands. Called at open, when a fold in it opens or closes, and after it is drawn anew. */
function placeCard(card: HTMLElement, button: HTMLElement, id: string): void {
  // The phone sheet uses the viewport even when the gear moves or the drawer is closed.
  if (id === "settings-menu" && document.body.classList.contains("phone")) {
    return;
  }
  // Beside the column the button stands in (the button itself when it stands in none), bottom edges level.
  const at = button.getBoundingClientRect();
  const nav = button.closest("nav");
  if (!nav && button.closest(".topbar")) {
    // 2026-12-22 (from Zen's page, row 8; look part topRight): a button in the top bar opens its card under itself, right
    // edges level, never over the button.
    const top = at.bottom + 8;
    card.style.maxHeight = `${Math.max(120, window.innerHeight - top - 8)}px`;
    card.style.left = `${Math.max(8, Math.min(at.right - card.offsetWidth, window.innerWidth - card.offsetWidth - 8))}px`;
    card.style.top = `${top}px`;
    return;
  }
  const column = nav?.getBoundingClientRect() ?? at;
  const left = Math.min(column.right + 8, window.innerWidth - card.offsetWidth - 8);
  card.style.left = `${Math.max(8, left)}px`;
  const top = Math.min(at.bottom - card.offsetHeight, window.innerHeight - card.offsetHeight - 8);
  card.style.top = `${Math.max(8, top)}px`;
}

export function toggleTopbarCard(
  button: HTMLElement,
  id: string,
  fill: (card: HTMLElement) => void,
): void {
  const wasOpen = open?.button === button;
  closeTopbarCard();
  if (wasOpen) {
    return;
  }
  listen();
  const card = document.createElement("div");
  card.id = id;
  card.className = "topbar-card";
  fill(card);
  document.body.append(card);
  const place = () => placeCard(card, button, id);
  place();
  if (button.closest("nav") || !button.closest(".topbar")) {
    // A fold of the card opened or closed (look.ts, the groups of the ⚙ card): it grows upward, bottom still level with
    // the button, and stops 8 px under the window's top, where its own scroll takes over. `toggle` does not bubble:
    // capture.
    card.addEventListener("toggle", place, true);
  }
  button.setAttribute("aria-expanded", "true");
  open = { card, button, fill, place };
}
