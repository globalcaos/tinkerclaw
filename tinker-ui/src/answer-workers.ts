// A mega-chat answer links to the workers of its subject and the workers it sent orders to.
// Keys identify them; neither the answer's prose nor a name is a navigation target.
import { canonSessionKey } from "./areas.js";
import type { AreaTicket } from "./report-acts.js";
import type { TasksFeed } from "./tasks-panel.js";

export function workersBySubject(feed: TasksFeed | null, area: string): Map<string, string[]> {
  const bySubject = new Map<string, string[]>();
  if (!feed) return bySubject;
  for (const card of [...feed.cards, ...(feed.cleared ?? [])]) {
    if (card.area !== area) continue;
    const id = feed.joined?.[card.id] ?? card.id;
    const keys = bySubject.get(id) ?? [];
    for (const step of card.steps) {
      if (step.ticket?.key) keys.push(step.ticket.key);
    }
    if (keys.length) bySubject.set(id, keys);
  }
  return bySubject;
}

// Match the CLI at a command boundary. The receipt gives the actual destination,
// including when a single command opens a worker and sends to it by shell variable.
const SEND =
  /(?:^|[;&|\n])\s*(?:\S*\bnode\s+)?["']?(?:[^\s;|&"']*\/)?openclaw-ticket\.mjs["']?\s+send\s+["']?([^\s;"'|&]+)["']?(?=\s|$)/g;

export function sentWorkers(command: string, root: string, output = ""): string[] {
  const calls = [...command.matchAll(SEND)];
  if (!calls.length) return [];
  const receipts = Array.from(
    output.matchAll(/^sent to ((?:agent:[\w.-]+:)?tinker:[\w.-]+)(?=[\s;]|$)/gm),
    (m) => m[1],
  );
  if (receipts.length) return receipts;
  if (output.includes("nothing was sent")) return [];
  // Older history can lack the receipt. Only interpret literal keys, never shell code.
  return calls.flatMap(([, key]) => {
    if (!/^[\w:.-]+$/.test(key)) return [];
    return [key.includes(":") ? key : canonSessionKey(root).replace(/[^:]+$/, key)];
  });
}

export function answerWorkersHtml(
  keys: readonly string[],
  tickets: ReadonlyMap<string, AreaTicket>,
  fold: string,
  expanded: boolean,
  esc: (s: string) => string,
): string {
  const buttons: string[] = [];
  for (const key of new Set(keys.map(canonSessionKey))) {
    const ticket = tickets.get(key);
    if (!ticket?.title.trim()) continue;
    buttons.push(
      `<button type="button" data-answer-worker="${esc(ticket.key)}" data-no-translate>${esc(ticket.title)}</button>`,
    );
  }
  if (!buttons.length) return "";
  const extra = buttons.length - 5;
  if (extra > 0) {
    const label = expanded ? "Show fewer worker chats" : "Show more worker chats";
    buttons.splice(
      5,
      expanded ? 0 : extra,
      `<button type="button" data-tid="${esc(fold)}" aria-expanded="${expanded}" aria-label="${label}" title="${label}">${expanded ? "−" : "+"}${extra}</button>`,
    );
  }
  return `<div class="answer-workers">${buttons.join("")}</div>`;
}
