// The 🥠 button: one fortune on request. Not shown on an install that sets `ui.newChatName` to an empty text: there the
// fortunes are the names of the chats and need no button.
// 2026-12-05 (mega-chat v2, bible §5.88): it left the top bar for the foot of the left column, just above the ⚙.
import { randomFortune } from "../../src/shared/fortune-cookies.js";
import { toggleTopbarCard } from "./topbar-card.js";

/** The shared pool is in English; a page in Spanish draws from these. */
export const SPANISH_FORTUNES: readonly string[] = [
  "Hoy no hace falta poder con todo. Con lo importante, basta.",
  "Lo que hoy ordenas, mañana te deja sitio.",
  "Una buena pregunta ahorra tres reuniones.",
  "Descansar también es avanzar, aunque no salga en la agenda.",
  "Lo sencillo suele ser lo último que se prueba.",
  "Di que no a una cosa pequeña y verás qué tarde más larga.",
  "Alguien se alegrará hoy de tu mensaje.",
  "Termina una cosa antes de enamorarte de la siguiente.",
  "Abre la ventana: las ideas también necesitan aire.",
  "La prisa es mala decoradora.",
];

export function fortuneFor(lang: string): string {
  return lang.toLowerCase().startsWith("es")
    ? SPANISH_FORTUNES[Math.floor(Math.random() * SPANISH_FORTUNES.length)]
    : randomFortune();
}

/** `column` is the foot of the left column; the button goes first in it, above the ⚙. */
export function mountFortuneButton(column: Element, lang: string): void {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "nav-fortune";
  button.className = "nav-btn nav-card-btn nav-emoji";
  button.dataset.hint = lang.toLowerCase().startsWith("es")
    ? "Galleta de la fortuna"
    : "Fortune cookie";
  button.setAttribute("aria-label", button.dataset.hint);
  button.setAttribute("aria-expanded", "false");
  button.textContent = "🥠";
  button.addEventListener("click", () => {
    toggleTopbarCard(button, "fortune-card", (card) => {
      card.setAttribute("role", "status");
      card.textContent = fortuneFor(lang);
    });
  });
  column.prepend(button);
}
