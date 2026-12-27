// FORK 2026-12-24 — the French of the texts the page builds with numbers, times and names (plurals included).
// Every language has one module like this one (ui-patterns-<code>.ts) with THE SAME English patterns in THE SAME
// order (ui-lang.test.ts checks it) and its own words. A pattern a language leaves out keeps the English.
import type { UiPattern } from "./ui-translate.js";

/** French counts: zero and one take the singular. */
export const count = (n: string, one: string, many: string): string =>
  `${n} ${Number(n) < 2 ? one : many}`;

/** The effort levels a worker card names (EEG_STOPS labels). */
const EFFORT_LEVEL: Record<string, string> = {
  Auto: "Auto",
  Min: "Min",
  Low: "Faible",
  Medium: "Moyen",
  High: "Élevé",
  xHigh: "Très élevé",
  Max: "Max",
  "not reported": "non communiqué",
};

/** The senders system-notice.ts names on its badge, with the French preposition in front. */
const SENDERS: Record<string, string> = {
  "the gateway": "du Gateway",
  "the gateway · restart recovery": "du Gateway · récupération après redémarrage",
  "the gateway · subagent recovery": "du Gateway · récupération du sous-agent",
  "the gateway-restart skill": "de la skill gateway-restart",
  "prefrontal · restart resume": "de prefrontal · reprise après redémarrage",
};

/**
 * Texts the page builds with numbers, times or names, which a dictionary key cannot hold (plurals, several
 * numbers). Tried after the exact dictionary and its {n}/{x} entries. The captured parts (names, model ids, times)
 * are kept as they are.
 */
export const PATTERNS_FR: readonly UiPattern[] = [
  {
    re: /^Reasoning \((\d+) steps?, (\d+) tool calls?\)$/,
    to: (m) =>
      `Raisonnement (${count(m[1], "étape", "étapes")}, ${count(m[2], "appel d’outil", "appels d’outil")})`,
  },
  { re: /^(\d+) items?$/, to: (m) => count(m[1], "élément", "éléments") },
  { re: /^Updated (\d{1,2}:\d{2}(?::\d{2})?)$/, to: (m) => `Mis à jour à ${m[1]}` },
  { re: /^(\d+) thinking$/, to: (m) => `${m[1]} en réflexion` },
  { re: /^(\d+) chats?$/, to: (m) => count(m[1], "chat", "chats") },
  { re: /^(\d+) calls?$/, to: (m) => count(m[1], "appel", "appels") },
  { re: /^(\d+) tasks?$/, to: (m) => count(m[1], "tâche", "tâches") },
  // The subject bars and folds (subject-groups.ts earlierWords, messagesWords, unreadWords and the focus line).
  { re: /^(\d+) messages?$/, to: (m) => count(m[1], "message", "messages") },
  {
    re: /^(\d+) earlier messages?$/,
    to: (m) => count(m[1], "message précédent", "messages précédents"),
  },
  { re: /^(\d+) unread$/, to: (m) => count(m[1], "non lu", "non lus") },
  {
    re: /^dismissed · (\d+) messages?$/,
    to: (m) => `écarté · ${count(m[1], "message", "messages")}`,
  },
  {
    re: /^(\d+) interim messages?$/,
    to: (m) => count(m[1], "message intermédiaire", "messages intermédiaires"),
  },
  {
    // The composer's placeholder (area-tabs.ts composerPlaceholder): the agent's name, then the area's.
    re: /^Tell (.+?) what you need in (.+?)(…|\.\.\.)$/,
    to: (m) =>
      `Dites à ${m[1] === "the agent" ? "l’agent" : m[1]} ce qu’il vous faut dans ${m[2]}${m[3]}`,
  },
  {
    re: /^(\d+) models? worked on this turn$/,
    to: (m) => count(m[1], "modèle a participé à ce tour", "modèles ont participé à ce tour"),
  },
  { re: /^Configured primary: (.+)$/, to: (m) => `Modèle principal configuré : ${m[1]}` },
  {
    // The system-notice badge (app.ts, system-notice.ts KNOWN_SENDERS): a known sender is translated, any other kept.
    re: /^Automated message from (.+)$/,
    to: (m) => `Message automatique ${Object.hasOwn(SENDERS, m[1]) ? SENDERS[m[1]] : `· ${m[1]}`}`,
  },
  { re: /^(?:WORKERS|Workers) · (.+)$/, to: (m) => `Exécutants · ${m[1]}` },
  { re: /^and (\d+) more$/, to: (m) => `et ${m[1]} de plus` },
  {
    re: /^(\d+) open · (\d+) asleep$/,
    to: (m) => `${count(m[1], "ouvert", "ouverts")} · ${m[2]} en veille`,
  },
  // Round 4: the docket (tasks-panel.ts folds, cardTime, "Show N more") and the subject count (subject-groups.ts).
  { re: /^Other open topics \((\d+)\)$/, to: (m) => `Autres sujets ouverts (${m[1]})` },
  {
    re: /^(\d+) quiet topics?$/,
    to: (m) => count(m[1], "sujet sans activité", "sujets sans activité"),
  },
  { re: /^Done earlier \((\d+)\)$/, to: (m) => `Déjà terminées (${m[1]})` },
  { re: /^Cleared for you \((\d+)\)$/, to: (m) => `Traitées pour vous (${m[1]})` },
  { re: /^Dismissed \((\d+)\)$/, to: (m) => `Éléments écartés (${m[1]})` },
  { re: /^since (\d{1,2}:\d{2})$/, to: (m) => `depuis ${m[1]}` },
  { re: /^Show (\d+) more$/, to: (m) => `En afficher ${m[1]} de plus` },
  { re: /^(\d+) more tasks?$/, to: (m) => count(m[1], "tâche de plus", "tâches de plus") },
  {
    // "6 tasks · 2 open · 1 needs you" / "1 task · all open"; a part it does not know stays as it is.
    re: /^(\d+) tasks? · (.+)$/,
    to: (m) =>
      [
        count(m[1], "tâche", "tâches"),
        ...m[2].split(" · ").map((p) => {
          if (p === "all open") return Number(m[1]) < 2 ? "ouverte" : "toutes ouvertes";
          const n = /^(\d+) (open|needs you)$/.exec(p);
          if (!n) return p;
          return n[2] === "open"
            ? count(n[1], "ouverte", "ouvertes")
            : `${n[1]} à traiter par vous`;
        }),
      ].join(" · "),
  },
  {
    // The worker card's effort words (tickets-rail.ts effortWords): "effort High", "last effort Medium".
    re: /^(last )?effort (Auto|Min|Low|Medium|High|xHigh|Max|not reported)$/,
    to: (m) => `${m[1] ? "effort précédent :" : "effort :"} ${EFFORT_LEVEL[m[2]].toLowerCase()}`,
  },
];
