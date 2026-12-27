// FORK 2026-12-24 — the German of the texts the page builds with numbers, times and names (plurals included).
// Every language has one module like this one (ui-patterns-<code>.ts) with THE SAME English patterns in THE SAME
// order (ui-lang.test.ts checks it) and its own words. A pattern a language leaves out keeps the English.
import type { UiPattern } from "./ui-translate.js";

/** One count word in German: 1 → the singular, any other number → the plural. */
export const count = (n: string, one: string, many: string): string =>
  `${n} ${n === "1" ? one : many}`;

/** The effort levels a worker card names (EEG_STOPS labels). */
const EFFORT_LEVEL: Record<string, string> = {
  Auto: "Auto",
  Min: "Min",
  Low: "Niedrig",
  Medium: "Mittel",
  High: "Hoch",
  xHigh: "Sehr hoch",
  Max: "Max",
  "not reported": "nicht gemeldet",
};

/** The senders system-notice.ts names on its badge, with the German preposition in front. */
const SENDERS: Record<string, string> = {
  "the gateway": "vom Gateway",
  "the gateway · restart recovery": "vom Gateway · Wiederherstellung nach Neustart",
  "the gateway · subagent recovery": "vom Gateway · Subagent wiederhergestellt",
  "the gateway-restart skill": "von der Fähigkeit gateway-restart",
  "prefrontal · restart resume": "von prefrontal · Fortsetzung nach Neustart",
};

/**
 * Texts the page builds with numbers, times or names, which a dictionary key cannot hold (plurals, several
 * numbers). Tried after the exact dictionary and its {n}/{x} entries. The captured parts (names, model ids, times)
 * are kept as they are.
 */
export const PATTERNS_DE: readonly UiPattern[] = [
  {
    re: /^Reasoning \((\d+) steps?, (\d+) tool calls?\)$/,
    to: (m) =>
      `Gedankengang (${count(m[1], "Schritt", "Schritte")}, ${count(m[2], "Tool-Aufruf", "Tool-Aufrufe")})`,
  },
  { re: /^(\d+) items?$/, to: (m) => count(m[1], "Eintrag", "Einträge") },
  { re: /^Updated (\d{1,2}:\d{2}(?::\d{2})?)$/, to: (m) => `Aktualisiert um ${m[1]} Uhr` },
  { re: /^(\d+) thinking$/, to: (m) => `${m[1]} ${m[1] === "1" ? "denkt" : "denken"} nach` },
  { re: /^(\d+) chats?$/, to: (m) => count(m[1], "Chat", "Chats") },
  { re: /^(\d+) calls?$/, to: (m) => count(m[1], "Aufruf", "Aufrufe") },
  { re: /^(\d+) tasks?$/, to: (m) => count(m[1], "Aufgabe", "Aufgaben") },
  // The subject bars and folds (subject-groups.ts earlierWords, messagesWords, unreadWords and the focus line).
  { re: /^(\d+) messages?$/, to: (m) => count(m[1], "Nachricht", "Nachrichten") },
  {
    re: /^(\d+) earlier messages?$/,
    to: (m) => count(m[1], "frühere Nachricht", "frühere Nachrichten"),
  },
  { re: /^(\d+) unread$/, to: (m) => `${m[1]} ungelesen` },
  {
    re: /^dismissed · (\d+) messages?$/,
    to: (m) => `ausgeblendet · ${count(m[1], "Nachricht", "Nachrichten")}`,
  },
  {
    re: /^(\d+) interim messages?$/,
    to: (m) => count(m[1], "Zwischenmeldung", "Zwischenmeldungen"),
  },
  {
    // The composer's placeholder (area-tabs.ts composerPlaceholder): the agent's name, then the area's.
    re: /^Tell (.+?) what you need in (.+?)(…|\.\.\.)$/,
    to: (m) => {
      const area = m[2] === "Hauptbereich" ? "im Hauptbereich" : `im Bereich „${m[2]}“`;
      return `${m[1] === "the agent" ? "Sag dem Agenten" : `Sag ${m[1]}`}, was du ${area} brauchst ${m[3]}`;
    },
  },
  {
    re: /^(\d+) models? worked on this turn$/,
    to: (m) =>
      m[1] === "1"
        ? "1 Modell hat an dieser Runde mitgewirkt"
        : `${m[1]} Modelle haben an dieser Runde mitgewirkt`,
  },
  { re: /^Configured primary: (.+)$/, to: (m) => `Konfiguriertes Hauptmodell: ${m[1]}` },
  {
    // The system-notice badge (app.ts, system-notice.ts KNOWN_SENDERS): a known sender is translated, any other kept.
    re: /^Automated message from (.+)$/,
    to: (m) => `Automatische Nachricht ${SENDERS[m[1]] ?? `von ${m[1]}`}`,
  },
  { re: /^(?:WORKERS|Workers) · (.+)$/, to: (m) => `Worker · ${m[1]}` },
  { re: /^and (\d+) more$/, to: (m) => `und ${m[1]} weitere` },
  {
    re: /^(\d+) open · (\d+) asleep$/,
    to: (m) => `${m[1]} offen · ${count(m[2], "schläft", "schlafen")}`,
  },
  // Round 4: the docket (tasks-panel.ts folds, cardTime, "Show N more") and the subject count (subject-groups.ts).
  { re: /^Other open topics \((\d+)\)$/, to: (m) => `Andere offene Themen (${m[1]})` },
  { re: /^(\d+) quiet topics?$/, to: (m) => count(m[1], "ruhiges Thema", "ruhige Themen") },
  { re: /^Done earlier \((\d+)\)$/, to: (m) => `Früher erledigt (${m[1]})` },
  { re: /^Cleared for you \((\d+)\)$/, to: (m) => `Für dich erledigt (${m[1]})` },
  { re: /^Dismissed \((\d+)\)$/, to: (m) => `Ausgeblendet (${m[1]})` },
  { re: /^since (\d{1,2}:\d{2})$/, to: (m) => `seit ${m[1]} Uhr` },
  { re: /^Show (\d+) more$/, to: (m) => `Noch ${m[1]} anzeigen` },
  { re: /^(\d+) more tasks?$/, to: (m) => count(m[1], "weitere Aufgabe", "weitere Aufgaben") },
  {
    // "6 tasks · 2 open · 1 needs you" / "1 task · all open"; a part it does not know stays as it is.
    re: /^(\d+) tasks? · (.+)$/,
    to: (m) =>
      [
        count(m[1], "Aufgabe", "Aufgaben"),
        ...m[2].split(" · ").map((p) => {
          if (p === "all open") return m[1] === "1" ? "offen" : "alle offen";
          const n = /^(\d+) (open|needs you)$/.exec(p);
          if (!n) return p;
          return n[2] === "open"
            ? `${n[1]} offen`
            : `${n[1]} ${n[1] === "1" ? "wartet auf dich" : "warten auf dich"}`;
        }),
      ].join(" · "),
  },
  {
    // The worker card's effort words (tickets-rail.ts effortWords): "effort High", "last effort Medium".
    re: /^(last )?effort (Auto|Min|Low|Medium|High|xHigh|Max|not reported)$/,
    to: (m) => `${m[1] ? "Denkaufwand zuletzt:" : "Denkaufwand:"} ${EFFORT_LEVEL[m[2]]}`,
  },
];
