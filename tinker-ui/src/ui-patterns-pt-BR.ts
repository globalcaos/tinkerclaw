// FORK 2026-12-24 — the Brazilian Portuguese of the texts the page builds with numbers, times and names (plurals included).
// Every language has one module like this one (ui-patterns-<code>.ts) with THE SAME English patterns in THE SAME
// order (ui-lang.test.ts checks it) and its own words. A pattern a language leaves out keeps the English.
import type { UiPattern } from "./ui-translate.js";

/** One count word in Brazilian Portuguese: 1 → the singular, any other number → the plural. */
export const count = (n: string, one: string, many: string): string =>
  `${n} ${n === "1" ? one : many}`;

/** The effort levels a worker card names (EEG_STOPS labels). */
const EFFORT_LEVEL: Record<string, string> = {
  Auto: "automático",
  Min: "mínimo",
  Low: "baixo",
  Medium: "médio",
  High: "alto",
  xHigh: "muito alto",
  Max: "máximo",
  "not reported": "não informado",
};

/** The senders system-notice.ts names on its badge, with the Brazilian Portuguese preposition in front. */
const SENDERS: Record<string, string> = {
  "the gateway": "do gateway",
  "the gateway · restart recovery": "do gateway · recuperação após reinicialização",
  "the gateway · subagent recovery": "do gateway · recuperação de subagente",
  "the gateway-restart skill": "da habilidade gateway-restart",
  "prefrontal · restart resume": "do prefrontal · retomada após reinicialização",
};

/**
 * Texts the page builds with numbers, times or names, which a dictionary key cannot hold (plurals, several
 * numbers). Tried after the exact dictionary and its {n}/{x} entries. The captured parts (names, model ids, times)
 * are kept as they are.
 */
export const PATTERNS_PT_BR: readonly UiPattern[] = [
  {
    re: /^Reasoning \((\d+) steps?, (\d+) tool calls?\)$/,
    to: (m) =>
      `Raciocínio (${count(m[1], "etapa", "etapas")}, ${count(m[2], "chamada de ferramenta", "chamadas de ferramenta")})`,
  },
  { re: /^(\d+) items?$/, to: (m) => count(m[1], "item", "itens") },
  {
    re: /^Updated (\d{1,2}:\d{2}(?::\d{2})?)$/,
    to: (m) => `Atualizado ${Number(m[1].split(":")[0]) === 1 ? "à" : "às"} ${m[1]}`,
  },
  { re: /^(\d+) thinking$/, to: (m) => `${m[1]} pensando` },
  { re: /^(\d+) chats?$/, to: (m) => count(m[1], "chat", "chats") },
  { re: /^(\d+) calls?$/, to: (m) => count(m[1], "chamada", "chamadas") },
  { re: /^(\d+) tasks?$/, to: (m) => count(m[1], "tarefa", "tarefas") },
  // The subject bars and folds (subject-groups.ts earlierWords, messagesWords, unreadWords and the focus line).
  { re: /^(\d+) messages?$/, to: (m) => count(m[1], "mensagem", "mensagens") },
  {
    re: /^(\d+) earlier messages?$/,
    to: (m) => count(m[1], "mensagem anterior", "mensagens anteriores"),
  },
  { re: /^(\d+) unread$/, to: (m) => count(m[1], "não lida", "não lidas") },
  {
    re: /^dismissed · (\d+) messages?$/,
    to: (m) => `dispensado · ${count(m[1], "mensagem", "mensagens")}`,
  },
  {
    re: /^(\d+) interim messages?$/,
    to: (m) => count(m[1], "mensagem intermediária", "mensagens intermediárias"),
  },
  {
    // The composer's placeholder (area-tabs.ts composerPlaceholder): the agent's name, then the area's.
    re: /^Tell (.+?) what you need in (.+?)(…|\.\.\.)$/,
    to: (m) =>
      `${m[1] === "the agent" ? "Diga ao agente" : `Diga a ${m[1]}`} o que você precisa em ${m[2]}${m[3]}`,
  },
  {
    re: /^(\d+) models? worked on this turn$/,
    to: (m) =>
      m[1] === "1" ? "1 modelo trabalhou neste turno" : `${m[1]} modelos trabalharam neste turno`,
  },
  { re: /^Configured primary: (.+)$/, to: (m) => `Principal configurado: ${m[1]}` },
  {
    // The system-notice badge (app.ts, system-notice.ts KNOWN_SENDERS): a known sender is translated, any other kept.
    re: /^Automated message from (.+)$/,
    to: (m) => `Mensagem automática ${SENDERS[m[1]] ?? `de ${m[1]}`}`,
  },
  { re: /^(?:WORKERS|Workers) · (.+)$/, to: (m) => `Executores · ${m[1]}` },
  { re: /^and (\d+) more$/, to: (m) => `e mais ${m[1]}` },
  { re: /^(\d+) open · (\d+) asleep$/, to: (m) => `Em aberto: ${m[1]} · Em repouso: ${m[2]}` },
  // Round 4: the docket (tasks-panel.ts folds, cardTime, "Show N more") and the subject count (subject-groups.ts).
  { re: /^Other open topics \((\d+)\)$/, to: (m) => `Outros tópicos abertos (${m[1]})` },
  {
    re: /^(\d+) quiet topics?$/,
    to: (m) => count(m[1], "tópico sem atividade", "tópicos sem atividade"),
  },
  { re: /^Done earlier \((\d+)\)$/, to: (m) => `Concluídas antes (${m[1]})` },
  { re: /^Cleared for you \((\d+)\)$/, to: (m) => `Removidas automaticamente (${m[1]})` },
  { re: /^Dismissed \((\d+)\)$/, to: (m) => `Dispensadas (${m[1]})` },
  {
    re: /^since (\d{1,2}:\d{2})$/,
    to: (m) => `desde ${Number(m[1].split(":")[0]) === 1 ? "a" : "as"} ${m[1]}`,
  },
  { re: /^Show (\d+) more$/, to: (m) => `Mostrar mais ${m[1]}` },
  { re: /^(\d+) more tasks?$/, to: (m) => `Mais ${count(m[1], "tarefa", "tarefas")}` },
  {
    // "6 tasks · 2 open · 1 needs you" / "1 task · all open"; a part it does not know stays as it is.
    re: /^(\d+) tasks? · (.+)$/,
    to: (m) =>
      [
        count(m[1], "tarefa", "tarefas"),
        ...m[2].split(" · ").map((p) => {
          if (p === "all open") return m[1] === "1" ? "aberta" : "todas abertas";
          const n = /^(\d+) (open|needs you)$/.exec(p);
          if (!n) return p;
          return n[2] === "open"
            ? count(n[1], "aberta", "abertas")
            : `${n[1]} ${n[1] === "1" ? "precisa de você" : "precisam de você"}`;
        }),
      ].join(" · "),
  },
  {
    // The worker card's effort words (tickets-rail.ts effortWords): "effort High", "last effort Medium".
    re: /^(last )?effort (Auto|Min|Low|Medium|High|xHigh|Max|not reported)$/,
    to: (m) => `${m[1] ? "último esforço:" : "esforço:"} ${EFFORT_LEVEL[m[2]]}`,
  },
];
