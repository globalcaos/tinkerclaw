import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_EARNED, type EarnedConfig } from "./earned.js";
import type { FamilyId } from "./types.js";

export type SelfModification = "locked" | "unlocked";

export interface AmygdalaConfig {
  mode: "shadow" | "enforce";
  /**
   * May the agent work on its own system? Locked (the default, what a clone gets): restarting itself needs proof and
   * weakening a check over its own code is held. Unlocked lifts exactly those two. Deletes, secrets and anything that
   * leaves the machine never read this.
   */
  selfModification: SelfModification;
  families: Record<FamilyId, boolean>;
  /**
   * Families whose NOTES act while `mode` is shadow (2026-10-03, personality first). A note only adds a line to the
   * agent's context; holds, asks and send-backs of these families stay shadow records unless `mode` is enforce.
   */
  enforceFamilies: FamilyId[];
  jev: {
    baseUrl: string;
    model: string;
    timeoutMs: number;
    sendRealSituations: boolean;
    /** Where an owner gets a token. No default: the pointer is the owner's decision. */
    tokenHelpUrl?: string;
  };
  dataDir: string;
  failClosedOnLevel3: boolean;
  cost: { eurPerUsd: number };
  learn: { autoLoosen: boolean; capsPerWeek: number; capsPerDay: number };
  hooks: { enabled: boolean };
  /** The WOULD HAVE explainer (2026-10-05): a second model words each flag for the owner. */
  explain: { enabled: boolean; ladder: string[]; timeoutMs: number; concurrency: number };
  /**
   * Grok's after-the-fact verdict on whether each flag would have helped (2026-10-06). `passDailyCap` (2026-10-15)
   * bounds the pass review, which judges the steps Jev let through: one call per turn, so the cap counts turns.
   */
  review: { enabled: boolean; dailyCap: number; passDailyCap: number; ladder: string[] };
  /**
   * Fact check (2026-11-14, fact-check.ts): a statement given as fact that the turn's own evidence does not carry.
   * `wake` asks the agent in the same chat to recheck it; `shadow` only records; the ladder takes Claude models only.
   */
  factCheck: {
    mode: "off" | "shadow" | "wake";
    ladder: string[];
    timeoutMs: number;
    dailyCap: number;
  };
  /** Progressive activation (2026-10-15): a rule Sonnet's reviews find worth it acts on its own (earned.ts). */
  earned: EarnedConfig;
  /**
   * FORK 2026-12-05 (stand-in.ts): a model answers Jev's questions for one step before a tool call when Jev is on and
   * silent (breaker open, timeout, error). With no Jev token it never runs. Since 2026-12-17: Luna, then Grok, never Claude.
   */
  standIn: StandInConfig;
}

/** FORK 2026-12-05: the stand-in judge (stand-in.ts). */
export interface StandInConfig {
  mode: "off" | "on";
  /**
   * `provider/model` routes tried in order under one shared clock, run through the guard's embedded runner with no tools.
   * Owner, 2026-12-17 21:33: the stand-in sends only the Jev alternatives when Jev does not answer, so it is not Claude
   * work: Luna first, then Grok, never Claude. A `claude-code/` entry is dropped when the config is read.
   */
  models: string[];
  timeoutMs: number;
  hourlyCap: number;
}

/** The stand-in's routes from config: `provider/model` strings, no Claude; none valid → the default ladder. */
export function standInModels(v: unknown): string[] {
  const list = (Array.isArray(v) ? v : [v]).filter(
    (x): x is string => typeof x === "string" && x.includes("/") && !x.startsWith("claude-code/"),
  );
  return list.length > 0 ? list : [...DEFAULT_STAND_IN.models];
}

export const DEFAULT_STAND_IN: StandInConfig = {
  mode: "on",
  models: ["openai-codex/gpt-6-luna", "xai/grok-4.7"],
  timeoutMs: 12_000,
  hourlyCap: 30,
};

/** Claude only: the fact check reads tool output, which no other provider may see. */
export const DEFAULT_FACT_CHECK_LADDER = [
  "claude-code/claude-sonnet-5-5",
  "claude-code/claude-haiku-4-5",
];
export const DEFAULT_FACT_CHECK_MODE: "off" | "shadow" | "wake" = "wake";

/**
 * The reviewer's models (2026-10-15: Sonnet, not Grok, judges automatically whether a call was right or
 * wrong). Haiku only answers when Sonnet does not; earned.ts counts Sonnet's reviews alone.
 */
export const DEFAULT_REVIEW_LADDER = [
  "claude-code/claude-sonnet-5-5",
  "claude-code/claude-haiku-4-5",
];

/** Grok first (the owner's ask, 2026-10-05; the subscription lane), then a different supply so one outage does not end it. */
export const DEFAULT_EXPLAIN_LADDER = ["xai/grok-4.6", "claude-code/claude-haiku-4-5"];

const optStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

export const DEFAULT_DATA_DIR = join(homedir(), ".openclaw", "data", "amygdala-jev");

type Raw = Record<string, unknown> | undefined | null;

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}
function num(v: unknown, d: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}
function str(v: unknown, d: string): string {
  return typeof v === "string" && v.length > 0 ? v : d;
}

/** The manifest's camelCase family names (as under `families`) to family ids; unknown names are dropped. */
const FAMILY_NAMES: Record<string, FamilyId> = {
  safety: "safety",
  secondOpinion: "second-opinion",
  doubleCheck: "double-check",
  efficiency: "efficiency",
  personality: "personality",
};
function enforceList(v: unknown): FamilyId[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => (typeof x === "string" ? FAMILY_NAMES[x] : undefined)))].filter(
    (x): x is FamilyId => x !== undefined,
  );
}

/** Turn the raw plugin config into a fully-defaulted config. Defaults match openclaw.plugin.json. */
export function parseConfig(raw: Raw): AmygdalaConfig {
  const r = obj(raw);
  const fam = obj(r.families);
  const jev = obj(r.jev);
  const cost = obj(r.cost);
  const learn = obj(r.learn);
  const hooks = obj(r.hooks);
  const explain = obj(r.explain);
  const review = obj(r.review);
  const earned = obj(r.earned);
  const factCheck = obj(r.factCheck);
  const standIn = obj(r.standIn);
  const factLadder = Array.isArray(factCheck.ladder)
    ? factCheck.ladder.filter(
        (x): x is string => typeof x === "string" && x.startsWith("claude-code/"),
      )
    : [];
  const reviewLadder = Array.isArray(review.ladder)
    ? review.ladder.filter((x): x is string => typeof x === "string" && x.includes("/"))
    : [];
  const ladder = Array.isArray(explain.ladder)
    ? explain.ladder.filter((x): x is string => typeof x === "string" && x.includes("/"))
    : [];
  return {
    mode: r.mode === "enforce" ? "enforce" : "shadow",
    selfModification: r.selfModification === "unlocked" ? "unlocked" : "locked",
    families: {
      safety: bool(fam.safety, true),
      "second-opinion": bool(fam.secondOpinion, true),
      "double-check": bool(fam.doubleCheck, true),
      efficiency: bool(fam.efficiency, false),
      personality: bool(fam.personality, false),
    },
    enforceFamilies: enforceList(r.enforceFamilies),
    jev: {
      baseUrl: str(jev.baseUrl, "https://api.typesafe.ai"),
      model: str(jev.model, "jev-latest"),
      // 2026-10-15: the owner's 1 s rule (the Jev client clamps anything longer, JEV_MAX_WAIT_MS).
      timeoutMs: num(jev.timeoutMs, 1000),
      sendRealSituations: bool(jev.sendRealSituations, false),
      ...(optStr(jev.tokenHelpUrl) ? { tokenHelpUrl: optStr(jev.tokenHelpUrl) } : {}),
    },
    dataDir: str(r.dataDir, DEFAULT_DATA_DIR),
    failClosedOnLevel3: bool(r.failClosedOnLevel3, false),
    cost: { eurPerUsd: num(cost.eurPerUsd, 0.92) },
    learn: {
      // Off since 2026-10-25: only the owner loosens a rule. A loosening waits as his card (changes.ts).
      autoLoosen: bool(learn.autoLoosen, false),
      capsPerWeek: num(learn.capsPerWeek, 2),
      capsPerDay: num(learn.capsPerDay, 6),
    },
    hooks: { enabled: bool(hooks.enabled, true) },
    explain: {
      enabled: bool(explain.enabled, true),
      ladder: ladder.length ? ladder : [...DEFAULT_EXPLAIN_LADDER],
      timeoutMs: num(explain.timeoutMs, 180_000),
      concurrency: num(explain.concurrency, 2),
    },
    review: {
      enabled: bool(review.enabled, true),
      dailyCap: num(review.dailyCap, 150),
      passDailyCap: num(review.passDailyCap, 150),
      ladder: reviewLadder.length ? reviewLadder : [...DEFAULT_REVIEW_LADDER],
    },
    factCheck: {
      mode:
        factCheck.mode === "off" || factCheck.mode === "shadow" || factCheck.mode === "wake"
          ? factCheck.mode
          : DEFAULT_FACT_CHECK_MODE,
      ladder: factLadder.length ? factLadder : [...DEFAULT_FACT_CHECK_LADDER],
      timeoutMs: num(factCheck.timeoutMs, 120_000),
      dailyCap: num(factCheck.dailyCap, 120),
    },
    earned: {
      enabled: bool(earned.enabled, DEFAULT_EARNED.enabled),
      days: num(earned.days, DEFAULT_EARNED.days),
      minReviews: num(earned.minReviews, DEFAULT_EARNED.minReviews),
      minUseful: num(earned.minUseful, DEFAULT_EARNED.minUseful),
      maxHarmful: num(earned.maxHarmful, DEFAULT_EARNED.maxHarmful),
      judge: str(earned.judge, DEFAULT_EARNED.judge),
    },
    standIn: {
      mode: standIn.mode === "off" ? "off" : DEFAULT_STAND_IN.mode,
      // Owner, 2026-12-17 21:33: Luna, then Grok, never Claude. The state is the one Jev itself receives (redacted, no
      // tool output text: a tool record carries only digests, exit codes and line counts).
      models: standInModels(standIn.models ?? standIn.model),
      timeoutMs: num(standIn.timeoutMs, DEFAULT_STAND_IN.timeoutMs),
      hourlyCap: num(standIn.hourlyCap, DEFAULT_STAND_IN.hourlyCap),
    },
  };
}
