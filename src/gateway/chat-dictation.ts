// FORK 2026-12-20: each dictated word carries its confidence and the other probable readings, so the
// model can pick the most likely meaning. A prompt dictated in the Tinker composer carries, on the
// optional chat.send field `dictation`, the words the recognizer was unsure of: each with the
// passage it sits in, its confidence and the other readings the recognizer weighed. This renders
// them as a short note under the message in BodyForAgent ONLY. Body (what the bubble and the
// history show) stays as typed, and the note is part of this one new user message, so every
// earlier turn keeps its bytes and the cached prefix is untouched.

export type ChatSendDictation = {
  /** The language he picked for the take ("ca", "es-ES", ...). */
  lang: string;
  /** The recognizer that scored the words, e.g. "whisper large-v3". */
  engine: string;
  /** How many dictated words were scored in all. */
  heard: number;
  unsure: Array<{
    /** The word as it stands in the message. */
    w: string;
    /** The recognizer's probability for it, in percent (uncalibrated). */
    c: number;
    /** "low" = very unsure (red in the composer), "doubt" = reasonable doubt (orange). */
    l: "low" | "doubt";
    /** The other readings the recognizer weighed for this word, best first. */
    a: string[];
    /** The passage around the word, the word itself wrapped in ⟦ ⟧. */
    ctx: string;
  }>;
};

const LANGUAGE_NAMES: Record<string, string> = {
  en: "English",
  es: "Spanish",
  ca: "Catalan",
};

const clean = (text: string) => text.replace(/[\r\n\t]+/g, " ").trim();

/** The note for the model, or "" when nothing was unsure. */
export function renderDictationForAgent(dictation: ChatSendDictation | undefined): string {
  if (!dictation || dictation.unsure.length === 0) {
    return "";
  }
  const code = clean(dictation.lang).split("-")[0].toLowerCase();
  const language = LANGUAGE_NAMES[code] ?? clean(dictation.lang);
  const unsure = dictation.unsure.length;
  const lines = dictation.unsure.map((u) => {
    const level = u.l === "low" ? "very unsure" : "some doubt";
    const others = u.a.map(clean).filter(Boolean);
    const heardAs = others.length ? `; also heard: ${others.join(" | ")}` : "";
    return `- «${clean(u.ctx)}» ${Math.round(u.c)}% (${level})${heardAs}`;
  });
  return [
    `[Voice dictation, ${language}, ${clean(dictation.engine)}: ${unsure} of ${dictation.heard} dictated words are unsure. ` +
      "The message above is what the recognizer wrote. Each line gives an unsure word in its passage, " +
      "the recognizer's confidence, and the other readings it weighed. Take the meaning he most likely said; " +
      "ask only when a name, number or action stays ambiguous.]",
    ...lines,
  ].join("\n");
}

// The note is stored in the transcript with the agent's body; the history shows the message as typed.
const DICTATION_NOTE = /\n\n\[Voice dictation, [^\n]*\](?:\n- «[^\n]*)*\s*$/;

/** The message without the dictation note that renderDictationForAgent appended. */
export function stripDictationNote(text: string): string {
  return text.replace(DICTATION_NOTE, "");
}
