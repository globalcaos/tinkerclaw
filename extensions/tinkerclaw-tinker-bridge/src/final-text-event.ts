// The reply text of a finished bridge turn, for the event bus (2026-12-11, Thalamus live grading).
//
// The bridge streams its reply to the chat by its own path and never sent `stream:"assistant"` events, so Thalamus's
// live grader saw no text for any bridge turn and could not tell an empty answer from a full one. A second
// `stream:"assistant"` event could draw the reply twice, so the bridge reports it as a lifecycle phase that the
// page and the gateway ignore: the length, and the tail the grader's "claims it is done" rule reads.
//
// FORK 2026-12-24 (silent tail): a turn can narrate, run tools and then end on the silent token alone. Its text is not
// empty, so its length and tail read as an answer. Such an event says so (`silentAfterTools`, with the tool count), and
// the gateway's prompt ledger settles the turn `silent` (src/gateway/prompt-ledger.ts noteTurnText).

export const FINAL_TEXT_PHASE = "final-text";
export const FINAL_TEXT_TAIL = 2000;

export type FinalTextData = {
  phase: string;
  textLen: number;
  tail: string;
  /** Narration, then tools, then only the silent token. Absent on every other turn. */
  silentAfterTools?: true;
  /** How many tools the turn ran. Only with `silentAfterTools`. */
  tools?: number;
};

export function finalTextData(text: string, silentTail?: { tools: number }): FinalTextData {
  return {
    phase: FINAL_TEXT_PHASE,
    textLen: text.length,
    tail: text.slice(-FINAL_TEXT_TAIL),
    ...(silentTail ? { silentAfterTools: true, tools: silentTail.tools } : {}),
  };
}
