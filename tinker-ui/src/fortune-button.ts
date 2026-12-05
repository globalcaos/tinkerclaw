// The 🥠 button: one fortune on request. Not shown on an install that sets `ui.newChatName` to an empty text: there the
// fortunes are the names of the chats and need no button.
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

export function mountFortuneButton(toolbox: Element, lang: string): void {
  const button = document.createElement("span");
  button.id = "tb-fortune";
  button.className = "topbar-icon-btn";
  button.dataset.hint = lang.toLowerCase().startsWith("es")
    ? "Galleta de la fortuna"
    : "Fortune cookie";
  button.textContent = "🥠";
  button.addEventListener("click", () => {
    toggleTopbarCard(button, "fortune-card", (card) => {
      card.setAttribute("role", "status");
      card.textContent = fortuneFor(lang);
    });
  });
  toolbox.prepend(button);
}
