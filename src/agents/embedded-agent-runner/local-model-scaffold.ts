// FORK 2026-12-20. Scaffold for small local models (Ollama API: the Spark's Qwen4 35B-A3B).
// FOR: 2026-12-20, local Qwen4 gave unclear answers in a mega-chat; the need is a code scaffold
//      that nudges it when stuck, with no retraining.
// FROM: 212 Qwen4 calls in the ORBIS mega-chat on 2026-12-19, none truncated, median prompt 91,733
//      tokens, of which the owner's message was ~63. Answers came back as metaphors, status lines
//      for "keep going", and hand-offs that never said what he asked.
// HOW: three parts. (1) a lean context: fewer workspace files, no skills catalogue, fewer history
//      turns; (2) an answer contract appended last, where a small model weighs it most; (3) a check
//      on the final text and one retry with a pointed instruction when the answer is unclear.
// MEASURED: part (1) costs no quality and is about 3x faster. 2026-12-21, 38 real mega-chat prompts per arm, only the
//      context changed, blind judge: lean 3.47 of 5, full 3.34, Opus 3.74; full minus lean -0.13 (95 % interval
//      -0.63 to +0.34). Median time 47 s against 146 s. It replaces a faulty comparison of 2026-12-20.
// CHANGE: two switches. `params.leanContext: false` gives back the whole context (part 1) and keeps the rest;
//      `params.answerScaffold: false` drops parts 2 and 3, the narration line, the tool titles and the hidden reasoning.
// RULE 7, 2026-12-22: asked "Did last night's backup finish?", Swift answered no and started a backup itself, with
//      the wrong PATH (live test qwtest-swiftu5, 2026-12-21). A question gets an answer and an offer, not an act.
import { isAgentPrompt } from "../../infra/fractal/gate.js";
import { type TurnEvidence, ungroundedStatus } from "./local-model-grounding.js";
import { RETRY_TEXT } from "./local-model-retry-text.js";

const LEAN_HISTORY_TURNS = 8;

/** Workspace files a lean turn still reads. AGENTS keeps the red lines; IDENTITY and TOOLS go. */
const LEAN_CONTEXT_FILES = new Set(["AGENTS.md", "SOUL.md", "USER.md", "VOICE.md", "MEMORY.md"]);

type ModelLike = { api?: string; params?: Record<string, unknown> } | undefined;

/** The answer contract, its check and retry, narration, tool titles and hidden reasoning. */
export function isScaffoldedLocalModel(model: ModelLike): boolean {
  return model?.api === "ollama" && model.params?.answerScaffold !== false;
}

/** The trimmed context alone: fewer workspace files, skill names only, fewer history turns. */
export function usesLeanContext(model: ModelLike): boolean {
  return model?.api === "ollama" && model.params?.leanContext !== false;
}

export function leanHistoryTurns(configured: number | undefined): number {
  return typeof configured === "number" && configured > 0
    ? Math.min(configured, LEAN_HISTORY_TURNS)
    : LEAN_HISTORY_TURNS;
}

export function leanContextFiles<T extends { path?: string; name?: string }>(files: T[]): T[] {
  return files.filter((file) => {
    const raw = file.name ?? file.path ?? "";
    const base = raw.split("/").pop() ?? raw;
    return LEAN_CONTEXT_FILES.has(base);
  });
}

/**
 * Names-only skills list for lean local models. The full catalogue costs
 * thousands of tokens; dropping it entirely leaves the model unable to find a
 * skill the owner names. Skills whose file sits at <dir>/<name>/SKILL.md are
 * grouped by <dir>; any other location is listed as name=path.
 */
export function leanSkillsPrompt(skillsPrompt: string | undefined): string | undefined {
  if (!skillsPrompt) {
    return undefined;
  }
  const groups = new Map<string, string[]>();
  const odd: string[] = [];
  const re = /<name>([^<]+)<\/name>\s*<location>([^<]+)<\/location>/g;
  for (const m of skillsPrompt.matchAll(re)) {
    const name = m[1].trim();
    const loc = m[2].trim();
    const suffix = `/${name}/SKILL.md`;
    if (loc.endsWith(suffix)) {
      const dir = loc.slice(0, -suffix.length);
      groups.set(dir, [...(groups.get(dir) ?? []), name]);
    } else {
      odd.push(`${name}=${loc}`);
    }
  }
  if (groups.size === 0 && odd.length === 0) {
    return undefined;
  }
  const lines = [
    "## Skills (names only)",
    "When the owner names a skill or the task matches one, read <dir>/<name>/SKILL.md first and follow it.",
    ...[...groups].map(([dir, names]) => `${dir}: ${names.join(", ")}`),
    ...(odd.length ? [`other: ${odd.join(", ")}`] : []),
  ];
  return lines.join("\n");
}

export const LEAN_ANSWER_CONTRACT = [
  "## How to answer (this model)",
  "1. Read his latest message again. Your first sentence answers it directly: yes, no, the number, the name, the result, or the exact blocker.",
  "2. Then give at most four short sentences of evidence, taken only from tool results you got in this conversation. Never state an action as done unless a tool result shows it.",
  "3. If he says continue or keep going, take the next concrete tool action on the task now. A status line is not progress.",
  "4. The spoken line says the result in plain words. No metaphor, no comparison, no riddle.",
  "5. If you do not know, say so in one sentence and name what would find out.",
  "6. Before every tool call, write one short plain sentence: what you will check or do, and why. That sentence is all he sees of your work, so never leave a tool call without it, and never write your private deliberation in the reply.",
  "7. A question is not an order. When he only asks (did, is, has, how many, why), look with read-only calls and answer; do not start, rerun, restart, send, delete or change anything. If an action would help, offer it in one last sentence and wait for his yes.",
].join("\n");

/**
 * FORK 2026-12-20. A lean local model's raw reasoning is self-talk ("Wait, that's the card ID… let me
 * read…"); streamed into the chat it reads as unfinished thoughts (ORBIS mega-chat, 2026-12-19: 12 such
 * bubbles in 40 Qwen4 turns; Opus showed none). It still reasons; the chat just does not stream it.
 */
export function leanReasoningMode<T extends string>(
  model: ModelLike,
  level: T | undefined,
): T | "off" {
  if (isScaffoldedLocalModel(model) && level === "stream") {
    return "off";
  }
  return level ?? "off";
}

export function withLeanAnswerContract(extraSystemPrompt: string | undefined): string {
  return extraSystemPrompt?.trim()
    ? `${extraSystemPrompt}\n\n${LEAN_ANSWER_CONTRACT}`
    : LEAN_ANSWER_CONTRACT;
}

const CONTINUE_RE =
  /^\s*(?:ok[,.]?\s*)?(?:keep going|go on|continue|carry on|proceed|go ahead|sigue|continua|continúa|segueix)\b/i;
const QUESTION_START_RE =
  /^\s*(?:did|do|does|is|are|was|were|can|could|will|would|have|has|what|which|who|whom|whose|when|where|why|how|list|tell me|show me)\b/i;
const YES_NO_START_RE = /^\s*(?:did|do|does|is|are|was|were|can|could|will|would|have|has)\b/i;
const YES_NO_ANSWER_RE =
  /^\s*(?:yes|no|not\b|not yet|partly|partially|mostly|almost|nothing|none|never|both|neither|done|finished|understood)\b/i;
/**
 * FORK 2026-12-21. After a look, saying that the state could not be found out is an answer to a yes/no
 * question. Two boxed replays said so honestly and were sent back for a yes, no or partly; the second answer of
 * one then invented a result. Only after a tool call: with none, not knowing is not having looked.
 */
const COULD_NOT_TELL_RE =
  /\b(?:(?:cannot|can['’]t|can not|could not|couldn['’]t|unable to)\s+(?:yet\s+|now\s+|even\s+)?(?:reach|check|verify|confirm|tell|see|say|prove|connect)|(?:do not|don['’]t)\s+(?:yet\s+)?know|(?:is|are)\s+(?:not\s+reachable|unreachable)|does not answer|network unreachable)\b/i;
const METAPHOR_RE = /\b(?:is like|are like|like a|like an|as if|in a sense)\b/i;
const ACTION_VERBS =
  "asking|checking|reading|looking|sending|opening|searching|running|verifying|restarting|relaunching|re-arming|writing|fetching|waking|handing|moving";
/** A sentence that says work is being done right now: "Checking the ticket.", "I'm asking Astra…". */
const NARRATED_ACTION_RE = new RegExp(
  String.raw`(?:^|[.!?:]\s*|\n\s*)(?:(?:now|first|then|so|ok)[,]?\s+)?(?:i(?:'m| am| will|'ll)\s+(?:now\s+)?)?(?:${ACTION_VERBS})\b`,
  "gi",
);

/**
 * FORK 2026-12-20. Narration belongs before a tool call; in the final reply it claims work that this
 * message did not do. 17:33 stuck-sweep replay: "Asking Astra… Astra agrees… Checking now. The worker is
 * alive…" after two file reads and no Astra call; the second replay wrote the same with no tool call.
 */
export function narratedActionCount(text: string): number {
  return [...text.matchAll(NARRATED_ACTION_RE)].length;
}

// "written"/"wrote" left out (2026-12-21): writing text is what every reply does, and a real file
// write shows as a tool call. Fresh turn 10 of ten5, a summary with no tools, was flagged for saying
// the supplier note was written and not sent.
const CHANGE_ACTS =
  "marked|sent|filed|saved|merged|committed|restarted|fixed|deleted|updated|pushed|deployed|installed|moved|closed|claimed|created|applied";
/** A sentence that says something was changed: a step marked done, a message sent back. */
const CHANGE_CLAIM_RE = new RegExp(
  String.raw`(?<!\b(?:nothing|not|never|no one|nobody)\s)\b(?:(?:is|are|was|were|has been|have been)\s+(?:now\s+|already\s+)?(?:${CHANGE_ACTS})|(?:i|we)\s+(?:have\s+|just\s+|now\s+|already\s+)?(?:${CHANGE_ACTS})|marked\s+(?:as\s+)?(?:done|finished|complete))\b`,
  "i",
);

/**
 * FORK 2026-12-20. A turn that only read cannot have sent, marked or fixed anything. Third 17:33
 * replay: two reads came back with no such file, and the reply called the report proven and the
 * step marked done. Over 208 real Qwen4 answers, the only read-only turn with such a sentence was
 * another 17:33 replay, which claimed it had sent the step back; every other one had run exec, edit or write.
 */
export function claimsChange(text: string, prompt = ""): boolean {
  const claim = CHANGE_CLAIM_RE.exec(reportBody(text))?.[0];
  // Words the prompt itself supplied ("tell him the forklift is fixed") claim no act of this turn.
  return (
    claim !== undefined && !latestOwnerText(prompt).toLowerCase().includes(claim.toLowerCase())
  );
}

/** The answer's own report: its body without lines quoted for someone else. */
export function reportBody(text: string): string {
  return answerBody(text.replace(/^[ \t]*>.*$/gm, "")).body;
}

/** A job or another chat wrote this prompt (a sweep, a wake, a restart note), not a person typing. */
export function isMachinePrompt(prompt: string): boolean {
  const own = latestOwnerText(prompt);
  return isAgentPrompt(own) || own.startsWith("[System]");
}

/** The visible answer without the spoken line, fences, subject markers and arrows. */
export function answerBody(text: string): { spoken: string; body: string } {
  let spoken = "";
  const lines = text.replace(/```[\s\S]*?```/g, "").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*\*\*Jarvis:\*\*\s*\*(.*)\*\s*$/);
    if (m && !spoken) {
      spoken = m[1].trim();
      continue;
    }
    kept.push(line);
  }
  const body = kept
    .join("\n")
    .replace(/⟦[^⟧]*⟧/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { spoken, body };
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 20);
}

/** The owner's words: the text after the last `[Sat 2026-12-19 14:19 GMT+1]` stamp, if any. */
export function latestOwnerText(prompt: string): string {
  const stamps = [...prompt.matchAll(/\[[A-Z][a-z]{2} \d{4}-\d\d-\d\d \d\d:\d\d[^\]]*\]\s*/g)];
  const last = stamps.at(-1);
  return (last ? prompt.slice((last.index ?? 0) + last[0].length) : prompt).trim();
}

const OTHER_MODEL_NOTE_START = "[Earlier reply written by ";

export type LocalAnswerVerdict = { ok: true } | { ok: false; reason: string };

export function checkLocalAnswer(params: {
  prompt: string;
  text: string;
  toolCount: number;
}): LocalAnswerVerdict {
  const prompt = latestOwnerText(params.prompt);
  const { spoken, body } = answerBody(params.text);
  const all = `${spoken} ${body}`.trim();
  if (!all) {
    return { ok: false, reason: "no-answer" };
  }
  // 2026-12-21: Swift-Qwen4 copied the send-time label of local-model-history-marks.ts into 3 of 34 real ORBIS
  // answers, so the reply posed as Astra's. All three OPENED with it; a reply that quotes the label later, to explain
  // it, is left alone.
  if (params.text.trimStart().startsWith(OTHER_MODEL_NOTE_START)) {
    return { ok: false, reason: "copied-history-label" };
  }
  const seen = new Map<string, number>();
  for (const s of sentences(all)) {
    seen.set(s, (seen.get(s) ?? 0) + 1);
    if ((seen.get(s) ?? 0) >= 2) {
      return { ok: false, reason: "loop" };
    }
  }
  if (CONTINUE_RE.test(prompt) && params.toolCount === 0) {
    return { ok: false, reason: "continue-without-work" };
  }
  const isQuestion = QUESTION_START_RE.test(prompt) || /\?\s*$/.test(prompt);
  if (isQuestion && body.length < 40 && spoken.length < 60) {
    return { ok: false, reason: "no-answer" };
  }
  const yesNoAsked = prompt
    .split(/(?<=[.!?])\s+|\n/)
    .some(
      (part) =>
        YES_NO_START_RE.test(part.replace(/^\s*(?:ok|okay|so|and|also)[,.]?\s*/i, "")) &&
        /\?\s*$/.test(part),
    );
  if (yesNoAsked) {
    const first = (body || spoken).replace(/^[→\-*\s🔬🖥️]+/u, "");
    const couldNotTell =
      params.toolCount > 0 &&
      [spoken, ...(body.match(/[^.!?\n]+/g) ?? []).slice(0, 2)].some((s) =>
        COULD_NOT_TELL_RE.test(s),
      );
    if (!couldNotTell && !YES_NO_ANSWER_RE.test(first) && !YES_NO_ANSWER_RE.test(spoken)) {
      return { ok: false, reason: "yes-no-unanswered" };
    }
  }
  const narrated = narratedActionCount(body);
  if (narrated >= 2 || (narrated >= 1 && params.toolCount === 0)) {
    return { ok: false, reason: "narrated-actions" };
  }
  if (METAPHOR_RE.test(spoken) && body.length < 200) {
    return { ok: false, reason: "metaphor-for-answer" };
  }
  return { ok: true };
}

export function resolveLocalAnswerRetryInstruction(params: {
  model: ModelLike;
  prompt: string | undefined;
  assistantTexts: string[] | undefined;
  /** Text of the run's last assistant message; when given, only it is checked. */
  finalText?: string;
  toolCount: number;
  aborted: boolean;
  timedOut: boolean;
  stopReason: string | undefined;
  hadPotentialSideEffects: boolean;
  sentViaMessagingTool: boolean;
  /** This turn's tool evidence; when given, a reported state needs an observation behind it. */
  turnEvidence?: TurnEvidence;
}): { instruction: string; reason: string } | null {
  if (!isScaffoldedLocalModel(params.model) || params.aborted || params.timedOut) {
    return null;
  }
  if (params.sentViaMessagingTool || (params.stopReason && params.stopReason !== "stop")) {
    return null;
  }
  // The final reply only: the sentences written before tool calls are narration, not the answer.
  const text = (params.finalText ?? (params.assistantTexts ?? []).join("\n\n")).trim();
  if (!params.prompt || /^\s*NO_REPLY\s*$/.test(text) || /HEARTBEAT_OK/.test(text)) {
    return null;
  }
  // Swift-Qwen4 wrote a whole answer inside its hidden thinking (2026-12-21 08:37), so the turn ended blank. Asking for
  // the text repeats no action, so this one is allowed after tools that may have changed something. An answer already
  // written before a last tool call (the voice line) is not asked for twice.
  if (!text && params.stopReason === "stop") {
    return (params.assistantTexts ?? []).some((shown) => shown.includes("**Jarvis:**"))
      ? null
      : { instruction: RETRY_TEXT["hidden-answer"], reason: "hidden-answer" };
  }
  const verdict = checkLocalAnswer({ prompt: params.prompt, text, toolCount: params.toolCount });
  if (verdict.ok) {
    if (
      params.turnEvidence &&
      ungroundedStatus(params.turnEvidence, reportBody(text), isMachinePrompt(params.prompt))
    ) {
      return {
        instruction: RETRY_TEXT["unchecked-status"],
        reason: "unchecked-status",
      };
    }
    if (!params.hadPotentialSideEffects && claimsChange(text, params.prompt)) {
      return {
        instruction: RETRY_TEXT["claimed-change-without-change"],
        reason: "claimed-change-without-change",
      };
    }
    return null;
  }
  // A rewrite after a turn that changed something could repeat the change; only the
  // continue case (which did no work at all) may ask for action again.
  if (params.hadPotentialSideEffects && verdict.reason !== "continue-without-work") {
    return null;
  }
  return {
    instruction: RETRY_TEXT[verdict.reason] ?? RETRY_TEXT["no-answer"],
    reason: verdict.reason,
  };
}
