// A small card under a button of the top bar (the fortune, the settings). One at a time; a click elsewhere, Escape or a
// second press of its button closes it. Nothing is listened to until the first card opens.

let open: { card: HTMLElement; button: HTMLElement } | null = null;
let listening = false;

export function closeTopbarCard(): void {
  open?.card.remove();
  open = null;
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
  const at = button.getBoundingClientRect();
  const left = Math.min(at.right, window.innerWidth - 8) - card.offsetWidth;
  const top = Math.min(at.bottom + 6, window.innerHeight - card.offsetHeight - 8);
  card.style.left = `${Math.max(8, left)}px`;
  card.style.top = `${Math.max(8, top)}px`;
  open = { card, button };
}
