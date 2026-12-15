// src/shared/thalamus-role-policy.ts
//
// FORK 2026-12-13 — THE ROLE POLICY the owner approved at 16:24 that day (review in
// jarvis-scratch/keep/thalamus-role-review/REPORT.md). It says which model and effort each ROLE should get, and it runs
// in SHADOW first: the call sites compute this pick next to the live one, record both, and keep the live one.
//
// WHAT IT IS FOR. The live router (thalamus-role-routing.ts, model-selection.ts) hands every role the bias row of the
// mega-chat, and calls a subagent a worker or a slave by its spawn DEPTH. The owner's rule is different in two places:
//   1. Workers do not inherit the root's row. A worker runs on the worker pair (Opus / Sol), an executor on the slave
//      pair (Sonnet / Terra).
//   2. Worker or executor is decided by RESPONSIBILITY, not depth: a durable owner of an objective (a ticket, a chain
//      master, a spawn that will plan, verify or merge) is a worker; a scoped unit with a closed spec and a mechanical
//      check (a file edit with a test, a lookup, a format) is an executor.
// It also states, as data the trial can score: effort from two axes (complexity, verifiability), a delegation cost
// estimate, the correction ladder, and when an independent review is worth its call.
//
// HOW IT WAS DERIVED. The pairs are the live ones (THALAMUS_ROLE_PAIRS), unchanged. The cold-start numbers are the
// REPORT's measurement of 2026-12-13 (subagent calls since 12-11 19:51). Every other number below is an ESTIMATE and is
// labelled so; the 72 h shadow trial exists to replace them with measurements (lane L1's role ledger).
//
// WHAT WOULD CHANGE IT. A trial result (delegation does or does not save >= 20 % uncached tokens at equal verified
// work), a new pair, or the owner. Moving from shadow to enforce is his switch (`thalamus.rolePolicy.mode`).
//
// PURE. No I/O, no clock, no config read. Task text is read only to classify its shape and is never returned.

import { isManualOnlyThalamusModel } from "./thalamus-frontier.js";
import { THALAMUS_ROLE_PAIRS, type ThalamusRole } from "./thalamus-role-routing.js";
import { supplyKind, supplyOfKey } from "./thalamus-supply.js";

// ─── config guard ───────────────────────────────────────────────────────────────────────────────────────────────────

export type RolePolicyMode = "off" | "shadow" | "enforce";

export type RolePolicyConfig = {
  /** off: nothing is computed. shadow (default): compute and record, keep the live pick. enforce: apply the pick. */
  mode: RolePolicyMode;
  /** Epoch ms, set at deploy. Only objectives CREATED at or after it are recorded or enforced. Unset: none are. */
  shadowSince: number | null;
  /** True (default): only objectives created after `shadowSince` count. False drops the age cut, never the objective. */
  newTicketsOnly: boolean;
};

export const ROLE_POLICY_DEFAULTS: RolePolicyConfig = {
  mode: "shadow",
  shadowSince: null,
  newTicketsOnly: true,
};

/**
 * Absent: shadow. A misspelt mode is `off`, as for the plugin's own `mode`: a typo must never switch enforce on.
 * A `shadowSince` that is not a positive finite number is unset (null), never "now": the deploy writes it.
 */
export function parseRolePolicyConfig(raw: unknown): RolePolicyConfig {
  const r =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const mode: RolePolicyMode =
    r.mode === undefined
      ? ROLE_POLICY_DEFAULTS.mode
      : r.mode === "shadow" || r.mode === "enforce" || r.mode === "off"
        ? r.mode
        : "off";
  const since =
    typeof r.shadowSince === "number" && Number.isFinite(r.shadowSince) && r.shadowSince > 0
      ? Math.floor(r.shadowSince)
      : null;
  return {
    mode,
    shadowSince: since,
    newTicketsOnly: typeof r.newTicketsOnly === "boolean" ? r.newTicketsOnly : true,
  };
}

/** The plugin config block as core code sees it (`plugins.entries["tinkerclaw-thalamus"].config.rolePolicy`). */
export function rolePolicyFromGatewayConfig(cfg: unknown): RolePolicyConfig {
  const entries = (cfg as { plugins?: { entries?: Record<string, { config?: unknown }> } })?.plugins
    ?.entries;
  const pluginCfg = entries?.["tinkerclaw-thalamus"]?.config as
    | { rolePolicy?: unknown }
    | undefined;
  return parseRolePolicyConfig(pluginCfg?.rolePolicy);
}

export type RolePolicyGate = {
  /** Compute the policy pick at all. */
  compute: boolean;
  /** This turn counts for the trial: it belongs to an objective, new enough. Unknown: false, never guessed. */
  eligible: boolean;
  reason: string;
};

/**
 * The objective a turn belongs to (review B3, 2026-12-13): a TICKET of an area root. A chain slave belongs to the
 * ticket that masters its chain; a managed spawn to the ticket it was spawned from. `createdAt` is the ticket's
 * durable birth (see `keyBirth`), never a session start: session.ts resets `sessionStartedAt` to now on every new
 * session id, so an old ticket reset after the stamp would pass for new. Null: the age is unknown.
 */
export type RoleObjective = {
  ticketKey: string;
  via: "ticket" | "chain-slave" | "spawn";
  createdAt: number | null;
};

/**
 * The birth of a Tinker chat read from its names. The page and `openclaw-ticket.mjs open` both name a new chat
 * `tinker:<Date.now() in base 36>`, and a desk tab `tab-<Date.now() in base 36><4 random>`; a /clear gives the chat
 * a fresh key but keeps the tab id. Exactly eight base-36 digits, at or after 2017: anything else is not a stamp.
 */
export function keyBirth(name: string): number | null {
  const m =
    /^(?:agent:[^:]+:tinker:|tinker:)([0-9a-z]{8})$/.exec(name) ??
    /^tab-([0-9a-z]{8})[0-9a-z]{0,4}$/.exec(name);
  if (!m) return null;
  const ms = parseInt(m[1]!, 36);
  return Number.isFinite(ms) && ms >= 1_500_000_000_000 ? ms : null;
}

export function rolePolicyGate(
  cfg: RolePolicyConfig,
  objective: RoleObjective | null,
): RolePolicyGate {
  if (cfg.mode === "off") return { compute: false, eligible: false, reason: "mode off" };
  if (!objective) return { compute: true, eligible: false, reason: "no objective" };
  if (!cfg.newTicketsOnly) return { compute: true, eligible: true, reason: "any objective" };
  if (cfg.shadowSince == null)
    return { compute: true, eligible: false, reason: "shadowSince unset" };
  const born = objective.createdAt;
  if (born == null || !Number.isFinite(born))
    return { compute: true, eligible: false, reason: "objective creation unknown" };
  return born >= cfg.shadowSince
    ? { compute: true, eligible: true, reason: "new objective" }
    : { compute: true, eligible: false, reason: "objective older than shadowSince" };
}

// ─── role by responsibility ─────────────────────────────────────────────────────────────────────────────────────────

/** owner = the mega-chat the owner types in; worker / executor by responsibility; cron keeps cron-auto. */
export type PolicyRole = "owner" | "worker" | "executor" | "cron";

export type RoleHints = {
  site: "chat" | "subagent" | "cron";
  /** `resolveChatRole` at the chat call site: area root, ticket or chain master, chain slave. */
  chatRole?: ThalamusRole;
  /** Subagent spawn depth (1 = child of a chat). Recorded in the reason only; it does not decide. */
  spawnDepth?: number;
  /** Assigned at spawn: an orchestrator spawns and owns children. */
  subagentRole?: "orchestrator" | "leaf";
  /** The spawn label. Read for shape only. */
  label?: string;
  /** The task text. Read for shape only; never returned or stored. */
  task?: string;
};

const OWNS_RE =
  /\b(plan|planning|verify|verification|merge|review|design|investigate|diagnos\w*|root cause|coordinate|orchestrat\w*|own(s|er)?|end[- ]to[- ]end|decide|ticket|lane|spec(ify)?|architect\w*|report back|integrat\w*)\b/i;
const CLOSED_SPEC_RE =
  /\b(edit|rename|replace|add (a |one )?(test|line|field|import)|fix the typo|format|reformat|convert|look ?up|lookup|extract|list|count|translate|bump|move the file|apply (this|the) (patch|diff))\b/i;
const MECHANICAL_CHECK_RE =
  /\b(tests? pass|run (the )?tests?|vitest|pnpm (test|check|build|tsgo|lint)|typecheck|tsc|lint|exit code|compiles?|grep|diff|checksum|sha256|schema|json)\b/i;
const LOOKUP_RE = /^\s*(look ?up|find|list|count|format|convert|extract|translate|summari[sz]e)\b/i;

/**
 * The role a session plays under the policy, with the reason. Depth never decides: a depth-2 spawn that will plan and
 * merge is a worker; a depth-1 spawn told to rename a field and run the test is an executor. Ambiguous scope is a
 * worker: an executor with an open spec is the "bad spec" failure the REPORT names (§5).
 */
export function resolvePolicyRole(h: RoleHints): { role: PolicyRole | null; reason: string } {
  if (h.site === "cron") return { role: "cron", reason: "cron run: cron-auto unchanged" };
  if (h.site === "chat" && h.chatRole === "megachat")
    return { role: "owner", reason: "area root: the owner's mega-chat" };
  if (h.site === "chat" && h.chatRole === "worker")
    return { role: "worker", reason: "ticket or chain master: durable owner of an objective" };
  if (h.site === "chat" && h.chatRole !== "slave")
    return { role: null, reason: "no role: not an area root, ticket or chain" };
  if (h.subagentRole === "orchestrator")
    return { role: "worker", reason: "orchestrator spawn: owns its children" };
  const text = `${h.label ?? ""}\n${(h.task ?? "").slice(0, 4_000)}`;
  const where = h.site === "chat" ? "chain slave" : `spawn depth ${h.spawnDepth ?? "unknown"}`;
  if (!text.trim()) return { role: "worker", reason: `${where}: no task shape → worker` };
  if (OWNS_RE.test(text))
    return { role: "worker", reason: `${where}: plans/verifies/merges → worker` };
  const lookup = LOOKUP_RE.test(h.task ?? "") && (h.task ?? "").length < 600;
  if (lookup) return { role: "executor", reason: `${where}: short lookup/format → executor` };
  if (CLOSED_SPEC_RE.test(text) && MECHANICAL_CHECK_RE.test(text))
    return { role: "executor", reason: `${where}: closed spec + mechanical check → executor` };
  return { role: "worker", reason: `${where}: open scope → worker` };
}

/** The live pair each policy role draws on. Owner = the mega-chat pair; executor = the live slave pair. */
export function pairForPolicyRole(role: Exclude<PolicyRole, "cron">): readonly string[] {
  return THALAMUS_ROLE_PAIRS[
    role === "owner" ? "megachat" : role === "worker" ? "worker" : "slave"
  ];
}

// ─── effort: complexity x verifiability ─────────────────────────────────────────────────────────────────────────────

export type Complexity = "low" | "medium" | "high";
export type Verifiability = "mechanical" | "partial" | "judgment";
export type PolicyEffort = "low" | "medium" | "high";

const HARD_RE =
  /\b(root cause|multi[- ]step|architecture|trade[- ]offs?|prove|concurrency|regression|migrate|debug|audit|race|deadlock|security)\b/i;
const JUDGMENT_RE =
  /\b(design|opinion|write (a|the) (post|letter|mail|email|reply|paper|chapter)|wording|tone|naming|strategy|should we|decide|is it good|review the (copy|text|draft)|pitch)\b/i;

/** Null for empty text: an unknown task is unknown, not "medium". */
export function classifyComplexity(task: string | undefined): Complexity | null {
  const t = (task ?? "").slice(0, 8_000);
  if (!t.trim()) return null;
  if (HARD_RE.test(t) || t.length > 6_000) return "high";
  if (LOOKUP_RE.test(t) && t.length < 400) return "low";
  return "medium";
}

export function classifyVerifiability(task: string | undefined): Verifiability | null {
  const t = (task ?? "").slice(0, 8_000);
  if (!t.trim()) return null;
  if (MECHANICAL_CHECK_RE.test(t)) return "mechanical";
  if (JUDGMENT_RE.test(t)) return "judgment";
  return "partial";
}

/**
 * The two axes stay separate. Hard but mechanically checkable: medium on a STRONGER model (the check catches the
 * misses, a stronger model makes fewer). Ambiguous and hard to check: high. Either axis unknown: null, and the live
 * effort stands.
 */
export function policyEffort(
  complexity: Complexity | null,
  verifiability: Verifiability | null,
): { effort: PolicyEffort | null; preferStronger: boolean; why: string } {
  if (!complexity || !verifiability)
    return { effort: null, preferStronger: false, why: "task unknown" };
  const table: Record<Complexity, Record<Verifiability, PolicyEffort>> = {
    low: { mechanical: "low", partial: "low", judgment: "medium" },
    medium: { mechanical: "medium", partial: "medium", judgment: "high" },
    high: { mechanical: "medium", partial: "high", judgment: "high" },
  };
  const preferStronger = complexity === "high" && verifiability === "mechanical";
  return {
    effort: table[complexity][verifiability],
    preferStronger,
    why: `${complexity} complexity x ${verifiability} check${preferStronger ? " → stronger model at medium" : ""}`,
  };
}

// ─── the pick ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type PolicyCandidate = {
  /** Board key, `provider/model`. */
  key: string;
  /** Passed every live filter at the call site: allowlist, billing, cooling/spent, context window. */
  available: boolean;
  /** Effort rungs this route can run, when the call site knows them. Absent: the wanted effort is kept as asked. */
  efforts?: readonly string[];
};

export type PolicyPick = {
  model: string | null;
  effort: string | null;
  /** Cron, or a role the policy has no rule for: the live pick is the policy pick. */
  keepLive: boolean;
  pinned: boolean;
  reason: string;
};

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function snapEffort(want: string | null, efforts?: readonly string[]): string | null {
  if (!want || !efforts || efforts.length === 0) return want;
  if (efforts.includes(want)) return want;
  const w = LEVELS.indexOf(want);
  const known = efforts.filter((e) => LEVELS.includes(e));
  if (w < 0 || known.length === 0) return want;
  return known.reduce((best, e) =>
    Math.abs(LEVELS.indexOf(e) - w) < Math.abs(LEVELS.indexOf(best) - w) ? e : best,
  );
}

/** Subscription only. A metered supply (Google, OpenRouter, DeepInfra) is never a policy pick, pinned or not aside. */
export function isMeteredKey(key: string): boolean {
  return supplyKind(supplyOfKey(key)) !== "subscription";
}

/**
 * The model and effort the policy would run. Explicit pins always win. Candidates arrive already filtered and in the
 * call site's own order (the live ranking by strength and headroom), so the policy changes role and effort, not order.
 * Nothing outside the role's pair is ever picked: no capacity is `model: null`, never a metered or wider fallback.
 */
export function policyPick(input: {
  role: PolicyRole;
  pin?: { model: string; effort?: string | null } | null;
  /** Owner only: the picker row of the bias in force. */
  ownerRow?: { key: string; effort?: string | null } | null;
  candidates: readonly PolicyCandidate[];
  effort: { effort: PolicyEffort | null; preferStronger: boolean };
}): PolicyPick {
  if (input.pin)
    return {
      model: input.pin.model,
      effort: input.pin.effort ?? null,
      keepLive: false,
      pinned: true,
      reason: "explicit pin wins",
    };
  if (input.role === "cron")
    return {
      model: null,
      effort: null,
      keepLive: true,
      pinned: false,
      reason: "cron-auto unchanged",
    };
  const usable = (key: string) =>
    input.candidates.find(
      (c) =>
        c.key === key && c.available && !isMeteredKey(c.key) && !isManualOnlyThalamusModel(c.key),
    );
  if (input.role === "owner" && input.ownerRow) {
    const row = usable(input.ownerRow.key);
    if (row)
      return {
        model: row.key,
        effort: snapEffort(input.ownerRow.effort ?? null, row.efforts),
        keepLive: false,
        pinned: false,
        reason: "owner's picker row",
      };
  }
  let role = input.role;
  let reason = `${role} pair`;
  if (role === "executor" && input.effort.preferStronger) {
    role = "worker";
    reason = "hard but checkable: worker pair at medium";
  }
  const pair = pairForPolicyRole(role);
  const ordered = [
    ...input.candidates.filter((c) => pair.includes(c.key)).map((c) => c.key),
    ...pair,
  ];
  for (const key of new Set(ordered)) {
    const c = usable(key);
    if (c)
      return {
        model: c.key,
        effort: snapEffort(input.effort.effort, c.efforts),
        keepLive: false,
        pinned: false,
        reason: input.role === "owner" ? `owner row cannot run → ${reason}` : reason,
      };
  }
  return {
    model: null,
    effort: null,
    keepLive: false,
    pinned: false,
    reason: `${role} pair: no capacity`,
  };
}

// ─── delegation estimate ────────────────────────────────────────────────────────────────────────────────────────────

export type Provenance = "observed" | "estimated";

export type ColdStartRow = { model: string; uncachedTokens: number; source: Provenance };

/**
 * Uncached input tokens a fresh child pays on its first call, by model. OBSERVED 2026-12-13 (REPORT.md §2, subagent
 * calls since 2026-12-11 19:51): Opus 110K (62 calls), Sonnet 113K (2 calls, tiny n), Sol 31K (757), Terra 4K (62).
 * Passed in as data so the trial can swap in the ledger's numbers.
 */
export const COLD_START_2026_12_13: readonly ColdStartRow[] = [
  { model: "claude-code/claude-opus-5-5", uncachedTokens: 110_000, source: "observed" },
  { model: "claude-code/claude-sonnet-5-5", uncachedTokens: 113_000, source: "observed" },
  { model: "openai-codex/gpt-6.2-sol", uncachedTokens: 31_000, source: "observed" },
  { model: "openai-codex/gpt-6.1-terra", uncachedTokens: 4_000, source: "observed" },
];

/** ESTIMATES, not measurements: the trial replaces them. Brief and verify are the parent's own tokens. */
export const DELEGATION_ESTIMATES = {
  briefTokens: 3_000,
  verifyTokens: 6_000,
  /** Share of the unit redone by the parent after a failed child. */
  reworkRate: 0.15,
} as const;

export type DelegationOption = {
  kind: "alone" | "delegate" | "warm-specialist" | "tool";
  /** Relative cost (tokens x relative price). Null: an input was unknown. */
  cost: number | null;
};

export type DelegationEstimate = {
  options: DelegationOption[];
  best: DelegationOption["kind"] | "unknown";
  /** Which inputs were measured and which were assumed. */
  provenance: {
    coldStart: Provenance | null;
    unitTokens: Provenance;
    brief: Provenance;
    verify: Provenance;
    rework: Provenance;
  };
};

/**
 * cost(worker alone) vs cost(brief + cold start + executor + verify + expected rework), plus a warm specialist or a
 * tool when the call site knows one. The worker is warm (it already holds the context), the child is cold. A missing
 * input makes that option null, never a default: an unknown price or cold start is not zero.
 */
export function estimateDelegation(input: {
  workerModel: string;
  executorModel: string;
  /** Tokens of the unit's own work, the same for whoever does it. */
  unitTokens: number;
  unitSource: Provenance;
  /** Relative price per token, by model (rel-cost-table). */
  relCost: Readonly<Record<string, number | undefined>>;
  coldStart: readonly ColdStartRow[];
  briefTokens?: number;
  verifyTokens?: number;
  reworkRate?: number;
  briefSource?: Provenance;
  verifySource?: Provenance;
  reworkSource?: Provenance;
  warmSpecialist?: { model: string; extraTokens: number };
  tool?: { relCost: number };
}): DelegationEstimate {
  const brief = input.briefTokens ?? DELEGATION_ESTIMATES.briefTokens;
  const verify = input.verifyTokens ?? DELEGATION_ESTIMATES.verifyTokens;
  const rework = input.reworkRate ?? DELEGATION_ESTIMATES.reworkRate;
  const unit = Math.max(0, input.unitTokens);
  const rw = input.relCost[input.workerModel];
  const re = input.relCost[input.executorModel];
  const cold = input.coldStart.find((r) => r.model === input.executorModel);
  const alone = rw != null ? rw * unit : null;
  const delegated =
    rw != null && re != null && cold
      ? rw * (brief + verify) + re * (cold.uncachedTokens + unit) + rework * rw * unit
      : null;
  const options: DelegationOption[] = [
    { kind: "alone", cost: alone },
    { kind: "delegate", cost: delegated },
  ];
  if (input.warmSpecialist) {
    const rs = input.relCost[input.warmSpecialist.model];
    options.push({
      kind: "warm-specialist",
      cost:
        rs != null && rw != null
          ? rw * brief + rs * (unit + input.warmSpecialist.extraTokens)
          : null,
    });
  }
  if (input.tool) options.push({ kind: "tool", cost: input.tool.relCost });
  const priced = options.filter((o): o is DelegationOption & { cost: number } => o.cost != null);
  const best =
    alone == null
      ? "unknown"
      : priced.reduce((a, b) => (b.cost < a.cost ? b : a), priced[0] ?? { kind: "alone", cost: 0 })
          .kind;
  return {
    options,
    best,
    provenance: {
      coldStart: cold?.source ?? null,
      unitTokens: input.unitSource,
      brief: input.briefSource ?? (input.briefTokens == null ? "estimated" : "observed"),
      verify: input.verifySource ?? (input.verifyTokens == null ? "estimated" : "observed"),
      rework: input.reworkSource ?? (input.reworkRate == null ? "estimated" : "observed"),
    },
  };
}

// ─── correction ladder ──────────────────────────────────────────────────────────────────────────────────────────────

export type ExternalBlocker = "seat-spent" | "network" | "credential";

export type CorrectionStep = {
  action:
    | "proceed"
    | "retry-same-tier"
    | "raise-model"
    | "raise-effort"
    | "surface"
    | "report-blocker";
  role: PolicyRole;
  effort: string | null;
  reason: string;
};

/**
 * First owner correction: one evidence-driven retry on the same tier and effort. Second and later: a stronger
 * diagnosis, model before effort (executor → worker pair; a worker already on the top auto pair raises effort one
 * step; at max, surface to the owner). An external blocker never escalates: a stronger model does not fix a spent
 * seat, a dead network or a missing credential.
 */
export function correctionStep(input: {
  corrections: number;
  role: PolicyRole;
  effort: string | null;
  blocker?: ExternalBlocker | null;
}): CorrectionStep {
  const { role, effort } = input;
  if (input.blocker)
    return {
      action: "report-blocker",
      role,
      effort,
      reason: `external blocker (${input.blocker}): no escalation`,
    };
  if (input.corrections <= 0) return { action: "proceed", role, effort, reason: "no correction" };
  if (input.corrections === 1)
    return {
      action: "retry-same-tier",
      role,
      effort,
      reason: "first correction: one retry on evidence, same tier",
    };
  if (role === "executor")
    return {
      action: "raise-model",
      role: "worker",
      effort,
      reason: "repeat correction: stronger model first",
    };
  const at = effort ? LEVELS.indexOf(effort) : -1;
  if (at >= 0 && at < LEVELS.indexOf("max"))
    return {
      action: "raise-effort",
      role,
      effort: LEVELS[at + 1] ?? effort,
      reason: "repeat correction on the top auto pair: one effort step",
    };
  return {
    action: "surface",
    role,
    effort,
    reason: "repeat correction at the ceiling: surface to the owner",
  };
}

// ─── independent review ─────────────────────────────────────────────────────────────────────────────────────────────

export type SurfaceTier = "T1" | "T2" | "T3" | "T3.5" | "T4" | "T5";

/** A second model's review costs a call: only for irreversible or outbound work, or a funnel/conversion surface. */
export function reviewWarranted(input: {
  irreversible?: boolean;
  outbound?: boolean;
  tier?: SurfaceTier | null;
}): { review: boolean; reason: string } {
  if (input.irreversible) return { review: true, reason: "irreversible" };
  if (input.outbound) return { review: true, reason: "outbound to a person or the public" };
  if (input.tier === "T1" || input.tier === "T2" || input.tier === "T3")
    return { review: true, reason: `${input.tier} surface` };
  return { review: false, reason: "stakes do not warrant a second call" };
}

// ─── shadow vs enforce ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Which pick the call site uses. Shadow and off return the LIVE object itself (same reference), so nothing downstream
 * can differ by a byte. Enforce applies the policy pick only for an eligible session, when the policy has a model,
 * the pick is not cron's or a pin's (a pin is already live), and it differs from the live one.
 */
export function chooseRolePick<T>(input: {
  cfg: RolePolicyConfig;
  gate: RolePolicyGate;
  live: T;
  policy: PolicyPick | null;
  toLive: (p: PolicyPick & { model: string }) => T;
}): { pick: T; applied: boolean } {
  const p = input.policy;
  if (
    input.cfg.mode !== "enforce" ||
    !input.gate.eligible ||
    !p ||
    p.model == null ||
    p.keepLive ||
    p.pinned
  ) {
    return { pick: input.live, applied: false };
  }
  return { pick: input.toLive(p as PolicyPick & { model: string }), applied: true };
}
