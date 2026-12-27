// FORK 2026-12-24 — the Spanish of the texts the page builds with numbers, times and names (plurals included).
// Every language has one module like this one (ui-patterns-<code>.ts) with THE SAME English patterns in THE SAME
// order (ui-lang.test.ts checks it) and its own words. A pattern a language leaves out keeps the English.
import type { UiPattern } from "./ui-translate.js";

/** One count word in Spanish: 1 → the singular, any other number → the plural. */
export const count = (n: string, one: string, many: string): string =>
  `${n} ${n === "1" ? one : many}`;

/** The effort levels a worker card names (EEG_STOPS labels). */
const EFFORT_LEVEL: Record<string, string> = {
  Auto: "Auto",
  Min: "Mín.",
  Low: "Bajo",
  Medium: "Medio",
  High: "Alto",
  xHigh: "xAlto",
  Max: "Máx.",
  "not reported": "no indicado",
};

/** The senders system-notice.ts names on its badge, with the Spanish preposition in front. */
const SENDERS: Record<string, string> = {
  "the gateway": "del gateway",
  "the gateway · restart recovery": "del gateway · recuperación tras reinicio",
  "the gateway · subagent recovery": "del gateway · recuperación de subagente",
  "the gateway-restart skill": "de la skill gateway-restart",
  "prefrontal · restart resume": "de prefrontal · reanudación tras reinicio",
};

/**
 * Texts the page builds with numbers, times or names, which a dictionary key cannot hold (plurals, several
 * numbers). Tried after the exact dictionary and its {n}/{x} entries. The captured parts (names, model ids, times)
 * are kept as they are.
 */
export const PATTERNS_ES: readonly UiPattern[] = [
  {
    re: /^Reasoning \((\d+) steps?, (\d+) tool calls?\)$/,
    to: (m) =>
      `Razonamiento (${count(m[1], "paso", "pasos")}, ${count(m[2], "llamada a herramienta", "llamadas a herramientas")})`,
  },
  { re: /^(\d+) items?$/, to: (m) => count(m[1], "elemento", "elementos") },
  { re: /^Updated (\d{1,2}:\d{2}(?::\d{2})?)$/, to: (m) => `Actualizado ${m[1]}` },
  { re: /^(\d+) thinking$/, to: (m) => `${m[1]} pensando` },
  { re: /^(\d+) chats?$/, to: (m) => count(m[1], "chat", "chats") },
  { re: /^(\d+) calls?$/, to: (m) => count(m[1], "llamada", "llamadas") },
  { re: /^(\d+) tasks?$/, to: (m) => count(m[1], "tarea", "tareas") },
  // The subject bars and folds (subject-groups.ts earlierWords, messagesWords, unreadWords and the focus line).
  { re: /^(\d+) messages?$/, to: (m) => count(m[1], "mensaje", "mensajes") },
  {
    re: /^(\d+) earlier messages?$/,
    to: (m) => count(m[1], "mensaje anterior", "mensajes anteriores"),
  },
  { re: /^(\d+) unread$/, to: (m) => `${m[1]} sin leer` },
  {
    re: /^dismissed · (\d+) messages?$/,
    to: (m) => `descartado · ${count(m[1], "mensaje", "mensajes")}`,
  },
  {
    re: /^(\d+) interim messages?$/,
    to: (m) => count(m[1], "mensaje intermedio", "mensajes intermedios"),
  },
  {
    // The composer's placeholder (area-tabs.ts composerPlaceholder): the agent's name, then the area's.
    re: /^Tell (.+?) what you need in (.+?)(…|\.\.\.)$/,
    to: (m) =>
      `${m[1] === "the agent" ? "Dile al agente" : `Dile a ${m[1]}`} lo que necesitas en ${m[2]}${m[3]}`,
  },
  {
    re: /^(\d+) models? worked on this turn$/,
    to: (m) =>
      m[1] === "1" ? "1 modelo trabajó en este turno" : `${m[1]} modelos trabajaron en este turno`,
  },
  { re: /^Configured primary: (.+)$/, to: (m) => `Principal configurado: ${m[1]}` },
  {
    // The system-notice badge (app.ts, system-notice.ts KNOWN_SENDERS): a known sender is translated, any other kept.
    re: /^Automated message from (.+)$/,
    to: (m) => `Mensaje automático ${SENDERS[m[1]] ?? `de ${m[1]}`}`,
  },
  { re: /^(?:WORKERS|Workers) · (.+)$/, to: (m) => `Trabajadores · ${m[1]}` },
  { re: /^and (\d+) more$/, to: (m) => `y ${m[1]} más` },
  { re: /^(\d+) open · (\d+) asleep$/, to: (m) => `${m[1]} abiertos · ${m[2]} dormidos` },
  // Round 4: the docket (tasks-panel.ts folds, cardTime, "Show N more") and the subject count (subject-groups.ts).
  { re: /^Other open topics \((\d+)\)$/, to: (m) => `Otros temas abiertos (${m[1]})` },
  { re: /^(\d+) quiet topics?$/, to: (m) => count(m[1], "tema en calma", "temas en calma") },
  { re: /^Done earlier \((\d+)\)$/, to: (m) => `Hechas antes (${m[1]})` },
  { re: /^Cleared for you \((\d+)\)$/, to: (m) => `Retiradas por Jarvis (${m[1]})` },
  { re: /^Dismissed \((\d+)\)$/, to: (m) => `Descartadas (${m[1]})` },
  { re: /^since (\d{1,2}:\d{2})$/, to: (m) => `desde ${m[1]}` },
  { re: /^Show (\d+) more$/, to: (m) => `Mostrar ${m[1]} más` },
  { re: /^(\d+) more tasks?$/, to: (m) => count(m[1], "tarea más", "tareas más") },
  {
    // "6 tasks · 2 open · 1 needs you" / "1 task · all open"; a part it does not know stays as it is.
    re: /^(\d+) tasks? · (.+)$/,
    to: (m) =>
      [
        count(m[1], "tarea", "tareas"),
        ...m[2].split(" · ").map((p) => {
          if (p === "all open") return m[1] === "1" ? "abierta" : "todas abiertas";
          const n = /^(\d+) (open|needs you)$/.exec(p);
          if (!n) return p;
          return n[2] === "open"
            ? count(n[1], "abierta", "abiertas")
            : `${n[1]} ${n[1] === "1" ? "te necesita" : "te necesitan"}`;
        }),
      ].join(" · "),
  },
  {
    // The worker card's effort words (tickets-rail.ts effortWords): "effort High", "last effort Medium".
    re: /^(last )?effort (Auto|Min|Low|Medium|High|xHigh|Max|not reported)$/,
    to: (m) => `${m[1] ? "último esfuerzo" : "esfuerzo"} ${EFFORT_LEVEL[m[2]]}`,
  },
];
