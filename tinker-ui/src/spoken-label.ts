// FORK 2026-12-19. Title of the tool row for a spoken line (`jarvis "…"` or the tts tool).
// It used to cut the sentence at 80 characters and close the quote right after the cut, so
// "…the one that built" read as a thought that stopped. The owner took it for exactly that on
// Qwen turns (the models that write no sentence before the call get this title). Keep the
// whole line; when it must be cut, say so with "…" outside the quote.

const MAX_SPOKEN = 150;

export function spokenLabel(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) {
    return "Speaking a response out loud";
  }
  if (line.length <= MAX_SPOKEN) {
    return `Saying out loud: "${line}"`;
  }
  const cut = line.slice(0, MAX_SPOKEN);
  const word = cut.lastIndexOf(" ");
  return `Saying out loud: "${(word > 100 ? cut.slice(0, word) : cut).trimEnd()}…"`;
}

/** The spoken text of a `jarvis "…"` / `jarvis '…'` command; escaped quotes stay inside. */
export function spokenFromCommand(cmd: string): string {
  const m = cmd.match(/^jarvis\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/);
  if (!m) {
    return "";
  }
  return m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? "");
}
