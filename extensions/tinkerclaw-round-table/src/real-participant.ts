/**
 * FORK: Real-LLM, CROSS-PROVIDER debate participant for the Round Table (SYNAPSE)
 * extension. Replaces the deterministic createSimulatedParticipant. Each RAAC
 * phase makes ONE real LLM call, routed by ROLE to a concrete configured
 * cross-provider model ref (Anthropic + OpenAI + Google) for genuine cognitive
 * diversity. The model call is injected as `callModel` so this module is
 * unit-testable and so the live wiring (index.ts) can route through
 * fork.subagents.spawn + agent.wait + chat.history — sharing the tinker-bridge
 * billing harness and the 8-worker fan-out budget. No new transport.
 */

import type { ProviderProfile } from "./cognitive-diversity.js";
import { isDropout, type DebateParticipant } from "./raac-protocol.js";

export type Phase = "propose" | "challenge" | "defend" | "synthesize" | "ratify";

// F2: role → concrete configured cross-provider model ref. Verified present in
// agents.defaults.models (~/.openclaw/openclaw.json). DeepSeek is NOT configured,
// so the researcher role substitutes openai/o3 (closest math/code/CoT reasoner),
// keeping a 3-vendor spread (Anthropic + OpenAI + Google).
const ROLE_MODEL: Record<string, string> = {
  architect: "claude-code/claude-opus-5-5",
  critic: "openai/gpt-5.3-codex",
  pragmatist: "google/gemini-3.1-pro-preview",
  researcher: "openai/o3",
  synthesizer: "claude-code/claude-sonnet-5-5",
};
const FALLBACK_MODEL = "claude-code/claude-sonnet-5-5";

/**
 * 7B: user-configurable role -> model-ref map ("provider/model"). Supplied from
 * `openclaw.plugin.json:configSchema.properties.roleModels`. Lets a cloner whose
 * catalog lacks the 2026 default refs keep genuine cross-provider diversity
 * instead of silently collapsing every role to FALLBACK_MODEL.
 */
export type RoleModels = Record<string, string>;

/**
 * 7B precedence: roleModels[role] (config override) -> ROLE_MODEL[role] (builtin
 * default) -> FALLBACK_MODEL. An empty-string override is ignored (treated as
 * unset) so a malformed config key cannot route a role to "".
 */
export function modelForRole(role: string, overrides?: RoleModels): string {
  const override = overrides?.[role];
  if (typeof override === "string" && override.trim().length > 0) {
    return override.trim();
  }
  return ROLE_MODEL[role] ?? FALLBACK_MODEL;
}

/** The builtin defaults, exported so callers/validators can compare against them. */
export const DEFAULT_ROLE_MODELS: Readonly<RoleModels> = ROLE_MODEL;
export { FALLBACK_MODEL };

/** Must equal `LEAF_RESOLVER_SLOT` in `src/infra/thalamus-call-router.ts`; a test compares them. */
export const THALAMUS_LEAF_RESOLVER_SLOT = "openclaw.thalamus.leafModelResolver";

/**
 * FORK 2026-10-03: while Thalamus is working, it owns these model choices. A Claude role on
 * its builtin model asks Thalamus, per call, for the model of that call; the builtin stays the fallback. A `roleModels`
 * override is a model named on purpose and is kept, and the other vendors' roles keep theirs: Thalamus picks only
 * `claude-code` models (its charter ruling C2), so it cannot own them. Read by `Symbol.for` key with no import; a throw
 * or a malformed answer counts as no answer.
 */
export function thalamusRoleModel(args: {
  role: string;
  model: string;
  prompt: string;
  overrides?: RoleModels;
}): string {
  if (!args.model.startsWith("claude-code/")) return args.model;
  if (typeof args.overrides?.[args.role] === "string" && args.overrides[args.role].trim()) {
    return args.model;
  }
  const slot = (globalThis as Record<symbol, unknown>)[Symbol.for(THALAMUS_LEAF_RESOLVER_SLOT)];
  const resolve = (slot as { resolve?: (r: unknown) => unknown } | undefined)?.resolve;
  if (typeof resolve !== "function") return args.model;
  try {
    const out = resolve.call(slot, {
      prompt: args.prompt,
      label: `debate:${args.role}`,
      site: "round-table",
    }) as { model?: unknown } | undefined;
    return typeof out?.model === "string" && out.model.startsWith("claude-code/")
      ? out.model
      : args.model;
  } catch {
    return args.model;
  }
}

/**
 * 7B: one role whose chosen ref was unavailable in the host catalog and had to
 * fall back. Surfacing these (one WARN per substitution at debate start) makes a
 * silent cross-provider-diversity collapse visible (recon Risk 1).
 */
export interface Substitution {
  role: string;
  requested: string;
  fellBackTo: string;
}

/**
 * 7B: validate each profile's chosen ref against the host catalog. `resolveAvailable`
 * returns true when a ref is resolvable (e.g. a thin wrapper over the gateway's
 * model-resolution path). Records a substitution for every role whose chosen ref is
 * unavailable; the debate still runs (graceful-degrade — see the 7B open question),
 * but the caller can WARN per entry. Pure + injectable so it is unit-testable.
 */
export async function validateRoleModels(
  profiles: Array<{ role: string }>,
  resolveAvailable: (ref: string) => boolean | Promise<boolean>,
  overrides?: RoleModels,
): Promise<Substitution[]> {
  const subs: Substitution[] = [];
  const seen = new Set<string>();
  for (const { role } of profiles) {
    if (seen.has(role)) continue;
    seen.add(role);
    const requested = modelForRole(role, overrides);
    const ok = await resolveAvailable(requested);
    if (!ok) {
      subs.push({ role, requested, fellBackTo: FALLBACK_MODEL });
    }
  }
  return subs;
}

export interface PhaseContext {
  task?: string;
  role: string;
  priorSynthesis?: string;
  proposal?: string;
  attacks?: string[];
  proposals?: string[];
  challenges?: string[];
  defenses?: string[];
  synthesis?: string;
}

export function buildPhasePrompt(
  phase: Phase,
  profile: ProviderProfile,
  ctx: PhaseContext,
): string {
  const header =
    `You are a debate participant in role "${ctx.role}". ` +
    `Your strengths: ${profile.strengths.join(", ")}. ` +
    `Be concise (<=120 words). This is the ${phase.toUpperCase()} phase.\n\n`;
  switch (phase) {
    case "propose":
      return (
        header +
        `Task: ${ctx.task}\n` +
        (ctx.priorSynthesis ? `Prior synthesis to refine: ${ctx.priorSynthesis}\n` : "") +
        `Write your proposal.`
      );
    case "challenge":
      return header + `Proposal under review:\n${ctx.proposal}\n\nWrite your strongest challenge.`;
    case "defend":
      return (
        header +
        `Challenges against your proposal:\n- ${(ctx.attacks ?? []).join("\n- ")}\n\nDefend it.`
      );
    case "synthesize":
      return (
        header +
        `Proposals:\n- ${(ctx.proposals ?? []).join("\n- ")}\n\n` +
        `Challenges:\n- ${(ctx.challenges ?? []).join("\n- ")}\n\n` +
        `Defenses:\n- ${(ctx.defenses ?? []).join("\n- ")}\n\n` +
        `Write a single synthesized consensus position.`
      );
    case "ratify":
      return (
        header +
        `Proposed synthesis:\n${ctx.synthesis}\n\n` +
        `Vote with exactly ONE word on its own first line: ACCEPT, REJECT, or AMEND. ` +
        `Then one sentence of reasoning.`
      );
  }
}

/**
 * "unacceptable", "not accept", "cannot really accept": a refusal that contains "accept".
 * FORK 2026-12-24: a contraction counts as a whole, since what was left of it hid the vote, and so do the
 * longer refusals, such as "unable to accept". Only words of such a phrase may stand in between: "not
 * opposed to accepting" is no refusal.
 */
const REFUSED_ACCEPT =
  /\bunaccept\w*|\b(?:not|never|cannot|unable|\w+n['’]t)\s+(?:(?:able|willing|ready|prepared|going|in a position|in good conscience|think|believe|that|i|we|can|could|should|would|to|be)\s+)*(?:\w+\s+)?accept\w*/g;

export function normalizeVote(text: string): "accept" | "reject" | "amend" | null {
  // A failed call is not a vote.
  if (isDropout(text)) return null;
  // First explicit keyword wins, which is the vote line when the model kept to the prompt. A noun
  // ("the amendment", "two rejections") is talk about votes: it counts only when no vote word does.
  // Default accept (consensus-biased; matches prior createSimulatedParticipant behavior
  // where ratify always returned "accept").
  const said = text.toLowerCase().replace(REFUSED_ACCEPT, "reject");
  const vote =
    said.match(/\b(accept|reject|amend)(?:s|ed|ing)?\b/) ?? said.match(/\b(accept|reject|amend)/);
  return (vote?.[1] as "accept" | "reject" | "amend" | undefined) ?? "accept";
}

export interface RealParticipantDeps {
  /** Make one LLM call. Resolves with the final assistant text. */
  callModel: (args: {
    model: string;
    prompt: string;
    phase: Phase;
    role: string;
  }) => Promise<string>;
}

export function createRealParticipant(
  profile: ProviderProfile,
  deps: RealParticipantDeps,
  overrides?: RoleModels,
): DebateParticipant {
  const model = modelForRole(profile.role, overrides);
  const call = (phase: Phase, ctx: PhaseContext) =>
    deps.callModel({ model, prompt: buildPhasePrompt(phase, profile, ctx), phase, role: ctx.role });
  return {
    modelId: profile.modelId,
    role: profile.role,
    profile,
    async propose(task, role, priorSynthesis) {
      return call("propose", { task, role, priorSynthesis });
    },
    async challenge(proposal, role) {
      return call("challenge", { proposal, role });
    },
    async defend(attacks, role) {
      return call("defend", { attacks, role });
    },
    async synthesize(proposals, challenges, defenses) {
      return call("synthesize", { proposals, challenges, defenses, role: profile.role });
    },
    async ratify(synthesis) {
      return normalizeVote(await call("ratify", { synthesis, role: profile.role }));
    },
  };
}
