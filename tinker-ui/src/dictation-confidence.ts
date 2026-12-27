// FORK 2026-12-20 (owner): dictated words carry a confidence and the other probable readings.
// Red = very unsure, orange = reasonable doubt, the normal colour = sure. Chrome's recognizer
// still writes the live text while he speaks; when the take ends the page sends the recording to
// the word-confidence recognizer (extensions/tinkerclaw-tinker/dictation-asr), and its words
// replace the take's text if he has not touched it since. Then each word keeps its confidence
// and alternatives through his edits, and the unsure ones ride to the model on chat.send.
//
// This module holds the PURE rules: the thresholds, where each word sits in the text, how the
// marks survive an edit, the overlay's HTML and the chat.send field. app.ts owns the DOM.

/** One word as the recognizer returns it. */
export type AsrWord = { w: string; p: number; dis: boolean; alts: string[] };

export type ConfidenceLevel = "low" | "doubt" | "sure";

/** A scored word at its place in the composer text (UTF-16 offsets, end exclusive). */
export type WordMark = {
  /** Take number and place in the take, kept through edits ("3:12"). */
  id: string;
  start: number;
  end: number;
  word: string;
  /** The recognizer's probability, 0..1. */
  p: number;
  level: ConfidenceLevel;
  /** A competing reading existed (beam or Chrome). */
  dis: boolean;
  alts: string[];
};

/**
 * Thresholds on Whisper's word probability, per language. Measured on the owner's own speech
 * (dictation-asr/calibrate.py; the numbers and the clips they came from are in its report). A word
 * below `low` is red; below `doubt`, or read differently by a competing beam hypothesis while
 * below `beamDoubt`, is orange.
 */
export const CONFIDENCE_THRESHOLDS: Record<
  string,
  { low: number; doubt: number; beamDoubt: number }
> = {
  // es: 378 words from 9 of his Spanish voice notes, large-v3 as the reference, 2026-12-20.
  // Red words were wrong 53 % of the time, orange 15 %, white 0.4 %; 96 % of errors coloured.
  // en and ca have no recordings yet and start from the es fit; the per-send feedback rows
  // (dictation-calibration.jsonl) refit them.
  en: { low: 0.53, doubt: 0.95, beamDoubt: 0.95 },
  es: { low: 0.53, doubt: 0.95, beamDoubt: 0.95 },
  ca: { low: 0.53, doubt: 0.95, beamDoubt: 0.95 },
};

export function confidenceLevel(word: Pick<AsrWord, "p" | "dis">, lang: string): ConfidenceLevel {
  const t = CONFIDENCE_THRESHOLDS[lang.split("-")[0].toLowerCase()] ?? CONFIDENCE_THRESHOLDS.en;
  if (word.p < t.low) return "low";
  if (word.p < t.doubt || (word.dis && word.p < t.beamDoubt)) return "doubt";
  return "sure";
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const strip = (w: string) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
const key = (w: string) => strip(w).toLowerCase();

/**
 * Chrome heard the same take on its own. Where its word differs from Whisper's at the same place
 * (same position between two words both agree on), Chrome's word is one more reading: it joins the
 * alternatives and the word counts as disputed.
 */
export function withBrowserReading(words: AsrWord[], browserText: string): AsrWord[] {
  const theirs = browserText.split(/\s+/).filter((w) => key(w));
  const ours = words.map((w) => key(w.w));
  const out = words.map((w) => ({ ...w, alts: [...w.alts] }));
  // Longest common subsequence on the word keys, then a 1:1 swap between agreed anchors.
  const n = ours.length;
  const m = theirs.length;
  if (n === 0 || m === 0 || n * m > 400_000) return out;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        ours[i] === key(theirs[j]!)
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  const flush = (i0: number, i1: number, j0: number, j1: number) => {
    if (i1 - i0 !== j1 - j0) return;
    for (let k = 0; k < i1 - i0; k++) {
      const word = out[i0 + k]!;
      const reading = strip(theirs[j0 + k]!);
      word.alts = [reading, ...word.alts.filter((a) => key(a) !== reading.toLowerCase())];
      word.dis = true;
    }
  };
  let gi = 0;
  let gj = 0;
  while (i < n && j < m) {
    if (ours[i] === key(theirs[j]!)) {
      flush(gi, i, gj, j);
      i++;
      j++;
      gi = i;
      gj = j;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i++;
    else j++;
  }
  flush(gi, n, gj, m);
  return out;
}

/**
 * Where each recognized word sits in `text` (the take as written into the box, after spoken
 * punctuation and capitals). Words are found in order, case-insensitively; a word the formatting
 * turned into punctuation ("comma") is simply not found and gets no mark.
 */
export function placeWords(
  text: string,
  offset: number,
  words: AsrWord[],
  lang: string,
  take = 0,
): WordMark[] {
  const marks: WordMark[] = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (const word of words) {
    const bare = strip(word.w);
    if (!bare) continue;
    let at = lower.indexOf(bare.toLowerCase(), from);
    // Only a whole word counts: "a" must not match inside "pallet".
    while (
      at >= 0 &&
      ((at > 0 && WORD_CHAR.test(text[at - 1]!)) ||
        (at + bare.length < text.length && WORD_CHAR.test(text[at + bare.length]!)))
    ) {
      at = lower.indexOf(bare.toLowerCase(), at + 1);
    }
    if (at < 0) continue;
    marks.push({
      id: `${take}:${marks.length}`,
      start: offset + at,
      end: offset + at + bare.length,
      word: text.slice(at, at + bare.length),
      p: word.p,
      level: confidenceLevel(word, lang),
      dis: word.dis,
      alts: word.alts.filter((a) => strip(a).toLowerCase() !== bare.toLowerCase()),
    });
    from = at + bare.length;
  }
  return marks;
}

/** True when the mark still names exactly its word in `value`, as a whole word. */
export function markHolds(mark: WordMark, value: string): boolean {
  return (
    value.slice(mark.start, mark.end) === mark.word &&
    !(mark.start > 0 && WORD_CHAR.test(value[mark.start - 1]!)) &&
    !(mark.end < value.length && WORD_CHAR.test(value[mark.end]!))
  );
}

/**
 * The marks after `before` became `after` (one edit: typing, a paste, a cut). Marks before the
 * changed stretch stay, marks after it move by the length change, and a mark the edit touched or
 * glued to another word is dropped: the word is his now, so it is sure.
 */
export function reanchorMarks(marks: WordMark[], before: string, after: string): WordMark[] {
  if (before === after) return marks;
  let head = 0;
  const max = Math.min(before.length, after.length);
  while (head < max && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < max - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
    tail++;
  }
  const changedEnd = before.length - tail;
  const delta = after.length - before.length;
  const out: WordMark[] = [];
  for (const mark of marks) {
    let moved: WordMark | null = null;
    if (mark.end <= head) moved = mark;
    else if (mark.start >= changedEnd) {
      moved = { ...mark, start: mark.start + delta, end: mark.end + delta };
    }
    if (moved && markHolds(moved, after)) out.push(moved);
  }
  return out;
}

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The overlay's HTML: the whole text, unsure words in their colour. A trailing newline gets a
 *  space so the overlay's last line has the same height as the textarea's. */
export function overlayHtml(value: string, marks: WordMark[]): string {
  let html = "";
  let at = 0;
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    if (mark.level === "sure" || mark.start < at) continue;
    html += escape(value.slice(at, mark.start));
    html += `<span class="dict-${mark.level}">${escape(value.slice(mark.start, mark.end))}</span>`;
    at = mark.end;
  }
  html += escape(value.slice(at));
  return value.endsWith("\n") ? `${html} ` : html;
}

/** What chat.send carries in `dictation` (gateway chat-dictation.ts), or null with nothing unsure. */
export function dictationField(
  message: string,
  marks: WordMark[],
  lang: string,
  engine: string,
): {
  lang: string;
  engine: string;
  heard: number;
  unsure: Array<{ w: string; c: number; l: "low" | "doubt"; a: string[]; ctx: string }>;
} | null {
  const live = marks.filter((m) => markHolds(m, message));
  const unsure = live
    .filter((m) => m.level !== "sure")
    .slice(0, 400)
    .map((m) => ({
      w: m.word.slice(0, 80),
      c: Math.round(m.p * 100),
      l: m.level as "low" | "doubt",
      a: m.alts.slice(0, 3).map((a) => a.slice(0, 80)),
      ctx: passage(message, m),
    }));
  if (unsure.length === 0) return null;
  return { lang, engine, heard: live.length, unsure };
}

/** Up to six words either side of the mark, the word itself in ⟦ ⟧. */
function passage(text: string, mark: WordMark): string {
  const before = text.slice(Math.max(0, mark.start - 160), mark.start).split(/\s+/);
  const after = text.slice(mark.end, mark.end + 160).split(/\s+/);
  const left = before.slice(-7).join(" ").trimStart();
  const right = after.slice(0, 7).join(" ").trimEnd();
  const lead = mark.start - left.length > 0 ? "…" : "";
  const trail = mark.end + right.length < text.length ? "…" : "";
  return `${lead}${left}⟦${mark.word}⟧${right}${trail}`.replace(/\s+/g, " ").slice(0, 400);
}

/**
 * The calibration record of one send: for every word the recognizer scored in this draft, its
 * probability, whether a competing reading existed, and whether it reached Send unchanged. A word
 * he corrected or deleted before sending counts as misheard. No words, only numbers, are kept.
 */
export function calibrationRows(
  placed: WordMark[],
  sent: WordMark[],
  message: string,
): Array<{ p: number; dis: boolean; kept: boolean }> {
  const kept = new Set(sent.filter((m) => markHolds(m, message)).map((m) => m.id));
  return placed.map((m) => ({ p: m.p, dis: m.dis, kept: kept.has(m.id) }));
}
