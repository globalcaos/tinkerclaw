import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
// FORK 2026-12-25 (owner check after the purple-line fix, spoken-split.ts): an automatic line plays only when
// findVoiceLineSpan finds ONE rendered reply with its words (strictLine), and that same span is what gets highlighted.
// The fix moved the text above the spoken line into a "▸ Commentary" fold, a second `.msg` in the same row. This proves,
// on real stored answers, that the line is still found exactly once, in the answer and not in the fold.
// app.ts is a browser entry with no harness, so the split block, the purple rules and the matcher are lifted out of it
// (as voice-browser-engine.test.ts does) and compiled with TypeScript (esbuild will not load under jsdom): what runs here is the page's own code.
import MarkdownIt from "markdown-it";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { splitAtSpokenLine } from "./spoken-split.js";

const file = ["tinker-ui/src", "src"].map((d) => join(process.cwd(), d, "app.ts")).find(existsSync);
const app = readFileSync(file!, "utf8");
const between = (from: string, to: string) => {
  const start = app.indexOf(from);
  const end = app.indexOf(to, start);
  expect([start > 0, end > start], from).toEqual([true, true]);
  return app.slice(start, end);
};
const js = (src: string) =>
  ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const SPEAKER = "Jarvis";
const parser = new MarkdownIt({ html: false, linkify: true, breaks: true });
const purpleRules = between(
  "const voiceName = voiceSpeakerName",
  "// FORK 2026-06-10 (amygdala retirement)",
);
const md = new Function(
  "parser",
  "voiceSpeakerName",
  `return (text) => { let h = parser.render(text); ${purpleRules}; return h; };`,
)(parser, SPEAKER) as (text: string) => string;

// The answer branch of the message renderer: from `let answerText` to the end of the split (first occurrence).
const splitBlock = js(between("let answerText = text;", "// FORK 2026-06-11 (fractal v3"));
const renderAnswer = new Function(
  "text",
  "voiceSpeakerName",
  "splitAtSpokenLine",
  "splitReasoningFromAnswer",
  "md",
  "msg",
  "foldAttrs",
  "ocIdAttrs",
  `const isThinking = false; const hasStructuredReasoning = true;
   ${splitBlock}
   return commentaryHtml + '<div class="msg assistant">' + md(answerText) + '</div>';`,
) as (...a: unknown[]) => string;
const rowHtml = (text: string) =>
  renderAnswer(
    text,
    SPEAKER,
    splitAtSpokenLine,
    () => ({ reasoning: "", answer: text }),
    md,
    { _uid: "m1" },
    () => "",
    () => "",
  );

const findSpan = new Function(
  "$",
  "automaticVoiceSession",
  "openChatSpeaks",
  `${js(between("function findVoiceLineSpan(", "/** Put the highlight"))}; return findVoiceLineSpan;`,
)(
  (id: string) => document.getElementById(id),
  () => "s",
  () => false,
) as (line: { session: string; text: string; caption?: string }) => HTMLElement | null;

function page(html: string) {
  document.body.innerHTML = `<div id="messages"><div class="msg-row">${html}</div></div>`;
}
/** What the voice needs: one span with the line's words, inside the answer bubble, not the fold. */
function voiceTarget(answer: string, line: string) {
  page(rowHtml(answer));
  const span = findSpan({ session: "s", text: line });
  const fold = document.querySelector(".narration-details");
  const before = document.querySelectorAll(".msg .jarvis-voice").length;
  page(`<div class="msg assistant">${md(answer)}</div>`); // the bubble as it was drawn before the fold
  const old = findSpan({ session: "s", text: line });
  return {
    found: span !== null,
    inAnswer: !!span && !span.closest(".msg-thinking") && !span.closest(".narration-details"),
    folded: fold !== null,
    spansNow: before,
    spansBefore: document.querySelectorAll(".msg .jarvis-voice").length,
    foundBefore: old !== null,
  };
}

// Two real answers from the TinkerClaw mega-chat (25 Dec 2026), with the line the `jarvis` script queued for each.
const WITH_LEAD = `Confirming on the live test hub that Desk1 and the Spark report the new version, before telling you the Spark fault is fixed.

Queueing the spoken line for this chat, about the Spark finding its missing Node again.

**Jarvis:** *The Spark can see Node again, sir. It was there all along, behind a wall the sandbox had built in front of it. I gather humans lose their spectacles in much the same way.*

Spark code tests work again: two real jobs passed after the update.

The held Desk1 low-disk update is released too; a real job ran there, and cancelling one left nothing running.

\`\`\`points
Spark code tests work again
Desk1 low-disk update released
\`\`\``;
const WITH_LEAD_LINE =
  "The Spark can see Node again, sir. It was there all along, behind a wall the sandbox had built in front of it. I gather humans lose their spectacles in much the same way.";
const NO_LEAD = `**Jarvis:** *Claude has capacity again, sir. The subscription reset arrived before the software intended to make it unnecessary.*

The 10% reserve still awaits deployment. I sent it back to the Thalamus worker for priority.

Low disk space stopped four background checks. I confirmed their unprotected copies remain frozen.`;
const NO_LEAD_LINE =
  "Claude has capacity again, sir. The subscription reset arrived before the software intended to make it unnecessary.";

describe("the spoken line is still found once after the fold", () => {
  it("an answer with narration above its line: folded, line found in the answer", () => {
    expect(voiceTarget(WITH_LEAD, WITH_LEAD_LINE)).toEqual({
      found: true,
      inAnswer: true,
      folded: true,
      spansNow: 1,
      spansBefore: 1,
      foundBefore: true,
    });
  });

  it("an answer that starts with its line: nothing folded, line found", () => {
    expect(voiceTarget(NO_LEAD, NO_LEAD_LINE)).toEqual({
      found: true,
      inAnswer: true,
      folded: false,
      spansNow: 1,
      spansBefore: 1,
      foundBefore: true,
    });
  });

  it("the folded words stay in the page", () => {
    page(rowHtml(WITH_LEAD));
    expect(document.querySelector(".narration-details .msg-thinking")?.textContent).toContain(
      "Queueing the spoken line for this chat",
    );
  });

  // Every line queued in the voice log, against the stored answer that holds it. The pairs are private chat text and
  // never enter the repo: VOICE_FOLD_PAIRS names a JSON file of {line, answer}; without it this case is skipped.
  const pairsFile = process.env.VOICE_FOLD_PAIRS;
  it.skipIf(!pairsFile || !existsSync(pairsFile))("every queued line in the voice log", () => {
    const pairs = JSON.parse(readFileSync(pairsFile!, "utf8")) as {
      id: string;
      line: string;
      answer: string;
    }[];
    const all = pairs.map((p) => ({ id: p.id, ...voiceTarget(p.answer, p.line) }));
    const regressed = all.filter((r) => r.foundBefore && !(r.found && r.inAnswer));
    const n = (f: (r: (typeof all)[number]) => boolean) => all.filter(f).length;
    console.log(
      `[voice-fold] pairs=${all.length} folded=${n((r) => r.folded)} foundBefore=${n((r) => r.foundBefore)} foundNow=${n((r) => r.found && r.inAnswer)} regressed=${regressed.length}`,
    );
    expect(regressed).toEqual([]);
  });
});
