import { resolveAgentConfig } from "../../agents/agent-scope.js";
import { clearSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import {
  buildConfiguredModelCatalog,
  buildAllowedModelSet,
  modelKey,
  normalizeModelRef,
  normalizeProviderId,
  resolvePersistedOverrideModelRef,
  resolveReasoningDefault,
  resolveThinkingDefault,
} from "../../agents/model-selection.js";
import { resolveQuotaAwareAutoModel } from "../../agents/quota-aware-auto-model.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  canonKey,
  isTicketOf,
  loadAreaView,
  loadChains,
  rootAreaOf,
} from "../../gateway/tab-chain-contract.js";
import { forgetAutoPick, noteCronAutoPick } from "../../infra/cron-auto-picks.js";
import { emitJRouteDecisionFromPlan } from "../../infra/events/j-rows.js";
import { readOrcaBias } from "../../infra/orca-bias-store.js";
import { thalamusBillingForKey, thalamusRouteUnavailable } from "../../infra/thalamus-billing.js";
import {
  buildThalamusBoardParts,
  buildThalamusCatalog,
  thalamusSuggestionFor,
} from "../../infra/thalamus-board-build.js";
import { readThalamusCooling } from "../../infra/thalamus-cooling.js";
import {
  objectiveForChat,
  policyCandidatesFromRungs,
  roleEnforceOn,
  roleShadowTurnKey,
  runRoleShadow,
  type RoleDesk,
} from "../../infra/thalamus-role-shadow.js";
import { thalamusTierForBias } from "../../infra/thalamus-tier-defaults.js";
import {
  buildThalamusTurnDecision,
  emitThalamusTurnDecision,
} from "../../infra/thalamus-turn-telemetry.js";
import { getUsageSnapshot, isIncludedAutoRoute } from "../../infra/usage-snapshot-store.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import {
  resolveGptRuntime,
  toGptBoardKey,
  toGptRuntimeKey,
  toGptRuntimeProvider,
} from "../../shared/gpt-runtime.js";
import { relCostLookup } from "../../shared/rel-cost-table.js";
import { normalizeOptionalString } from "../../shared/string-coerce.js";
import { stopEffortStands, taskEffort } from "../../shared/thalamus-effort.js";
import { fitsContext } from "../../shared/thalamus-feasibility.js";
import {
  classifyTaskDomain,
  frontierRungsFor,
  isManualOnlyThalamusModel,
  THALAMUS_CHAT_FIRST_KEY,
  type TaskDomain,
  THALAMUS_BIAS_GAP,
  THALAMUS_DEFAULT_BIAS_IDX,
  resolvePeerFirst,
} from "../../shared/thalamus-frontier.js";
import { phaseHold, recordPhasePick } from "../../shared/thalamus-phase-hold.js";
import {
  thalamusPlan,
  type CompositionMode,
  type ReservedReason,
  type RungVeto,
} from "../../shared/thalamus-plan.js";
import {
  rankRoleRoutes,
  THALAMUS_ROLE_PAIRS,
  type ThalamusRole,
} from "../../shared/thalamus-role-routing.js";
import {
  formatSupplyPace,
  knownPace,
  SECOND_OPINION_ONLY_SUPPLIES,
  supplyOf,
  supplyStates,
  supplyOfKey,
  UNFUNDED_BY_DEFAULT_SUPPLIES,
  type SupplyId,
  type SupplyState,
} from "../../shared/thalamus-supply.js";
import { userTaskText } from "../../shared/user-task-text.js";
import { estimateTokensFromChars } from "../../utils/cjk-chars.js";
import { formatProviderModelRef } from "../model-runtime.js";
import type { ThinkLevel } from "./directives.js";
export {
  resolveModelDirectiveSelection,
  type ModelDirectiveSelection,
} from "./model-selection-directive.js";
import { resolveStoredModelOverride } from "./stored-model-override.js";

type ModelCatalog = ModelCatalogEntry[];

/**
 * Set only on a turn where the quota-aware Auto ladder replaced the Auto
 * selection because the selected provider's token window is spent.
 *
 * Resolved per turn and PERSISTED NOWHERE: no `modelOverride`/`providerOverride`
 * write and no new `SessionEntry` field (a new field would also have to be
 * registered in FALLBACK_SELECTION_STATE_KEYS / snapshotFallbackSelectionState
 * in agent-runner-execution.ts or it could never roll back). Because it is
 * recomputed every turn, "held until resets_at, then snapped back" falls out of
 * the quota state itself — self-healing, and nothing that a later reader could
 * mistake for a user pin.
 */
export type QuotaAwareAutoSubstitution = {
  /** The Auto selection that was displaced. */
  originalProvider: string;
  originalModel: string;
  /** The substitute that actually runs this turn. */
  provider: string;
  model: string;
  /** Resolver-supplied cause, e.g. "claude-code 5-hour window exhausted (resets 15:00)". */
  reason: string;
  /** Ready-to-send disclosure line; surface it on EVERY turn it is present. */
  notice: string;
};

/**
 * Disclosure carrier for a quota-aware Auto substitution.
 *
 * The `↪️ Model Fallback` notice compares the ACTIVE provider against the
 * SELECTED one. Substituting at selection time makes the substitute *be* the
 * selection everywhere downstream, so those two are equal and that notice stays
 * silent — this substitution therefore needs its own carrier, and it is emitted
 * on EVERY turn it is active. That is the same every-turn rule cross-provider
 * fallback already follows, for the same reason: a sustained silent
 * substitution is indistinguishable from the model picker being ignored.
 */
export function formatQuotaAwareAutoNotice(params: {
  reason: string;
  provider: string;
  model: string;
}): string {
  return `↪️ Auto: ${params.reason}, using ${formatProviderModelRef(params.provider, params.model)}`;
}

/**
 * Set on a turn where THALAMUS chose the (model, thinking effort) rung, i.e. on
 * every Auto turn with a scored catalog and no explicit pin.
 *
 * Resolved per turn and PERSISTED NOWHERE, for the quota substitution's reason
 * verbatim: a written `modelOverride` would survive the next dial move and would
 * later be indistinguishable from a user pin. Recomputing it every turn is what
 * makes "drag the slider, the next turn obeys it" fall out of the dial's own state.
 */
export type ThalamusAutoRoute = {
  /** The routed rung's provider/model, already normalized. */
  provider: string;
  model: string;
  /**
   * Vendor effort the turn runs at; "" when the route has no graded ladder. FORK 2026-10-09: the
   * TASK chooses it (src/shared/thalamus-effort.ts), capped at the stop's suggested effort; the
   * model is still the dial's and the domain's. `OPENCLAW_THALAMUS_TASK_EFFORT=off` restores the
   * rung's own effort.
   */
  effort: string;
  /** The task read asks for the fan-out composition (hard, many-part build work at a max stop). */
  ultracode: boolean;
  /** Why this effort, one human phrase ("low: greeting"); "" when the route has no ladder. */
  effortWhy: string;
  /** What `classifyTaskDomain` made of the prompt; "general" when it saw no signal. */
  domain: TaskDomain;
  /** AA Intelligence Index of the routed rung (measured, estimated or headline). */
  smart: number;
  /** EUR/Mtok of the routed rung: route relCost x the effort's cost multiplier. */
  cost: number;
  /** The dial position that produced this, already clamped to 0..6. */
  biasIdx: number;
  /** The router's own one-line rationale. */
  reason: string;
  /** Ready-to-send disclosure line. */
  notice: string;
  /**
   * FORK 2026-09-03 — THE RECOVERY LADDER, as `provider/model` strings ready for
   * `fallbacksOverride`. This is the field that fixes "rate limitations stall our thinking":
   * `agents.defaults.model.fallbacks` is `[]` in the live config, so the whole
   * `runWithModelFallback` machinery has been running on an empty ladder. One rung per OTHER
   * supply, because the failure it must survive is a rate limit and a second rung on the same
   * limited supply survives nothing. EMPTY means Thalamus genuinely found no alternative —
   * that is a fact worth surfacing, not a default worth hiding.
   */
  chain: string[];
  /** solo | critic | debate | fan-out — how the turn is composed (Fugu §3.2 tiers). */
  mode: CompositionMode;
  /** debate: the independent answerers; fan-out: the leaf model. */
  panel: string[];
  /** debate / fan-out: who synthesises. Per query, never fixed. */
  chair?: string;
  /** A subscription window is about to destroy surplus; tokens are free and exploration is on. */
  ballistic: boolean;
  /** Set only when a reserved model (Fable) was admitted, and names which of the three
   *  reasons opened it. A reserved model that arrives unexplained is a bug. */
  reservedReason?: ReservedReason;
  /** Rungs ruled out before fitness was even compared, for the panel. */
  vetoes: RungVeto[];
  /** Supply states as the turn saw them — utilization, binding window, shadow price. */
  supplies: SupplyState[];
};

/**
 * Disclosure carrier for a THALAMUS route.
 *
 * A sibling of `formatQuotaAwareAutoNotice` rather than a reuse of it: the two
 * answer different questions ("your provider is spent" vs "the dial and the task
 * chose this rung"), and folding them into one string would make a routine
 * bias-driven pick read as a quota failure.
 *
 * THE STOP IS A NUMBER, NOT A NAME. `BIAS_STOPS` (fast · quick · lean · balanced ·
 * deep · wide · smart) lives in `tinker-ui/src/panels/routing-rationale.ts`, which
 * the gateway must not import; copying the seven labels here would be a second home
 * for one fact, which is the drift `rel-cost-table.ts` and `thalamus-candidates.ts`
 * both exist to end. The denominator comes from `THALAMUS_BIAS_GAP` so "of 6" can
 * never disagree with the dial the router actually read.
 */
export function formatThalamusRouteNotice(params: {
  biasIdx: number;
  domain: string;
  provider: string;
  model: string;
  effort: string;
  reason: string;
}): string {
  const at = params.effort ? ` @${params.effort}` : "";
  return (
    `🧭 THALAMUS: bias ${params.biasIdx}/${THALAMUS_BIAS_GAP.length - 1} · domain ${params.domain}` +
    ` → ${formatProviderModelRef(params.provider, params.model)}${at} — ${params.reason}`
  );
}

type ModelSelectionState = {
  provider: string;
  model: string;
  allowedModelKeys: Set<string>;
  allowedModelCatalog: ModelCatalog;
  resetModelOverride: boolean;
  resolveThinkingCatalog: () => Promise<ModelCatalog | undefined>;
  resolveDefaultThinkingLevel: () => Promise<ThinkLevel>;
  /** Default reasoning level from model capability: "on" if model has reasoning, else "off". */
  resolveDefaultReasoningLevel: () => Promise<"on" | "off">;
  needsModelCatalog: boolean;
  /** Present only when the quota ladder substituted this turn's primary.
   *  `quotaSubstitution.notice` MUST reach the user on every such turn. */
  quotaSubstitution?: QuotaAwareAutoSubstitution;
  /** Present when THALAMUS chose this turn's (model, effort) rung from the BIAS
   *  dial and the task domain. `thalamusRoute.effort` is the effort the turn
   *  SHOULD run at — the task's choice under the stop's suggestion (2026-10-09) —
   *  see the rung argument in get-reply-directives.ts. */
  thalamusRoute?: ThalamusAutoRoute;
  thalamusStrictFallback?: boolean;
  thalamusAutoChat?: boolean;
  thalamusNoCapacity?: ThalamusRole;
};

export function createFastTestModelSelectionState(params: {
  agentCfg: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> | undefined;
  provider: string;
  model: string;
}): ModelSelectionState {
  return {
    provider: params.provider,
    model: params.model,
    allowedModelKeys: new Set<string>(),
    allowedModelCatalog: [],
    resetModelOverride: false,
    resolveThinkingCatalog: async () => [],
    resolveDefaultThinkingLevel: async () => params.agentCfg?.thinkingDefault as ThinkLevel,
    resolveDefaultReasoningLevel: async () => "off",
    needsModelCatalog: false,
  };
}

function shouldLogModelSelectionTiming(): boolean {
  return process.env.OPENCLAW_DEBUG_INGRESS_TIMING === "1";
}

let modelCatalogRuntimePromise:
  | Promise<typeof import("../../agents/model-catalog.runtime.js")>
  | undefined;
let sessionStoreRuntimePromise:
  | Promise<typeof import("../../config/sessions/store.runtime.js")>
  | undefined;

function loadModelCatalogRuntime() {
  modelCatalogRuntimePromise ??= import("../../agents/model-catalog.runtime.js");
  return modelCatalogRuntimePromise;
}

function loadSessionStoreRuntime() {
  sessionStoreRuntimePromise ??= import("../../config/sessions/store.runtime.js");
  return sessionStoreRuntimePromise;
}

/** The desk files, each read at most once per turn and shared by the live role and the role policy shadow. */
function lazyDesk() {
  let view: ReturnType<typeof loadAreaView> | undefined;
  let chains: ReturnType<typeof loadChains> | undefined;
  const areas = () => (view === undefined ? (view = loadAreaView()) : view);
  const chainList = () => (chains ??= loadChains());
  return {
    areas,
    chains: chainList,
    all: (): RoleDesk => ({ view: areas(), chains: chainList() }),
  };
}

function resolveChatRole(
  sessionKey: string,
  desk: ReturnType<typeof lazyDesk>,
): ThalamusRole | undefined {
  const key = canonKey(sessionKey);
  const areas = desk.areas();
  if (areas && rootAreaOf(areas, key)) return "megachat";
  const chains = desk.chains();
  if (chains.some((chain) => chain.slave.sessionKey === key)) return "slave";
  if (
    chains.some((chain) => chain.master.sessionKey === key) ||
    (areas && [...areas.roots.values()].some((root) => isTicketOf(areas, key, root)))
  ) {
    return "worker";
  }
}

/**
 * A ticket chat on Auto chooses inside its pair by supply pace (2026-12-13 13:39, the owner extended the cron pace rule
 * to ticket chats and workers, mega-chats staying on the slider row). A chain master is one of his own tabs, so it
 * stays on the slider row with the mega-chats.
 */
function isPacedTicketChat(sessionKey: string, desk: ReturnType<typeof lazyDesk>): boolean {
  const key = canonKey(sessionKey);
  if (desk.chains().some((chain) => chain.master.sessionKey === key)) return false;
  const areas = desk.areas();
  return Boolean(areas && [...areas.roots.values()].some((root) => isTicketOf(areas, key, root)));
}

export async function createModelSelectionState(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  agentCfg: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> | undefined;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  parentSessionKey?: string;
  storePath?: string;
  defaultProvider: string;
  defaultModel: string;
  provider: string;
  model: string;
  hasModelDirective: boolean;
  /** True when heartbeat.model was explicitly resolved for this run.
   *  In that case, skip session-stored overrides so the heartbeat selection wins. */
  hasResolvedHeartbeatModelOverride?: boolean;
  /**
   * FORK 2026-09-08 — `/model auto` (see model-directive-auto.ts). Clear the session's stored
   * model pin INSIDE this turn, before choosing, and choose as Auto: no stored override, no
   * directive, so the quota veto and THALAMUS run. This is the picker's Auto made atomic with the
   * send; the fire-and-forget `sessions.patch{model:null}` it replaced lost a race it could not win
   * when the store was slow. Not the "override not allowed" reset: `resetModelOverride` stays
   * false, so no reverted-to notice fires.
   */
  resetStoredModelOverride?: boolean;
  /** The user's message for THIS turn, used ONLY to classify the task domain
   *  (`classifyTaskDomain`). Omitted => domain "general", i.e. the plain bias
   *  pick with no expertise switch. Never logged, never persisted. */
  promptText?: string;
  /** The turn's run id (GetReplyOptions.runId) when the caller has one. The role policy shadow joins its row on it. */
  runId?: string;
}): Promise<ModelSelectionState> {
  const timingEnabled = shouldLogModelSelectionTiming();
  const startMs = timingEnabled ? Date.now() : 0;
  const logStage = (stage: string, extra?: string) => {
    if (!timingEnabled) {
      return;
    }
    const suffix = extra ? ` ${extra}` : "";
    console.log(
      `[model-selection] session=${params.sessionKey ?? "(no-session)"} stage=${stage} elapsedMs=${Date.now() - startMs}${suffix}`,
    );
  };
  const {
    cfg,
    agentCfg,
    sessionEntry,
    sessionStore,
    sessionKey,
    parentSessionKey,
    storePath,
    defaultProvider,
    defaultModel,
  } = params;

  let provider = params.provider;
  let model = params.model;

  const hasAllowlist = agentCfg?.models && Object.keys(agentCfg.models).length > 0;
  const configuredModelCatalog = buildConfiguredModelCatalog({ cfg });
  const needsModelCatalog = params.hasModelDirective;

  let allowedModelKeys = new Set<string>();
  let allowedModelCatalog: ModelCatalog = configuredModelCatalog;
  let modelCatalog: ModelCatalog | null = null;
  let resetModelOverride = false;
  const agentEntry = params.agentId ? resolveAgentConfig(cfg, params.agentId) : undefined;
  const directStoredOverride = resolvePersistedOverrideModelRef({
    defaultProvider,
    overrideProvider: sessionEntry?.providerOverride,
    overrideModel: sessionEntry?.modelOverride,
  });

  if (needsModelCatalog) {
    modelCatalog = await (await loadModelCatalogRuntime()).loadModelCatalog({ config: cfg });
    logStage("catalog-loaded", `entries=${modelCatalog.length}`);
    const allowed = buildAllowedModelSet({
      cfg,
      catalog: modelCatalog,
      defaultProvider,
      defaultModel,
      agentId: params.agentId,
    });
    allowedModelCatalog = allowed.allowedCatalog;
    allowedModelKeys = allowed.allowedKeys;
    logStage(
      "allowlist-built",
      `allowed=${allowedModelCatalog.length} keys=${allowedModelKeys.size}`,
    );
  } else if (hasAllowlist) {
    const allowed = buildAllowedModelSet({
      cfg,
      catalog: configuredModelCatalog,
      defaultProvider,
      defaultModel,
      agentId: params.agentId,
    });
    allowedModelCatalog = allowed.allowedCatalog;
    allowedModelKeys = allowed.allowedKeys;
    logStage(
      "configured-allowlist-built",
      `allowed=${allowedModelCatalog.length} keys=${allowedModelKeys.size}`,
    );
  } else if (configuredModelCatalog.length > 0) {
    logStage("configured-catalog-ready", `entries=${configuredModelCatalog.length}`);
  }

  if (sessionEntry && sessionStore && sessionKey && directStoredOverride) {
    const normalizedOverride = normalizeModelRef(
      directStoredOverride.provider,
      directStoredOverride.model,
    );
    const key = modelKey(normalizedOverride.provider, normalizedOverride.model);
    if (allowedModelKeys.size > 0 && !allowedModelKeys.has(key)) {
      const { updated } = applyModelOverrideToSessionEntry({
        entry: sessionEntry,
        selection: { provider: defaultProvider, model: defaultModel, isDefault: true },
      });
      if (updated) {
        sessionStore[sessionKey] = sessionEntry;
        if (storePath) {
          await (
            await loadSessionStoreRuntime()
          ).updateSessionStore(storePath, (store) => {
            store[sessionKey] = sessionEntry;
          });
        }
      }
      resetModelOverride = updated;
    }
  }

  // FORK 2026-09-08 — THE PICKER'S AUTO RIDES THE SEND (bug: with Auto selected, a
  // Sol thinking indicator showed up although Sol had hit its token limit). The stored
  // pin is cleared HERE, in the turn that asked for Auto, with the same write the allowlist branch
  // above already uses — not by a separate patch the send then races. Provider/model fall back to
  // the configured default so the quota substitution and THALAMUS below start from the anchor, and
  // `storedOverride` is left null so this turn is not an explicit selection.
  const resetStoredOverride = params.resetStoredModelOverride === true;
  if (
    resetStoredOverride &&
    sessionEntry &&
    (normalizeOptionalString(sessionEntry.modelOverride) ||
      normalizeOptionalString(sessionEntry.providerOverride))
  ) {
    const { updated } = applyModelOverrideToSessionEntry({
      entry: sessionEntry,
      selection: { provider: defaultProvider, model: defaultModel, isDefault: true },
    });
    if (updated && sessionStore && sessionKey) {
      sessionStore[sessionKey] = sessionEntry;
      if (storePath) {
        await (
          await loadSessionStoreRuntime()
        ).updateSessionStore(storePath, (store) => {
          store[sessionKey] = sessionEntry;
        });
      }
    }
    logStage("auto-reset-cleared-stored-override", `to=${defaultProvider}/${defaultModel}`);
  }
  if (resetStoredOverride) {
    provider = defaultProvider;
    model = defaultModel;
  }

  const storedOverride = resetStoredOverride
    ? null
    : resolveStoredModelOverride({
        sessionEntry,
        sessionStore,
        sessionKey,
        parentSessionKey,
        defaultProvider,
      });
  // Skip stored session model override only when an explicit heartbeat.model
  // was resolved. Heartbeat runs without heartbeat.model should still inherit
  // the regular session/parent model override behavior.
  const skipStoredOverride = params.hasResolvedHeartbeatModelOverride === true;

  if (storedOverride?.model && !skipStoredOverride) {
    const normalizedStoredOverride = normalizeModelRef(
      storedOverride.provider || defaultProvider,
      storedOverride.model,
    );
    const key = modelKey(normalizedStoredOverride.provider, normalizedStoredOverride.model);
    if (allowedModelKeys.size === 0 || allowedModelKeys.has(key)) {
      provider = normalizedStoredOverride.provider;
      model = normalizedStoredOverride.model;
    }
  }

  if (sessionEntry && sessionStore && sessionKey && sessionEntry.authProfileOverride) {
    const { ensureAuthProfileStore } = await import("../../agents/auth-profiles.runtime.js");
    const store = ensureAuthProfileStore(undefined, {
      allowKeychainPrompt: false,
    });
    logStage("auth-profile-store-loaded", `profiles=${Object.keys(store.profiles).length}`);
    const profile = store.profiles[sessionEntry.authProfileOverride];
    const providerKey = normalizeProviderId(provider);
    if (!profile || normalizeProviderId(profile.provider) !== providerKey) {
      await clearSessionAuthProfileOverride({
        sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
      });
    }
  }

  // AUTO ONLY. A stored session/parent pin, an inline `!model` directive or a
  // resolved heartbeat.model is an explicit choice and hard-stops here — the
  // resolver is not even consulted. That line is the whole design: it is what
  // separates this from the silent substitution 317825d0f7a removed, which
  // overrode explicit pins.
  //
  // The PRIMARY is swapped, not a fallback list handed over. Swapping the
  // provider makes resolveFallbackCandidates (model-fallback.ts) return [] for
  // the configured fallbacks and makes the 317825d0f7a guard decline to append
  // the config primary, so the substitute runs with an EMPTY ladder — that
  // guard's own invariant, reached BY COMPOSITION rather than by bypass. A
  // `fallbacksOverride` array would instead satisfy the guard's bypass
  // precondition and synthesize a cross-provider ladder from nothing, the
  // literal case its comment forbids. model-fallback.ts is untouched.
  //
  // Placed AFTER the authProfileOverride reconciliation above on purpose: that
  // block DELETES a stored auth-profile pin whose provider does not match
  // `provider`. Substituting before it would make a spent token window silently
  // and permanently discard the architect's auth-profile pick — a persisted
  // side effect, which is exactly what this feature must not have. The auth
  // profile is therefore still validated against the Auto selection.
  let quotaSubstitution: QuotaAwareAutoSubstitution | undefined;
  // FORK 2026-09-08 (bug: Grok kept firing in Auto when Thalamus should have picked Opus
  // first) — a stored override the RUNNER wrote (`modelOverrideSource:
  // "auto"`, the fallback it landed on after a failure) is a starting point, not a pin. Counting
  // it as explicit hard-stopped the quota veto and THALAMUS on every later turn of that session,
  // so the tab that fell back to grok at 11:36 was still on grok at 12:00 with opus available and
  // the dial at balanced. The bible's own warning about the router — "a written override would be
  // indistinguishable from a user pin next turn" — is exactly this override, written elsewhere.
  // A user pin, and a legacy pin with no source, stay explicit (agent-scope.ts draws the same line).
  const storedOverrideIsAuto = storedOverride?.overrideSource === "auto";
  const hasExplicitModelSelection =
    params.hasModelDirective === true ||
    params.hasResolvedHeartbeatModelOverride === true ||
    (Boolean(storedOverride?.model) && !storedOverrideIsAuto);
  const routingEnabled = process.env.OPENCLAW_THALAMUS_ROUTING !== "off";
  const desk = lazyDesk();
  const chatRole =
    !hasExplicitModelSelection && routingEnabled && sessionKey
      ? resolveChatRole(sessionKey, desk)
      : undefined;
  // 2026-12-13 (the architect 09:00, 09:01): Auto follows the model and effort he set in the picker for the bias in
  // force (smart / default / budget), for chats and workers alike; nothing hardcoded sits above that row. The
  // 12-12 "Opus leads Auto chats" rule is now simply the Default row (Opus). The fixed Opus key is used only
  // when the row names no model Auto may take (unset, or Fable, which is manual-only). The role models stay
  // the alternatives when the row's model cannot run now. When none can serve, the chat takes the ordinary
  // Auto path below, which walks every eligible supply; only that path may say that nothing has capacity.
  const autoBiasIdx = readOrcaBias();
  const autoRow = thalamusSuggestionFor(autoBiasIdx);
  const autoTier = thalamusTierForBias(autoBiasIdx);
  const autoFirstKey = autoRow ? toGptBoardKey(autoRow.key) : THALAMUS_CHAT_FIRST_KEY;
  const rolePickedAt = Date.now();
  const roleSupplies = chatRole
    ? supplyStates(getUsageSnapshot()?.windows, rolePickedAt)
    : new Map<SupplyId, SupplyState>();
  // One catalog, one billing view and one candidate list per role for the whole turn: the role policy shadow below
  // reads the same lists the live pick read, never a second build (review 11).
  let roleBoard:
    | {
        billingForKey: ReturnType<typeof thalamusBillingForKey>;
        catalog: ReturnType<typeof buildThalamusCatalog>;
        runtime: ReturnType<typeof resolveGptRuntime>;
      }
    | undefined;
  const roleCandidateCache = new Map<ThalamusRole, ReturnType<typeof buildRoleCandidates>>();
  const roleCandidates = (role: ThalamusRole) => {
    const hit = roleCandidateCache.get(role);
    if (hit) return hit;
    const built = buildRoleCandidates(role);
    roleCandidateCache.set(role, built);
    return built;
  };
  function buildRoleCandidates(role: ThalamusRole) {
    roleBoard ??= {
      billingForKey: thalamusBillingForKey(cfg, rolePickedAt),
      catalog: buildThalamusCatalog(cfg.agents?.defaults?.models),
      runtime: resolveGptRuntime(cfg),
    };
    const { billingForKey, catalog, runtime } = roleBoard;
    const nowMs = rolePickedAt;
    // The pair is the boundary, not the global price frontier: an unrelated
    // model must not change which verified seats can serve this role.
    return Object.entries(catalog).flatMap(([key, entry]) => {
      const boardKey = toGptBoardKey(key);
      if (boardKey !== autoFirstKey && !THALAMUS_ROLE_PAIRS[role].includes(boardKey)) return [];
      const runtimeKey = toGptRuntimeKey(boardKey, runtime);
      if (hasAllowlist && ![boardKey, runtimeKey].some((ref) => allowedModelKeys.has(ref)))
        return [];
      if (thalamusRouteUnavailable(cfg, runtimeKey, true, nowMs)) return [];
      const window = allowedModelCatalog.find((row) =>
        [boardKey, runtimeKey].includes(modelKey(row.provider, row.id)),
      )?.contextWindow;
      if (!fitsContext(window, estimateTokensFromChars(params.promptText?.length ?? 0))) return [];
      const cost = relCostLookup(boardKey);
      if (cost === undefined) return [];
      const headroom = billingForKey(boardKey).headroom;
      const pace = knownPace(roleSupplies.get(supplyOfKey(boardKey)));
      return frontierRungsFor(boardKey, entry.intelligenceIndex, cost).map((rung) => ({
        ...rung,
        runtimeKey,
        headroom,
        ...(pace !== undefined ? { pace } : {}),
      }));
    });
  }
  const rolePaced =
    chatRole === "worker" && sessionKey ? isPacedTicketChat(sessionKey, desk) : false;
  const roleRankedFresh = chatRole
    ? rankRoleRoutes({
        role: chatRole,
        promptText: params.promptText ?? "",
        candidates: roleCandidates(chatRole),
        preferredKey: autoFirstKey,
        preferredEffort: autoRow?.effort,
        paced: rolePaced,
      })
    : [];
  // PHASE HOLD (2026-12-13, src/shared/thalamus-phase-hold.ts): a warm chat whose settings did not change keeps
  // the model it is running on, so a per-prompt re-rank does not re-send the whole context uncached elsewhere.
  const phaseSettings = { biasIdx: autoBiasIdx, rowKey: autoRow?.key, rowEffort: autoRow?.effort };
  const phase =
    chatRole && roleRankedFresh.length > 0
      ? phaseHold({
          sessionKey,
          ranked: roleRankedFresh,
          incumbentProvider: sessionEntry?.modelProvider,
          incumbentModel: sessionEntry?.model,
          lastRunAtMs: sessionEntry?.endedAt,
          warmTokens:
            sessionEntry?.totalTokensFresh !== false && sessionEntry?.totalTokens
              ? sessionEntry.totalTokens
              : (sessionEntry?.cacheRead ?? 0) + (sessionEntry?.cacheWrite ?? 0),
          settings: phaseSettings,
          nowMs: rolePickedAt,
          enabled: process.env.OPENCLAW_THALAMUS_PHASE_HOLD !== "off",
        })
      : undefined;
  if (phase?.held) {
    console.log(
      `[thalamus-phase] session=${sessionKey ?? "(none)"} held=${phase.heldKey} instead=${phase.insteadOf}` +
        ` warmTokens=${phase.warmTokens} ageS=${Math.round(phase.ageMs / 1000)}`,
    );
  } else if (phase && phase.why !== "same-model" && phase.why !== "new-chat") {
    logStage("thalamus-phase-repick", `why=${phase.why}`);
  }
  const roleRanked = phase ? [...phase.ranked] : roleRankedFresh;
  const role = chatRole && roleRanked.length > 0 ? chatRole : undefined;
  if (!role && sessionKey) {
    for (const k of new Set([sessionKey, canonKey(sessionKey)])) forgetAutoPick(k, "pace-auto");
  }
  if (chatRole && !role) {
    logStage("role-pair-no-capacity", `role=${chatRole} falling-through-to-auto`);
  }
  if (!hasExplicitModelSelection && !role) {
    const unfundedAuto =
      process.env.OPENCLAW_THALAMUS_ALLOW_OPENROUTER === "on"
        ? undefined
        : UNFUNDED_BY_DEFAULT_SUPPLIES;
    const secondOpinionAuto =
      process.env.OPENCLAW_THALAMUS_ALLOW_GOOGLE === "on"
        ? undefined
        : SECOND_OPINION_ONLY_SUPPLIES;
    const billingForKey = thalamusBillingForKey(cfg, Date.now());
    const isAutoBlockedKey = (key: string): boolean => {
      const s = supplyOfKey(key);
      return (
        isManualOnlyThalamusModel(key) ||
        Boolean(unfundedAuto?.has(s) || secondOpinionAuto?.has(s)) ||
        !isIncludedAutoRoute(billingForKey(key))
      );
    };
    const quotaAllowedKeys = ((): ReadonlySet<string> => {
      if (allowedModelKeys.size > 0) {
        return new Set([...allowedModelKeys].filter((k) => !isAutoBlockedKey(k)));
      }
      const raw = Object.keys(cfg.agents?.defaults?.models ?? {});
      if (raw.length === 0) return allowedModelKeys;
      const kept = new Set<string>();
      for (const rawKey of raw) {
        const slash = rawKey.indexOf("/");
        if (slash <= 0 || slash === rawKey.length - 1) continue;
        const ref = normalizeModelRef(rawKey.slice(0, slash), rawKey.slice(slash + 1));
        const k = modelKey(ref.provider, ref.model);
        if (!isAutoBlockedKey(k)) kept.add(k);
      }
      return kept;
    })();
    // `snapshot` and `nowMs` are ARGUMENTS, never read inside the resolver: it is pure so every
    // decision is reproducible in a test, and so the gateway and the browser cannot disagree about
    // the same window from two hidden clocks (same rule as `src/shared/quota-window.ts`).
    //
    // `allowedModelKeys` goes IN rather than being filtered after: the resolver walks the ladder
    // and returns the first survivor, so handing it the routability filter lets it fall through to
    // rung 2 when rung 1 is not routable. Filtering only the returned choice would abandon the
    // substitution entirely in that case — the caller's own allowlist check below stays as a
    // belt-and-braces guard for an empty set.
    const substitute = resolveQuotaAwareAutoModel({
      cfg,
      provider,
      model,
      allowedModelKeys: quotaAllowedKeys,
      // `?? undefined`: the store returns `| null`, the resolver's param is `| undefined`. Both
      // mean "no quota data", and the resolver reads either as UNKNOWN — never as headroom.
      snapshot: getUsageSnapshot() ?? undefined,
      nowMs: Date.now(),
    });
    if (substitute) {
      const normalizedSubstitute = normalizeModelRef(substitute.provider, substitute.model);
      const substituteKey = modelKey(normalizedSubstitute.provider, normalizedSubstitute.model);
      const subSupply = supplyOf(normalizedSubstitute.provider);
      // An agent model allowlist is a hard boundary, and pay-per-call / unfunded supplies never take Auto turns.
      if (
        !isAutoBlockedKey(substituteKey) &&
        !unfundedAuto?.has(subSupply) &&
        !secondOpinionAuto?.has(subSupply) &&
        (allowedModelKeys.size === 0 || allowedModelKeys.has(substituteKey))
      ) {
        quotaSubstitution = {
          originalProvider: provider,
          originalModel: model,
          provider: normalizedSubstitute.provider,
          model: normalizedSubstitute.model,
          reason: substitute.reason,
          notice: formatQuotaAwareAutoNotice({
            reason: substitute.reason,
            provider: normalizedSubstitute.provider,
            model: normalizedSubstitute.model,
          }),
        };
        provider = normalizedSubstitute.provider;
        model = normalizedSubstitute.model;
        logStage("quota-aware-auto-substituted", `to=${substituteKey}`);
      }
    }
  }

  // ── THALAMUS: the BIAS dial and the task domain choose the rung ─────────────
  //
  // FORK 2026-09-02: Thalamus switches among the frontier models on its own, following
  // the slider's BIAS and the task at hand, in the style of the Fugu family of
  // harnesses. Until this block the dial wrote ~/.openclaw/orca-bias.json
  // for the ORCA Conductor and NOTHING on the reply path read it, so Auto moved only
  // when a provider's window was spent: the slider was a control with no effect on
  // the turn the architect was typing.
  //
  // PRECEDENCE IS THE SAME LINE THE QUOTA BLOCK DRAWS, which is why this lives
  // INSIDE the same `!hasExplicitModelSelection` guard rather than after it. An
  // inline `!model`, a session/parent pin or a resolved heartbeat.model is an
  // explicit choice and hard-stops the router — the same separation from the silent
  // substitution 317825d0f7a removed. `OPENCLAW_THALAMUS_ROUTING=off` is the kill
  // switch. An agent model allowlist is a hard boundary TWICE: it goes IN to
  // `thalamusCandidates` so the frontier is built only from reachable rungs, and the
  // routed key is re-checked after normalization.
  //
  // IT RUNS AFTER THE QUOTA SUBSTITUTION, DELIBERATELY. `thalamusCandidates` applies
  // `providerQuotaExhaustion` — the very predicate the quota ladder uses, imported
  // rather than re-derived — so a spent provider is already absent from the rungs.
  // Running second therefore means thalamus may SUPERSEDE a quota substitution, but
  // can never route back INTO an exhausted provider. Nothing is persisted, for the
  // quota block's reason: a written override would be indistinguishable from a user
  // pin next turn, and would outlive the dial position that produced it.
  //
  // AN UNPRICED MODEL IS SKIPPED, NEVER DEFAULTED. `relCostLookup` returns undefined
  // on a table miss where `relCostFor` would answer DEFAULT_REL_COST (2.58); a rung
  // placed at an invented price would be ranked, could win the pick, and could
  // cost-veto a genuinely cheaper model on a number nobody published. A rung with no
  // cost cannot be placed on the plane at all, so it is dropped.
  //
  // KEYS ARE NORMALIZED BEFORE THE CATALOG IS BUILT. `allowedModelKeys` is produced
  // by parsing this very `agents.defaults.models` map through `parseModelRef`, so a
  // catalog keyed by the RAW config strings would read as `not-routable` for every
  // entry whose provider or model id normalizes — and the router would be silently
  // inert, with no error and no log. Normalizing here keeps both sides in one space.
  //
  // THE IMPORT IS DYNAMIC for two reasons, and the second one is the load-bearing
  // one: (1) a turn whose catalog publishes no `intelligenceIndex` should not pay to
  // load the module at all, and (2) `thalamus-candidates.ts` re-exports
  // `COST_CEILING_MULTIPLIER` from `agents/quota-aware-auto-model.js`, which several
  // reply tests replace with a PARTIAL `vi.mock` factory; a static import would
  // evaluate that re-export in every one of them and break files this change does
  // not own. The `priced` guard means those fixtures never reach the import.
  let thalamusRoute: ThalamusAutoRoute | undefined;
  if (role) {
    const nowMs = rolePickedAt;
    const promptText = params.promptText ?? "";
    const [pick, ...alternatives] = roleRanked;
    if (pick) {
      const slash = pick.runtimeKey.indexOf("/");
      provider = pick.runtimeKey.slice(0, slash);
      model = pick.runtimeKey.slice(slash + 1);
      const domain = classifyTaskDomain(promptText);
      const biasIdx = autoBiasIdx ?? THALAMUS_DEFAULT_BIAS_IDX;
      const onRow = toGptBoardKey(pick.key) === autoFirstKey;
      // Paced tickets name the pace of every supply that had a member in the ranking, the pick's first.
      const paceIds = [...new Set(roleRanked.map((c) => supplyOfKey(toGptBoardKey(c.key))))];
      const paceLine = rolePaced ? `pace: ${formatSupplyPace(paceIds, roleSupplies)}` : "";
      // Pace decided only when every member's pace is known (rankRoleRoutes) and no phase hold kept a warm model.
      const paceUsed = rolePaced && !phase?.held && roleRanked.every((c) => c.pace !== undefined);
      const reason = phase?.held
        ? `${autoTier} row · phase continues on ${phase.heldKey} (warm cache, settings unchanged)`
        : paceUsed
          ? `${paceLine} → ${pick.runtimeKey}@${pick.effort} (ticket ${role} pair)`
          : onRow
            ? `${autoTier} row · ${role} subscription routes`
            : `${autoTier} row ${autoFirstKey} cannot run now → ${role} subscription fallback`;
      if (sessionKey) recordPhasePick(sessionKey, pick.runtimeKey, phaseSettings);
      console.log(
        `[thalamus-auto] session=${sessionKey ?? "(none)"} role=${role} bias=${autoBiasIdx ?? "unset"} row=${autoTier}` +
          ` rowModel=${autoRow?.key ?? "(unset)"} rowEffort=${autoRow?.effort ?? "(unset)"}` +
          ` chose=${pick.runtimeKey} effort=${pick.effort}` +
          (phase?.held
            ? " phase=held"
            : paceUsed
              ? ` paced ${paceLine}`
              : `${onRow ? "" : " fallback=row-model-cannot-run"}${rolePaced ? ` pace-unknown ${paceLine}` : ""}`),
      );
      if (sessionKey) {
        for (const k of new Set([sessionKey, canonKey(sessionKey)])) {
          if (paceUsed) {
            noteCronAutoPick(k, {
              key: pick.runtimeKey,
              effort: pick.effort,
              reason,
              kind: "pace-auto",
            });
          } else forgetAutoPick(k, "pace-auto");
        }
      }
      thalamusRoute = {
        provider,
        model,
        effort: pick.effort,
        effortWhy: onRow && autoRow?.effort ? `${autoTier} row effort` : "task effort",
        ultracode: false,
        domain,
        smart: pick.smart ?? 0,
        cost: pick.cost ?? 0,
        biasIdx,
        reason,
        notice: formatThalamusRouteNotice({
          biasIdx,
          domain,
          provider,
          model,
          effort: pick.effort,
          reason,
        }),
        chain: alternatives.map((candidate) => candidate.runtimeKey),
        mode: "solo",
        panel: [],
        ballistic: false,
        vetoes: [],
        supplies: [...supplyStates(getUsageSnapshot()?.windows, nowMs).values()],
      };
    }
  } else if (!hasExplicitModelSelection && routingEnabled) {
    // The board (catalog, reachable rungs, supplies, windows) is built by `infra/thalamus-board-build.ts`, the
    // same function the v4 per-call router calls, so the two cannot drift. `thalamusCandidates` is still loaded
    // by the dynamic import below and handed in, for the partial-mock reason above.
    const thalamusCatalog = buildThalamusCatalog(cfg.agents?.defaults?.models);
    if (Object.keys(thalamusCatalog).length > 0) {
      try {
        const { thalamusCandidates } = await import("../../shared/thalamus-candidates.js");
        const nowMs = Date.now();
        const snapshot = getUsageSnapshot() ?? undefined;
        const biasNow = readOrcaBias();
        const suggestion = thalamusSuggestionFor(biasNow);
        // CONTEXT WINDOWS come from the live catalog, never from a table in this tree: the
        // catalog is the only copy that moves when a vendor raises a limit. A model the catalog
        // does not describe is UNKNOWN and passes the capacity veto (see `fitsContext`).
        const { reachable, rungs, secondOpinionRungs, supplies, contextWindowFor } =
          buildThalamusBoardParts({
            catalog: thalamusCatalog,
            thalamusCandidates,
            // `?? undefined`: the store returns `| null`, the module's param is `| undefined`. Both mean
            // "no quota data", read as UNKNOWN, never headroom.
            snapshot,
            nowMs,
            allowedModelKeys,
            suggestedModelKey: suggestion?.key,
            preferredKey: autoFirstKey,
            billingForKey: thalamusBillingForKey(cfg, nowMs),
            windowRows: allowedModelCatalog,
          });
        const domain = classifyTaskDomain(params.promptText ?? "");
        // THE SUGGESTION AND THE COOLING STORE (the architect, 2026-10-02, full deploy). The dial's stop may carry a
        // suggested model and effort; the router starts from it and moves off only for a reason (a limit, a
        // cooling supply, a context too small, the allowlist, or a rung that still wins for this task after the
        // 10 % prior). A pin used to beat the plan outright; it is now a prior inside the plan. Suggestions apply
        // on Auto only: this whole block is gated on `!hasExplicitModelSelection`. The key is normalised the way
        // the catalog's keys are, so a file written as `claude-opus-5-5` meets the board's key.
        const cooled = readThalamusCooling({ nowMs });
        const plan = thalamusPlan({
          rungs,
          secondOpinionRungs,
          supplies,
          biasIdx: biasNow,
          domain,
          promptText: params.promptText,
          cooling: cooled.set.size > 0 ? cooled.set : undefined,
          coolingUntil: cooled.until,
          suggestion,
          // PEERS (2026-12-08): the model this chat's last turn ran on, so a running chat stays on its seat
          // (thalamus-plan.ts choosePeer). Normalised like the board's keys.
          incumbentKey:
            sessionEntry?.modelProvider && sessionEntry?.model
              ? (() => {
                  const n = normalizeModelRef(sessionEntry.modelProvider, sessionEntry.model);
                  // OFFLOAD v2: a turn that ran as codex/<id> sat on the board's openai-codex/<id>.
                  return toGptBoardKey(modelKey(n.provider, n.model));
                })()
              : undefined,
          // GPT FIRST (2026-12-08 18:27): the OpenAI side of a peer pair runs whenever it can; Claude is the fallback.
          // OPENCLAW_THALAMUS_PEER_FIRST=room restores the seat-with-more-room rule, =anthropic puts Claude first.
          peerFirst: resolvePeerFirst(process.env.OPENCLAW_THALAMUS_PEER_FIRST),
          preferredKey: autoFirstKey,
          contextWindowFor,
          excluded: reachable.excluded,
          // OPENROUTER IS UNFUNDED BY POLICY (2026-09-03: OpenRouter stays without
          // credits unless needed, since routing to it caused too many mistakes and it costs too
          // much for regular use). It is METERED, so it
          // can never win on the burn term either — this flag only makes the standing decision
          // explicit and reversible with one env var rather than a code edit.
          unfunded:
            process.env.OPENCLAW_THALAMUS_ALLOW_OPENROUTER === "on"
              ? undefined
              : UNFUNDED_BY_DEFAULT_SUPPLIES,
          // GOOGLE IS METERED OUT OF POCKET (2026-11-13: no subscription; reserved strictly for
          // Nano Banana image generation and last-resort cross-family second opinions).
          secondOpinionOnly:
            process.env.OPENCLAW_THALAMUS_ALLOW_GOOGLE === "on"
              ? undefined
              : SECOND_OPINION_ONLY_SUPPLIES,
          nowMs,
        });
        // J-series row (logging.md §4.12 j.route.decision): the plan's own decision — domain,
        // house, mode, score and margin — recorded once per planned turn. It is the router's
        // choice, so it is written whether or not the suggestion for the dial's stop is the rung that runs.
        if (plan) {
          emitJRouteDecisionFromPlan(plan, { sessionKey: params.sessionKey });
        }
        const route = plan?.route;
        if (plan?.suggestion?.state === "ignored") {
          // A suggestion for a model the board does not have is an unset stop, said once per turn it happens.
          logStage(
            "thalamus-suggestion-ignored",
            `key=${plan.suggestion.key} reason=${plan.suggestion.reason}`,
          );
        }
        if (plan?.suggestion?.state === "kept" && plan.suggestion.effortAsked) {
          logStage(
            "thalamus-suggestion-effort-missing",
            `key=${plan.suggestion.key} asked=${plan.suggestion.effortAsked} ran=${plan.suggestion.effort || "(none)"}`,
          );
        }
        logStage(
          "thalamus-considered",
          `catalog=${Object.keys(thalamusCatalog).length} reachable=${reachable.considered.length} rungs=${rungs.length} domain=${domain}` +
            ` supplies=${[...supplies.values()].map((x) => `${x.id}:${Math.round((x.binding?.used ?? 0) * 100)}%${x.spent ? "!" : ""}${x.ballistic ? "*" : ""}`).join(",")}` +
            ` vetoed=${plan?.vetoes.length ?? 0} chain=${plan?.chain.length ?? 0} mode=${plan?.mode ?? "-"}`,
        );
        const routedKey = route?.rung.key ?? "";
        const slash = routedKey.indexOf("/");
        if (route && slash > 0 && slash < routedKey.length - 1) {
          const rungEffort = route.rung.effort ?? "";
          // THE TASK CHOOSES THE EFFORT (2026-10-09: Auto means Thalamus
          // decides the best effort for each task; a complex coding task needs ultracode, a hello
          // only needs low). The rung above is the dial's and
          // the domain's choice of MODEL at the effort the stop suggests; that effort is now the
          // CEILING, and the local task read (no Jev wait on the reply path) picks the level at or
          // below it. The ladder is the routed model's own rungs on this board, so the level is always
          // one the model has. A route with no graded ladder has nothing to choose, and neither does
          // a call with no words to read (`/status` builds this state with no prompt; an image-only
          // message has none either): there the stop's effort stands, rather than an empty task
          // reading as "routine" and dropping to low.
          // `OPENCLAW_THALAMUS_TASK_EFFORT=off` keeps the rung's effort byte for byte.
          const taskText = userTaskText(params.promptText);
          const smartEffortStands = stopEffortStands(
            route?.biasIdx ?? biasNow ?? THALAMUS_DEFAULT_BIAS_IDX,
          );
          const chosenEffort =
            process.env.OPENCLAW_THALAMUS_TASK_EFFORT !== "off" && rungEffort && taskText
              ? taskEffort({
                  text: taskText,
                  ceiling: rungEffort,
                  ladder: rungs.filter((r) => r.key === route.rung.key).map((r) => r.effort),
                })
              : undefined;
          // At the smart band the task is still read (it decides the fan-out), and the stop's effort stands.
          const turnEffort = smartEffortStands ? rungEffort : (chosenEffort?.level ?? rungEffort);
          const turnEffortWhy =
            smartEffortStands && chosenEffort && !chosenEffort.ultracode
              ? "the smart stop's effort stands"
              : (chosenEffort?.why ?? "");
          // smart and cost belong to the RUNG that runs, not to the one the frontier priced.
          const turnRung =
            turnEffort === rungEffort
              ? route.rung
              : (rungs.find((r) => r.key === route.rung.key && r.effort === turnEffort) ??
                route.rung);
          const chainKeys = (plan?.chain ?? []).map((r) => r.key);
          const routeReason = plan?.reason ?? route.reason ?? "";
          const routeBias = route?.biasIdx ?? biasNow ?? THALAMUS_DEFAULT_BIAS_IDX;
          const routeDomain = route.domain ?? domain;
          const normalized = normalizeModelRef(
            routedKey.slice(0, slash),
            routedKey.slice(slash + 1),
          );
          const routeKey = modelKey(normalized.provider, normalized.model);
          // OFFLOAD v2 (2026-12-08): the board names a ChatGPT-seat model openai-codex/<id>; it RUNS as codex/<id>
          // (the codex app-server unit, out of the gateway) when that unit is configured and
          // OPENCLAW_GPT_RUNTIME is not `embedded`. Only Auto's output is renamed: this block never sees a model the
          // user named or pinned. Telemetry keeps the board's key.
          const gptRuntime = resolveGptRuntime(cfg);
          const runProvider = toGptRuntimeProvider(normalized.provider, gptRuntime);
          const runChainKeys = chainKeys.map((key) => toGptRuntimeKey(key, gptRuntime));
          // An agent model allowlist is a hard boundary: Auto never routes outside it.
          if (allowedModelKeys.size === 0 || allowedModelKeys.has(routeKey)) {
            const movesModel = runProvider !== provider || normalized.model !== model;
            // A route that keeps the model but names an EFFORT is still a decision —
            // the rung, not the model, is what was picked off the frontier.
            // A PLAN IS A DECISION EVEN WHEN IT KEEPS THE MODEL. The old guard published a
            // route only when the model or the effort moved, which meant a turn that stayed on
            // Opus carried NO recovery chain — precisely the turn that stalls on a 429. The
            // chain is published whenever there is one.
            if (movesModel || rungEffort || chainKeys.length > 0) {
              thalamusRoute = {
                provider: runProvider,
                model: normalized.model,
                effort: turnEffort,
                ultracode: chosenEffort?.ultracode ?? false,
                effortWhy: turnEffortWhy,
                domain: routeDomain,
                smart: turnRung.smart ?? 0,
                cost: turnRung.cost ?? 0,
                biasIdx: routeBias,
                reason: routeReason,
                notice: formatThalamusRouteNotice({
                  biasIdx: routeBias,
                  domain: routeDomain,
                  provider: normalized.provider,
                  model: normalized.model,
                  effort: turnEffort,
                  reason: routeReason,
                }),
                chain: runChainKeys,
                mode: plan?.mode ?? "solo",
                panel: plan?.panel ?? [],
                chair: plan?.chair,
                ballistic: plan?.ballistic ?? false,
                reservedReason: plan?.reservedReason,
                vetoes: plan?.vetoes ?? [],
                supplies: plan?.supplies ?? [],
              };
              // The Tinker THALAMUS panel shows this turn's pick and why (src/infra/thalamus-turn-telemetry.ts).
              emitThalamusTurnDecision(
                params.sessionKey,
                buildThalamusTurnDecision({
                  routedKey: routeKey,
                  effort: turnEffort,
                  ultracode: chosenEffort?.ultracode ?? false,
                  effortWhy: turnEffortWhy,
                  biasIdx: routeBias,
                  domain: routeDomain,
                  subject: plan?.subject,
                  suggestion: plan?.suggestion,
                  coolingShift: plan?.coolingShift,
                  routeRung: { key: route.rung.key, effort: route.rung.effort },
                  biasRung: route.biasRung
                    ? { key: route.biasRung.key, effort: route.biasRung.effort }
                    : undefined,
                  vetoes: plan?.vetoes,
                  mode: plan?.mode,
                  panel: plan?.panel,
                  chair: plan?.chair,
                  chain: chainKeys,
                  reason: routeReason,
                }),
              );
              provider = runProvider;
              model = normalized.model;
              logStage(
                "thalamus-routed",
                `to=${routeKey}${runProvider !== normalized.provider ? ` runtime=${runProvider}` : ""} effort=${turnEffort || "(none)"} bias=${routeBias} domain=${routeDomain}` +
                  (chosenEffort ? ` task-effort="${chosenEffort.why}" ceiling=${rungEffort}` : "") +
                  (plan?.suggestion ? ` suggestion=${plan.suggestion.state}` : "") +
                  (plan?.coolingShift ? ` cooling=${plan.coolingShift.supply}` : ""),
              );
            }
          } else {
            // Not silent: an allowlist that excludes every rung is indistinguishable
            // from a broken router unless it says so.
            logStage("thalamus-blocked-by-allowlist", `key=${routeKey}`);
          }
        }
      } catch (err) {
        // ROUTING IS AN OPTIMISATION, NEVER A GATE. The turn already has a valid Auto
        // selection before this block runs; a failure here must lose the improvement,
        // not the reply.
        logStage("thalamus-skipped", `error=${String((err as Error)?.message ?? err)}`);
      }
    }
  }

  // FORK 2026-12-13 — ROLE POLICY SHADOW (src/infra/thalamus-role-shadow.ts). The owner approved a role policy that
  // differs from the live pick in two places (workers do not inherit the bias row; worker or executor by
  // responsibility), and it runs in shadow first: this computes its pick next to the live one above and records both,
  // once per run, for turns of a ticket created after `thalamus.rolePolicy.shadowSince` (the ticket's own birth, see
  // objectiveForChat; a chain slave counts for its master's ticket). In shadow and off nothing below reads the result,
  // so the state this function returns is the live one, unchanged. Only `enforce` (off by default) replaces the role
  // pick, and only on the role path, never a pin. A turn with no prompt (the /status read) is not a turn, a turn with
  // no run id writes no row, and with routing off (the kill switch) there is no live role pick to compare: all three
  // record nothing. The live effort here is read before get-reply-directives applies pins and the allocator, so the
  // record labels it `pre-directive` and says nothing about an effort match (review 9).
  if (params.promptText?.trim() && sessionKey && routingEnabled) {
    const shadowPrompt = params.promptText;
    const shadow = runRoleShadow({
      cfg,
      site: "chat",
      sessionKey,
      objective: () => objectiveForChat(desk.all(), sessionKey),
      turnKey: params.runId ?? roleShadowTurnKey(shadowPrompt),
      ...(params.runId ? { runId: params.runId } : {}),
      hints: () => ({
        site: "chat",
        chatRole: chatRole ?? resolveChatRole(sessionKey, desk),
        task: shadowPrompt,
      }),
      pin: hasExplicitModelSelection ? { model: `${provider}/${model}`, effort: null } : null,
      ownerRow: autoRow ? { key: autoFirstKey, effort: autoRow.effort ?? null } : null,
      candidatesFor: (pair) =>
        policyCandidatesFromRungs(
          roleCandidates(pair),
          pair,
          shadowPrompt,
          pair === "megachat" ? autoFirstKey : undefined,
        ),
      live: {
        model: `${provider}/${model}`,
        effort: thalamusRoute?.effort ?? null,
        effortStage: "pre-directive",
      },
      // The effort handed back in enforce goes into thalamusRoute, and a pin in get-reply-directives can still
      // override it there: unknown here.
      effortApplies: null,
    });
    const enforced = shadow.apply?.candidate?.rung;
    // Enforce and no pin, read again here: the hook's answer alone never moves a pick (review B1).
    if (
      enforced &&
      shadow.apply &&
      role &&
      thalamusRoute &&
      !hasExplicitModelSelection &&
      roleEnforceOn(cfg)
    ) {
      const slash = enforced.runtimeKey.indexOf("/");
      provider = enforced.runtimeKey.slice(0, slash);
      model = enforced.runtimeKey.slice(slash + 1);
      const effort = shadow.apply.effort ?? thalamusRoute.effort;
      const reason = `role policy · ${shadow.apply.reason}`;
      thalamusRoute = {
        ...thalamusRoute,
        provider,
        model,
        effort,
        effortWhy: "role policy effort",
        reason,
        notice: formatThalamusRouteNotice({
          biasIdx: thalamusRoute.biasIdx,
          domain: thalamusRoute.domain,
          provider,
          model,
          effort,
          reason,
        }),
      };
      logStage(
        "role-policy-enforced",
        `role=${shadow.role} to=${enforced.runtimeKey} effort=${effort}`,
      );
    }
  }

  let thinkingCatalog: ModelCatalog | undefined;
  const resolveThinkingCatalog = async () => {
    if (thinkingCatalog) {
      return thinkingCatalog;
    }
    let catalogForThinking =
      modelCatalog && modelCatalog.length > 0 ? modelCatalog : allowedModelCatalog;
    const selectedCatalogEntry = catalogForThinking?.find(
      (entry) => entry.provider === provider && entry.id === model,
    );
    const shouldHydrateRuntimeCatalog =
      !modelCatalog && (!selectedCatalogEntry || selectedCatalogEntry.reasoning === undefined);
    if (shouldHydrateRuntimeCatalog) {
      modelCatalog = await (await loadModelCatalogRuntime()).loadModelCatalog({ config: cfg });
      logStage("catalog-loaded-for-thinking", `entries=${modelCatalog.length}`);
      const runtimeSelectedEntry = modelCatalog.find(
        (entry) => entry.provider === provider && entry.id === model,
      );
      catalogForThinking =
        runtimeSelectedEntry || !catalogForThinking || catalogForThinking.length === 0
          ? modelCatalog.length > 0
            ? modelCatalog
            : allowedModelCatalog
          : allowedModelCatalog;
    }
    thinkingCatalog = catalogForThinking.length > 0 ? catalogForThinking : undefined;
    return thinkingCatalog;
  };

  let defaultThinkingLevel: ThinkLevel | undefined;
  const resolveDefaultThinkingLevel = async () => {
    if (defaultThinkingLevel) {
      return defaultThinkingLevel;
    }
    const agentThinkingDefault = agentEntry?.thinkingDefault as ThinkLevel | undefined;
    const configuredThinkingDefault = agentCfg?.thinkingDefault as ThinkLevel | undefined;
    const explicitThinkingDefault = agentThinkingDefault ?? configuredThinkingDefault;
    if (explicitThinkingDefault) {
      defaultThinkingLevel = explicitThinkingDefault;
      return defaultThinkingLevel;
    }
    const catalogForThinking = await resolveThinkingCatalog();
    const resolved = resolveThinkingDefault({
      cfg,
      provider,
      model,
      catalog: catalogForThinking,
    });
    defaultThinkingLevel = resolved ?? "off";
    return defaultThinkingLevel;
  };

  const resolveDefaultReasoningLevel = async (): Promise<"on" | "off"> => {
    let catalogForReasoning = modelCatalog ?? allowedModelCatalog;
    if (!catalogForReasoning || catalogForReasoning.length === 0) {
      modelCatalog = await (await loadModelCatalogRuntime()).loadModelCatalog({ config: cfg });
      logStage("catalog-loaded-for-reasoning", `entries=${modelCatalog.length}`);
      catalogForReasoning = modelCatalog;
    }
    return resolveReasoningDefault({
      provider,
      model,
      catalog: catalogForReasoning,
    });
  };

  return {
    provider,
    model,
    allowedModelKeys,
    allowedModelCatalog,
    resetModelOverride,
    resolveThinkingCatalog,
    resolveDefaultThinkingLevel,
    resolveDefaultReasoningLevel,
    needsModelCatalog,
    quotaSubstitution,
    thalamusRoute,
    ...(!hasExplicitModelSelection ? { thalamusAutoChat: true } : {}),
    ...(role && (thalamusRoute ? { thalamusStrictFallback: true } : { thalamusNoCapacity: role })),
  };
}

export function resolveContextTokens(params: {
  cfg: OpenClawConfig;
  agentCfg: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]> | undefined;
  provider: string;
  model: string;
}): number {
  return (
    params.agentCfg?.contextTokens ??
    resolveContextTokensForModel({
      cfg: params.cfg,
      provider: params.provider,
      model: params.model,
      allowAsyncLoad: false,
    }) ??
    DEFAULT_CONTEXT_TOKENS
  );
}
