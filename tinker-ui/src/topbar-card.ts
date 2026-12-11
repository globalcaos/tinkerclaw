// A small card beside a button of the left column (the fortune, the settings). One at a time; a click elsewhere,
// Escape or a second press of its button closes it. Nothing is listened to until the first card opens.
// 2026-12-05 (mega-chat v2, bible §5.88): both buttons moved from the top bar to the foot of the left column, so the
// card opens to the right of the column with its bottom edge level with the button's, instead of under the top bar.

let open: { card: HTMLElement; button: HTMLElement } | null = null;
let listening = false;

export function closeTopbarCard(): void {
  open?.button.setAttribute("aria-expanded", "false");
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
  // Beside the column the button stands in (the button itself when it stands in none), bottom edges level.
  const at = button.getBoundingClientRect();
  const column = button.closest("nav")?.getBoundingClientRect() ?? at;
  const phoneSettings = id === "settings-menu" && document.body.classList.contains("phone");
  if (phoneSettings) {
    card.style.maxWidth = `${column.width - 16}px`;
  }
  const left = phoneSettings
    ? 8
    : Math.min(column.right + 8, window.innerWidth - card.offsetWidth - 8);
  const top = Math.min(at.bottom - card.offsetHeight, window.innerHeight - card.offsetHeight - 8);
  card.style.left = `${Math.max(8, left)}px`;
  card.style.top = `${Math.max(8, top)}px`;
  button.setAttribute("aria-expanded", "true");
  open = { card, button };
}
