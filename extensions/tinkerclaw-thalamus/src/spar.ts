// THALAMUS — the sparring nudge (2026-12-18, owner order).
//
// WHAT THIS IS FOR. The main reasoner (Opus, or the owner's default) drives and does the work; Astra 6.3 at max
// thinking is its designer and sparring partner, called often, like a tool, its answer back in the same turn
// (src/shared/thalamus-advisor.ts, scripts/openclaw-astra-spar.mjs). The standing habit is in the bridge's
// orchestration prompt; this note is the per-turn reminder at the moments where a second mind pays most.
//
// THE MOMENTS, chosen from the 2026-12 evaluations (Vals 12-11, Every 12-11, Neurohive 12-17):
//   design  — Astra leads web-app and 3D builds and the Vals Index: ask for designs before choosing one.
//   fork    — two approaches on the table: an outside view breaks the tie.
//   stuck   — a repeat failure ("still", "again"): Astra solves 82 % of SRE Bench incidents.
//   review  — before a merge or go-live: a critic from another lab sees other faults.
//   ideas   — brainstorming and naming: fresh angles. (Every: Astra takes an idea less far than Fable alone, so it
//             feeds the main reasoner rather than replacing it.)
// It is weak on facts (64 % of its misses are wrong rather than partial), so the note always says: check its facts.
//
// WHEN IT STAYS QUIET. A turn on Astra itself, a turn with no moment, cron and channel turns, and any turn while
// the ChatGPT seat cannot run Astra (`astraReady` false): the main reasoner then goes on alone, never blocked.
//
// WHAT WOULD CHANGE IT. Uptake (`openclaw-astra-spar.mjs --stats`): moments that never lead to a call, or advice
// that is mostly rejected, get cut; moments where it is taken get kept.

import { promptHead, stripPromptEnvelope } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { isAstraKey } from "openclaw/plugin-sdk/fork-thalamus";
import { shellArg } from "./shell-arg.js";

// A notice a machine wrote into the chat (a restart report, a long job ending, a Fractal wake, a task notification)
// arrives as a user turn but opens no moment: 2026-12-18 14:21 a restart report was nudged as "stuck". The butler's
// own work orders (`⟦AGENT:🦞 …⟧` and the like) are NOT excluded: they are where most real moments of a ticket start.
// Read on promptHead(): the sender block, event lines and stamp are off, the agent label is kept.
// `[System` opens both `[System]` and `[System · who]`.
const MACHINE_NOTICE = /^\s*(?:\[System\b|⟦AGENT:\s*(?:⏳|🌿)|<task-notification\b)/u;

export type SparMoment = "design" | "fork" | "stuck" | "review" | "ideas";

const MOMENTS: ReadonlyArray<[SparMoment, RegExp]> = [
  [
    "design",
    /\b(design(?:s|ed|ing)?|architect(?:ure)?|redesign|layout|data model|schema|how should (?:we|i)|propose|proposal|approach(?:es)?|strateg(?:y|ies)|build (?:a|an|the) (?:new )?\w+ (?:system|tool|feature|page|app))\b/i,
  ],
  [
    "fork",
    /\b(which (?:one|approach|option|way|model|is better)|trade-?offs?|pros and cons|choose between|versus|vs\.?(?!\s*code\b)|option [ab12]|should (?:we|i) (?:use|go with|pick))\b/i,
  ],
  [
    "stuck",
    /\b(still (?:not|broken|failing|wrong|there|happening)|again\b|didn'?t (?:work|fix)|doesn'?t work|not working|same (?:error|bug|problem|thing)|keeps? (?:failing|happening|breaking)|why is .* (?:still|not))/i,
  ],
  [
    "review",
    /\b(review|critique|before (?:we |you )?(?:merge|ship|deploy|go live)|go[- ]live|sanity check|second opinion)\b/i,
  ],
  [
    "ideas",
    /\b(ideas?|brainstorm|inspir(?:e|ation)|creative|name (?:for|it)|naming|what else could|new feature)\b/i,
  ],
];

/** The moments a prompt opens, in table order; empty when none. */
export function sparMoments(prompt: string | undefined): SparMoment[] {
  const text = stripPromptEnvelope(prompt ?? "").slice(0, 6000);
  if (!text.trim()) return [];
  return MOMENTS.filter(([, re]) => re.test(text)).map(([m]) => m);
}

export type SparTurn = {
  modelId?: string;
  /** `sourceOfSessionKey`: `tinker` (chats and tickets) and `subagent` (workers) get the nudge. */
  source: string;
  trigger?: string;
  prompt?: string;
};

const ASK_HINT: Record<SparMoment, string> = {
  design: "the designs it would consider and the one it would build",
  fork: "which approach it would pick and what would change its mind",
  stuck: "the likely causes in order and the one check that tells them apart",
  review: "what is wrong or risky in the change before it merges",
  ideas: "fresh angles you have not considered",
};

/** The per-turn note, or undefined when this turn should not be nudged. */
export function sparNote(
  turn: SparTurn,
  opts: { astraReady: boolean; cliPath: string },
): { note: string; moments: SparMoment[] } | undefined {
  if (!opts.astraReady || !opts.cliPath) return undefined;
  if (isAstraKey(turn.modelId)) return undefined;
  if (turn.source !== "tinker" && turn.source !== "subagent") return undefined;
  if (turn.trigger && turn.trigger !== "user") return undefined;
  if (MACHINE_NOTICE.test(promptHead(turn.prompt ?? ""))) return undefined;
  const moments = sparMoments(turn.prompt);
  if (moments.length === 0) return undefined;
  const first = moments[0]!;
  const note = [
    "## Sparring partner (Thalamus)",
    `This turn has a ${moments.join(" + ")} moment. Before you commit, ask Astra 6.3 (max thinking, read-only) for ${ASK_HINT[first]}. It answers inside this turn:`,
    `\`node ${shellArg(opts.cliPath)} --kind ${first} --ask "<the question, the context, the file paths it may read>"\``,
    "Run it as one foreground Bash call with timeout 600000; it waits at most 540 s. You still decide and do the work (code stays yours). Check any fact it states; it is often confidently wrong on facts. Exit 3 (seat out) or 4 (Astra too slow): go on alone. Afterwards record `--verdict <id> taken|partly|rejected`.",
  ].join("\n");
  return { note, moments };
}
