/**
 * FORK: prefrontal/index — Plugin entry point for the Prefrontal real-time agent topology tracker
 *
 * Registers the Prefrontal plugin with the OpenClaw plugin API, wiring up hooks
 * for subagent spawn/end, LLM input/output, tool calls, and agent completion to
 * build a live topology graph of all running agents and the main session.
 * Enriches subagent nodes by polling the gateway session store on a timer, detects
 * stale/stuck agents, and broadcasts markdown status updates to the Tinker UI via
 * `agent` lifecycle events through the ChatEmitter. Persists topology state across
 * gateway restarts. Exposes `prefrontal.topology`, `prefrontal.status`, `prefrontal.tree`,
 * and `prefrontal.config` gateway methods for external queries. Serves the call tree
 * at `GET /api/prefrontal/tree` via the HTTP handler. Checks for crash recovery state
 * on startup and clears it after reading. Heartbeat sessions are filtered out at
 * every hook.
 *
 * Wired in by: OpenClaw plugin system via `plugins.entries.tinkerclaw-prefrontal` in openclaw.json
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type {
  PluginHookSubagentSpawnedEvent,
  PluginHookSubagentEndedEvent,
  PluginHookSubagentContext,
  PluginHookGatewayStartEvent,
  PluginHookGatewayStopEvent,
  PluginHookGatewayContext,
  PluginHookLlmInputEvent,
  PluginHookLlmOutputEvent,
  PluginHookAgentEndEvent,
  PluginHookAgentContext,
  PluginHookBeforeToolCallEvent,
  PluginHookAfterToolCallEvent,
  PluginHookToolContext,
} from "./hook-types.js";
import { latestRoutes, type RouteRow } from "./orca-routes.js";
// FORK 2026-07-25: `prefrontal.status` reports the REAL fan-out cap to the Models
// panel's routing card — import it rather than re-deriving min(16, cores-2) here.
import { concurrencyCap } from "./orchestration-runtime.js";

// Try to load session utils from fork source (available in tinkerclaw fork).
// Falls back gracefully on vanilla OpenClaw — topology enrichment is skipped.
// oxlint-disable-next-line typescript-eslint/no-explicit-any
let _sessionStoreLoader: ((cfg: any) => any) | null = null;
let _sessionStoreChecked = false;

// oxlint-disable-next-line typescript-eslint/no-explicit-any
function getSessionStoreLoader(): ((cfg: any) => any) | null {
  if (_sessionStoreChecked) {
    return _sessionStoreLoader;
  }
  _sessionStoreChecked = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("../../src/gateway/session-utils.js");
    _sessionStoreLoader = mod.loadCombinedSessionStoreForGateway ?? null;
  } catch {
    _sessionStoreLoader = null;
  }
  return _sessionStoreLoader;
}
import {
  isSlashCommandPrompt,
  ownerWords,
  stripPromptEnvelope,
} from "openclaw/plugin-sdk/fork-prompt-envelope";
import { makeFitnessLookup } from "openclaw/plugin-sdk/fork-recipe-engine";
import { recommendable, taskText } from "openclaw/plugin-sdk/fork-thalamus";
import { callGateway } from "openclaw/plugin-sdk/testing";
import {
  loadAntiGoldplatingPrompt,
  shouldInjectAntiGoldplating,
  DEFAULT_ANTI_GOLDPLATING_CONFIG,
} from "./anti-goldplating.js";
import { ChatEmitter } from "./chat-emitter.js";
import { getCorfDebatePrompt, shouldTriggerCorf } from "./corf-trigger.js";
import { createDenialTracker } from "./denial-tracking.js";
import { buildEffortGuidance } from "./effort-router.js";
import { createExplorationGate, DEFAULT_EXPLORATION_GATE_CONFIG } from "./exploration-gate.js";
import { createFaarTracker, classifyTask, type TaskCategory } from "./faar-tracker.js";
import { resolveFeatureFlags, isEnabled } from "./feature-flags.js";
import { getForcingQuestionsPrompt, shouldInjectForcingQuestions } from "./forcing-questions.js";
import { createPermissionHooks } from "./permission-hooks.js";
import { saveState, loadState } from "./persistence.js";
import { createPlanRpcs } from "./plan-rpcs.js";
import { PlanStore } from "./plan-store.js";
import { createPrefrontalHttpHandler } from "./prefrontal-http.js";
import { createPrefrontalMonitor } from "./prefrontal-monitor.js";
import type { ActiveMainSession, SubagentRunInfo } from "./prefrontal-monitor.js";
import { readRecoveryState, clearRecoveryState } from "./prefrontal-recovery.js";
import { resolvePrefrontalConfig, type PrefrontalTreeResponse } from "./prefrontal-types.js";
import {
  createMarketplace,
  makeRatingLookup,
  type MarketplaceFetch,
  type MarketplaceMeta,
} from "./recipe-marketplace.js";
import { loadRecipeIndex, recipeIndexExtraDirs, seedPlanFromPrompt } from "./recipe-matcher.js";
import { createRecipeRpcs } from "./recipe-rpcs.js";
import { resolveOwnRecipesDir } from "./recipe-runner.js";
import { RecipeStore } from "./recipe-store.js";
import { type EmbedFn } from "./semantic-matcher.js";
import { registerSideRunOwnerTurns } from "./side-run-owner-turns.js";
import { slaveContractFor } from "./slave-contract.js";
import { pruneTerminalRuns } from "./subagent-run-prune.js";
import { TopologyStore } from "./topology.js";

const PLUGIN_ID = "tinkerclaw-prefrontal";

// FORK 2026-07-25: the ORCA routing policy. Resolved from THIS module's location so
// the UI never hardcodes a host path; the panel's footer link opens it in the system viewer.
//
// FIX 2026-07-27 (the final link did not open the foundation md): the link was dead
// from the day it shipped. `import.meta.url` points into the BUILT plugin
// (dist/extensions/tinkerclaw-prefrontal/) and the build copies openclaw.plugin.json but NOT
// .md assets, so this named a file that has never existed. config.openExternalFile does not
// stat before spawning xdg-open, so the click answered ok:true and opened nothing — a silent
// failure with a success flash. Resolve it the way resolveOwnRecipesDir() already resolves this
// plugin's other .md assets (walk up out of dist/ into the source tree), and hand back
// undefined when nothing is found so the panel hides the link rather than rendering a dead one.
function resolvePolicyPath(startDir: string): string | undefined {
  const colocated = join(startDir, "orca-policy.md");
  if (existsSync(colocated)) {
    return colocated;
  }
  const MAX_LEVELS = 8;
  let dir = startDir;
  for (let i = 0; i < MAX_LEVELS; i++) {
    const candidate = join(dir, "extensions", PLUGIN_ID, "orca-policy.md");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break; // reached filesystem root
    }
    dir = parent;
  }
  return undefined;
}

const POLICY_PATH = resolvePolicyPath(dirname(fileURLToPath(import.meta.url)));

// Module-level singletons — shared across all register() calls.
// The gateway loads this plugin multiple times (gateway + per-agent),
// but hooks and gateway methods must operate on the SAME state.
let sharedMonitor: ReturnType<typeof createPrefrontalMonitor> | null = null;
const sharedMonitorConfig = resolvePrefrontalConfig({});
let sharedFaarTracker: ReturnType<typeof createFaarTracker> | null = null;
const sharedTopology = new TopologyStore();
const sharedSubagentRuns = new Map<string, SubagentRunInfo>();
const sharedLastEventTimestamps = new Map<string, number>();
/** The run id of the heartbeat a session is in: tool hooks carry the run but not its trigger. */
const sharedHeartbeatRuns = new Map<string, string>();
// FORK 2026-12-22: agents that ended and left the tree, by session key, newest last. One that is given new work starts
// it without a new spawn, and comes back from here.
const sharedEndedRuns = new Map<string, SubagentRunInfo>();
const MAX_ENDED_RUNS = 200;

/** A chat's turn that is running, or ended a moment ago: the tree's root while no subagent is tracked. */
type ActiveTurn = ActiveMainSession & {
  runId?: string;
  clearTimer?: ReturnType<typeof setTimeout>;
};
// FORK 2026-12-22: one entry per chat, newest last. With a single marker the end of one chat, or of a subagent, hid
// another chat that was still running.
const sharedActiveTurns = new Map<string, ActiveTurn>();
/** A run that crashed never reports its end; without a sign of life for this long its turn is given up. */
const LOST_TURN_MS = 60 * 60_000;
/**
 * Whether the tree's root follows this turn: a subagent, a cron job in its own session, or a run a webhook started (it
 * runs through the cron executor, trigger "cron", in a `hook:` session) works beside a chat, not in its place. A cron
 * job that runs in a chat's session is that chat working.
 */
const isChatTurn = (sessionKey: string, trigger?: string): boolean =>
  !sessionKey.includes(":subagent:") && !(trigger === "cron" && /:(cron|hook):/.test(sessionKey));

// FORK 2026-12-22: the polls, or the timeout that will start them: one set per process. A stop reaches one registration
// only, so the polls of the others ran on, beside those of the next start.
let sharedTimers: Array<ReturnType<typeof setTimeout>> = [];
function stopTimers(): void {
  for (const timer of sharedTimers) {
    clearTimeout(timer);
  }
  sharedTimers = [];
}

// FORK 2026-10-06 (Broca retrieval v2, phase E): the matcher hook's ranking helpers load on first use. A failure to load the SDK
// module (or the thalamus half of it) leaves the hook as it was: the old gate and no advice.
type AdviceModule = typeof import("./recipe-advice.js");
let adviceModule: Promise<AdviceModule | undefined> | undefined;
const loadAdvice = (): Promise<AdviceModule | undefined> =>
  (adviceModule ??= import("./recipe-advice.js").catch(() => undefined));

// FORK 2026-10-29: the client half of the J13 semantic recipe lane behind
// PREFRONTAL_SEMANTIC_MATCH_ENABLED (TINKER_UI_DESIGN_BIBLE/embedder-fit.md). The gateway's
// fork.prefrontal.embed embeds only the prompt: it keeps the recipe vectors in a cache it fills
// once in the background, and it retires the lane through a trial that counts rescues (#25). This
// half reports the rescues it saw since its previous request, waits for the per-turn budget the
// gateway derived plus a round-trip allowance, and turns every answer without vectors into an
// error, so the matcher records that state and stays lexical for the turn. The state sits on a
// globalThis slot because the gateway runs register() several times per process.

/**
 * The per-turn budget before the gateway has derived one: EMBED_CEILINGS.laneBudgetMs in core
 * (1,000 ms), restated because an extension cannot import core; the gateway clamps every budget
 * it receives to that ceiling. Objective: the first weak-lexical turn after a start waits at most
 * 1 s for its prompt embed. Each answer's budgetMs, min(1,000 ms, 2 x the endpoint's measured
 * query p95), replaces it; an unanswered call restores it. Changes with that ceiling.
 */
const SEMANTIC_LANE_OPENING_BUDGET_MS = 1_000;

/**
 * Time allowed for the round trip around the embed: a call times out at the per-turn budget
 * plus this. Objective: an answer the gateway gives within its budget is never dropped for its
 * transport (a new loopback WebSocket and its handshake, config and provider resolution, about
 * 100 vectors of JSON), however small the budget, while a turn still waits at most budget + 1 s,
 * so at most 2 s. Derived from: the lane ceiling, since the round trip is not measured yet.
 * Break-even: below the real round trip, answers the gateway already counted as invocations are
 * dropped, which pushes the trial toward retiring a lane that works. Changes once the round trip
 * is measured (then its p95).
 */
const SEMANTIC_LANE_ROUND_TRIP_MS = 1_000;

const SEMANTIC_LANE_SLOT = Symbol.for("openclaw.prefrontalSemanticLane.v1");

type SemanticLaneClient = {
  /** The per-turn budget the gateway returned last, or the opening one. */
  budgetMs: number;
  /** Rescues seen since the previous request; the next request reports them to the trial. */
  pendingRecovered: number;
  /** The state logged last: one line per change, never one per turn. */
  state: string;
};

/** fork.prefrontal.embed's answer; every field is checked before use. */
type PrefrontalEmbedReply = {
  embeddings?: unknown;
  budgetMs?: unknown;
  warming?: unknown;
  missing?: unknown;
  armed?: unknown;
  reason?: unknown;
  degraded?: unknown;
  error?: unknown;
};

type SemanticLaneLog = { info?: (message: string) => void };

function semanticLaneClient(): SemanticLaneClient {
  const slot = globalThis as Record<PropertyKey, unknown>;
  let lane = slot[SEMANTIC_LANE_SLOT] as SemanticLaneClient | undefined;
  if (!lane) {
    lane = { budgetMs: SEMANTIC_LANE_OPENING_BUDGET_MS, pendingRecovered: 0, state: "" };
    slot[SEMANTIC_LANE_SLOT] = lane;
  }
  return lane;
}

function noteSemanticLaneState(log: SemanticLaneLog, state: string, detail: string): void {
  const lane = semanticLaneClient();
  if (lane.state === state) {
    return;
  }
  const from = lane.state || "start";
  lane.state = state;
  log.info?.(`[semantic-matcher] lane ${from} -> ${state} (${detail})`);
}

/**
 * The embed seam behind PREFRONTAL_SEMANTIC_MATCH_ENABLED: [prompt, ...recipe texts] in, one
 * vector per text out, or an Error naming the lane's state (warming, not armed, degraded, error,
 * unanswered), which the matcher records before it stays lexical.
 */
async function embedThroughPrefrontalRpc(
  texts: string[],
  log: SemanticLaneLog,
): Promise<number[][]> {
  const lane = semanticLaneClient();
  const budgetMs = lane.budgetMs;
  const prevRecovered = lane.pendingRecovered;
  // The gateway counts them when the request arrives.
  lane.pendingRecovered = 0;
  let reply: PrefrontalEmbedReply;
  try {
    const answer = await callGateway<PrefrontalEmbedReply>({
      method: "fork.prefrontal.embed",
      params: { texts, budgetMs, prevRecovered },
      timeoutMs: budgetMs + SEMANTIC_LANE_ROUND_TRIP_MS,
    });
    reply = answer && typeof answer === "object" ? answer : {};
  } catch (err) {
    // The request may never have arrived, so the next one reports its rescues again. Twice does no
    // harm; a trial that heard of none switches the lane off.
    lane.pendingRecovered += prevRecovered;
    // An unanswered call carries no new budget, so the next call opens with the first one
    // again, which also gives it the longest timeout.
    lane.budgetMs = SEMANTIC_LANE_OPENING_BUDGET_MS;
    const detail = (err instanceof Error ? err.message : String(err)).split("\n")[0];
    noteSemanticLaneState(log, "unanswered", detail);
    throw new Error(`semantic lane unanswered: ${detail}`, { cause: err });
  }
  const {
    budgetMs: nextBudgetMs,
    warming,
    missing,
    armed,
    reason,
    degraded,
    error: failure,
  } = reply;
  if (typeof nextBudgetMs === "number" && Number.isFinite(nextBudgetMs) && nextBudgetMs > 0) {
    lane.budgetMs = nextBudgetMs;
  }
  if (warming === true) {
    const count = typeof missing === "number" ? missing : "some";
    noteSemanticLaneState(log, "warming", `${count} recipe vectors filling in the background`);
    throw new Error(`semantic lane warming: ${count} recipe vectors missing`);
  }
  if (armed === false) {
    const why = typeof reason === "string" ? reason : "not armed";
    noteSemanticLaneState(log, `not armed: ${why.split(":")[0]}`, why);
    throw new Error(`semantic lane not armed: ${why}`);
  }
  if (typeof degraded === "string") {
    noteSemanticLaneState(log, `degraded: ${degraded}`, `no prompt vector within ${budgetMs} ms`);
    throw new Error(`semantic lane degraded: ${degraded}`);
  }
  if (typeof failure === "string") {
    lane.pendingRecovered += prevRecovered; // it may have failed before the count
    noteSemanticLaneState(log, "error", failure);
    throw new Error(`semantic lane error: ${failure}`);
  }
  const vectors = Array.isArray(reply.embeddings) ? (reply.embeddings as number[][]) : [];
  noteSemanticLaneState(
    log,
    "ready",
    `${vectors.length} vectors, per-turn budget ${lane.budgetMs} ms`,
  );
  return vectors;
}

export default function register(api: OpenClawPluginApi) {
  // FORK 2026-11-29: the side-run governor holds side runs while an owner turn is being prepared.
  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  registerSideRunOwnerTurns(api as any);
  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  const config = api.config as Record<string, any>;
  // The gateway runs at most subagents.maxConcurrent subagents at once and REFUSES a spawn once a
  // requester has maxChildrenPerAgent active children; defaults mirror src/config/agent-limits.ts
  // (8 and 5). Orchestration never asks for more than this at once. (2026-10-09)
  const orchestrationMaxInFlight = Math.min(
    Number(config?.agents?.defaults?.subagents?.maxConcurrent) || 8,
    Number(config?.agents?.defaults?.subagents?.maxChildrenPerAgent) || 5,
  );
  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  const pluginConfig = (config.plugins as any)?.entries?.[PLUGIN_ID]?.config ?? {};

  // ─── Config: merge plugin config with defaults ───
  const prefrontalConfig = resolvePrefrontalConfig(pluginConfig);

  // ─── WS5: Feature Flags ───
  const featureFlags = resolveFeatureFlags({
    ...pluginConfig.featureFlags,
    // The debate trigger has a switch of its own too; it wins, as before.
    ...(pluginConfig.corf?.enabled === undefined ? {} : { corfTrigger: pluginConfig.corf.enabled }),
  });

  // ─── P0: Exploration Gate ───
  const explorationGateConfig = {
    ...DEFAULT_EXPLORATION_GATE_CONFIG,
    ...pluginConfig.explorationGate,
  };
  explorationGateConfig.enabled = isEnabled(featureFlags, "explorationGate");
  const explorationGate = createExplorationGate(explorationGateConfig);

  // ─── P0: Anti-Gold-Plating ───
  const antiGoldplatingConfig = {
    ...DEFAULT_ANTI_GOLDPLATING_CONFIG,
    ...pluginConfig.antiGoldplating,
  };
  antiGoldplatingConfig.enabled = isEnabled(featureFlags, "antiGoldplating");

  // ─── WS6: FAAR Tracker ───
  if (!sharedFaarTracker) {
    sharedFaarTracker = createFaarTracker();
  }
  const faarTracker = sharedFaarTracker;
  /** What each chat's running turn asks for, until its outcome is recorded. */
  const turnCategories = new Map<string, TaskCategory>();

  // ─── P3: Forcing Questions ───
  const forcingQuestionsEnabled =
    isEnabled(featureFlags, "forcingQuestions") && pluginConfig.forcingQuestions?.enabled !== false;

  // ─── P3: Permission Hooks + Denial Tracking ───
  // Permission hooks execute operator-supplied scripts on every tool call.
  // That is opt-in: defining a hook is not consent to run it, so the operator
  // must also set hooks.enabled. See permission-hooks.ts for the full model.
  const hookDefs = pluginConfig.hooks?.before_tool ?? [];
  const hooksEnabled = pluginConfig.hooks?.enabled === true;
  const permissionHooks = createPermissionHooks(hookDefs, {
    enabled: hooksEnabled,
    allowedRoots: pluginConfig.hooks?.allowedRoots,
    logger: api.logger ?? { warn: console.warn },
  });
  const denialTracker = createDenialTracker({ limit: pluginConfig.hooks?.denialLimit ?? 3 });

  // Initialize shared monitor singleton on first registration; a later one (config changed) brings its settings along
  Object.assign(sharedMonitorConfig, prefrontalConfig);
  if (!sharedMonitor) {
    sharedMonitor = createPrefrontalMonitor(sharedMonitorConfig);
  }

  const pollIntervalMs = pluginConfig.pollIntervalMs ?? 5000;
  const stalenessThresholdMs = pluginConfig.stalenessThresholdMs ?? 60000;
  const chatMinMs = pluginConfig.chatMinIntervalMs ?? 30000;
  const chatMaxMs = pluginConfig.chatMaxIntervalMs ?? 180000;
  const monitorIntervalMs = prefrontalConfig.monitorIntervalMs;

  const homeDir = process.env.HOME || "/tmp";
  const persistPath = pluginConfig.persistPath
    ? String(pluginConfig.persistPath).replace("~", homeDir)
    : join(homeDir, ".openclaw", "prefrontal-state.json");

  const log = api.logger ?? { info: console.log, warn: console.warn, error: console.error };

  // ─── Topology Store (existing live graph) ───
  const topology = sharedTopology;

  // ─── Monitor (new call tree builder) ───
  const monitor = sharedMonitor!;

  // ─── HTTP Handler ───
  const httpHandler = createPrefrontalHttpHandler((sessionKey) =>
    sessionKey ? treeOfSession(sessionKey) : monitor.getTreeState(),
  );

  // Register HTTP route for /api/prefrontal/tree
  try {
    api.registerHttpRoute({
      path: "/api/prefrontal",
      auth: "gateway",
      match: "prefix",
      // oxlint-disable-next-line typescript-eslint/no-explicit-any
      handler: (req: any, res: any) => {
        if (!httpHandler(req, res)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not found" }));
        }
      },
    });
  } catch {
    log.warn?.(`[prefrontal] HTTP route registration failed`);
  }

  // ─── Subagent run tracking (shared singletons) ───
  const subagentRuns = sharedSubagentRuns;
  const lastEventTimestamps = sharedLastEventTimestamps;
  const endedRuns = sharedEndedRuns;
  const activeTurns = sharedActiveTurns;

  // ─── Chat Emitter ───
  const chatEmitter = new ChatEmitter({
    minIntervalMs: chatMinMs,
    maxIntervalMs: chatMaxMs,
    emitFn: (markdown: string) => {
      // Broadcast prefrontal update as agent event so Tinker UI can display it
      try {
        // oxlint-disable-next-line typescript-eslint/no-explicit-any
        (api as any).broadcast?.("agent", {
          stream: "lifecycle",
          data: {
            phase: "prefrontal-update",
            markdown,
            ts: Date.now(),
          },
        });
      } catch {
        log.warn?.(`[prefrontal] Failed to broadcast chat update`);
      }
    },
  });

  // ─── Hooks ───
  api.on(
    "subagent_spawned",
    (event: PluginHookSubagentSpawnedEvent, ctx: PluginHookSubagentContext) => {
      topology.addNode(event, ctx);
      const node = topology.getNode(event.childSessionKey);
      if (node) {
        chatEmitter.onSpawned(node);
      }
      log.info?.(
        `[prefrontal] Agent spawned: ${event.label || event.agentId} (${event.childSessionKey})`,
      );

      // Track in subagentRuns for monitor tree
      const run: SubagentRunInfo = {
        runId: event.runId,
        childSessionKey: event.childSessionKey,
        requesterSessionKey: ctx.requesterSessionKey ?? "",
        task: event.label || event.agentId,
        label: event.label,
        // oxlint-disable-next-line typescript-eslint/no-explicit-any
        model: (event as any).model,
        // BROCA visibility (2026-06-06): carry skill onto the run when the spawn
        // event provides it (e.g. a skill-backed recipe step), so the tree node is
        // colored. Pass-through: undefined when the event omits it (back-compat).
        // oxlint-disable-next-line typescript-eslint/no-explicit-any
        skill: (event as any).skill,
        createdAt: Date.now(),
        startedAt: Date.now(),
      };
      subagentRuns.set(event.runId, run);
      lastEventTimestamps.set(event.runId, Date.now());
      // FORK 2026-04-20: push tree to UI immediately so the new subagent row
      // shows up in the Prefrontal panel without waiting for the 120s
      // monitor tick. Subagent lifespans (170-260s) frequently overlap with
      // the interval window, so without this UIs rarely see live branches.
      rebuildAndBroadcastTree();
    },
  );

  api.on(
    "subagent_ended",
    (event: PluginHookSubagentEndedEvent, _ctx: PluginHookSubagentContext) => {
      const removed = topology.removeNode(event);
      if (removed) {
        chatEmitter.onEnded(removed, event.outcome);
        log.info?.(`[prefrontal] Agent ended: ${removed.label} (${event.outcome || "ok"})`);
      }
      denialTracker.forgetSession(event.targetSessionKey);

      // Update subagentRun record for monitor
      for (const [runId, run] of subagentRuns) {
        if (run.childSessionKey === event.targetSessionKey) {
          run.endedAt = Date.now();
          run.outcome = { status: event.outcome ?? "ok" };
          lastEventTimestamps.set(runId, Date.now());
          break;
        }
      }
      // FORK 2026-04-20: flush the end-of-life state to the UI now; without
      // this the completed child keeps shimmering as "running" until the
      // slow monitor tick catches up.
      rebuildAndBroadcastTree();
    },
  );

  api.on("session_end", (event) => {
    // A compacted chat goes on under the same key.
    if (event.sessionKey && event.reason !== "compaction") {
      denialTracker.forgetSession(event.sessionKey);
    }
  });

  // ─── Main Session Tracking ───
  api.on("llm_input", (event: PluginHookLlmInputEvent, ctx: PluginHookAgentContext) => {
    // P0: Reset exploration gate for each new LLM turn, for this chat only
    explorationGate.resetTurn(ctx.sessionKey);
    log.info?.(
      `[prefrontal] HOOK llm_input sessionKey=${ctx.sessionKey} trigger=${ctx.trigger} provider=${event.provider} model=${event.model}`,
    );
    if (TopologyStore.isHeartbeat(ctx.sessionKey, ctx.trigger)) {
      if (ctx.runId) {
        sharedHeartbeatRuns.set(ctx.sessionKey || "agent:main:main", ctx.runId);
      }
      return;
    }
    const sessionKey = ctx.sessionKey || "agent:main:main";
    sharedHeartbeatRuns.delete(sessionKey);
    if (
      typeof event.prompt === "string" &&
      event.prompt &&
      isEnabled(featureFlags, "faarTracking")
    ) {
      turnCategories.set(sessionKey, classifyTask(stripPromptEnvelope(event.prompt)));
    }

    // FORK 2026-08-04: REOPEN a run that `agent_end` closed (see that hook).
    // A steered or restarted child starts a new turn on the SAME session key without a
    // fresh `subagent_spawned`, and the registry suppresses `subagent_ended` for exactly
    // that case, so without this the child would sit at "completed" while it is
    // demonstrably working again — and the retention prune would eventually evict a live
    // agent from the tree.
    //
    // The cost is a brief cosmetic completed->running flicker in the panel. That is
    // deliberate and strictly better than the 7-8 minute lie it replaces: a flicker is a
    // visibly self-correcting error, a stale "running" is not. A run that was pruned in
    // the meantime is put back first.
    const ended = endedRuns.get(sessionKey);
    if (ended) {
      endedRuns.delete(sessionKey);
      if (!Array.from(subagentRuns.values()).some((r) => r.childSessionKey === sessionKey)) {
        subagentRuns.set(ended.runId, ended);
      }
    }
    let isChild = sessionKey.includes(":subagent:");
    for (const [runId, run] of subagentRuns) {
      if (run.childSessionKey === sessionKey) {
        isChild = true;
        if (run.endedAt) {
          run.endedAt = undefined;
          run.outcome = undefined;
        }
        lastEventTimestamps.set(runId, Date.now());
        break;
      }
    }

    topology.activateMain({
      sessionKey,
      provider: event.provider,
      model: event.model,
      runId: event.runId ?? "",
      trigger: ctx.trigger,
    });
    // Remember the chat's turn so the tree always shows a root node
    if (!isChild && isChatTurn(sessionKey, ctx.trigger)) {
      clearTimeout(activeTurns.get(sessionKey)?.clearTimer);
      activeTurns.delete(sessionKey);
      activeTurns.set(sessionKey, {
        sessionKey,
        runId: ctx.runId,
        provider: event.provider,
        model: event.model,
        phase: "thinking",
      });
    }
    // Immediately broadcast tree so UI shows the node without waiting for interval
    rebuildAndBroadcastTree();
    log.info?.(
      `[prefrontal] Main activated: ${sessionKey} (${event.provider}/${event.model}) topo.size=${topology.size}`,
    );
    // FORK 2026-08-13 — this is the exact moment the model becomes known, and until now
    // it was the FIRST thing the UI heard about the turn: everything before it (engram
    // retrieval, the total-recall pack) happens server-side in silence, so the pill sat
    // on "sending" for 21-36s and then jumped straight to "opus". That jump is what made
    // Auto look like it was round-tripping somewhere to choose a model. It is not —
    // classifyComplexity is a pure local function. Announce the handover explicitly.
    // Best-effort only: telemetry must never break a turn. Contract shared with
    // tinkerclaw-total-recall's emitTurnPhase and tinker-ui (stream "turn-phase").
    try {
      // `getAgentRunContext(runId)` is a LOOKUP by id, not an ambient accessor — calling
      // it with no argument returns undefined and silently skipped every emit. The hook
      // context already carries the run id; use it.
      const runId = ctx.runId;
      if (runId && sessionKey) {
        emitAgentEvent({
          runId,
          sessionKey,
          stream: "turn-phase",
          data: { phase: "model", label: `starting ${event.model || "model"}` },
        });
      }
    } catch {
      /* never let telemetry break a turn */
    }
  });

  api.on("llm_output", (event: PluginHookLlmOutputEvent, ctx: PluginHookAgentContext) => {
    log.info?.(`[prefrontal] HOOK llm_output sessionKey=${ctx.sessionKey} trigger=${ctx.trigger}`);
    if (TopologyStore.isHeartbeat(ctx.sessionKey, ctx.trigger)) {
      return;
    }
    const sessionKey = ctx.sessionKey || "agent:main:main";
    topology.updateUsage(sessionKey, event.usage);
    topology.updatePhase(sessionKey, "responding");
    // The embedded runner reports the output after agent_end: a completed turn stays completed.
    const turn = activeTurns.get(sessionKey);
    if (turn && turn.phase !== "completed") {
      turn.phase = "responding";
    }

    // Update last event timestamp for any matching subagent
    for (const [runId, run] of subagentRuns) {
      if (run.childSessionKey === sessionKey) {
        lastEventTimestamps.set(runId, Date.now());
        break;
      }
    }
  });

  const isHeartbeatToolCall = (sessionKey: string, ctx: PluginHookToolContext): boolean => {
    const beat = sharedHeartbeatRuns.get(sessionKey);
    return (
      TopologyStore.isHeartbeat(sessionKey, ctx.trigger) ||
      (beat !== undefined && (ctx.runId === undefined || ctx.runId === beat))
    );
  };

  api.on(
    "before_tool_call",
    async (event: PluginHookBeforeToolCallEvent, ctx: PluginHookToolContext) => {
      log.info?.(
        `[prefrontal] HOOK before_tool_call sessionKey=${ctx.sessionKey} tool=${event.toolName}`,
      );

      // P0: Exploration gate — block mutating tools before read-only exploration
      if (isEnabled(featureFlags, "explorationGate")) {
        const gateResult = explorationGate.checkTool(event.toolName, {
          trigger: ctx.trigger,
          isSubagent: ctx.sessionKey?.includes(":subagent:"),
          sessionKey: ctx.sessionKey,
          params: event.params,
        });
        if (gateResult.blocked) {
          return { block: true, blockReason: gateResult.message };
        }
      }

      // FORK 2026-12-22: before the hooks are asked. The calls of one message are looked at together, so an edit beside a
      // read does not wait for their answer. A read that they refuse is taken back.
      explorationGate.recordToolCall(event.toolName, ctx.sessionKey, event.params);

      // P3: Permission hooks — user-defined shell scripts gate tool calls
      if (isEnabled(featureFlags, "permissionHooks") && hooksEnabled && hookDefs.length > 0) {
        const hookResult = await permissionHooks.check(event.toolName, {
          args: event.params,
          sessionKey: ctx.sessionKey,
        });
        if (hookResult.decision === "deny") {
          explorationGate.forgetToolCall(event.toolName, ctx.sessionKey, event.params);
          denialTracker.recordDenial(event.toolName, ctx.sessionKey);
          if (denialTracker.shouldEscalate(event.toolName, ctx.sessionKey)) {
            return {
              block: true,
              blockReason: denialTracker.getEscalationMessage(event.toolName, ctx.sessionKey),
            };
          }
          return { block: true, blockReason: hookResult.feedback ?? "Denied by permission hook" };
        }
        denialTracker.recordApproval(event.toolName, ctx.sessionKey);
      }

      const sessionKey = ctx.sessionKey || "agent:main:main";
      if (isHeartbeatToolCall(sessionKey, ctx)) {
        return;
      }
      topology.addToolCall(sessionKey, event.toolName);

      // Update last event timestamp for any matching subagent
      for (const [runId, run] of subagentRuns) {
        if (run.childSessionKey === sessionKey) {
          lastEventTimestamps.set(runId, Date.now());
          break;
        }
      }
    },
  );

  // FORK 2026-12-01: the master-slave contract (slave-contract.ts). A chain master is told each turn to
  // load skill master-slave; a slave, to run each order's parts in parallel. Wake turns included.
  api.on(
    "before_prompt_build",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    async (_event: any, ctx: any) => {
      const sessionKey: string = ctx?.sessionKey ?? "";
      const trigger: string = ctx?.trigger ?? "";
      if (
        !sessionKey ||
        sessionKey.includes(":subagent:") ||
        trigger === "heartbeat" ||
        trigger === "cron"
      ) {
        return {};
      }
      const block = slaveContractFor(sessionKey);
      return block ? { prependContext: block } : {};
    },
    { priority: 30 },
  );

  // 2026-12-11: the butler and ticket contracts moved to the mega-chat plugin (extensions/tinkerclaw-megachat).

  // P0: Anti-gold-plating, in every agent's system prompt. P3: the forcing questions too for a subagent; a chat gets
  // them per request, in the hook below.
  api.on(
    "before_prompt_build",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    async (_event: any, ctx: any) => {
      const parts: string[] = [];

      // P0: Anti-gold-plating rules
      if (
        isEnabled(featureFlags, "antiGoldplating") &&
        shouldInjectAntiGoldplating(antiGoldplatingConfig, ctx?.trigger)
      ) {
        parts.push(loadAntiGoldplatingPrompt());
      }

      // FORK 2026-12-22: a subagent's task stands in its system prompt, not in the prompt this hook sees, so its weight
      // cannot be judged here. It is delegated work: the questions stay, as constant text that keeps the prompt cache.
      if (
        forcingQuestionsEnabled &&
        ctx?.sessionKey?.includes(":subagent:") &&
        ctx?.trigger !== "heartbeat" &&
        ctx?.trigger !== "cron"
      ) {
        parts.push(getForcingQuestionsPrompt());
      }

      if (parts.length > 0) {
        return { prependSystemContext: parts.join("\n\n") };
      }
      return {};
    },
    { priority: 40 },
  );

  // FORK 2026-12-22: what a request itself calls for: the debate order (for an operator who switched it on) and, before
  // complex work, the forcing questions, which every simple question carried before. They depend on the request, so they
  // ride the turn (prependContext), and only the person's words are judged. The lowest priority puts them behind the other
  // plugins' text, right in front of the delivery stamp: the readers of a stored turn cut from that text to the stamp.
  api.on(
    "before_prompt_build",
    async (event, ctx) => {
      const words = isSlashCommandPrompt(event.prompt) ? undefined : ownerWords(event.prompt);
      if (!words || ctx.sessionKey?.includes(":subagent:")) {
        return {};
      }
      const parts: string[] = [];
      if (
        shouldTriggerCorf(words, { enabled: isEnabled(featureFlags, "corfTrigger") }) &&
        recommendable({
          text: event.prompt,
          sessionKey: ctx.sessionKey,
          trigger: ctx.trigger,
          provenanceKind: ctx.inputProvenanceKind,
        }).ok
      ) {
        parts.push(`<corf_debate>\n${getCorfDebatePrompt(words)}\n</corf_debate>`);
      }
      if (
        forcingQuestionsEnabled &&
        shouldInjectForcingQuestions(words, { trigger: ctx.trigger })
      ) {
        parts.push(`<forcing_questions>\n${getForcingQuestionsPrompt()}\n</forcing_questions>`);
      }
      return parts.length > 0 ? { prependContext: parts.join("\n\n") } : {};
    },
    { priority: -10 },
  );

  api.on("after_tool_call", (event: PluginHookAfterToolCallEvent, ctx: PluginHookToolContext) => {
    log.info?.(
      `[prefrontal] HOOK after_tool_call sessionKey=${ctx.sessionKey} tool=${event.toolName}`,
    );
    const sessionKey = ctx.sessionKey || "agent:main:main";
    if (isHeartbeatToolCall(sessionKey, ctx)) {
      return;
    }
    topology.finishToolCall(sessionKey);
  });

  api.on("agent_end", (event: PluginHookAgentEndEvent, ctx: PluginHookAgentContext) => {
    log.info?.(
      `[prefrontal] HOOK agent_end sessionKey=${ctx.sessionKey} trigger=${ctx.trigger} success=${event.success} duration=${event.durationMs}`,
    );
    if (TopologyStore.isHeartbeat(ctx.sessionKey, ctx.trigger)) {
      sharedHeartbeatRuns.delete(ctx.sessionKey || "agent:main:main");
      return;
    }
    const sessionKey = ctx.sessionKey || "agent:main:main";
    topology.endSession(sessionKey, event.success, event.durationMs);

    // FORK 2026-08-04: close the run HERE, not in `subagent_ended`.
    //
    // `subagent_ended` is deliberately deferred behind the completion ANNOUNCE
    // (src/agents/subagent-registry-lifecycle.ts, `shouldDeferEndedHook`), so it means
    // "fully wrapped up INCLUDING delivery" and lands 7-8 minutes after the child
    // actually stopped working (measured 461.7s / 456.5s / 480.7s). That lateness is
    // correct for its own meaning and WRONG as a liveness clock: `runToNode` derives
    // completed/failed purely from `endedAt`, so a finished child read as "running"
    // for minutes and was then flagged by `detectStalls` once it passed
    // staleThresholdMs (180s) — roughly half of every "Stalled agents detected" list
    // was a phantom that had already succeeded.
    //
    // `subagent_ended` still runs and still records the final delivery outcome; this
    // only fixes WHEN a run counts as finished. Matched on sessionKey exactly the way
    // `subagent_ended` matches targetSessionKey — agent_end carries the child's own
    // key — and the main session matches no run, so this is a no-op there.
    //
    // Set unconditionally: a child that is steered REOPENS on its next `llm_input`
    // (see that hook), and its next agent_end must be able to close it again.
    for (const [runId, run] of subagentRuns) {
      if (run.childSessionKey === sessionKey) {
        run.endedAt = Date.now();
        run.outcome = { status: event.success ? "ok" : "error" };
        lastEventTimestamps.set(runId, Date.now());
        break;
      }
    }

    // Show the chat's turn as completed for a moment, so the UI poll catches it, then drop it.
    // FORK 2026-12-22: only the turn of this run; a newer turn of the same chat keeps its place.
    const turn = activeTurns.get(sessionKey);
    if (turn && (!turn.runId || !ctx.runId || turn.runId === ctx.runId)) {
      turn.phase = "completed";
      clearTimeout(turn.clearTimer);
      // FORK 2026-05-30: drop it BEFORE the UI's 6s ext-tree
      // cache (PREFRONTAL_EXT_TREE_TTL_MS) expires. The old 10s delay left a 4s
      // window where the UI fell back to a still-"active" tree built from a
      // completed run — the panel showed a frozen "thinking" while every other
      // indicator was idle (the "Prefrontal rethink" stuck bug).
      turn.clearTimer = setTimeout(() => {
        activeTurns.delete(sessionKey);
        rebuildAndBroadcastTree();
      }, 4_000);
    }
    rebuildAndBroadcastTree();

    // WS6: Track task outcome for FAAR metrics
    if (isEnabled(featureFlags, "faarTracking")) {
      // A subagent's label names its task; a chat's is always "Main".
      const node = topology.getNode(sessionKey);
      const category = node?.isMain
        ? (turnCategories.get(sessionKey) ?? "unknown")
        : classifyTask(node?.label ?? "unknown");
      turnCategories.delete(sessionKey);
      faarTracker.record({
        timestamp: Date.now(),
        sessionKey,
        category,
        firstAttemptSuccess: event.success,
        model: topology.getNode(sessionKey)?.model ?? "unknown",
        provider: topology.getNode(sessionKey)?.provider ?? "unknown",
        tokensUsed: event.usage?.totalTokens ?? 0,
        durationMs: event.durationMs ?? 0,
        retryCount: 0,
      });
    }
  });

  api.on("gateway_start", (_event: PluginHookGatewayStartEvent, _ctx: PluginHookGatewayContext) => {
    chatEmitter.resume();
    // FORK 2026-12-22: a gateway that starts again in the same process does not register the plugin again, and its stop
    // has ended the polls.
    startTimers();

    // ─── Topology restore ───
    const snap = loadState(persistPath);
    if (snap && snap.nodes.length > 0) {
      topology.restore(snap);
      log.info?.(`[prefrontal] Restored ${snap.nodes.length} nodes from ${persistPath}`);
    }

    // ─── Recovery state check ───
    try {
      const recovery = readRecoveryState();
      if (recovery) {
        log.info?.(
          `[prefrontal] Prefrontal recovery state found from ${recovery.timestamp}: ` +
            `${recovery.activeSubagents.length} subagents, session=${recovery.prefrontalSessionKey}`,
        );
        // Reconstruct subagent runs from recovery
        for (const sub of recovery.activeSubagents) {
          const run: SubagentRunInfo = {
            runId: sub.runId,
            childSessionKey: sub.childSessionKey,
            requesterSessionKey: recovery.prefrontalSessionKey,
            task: sub.task,
            model: sub.model,
            createdAt: Date.now(),
            startedAt: Date.now(),
          };
          subagentRuns.set(sub.runId, run);
          lastEventTimestamps.set(sub.runId, Date.now());
        }
        clearRecoveryState();
        log.info?.(`[prefrontal] Recovery state cleared after loading`);
      }
    } catch (e) {
      log.warn?.(`[prefrontal] Recovery state read failed: ${e}`);
    }
  });

  api.on("gateway_stop", (_event: PluginHookGatewayStopEvent, _ctx: PluginHookGatewayContext) => {
    // Before the save, which can fail.
    stopTimers();
    chatEmitter.destroy();
    for (const turn of activeTurns.values()) {
      clearTimeout(turn.clearTimer);
    }
    activeTurns.clear();
    const snap = topology.snapshot();
    if (snap.nodes.length > 0) {
      saveState(persistPath, snap);
      log.info?.(`[prefrontal] Persisted ${snap.nodes.length} nodes to ${persistPath}`);
    }
  });

  // ─── Enrichment Poll ───
  function enrichTopology() {
    // Only enrich non-main nodes (main node gets data from hooks directly)
    if (topology.allNodes().filter((n) => !n.isMain).length === 0) {
      return;
    }
    const loader = getSessionStoreLoader();
    if (!loader) {
      return;
    }
    try {
      // oxlint-disable-next-line typescript-eslint/no-explicit-any
      const { store } = loader(config as any);
      // oxlint-disable-next-line typescript-eslint/no-explicit-any
      const sessions = Object.entries(store).map(([key, entry]: [string, any]) => ({
        key,
        model: entry.model,
        modelProvider: entry.modelProvider,
        totalTokens: entry.totalTokens,
        updatedAt: entry.updatedAt,
        label: entry.label,
      }));
      topology.enrichFromSessions(sessions);

      // Also update subagent run models from session store
      for (const [_runId, run] of subagentRuns) {
        if (!run.endedAt) {
          const session = sessions.find((s) => s.key === run.childSessionKey);
          if (session?.model) {
            run.model = session.model;
          }
        }
      }
    } catch (e) {
      log.warn?.(`[prefrontal] Enrichment failed: ${e}`);
    }
  }

  function checkStaleness() {
    const stuck = topology.detectStaleness(stalenessThresholdMs);
    for (const key of stuck) {
      const node = topology.getNode(key);
      if (node) {
        chatEmitter.onStuck(node);
      }
    }
  }

  // FORK 2026-05-29: join topology vitals (tokens / toolCalls / phase /
  // currentToolArg) onto the tree the monitor builds — runToNode itself never
  // reads topology, so without this the per-subagent vitals never reach the UI.
  function enrichTreeWithTopology(tree: ReturnType<typeof monitor.buildTree>) {
    try {
      const snap = topology.snapshot();
      const byRun = new Map<string, (typeof snap.nodes)[number]>();
      for (const n of snap.nodes) if (n.runId) byRun.set(n.runId, n);
      const walk = (node: {
        runId: string;
        tokens?: number;
        toolCalls?: number;
        phase?: string;
        currentToolArg?: string;
        children: unknown[];
      }) => {
        const t = byRun.get(node.runId);
        if (t) {
          node.tokens = t.tokens;
          node.toolCalls = t.toolCalls;
          if (t.phase) node.phase = t.phase;
          if (t.currentToolArg) node.currentToolArg = t.currentToolArg;
        }
        for (const c of node.children) walk(c as Parameters<typeof walk>[0]);
      };
      if (tree.root) walk(tree.root as unknown as Parameters<typeof walk>[0]);
    } catch {
      // enrichment is best-effort — never break the broadcast
    }
  }

  /** What one session is doing: the agents it spawned, else its own turn. */
  function treeOfSession(sessionKey: string): PrefrontalTreeResponse {
    const runs = Array.from(subagentRuns.values()).filter(
      (run) => run.requesterSessionKey === sessionKey,
    );
    const tree = monitor.treeOf(runs, activeTurns.get(sessionKey) ?? null);
    enrichTreeWithTopology(tree);
    monitor.detectStalls(tree, lastEventTimestamps, Date.now());
    return { ...tree, sessionFilter: sessionKey };
  }

  /** The newest turn that is still running, else the newest that ended a moment ago. */
  function currentTurn(): ActiveTurn | null {
    for (const [sessionKey, turn] of activeTurns) {
      const node = topology.getNode(sessionKey);
      if (turn.phase !== "completed" && node && Date.now() - node.updatedAt > LOST_TURN_MS) {
        activeTurns.delete(sessionKey);
      }
    }
    const turns = Array.from(activeTurns.values());
    return turns.findLast((t) => t.phase !== "completed") ?? turns.at(-1) ?? null;
  }

  let lastTreeContent = "";

  function rebuildAndBroadcastTree() {
    try {
      // FORK 2026-08-04: evict terminal runs past their retention window BEFORE
      // building, so no tree the UI ever receives can contain a run the plugin has
      // already finished with. `subagentRuns` had no delete anywhere in the plugin, so
      // every subagent since boot stayed a tree child (observed 1 -> 21, never
      // decreasing) until a gateway restart. This drops the run, its liveness timestamp
      // and its monitor progress row together — pruning only the run map would relocate
      // the leak into `nodeProgress` one module over.
      //
      // This function IS the monitor tick (sharedTimers at the bottom of register()) and
      // is also called from the spawn/end hooks, so no separate timer is needed. Its
      // clock is read here rather than hoisted from the `now` below: hoisting would mean
      // rewriting an existing line for a sub-millisecond difference nothing observes.
      const evicted = pruneTerminalRuns({
        runs: subagentRuns,
        now: Date.now(),
        lastEventTimestamps,
        forgetRun: (runId, run) => {
          monitor.forgetRun(runId);
          endedRuns.delete(run.childSessionKey);
          endedRuns.set(run.childSessionKey, run);
          if (endedRuns.size > MAX_ENDED_RUNS) {
            endedRuns.delete(endedRuns.keys().next().value as string);
          }
        },
      });
      if (evicted.length > 0) {
        log.info?.(`[prefrontal] Pruned ${evicted.length} terminal run(s): ${evicted.join(", ")}`);
      }
      const runs = Array.from(subagentRuns.values());
      monitor.setActiveMain(currentTurn());
      const tree = monitor.buildTree(runs);
      enrichTreeWithTopology(tree);
      const now = Date.now();
      const stalled = monitor.detectStalls(tree, lastEventTimestamps, now);

      // FORK 2026-12-22: only a changed tree is logged and sent. A short monitorIntervalMs repeated the same one, to the
      // log and to every client, on each tick. The ages grow by themselves and are no change.
      const content = JSON.stringify(tree, (key, value) =>
        key === "lastEventAge" ? undefined : value,
      );
      if (content === lastTreeContent) {
        return;
      }
      lastTreeContent = content;
      if (tree.active) {
        log.info?.(
          `[prefrontal] Tree active: root=${tree.root?.model} children=${tree.root?.children?.length ?? 0}`,
        );
      }
      if (stalled.length > 0) {
        log.warn?.(`[prefrontal] Stalled agents detected: ${stalled.join(", ")}`);
      }

      // Broadcast tree update to Tinker UI via the "agent" event stream
      // (same stream used by lifecycle events — known to work with Tinker UI)
      try {
        // oxlint-disable-next-line typescript-eslint/no-explicit-any
        (api as any).broadcast?.("agent", {
          stream: "lifecycle",
          data: {
            phase: "prefrontal-tree",
            tree,
            ts: now,
          },
        });
      } catch {
        // broadcast not available — non-fatal
      }
    } catch (e) {
      log.warn?.(`[prefrontal] Monitor rebuild failed: ${e}`);
    }
  }

  // Start timers after a short delay to let gateway finish booting.
  // Skip during build-time CLI metadata scans — timers keep the process alive forever.
  function startTimers(): void {
    if (api.registrationMode !== "full") {
      return;
    }
    stopTimers();
    const startPolls = setTimeout(() => {
      sharedTimers = [
        setInterval(enrichTopology, pollIntervalMs),
        setInterval(checkStaleness, stalenessThresholdMs / 6),
        setInterval(rebuildAndBroadcastTree, monitorIntervalMs),
      ];
    }, 2000);
    sharedTimers = [startPolls];
  }
  startTimers();

  // ─── Gateway Methods ───
  // Every gateway method this plugin registers is pinned to operator.admin explicitly
  // (topology/tree/metrics expose session keys and tool names, orcaBias writes a file,
  // config returns the merged prefrontal config), rather than relying on the gateway's
  // unclassified-method fallback. The README's method table lists each one.
  const ADMIN_METHOD = { scope: "operator.admin" } as const;
  api.registerGatewayMethod(
    "prefrontal.topology",
    async ({ respond }) => {
      enrichTopology(); // Freshen data before responding
      const snap = topology.snapshot();
      log.info?.(
        `[prefrontal] topology requested: ${snap.nodes.length} nodes, ${snap.edges.length} edges`,
      );
      respond(true, snap);
    },
    ADMIN_METHOD,
  );

  api.registerGatewayMethod(
    "prefrontal.status",
    async ({ respond }) => {
      // FORK 2026-07-25: report the fan-out cap the orchestration runtime actually
      // enforces (min(16, cores-2), ≥1 — see orchestration-runtime.ts concurrencyCap) so the
      // Models panel's routing card can justify the parallelism count instead of guessing it.
      respond(true, {
        nodeCount: topology.size,
        changesSinceLastPoll: topology.changes,
        persistPath,
        pollIntervalMs,
        stalenessThresholdMs,
        cores: os.cpus?.().length ?? 0,
        // Since 2026-10-09 the cap also respects the gateway's subagent limits (see orchestrationMaxInFlight).
        concurrencyCap: Math.min(concurrencyCap(), orchestrationMaxInFlight),
        // FORK 2026-07-25: the ORCA card's footer link OPENS this file in the system
        // viewer, so the panel points at the real policy rather than restating it. Path only —
        // serving the text would ship a few KB on every budget refresh for nothing.
        // orca-policy-drift.test.ts pins the file's constants against effort-allocator.ts,
        // orchestration-runtime.ts and the Conductor, so it can never describe rules we do not run.
        policyPath: POLICY_PATH,
      });
    },
    ADMIN_METHOD,
  );

  // FORK 2026-07-25: the ORCA panel's FAN-OUT section narrates the routing calls
  // made during a turn. The Conductor (jarvis-icu docs/superpowers/orca-conductor.mjs) appends
  // one row per routed unit to ~/.openclaw/orca-routes.jsonl; we return the MOST RECENT RUN's
  // rows, which is the honest reading of "this turn". Cross-repo, so the reader (orca-routes.ts)
  // is duplicated here rather than imported — fail-to-empty, a missing feed just hides the list.
  api.registerGatewayMethod(
    "prefrontal.routes",
    async ({ respond }) => {
      let routes: RouteRow[] = [];
      try {
        routes = latestRoutes(join(os.homedir(), ".openclaw", "orca-routes.jsonl"));
      } catch {
        /* no log yet */
      }
      respond(true, { routes });
    },
    ADMIN_METHOD,
  );

  // FORK 2026-07-26: the ORCA panel's fast↔smart dial. The UI owns the position; the
  // gateway persists it so the Conductor can read it on the NEXT routed run and pick its tier
  // from it. Written as a tiny JSON file rather than held in memory so it survives a gateway
  // restart and is readable by the out-of-process conductor CLI.
  api.registerGatewayMethod(
    "prefrontal.orcaBias",
    async ({ respond, params }) => {
      const file = join(os.homedir(), ".openclaw", "orca-bias.json");
      const raw = (params as { biasIdx?: unknown } | undefined)?.biasIdx;
      if (raw === undefined) {
        // read
        try {
          respond(true, JSON.parse(readFileSync(file, "utf-8")));
        } catch {
          respond(true, { biasIdx: null });
        }
        return;
      }
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        respond(false, { error: "biasIdx must be a number" });
        return;
      }
      const biasIdx = Math.max(0, Math.min(6, Math.round(n)));
      try {
        writeFileSync(file, JSON.stringify({ biasIdx, ts: Date.now() }) + "\n");
        respond(true, { biasIdx });
      } catch (e) {
        respond(false, { error: String(e) });
      }
    },
    ADMIN_METHOD,
  );

  // FORK 2026-09-23: Thalamus tier defaults, set from the model picker's right-click menu; FORK 2026-10-02
  // (full deploy): they are SUGGESTIONS, one model AND effort per dial stop (smart / default / budget), and the
  // router moves off one only for a reason. The parser, the writer and the old high / medium / low spelling live in
  // core (`applyThalamusDefaultsRequest`, src/infra/thalamus-tier-defaults.ts) so the reply path and this method
  // cannot disagree. No `tier` → read; `{tier, model}` assigns (a new model gets effort low); `{tier, effort}` sets the
  // effort of the stop's model; `model: null` clears. `defaults` is the old model-per-tier view, `suggestions` the new shape.
  api.registerGatewayMethod(
    "prefrontal.thalamusDefaults",
    async ({ respond, params }) => {
      try {
        const { applyThalamusDefaultsRequest } =
          await import("openclaw/plugin-sdk/fork-thalamus-runtime");
        const out = applyThalamusDefaultsRequest(
          (params ?? {}) as { tier?: unknown; model?: unknown; effort?: unknown },
        );
        if (out.ok) {
          respond(true, { defaults: out.defaults, suggestions: out.suggestions });
        } else {
          respond(false, { error: out.error });
        }
      } catch (e) {
        console.error("[prefrontal] thalamusDefaults failed", e);
        respond(false, { error: String(e) });
      }
    },
    ADMIN_METHOD,
  );

  api.registerGatewayMethod(
    "prefrontal.tree",
    async ({ respond }) => {
      const tree = monitor.getTreeState();
      respond(true, tree);
    },
    ADMIN_METHOD,
  );

  api.registerGatewayMethod(
    "prefrontal.config",
    async ({ respond }) => {
      respond(true, prefrontalConfig);
    },
    ADMIN_METHOD,
  );

  api.registerGatewayMethod(
    "prefrontal.metrics",
    async ({ respond }) => {
      respond(true, faarTracker.getMetrics());
    },
    ADMIN_METHOD,
  );

  api.registerGatewayMethod(
    "prefrontal.flags",
    async ({ respond }) => {
      respond(true, featureFlags);
    },
    ADMIN_METHOD,
  );

  // ── Kit dir constants (used by both plan-rpcs and recipe-rpcs) ──
  const recipeInstallSandbox = join(os.homedir(), ".openclaw", "workspace", "kits");
  // Resolve ownRecipesDir relative to this file's location so it works regardless of
  // the gateway's working directory AND of the bundle depth (source lives at
  // extensions/tinkerclaw-prefrontal/, the bundle at dist/ root — different `..`
  // counts). resolveOwnRecipesDir walks up to the first existing recipes (or
  // legacy kits) dir.
  const ownRecipesDir = resolveOwnRecipesDir(dirname(fileURLToPath(import.meta.url)));
  // FORK 2026-06 (U1): engram base dir for the on-disk recipe-fitness store
  // (recipe-archive/). makeFitnessLookup(engramBaseDir) reads each candidate's
  // empirical successRate so the turn-start match prefers proven recipes. Same path
  // the cerebellum's sleep-consolidation writes fitness to (~/.openclaw/engram).
  const engramBaseDir = join(os.homedir(), ".openclaw", "engram");

  // ── Plan store + RPCs (FORK 2026-05-13) ──
  const planRootDir = join(os.homedir(), ".openclaw", "workspace", "state", "prefrontal", "plans");
  const planStore = new PlanStore({
    rootDir: planRootDir,
    onMutation: (sessionKey, plan) => {
      try {
        (api as any).broadcast?.("prefrontal-plan-state", { sessionKey, plan });
      } catch (err) {
        log.warn?.(`[prefrontal] broadcast prefrontal-plan-state failed: ${String(err)}`);
      }
    },
  });
  const planRpcs = createPlanRpcs({
    store: planStore,
    ownRecipesDir,
    recipeInstallSandbox,
    config: api.config,
  });
  for (const [name, handler] of Object.entries(planRpcs)) {
    api.registerGatewayMethod(
      name,
      async ({ respond, params }) => {
        try {
          const result = await handler(params);
          respond(true, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          respond(false, undefined, { code: "INVALID_REQUEST", message });
        }
      },
      ADMIN_METHOD,
    );
  }
  log.info?.(`[prefrontal] plan RPCs registered at planRootDir=${planRootDir}`);

  // FORK 2026-11-29: the matcher below waited up to RANK_WAIT_MS for the run's ranking (a Jev call), in front of the
  // prompt. Start it at model resolve instead, beside the run's set-up stages, when the request is already known
  // (recipe-advice.ts startRankingEarly). The prompt-build hook then finds it done, or nearer done, and asks again
  // only if its prompt differs from the one this saw.
  const earlyRankPrompts = new Map<string, string>();
  api.on(
    "before_model_resolve",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    async (event: any, ctx: any) => {
      try {
        const runId: string = ctx?.runId ?? "";
        const sessionKey: string = ctx?.sessionKey ?? "";
        const trigger: string = ctx?.trigger ?? "";
        const prompt: string = typeof event?.prompt === "string" ? event.prompt : "";
        // The matcher hook's own gate, in the same order.
        if (!runId || !sessionKey || sessionKey.includes(":subagent:")) {
          return undefined;
        }
        if (trigger === "heartbeat" || trigger === "cron") {
          return undefined;
        }
        if (!prompt.trim() || isSlashCommandPrompt(prompt)) {
          return undefined;
        }
        const advice = await loadAdvice();
        if (!advice || !advice.isInteractiveSession(sessionKey)) {
          return undefined;
        }
        const provenanceKind: string | undefined = ctx?.inputProvenanceKind;
        if (advice.startRankingEarly({ runId, sessionKey, prompt, trigger, provenanceKind })) {
          earlyRankPrompts.set(runId, prompt);
          while (earlyRankPrompts.size > 128) {
            earlyRankPrompts.delete(earlyRankPrompts.keys().next().value as string);
          }
        }
      } catch (err) {
        log.warn?.(
          `[recipe-matcher] early ranking failed (prompt build asks as before): ${String(err)}`,
        );
      }
      return undefined;
    },
  );

  // ── Kit-matcher: auto-seed a plan at turn start (FORK 2026-05-16) ──
  // The "smart router" matching half. Fires on every real user turn to the
  // main session, scores the prompt against the local kit catalog, and
  // (when matched) seeds a merged plan so the prefrontal panel shows real
  // steps and an interrupted turn can re-read it on resume. No match → WARN recipe-gap signal
  // + the implicit 2-step panel takes over. Registered as a second
  // before_prompt_build hook (separate concern from the anti-goldplating
  // one at priority 40) — runs at lower priority so prompt-context plugins
  // settle first; it mutates plan-store, not the prompt.
  api.on(
    "before_prompt_build",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    async (event: any, ctx: any) => {
      const parts: string[] = [];
      try {
        const sessionKey: string = ctx?.sessionKey ?? "";
        const trigger: string = ctx?.trigger ?? "";
        // Only an interactive user turn: the main chat or a Tinker tab. Skip subagents, heartbeats,
        // cron and every other session — those must not seed a plan (and recipe-runner's own
        // subagents would recurse). FORK 2026-10-06 (Broca retrieval v2, phase E): this was
        // `endsWith(":main")`, which left every Tinker tab without a matcher. The ranking module
        // is loaded lazily; if it cannot be, the gate is the old one.
        const advice = await loadAdvice();
        const isMainSession = sessionKey.endsWith(":main");
        if (
          !sessionKey ||
          sessionKey.includes(":subagent:") ||
          !(advice ? advice.isInteractiveSession(sessionKey) : isMainSession) ||
          trigger === "heartbeat" ||
          trigger === "cron"
        ) {
          return {};
        }
        const prompt: string = typeof event?.prompt === "string" ? event.prompt : "";
        if (!prompt.trim() || isSlashCommandPrompt(prompt)) return {};

        // Provenance trail emitter → the RECIPES panel sees searched/matched/
        // merged/composed/authored as the recipe lifecycle unfolds. Same shape
        // as fork.prefrontal.trailEvent's broadcast (UI maps unknown kinds → note).
        // FORK 2026-05-31: optional 4th arg carries structured provenance
        // (recipeId, confidence, score, matches, composedFrom, semanticInvoked, …)
        // alongside the prose message. The UI reads d.payload and surfaces the
        // matched recipe + confidence in the always-visible decision-trail summary
        // instead of leaving them buried inside the message string.
        const emitTrail = (
          kind: string,
          message: string,
          label?: string,
          payload?: Record<string, unknown>,
        ) => {
          try {
            // oxlint-disable-next-line typescript-eslint/no-explicit-any
            (api as any).broadcast?.("agent", {
              stream: "lifecycle",
              data: {
                phase: "prefrontal-trail-event",
                kind,
                message,
                label,
                ...(payload ? { payload } : {}),
                ts: Date.now(),
                sessionKey,
              },
              sessionKey,
            });
          } catch {}
        };

        // 1) Dynamic effort adaptation — scale reasoning/orchestration to the task.
        // Main chat only, as before: a Tinker tab now reaches this hook for the recipe match and the advice, not for this.
        // FORK 2026-12-22: asked with the flag off too, only not told to the agent: null means a trivial turn to the recipe notes below.
        const effortGuidance = isMainSession ? buildEffortGuidance(prompt) : null;
        if (effortGuidance && isEnabled(featureFlags, "effortRouting")) {
          parts.push(effortGuidance);
        }

        // FORK 2026-10-06 (Broca retrieval v2, phase E): a prompt the gateway or an agent put in the chat is owed no
        // recipe match, no plan and no advice. The ranking the short-list seam reads is fetched here, once per run.
        const earlyPrompt = ctx?.runId ? earlyRankPrompts.get(ctx.runId) : undefined;
        if (ctx?.runId) {
          earlyRankPrompts.delete(ctx.runId);
        }
        const turn = advice
          ? await advice.rankForTurn({
              runId: ctx?.runId,
              sessionKey,
              prompt,
              trigger,
              provenanceKind: ctx?.inputProvenanceKind,
              messages: event?.messages,
              ...(earlyPrompt !== undefined ? { earlyPrompt } : {}),
            })
          : { owed: true as const };
        if (!turn.owed) {
          log.info?.(
            `[recipe-matcher] sessionKey=${sessionKey} no recommendation owed (${turn.why})`,
          );
          return parts.length > 0 ? { prependContext: parts.join("\n\n") } : {};
        }
        const ranking = turn.ranking;

        // 2) Recipe matching + provenance.
        // J13 semantic recipe-match lane, gated default-OFF. Only when
        // PREFRONTAL_SEMANTIC_MATCH_ENABLED === "true" is the embed seam built: the gateway's
        // internal fork.prefrontal.embed RPC over loopback callGateway (FORK 2026-05-31; POST
        // /v1/embeddings 404s unless the openAiCompat HTTP surface is enabled).
        // FORK 2026-10-29: the RPC embeds only the prompt against cached recipe vectors, within
        // the budget it derives, and every answer without vectors becomes an error
        // (embedThroughPrefrontalRpc), so the lane falls back to the lexical result. Without the
        // switch embedFn stays undefined: lexical only.
        let embedFn: EmbedFn | undefined;
        if (process.env.PREFRONTAL_SEMANTIC_MATCH_ENABLED === "true") {
          embedFn = (texts: string[]) => embedThroughPrefrontalRpc(texts, log);
        }
        // FORK 2026-06 (U1) + 2026-06-01 (U12): build the empirical-fitness +
        // marketplace-rating lookups ONCE per turn and thread them into the match so
        // the seeded plan prefers proven (and, as a tie-break, popular) recipes.
        // Both are sync + per-turn-memoized (scoreRecipe is sync). The rating lookup
        // reads ONLY the marketplace's warmed cache (no per-turn fetch), so a cold
        // cache contributes no nudge — never blocks the turn.
        const fitnessLookup = makeFitnessLookup(engramBaseDir);
        const ratingLookup = makeRatingLookup(marketplace);
        const outcome = await seedPlanFromPrompt({
          // The request as the person wrote it: every Tinker turn ends with ~30,000 characters of reflection instructions, and
          // the word matcher scored them (2026-10-06: the same three recipes at "high" on unrelated prompts, one plan seeded).
          prompt: taskText(prompt) || prompt,
          sessionKey,
          runId: ctx?.runId ?? "",
          ownRecipesDir,
          // FORK 2026-06-01 (U11): include installed recipes in the turn-start
          // match catalog so they seed plans like curated ones.
          extraKitDirs: recipeIndexExtraDirs(recipeInstallSandbox),
          planStore,
          log,
          embed: embedFn,
          // FORK 2026-06 (U1): empirical-fitness boost for proven recipes.
          feedback: fitnessLookup,
          // FORK 2026-06-01 (U12): clamped marketplace-popularity tie-breaker.
          rating: ratingLookup,
          // FORK 2026-10-06: a plan is seeded only from a high-confidence USE in the one ranked result.
          ...(advice && advice.allowSeedFrom(ranking)
            ? { allowSeed: advice.allowSeedFrom(ranking) }
            : {}),
        });
        // FORK 2026-10-29: the lane's trial counts rescues, and this turn's go out with the next
        // request. They are added, not assigned: a turn that never asks (a clear lexical winner)
        // must not erase a rescue that has not been reported yet.
        if (embedFn) {
          semanticLaneClient().pendingRecovered += outcome.recoveredBySemantic?.length ?? 0;
        }

        if (outcome.catalogSize > 0) {
          emitTrail("searched", `scored ${outcome.catalogSize} recipes`, "match", {
            catalogSize: outcome.catalogSize,
            semanticInvoked: outcome.semanticInvoked,
          });
        }
        if (outcome.recoveredBySemantic && outcome.recoveredBySemantic.length > 0) {
          emitTrail(
            "note",
            `recovered [${outcome.recoveredBySemantic.join(", ")}] via embedding similarity`,
            "semantic",
            {
              semanticInvoked: true,
              recoveredBySemantic: outcome.recoveredBySemantic,
            },
          );
        }
        // FORK 2026-10-05: the Overseer is MANUAL ONLY. Auto-arming on multi-step prompts
        // (added 2026-06-07) was removed at the owner's request: 250 deliveries Aug–Oct produced
        // no useful directive (error envelopes, empty runs, "it's done" injected as a nudge),
        // and each check cost a full-transcript subagent plus a main-chat wake-up. Fractal
        // rule 15 does the completeness check inside the turn. Explicit use stays:
        // `fork.overseer.activate` RPC + the `overseer` recipe.

        if (outcome.seeded) {
          const kits = outcome.kitRefs ?? [];
          // FORK 2026-05-31: structured provenance so the panel can name the recipe
          // + confidence in its always-visible summary (previously confidence lived
          // ONLY in the prose "(conf high)" suffix, invisible to the renderer).
          // FORK 2026-08-28: each time a broca recipe is used, a short chat reminder names it and
          // links its md. The trail event was already the moment a recipe becomes ACTIVE, but
          // it named the recipe only by slug — no title to read, no path to open. `recipeTitle` and
          // `recipePath` come straight off the matched index entry (which resolves the absolute
          // .md path anyway for lazy step parsing), so the chat can render a one-line notice with
          // a working `.fs-link` to the recipe's own source of truth.
          // FORK 2026-12-22: the matches are all that scored; the ranking may have let only a lower one seed the plan.
          const top = outcome.matches.find((m) => kits.includes(m.slug));
          const matchPayload: Record<string, unknown> = {
            recipeId: kits.join("+") || outcome.intent,
            confidence: outcome.confidence,
            score: top?.score,
            catalogSize: outcome.catalogSize,
            matches: outcome.matches,
            semanticInvoked: outcome.semanticInvoked,
            ...(top?.title ? { recipeTitle: top.title } : {}),
            ...(top?.path ? { recipePath: top.path } : {}),
            ...(outcome.recoveredBySemantic
              ? { recoveredBySemantic: outcome.recoveredBySemantic }
              : {}),
          };
          if (kits.length > 1 || (outcome.composedFrom?.length ?? 0) > 0) {
            emitTrail("merged", `${outcome.intent} — ${outcome.stepCount} steps`, kits.join("+"), {
              ...matchPayload,
              composedFrom: outcome.composedFrom,
              stepCount: outcome.stepCount,
            });
          } else {
            emitTrail("matched", `${outcome.intent} (conf ${outcome.confidence})`, kits[0], {
              ...matchPayload,
              recipeId: kits[0] ?? outcome.intent,
            });
          }
          if ((outcome.composedFrom?.length ?? 0) > 0) {
            emitTrail("composed", `pulled in ${outcome.composedFrom!.join(", ")}`, "composes", {
              composedFrom: outcome.composedFrom,
            });
          }
          const xmlAttr = (s: string) =>
            s.replace(/&/g, "\u0026amp;").replace(/"/g, "\u0026quot;").replace(/</g, "\u0026lt;");
          const titleAttr = top?.title ? ` title="${xmlAttr(String(top.title))}"` : "";
          const pathAttr = top?.path ? ` path="${xmlAttr(String(top.path))}"` : "";
          parts.push(
            `<active_recipe kits="${kits.join(",")}" steps="${outcome.stepCount}"${titleAttr}${pathAttr}>A plan was auto-seeded from the matched recipe(s). Follow its steps and keep the RECIPES panel honest via the recipe-state CLI: one \`--recipe <id> --step N\` call per transition, and \`--trail dispatch\`/\`--trail complete\` around each subagent.</active_recipe>`,
          );
          // SS3: a WEAK/ambiguous match → advise composing a fresh recipe from the
          // skill stdlib instead of forcing the weak match. Gate on the LIVE MARGIN
          // of the score distribution (J16: never DEFAULT_THRESHOLD+3 / second>=2) —
          // the top match is "weak" when its lead over the field is within the
          // field's own spread (mean + 1 std). A sole match stands out trivially.
          if (outcome.confidence !== "high" && effortGuidance !== null) {
            const scores = (outcome.matches ?? [])
              .map((m) => m.score)
              .filter((s): s is number => typeof s === "number");
            if (scores.length >= 1) {
              const [top, ...rest] = scores;
              const mean = rest.length ? rest.reduce((a, b) => a + b, 0) / rest.length : 0;
              const std = rest.length
                ? Math.sqrt(rest.reduce((a, b) => a + (b - mean) ** 2, 0) / rest.length)
                : 0;
              const standsOut = rest.length === 0 ? true : top > mean + std;
              if (!standsOut) {
                parts.push(
                  `<recipe_low_confidence>The best recipe match is weak/ambiguous (its lead over the field is within the field's spread). Before committing to it, consider COMPOSING a fresh recipe from your skill stdlib: call \`prefrontal.recipe.compose\` with {sessionKey, query:"<this task>"} — it assembles \`invoke skill:\` steps from the skill library into a matchable recipe.</recipe_low_confidence>`,
                );
              }
            }
          }
        } else if (outcome.noMatch) {
          emitTrail(
            "warn",
            `no recipe fit (catalog ${outcome.catalogSize}) — authoring offered`,
            "gap",
          );
          // Auto on-the-fly authoring directive — only for non-trivial work.
          // effortGuidance is non-null iff classifyComplexity != "trivial", so
          // reuse it instead of re-classifying (review finding 2026-05-29).
          if (effortGuidance !== null) {
            parts.push(
              `<recipe_gap>No existing recipe matched (catalog=${outcome.catalogSize}). If this is repeatable work, COMPOSE one from your skill stdlib FIRST: call \`prefrontal.recipe.compose\` with {sessionKey, query:"<this task>"} — it searches the skill library and assembles \`invoke skill:\` steps into a matchable recipe. If no skills fit, author from scratch: \`prefrontal.recipe.author\` with {slug,title,summary,tags,category,steps:[{title,tools,doneWhen,body}],parallelismGroups} (title, tools and doneWhen on one line each). Either becomes matchable next turn. To build a recipe FROM other recipes, add a \`uses: <slug>\` line to a step (runtime sub-kit) or a frontmatter \`composes: [slug,...]\` list (merged steps). PRIVACY / PUBLIC-vs-PRIVATE SPLIT: make every recipe a GENERIC SKELETON — abstract each product/business/private specific (names, URLs, paths, IBANs, internal strategy) into a typed {{param}} declared in frontmatter; the real values go ONLY in the private gitignored recipe-vars.json (global scope; mark secrets with secret:true), NEVER in the .md. The skeleton is shareable and BELONGS in the public tinkerclaw fork; the private values stay out of it. CAVEAT: the recipe.author RPC schema rejects a params field, so for a parameterized recipe write the canonical recipe.md file directly (replicate buildRecipeMd, incl. the params: block) — see bible subagents-and-recipes.md "Authoring recipes".</recipe_gap>`,
            );
          }
        }

        // FORK 2026-10-06 (Broca retrieval v2, phase E): the one line the owner sees under the prompt, from the same ranked
        // result the short-list seam used. Live it travels as a trail event (the chat stamps it on the prompt that opened this
        // run); after a reload the tag in the stored turn carries it. No chat.send, no new row. It is advice for the agent too.
        const adviceOut = advice?.adviceOf(ranking);
        if (advice && adviceOut) {
          emitTrail("advice", adviceOut.line, "advice", {
            adviceLine: adviceOut.line,
            adviceSource: adviceOut.source,
            use: adviceOut.use,
            inspire: adviceOut.inspire,
          });
          parts.push(advice.adviceTag(adviceOut));
        }
      } catch (err) {
        log.warn?.(`[recipe-matcher] before_prompt_build failed: ${String(err)}`);
      }
      // FORK 2026-10-10 (J-series Phase 1.5): effort guidance, the matched recipe, the gap note and the advice tag are
      // computed from THIS prompt, so they ride the turn (prependContext). As system context a warm Claude Code worker
      // saw them only at spawn, and each new match moved the whole cached prefix.
      if (parts.length > 0) return { prependContext: parts.join("\n\n") };
      return {};
    },
    { priority: 20 },
  );

  // ── Kit store + RPCs (FORK 2026-05-13, Phase 6) ──
  const kitStore = new RecipeStore({ rootDir: recipeInstallSandbox });
  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  const journeyCfg = (config as any)?.integrations?.journey ?? {};
  const journeyBaseUrl =
    typeof journeyCfg.baseUrl === "string" && journeyCfg.baseUrl.length > 0
      ? journeyCfg.baseUrl
      : "https://www.journeykits.ai";
  const journeyApiKey =
    typeof journeyCfg.apiKey === "string" && journeyCfg.apiKey.length > 0
      ? journeyCfg.apiKey
      : null;

  // FORK 2026-06-01 (U12): the recipe marketplace facade. Its ONE network seam is
  // an undici-backed fetch of a kitRef's published-version metadata from Journey.
  // The fetch MUST throw on failure so the marketplace degrades to its cache
  // (Risk 7); it normalizes the (uncertain) Journey shape into MarketplaceMeta,
  // reading `versions`/`rating`/`downloads`/`yanked` defensively and falling back
  // to a single-element `[releaseTag]` when only a release tag is exposed.
  const marketplaceFetch: MarketplaceFetch = async (kitRef) => {
    const { fetch: undiciFetch } = await import("undici");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (journeyApiKey) headers.Authorization = `Bearer ${journeyApiKey}`;
    const res = await undiciFetch(`${journeyBaseUrl}/api/kits/${kitRef}`, { headers });
    if (!res.ok) throw new Error(`marketplace meta ${kitRef} -> ${res.status} ${res.statusText}`);
    const j = (await res.json()) as Record<string, unknown>;
    const versions = Array.isArray(j.versions)
      ? (j.versions as unknown[]).filter((v): v is string => typeof v === "string")
      : typeof j.releaseTag === "string"
        ? [j.releaseTag]
        : [];
    if (versions.length === 0) return null; // fetched OK but nothing published
    const meta: MarketplaceMeta = {
      kitRef,
      versions,
      rating: typeof j.rating === "number" ? j.rating : undefined,
      downloads: typeof j.downloads === "number" ? j.downloads : undefined,
      yanked: Array.isArray(j.yanked)
        ? (j.yanked as unknown[]).filter((v): v is string => typeof v === "string")
        : undefined,
    };
    return meta;
  };
  const marketplace = createMarketplace({ fetchImpl: marketplaceFetch, log });

  const kitRpcs = createRecipeRpcs({
    config: api.config,
    store: kitStore,
    baseUrl: journeyBaseUrl,
    apiKey: journeyApiKey,
    recipeInstallSandbox,
    ownRecipesDir,
    // FORK 2026-05-14: pass the plan store so prefrontal.kit.run can seed/update plan rows
    planStore,
    // FORK 2026-06-01 (U12): marketplace versioning/immutability + owner identity.
    marketplace,
    currentOwner: "globalcaos",
    // FORK 2026-06 (U1): on-disk recipe-fitness store so recipe.match + the
    // recipe.search local fallback rank proven recipes higher (same lookup the
    // turn-start seed uses above).
    engramBaseDir,
    // Opt-in gates (all default OFF): arbitrary orchestration scripts, publishing
    // to JourneyKits, and downloading recipes from JourneyKits.
    allowOrchestrationScripts: pluginConfig.orchestration?.allowScripts === true,
    orchestrationMaxInFlight,
    allowRecipePublish: pluginConfig.marketplace?.allowPublish === true,
    allowRemoteRecipeInstall: pluginConfig.marketplace?.allowRemoteInstall === true,
  });
  for (const [name, handler] of Object.entries(kitRpcs)) {
    const wrapped = async ({
      respond,
      params,
    }: {
      respond: (ok: boolean, result?: unknown, err?: unknown) => void;
      params: unknown;
    }) => {
      try {
        const result = await handler(params);
        respond(true, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        respond(false, undefined, { code: "INVALID_REQUEST", message });
      }
    };
    // FORK 2026-05-30: "recipe" is the canonical term. Register under
    // prefrontal.recipe.* (primary) AND keep prefrontal.kit.* as a deprecated
    // back-compat alias so any in-flight client/CLI keeps working through the
    // rename. (The kit/1.0 wire format itself stays — it's the external Journey
    // standard.)
    // Recipe RPCs install, author, run and orchestrate work, so they are pinned to
    // operator.admin explicitly (the gateway's default for an unscoped plugin
    // method is also admin-only; this states it rather than relying on it).
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    api.registerGatewayMethod(name, wrapped as any, { scope: "operator.admin" });
    const alias = name.replace(".recipe.", ".kit.");
    if (alias !== name) {
      // oxlint-disable-next-line typescript-eslint/no-explicit-any
      api.registerGatewayMethod(alias, wrapped as any, { scope: "operator.admin" });
    }
  }
  log.info?.(
    `[prefrontal] kit RPCs registered (baseUrl=${typeof journeyCfg.baseUrl === "string" ? journeyCfg.baseUrl : "default"}, apiKey=${journeyCfg.apiKey ? "set" : "absent"})`,
  );

  // FORK 2026-10-09: warm the matcher once at start so `<stateDir>/prefrontal/
  // recipe-index.json` (recipe-index-publish.ts) exists for Claude Code sessions as
  // soon as the gateway is up, not after the first matched turn. Same dirs the turn
  // hook scans (ownRecipesDir + recipeIndexExtraDirs). Fire-and-forget: a scan failure
  // logs one line and never delays or fails registration.
  void loadRecipeIndex(ownRecipesDir, recipeIndexExtraDirs(recipeInstallSandbox), log).catch(
    (err) => {
      log.warn?.(
        `[prefrontal] recipe-index warm-up failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    },
  );

  // ── Restart resume: single source of truth (FORK 2026-05-30) ──
  // The plan-based `restart-continue` auto-fire was REMOVED. It resumed any
  // in_progress plan on boot regardless of whether a turn was actually
  // interrupted, so a parked/incomplete plan triggered a phantom resume on
  // every restart (and could double-resume alongside the interruption path).
  // Restart recovery now has ONE trigger, owned by
  // `src/agents/main-session-restart-recovery.ts`: a session that was
  // `status:"running"` at boot is — by definition — interrupted mid-turn, and
  // only those are resumed. The plan is still seeded for the Prefrontal panel
  // and for the resumed model to read via `prefrontal.plan.get`; it is no
  // longer itself a resume trigger.

  log.info?.(
    `[prefrontal] Prefrontal plugin registered (poll: ${pollIntervalMs}ms, staleness: ${stalenessThresholdMs}ms, monitor: ${monitorIntervalMs}ms)`,
  );
}
