/**
 * FORK 2026-12-25 (purple line in the middle of an answer) — the gateway stores a finished turn's text as ONE block: every
 * one-sentence narration written before a tool call, joined with blank lines, then the answer. Live, those sentences sit on
 * the tool rows; drawn from history (a reload, the history-first boot) the whole block was painted, so the spoken line
 * `**Jarvis:** *…*` showed in the middle. The answer starts at its spoken line: what stands before that line in the same
 * text is the turn's narration, folded beside the steps (never deleted). One rule for live and history.
 */
export type SpokenSplit = { lead: string; answer: string };

export function splitAtSpokenLine(text: string, speaker: string): SpokenSplit {
  const name = speaker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(String.raw`(^|\n)[ \t]*\*\*${name}:\*\*[ \t]*\*`, "i").exec(text);
  if (!m) {
    return { lead: "", answer: text };
  }
  const at = m.index + m[1].length;
  const lead = text.slice(0, at).trim();
  // Nothing before it, or the line sits inside an open code fence (quoted, not spoken): leave the text whole.
  if (!lead || (lead.match(/^[ \t]*```/gm) ?? []).length % 2 === 1) {
    return { lead: "", answer: text };
  }
  return { lead, answer: text.slice(at) };
}
