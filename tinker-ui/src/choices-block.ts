// FORK 2026-12-06 (choice buttons) — an agent's question, drawn as buttons the owner can tap.
//
// The agent writes a fenced block with the language `choices` (the rule it follows is in
// extensions/tinkerclaw-tinker-bridge/prompts/narration-contract.md, <choice_buttons>):
//
//     ```choices
//     ? Merge the branch now?
//     * Merge now => Merge feat/x into develop now
//     Wait for the tests
//     No
//     ```
//
// An optional first line `? question`, then one option per line; a leading `*` marks the one the
// agent recommends, and `label => text` sends `text` in place of the label. A tap sends the text as
// the owner's next prompt, exactly as if he had typed it (app.ts sendOwnerTap).
//
// FORK 2026-12-06 (choice buttons, review round 1) — the guards read his prompt as evidence, so an
// agent must not choose words he never saw: a text that differs from its label is drawn under it
// (`.choice-send`), and a block with a command in any option (isCommandLikeChoice) is not drawn as
// buttons at all.
//
// Three parts, all pure:
//   1. drawChoicesBlocks — the markdown-it fence rule. A `choices` fence draws INERT buttons (every
//      one `disabled`), because md() feeds many surfaces besides the chat. A fence still open (the
//      answer is streaming) draws a quiet pending pill; one with fewer than 2 options stays code.
//   2. settleChoices — chat-units.ts rewrites a chat row's HTML into LIVE or ANSWERED, from the
//      owner prompt that follows it. The state is a pure function of the transcript: a reload draws
//      the same thing, and nothing is stored.
//   3. parseChoices / choicesHtml — the reading rules and the markup. The markup is a contract with
//      the screenshot script of the second lane: keep the class and attribute names.
import type MarkdownIt from "markdown-it";

export type ChoiceOption = { label: string; send: string; recommended: boolean };
export type ParsedChoices = { question: string | null; options: ChoiceOption[] };
/** `live`: nobody answered yet. `answered`: the owner's next prompt, as he wrote it. */
export type ChoicesState = { kind: "live" } | { kind: "answered"; text: string };

/** The fence language, matched exactly (`choices extra` is a code block). */
export const CHOICES_LANG = "choices";

/**
 * FORK 2026-12-23 (the Jarvis figure shows): a ```show fence names one thing on the screen, in plain words, that
 * the owner asked to be shown. When the answer ends in the chat on screen, the figure fetches the ladder, points,
 * and an outline is drawn round it (butler-stage.ts show). In the message it is a small chip; a click shows it again.
 */
export const SHOW_LANG = "show";
const SHOW_MAX = 60;

/** The words of a show block's body: its first non-empty line, folded to one line. Null when empty. */
export function showWords(body: string): string | null {
  const line = body
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find(Boolean);
  return line ? line.slice(0, SHOW_MAX) : null;
}

/** The words of the last closed ```show block of an answer's source, or null. */
export function showWordsOf(text: string): string | null {
  // Fence-aware, like the renderer: a ```show example inside a longer fence (````, ~~~) is code, not an ask.
  let words: string | null = null;
  let outer: string | null = null; // the marker of an open fence that is not a show block
  let body: string[] | null = null; // the lines of an open show block
  for (const line of text.split("\n")) {
    const m = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/.exec(line);
    if (body) {
      if (/^ {0,3}`{3}\s*$/.test(line)) {
        words = showWords(body.join("\n")) ?? words;
        body = null;
      } else body.push(line);
      continue;
    }
    if (outer) {
      if (m && m[1][0] === outer[0] && m[1].length >= outer.length && !m[2]) outer = null;
      continue;
    }
    if (m && m[1] === "```" && m[2] === SHOW_LANG) body = [];
    else if (m) outer = m[1];
  }
  return words;
}

export function showChipHtml(words: string, esc: (s: string) => string): string {
  const w = esc(words);
  return `<button type="button" class="butler-show-chip" data-butler-show="${w}" title="Show it again">📍 ${w}</button>`;
}

/**
 * FORK 2026-12-06 (report acts) — a ```points fence is data, not text: the title and the topics of a report, which the
 * page reads from the message's source (report-acts.ts pointsOf) for its Read and Discuss buttons. Matched exactly.
 */
export const POINTS_LANG = "points";

/** Read a block's body. Null when it holds fewer than 2 options: then it is not a choices block. */
export function parseChoices(body: string): ParsedChoices | null {
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  let question: string | null = null;
  if (lines[0]?.startsWith("?")) {
    question = lines.shift()!.slice(1).trim() || null;
  }
  const options: ChoiceOption[] = [];
  let recommendedSeen = false;
  for (const line of lines) {
    let rest = line;
    let recommended = false;
    if (rest.startsWith("*")) {
      rest = rest.slice(1).trimStart();
      // Only the first marked line is the recommended one; the mark is dropped from every other.
      recommended = !recommendedSeen;
      recommendedSeen = true;
    }
    if (rest === "") {
      continue; // a lone `*` names no answer
    }
    const arrow = rest.indexOf("=>");
    const label = arrow < 0 ? "" : rest.slice(0, arrow).trim();
    const send = arrow < 0 ? "" : rest.slice(arrow + 2).trim();
    options.push(
      label && send ? { label, send, recommended } : { label: rest, send: rest, recommended },
    );
  }
  // One command spoils the block: it stays the ordinary code block, every option readable as text.
  if (options.some((o) => isCommandLikeChoice(o.send))) {
    return null;
  }
  return options.length >= 2 ? { question, options } : null;
}

/** A guard grant: the whole word `allow`, then a token that holds a hyphen or a digit. */
const GRANT_RE = /\ballow\s+\S*[-\d]/i;
/** The gateway's own test for a command token anywhere in a message (src/auto-reply/command-detection.ts). */
const COMMAND_TOKEN_RE = /(?:^|\s)[/!][a-z]/i;

/**
 * True when an option's text holds a command, which a tap must never send as the owner's prompt:
 *   - it starts with `/` or `!`: a page command (`/clear`, `/rewind`, `/new`, `/reset`, `/compact`
 *     in app.ts send()), a gateway command, or `!cmd`, which the gateway runs as a shell command
 *     (src/auto-reply/reply/bash-command.ts). A path is refused too. A button never runs anything.
 *   - a `/word` or `!word` after a space: the gateway applies inline directives anywhere in a
 *     message (`/elevated`, `/think`, `/model`…, src/auto-reply/reply/directives.ts).
 *   - it holds a guard grant. Every grant the guards accept from the owner's prompt is
 *     `\ballow\s+<code>`, any case:
 *       `allow JEV-XXXXXX` releases a held step: extensions/tinkerclaw-amygdala/src/grant-code.ts
 *       (requestAllows), src/families/common.ts (ownerAllowTurn), src/runtime.ts (prompt seam) and
 *       hooks/hard-rules.mjs (ALLOW_PRESS_RE);
 *       `allow AEGIS-XXXXXX` passes one command a hard rule blocked: hooks/hard-rules.mjs and its copy
 *       in extensions/tinkerclaw-learned-intuition/hook/amygdala-pretooluse.mjs.
 *     GRANT_RE is wider than those two code families, so a new one is refused the day it ships.
 * Not refused: the plain-word intents the hard rules also read from his prompt (DELETE_INTENT_RE and
 * SECRET_INTENT_RE in hooks/hard-rules.mjs, e.g. "Delete the 12 old snapshots"). He reads those words
 * on the button before he taps, the guard's own deny text tells the agent to hand him that sentence,
 * and Jev reads it against the exact command. Leading spaces and zero-width marks are skipped first.
 */
export function isCommandLikeChoice(sendText: string): boolean {
  const t = sendText.replace(/^[\s\u200b-\u200f\u2060]+/, "");
  return /^[/!]/.test(t) || COMMAND_TOKEN_RE.test(t) || GRANT_RE.test(t);
}

/**
 * The inert markup of one block: every button `disabled` until settleChoices makes it live. When a
 * tap would send other words than the label, they stand under it (`.choice-send`): he reads what he
 * is about to say.
 */
export function choicesHtml(parsed: ParsedChoices, esc: (s: string) => string): string {
  const q = parsed.question ? `<div class="choices-q">${esc(parsed.question)}</div>` : "";
  const buttons = parsed.options
    .map(
      (o) =>
        `<button type="button" class="choice-btn${o.recommended ? " choice-btn--rec" : ""}" ` +
        `data-choice-send="${esc(o.send)}" disabled>${esc(o.label)}` +
        (sameAnswer(o.send, o.label) ? "" : `<span class="choice-send">${esc(o.send)}</span>`) +
        `</button>`,
    )
    .join("");
  return `<div class="choices" data-choices>${q}<div class="choices-row">${buttons}</div></div>\n`;
}

/** What stands where a block will be while its fence is still open: three quiet dots. */
export function choicesPendingHtml(): string {
  return `<div class="choices choices--pending" aria-hidden="true">•••</div>\n`;
}

/**
 * A `choices` fence is closed when its last mapped line is a closing fence of the same character,
 * at least as long as the opener. markdown-it closes an unterminated fence at the end of the text,
 * so its token alone does not tell. Blockquote marks and indentation in front of the line are
 * skipped (a fence inside `>` or a list item). markdown-it stops a fence at the first line that
 * closes it, so the last line of an open one can never pass this test.
 */
function fenceClosed(src: string, map: [number, number] | null, markup: string): boolean {
  if (!map || map[1] - 1 <= map[0]) {
    return false;
  }
  const line = (src.split("\n")[map[1] - 1] ?? "").replace(/^[\s>]*/, "").trimEnd();
  const ch = markup[0];
  return line.length >= markup.length && line.split(ch).join("") === "";
}

/**
 * Draw every ```choices fence this markdown-it instance renders as a choices block, and every ```points fence as
 * nothing (FORK 2026-12-06, report acts). Call once.
 * The fence RULE decides, never a regex over the text, so a `choices` example inside a longer fence
 * (four backticks, or a block documenting this feature) stays a code block.
 */
export function drawChoicesBlocks(md: MarkdownIt): void {
  // Mark each `choices` fence closed or open while the source is at hand: the renderer sees tokens only.
  md.core.ruler.after("block", "choices_fence_closed", (state) => {
    for (const token of state.tokens) {
      if (token.type === "fence" && token.info.trim() === CHOICES_LANG) {
        token.meta = {
          ...token.meta,
          choicesClosed: fenceClosed(state.src, token.map, token.markup),
        };
      }
    }
  });
  const fallback =
    md.renderer.rules.fence ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    // FORK 2026-12-06 (report acts): a `points` block draws nothing on every surface, open (streaming) or closed.
    if (token.info.trim() === POINTS_LANG) {
      return "";
    }
    // FORK 2026-12-23: a `show` block is a chip, open or closed.
    if (token.info.trim() === SHOW_LANG) {
      const words = showWords(token.content);
      return words ? showChipHtml(words, md.utils.escapeHtml) : "";
    }
    if (token.info.trim() !== CHOICES_LANG) {
      return fallback(tokens, idx, options, env, self);
    }
    if (token.meta?.choicesClosed !== true) {
      return choicesPendingHtml();
    }
    const parsed = parseChoices(token.content);
    return parsed
      ? choicesHtml(parsed, md.utils.escapeHtml)
      : fallback(tokens, idx, options, env, self);
  };
}

/**
 * One inert block exactly as choicesHtml writes it, a button with or without its `.choice-send` line.
 * Labels and values are escaped: no `<`, `>` or `"`.
 */
const BLOCK_RE =
  /<div class="choices" data-choices>((?:<div class="choices-q">[^<]*<\/div>)?)<div class="choices-row">((?:<button [^>]*>[^<]*(?:<span class="choice-send">[^<]*<\/span>)?<\/button>)*)<\/div><\/div>/g;
const BUTTON_RE =
  /<button type="button" class="(choice-btn(?: choice-btn--rec)?)" data-choice-send="([^"]*)" disabled>([^<]*)((?:<span class="choice-send">[^<]*<\/span>)?)<\/button>/g;

function unescapeHtml(s: string): string {
  return s
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** How a tap's text and a typed answer are compared: trimmed, runs of whitespace as one space, any case. The pending
 * panel (pending-panel.ts) uses it too, to show an option's text under its label only when they differ. */
export function sameAnswer(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * One chat row's HTML with its choices blocks LIVE (buttons enabled) or ANSWERED (buttons stay
 * disabled; the one whose text or label is the answer is marked chosen). A row with no block comes
 * back unchanged, byte for byte. Each block marks at most its own match; an answer that matches no
 * option (he typed something else) leaves every button inert and none chosen.
 */
export function settleChoices(html: string, state: ChoicesState): string {
  if (!html.includes("data-choices")) {
    return html;
  }
  return html.replace(BLOCK_RE, (_block, q: string, buttons: string) => {
    let row: string;
    if (state.kind === "live") {
      row = buttons.replace(
        BUTTON_RE,
        (_b, cls: string, send: string, label: string, sendLine: string) =>
          `<button type="button" class="${cls}" data-choice-send="${send}">${label}${sendLine}</button>`,
      );
    } else {
      let chosen = false;
      row = buttons.replace(
        BUTTON_RE,
        (b, cls: string, send: string, label: string, sendLine: string) => {
          if (
            chosen ||
            !(
              sameAnswer(unescapeHtml(send), state.text) ||
              sameAnswer(unescapeHtml(label), state.text)
            )
          ) {
            return b;
          }
          chosen = true;
          return (
            `<button type="button" class="${cls} choice-btn--chosen" data-choice-send="${send}" ` +
            `aria-pressed="true" disabled>${label}${sendLine}</button>`
          );
        },
      );
    }
    const mod = state.kind === "live" ? "choices--live" : "choices--answered";
    return `<div class="choices ${mod}" data-choices>${q}<div class="choices-row">${row}</div></div>`;
  });
}
