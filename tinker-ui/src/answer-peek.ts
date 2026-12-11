// FORK 2026-12-07 (mega-chat only): the answer peek.
// Why: the owner reads a ticket's whole answer over the mega-chat and never has to open the ticket;
// the conversation happens at the mega-chat level. This module is pure (no DOM): it picks the last answer out of
// a ticket's history rows and builds the overlay's HTML. app.ts renders and sanitizes the answer's
// markdown, mounts the overlay and wires `data-peek-close` / `data-peek-open`.

type Escape = (s: string) => string;

type HistoryRow = { role?: unknown; content?: unknown };

/** The row's text pieces, read the way tickets-rail.ts `rowText` reads them: string content, or its `type:"text"` blocks. */
function rowPieces(row: HistoryRow): string[] {
  const c = row.content;
  if (typeof c === "string") {
    return [c];
  }
  if (!Array.isArray(c)) {
    return [];
  }
  return c
    .filter((b) => (b as { type?: unknown })?.type === "text")
    .map((b) => String((b as { text?: unknown }).text ?? ""));
}

/** A user row that carries only tool_result blocks is a tool's answer, not his prompt: it does not end the answer. */
function onlyToolResults(row: HistoryRow): boolean {
  const c = row.content;
  return (
    Array.isArray(c) &&
    c.length > 0 &&
    c.every((b) => (b as { type?: unknown })?.type === "tool_result")
  );
}

/**
 * The text of the ticket's last answer: the LAST assistant row with words after the last user row (role "user"),
 * its `type:"text"` blocks (or string content) joined with a blank line, trimmed; "" when none. Rows are oldest
 * first, as chat.history returns them. Earlier assistant rows of the same turn are the narration before each tool
 * call (the chat shows them as tool-row titles), not the answer: the reply is the turn's last text block
 * (review 2026-12-07: the first live peek opened with four narration lines).
 */
export function lastAnswerOf(rows: readonly unknown[]): string {
  let start = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i] as HistoryRow | null;
    if (String(row?.role ?? "").toLowerCase() === "user" && !onlyToolResults(row!)) {
      start = i + 1;
      break;
    }
  }
  for (let i = rows.length - 1; i >= start; i--) {
    const row = rows[i] as HistoryRow | null;
    if (String(row?.role ?? "").toLowerCase() !== "assistant") {
      continue;
    }
    const parts = rowPieces(row!)
      .map((piece) => piece.trim())
      .filter(Boolean);
    if (parts.length) {
      return parts.join("\n\n").trim();
    }
  }
  return "";
}

export type PeekView = {
  title: string;
  /** Trusted icon HTML (the tab's own icon markup), inserted as is. */
  iconHtml: string;
  state: "loading" | "ready" | "empty" | "error";
  /** The answer, ALREADY rendered and sanitized by app.ts; used only when state is "ready". */
  bodyHtml: string;
  error?: string;
};

export const PEEK_LOADING = "Loading the answer…";
export const PEEK_EMPTY = "This ticket has no answer yet.";
export const PEEK_ERROR = "The answer could not be read.";

function bodyOf(v: PeekView, esc: Escape): string {
  switch (v.state) {
    case "ready":
      return v.bodyHtml;
    case "loading":
      return `<p class="peek-note">${esc(PEEK_LOADING)}</p>`;
    case "empty":
      return `<p class="peek-note">${esc(PEEK_EMPTY)}</p>`;
    case "error":
      return `<p class="peek-note peek-note--error">${esc(v.error?.trim() || PEEK_ERROR)}</p>`;
  }
}

/** The overlay: a dim back layer and a dialog with the ticket's whole answer; both close on `data-peek-close`. */
export function peekHtml(v: PeekView, esc: Escape): string {
  return (
    `<div class="peek-back" data-peek-close></div>` +
    `<section class="peek peek--${v.state}" role="dialog" aria-modal="true" aria-label="${esc(`${v.title}, whole answer`)}">` +
    `<header class="peek-head">` +
    `<span class="peek-ico" aria-hidden="true">${v.iconHtml}</span>` +
    `<span class="peek-title">${esc(v.title)}</span>` +
    `<button type="button" class="peek-x" data-peek-close aria-label="Close">✕</button>` +
    `</header>` +
    `<div class="peek-body">${bodyOf(v, esc)}</div>` +
    `<footer class="peek-foot">` +
    `<button type="button" class="peek-open" data-peek-open>Open its chat</button>` +
    `</footer>` +
    `</section>`
  );
}
