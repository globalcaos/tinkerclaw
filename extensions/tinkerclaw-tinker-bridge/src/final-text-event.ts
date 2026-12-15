// The reply text of a finished bridge turn, for the event bus (2026-12-11, Thalamus live grading).
//
// The bridge streams its reply to the chat by its own path and never sent `stream:"assistant"` events, so Thalamus's
// live grader saw no text for any bridge turn and could not tell an empty answer from a full one. A second
// `stream:"assistant"` event could draw the reply twice, so the bridge reports it as a lifecycle phase that the
// page and the gateway ignore: the length, and the tail the grader's "claims it is done" rule reads.

export const FINAL_TEXT_PHASE = "final-text";
export const FINAL_TEXT_TAIL = 2000;

export function finalTextData(text: string): { phase: string; textLen: number; tail: string } {
  return { phase: FINAL_TEXT_PHASE, textLen: text.length, tail: text.slice(-FINAL_TEXT_TAIL) };
}
