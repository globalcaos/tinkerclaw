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
import { isManualOnlyThalamusModel } from "../../../src/shared/thalamus-frontier.js";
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
  const seat = full.supplies.get(supplyOfKey(peer));
  if (seat?.spent || full.cooling?.has(supplyOfKey(peer))) return undefined;
  const rungs = full.rungs.filter((r) => r.key === peer);
  if (rungs.length === 0) return undefined;
  const same = rungs.find((r) => r.effort === effort);
  return { key: peer, effort: same ? same.effort : effort, from: key };
}

/**
 * PACE PEER (2026-12-13 13:39, the owner extended the cron pace rule to workers). A priced leaf may run on its peer,
 * the model of the same tier on the other subscription (`THALAMUS_PEERS`, the cron band in miniature), when the peer's
 * supply is further behind its even pace before reset. Never a reserved or manual-only peer (Fable, Astra), never a
 * seat that is spent, cooling or without a known pace. The pace line is returned either way, for the feed. Pure.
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
  const same = rungs.find((r) => r.effort === effort);
  return { swap: { key: peer, effort: same ? same.effort : effort, from: key }, pace };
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
        if (req.role && site !== "round-table") {
          const role = req.role;
          const id = `leaf:${nowMs}:${++n}`;
          const estIn = approxTokens(req.prompt) + LEAF_PROMPT_OVERHEAD_TOKENS;
          // The live board already admits only locally included/verified billing routes.
          // Role placement uses the two subscription seats, never second-opinion rungs.
          const roleRows = full.roleRungs?.(role);
          const candidates = (roleRows ?? full.rungs).flatMap((r) => {
            if (!/^(claude-code|openai-codex|codex)\//.test(r.key) || isReservedKey(r.key)) {
              return [];
            }
            const supply = supplyOfKey(r.key);
            const seat = full.supplies.get(supply);
            const window = full.contextWindowFor(r.key);
            const cooledModel = modelCoolingKey(r.key);
            if (
              (!roleRows && seat?.spent) ||
              full.cooling?.has(supply) ||
              (cooledModel && full.cooling?.has(cooledModel as typeof supply)) ||
              (window !== undefined && estIn + LEAF_EXPECTED_OUT_TOKENS > window)
            )
              return [];
            const pace = knownPace(seat);
            return [
              {
                key: r.key,
                effort: r.effort,
                headroom:
                  "headroom" in r && typeof r.headroom === "number" ? r.headroom : undefined,
                ...(pace !== undefined ? { pace } : {}),
              },
            ];
          });
          // A spawned worker chooses inside its pair by pace (2026-12-13), like a ticket chat.
          const ranked = rankRoleRoutes({ role, promptText: req.prompt, candidates, paced: true });
          const [pick] = ranked;
          const acts = Boolean(pick) && leafActsFor(cfg, site);
          const paceIds = [...new Set(ranked.map((c) => supplyOfKey(c.key)))];
          const paceLine = `pace: ${formatSupplyPace(paceIds, full.supplies)}`;
          const paceUsed = ranked.every((c) => c.pace !== undefined);
          const reason = pick
            ? `${paceUsed ? paceLine : `pace unknown (${paceLine.slice(6)}), strength + room`} → ` +
              `${pick.key}${pick.effort ? `@${pick.effort}` : ""} (spawned ${role} pair)`
            : undefined;
          d.record({
            id,
            runId: id,
            kind: "leaf",
            acted: acts,
            reason: !pick ? "no-option" : acts ? "picked" : "would-pick",
            ...(pick ? { model: pick.key } : {}),
            detail: { site, role, label: req.label, effort: pick?.effort, pace: paceLine },
          });
          if (pick) {
            console.log(
              `[thalamus-auto] spawn site=${site} role=${role} label=${req.label ?? "(none)"}` +
                ` chose=${pick.key} effort=${pick.effort ?? "(none)"} ${acts ? "acted" : "shadow"}` +
                ` ${paceUsed ? "paced" : "pace-unknown"} ${paceLine}`,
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
        const board: ThalamusBoardLike = builderBoard(
          {
            ...full,
            rungs: full.rungs.filter((r) =>
              allowed.has(r.key.slice(0, Math.max(0, r.key.indexOf("/")))),
            ),
          },
          site,
          d.stopModel ?? (() => undefined),
        );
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
        // explicit OPENCLAW_THALAMUS_PEER_FIRST=openai|anthropic still puts that seat first, as on 2026-12-08.
        const peerEnv = process.env.OPENCLAW_THALAMUS_PEER_FIRST;
        const fixedFirst =
          peerEnv === "openai" || peerEnv === "anthropic" ? resolvePeerFirst(peerEnv) : undefined;
        const paced = fixedFirst
          ? undefined
          : pacePeerLeaf(dec.chosen.rung.key, dec.chosen.rung.effort, full);
        const swap = fixedFirst
          ? peerFirstLeaf(dec.chosen.rung.key, dec.chosen.rung.effort, full, fixedFirst)
          : paced?.swap;
        const key = swap?.key ?? dec.chosen.rung.key;
        const effort = swap ? swap.effort : dec.chosen.rung.effort;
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
            price: dec.chosen.price,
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
