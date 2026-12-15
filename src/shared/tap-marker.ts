// FORK 2026-12-13 (tap marker). A prompt whose words come from a TAP, not from typing, says so on its first line:
//
//   🔘 Sent by a tap on the button "Yes, everywhere"
//   Extend the pace rule to subagent workers and ticket chats, keeping mega-chats on the slider
//
// Why (the architect, 2026-12-13 14:10): at 13:39 one click on a starred choice button sent a prompt in his name, and at 14:01
// he asked who wrote it; finding out took a long hunt in the gateway logs. With the line, he and the model can tell at a
// glance which prompt he typed and which a tap produced. The line is part of the sent text, so the model reads it and
// his bubble shows it.
//
// Readers that judge HIS words (the Fractal gate's correction patterns, Jev, Thalamus's correction capture, the
// choices block that marks the chosen button) take the line off first, through `ownerWords` (prompt-envelope.ts and
// infra/fractal/gate.ts): a label such as "Try again" must not read as his "again". The words the button sent stay.
// Shared by the gateway and the Tinker page (tinker-ui imports src/shared directly).

export const TAP_MARK = "🔘";

const PREFIX = `${TAP_MARK} Sent by a tap on the button "`;

/** At most this many characters of a label go into the line; a longer one ends in "…". */
export const TAP_LABEL_MAX = 80;

/** The label as the line carries it: one line, no double quote (it closes the quote), cut to TAP_LABEL_MAX. */
export function tapLabel(label: string): string {
  const one = label.replace(/\s+/g, " ").replace(/"/g, "'").trim() || "?";
  return one.length > TAP_LABEL_MAX ? `${one.slice(0, TAP_LABEL_MAX - 1).trimEnd()}…` : one;
}

/** The marker line for a tap on the button that showed `label`. */
export function tapMarkerLine(label: string): string {
  return `${PREFIX}${tapLabel(label)}"`;
}

/** The words a tap sends: the marker line, then the button's text. Text that already carries a marker is left as is. */
export function markTapped(label: string, text: string): string {
  return tapMarkerOf(text) === null ? `${tapMarkerLine(label)}\n${text}` : text;
}

/** The marker line at the very start of a text (leading blank space allowed), with its line break. */
const MARKER_LINE = /^\s*🔘 Sent by a tap on the button "([^"\n]*)"[ \t]*(?:\r?\n|$)/u;

/** The label of the tap that sent this text, or null when the text does not open with the marker (he typed it). */
export function tapMarkerOf(text: string): string | null {
  const m = MARKER_LINE.exec(text);
  return m ? (m[1] ?? "") : null;
}

/** The text without its opening marker line; a text with none comes back unchanged. */
export function stripTapMarker(text: string): string {
  return text.replace(MARKER_LINE, "");
}
