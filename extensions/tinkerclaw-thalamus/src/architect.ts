// THALAMUS — the architect and the builder (2026-12-04).
//
// WHAT THIS IS FOR. A chat on the reserved model (`isReservedKey`, Fable) should design the work and judge it; the
// typing goes to a workhorse, Opus or Sonnet, whichever is good enough for the unit, following the architect's brief.
// The reserved model is the dearest by far, and a build is mostly typing.
//
// TWO HALVES, both behind `enforce.ownModelChoices` (Thalamus owns the helpers' models):
//   1. `builderBoard`: a helper that names no model is never priced onto the reserved model. Before, it started from
//      the dial's own stop, and at `smart` that stop IS Fable, so a Fable chat's builders came out as Fable too. It now
//      starts from the owner's workhorse stop (`default`, then `budget`). A model named on purpose is never replaced.
//   2. `architectNote`: a turn of a human chat that runs on the reserved model is told to design, brief and judge, and
//      to hand the typing to a builder. The architect wrote the brief, so it is the best judge of which builder is
//      good enough; the note gives it the rule and the owner's two model names.
//
// The round-table keeps its board: a debate asks for judgement, not for typing.

import {
  isReservedKey,
  type ModelChoiceSite,
  type RouteSuggestion,
  type ThalamusBoardLike,
} from "openclaw/plugin-sdk/fork-thalamus";

/** The owner's model at a dial stop (`thalamusSuggestionFor`). */
export type StopModel = (biasIdx: number) => RouteSuggestion | undefined;

/** One dial index inside each workhorse stop: 3 is `default`, 0 is `budget` (`thalamusTierForBias`). */
const DEFAULT_STOP_IDX = 3;
const BUDGET_STOP_IDX = 0;

/** The owner's models that may build, strongest stop first; the reserved model is never one of them. */
export function workhorses(stopModel: StopModel): RouteSuggestion[] {
  const out: RouteSuggestion[] = [];
  for (const idx of [DEFAULT_STOP_IDX, BUDGET_STOP_IDX]) {
    const s = stopModel(idx);
    if (s && !isReservedKey(s.key) && !out.some((o) => o.key === s.key)) out.push(s);
  }
  return out;
}

/** The board a helper is priced on: no reserved rung, and a workhorse where the dial's stop was the reserved model. */
export function builderBoard(
  board: ThalamusBoardLike,
  site: ModelChoiceSite,
  stopModel: StopModel,
): ThalamusBoardLike {
  if (site === "round-table") return board;
  const rungs = board.rungs.filter((r) => !isReservedKey(r.key));
  if (rungs.length === 0) return board; // an install with nothing else keeps what it has
  const { suggestion, ...rest } = board;
  const start = suggestion && isReservedKey(suggestion.key) ? workhorses(stopModel)[0] : suggestion;
  return { ...rest, rungs, ...(start ? { suggestion: start } : {}) };
}

export type ArchitectTurn = {
  /** The model this turn runs on, as the prompt hook names it. */
  modelId?: string;
  /** `sourceOfSessionKey`: only a human chat (`tinker`) has an architect. */
  source: string;
  trigger?: string;
};

/** The per-turn brief for a chat on the reserved model; undefined for every other turn. */
export function architectNote(turn: ArchitectTurn, stopModel: StopModel): string | undefined {
  if (!turn.modelId || !isReservedKey(turn.modelId)) return undefined;
  if (turn.source !== "tinker" || (turn.trigger && turn.trigger !== "user")) return undefined;
  const [strong, light] = workhorses(stopModel);
  const pick = !strong
    ? "- Builder: leave the model out; Thalamus picks one, never this model."
    : light
      ? `- Builder: \`--model ${light.key}\` when the brief leaves nothing to decide; \`--model ${strong.key}\` when the builder must still reason (a bug with no known cause, concurrency, files that depend on each other). With no model named, Thalamus picks, never this model.`
      : `- Builder: \`--model ${strong.key}\`, or leave the model out; Thalamus picks one, never this model.`;
  return [
    "## Architect turn (Thalamus)",
    `This chat runs on ${turn.modelId}, the dearest model. Use it to understand, design, decide and judge. Do not type the build with it.`,
    "- A question, a plan, a review, or one small edit (one file, about 20 lines): do it yourself.",
    "- Anything larger: write one brief per unit (the files, the exact change, the interfaces, what stays untouched, the command that proves it) and give each to a builder through the sub-agent helper in your system prompt. Units that touch different files run together.",
    pick,
    "- Read each builder's diff and run its proof yourself. Send a fault back as a short correction. After two failed rounds move the unit to the stronger builder, and only after that to yourself.",
  ].join("\n");
}
