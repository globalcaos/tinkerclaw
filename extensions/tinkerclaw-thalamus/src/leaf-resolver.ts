import {
  approxTokens,
  classifyTaskDomain,
  type GptRuntime,
  isReservedKey,
  type LeafModelChoice,
  type LeafModelRequest,
  type LeafModelResolver,
  type ModelChoiceSite,
  peerOf,
  rankRoleRoutes,
  reserveBlocks,
  roleLead,
  taskRoute,
  resolvePeerFirst,
  supplyOfKey,
  type ThalamusBoardLike,
  toGptRuntimeKey,
  type Unit,
} from "openclaw/plugin-sdk/fork-thalamus";
// THALAMUS v4 — the orchestrate leaf resolver (charter phase E, first consumer; design doc section 12).
//
// WHAT THIS IS FOR. `openclaw-orchestrate` scripts call `agent(task, { model: "auto" })`. This picks the model for that one
// unit: the unit is priced as a fresh point through `routeCall`, exactly as the scheduler prices a plan's units, over the
// rungs of the providers the owner allows (charter ruling C2: `claude-code` only until widened). Effort comes with it.
//
// SHADOW PICKS NOTHING. In shadow the resolver writes down the model it would pick and answers nothing, so `"auto"` is an
// omitted model, as it is with the plugin off. Only `enforce` with `enforce.orchestrateAuto` hands the choice back.
//
// NO PROMPT TEXT IS STORED. The record carries the model, the effort, the price and how many changes the script declared.
//
// FAIL OPEN. No board, no option, a throw: no answer, and the runtime uses its default leaf model.
//
// EVERY OWNED SITE (2026-10-03). The same pricing answers the places that used to name a fixed model: a leaf with no
// model, a sub-agent spawned with no model, the Claude roles of a round-table (`ModelChoiceSite`). `orchestrate-auto`
// acts under `enforce.orchestrateAuto` as before; the rest act under `enforce.ownModelChoices`. Each caller keeps its
// fixed model as the fallback, so an empty answer changes nothing.
//
// NEVER THE RESERVED MODEL (2026-12-04). A helper that names no model builds what a dearer one designed: see architect.ts.
import {
  codeRuleOn,
  isCodeWork,
  QUOTA_SHARE_KIND,
  quotaShareOn,
  codeKeys,
} from "../../../src/shared/thalamus-code-rule.js";
import { isManualOnlyThalamusModel } from "../../../src/shared/thalamus-frontier.js";
import { formatShare, rankByShare } from "../../../src/shared/thalamus-quota-share.js";
import { THALAMUS_FIXED_EFFORT } from "../../../src/shared/thalamus-role-routing.js";
import {
  formatSupplyPace,
  knownPace,
  modelCoolingKey,
} from "../../../src/shared/thalamus-supply.js";
import { builderBoard, type StopModel } from "./architect.js";
import type { ThalamusConfig } from "./config.js";
import type { PlanRequest, Scheduler } from "./scheduler.js";
import type { FreshPointRow } from "./store.js";

/** Expected answer size of a leaf unit with no estimate of its own; the script does not declare one. */
export const LEAF_EXPECTED_OUT_TOKENS = 1500;
/** What every spawn adds to the prompt: the persona, the tools, the moral code. A coarse allowance. */
export const LEAF_PROMPT_OVERHEAD_TOKENS = 500;

export type LeafResolverDeps = {
  cfg: () => ThalamusConfig;
  board: (nowMs: number) => ThalamusBoardLike | undefined;
  /** The scheduler's pricing of one unit (its `priceUnit`). */
  priceUnit: Scheduler["priceUnit"];
  now: () => number;
  /** The owner's model at a dial stop; absent = no workhorse to start from (the reserved model stays out all the same). */
  stopModel?: StopModel;
  record: (row: Omit<FreshPointRow, "ts" | "mode">) => void;
  onError?: (err: unknown) => void;
  /** Which runtime a GPT pick runs on (`resolveGptRuntime` of the live gateway config); absent = embedded. */
  gptRuntime?: () => GptRuntime;
};

/** Whether a pick for this site is handed back, or only written down. */
export function leafActsFor(cfg: ThalamusConfig, site: ModelChoiceSite): boolean {
  if (cfg.mode !== "enforce") return false;
  return site === "orchestrate-auto" ? cfg.enforce.orchestrateAuto : cfg.enforce.ownModelChoices;
}

/** Weakest first. Core has the same list, but does not publish it to plugins. */
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** The effort the peer runs at: the one priced, else the peer's own next rung down (its lowest when none is lower). */
function peerEffort(
  effort: string | undefined,
  rungs: ThalamusBoardLike["rungs"],
): string | undefined {
  if (!effort) return effort;
  const own = rungs
    .map((r) => EFFORTS.indexOf(r.effort ?? ""))
    .filter((level) => level >= 0)
    .toSorted((a, b) => a - b);
  const level = own.findLast((l) => l <= EFFORTS.indexOf(effort)) ?? own[0];
  return level === undefined ? undefined : EFFORTS[level];
}

/**
 * GPT FIRST for workers (2026-12-08 18:27, the owner asked Thalamus to prefer GPT over Claude). The pick is made among
 * the allowed providers as before; then a pick whose peer sits on the first seat (Opus to Sol, Sonnet to Terra) runs
 * on the peer, at the same effort when the peer has it, when that seat is on the board, not spent and not cooling.
 * Otherwise the pick stands: that is the fallback. Pure.
 */
export function peerFirstLeaf(
  key: string,
  effort: string | undefined,
  full: ThalamusBoardLike,
  first: string | undefined,
): { key: string; effort: string | undefined; from: string } | undefined {
  if (!first) return undefined;
  const peer = peerOf(key);
  if (!peer || supplyOfKey(peer) !== first || supplyOfKey(key) === first) return undefined;
  // Like the pace rule below: no helper is moved onto a reserved or manual-only model.
  if (isReservedKey(peer) || isManualOnlyThalamusModel(peer)) return undefined;
  const seat = full.supplies.get(supplyOfKey(peer));
  if (seat?.spent || full.cooling?.has(supplyOfKey(peer))) return undefined;
  const rungs = full.rungs.filter((r) => r.key === peer);
  if (rungs.length === 0) return undefined;
  return { key: peer, effort: peerEffort(effort, rungs), from: key };
}

/**
 * PACE PEER (2026-12-13 13:39, the owner extended the cron pace rule to workers). A priced leaf may run on its peer,
 * the model of the same tier on the other subscription (`THALAMUS_PEERS`, the cron band in miniature), when the peer's
 * supply is further behind its even pace before reset. Never a reserved or manual-only peer (Fable, Astra), never a
 * seat that is spent, cooling or without a known pace. The pace line is returned either way, for the feed. Pure.
 * (Astra reaches a turn as the read-only sparring helper instead: src/shared/thalamus-advisor.ts, 2026-12-18.)
 */
export function pacePeerLeaf(
  key: string,
  effort: string | undefined,
  full: ThalamusBoardLike,
): { swap?: { key: string; effort: string | undefined; from: string }; pace?: string } {
  const peer = peerOf(key);
  if (!peer || isReservedKey(peer) || isManualOnlyThalamusModel(peer)) return {};
  const own = supplyOfKey(key);
  const other = supplyOfKey(peer);
  if (own === other) return {};
  const pace = formatSupplyPace([own, other], full.supplies);
  const ownPace = knownPace(full.supplies.get(own));
  const otherPace = knownPace(full.supplies.get(other));
  const seat = full.supplies.get(other);
  const rungs = full.rungs.filter((r) => r.key === peer);
  if (
    ownPace === undefined ||
    otherPace === undefined ||
    seat?.spent ||
    full.cooling?.has(other) ||
    rungs.length === 0 ||
    otherPace >= ownPace
  ) {
    return { pace };
  }
  return { swap: { key: peer, effort: peerEffort(effort, rungs), from: key }, pace };
}

export function createLeafResolver(
  d: LeafResolverDeps,
): LeafModelResolver & { picks: () => number } {
  let n = 0;
  let picks = 0;
  return {
    picks: () => picks,
    owns(site: ModelChoiceSite): boolean {
      try {
        return leafActsFor(d.cfg(), site);
      } catch {
        return false;
      }
    },
    resolve(req: LeafModelRequest): LeafModelChoice | undefined {
      try {
        const cfg = d.cfg();
        const site = req.site ?? "orchestrate-auto";
        if (cfg.mode === "off") return undefined;
        const nowMs = d.now();
        const full = d.board(nowMs);
        if (!full) return undefined;
        const outlooks = full.outlooks ?? new Map();
        // CODE RUNS ON OPUS OR ASTRA (2026-12-21, owner order): a code unit (by its words or the code files it
        // declares it writes) goes through the quota share between the two before any pricing, in shadow too. Whether
        // the pick can really run is the spawn's check: it shares again on the live gates, or refuses with a wait text.
        if (
          site !== "round-table" &&
          codeRuleOn() &&
          isCodeWork(req.prompt, { writes: req.writes })
        ) {
          const id = `leaf:${nowMs}:${++n}`;
          const rows = full.roleRungs?.("worker", req) ?? full.rungs;
          const candidates = codeKeys().flatMap((key) => {
            const row = rows.find((r) => r.key === key);
            const supply = supplyOfKey(key);
            const model = modelCoolingKey(key);
            if (
              !row ||
              ("extraUsage" in row && row.extraUsage) ||
              full.cooling?.has(supply) ||
              (model && full.cooling?.has(model as typeof supply)) ||
              (!full.roleRungs && full.supplies.get(supply)?.spent) ||
              (req.reserve !== false && reserveBlocks(key, req.role ?? "worker", nowMs))
            )
              return [];
            return [{ key }];
          });
          const task = taskRoute("worker", req.prompt, { code: true });
          const ranked = rankByShare({
            candidates,
            promptText: req.prompt,
            leadKey: task?.lead ?? roleLead("worker"),
            outlooks,
          });
          const key = ranked[0]?.candidate.key;
          if (!key) {
            d.record({
              id,
              runId: id,
              kind: "leaf",
              acted: false,
              reason: "no-option",
              detail: { site, label: req.label, rule: QUOTA_SHARE_KIND },
            });
            return undefined;
          }
          const thinking = THALAMUS_FIXED_EFFORT[key] ?? req.thinking;
          const reason = `code share: ${formatShare(ranked, outlooks, nowMs)}`;
          d.record({
            id,
            runId: id,
            kind: "leaf",
            acted: true,
            reason: "picked",
            model: key,
            detail: {
              site,
              label: req.label,
              rule: QUOTA_SHARE_KIND,
              ...(req.role ? { role: req.role } : {}),
            },
          });
          console.log(
            `[thalamus-auto] leaf site=${site} label=${req.label ?? "(none)"} chose=${key}` +
              ` effort=${thinking ?? "(none)"} acted switch=${QUOTA_SHARE_KIND}${task ? " taskCost=code" : ""} ${reason}`,
          );
          picks += 1;
          return {
            model: toGptRuntimeKey(key, d.gptRuntime?.() ?? "embedded"),
            ...(thinking ? { thinking } : {}),
            reason,
          };
        }
        if (req.role && site !== "round-table") {
          const role = req.role;
          const id = `leaf:${nowMs}:${++n}`;
          const estIn = approxTokens(req.prompt) + LEAF_PROMPT_OVERHEAD_TOKENS;
          // The live board already admits only locally included/verified billing routes.
          // Role placement uses the two subscription seats, never second-opinion rungs.
          const task = taskRoute(role, req.prompt, req);
          const roleRows = full.roleRungs?.(role, req);
          let roleHeld = false;
          const offered = (roleRows ?? full.rungs).flatMap((r) => {
            // The role's own pair is let through: Astra is reserved for the dial, not for the pair the owner gave it
            // (2026-12-21). Without this a worker got NO model while Claude cooled down (gc-latent-b2 LATER item 1).
            if (
              !/^(claude-code|openai-codex|codex)\//.test(r.key) ||
              (!roleRows && isReservedKey(r.key))
            ) {
              return [];
            }
            const supply = supplyOfKey(r.key);
            const seat = full.supplies.get(supply);
            const window = full.contextWindowFor(r.key);
            const cooledModel = modelCoolingKey(r.key);
            const reserved = req.reserve !== false && Boolean(reserveBlocks(r.key, role, nowMs));
            if (reserved) roleHeld = true;
            if (
              (!roleRows && seat?.spent) ||
              // Five-hour reserve (2026-12-24): the spawn plan refuses a held Claude, so it is never offered here.
              reserved ||
              full.cooling?.has(supply) ||
              (cooledModel && full.cooling?.has(cooledModel as typeof supply)) ||
              (window !== undefined && estIn + LEAF_EXPECTED_OUT_TOKENS > window)
            )
              return [];
            return [
              {
                key: r.key,
                effort: r.effort,
                headroom:
                  "headroom" in r && typeof r.headroom === "number" ? r.headroom : undefined,
                ...("extraUsage" in r && r.extraUsage === true ? { extraUsage: true } : {}),
              },
            ];
          });
          // Paid credit after every plan with room: none while the reserve holds a plan (2026-12-25).
          const candidates = roleHeld || task ? offered.filter((c) => !c.extraUsage) : offered;
          // QUOTA SHARE (2026-12-21): strength, room in every window and time to reset, with Astra's head start.
          const leadKey = task?.lead ?? roleLead(role);
          const ranked = rankRoleRoutes({
            role,
            promptText: req.prompt,
            candidates,
            ...(task ? { pair: task.pair } : {}),
            ...(leadKey ? { preferredKey: leadKey } : {}),
            ...(quotaShareOn() ? { share: { outlooks } } : {}),
          });
          const [pick] = ranked;
          const acts = Boolean(pick) && leafActsFor(cfg, site);
          const shareLine = formatShare(
            rankByShare({
              candidates: ranked,
              promptText: req.prompt,
              ...(leadKey ? { leadKey } : {}),
              outlooks,
            }),
            outlooks,
            nowMs,
          );
          const reason = pick ? `${role} share: ${shareLine}` : undefined;
          d.record({
            id,
            runId: id,
            kind: "leaf",
            acted: acts,
            reason: !pick ? "no-option" : acts ? "picked" : "would-pick",
            ...(pick ? { model: pick.key } : {}),
            detail: { site, role, label: req.label, effort: pick?.effort, share: shareLine },
          });
          if (pick) {
            console.log(
              `[thalamus-auto] spawn site=${site} role=${role} label=${req.label ?? "(none)"}` +
                ` chose=${pick.key} effort=${pick.effort ?? "(none)"} ${acts ? "acted" : "shadow"}` +
                ` switch=${QUOTA_SHARE_KIND}${task ? ` taskCost=${task.kind}` : ""} ${shareLine}`,
            );
          }
          if (!pick || !acts) return undefined;
          picks += 1;
          return {
            model: toGptRuntimeKey(pick.key, d.gptRuntime?.() ?? "embedded"),
            ...(pick.effort ? { thinking: pick.effort } : {}),
            ...(reason ? { reason } : {}),
          };
        }
        const allowed = new Set(cfg.orchestrate.allowedLeafProviders);
        // The rungs this leaf may run on: the allowed providers, and no Claude the five-hour reserve holds (a running
        // child's re-pick, `reserve: false`, is not held). The pick is priced on them; its peer must be among them.
        const open: ThalamusBoardLike = {
          ...full,
          rungs: full.rungs.filter(
            (r) =>
              allowed.has(r.key.slice(0, Math.max(0, r.key.indexOf("/")))) &&
              (req.reserve === false || !reserveBlocks(r.key, req.role ?? "worker", nowMs)),
          ),
        };
        const board = builderBoard(open, site, d.stopModel ?? (() => undefined));
        const id = `leaf:${nowMs}:${++n}`;
        const unit: Unit = {
          id,
          task: "",
          kind: "work",
          inputs: [],
          outputs: [],
          writes: req.writes ?? [],
          estIn: Math.max(1, approxTokens(req.prompt) + LEAF_PROMPT_OVERHEAD_TOKENS),
          estOut: LEAF_EXPECTED_OUT_TOKENS,
          model: "auto",
          urgency: "today",
          private: false,
        };
        const plan: PlanRequest = {
          id,
          units: [unit],
          task: { kind: classifyTaskDomain(req.prompt), urgency: "today", shape: "answer" },
        };
        const dec = d.priceUnit(
          plan,
          unit,
          { nowMs, ledger: new Map(), conversationKey: id, slackSec: 0, index: 0 },
          board,
        );
        const acts = leafActsFor(cfg, site);
        if (!dec) {
          d.record({
            id,
            runId: id,
            kind: "leaf",
            acted: false,
            reason: "no-option",
            detail: { label: req.label, site },
          });
          return undefined;
        }
        // PACE by default (2026-12-13): the priced pick or its peer, whichever supply is further behind its pace. An
        // explicit OPENCLAW_THALAMUS_PEER_FIRST=openai|anthropic still puts that seat first, as on 2026-12-08. The peer
        // too must be of an allowed provider: the list is the owner's word on what may be billed.
        const peerEnv = process.env.OPENCLAW_THALAMUS_PEER_FIRST;
        const fixedFirst =
          peerEnv === "openai" || peerEnv === "anthropic" ? resolvePeerFirst(peerEnv) : undefined;
        const paced = fixedFirst
          ? undefined
          : pacePeerLeaf(dec.chosen.rung.key, dec.chosen.rung.effort, open);
        const swap = fixedFirst
          ? peerFirstLeaf(dec.chosen.rung.key, dec.chosen.rung.effort, open, fixedFirst)
          : paced?.swap;
        const key = swap?.key ?? dec.chosen.rung.key;
        const effort = swap ? swap.effort : dec.chosen.rung.effort;
        // The price of what runs. A peer that was not priced has none: the first pick's price is not its own.
        const price = swap
          ? dec.options?.find((o) => o.rung.key === key && o.rung.effort === effort)?.price
          : dec.chosen.price;
        const paceLine = paced?.pace ? `pace: ${paced.pace}` : undefined;
        const reason = paceLine
          ? `${paceLine} → ${key}${effort ? `@${effort}` : ""}${swap ? ` (peer of ${swap.from})` : ""}`
          : undefined;
        if (paceLine) {
          console.log(
            `[thalamus-auto] leaf site=${site} label=${req.label ?? "(none)"} priced=${dec.chosen.rung.key}` +
              ` chose=${key} effort=${effort ?? "(none)"} ${acts ? "acted" : "shadow"} paced ${paceLine}`,
          );
        }
        d.record({
          id,
          runId: id,
          kind: "leaf",
          acted: acts,
          reason: acts ? "picked" : "would-pick",
          model: key,
          detail: {
            effort,
            ...(price !== undefined ? { price } : {}),
            site,
            ...(swap ? { peerOf: swap.from } : {}),
            ...(paceLine ? { pace: paceLine } : {}),
            ...(req.label ? { label: req.label } : {}),
            declaredWrites: (req.writes ?? []).length,
            declaredReads: (req.reads ?? []).length,
            ...(req.thinking ? { scriptEffort: req.thinking } : {}),
          },
        });
        if (!acts) return undefined;
        picks += 1;
        // OFFLOAD v2 (2026-12-08): the record keeps the board's key; the leaf runs a GPT pick as `codex/<id>` (the
        // codex app-server unit, out of the gateway) when the unit is configured and OPENCLAW_GPT_RUNTIME allows it.
        return {
          model: toGptRuntimeKey(key, d.gptRuntime?.() ?? "embedded"),
          ...(effort ? { thinking: effort } : {}),
          ...(reason ? { reason } : {}),
        };
      } catch (err) {
        d.onError?.(err);
        return undefined;
      }
    },
  };
}
