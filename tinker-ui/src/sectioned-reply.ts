// FORK 2026-06-10 (amygdala retirement) — extracted from app.ts so the per-turn
// reply section split/render logic is unit-testable in isolation.
//
// HISTORY: the old design asked the model to structure every reply as three
// labelled sections (🧠 AMYGDALA → 💬 ANSWER → 🌿 FRACTAL) and the UI split them
// into separate bubbles (amygdala + fractal collapsed, answer expanded). The
// 🧠 AMYGDALA per-turn section is now RETIRED — the always-visible Amygdala side
// panel (gate-decision stream) is the feedback surface instead. The per-turn
// injection already dropped amygdala (app.ts buildInjectedPrompt now asks only
// for 💬 ANSWER → 🌿 FRACTAL), and the server no longer loads amygdala-prompt.md.
//
// This module is the last piece of the retirement: the UI must STOP carving a
// collapsed 🧠 amygdala bubble. Two things changed vs the old in-app code:
//   1. The splitter no longer recognises a 🧠/🫀 AMYGDALA marker as a section.
//      Any residual amygdala header the model still emits out of session-history
//      habit therefore falls into the pre-marker `other` text (or the answer
//      body) and renders inline as ordinary prose.
//   2. The renderer no longer fabricates a collapsed "🧠 amygdala" block out of
//      pre-answer narration (`sec.other`). That narration is folded INTO the
//      ANSWER bubble inline so nothing falls on the floor and nothing is hidden.
// 🌿 FRACTAL splitting + collapsed rendering is preserved exactly.

import { endsInsideCard } from "./cut-card.js";

export type SectionedReply = {
  answer?: string;
  /** FORK 2026-10-01 — the curiosity sense's extra: discoveries, a teaching step, a deep question (✨ DEEPER). */
  deeper?: string;
  /** FORK 2026-12-05 — ideas from the owner's liked videos (📡 RADAR), after ✨ DEEPER, in a bubble of their own. */
  radar?: string;
  fractal?: string;
  other?: string;
};

// Markers tolerate: optional markdown heading marks (#, ##, ###, ####), optional
// bold wrapping (** or __), optional colon, optional space between emoji and
// label, and (for the leading anchor) a sentence terminator so a marker glued to
// the previous sentence ("…resolved.💬 ANSWER") still splits — the terminator is
// kept with the preface via the `skip` offset in pushMarker below. See the app.ts
// git history (FORK 2026-05-24 / 2026-05-26) for the exact tolerance rationale.
//
// NOTE: there is deliberately NO amygdala marker here anymore. A 🧠 AMYGDALA
// header is no longer a recognised section; it falls through to `other`/answer.
const ANS_MARKER_RE =
  /(^|\n|[.!?])\s*#{0,4}\s*(?:\*\*|__)?\s*💬\s*(?:\*\*|__)?\s*ANSWER:?(?:\*\*|__)?:?\s*/i;
// FORK 2026-10-01 (the architect) — the curiosity sense adds its extra information in its own bubble with a
// yellow border, after the answer and before the reflection. Same tolerance as the markers around it.
const DEE_MARKER_RE =
  /(^|\n|[.!?])\s*#{0,4}\s*(?:\*\*|__)?\s*✨\s*(?:\*\*|__)?\s*DEEPER:?(?:\*\*|__)?:?\s*/i;
// FORK 2026-12-05 — the same tolerance for 📡 RADAR, the section that brings ideas from liked videos.
const RAD_MARKER_RE =
  /(^|\n|[.!?])\s*#{0,4}\s*(?:\*\*|__)?\s*📡\s*(?:\*\*|__)?\s*RADAR:?(?:\*\*|__)?:?\s*/i;
const FRA_MARKER_RE =
  /(^|\n|[.!?])\s*#{0,4}\s*(?:\*\*|__)?\s*🌿\s*(?:\*\*|__)?\s*FRACTAL(?:\s+ACTION)?:?(?:\*\*|__)?:?\s*/i;

// FORK 2026-08-15 — ONE predicate for "is this bubble the 🌿 FRACTAL section itself".
// app.ts had its own inline copy (`trimStart().startsWith("🌿 FRACTAL:")`) whose comment says it
// exists so "the real answer before a fractal isn't demoted to 'thinking'". That literal test
// recognised only the CLEAN-turn form. The per-turn injection mandates a second prefix for a
// reflection that actually did something — `🌿 FRACTAL ACTION:` — and it does not start with
// "🌿 FRACTAL:", so every reflection that DID work slipped past the very guard written to catch it.
// Anchored at the start of the text (not FRA_MARKER_RE, which also matches mid-body) and tolerant
// of the same heading/bold decoration as the markers above.
const FRACTAL_OPENER_RE =
  /^\s*#{0,4}\s*(?:\*\*|__)?\s*🌿\s*(?:\*\*|__)?\s*FRACTAL(?:\s+ACTION)?\s*:?/i;

/** True when this bubble OPENS with a 🌿 FRACTAL marker — i.e. it is the reflection block, not a reply. */
export function isFractalSectionText(text: string): boolean {
  return FRACTAL_OPENER_RE.test(text ?? "");
}

/** True when a reply must take the sectioned layout. Both render paths in app.ts ask this one question. */
export function isSectionedBubble(sec: SectionedReply | null): sec is SectionedReply {
  return !!sec && !!(sec.answer || sec.deeper || sec.radar || sec.fractal);
}

export function splitSectionedReply(text: string): SectionedReply | null {
  if (!text) {
    return null;
  }
  const ansIdx = text.search(ANS_MARKER_RE);
  const deeIdx = text.search(DEE_MARKER_RE);
  const radIdx = text.search(RAD_MARKER_RE);
  const fraIdx = text.search(FRA_MARKER_RE);
  if (ansIdx < 0 && deeIdx < 0 && radIdx < 0 && fraIdx < 0) {
    return null;
  }
  // Split by whichever markers exist, in order of appearance.
  type Key = "answer" | "deeper" | "radar" | "fractal";
  const markers: { key: Key; start: number; hdrLen: number }[] = [];
  const pushMarker = (idx: number, key: Key, re: RegExp) => {
    if (idx < 0) {
      return;
    }
    const m = text.slice(idx).match(re);
    if (!m) {
      return;
    }
    // If the anchor captured a sentence terminator (`.`/`!`/`?`), that character
    // belongs to the previous sentence's preface, not the marker. Shift the
    // marker start one byte forward and trim its header length so the period
    // stays with the narration when we slice the preface.
    const prefix = m[1] ?? "";
    const skip = prefix && /[.!?]/.test(prefix) ? 1 : 0;
    markers.push({ key, start: idx + skip, hdrLen: m[0].length - skip });
  };
  pushMarker(ansIdx, "answer", ANS_MARKER_RE);
  pushMarker(deeIdx, "deeper", DEE_MARKER_RE);
  pushMarker(radIdx, "radar", RAD_MARKER_RE);
  pushMarker(fraIdx, "fractal", FRA_MARKER_RE);
  markers.sort((a, b) => a.start - b.start);
  const result: SectionedReply = {};
  const preface = text.slice(0, markers[0]?.start ?? 0).trim();
  if (preface) {
    result.other = preface;
  }
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    if (!m) {
      continue;
    }
    const bodyStart = m.start + m.hdrLen;
    const bodyEnd = markers[i + 1]?.start ?? text.length;
    const body = text.slice(bodyStart, bodyEnd).trim();
    if (body) {
      result[m.key] = body;
    }
  }
  return result;
}

// Strip any standalone section-marker line the model echoed inside a body. The
// splitter consumes only the FIRST occurrence of each marker; if the model
// echoes one inline ("see the 💬 ANSWER section above") the duplicate stays as
// plain prose and would leak into the rendered bubble. This also strips a bare
// 🧠/🫀 AMYGDALA header the model may still emit from session-history habit, so
// the residual gut-read text renders as clean inline prose with no "🧠 AMYGDALA:"
// label rather than a literal marker line. A residual marker leaks in TWO ways:
// (a) ALONE on its own line, and (b) GLUED into the middle of a sentence (e.g.
// "Body. 💬 ANSWER restated mid-text." or an inline echo "…in the 💬 ANSWER
// above…"). The regex matches BOTH: a leading boundary of start | newline |
// whitespace and NO trailing newline/end lookahead. It stays emoji+label anchored
// (the emoji MUST precede the label) so ordinary prose like "the answer is 42" is
// NEVER matched. The replace callback below preserves the surrounding text shape.
const RESIDUAL_MARKER_RE =
  /(^|\n|\s)\s*#{0,4}\s*(?:\*\*|__)?\s*(?:💬\s*(?:\*\*|__)?\s*ANSWER|✨\s*(?:\*\*|__)?\s*DEEPER|📡\s*(?:\*\*|__)?\s*RADAR|🧠\s*(?:\*\*|__)?\s*AMYGDALA|🫀\s*(?:\*\*|__)?\s*AMYGDALA|🌿\s*(?:\*\*|__)?\s*FRACTAL(?:\s+ACTION)?)\s*:?\s*(?:\*\*|__)?\s*:?/gi;
export function scrubResidualSectionMarkers(text: string): string {
  // Preserve the captured leading boundary so surrounding words/lines don't fuse:
  // a newline stays a newline (standalone-line marker), any other whitespace
  // collapses to a single space (mid-line marker → "Body. restated mid-text."),
  // and a start-of-string boundary (no prefix) is dropped.
  return text.replace(RESIDUAL_MARKER_RE, (_match, prefix: string | undefined) => {
    if (prefix === "\n") return "\n";
    if (prefix && /\s/.test(prefix)) return " ";
    return "";
  });
}

// Separate a leading run of inter-tool NARRATION from the answer body. With the
// tinker-bridge brain, Claude Code emits between-step narration ("let me check X",
// "let me pull Y") as VISIBLE TEXT that fuses into the SAME block as the final
// answer, so the narration shows at the top of the answer bubble. This pure,
// dependency-free, content-local heuristic peels ONLY the leading run of complete
// first-person action sentences at the very start of the text. It is conservative
// by construction: it never blanks the answer, and if the first sentence is not
// narration it is a pure no-op.
const NARRATION_OPENERS = [
  "let me",
  "i'll",
  "i will",
  "now i ",
  "now let me",
  "next i ",
  "next, i",
  "next let me",
  "first i ",
  "first, i",
  "first let me",
];
// Closings / answer-content phrases that share a "let me …" opener but are NOT
// inter-tool narration — never peel these.
const NARRATION_EXCLUDE = [
  "let me know",
  "let me explain",
  "let me clarify",
  "let me summari",
  "let me show",
  "let me walk",
];
const NARRATION_ACTION_VERBS = new Set([
  "check",
  "pull",
  "look",
  "read",
  "verify",
  "confirm",
  "inspect",
  "trace",
  "grep",
  "search",
  "run",
  "open",
  "see",
  "find",
  "get",
  "start",
  "scan",
  "fetch",
  "query",
  "test",
  "examine",
  "gather",
  "probe",
  "dig",
  "review",
  "write",
  "build",
  "load",
]);
function isNarrationSentence(sentence: string): boolean {
  const s = sentence.trim().toLowerCase();
  if (!s || s.length > 200) {
    return false;
  }
  if (NARRATION_EXCLUDE.some((ex) => s.startsWith(ex))) {
    return false;
  }
  if (!NARRATION_OPENERS.some((op) => s.startsWith(op))) {
    return false;
  }
  // Must contain at least one action verb token to count as inter-tool narration.
  const words = s.split(/[^a-z']+/);
  return words.some((w) => NARRATION_ACTION_VERBS.has(w));
}
export function splitLeadingNarration(text: string): { narration: string; answer: string } {
  if (!text) {
    return { narration: "", answer: text };
  }
  // Split into sentences on a terminator boundary; keep it simple — if there is
  // no split point the whole text is a single "sentence".
  const sentences = text.split(/(?<=[.!?])\s+/);
  let n = 0;
  while (n < sentences.length && isNarrationSentence(sentences[n] ?? "")) {
    n++;
  }
  // No leading narration → pure no-op.
  if (n === 0) {
    return { narration: "", answer: text };
  }
  // GUARD: every sentence is narration (no trailing non-narration answer) →
  // never blank the answer; return it whole as the answer.
  if (n >= sentences.length) {
    return { narration: "", answer: text };
  }
  const narration = sentences.slice(0, n).join(" ").trim();
  const answer = sentences.slice(n).join(" ").trim();
  return { narration, answer };
}

// FORK 2026-06-24: split INTERLEAVED reasoning/working-notes from the final answer inside ONE
// coalesced assistant blob (cc-bridge fuses a whole turn into one text block; splitLeadingNarration
// only peeled a LEADING run). Two passes, both conservative — never blanks the answer, and never
// hides substantive content unless a CONFIDENT conclusion anchor is present.
const CONCLUSION_ANCHOR_RES: RegExp[] = [
  /(?:^|\n)#{1,4}\s+\S/, // markdown heading
  /(?:^|\n)\s*\d+[.)]\s+\S/, // numbered list item
  /(?:^|\n)---+\s*(?:\n|$)/, // horizontal rule
  /(?:^|\n)\s*\*\*[A-Z][^*\n]{1,40}:\*\*/, // **Bold label:** line
  /(?:^|\n)\s*(?:bottom line|in short|to sum up|in summary|recommendation|tl;dr)\b/i, // recap phrase
];

function findConclusionAnchor(text: string): number {
  // The conclusion BEGINS at its anchor, so among anchors in the back half we want the
  // EARLIEST one (e.g. a numbered list folds at item "1.", not the last item). Requiring
  // the anchor to sit past the midpoint keeps an early heading/list from swallowing the
  // whole turn while still capturing a genuine concluding section.
  const half = Math.floor(text.length / 2);
  let best = -1;
  for (const re of CONCLUSION_ANCHOR_RES) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    let m: RegExpExecArray | null;
    while ((m = g.exec(text))) {
      const pos = m[0][0] === "\n" ? m.index + 1 : m.index;
      if (pos >= half && (best === -1 || pos < best)) best = pos;
      if (m.index === g.lastIndex) g.lastIndex++;
    }
  }
  return best;
}

// FORK 2026-08-16: some chats still showed a short final message as the answer and collapsed
// the rest — THE ANCHOR FOLD NEVER CHECKED WHAT IT WAS HIDING.
//
// findConclusionAnchor answers "where might a conclusion start?". The branch below then treated
// everything before it as working notes and collapsed it into "▸ Commentary" — without ever asking
// whether that head LOOKS like working notes. Any reply that opens with substance and only reaches
// a heading, a numbered list or a **Bold label:** past its midpoint got its opening buried.
//
// Measured over the 45 most recently active sessions: 24 folds fired, 23 of them hid MORE than they
// showed (worst: 11,059 chars hidden behind 435 shown), and the narration char-share of the hidden
// head was BELOW 0.1 in 24 of 24. Not one fold in the sample was hiding actual narration. Among them
// is the exact case the 2026-08-09 fork note recorded and only half-fixed: "the architect — you're right,
// and the sharpest evidence is from tonight's own wind-down" — 4,177 hidden, 2,178 shown.
//
// So the anchor stays as the WHERE and gains a WHETHER: fold only when the head is predominantly the
// "let me check X" register this was built to peel. The measured gap is wide enough that any
// threshold in (0.1, 0.5] separates every observed case; 0.5 is the conservative end of it.
const WORKING_NOTES_MIN_SHARE = 0.5;
function isWorkingNotes(head: string): boolean {
  const sentences = head.split(/(?<=[.!?])\s+/);
  let narrationChars = 0;
  let total = 0;
  for (const s of sentences) {
    const len = s.trim().length;
    if (!len) continue;
    total += len;
    if (isNarrationSentence(s)) narrationChars += len;
  }
  return total > 0 && narrationChars / total >= WORKING_NOTES_MIN_SHARE;
}

export function splitReasoningFromAnswer(text: string): { reasoning: string; answer: string } {
  if (!text || !text.trim()) {
    return { reasoning: "", answer: text };
  }
  const anchor = findConclusionAnchor(text);
  if (anchor > 0) {
    const head = text.slice(0, anchor).trim();
    const tail = text.slice(anchor).trim();
    // The sentence-level fallback below still peels any genuine "let me check X" run, so a head that
    // fails this test is not ignored — it is just no longer hidden wholesale.
    if (tail && isWorkingNotes(head)) {
      return { reasoning: head, answer: scrubResidualSectionMarkers(tail) };
    }
  }
  const sentences = text.split(/(?<=[.!?])\s+/);
  const narration: string[] = [];
  const answer: string[] = [];
  for (const s of sentences) {
    (isNarrationSentence(s) ? narration : answer).push(s);
  }
  if (answer.length === 0) {
    return { reasoning: "", answer: text };
  }
  if (narration.length === 0) {
    return { reasoning: "", answer: text };
  }
  return {
    reasoning: narration.join(" ").trim(),
    answer: scrubResidualSectionMarkers(answer.join(" ").trim()),
  };
}

// Render a split reply into HTML. `md` (markdown→HTML) and `esc` (HTML-escape)
// are injected so this module stays free of the DOM/markdown-it dependencies in
// app.ts and remains unit-testable.
//
// Visual order: ANSWER (expanded) → FRACTAL (collapsed). The retired 🧠 AMYGDALA
// section is gone: pre-marker narration (sec.other) folds INTO the answer bubble
// inline instead of a collapsed reasoning surface, and no amygdala block is ever
// fabricated.
// FORK 2026-08-11: the button at the end of the expanded fractal reasoning was still
// missing — `anchorAttr` carries the ` data-fractal-parent-run="…"` tag that
// app.ts computes for answer bubbles. It is threaded in because THIS renderer returns
// early at its call site (app.ts `h += renderSectionedReply(...); return h;`), BEFORE the
// code that emits that attribute on the plain-markdown path. Consequence, unnoticed since
// the sectioned layout landed: every sectioned reply — i.e. every reply with a 🌿 section,
// which is nearly all of them — produced an UNTAGGED bubble. Two things broke on it:
//   1. the fractal dock's anchor lookup found nothing and fell back to `fractal-orphan`,
//      appending the verdict to the BOTTOM of the chat instead of under its own answer;
//   2. the level-3 transcript graft keyed off the same attribute and mounted nowhere.
// The tag goes on the <details> itself so the graft can select it directly.
const TRAILING_CARD_RE = /(```html-render[ \t]*\r?\n[\s\S]*```)\s*$/;

/**
 * The closing card at the end of a ✨ DEEPER or 📡 RADAR body: where it starts, and its fenced source.
 * A body that ends INSIDE an open card (still streaming, or cut across bubbles by a writer,
 * cut-card.ts) gets its fence closed here, so the card draws as a card after the bubble instead of
 * as escaped source inside it.
 */
export function trailingCard(body: string): { at: number; fence: string } | null {
  const m = body.match(TRAILING_CARD_RE);
  if (m && m.index !== undefined) {
    return { at: m.index, fence: m[1] ?? "" };
  }
  if (!endsInsideCard(body)) {
    return null;
  }
  const at = body.lastIndexOf("```html-render");
  return { at, fence: body.slice(at).trimEnd() + "\n```" };
}

export function renderSectionedReply(
  sec: SectionedReply,
  elapsed: string,
  md: (text: string) => string,
  esc: (s: string) => string,
  anchorAttr = "",
  // FORK 2026-09-06: the caller owns fold persistence; an empty key disables it.
  foldAttrs: (key: string) => string = () => "",
  foldKey = "",
  // FORK 2026-10-03: the served row's history identity (app.ts `ocIdAttrs`):
  // ` data-oc-id="…" data-oc-part="<part>"`, or "" for a client-written bubble. A served sectioned
  // answer used to carry none, so every census that tells a served row from a client-written one by
  // that attribute counted it as client-written. Only the parts drawn as bubbles carry it (the answer,
  // the deeper and radar bubbles): the Commentary and 🌿 bodies sit in folds that are usually closed, and
  // Chromium reports a box for a closed fold's content, so a stamped fold body could become the row
  // the reload anchor names (review round 1).
  idAttrs: (part: string) => string = () => "",
): string {
  let h = "";
  // Pre-marker narration (sec.other) PLUS any leading inter-tool narration peeled
  // off the answer body itself (tinker-bridge emits "let me check X" between steps as
  // visible text fused into the same block as the final answer) are surfaced in a
  // collapsed Commentary block ABOVE the answer bubble — not folded inline. The
  // retired 🧠 AMYGDALA section is gone; this is a plain reasoning-style surface,
  // never a fabricated amygdala block.
  // When sec.answer exists: peel leading narration from the answer body.
  // When sec.answer absent: sec.other IS the answer body — peel narration from it so
  // "let me X" sentences go into Commentary rather than inflating the answer div.
  // Do NOT include sec.other directly in leadingNarration: that was the old double-render
  // bug (sec.other appeared in Commentary AND in answerBody simultaneously).
  const peel = sec.answer
    ? splitLeadingNarration(sec.answer)
    : sec.other
      ? splitLeadingNarration(sec.other)
      : { narration: "", answer: "" };
  const leadingNarration = sec.answer
    ? [sec.other, peel.narration].filter(Boolean).join("\n\n")
    : peel.narration;
  // Answer body: de-narrated text in both cases. Fallback to sec.other only if
  // splitLeadingNarration returned empty answer (its all-narration guard prevents this
  // in practice, but it is a safety net against blanking the answer).
  const answerBody = sec.answer
    ? peel.answer
    : sec.other && (sec.fractal || sec.deeper || sec.radar)
      ? peel.answer || sec.other
      : undefined;
  if (leadingNarration) {
    h +=
      `<details class="reasoning-group narration-details${""}"${foldAttrs(foldKey ? `c:${foldKey}` : "")}>` +
      `<summary class="reasoning-header">▸ Commentary</summary>` +
      `<div class="reasoning-content">` +
      `<div class="msg assistant msg-thinking">` +
      `<span class="thinking-label">Commentary:</span> ${md(scrubResidualSectionMarkers(leadingNarration))}` +
      `</div></div></details>`;
  }
  if (answerBody) {
    h += `<div class="msg assistant"${idAttrs("main")}>${md(scrubResidualSectionMarkers(answerBody))}${elapsed}</div>`;
  } else if (sec.other && !sec.fractal && !sec.deeper && !sec.radar && !leadingNarration) {
    // No markers at all and nothing peeled — fall back to raw.
    h += `<div class="msg assistant"${idAttrs("main")}>${md(sec.other)}${elapsed}</div>`;
  }
  // The compacted fractal view shows a one-line content summary; if the turn
  // changed an internal md (or code) file, that is surfaced FIRST (📝 file —
  // change) and styled distinctly so a file mutation never hides behind a
  // generic label.
  const detectFileChange = (t: string): { file: string; change: string } | null => {
    const verb = /\b(chang|updat|edit|wrote|writ|modif|append|added|creat|remov|delet)/i;
    const fileRe = /([\w./-]+\.(?:md|markdown|ts|tsx|js|mjs|json|py|css|sh))/i;
    for (const raw of t.split("\n")) {
      const fm = fileRe.exec(raw);
      if (fm && verb.test(raw)) {
        const change = raw
          .replace(/[*_`#>]/g, "")
          .replace(/^\s*[-+]\s*/, "")
          .trim();
        return { file: fm[1], change: change.length > 110 ? change.slice(0, 110) + "…" : change };
      }
    }
    return null;
  };
  const firstLine = (t: string): string => {
    for (const raw of t.split("\n")) {
      const ln = raw.replace(/[*_`#>]/g, "").trim();
      if (ln && !/^[-=]{2,}$/.test(ln)) return ln.length > 90 ? ln.slice(0, 90) + "…" : ln;
    }
    return "";
  };
  const artifactSummary = (t: string, fallback: string): { html: string; cls: string } => {
    const fc = detectFileChange(t);
    if (fc) {
      return {
        html: `📝 <strong>${esc(fc.file)}</strong> — ${esc(fc.change)}`,
        cls: " artifact-filechange",
      };
    }
    const ln = firstLine(t);
    return { html: ln ? esc(ln) : fallback, cls: "" };
  };
  // FORK 2026-10-31 — the closing card follows the last section, so the split leaves it in that body. It is
  // the whole reply's summary, not part of the extra: it goes after the bubbles, once.
  // FORK 2026-12-05 — 📡 RADAR comes after ✨ DEEPER, so its body is asked first; a reply that wrote the
  // two the other way round still ends its deeper body on the card.
  const radarCard = sec.radar ? trailingCard(sec.radar) : null;
  const deeperCard = !radarCard && sec.deeper ? trailingCard(sec.deeper) : null;
  if (sec.deeper) {
    const deeperBody = deeperCard ? sec.deeper.slice(0, deeperCard.at).trim() : sec.deeper;
    // Expanded, not folded: this is the part the architect asked to SEE (2026-10-01).
    if (deeperBody) {
      h +=
        `<div class="msg assistant msg-deeper"${idAttrs("deeper")}>` +
        `<div class="deeper-label">✨ Deeper</div>${md(scrubResidualSectionMarkers(deeperBody))}</div>`;
    }
  }
  if (sec.radar) {
    const radarBody = radarCard ? sec.radar.slice(0, radarCard.at).trim() : sec.radar;
    if (radarBody) {
      h +=
        `<div class="msg assistant msg-radar"${idAttrs("radar")}>` +
        `<div class="radar-label">📡 Radar</div>${md(scrubResidualSectionMarkers(radarBody))}</div>`;
    }
  }
  const card = radarCard ?? deeperCard;
  if (card) {
    h += `<div class="msg assistant"${idAttrs("card")}>${md(card.fence)}</div>`;
  }
  if (sec.fractal) {
    const s = artifactSummary(sec.fractal, "<em>Fractal</em> — reflection");
    h +=
      `<details class="fractal-details"${anchorAttr}${foldAttrs(foldKey ? `f:${foldKey}` : "")}>` +
      `<summary class="fractal-summary${s.cls}">🌿 ${s.html}</summary>` +
      `<div class="msg msg-fractal">${md(sec.fractal)}</div>` +
      `</details>`;
  }
  return h;
}
