// src/infra/thalamus-role-shadow.ts
//
// FORK 2026-12-13 — THE ROLE POLICY SHADOW HOOK. The two call sites that choose a model by role (the chat path in
// src/auto-reply/reply/model-selection.ts, the managed subagent path in src/agents/agent-command.ts) call this next to
// their own pick. It computes what the owner-approved policy (src/shared/thalamus-role-policy.ts) would run, records
// both picks as ONE agent event per turn per session, and returns the live pick's fate:
//   off      nothing is computed (the gate is read before any candidate is built).
//   shadow   computed and recorded for turns of an OBJECTIVE created at or after `rolePolicy.shadowSince`; `apply`
//            is null, so the call site keeps its own pick untouched.
//   enforce  same record, and `apply` names the policy pick for an eligible turn (the call site applies it, after
//            checking enforce and the pin again itself).
//
// WHO IS ADMITTED (review B3). Only a turn that belongs to an objective: a ticket of an area root, the slave of a chain
// a ticket masters, or a managed spawn whose spawner chain leads to such a ticket. Its age is the ticket's birth, read
// from its key and its desk tab id (`keyBirth`), never a session start. A root, a standalone chain, a headless spawn
// or an unknown owner is not admitted, with `newTicketsOnly` false as well. The cheap checks (mode, stamp, a turn
// already recorded in shadow) run before the desk files are read; the candidates are built only for an admitted turn
// with no pin (review 11).
//
// THE RECORD. Stream `thalamus-role` (its own stream: the Tinker UI folds every `thalamus` event into its turn panel,
// so a shadow row there would draw as a decision), phase `role-shadow`. The Thalamus plugin writes it to its ledger as
// a fresh point of kind `role-shadow` (extensions/tinkerclaw-thalamus/src/role-shadow-record.ts). It carries the role,
// the reasons, both picks, the delegation estimate and which inputs were observed or estimated. It never carries the
// prompt: the task text is read to classify its shape and goes no further. Unknown values are null.
//
// ONE RECORD PER TURN. The caller names the turn (`turnKey`: the run id, or a fingerprint of the prompt kept in memory
// only). The memory below holds ONLY which turn of each session was already recorded, never a routing result: every
// call reads the mode, the pin and the candidates fresh (review B1, 2026-12-13: a cached enforce pick was handed back
// after an in-process switch to shadow and over a new pin). A repeat in shadow or off returns nothing and records
// nothing; a repeat in enforce recomputes the pick from the current inputs and records nothing.

import {
  canonKey,
  isTicketOf,
  type AreaView,
  type ChainPair,
} from "../gateway/tab-chain-contract.js";
import { resolveGptRuntime, toGptBoardKey, toGptRuntimeKey } from "../shared/gpt-runtime.js";
import { relCostLookup } from "../shared/rel-cost-table.js";
import {
  chooseRolePick,
  classifyComplexity,
  classifyVerifiability,
  COLD_START_2026_12_13,
  keyBirth,
  estimateDelegation,
  pairForPolicyRole,
  policyEffort,
  policyPick,
  resolvePolicyRole,
  rolePolicyFromGatewayConfig,
  rolePolicyGate,
  type DelegationEstimate,
  type PolicyCandidate,
  type PolicyPick,
  type PolicyRole,
  type RoleHints,
  type RoleObjective,
} from "../shared/thalamus-role-policy.js";
import {
  rankRoleRoutes,
  THALAMUS_ROLE_PAIRS,
  type ThalamusRole,
} from "../shared/thalamus-role-routing.js";
import { emitAgentEvent } from "./agent-events.js";
import { thalamusRouteUnavailable } from "./thalamus-billing.js";

export const ROLE_SHADOW_STREAM = "thalamus-role";

/**
 * Uncached input tokens per call of a WARM chat on each model, OBSERVED 2026-12-13 (REPORT.md §2, tinker chat rows).
 * Used as the size of "the unit" in the delegation estimate, so that input is labelled `estimated`: a unit is not a
 * call. Missing model: no estimate (null), never a default.
 */
export const UNIT_TOKENS_2026_12_13: Readonly<Record<string, number>> = {
  "claude-code/claude-opus-5-5": 73_000,
  "openai-codex/gpt-6.2-sol": 54_000,
  "openai-codex/gpt-6.3-astra": 48_000,
  "claude-code/claude-sonnet-5-5": 96_000,
};

export type RoleShadowLive = {
  /** `provider/model` the call site runs. */
  model: string;
  /** The effort the call site chose; null when it is decided later or not at all. */
  effort: string | null;
  /**
   * When that effort was read (review 9). `final`: nothing after the call site changes it. `pre-directive`: a later
   * step can still change it (the chat's pins and allocator in get-reply-directives.ts, a subagent's default and
   * fallback in agent-command.ts), so the record never claims the efforts matched.
   */
  effortStage: "final" | "pre-directive";
};

export type RoleShadowInput<C extends PolicyCandidate = PolicyCandidate> = {
  cfg: unknown;
  site: "chat" | "subagent";
  sessionKey: string;
  /** The objective this turn belongs to, read only after the cheap checks. Null: not admitted. */
  objective: () => RoleObjective | null;
  /** Names the turn for the one-record rule: the run id, or a fingerprint when there is none. Never emitted. */
  turnKey: string;
  /** The turn's real run id. Without one no row is written: a row must join its run (review B3). */
  runId?: string;
  /** Built only after the gate passes (a chat's role reads the area files). */
  hints: () => RoleHints;
  pin: { model: string; effort?: string | null } | null;
  ownerRow?: { key: string; effort?: string | null } | null;
  /** The pair's candidates, already through the call site's live filters and in its order. Built only when needed. */
  candidatesFor: (pair: ThalamusRole) => C[];
  live: RoleShadowLive;
  /**
   * Will a policy effort handed back in enforce really run? true: the call site sets it. false: a pin keeps the live
   * one. null: a later step decides (unknown). Absent: null.
   */
  effortApplies?: boolean | null;
};

export type RoleShadowResult<C extends PolicyCandidate = PolicyCandidate> = {
  recorded: boolean;
  role: PolicyRole | null;
  policy: PolicyPick | null;
  /** Enforce only: the policy pick to run, with the candidate it came from. Null in shadow and off. */
  apply: (PolicyPick & { model: string; candidate: C | null }) | null;
};

const NOTHING = { recorded: false, role: null, policy: null, apply: null } as const;

type Emit = (event: Parameters<typeof emitAgentEvent>[0]) => void;

/** Session key → the turn key already recorded. Never a pick: see ONE RECORD PER TURN above. */
const recordedTurn = new Map<string, string>();
const MAX_SESSIONS = 2_000;

/** The desk as the call site read it once: the area book and the chains (tab-chain-contract.ts). */
export type RoleDesk = { view: AreaView | null; chains: readonly ChainPair[] };

/** A chat's birth: the earliest stamp of its key and of any desk tab that holds it (a /clear keeps the tab id). */
function birthOf(view: AreaView, key: string): number | null {
  const stamps = [keyBirth(key)];
  for (const tab of view.deskTabs) {
    if (
      typeof tab?.sessionKey === "string" &&
      canonKey(tab.sessionKey) === key &&
      typeof tab.id === "string"
    )
      stamps.push(keyBirth(tab.id));
  }
  const known = stamps.filter((t): t is number => t != null);
  return known.length > 0 ? Math.min(...known) : null;
}

function isTicket(view: AreaView, key: string): boolean {
  return [...view.roots.values()].some((root) => isTicketOf(view, key, root));
}

/**
 * The objective of a chat: itself when it is a ticket of an area root, the master's ticket when it is the slave of a
 * chain a ticket masters. A root, a standalone chain or an unfiled chat has none.
 */
export function objectiveForChat(desk: RoleDesk, sessionKey: string): RoleObjective | null {
  const view = desk.view;
  if (!view) return null;
  const key = canonKey(sessionKey);
  if (isTicket(view, key)) return { ticketKey: key, via: "ticket", createdAt: birthOf(view, key) };
  const chain = desk.chains.find(
    (c) => typeof c.slave.sessionKey === "string" && canonKey(c.slave.sessionKey) === key,
  );
  const master = chain?.master.sessionKey ? canonKey(chain.master.sessionKey) : "";
  if (master && isTicket(view, master))
    return { ticketKey: master, via: "chain-slave", createdAt: birthOf(view, master) };
  return null;
}

const SUBAGENT_KEY = /:subagent:/;
const MAX_SPAWN_HOPS = 8;

/**
 * The objective of a managed spawn: walk up from its owner (the caller passes the spawn's `chatSessionKey`, else its
 * spawner) through the session store while the key is itself a subagent, taking at each hop `chatSessionKey`, else
 * `spawnedBy`, else `parentSessionKey`, then take that chat's objective. chatSessionKey is already the top chat, so a
 * spawn the CLI made from a ticket (spawnedBy = the headless sink) finds its ticket in one step. A spawn with no asking
 * chat whose spawner is the headless sink, a loop or a missing link has none: the owner is unknown, so the turn is
 * not admitted.
 */
export function objectiveForSpawn(
  desk: RoleDesk,
  store:
    | Readonly<
        Record<
          string,
          { spawnedBy?: string; parentSessionKey?: string; chatSessionKey?: string } | undefined
        >
      >
    | undefined,
  spawner: string | undefined,
): RoleObjective | null {
  let key = spawner?.trim() ? canonKey(spawner) : "";
  const seen = new Set<string>();
  for (let hop = 0; key && SUBAGENT_KEY.test(key); hop++) {
    if (hop >= MAX_SPAWN_HOPS || seen.has(key)) return null;
    seen.add(key);
    const entry = store?.[key];
    const up =
      entry?.chatSessionKey?.trim() ||
      entry?.spawnedBy?.trim() ||
      entry?.parentSessionKey?.trim() ||
      "";
    key = up ? canonKey(up) : "";
  }
  if (!key) return null;
  const found = objectiveForChat(desk, key);
  return found ? { ...found, via: "spawn" } : null;
}

/**
 * Is enforce on right now? The call sites ask this again, from the current config, at the moment they would change
 * the pick: a pick computed under enforce must never be applied once the mode is shadow or off (review B1).
 */
export function roleEnforceOn(cfg: unknown): boolean {
  try {
    return rolePolicyFromGatewayConfig(cfg).mode === "enforce";
  } catch {
    return false;
  }
}

/** Test seam: forget the one-record-per-turn memory. */
export function resetRoleShadowTurns(): void {
  recordedTurn.clear();
}

/** A turn key from the prompt, in memory only: FNV-1a over the text plus its length. Not reversible, never emitted. */
export function roleShadowTurnKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${text.length}:${h.toString(36)}`;
}

/**
 * The chat call site's candidates for one pair: its live rungs (already filtered by allowlist, billing, cooling and
 * context window), ranked the live way (strength, headroom) but WITHOUT the bias row leading, one entry per model with
 * every effort rung it has. The owner keeps the row in front, as the live pick does.
 */
export function policyCandidatesFromRungs<
  R extends { key: string; effort: string; headroom?: number; strength?: number },
>(
  rungs: readonly R[],
  pair: ThalamusRole,
  promptText: string,
  preferredKey?: string,
): Array<PolicyCandidate & { rung: R }> {
  const ranked = rankRoleRoutes({
    role: pair,
    promptText,
    candidates: rungs,
    ...(preferredKey ? { preferredKey } : {}),
  });
  return ranked.map((best) => {
    const key = toGptBoardKey(best.key);
    return {
      key,
      available: true,
      efforts: rungs.filter((r) => toGptBoardKey(r.key) === key).map((r) => r.effort),
      rung: best,
    };
  });
}

/**
 * The subagent call site's candidates for one pair, through the same two filters its live check uses
 * (agent-command.ts: `thalamusRouteUnavailable` and the agent allowlist), in the pair's order. A GPT board key is
 * checked under its runtime key too, as model-selection.ts does.
 */
export function subagentPairCandidates(
  cfg: Parameters<typeof thalamusRouteUnavailable>[0],
  pair: ThalamusRole,
  isAllowed: (key: string) => boolean,
): Array<PolicyCandidate & { runtimeKey: string }> {
  const runtime = resolveGptRuntime(cfg);
  return THALAMUS_ROLE_PAIRS[pair].map((key) => {
    const runtimeKey = toGptRuntimeKey(key, runtime);
    return {
      key,
      runtimeKey,
      available:
        !thalamusRouteUnavailable(cfg, runtimeKey, true) &&
        (isAllowed(key) || isAllowed(runtimeKey)),
    };
  });
}

function pairOf(role: PolicyRole, preferStronger: boolean): ThalamusRole[] {
  if (role === "owner") return ["megachat"];
  if (role === "worker") return ["worker"];
  if (role === "executor") return preferStronger ? ["worker", "slave"] : ["slave"];
  return [];
}

function delegationFor(role: PolicyRole, model: string | null): DelegationEstimate | null {
  if (!model || (role !== "worker" && role !== "owner")) return null;
  const worker = toGptBoardKey(model);
  const unit = UNIT_TOKENS_2026_12_13[worker];
  if (unit == null) return null;
  // The executor is the same-vendor seat of the slave pair: a Claude worker hands to Sonnet, a GPT worker to Terra.
  const workerPair = pairForPolicyRole(role);
  const side = Math.max(0, workerPair.indexOf(worker));
  const executor = THALAMUS_ROLE_PAIRS.slave[side] ?? THALAMUS_ROLE_PAIRS.slave[0]!;
  const relCost: Record<string, number | undefined> = {
    [worker]: relCostLookup(worker),
    [executor]: relCostLookup(executor),
  };
  return estimateDelegation({
    workerModel: worker,
    executorModel: executor,
    unitTokens: unit,
    unitSource: "estimated",
    relCost,
    coldStart: COLD_START_2026_12_13,
  });
}

/**
 * Compute the policy pick next to the live one, record both once, and say whether enforce applies it. Never throws
 * into the turn: a failure records nothing and changes nothing.
 */
export function runRoleShadow<C extends PolicyCandidate>(
  input: RoleShadowInput<C>,
  deps: { emit?: Emit; now?: () => number } = {},
): RoleShadowResult<C> {
  try {
    // Cheap checks first, from the config read now (review B1, 11).
    const policyCfg = rolePolicyFromGatewayConfig(input.cfg);
    if (policyCfg.mode === "off") return NOTHING;
    if (policyCfg.newTicketsOnly && policyCfg.shadowSince == null) return NOTHING;
    const seen = recordedTurn.get(input.sessionKey) === input.turnKey;
    // Shadow (and anything that is not enforce) has nothing to hand back, so a repeat, or a turn with no run id
    // (no row can be written), costs nothing.
    if ((seen || !input.runId) && policyCfg.mode !== "enforce") return NOTHING;
    const objective = input.objective();
    const gate = rolePolicyGate(policyCfg, objective);
    if (!gate.compute || !gate.eligible || !objective) return NOTHING;
    const hints = input.hints();
    const { role, reason: roleReason } = resolvePolicyRole(hints);
    if (!role) return NOTHING;
    const complexity = classifyComplexity(hints.task);
    const verifiability = classifyVerifiability(hints.task);
    const effort = policyEffort(complexity, verifiability);
    const candidates = input.pin
      ? []
      : pairOf(role, effort.preferStronger).flatMap((p) => input.candidatesFor(p));
    const pick = policyPick({
      role,
      pin: input.pin,
      ownerRow: input.ownerRow ?? null,
      candidates,
      effort,
    });
    const chosen = chooseRolePick({
      cfg: policyCfg,
      gate,
      live: null as PolicyPick | null,
      policy: pick,
      toLive: (p) => p,
    });
    const apply =
      chosen.applied && chosen.pick?.model
        ? {
            ...chosen.pick,
            model: chosen.pick.model,
            candidate: candidates.find((c) => c.key === chosen.pick?.model) ?? null,
          }
        : null;
    const result: RoleShadowResult<C> = { recorded: false, role, policy: pick, apply };
    // One row per turn, and only a turn with a real run id: the row must join its run.
    if (seen || !input.runId) return result;
    const policyModel = pick.keepLive ? input.live.model : pick.model;
    const policyEffortOut = pick.keepLive ? input.live.effort : pick.effort;
    const sameModel =
      policyModel == null ? null : toGptBoardKey(policyModel) === toGptBoardKey(input.live.model);
    const sameEffort =
      input.live.effortStage !== "final" || policyEffortOut == null || input.live.effort == null
        ? null
        : policyEffortOut === input.live.effort;
    // What the call site really changes (review 9): the model when it differs; the effort when it differs and the
    // site can set it (null: a later step decides, so unknown).
    const appliedModel =
      apply != null && toGptBoardKey(apply.model) !== toGptBoardKey(input.live.model);
    const appliedEffort: boolean | null =
      apply == null || apply.effort == null || apply.effort === input.live.effort
        ? false
        : (input.effortApplies ?? null);
    const now = deps.now ?? Date.now;
    (deps.emit ?? emitAgentEvent)({
      runId: input.runId,
      sessionKey: input.sessionKey,
      stream: ROLE_SHADOW_STREAM,
      data: {
        phase: "role-shadow",
        mode: policyCfg.mode,
        site: input.site,
        role,
        roleReason,
        reason: pick.reason,
        policy: { model: policyModel, effort: policyEffortOut },
        live: {
          model: input.live.model,
          effort: input.live.effort,
          effortStage: input.live.effortStage,
        },
        same: { model: sameModel, effort: sameEffort },
        pinned: pick.pinned,
        keepLive: pick.keepLive,
        applied: appliedModel || appliedEffort === true,
        appliedModel,
        appliedEffort,
        axes: { complexity, verifiability, effortWhy: effort.why },
        delegation: delegationFor(role, policyModel),
        objective: {
          ticketKey: objective.ticketKey,
          via: objective.via,
          createdAt: objective.createdAt,
        },
        shadowSince: policyCfg.shadowSince,
        ...(hints.spawnDepth != null ? { spawnDepth: hints.spawnDepth } : {}),
        t: now(),
      },
    });
    result.recorded = true;
    if (recordedTurn.size >= MAX_SESSIONS && !recordedTurn.has(input.sessionKey)) {
      const oldest = recordedTurn.keys().next().value;
      if (oldest !== undefined) recordedTurn.delete(oldest);
    }
    recordedTurn.set(input.sessionKey, input.turnKey);
    return result;
  } catch {
    // The shadow is a measurement. It never costs the turn.
    return NOTHING;
  }
}
