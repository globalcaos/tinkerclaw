// FORK 2026-12-13 — the role policy's shadow record (src/infra/thalamus-role-shadow.ts emits it, one event per turn
// per session, on stream `thalamus-role`). This turns one event into one fresh point of kind `role-shadow` through the
// plugin's existing deferred recorder (fresh-record.ts), so the 72 h trial can read live pick and policy pick side by
// side from the same ledger as the other fresh points. `acted` is whether enforce really changed the model or the
// effort (never in shadow; `appliedEffort` null = a later step decided it). The detail is copied field by field from
// a fixed list, nested objects included, so nothing the event did not mean to carry (and no prompt text) can reach
// the store. Unknown values stay null.
//
// THE ROW KEY is the site and the turn's real run id (review B3): a replay of the same run replaces its own row, and
// a restart cannot reuse another turn's key (an event sequence restarts at 1 with the process).
//
// TWO MODES. The fresh point's own `mode` column is the Thalamus plugin's mode (fresh-record.ts stamps it);
// `detail.mode` is the ROLE POLICY's mode (off / shadow / enforce). The evaluator reads `detail.mode`.
//
// WIRING: runtime.ts calls `createRoleShadowConsumer({ record })` on stream `thalamus-role` with the deferred recorder
// it builds for the other fresh points, and store.ts allows kind "role-shadow" (integrated 2026-12-13).

import type { FreshPointRow } from "./store.js";

export const ROLE_SHADOW_STREAM = "thalamus-role";
export const ROLE_SHADOW_KIND = "role-shadow";

export type RoleShadowRow = Omit<FreshPointRow, "ts" | "mode" | "kind"> & {
  kind: typeof ROLE_SHADOW_KIND;
};

type EventLike = {
  runId: string;
  seq?: number;
  stream: string;
  sessionKey?: string;
  data: Record<string, unknown>;
};

const rec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const s = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const b = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | null =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : null;

const pick = (v: unknown) => {
  const r = rec(v);
  return { model: s(r?.model), effort: s(r?.effort) };
};

const PROVENANCE = ["observed", "estimated"] as const;
const OPTION_KINDS = ["alone", "delegate", "warm-specialist", "tool"] as const;

/** The delegation estimate, field by field (review 10): unknown option kinds and every unlisted field are dropped. */
function delegationOf(v: unknown) {
  const r = rec(v);
  if (!r) return null;
  const options = (Array.isArray(r.options) ? r.options : []).flatMap((o) => {
    const kind = oneOf(rec(o)?.kind, OPTION_KINDS);
    return kind ? [{ kind, cost: n(rec(o)?.cost) }] : [];
  });
  const p = rec(r.provenance);
  return {
    options,
    best: oneOf(r.best, [...OPTION_KINDS, "unknown"] as const),
    provenance: p
      ? {
          coldStart: oneOf(p.coldStart, PROVENANCE),
          unitTokens: oneOf(p.unitTokens, PROVENANCE),
          brief: oneOf(p.brief, PROVENANCE),
          verify: oneOf(p.verify, PROVENANCE),
          rework: oneOf(p.rework, PROVENANCE),
        }
      : null,
  };
}

/** The vendor lineage of a route key, for the row's `family` column (claude-code and anthropic are one family). */
function familyOf(key: string | null): string | undefined {
  if (!key) return undefined;
  if (/claude/i.test(key)) return "anthropic";
  if (/gpt|codex|chatgpt/i.test(key)) return "openai";
  const slash = key.indexOf("/");
  return slash > 0 ? key.slice(0, slash) : undefined;
}

/** The row for one event, or null when the event is not a role-shadow record. Pure. */
export function roleShadowRow(evt: EventLike): RoleShadowRow | null {
  if (evt.stream !== ROLE_SHADOW_STREAM || evt.data?.phase !== ROLE_SHADOW_KIND) return null;
  const d = evt.data;
  const policy = pick(d.policy);
  const live = pick(d.live);
  const same = rec(d.same);
  const axes = rec(d.axes);
  const liveRaw = rec(d.live);
  const objective = rec(d.objective);
  const family = familyOf(policy.model);
  const site = oneOf(d.site, ["chat", "subagent"] as const);
  return {
    id: `role-shadow:${site ?? "unknown"}:${evt.runId}`,
    ...(evt.sessionKey ? { session: evt.sessionKey } : {}),
    runId: evt.runId,
    kind: ROLE_SHADOW_KIND,
    acted: d.applied === true,
    reason: s(d.reason) ?? "",
    ...(policy.model ? { model: policy.model } : {}),
    ...(family ? { family } : {}),
    detail: {
      mode: s(d.mode),
      site,
      role: s(d.role),
      roleReason: s(d.roleReason),
      policy,
      live: {
        ...live,
        effortStage: oneOf(liveRaw?.effortStage, ["final", "pre-directive"] as const),
      },
      same: { model: b(same?.model), effort: b(same?.effort) },
      pinned: b(d.pinned),
      keepLive: b(d.keepLive),
      appliedModel: b(d.appliedModel),
      appliedEffort: b(d.appliedEffort),
      axes: {
        complexity: s(axes?.complexity),
        verifiability: s(axes?.verifiability),
        effortWhy: s(axes?.effortWhy),
      },
      delegation: delegationOf(d.delegation),
      objective: objective
        ? {
            ticketKey: s(objective.ticketKey),
            via: oneOf(objective.via, ["ticket", "chain-slave", "spawn"] as const),
            createdAt: n(objective.createdAt),
          }
        : null,
      shadowSince: n(d.shadowSince),
      spawnDepth: n(d.spawnDepth),
    },
  };
}

/** The listener the runtime registers: one row per role-shadow event, everything else ignored. */
export function createRoleShadowConsumer(d: { record: (row: RoleShadowRow) => void }) {
  return (evt: EventLike): void => {
    const row = roleShadowRow(evt);
    if (row) d.record(row);
  };
}
