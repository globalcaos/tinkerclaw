// Pure, DOM-free: is a prompt the gateway just pushed (`session.message`) already drawn on this page?
//
// FORK 2026-12-27 — THE PROMPT SHOWN TWICE WHILE IT WAITS. The gateway pushes a prompt as soon as it
// ACCEPTS it (chat.ts, the eager emitUserTranscriptUpdate), also when that prompt only runs after the
// current turn. The page holds such a prompt outside `messages`, in its queue, and the push was
// compared with `messages` alone: the echo was drawn beside the queued bubble until the queue was
// flushed, where the shared key folded the two into one. Both stores count as "on the page" here.
//
// The key decides when it can. The words decide only for a push WITHOUT a key (the row the run writes
// to the transcript) or a page row with no key: whole prompts, compared with
// the gateway's stamp and appended blocks off, never a prefix. Only the newest rows are read.

import { stripPromptEnvelope } from "../../src/shared/prompt-envelope.js";
import { heldPromptKeys, historyPromptKey } from "./history-reconcile.js";

type Row = Record<string, unknown>;

/** How many of the page's newest user rows the words may be compared with. */
export const ECHO_TEXT_TAIL = 5;

export function promptRowText(m: Row): string {
  const c = m.content;
  if (typeof c === "string") {
    return c;
  }
  return Array.isArray(c)
    ? c
        .map((b: Row | null) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
        .join("")
    : "";
}

/** The prompt's own words, whitespace folded; the raw text when the envelope is all there is. */
function promptWords(m: Row): string {
  const raw = promptRowText(m);
  return (stripPromptEnvelope(raw) || raw).replace(/\s+/g, " ").trim();
}

const isUserRow = (m: unknown): m is Row =>
  typeof m === "object" && m !== null && String((m as Row).role ?? "").toLowerCase() === "user";

/**
 * `page` is the viewed page's rows; `queued` the prompts it holds for the SAME session (the caller
 * filters: queued-sends.ts queuedForSession), which are drawn although they are not in `page`.
 */
export function promptEchoOnPage(
  echo: Row,
  page: readonly unknown[],
  queued: readonly unknown[] = [],
): boolean {
  const key = historyPromptKey(echo);
  if (key !== null && [...page, ...queued].some((m) => heldPromptKeys(m).includes(key))) {
    return true;
  }
  const words = promptWords(echo);
  if (!words) {
    return false;
  }
  // Different identities are different sends, even if both say "yes".
  const candidates =
    key === null
      ? [...page.filter(isUserRow).slice(-ECHO_TEXT_TAIL), ...queued.filter(isUserRow)]
      : page
          .filter(isUserRow)
          .slice(-ECHO_TEXT_TAIL)
          .filter((m) => !heldPromptKeys(m).length);
  return candidates.some((m) => promptWords(m) === words);
}
