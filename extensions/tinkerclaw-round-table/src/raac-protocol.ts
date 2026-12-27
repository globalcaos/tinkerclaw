/**
 * SYNAPSE Phase 7B: RAAC Protocol -- 5-phase structured adversarial debate.
 * Phases: Propose -> Challenge -> Defend -> Synthesize -> Ratify
 *
 * Self-contained copy for the tinkerclaw-round-table extension.
 * Original: src/memory/synapse/raac-protocol.ts
 */

import type { ProviderProfile } from "./cognitive-diversity.js";

// -- Types --

export interface DebateConfig {
  maxRounds: number;
  convergenceThreshold: number; // epsilon for semantic distance
  convergenceLambda: number; // weight: embed distance vs judge agreement
  ratificationThreshold: number; // >50% REJECT triggers repair
  maxBudgetPerDebate: number; // USD
  warningThreshold: number; // USD
}

export const DEFAULT_DEBATE_CONFIG: DebateConfig = {
  maxRounds: 5,
  convergenceThreshold: 0.1,
  convergenceLambda: 0.5,
  ratificationThreshold: 0.5,
  maxBudgetPerDebate: 5.0,
  warningThreshold: 2.0,
};

export interface DebateParticipant {
  modelId: string;
  role: string;
  profile: ProviderProfile;
  /** Generate a proposal for the task. */
  propose(task: string, role: string, priorSynthesis?: string): Promise<string>;
  /** Challenge another participant's proposal. */
  challenge(proposal: string, role: string): Promise<string>;
  /** Defend against challenges. */
  defend(attacks: string[], role: string): Promise<string>;
  /** Synthesize all proposals, challenges, and defenses. */
  synthesize(proposals: string[], challenges: string[], defenses: string[]): Promise<string>;
  /** Vote on a synthesis; null when the call failed, which is no vote. */
  ratify(synthesis: string): Promise<"accept" | "reject" | "amend" | null>;
}

export interface DebateCost {
  phase: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
}

export interface Dropout {
  modelId: string;
  phase: string;
  reason: string;
}

export interface DebateRound {
  roundNumber: number;
  proposals: Record<string, string>;
  challenges: Record<string, Record<string, string>>; // attacker -> { target -> attack }
  defenses: Record<string, string>;
  synthesis: string;
  ratification: Record<string, "accept" | "reject" | "amend">;
  converged: boolean;
  costs: DebateCost[];
  /** 7E: participants whose phase response was a sentinel and could not be recovered. */
  dropouts?: Dropout[];
}

export interface DebateResult {
  task: string;
  rounds: DebateRound[];
  finalSynthesis: string;
  totalCosts: DebateCost[];
  totalEstimatedCost: number;
  converged: boolean;
  convergenceRound: number | null;
}

// -- 7D: Cost-aware debate budget (billing-gate-aware) --

/**
 * 7D: remaining spend headroom for the current subscription/metered window, as
 * reported by the gateway billing state. `source` discriminates how the number
 * was derived; `"unknown"` means the gateway could not (or does not) report a
 * real figure, in which case the budget resolver becomes a no-op (today's
 * behaviour is preserved — see resolveDebateBudget).
 */
export interface BillingHeadroom {
  remainingUsd: number;
  source: "subscription" | "metered" | "unknown";
}

/** 7D: default fraction of remaining headroom a single debate may consume. */
export const DEFAULT_BUDGET_HEADROOM_FRACTION = 0.2;

/**
 * 7D: tie the per-debate USD cap to real billing headroom.
 *
 *   activeBudget = min(depthBudget, fraction * remainingHeadroom)
 *
 * - When `headroom` is absent or its `source` is `"unknown"`, returns
 *   `depthBudget` unchanged (non-blocking: identical to pre-7D behaviour, so an
 *   absent `agent.getBillingState` RPC degrades gracefully).
 * - Never returns a negative number (a negative `remainingUsd` clamps to 0, as
 *   does a negative `depthBudget`).
 *
 * Async so a caller can `await` a billing RPC inline without changing call sites
 * once the real headroom is threaded in.
 */
export async function resolveDebateBudget(
  depthBudget: number,
  headroom?: BillingHeadroom,
  fraction: number = DEFAULT_BUDGET_HEADROOM_FRACTION,
): Promise<number> {
  if (!headroom || headroom.source === "unknown") {
    return Math.max(0, depthBudget);
  }
  const fromHeadroom = fraction * headroom.remainingUsd;
  return Math.max(0, Math.min(depthBudget, fromHeadroom));
}

// -- Role Assignment via Bipartite Matching --

export const ROLE_AFFINITY: Record<string, Record<string, number>> = {
  "claude-opus": {
    architect: 0.95,
    critic: 0.7,
    pragmatist: 0.5,
    researcher: 0.6,
    synthesizer: 0.85,
  },
  "gpt-o3": { architect: 0.7, critic: 0.95, pragmatist: 0.6, researcher: 0.75, synthesizer: 0.65 },
  "gemini-pro": {
    architect: 0.5,
    critic: 0.6,
    pragmatist: 0.95,
    researcher: 0.7,
    synthesizer: 0.6,
  },
  "deepseek-r1": {
    architect: 0.6,
    critic: 0.7,
    pragmatist: 0.5,
    researcher: 0.95,
    synthesizer: 0.55,
  },
  "claude-sonnet": {
    architect: 0.65,
    critic: 0.6,
    pragmatist: 0.7,
    researcher: 0.6,
    synthesizer: 0.95,
  },
};

// Must stay in sync with ROLE_AFFINITY keys
const ALL_ROLES = ["architect", "critic", "pragmatist", "researcher", "synthesizer"] as const;

/**
 * Greedy bipartite matching: assign roles to models maximizing total affinity.
 * Uses greedy approach (sufficient for <=5 participants).
 */
export function assignRoles(modelIds: string[]): Record<string, string> {
  const assignment: Record<string, string> = {};
  const usedRoles = new Set<string>();
  const usedModels = new Set<string>();

  // Build all (model, role, score) pairs sorted by score desc
  const pairs: { model: string; role: string; score: number }[] = [];
  for (const model of modelIds) {
    const affinities = ROLE_AFFINITY[model] ?? {};
    for (const role of ALL_ROLES) {
      pairs.push({ model, role, score: affinities[role] ?? 0.5 });
    }
  }
  pairs.sort((a, b) => b.score - a.score);

  for (const { model, role } of pairs) {
    if (usedModels.has(model) || usedRoles.has(role)) {
      continue;
    }
    assignment[model] = role;
    usedModels.add(model);
    usedRoles.add(role);
    if (usedModels.size === modelIds.length) {
      break;
    }
  }

  // Assign remaining models to remaining roles
  for (const model of modelIds) {
    if (!assignment[model]) {
      for (const role of ALL_ROLES) {
        if (!usedRoles.has(role)) {
          assignment[model] = role;
          usedRoles.add(role);
          break;
        }
      }
      // If all roles taken, assign generic
      if (!assignment[model]) {
        assignment[model] = "participant";
      }
    }
  }

  return assignment;
}

// -- 7E: Dropout detection & recovery --

/**
 * Matches the exact sentinel text index.ts emits when a participant call fails:
 *   `[${model}/${role}] (error)` or `[${model}/${role}] (no response)`.
 * The model ref itself contains a slash (e.g. "openai/o3"), so the bracketed part is
 * matched non-greedily across any chars; the trailing parenthetical is the signal.
 */
export const DROPOUT_SENTINEL = /^\[.+\] \((error|no response)\)$/;

/** 7E: true when `text` is a participant-failure sentinel, not a real response. */
export function isDropout(text: string): boolean {
  return DROPOUT_SENTINEL.test(text.trim());
}

/** 7E: true when `text` says something: neither empty nor a failure sentinel. */
export function isAnswer(text: string): boolean {
  return text.trim() !== "" && !isDropout(text);
}

/**
 * 7E: recover a phase's `responses` map in place. For each id whose response is a
 * sentinel, ask `selectBackup(role)` for a not-yet-active backup profile and re-issue
 * the call once via `callBackup`. If the backup also returns a sentinel (or no backup
 * exists), record a Dropout. Returns the dropouts collected (responses mutated).
 *
 * Recovery is a SECOND serialized pass after the parallel phase — it raises latency
 * and re-spends budget (the backup call is charged like any other), and caps backup
 * attempts at 1 per slot so a provider-wide outage cannot loop.
 */
export async function recoverPhase(
  phase: string,
  responses: Record<string, string>,
  roleOf: (modelId: string) => string,
  selectBackup: (role: string, activeIds: Set<string>) => DebateParticipant | null,
  callBackup: (backup: DebateParticipant, phase: string) => Promise<string>,
): Promise<Dropout[]> {
  const dropouts: Dropout[] = [];
  const activeIds = new Set(Object.keys(responses));

  for (const [modelId, text] of Object.entries(responses)) {
    if (!isDropout(text)) continue;
    const role = roleOf(modelId);
    const backup = selectBackup(role, activeIds);
    if (!backup) {
      dropouts.push({ modelId, phase, reason: "no backup available" });
      continue;
    }
    let recovered: string;
    try {
      recovered = await callBackup(backup, phase);
    } catch {
      recovered = `[${backup.modelId}/${role}] (error)`;
    }
    if (isDropout(recovered)) {
      dropouts.push({ modelId, phase, reason: "backup also failed" });
    } else {
      // Promote the backup's text in place of the dropped participant's slot.
      responses[modelId] = recovered;
      activeIds.add(backup.modelId);
    }
  }
  return dropouts;
}

// -- Convergence Detection --

/** The words of a text without the punctuation around them. */
function bareWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[.,;:!?"'()*_`]+|[.,;:!?"'()*_`]+$/g, ""))
    .filter(Boolean);
}

/** The words two texts are compared by: no sentence punctuation; numbers count whatever their length. */
function comparableWords(text: string): Set<string> {
  return new Set(bareWords(text).filter((w) => w.length > 3 || /\d/.test(w)));
}

/**
 * Simple convergence: check if synthesis texts are semantically similar.
 * Uses Jaccard similarity of word sets as a lightweight proxy for embedding distance.
 */
export function checkConvergence(
  currentSynthesis: string,
  previousSynthesis: string | undefined,
  threshold: number = DEFAULT_DEBATE_CONFIG.convergenceThreshold,
): boolean {
  if (previousSynthesis === undefined) {
    return false;
  }

  const wordsA = comparableWords(currentSynthesis);
  const wordsB = comparableWords(previousSynthesis);

  // Two texts of short words only ("yes" / "no") leave nothing to compare by word set.
  if (wordsA.size === 0 && wordsB.size === 0) {
    return bareWords(currentSynthesis).join(" ") === bareWords(previousSynthesis).join(" ");
  }

  const intersection = new Set([...wordsA].filter((w) => wordsB.has(w)));
  const union = new Set([...wordsA, ...wordsB]);

  const jaccard = union.size > 0 ? intersection.size / union.size : 0;
  // High jaccard = similar = converged. threshold is the max distance, so converged if (1-jaccard) < threshold
  return 1 - jaccard < threshold;
}

/**
 * Check convergence with a combined metric: text similarity + ratification agreement.
 */
export function checkConvergenceWithRatification(
  currentSynthesis: string,
  previousSynthesis: string | undefined,
  ratification: Record<string, "accept" | "reject" | "amend">,
  config: DebateConfig = DEFAULT_DEBATE_CONFIG,
): boolean {
  const textConverged = checkConvergence(
    currentSynthesis,
    previousSynthesis,
    config.convergenceThreshold,
  );

  const votes = Object.values(ratification);
  const acceptRate = votes.filter((v) => v === "accept").length / (votes.length || 1);

  // Combined: lambda * textSimilarity + (1-lambda) * acceptRate > (1 - threshold)
  // Simplified: if text converged AND majority accepts, converged
  const combined =
    config.convergenceLambda * (textConverged ? 1 : 0) +
    (1 - config.convergenceLambda) * acceptRate;
  return combined > 1 - config.convergenceThreshold;
}

// -- Cost Tracking --

export function estimatePhaseCost(
  model: ProviderProfile,
  inputTokens: number,
  outputTokens: number,
): number {
  return (
    (inputTokens / 1000) * model.costPer1kInput + (outputTokens / 1000) * model.costPer1kOutput
  );
}

export function totalDebateCost(costs: DebateCost[]): number {
  return costs.reduce((sum, c) => sum + c.estimatedCost, 0);
}

// -- Merging --

/** The order in which participants are asked to merge: the synthesizer, then the best at it of the others. */
export function synthesizerFirst(participants: DebateParticipant[]): DebateParticipant[] {
  const fitness = (p: DebateParticipant): number =>
    p.role === "synthesizer" ? 1 : (ROLE_AFFINITY[p.modelId]?.synthesizer ?? 0.5);
  return participants.toSorted((a, b) => fitness(b) - fitness(a));
}

/**
 * One synthesis of what was answered, error texts left out. `mergers` are asked in turn until one gives a text.
 * Without one it is what the last of them returned, or empty when there was nothing to merge or nobody to ask.
 * FORK 2026-12-22: pass only participants that answered. A model that is down merges nothing, and the good
 * proposals were lost with it.
 */
export async function mergeAnswers(
  mergers: DebateParticipant[],
  answers: { proposals: string[]; challenges?: string[]; defenses?: string[] },
  costs: DebateCost[],
): Promise<string> {
  const answered = (texts: string[] = []): string[] => texts.filter((text) => !isDropout(text));
  const proposals = answered(answers.proposals);
  const challenges = answered(answers.challenges);
  const defenses = answered(answers.defenses);
  const inputTokens = estimateTokens([...proposals, ...challenges, ...defenses].join(""));
  let synthesis = "";
  // No proposal at all: a synthesis would be a text that no participant proposed.
  for (const merger of proposals.length > 0 ? mergers : []) {
    synthesis = await merger.synthesize(proposals, challenges, defenses);
    const outputTokens = estimateTokens(synthesis);
    costs.push({
      phase: "synthesize",
      model: merger.modelId,
      inputTokens,
      outputTokens,
      estimatedCost: estimatePhaseCost(merger.profile, inputTokens, outputTokens),
    });
    if (isAnswer(synthesis)) {
      break;
    }
  }
  return synthesis;
}

// -- 5-Phase Protocol --

/**
 * Run a single debate round through all 5 phases.
 */
/**
 * 7E: optional dropout-recovery wiring. When supplied, the PROPOSE phase is scanned
 * for sentinel responses and each is recovered via a promoted backup participant (one
 * attempt). Omitting `recovery` leaves runDebateRound behaviour byte-identical to the
 * original protocol (the existing test suite asserts this).
 */
export interface RecoveryHooks {
  /** Pick a not-yet-active backup for a dropped role, or null. */
  selectBackup: (role: string, activeIds: Set<string>) => DebateParticipant | null;
  /** Re-issue the failing phase for the backup; resolves to the backup's text. */
  callBackup: (backup: DebateParticipant, phase: string) => Promise<string>;
}

export async function runDebateRound(
  task: string,
  participants: DebateParticipant[],
  roundNumber: number,
  prevRound?: DebateRound,
  config: DebateConfig = DEFAULT_DEBATE_CONFIG,
  recovery?: RecoveryHooks,
  /** 7F: a resumed debate's last synthesis. Read by propose only, never by convergence. */
  seedSynthesis?: string,
): Promise<DebateRound> {
  const costs: DebateCost[] = [];
  const dropouts: Dropout[] = [];
  const priorSynthesis = prevRound?.synthesis ?? seedSynthesis;
  const proposeInputTokens = estimateTokens(task + (priorSynthesis ?? ""));

  // Phase 1: PROPOSE (parallel)
  const proposalEntries = await Promise.all(
    participants.map(async (p) => {
      const proposal = await p.propose(task, p.role, priorSynthesis);
      costs.push({
        phase: "propose",
        model: p.modelId,
        inputTokens: proposeInputTokens,
        outputTokens: estimateTokens(proposal),
        estimatedCost: estimatePhaseCost(p.profile, proposeInputTokens, estimateTokens(proposal)),
      });
      return [p.modelId, proposal] as const;
    }),
  );
  const proposals = Object.fromEntries(proposalEntries);
  const backups: DebateParticipant[] = []; // those that answered in place of a participant

  // 7E: detect sentinel proposals and promote a backup rather than letting the
  // sentinel flow into challenge/synthesize as a real proposal (recon Risk 3).
  if (recovery) {
    const roleOf = (modelId: string): string =>
      participants.find((p) => p.modelId === modelId)?.role ?? "participant";
    const phaseDropouts = await recoverPhase(
      "propose",
      proposals,
      roleOf,
      recovery.selectBackup,
      async (backup, phase) => {
        const text = await recovery.callBackup(backup, phase);
        if (!isDropout(text)) {
          backups.push(backup);
        }
        // The backup is sent the task alone (index.ts callBackup), so that is what it costs.
        costs.push({
          phase,
          model: backup.modelId,
          inputTokens: estimateTokens(task),
          outputTokens: estimateTokens(text),
          estimatedCost: estimatePhaseCost(
            backup.profile,
            estimateTokens(task),
            estimateTokens(text),
          ),
        });
        return text;
      },
    );
    dropouts.push(...phaseDropouts);
  }

  // A proposal that failed and was not recovered is no proposal: nobody challenges, defends or merges it.
  const standing = participants.filter((p) => !isDropout(proposals[p.modelId]));

  // Nobody answered, backups included: there is nothing to challenge, merge or vote on. A synthesis
  // of no proposals would be one model's own invention, handed on as what the table agreed.
  if (standing.length === 0) {
    return {
      roundNumber,
      proposals,
      challenges: {},
      defenses: {},
      synthesis: "",
      ratification: {},
      converged: false,
      costs,
      ...(dropouts.length > 0 ? { dropouts } : {}),
    };
  }

  // Phase 2: CHALLENGE (each challenges all others, parallel)
  const challenges: Record<string, Record<string, string>> = {};
  await Promise.all(
    participants.map(async (attacker) => {
      challenges[attacker.modelId] = {};
      await Promise.all(
        standing
          .filter((t) => t.modelId !== attacker.modelId)
          .map(async (target) => {
            const challenge = await attacker.challenge(proposals[target.modelId], attacker.role);
            challenges[attacker.modelId][target.modelId] = challenge;
            costs.push({
              phase: "challenge",
              model: attacker.modelId,
              inputTokens: estimateTokens(proposals[target.modelId]),
              outputTokens: estimateTokens(challenge),
              estimatedCost: estimatePhaseCost(
                attacker.profile,
                estimateTokens(proposals[target.modelId]),
                estimateTokens(challenge),
              ),
            });
          }),
      );
    }),
  );

  // Phase 3: DEFEND (parallel)
  const defenseEntries = await Promise.all(
    standing.map(async (p) => {
      const attacks = Object.values(challenges)
        .map((c) => c[p.modelId])
        .filter((a) => a && !isDropout(a));
      const defense = await p.defend(attacks, p.role);
      costs.push({
        phase: "defend",
        model: p.modelId,
        inputTokens: attacks.reduce((s, a) => s + estimateTokens(a), 0),
        outputTokens: estimateTokens(defense),
        estimatedCost: estimatePhaseCost(
          p.profile,
          attacks.reduce((s, a) => s + estimateTokens(a), 0),
          estimateTokens(defense),
        ),
      });
      return [p.modelId, defense] as const;
    }),
  );
  const defenses = Object.fromEntries(defenseEntries);

  // Phase 4: SYNTHESIZE (single synthesizer: that role first, then whoever else answered this round, backups last).
  const live = participants.filter((_p, i) => !isDropout(proposalEntries[i][1]));
  const mergers = [...synthesizerFirst(live), ...backups];
  const synthesis = await mergeAnswers(
    mergers,
    {
      proposals: Object.values(proposals),
      challenges: Object.values(challenges).flatMap((c) => Object.values(c)),
      defenses: Object.values(defenses),
    },
    costs,
  );
  if (!isAnswer(synthesis)) {
    dropouts.push({
      modelId: mergers[0].modelId,
      phase: "synthesize",
      reason: mergers.length > 1 ? "stand-in also failed" : "no stand-in available",
    });
  }

  // Phase 5: RATIFY (parallel). Nobody votes on an error text.
  const ratEntries = await Promise.all(
    (isAnswer(synthesis) ? participants : []).map(async (p) => {
      const vote = await p.ratify(synthesis);
      costs.push({
        phase: "ratify",
        model: p.modelId,
        inputTokens: estimateTokens(synthesis),
        outputTokens: 5, // single word
        estimatedCost: estimatePhaseCost(p.profile, estimateTokens(synthesis), 5),
      });
      return [p.modelId, vote] as const;
    }),
  );
  // A model that is down is neither for the synthesis nor against it.
  const ratification = Object.fromEntries(
    ratEntries.filter(([, vote]) => vote !== null),
  ) as DebateRound["ratification"];

  // A failed synthesizer returns the same error text, or none, every round: that looks like agreement.
  const converged =
    isAnswer(synthesis) &&
    checkConvergenceWithRatification(synthesis, prevRound?.synthesis, ratification, config);

  return {
    roundNumber,
    proposals,
    challenges,
    defenses,
    synthesis,
    ratification,
    converged,
    costs,
    ...(dropouts.length > 0 ? { dropouts } : {}),
  };
}

/**
 * The round a debate's result comes from, its votes included: the newest one with a synthesis. An outage in a
 * later round must not throw away the synthesis the debate already had.
 */
export function decidingRound(rounds: DebateRound[]): DebateRound | undefined {
  return rounds.findLast((r) => isAnswer(r.synthesis)) ?? rounds[rounds.length - 1];
}

/**
 * 7F: cross-tool-call context carried into a resumed debate. Today it carries the
 * prior debate's last synthesis, which round 1's PROPOSE phase picks up exactly the
 * way an intra-debate prevRound synthesis already does (real-participant.ts seeds
 * `priorSynthesis` into the propose prompt). Optional and additive — omitting it
 * leaves runDebate behaviour byte-identical to the original (the existing suite
 * asserts this).
 */
export interface ContextMixin {
  priorSynthesis?: string;
}

/**
 * Run a full multi-round debate until convergence or max rounds.
 *
 * 7F: an optional `contextMixin` seeds round 1's propose with a prior synthesis
 * (multi-turn speaker memory) without changing the per-round protocol: round 1 gets it
 * as `seedSynthesis`, not as a `prevRound`, so it cannot count as a round to converge with.
 */
export async function runDebate(
  task: string,
  participants: DebateParticipant[],
  config: DebateConfig = DEFAULT_DEBATE_CONFIG,
  recovery?: RecoveryHooks,
  contextMixin?: ContextMixin,
): Promise<DebateResult> {
  const rounds: DebateRound[] = [];
  let converged = false;
  let convergenceRound: number | null = null;

  // 7F: a non-empty priorSynthesis from a resumed debate seeds round 1, and the rounds after it
  // for as long as this debate has no synthesis of its own. It is context, NOT live state — never
  // replayed as a real round (so it is not pushed into `rounds` and does not affect convergence),
  // only handed to propose, which is charged for reading it.
  const seedSynthesis = contextMixin?.priorSynthesis?.trim()
    ? contextMixin.priorSynthesis
    : undefined;

  // The spend is checked after each round, so without a budget not even the first one may start.
  const maxRounds = config.maxBudgetPerDebate > 0 ? config.maxRounds : 0;
  for (let i = 0; i < maxRounds; i++) {
    const round = await runDebateRound(
      task,
      participants,
      i + 1,
      // A round whose merge failed has no text to refine.
      rounds.findLast((r) => isAnswer(r.synthesis)),
      config,
      recovery,
      seedSynthesis,
    );
    rounds.push(round);

    // Nobody answered, backups included: another round would only repeat the failures.
    if (Object.values(round.proposals).every(isDropout)) {
      break;
    }

    // Budget check
    const spent = totalDebateCost(rounds.flatMap((r) => r.costs));
    if (spent >= config.maxBudgetPerDebate) {
      break;
    }

    // Check for ratification failure -> repair (already handled in round logic)
    const rejectCount = Object.values(round.ratification).filter((v) => v === "reject").length;
    if (rejectCount > participants.length * config.ratificationThreshold) {
      // Continue to next round (repair round)
      continue;
    }

    if (round.converged) {
      converged = true;
      convergenceRound = i + 1;
      break;
    }
  }

  const allCosts = rounds.flatMap((r) => r.costs);
  const decided = decidingRound(rounds);
  return {
    task,
    rounds,
    finalSynthesis: decided && isAnswer(decided.synthesis) ? decided.synthesis : "",
    totalCosts: allCosts,
    totalEstimatedCost: totalDebateCost(allCosts),
    converged,
    convergenceRound,
  };
}

// Local approximation: ~4 chars per token. Avoids importing engram event-store
// into the protocol layer, which would create a circular dependency.
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
