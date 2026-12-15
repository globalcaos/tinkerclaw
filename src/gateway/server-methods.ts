import { forkCuriosityHandlers } from "../fork/curiosity-rpc.js";
import { forkMemoryHandlers } from "../fork/memory-rpc.js";
import { forkOverseerHandlers } from "../fork/overseer-runtime.js";
import { forkPrefrontalStateHandlers } from "../fork/prefrontal-state-rpc.js";
import { forkReasoningHandlers } from "../fork/reasoning-runtime.js";
import { forkSkillHandlers } from "../fork/skill-rpc.js";
import { forkSubagentsHandlers } from "../fork/subagents-rpc.js";
import {
  beginMainThreadScope,
  endMainThreadScope,
  runSyncSection,
} from "../infra/main-thread-scope.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "./control-plane-audit.js";
import { consumeControlPlaneWriteBudget } from "./control-plane-rate-limit.js";
import { ADMIN_SCOPE, WRITE_SCOPE, authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import { isRoleAuthorizedForMethod, parseGatewayRole } from "./role-policy.js";
import { getRpcAdmission } from "./rpc-admission.js";
import {
  noteRpcDispatch,
  noteRpcHandlerDuration,
  noteRpcRefusal,
  registerKnownRpcMethods,
} from "./rpc-observability.js";
import { agentHandlers } from "./server-methods/agent.js";
import { agentsHandlers } from "./server-methods/agents.js";
import { askSessionHandlers } from "./server-methods/ask-session.js";
import { briefingHandlers } from "./server-methods/briefing.js";
import { channelsHandlers } from "./server-methods/channels.js";
import { chatQueueHandlers } from "./server-methods/chat-queue.js";
import { chatHandlers } from "./server-methods/chat.js";
import { commandsHandlers } from "./server-methods/commands.js";
import { configOpenExternalHandlers } from "./server-methods/config-open-external.js";
import { configHandlers } from "./server-methods/config.js";
import { connectHandlers } from "./server-methods/connect.js";
import { cronProbesHandlers } from "./server-methods/cron-probes.js";
import { cronHandlers } from "./server-methods/cron.js";
import { debugFlowReplayHandlers } from "./server-methods/debug-flow-replay.js";
import { debugProbesHandlers } from "./server-methods/debug-probes.js";
import { debugSimulateHandlers } from "./server-methods/debug-simulate.js";
import { debugUiSnapshotHandlers } from "./server-methods/debug-ui-snapshot.js";
import { deviceHandlers } from "./server-methods/devices.js";
import { diagnosticCpuProfileHandlers } from "./server-methods/diagnostic-cpu-profile.js";
import { diagnosticsHandlers } from "./server-methods/diagnostics.js";
import { doctorHandlers } from "./server-methods/doctor.js";
import { forkStrategyHandlers } from "./server-methods/engram-strategy.js";
import { execApprovalsHandlers } from "./server-methods/exec-approvals.js";
import { filesResolveBareHandlers } from "./server-methods/files-resolve-bare.js";
import { forensicHandlers } from "./server-methods/forensic.js";
import { fractalHandlers } from "./server-methods/fractal.js";
import { gatewayDrainHandlers } from "./server-methods/gateway-drain.js";
import { gatewayProbesHandlers } from "./server-methods/gateway-probes.js";
import { healthHandlers } from "./server-methods/health.js";
import { jevHandlers } from "./server-methods/jev.js";
import { keeperHandlers } from "./server-methods/keeper.js";
import { logsHandlers } from "./server-methods/logs.js";
import { modelsAuthStatusHandlers } from "./server-methods/models-auth-status.js";
import { modelsHandlers } from "./server-methods/models.js";
import { nativeHookRelayHandlers } from "./server-methods/native-hook-relay.js";
import { nodePendingHandlers } from "./server-methods/nodes-pending.js";
import { nodeHandlers } from "./server-methods/nodes.js";
import { observabilitySnapshotHandlers } from "./server-methods/observability-snapshot.js";
import { pluginHostHookHandlers } from "./server-methods/plugin-host-hooks.js";
import { pluginProbesHandlers } from "./server-methods/plugin-probes.js";
import { promptLedgerStatusHandlers } from "./server-methods/prompt-ledger-status.js";
import { pushHandlers } from "./server-methods/push.js";
import { sendHandlers } from "./server-methods/send.js";
import { sessionAttachmentsHandlers } from "./server-methods/session-attachments.js";
import {
  isModelOnlyPatch,
  isThinkingOnlyPatch,
  sessionsHandlers,
} from "./server-methods/sessions.js";
import { skillsHandlers } from "./server-methods/skills.js";
import { sloBurnRateHandlers } from "./server-methods/slo-burn-rate.js";
import { systemHandlers } from "./server-methods/system.js";
import { talkHandlers } from "./server-methods/talk.js";
import { tinkerDraftHandlers } from "./server-methods/tinker-draft.js";
import { toolsCatalogHandlers } from "./server-methods/tools-catalog.js";
import { toolsEffectiveHandlers } from "./server-methods/tools-effective.js";
import { ttsHandlers } from "./server-methods/tts.js";
import type { GatewayRequestHandlers, GatewayRequestOptions } from "./server-methods/types.js";
import { updateHandlers } from "./server-methods/update.js";
import { usageHandlers } from "./server-methods/usage.js";
import { voicewakeRoutingHandlers } from "./server-methods/voicewake-routing.js";
import { voicewakeHandlers } from "./server-methods/voicewake.js";
import { waProbesHandlers } from "./server-methods/wa-probes.js";
import { webHandlers } from "./server-methods/web.js";
import { wizardHandlers } from "./server-methods/wizard.js";

const CONTROL_PLANE_WRITE_METHODS = new Set(["config.apply", "config.patch", "update.run"]);
export function authorizeGatewayMethod(
  method: string,
  client: GatewayRequestOptions["client"],
  params?: unknown,
) {
  if (!client?.connect) {
    return null;
  }
  if (method === "health") {
    return null;
  }
  const roleRaw = client.connect.role ?? "operator";
  const role = parseGatewayRole(roleRaw);
  if (!role) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `unauthorized role: ${roleRaw}`);
  }
  const scopes = client.connect.scopes ?? [];
  if (!isRoleAuthorizedForMethod(role, method)) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `unauthorized role: ${role}`);
  }
  if (role === "node") {
    return null;
  }
  if (scopes.includes(ADMIN_SCOPE)) {
    return null;
  }
  // FORK 2026-12-11 — the model picker of a read+write operator (a hive-door team member, Goku).
  // sessions.patch is admin-only, so a team member's model and effort picks were refused and never
  // stuck. A patch that ONLY sets the model or ONLY sets the effort adds no authority: the same
  // connection already stores both through chat.send's `model` and a typed `/think`. The handler
  // keeps `paidModelOk` admin-only. Every other patch field stays admin-only.
  if (
    method === "sessions.patch" &&
    scopes.includes(WRITE_SCOPE) &&
    params !== null &&
    typeof params === "object" &&
    (isModelOnlyPatch(params as Record<string, unknown>) ||
      isThinkingOnlyPatch(params as Record<string, unknown>))
  ) {
    return null;
  }
  const scopeAuth = authorizeOperatorScopesForMethod(method, scopes);
  if (!scopeAuth.allowed) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `missing scope: ${scopeAuth.missingScope}`);
  }
  return null;
}

export const coreGatewayHandlers: GatewayRequestHandlers = {
  ...connectHandlers,
  ...logsHandlers,
  ...voicewakeHandlers,
  ...voicewakeRoutingHandlers,
  ...healthHandlers,
  ...briefingHandlers,
  ...keeperHandlers,
  ...jevHandlers,
  // FORK 2026-10-09: fractal.gate / fractal.ledger — Fractal v2 trigger gate and run ledger (charter C1/C3).
  ...fractalHandlers,
  ...channelsHandlers,
  ...chatHandlers,
  ...commandsHandlers,
  ...cronHandlers,
  ...deviceHandlers,
  ...diagnosticsHandlers,
  ...doctorHandlers,
  ...execApprovalsHandlers,
  ...webHandlers,
  ...modelsHandlers,
  ...modelsAuthStatusHandlers,
  ...nativeHookRelayHandlers,
  ...pluginHostHookHandlers,
  ...configHandlers,
  // FORK 2026-05-09: restored config.openExternalFile (bible §5.68 — was lost in an upstream merge).
  ...configOpenExternalHandlers,
  // FORK 2026-05-09: debug.dumpUiSnapshot — Tinker UI mirrors its rendered chat
  // HTML to a file on every render so the architect-side Claude Code session
  // can introspect the live DOM via simple Read(file). See bible §11.x.
  ...debugUiSnapshotHandlers,
  // FORK 2026-09-14: diagnostic.cpuProfile — in-process V8 sampling profile of the main thread
  // (perf/ptrace are locked down on the host and SIGUSR1 restarts the gateway).
  ...diagnosticCpuProfileHandlers,
  // FORK 2026-09-29: gateway.drain / gateway.drainRelease — hold every live turn at its next
  // model-call boundary before a restart (lifecycles.md L4b).
  ...gatewayDrainHandlers,
  // FORK 2026-12-11: promptLedger.status — the prompts owed a reply (prompt-ledger.ts), read-only.
  ...promptLedgerStatusHandlers,
  // FORK 2026-12-11: tinker.draft.* — the composer's unsent draft kept by the gateway (tinker-draft-store.ts).
  ...tinkerDraftHandlers,
  // FORK 2026-05-10: files.resolveBareName — bare-filename → absolute-path
  // resolver that walks an allowlist of project roots so the click handler can
  // open files referenced as just `BRIEFING.md` (no leading path) via xdg-open.
  ...filesResolveBareHandlers,
  // FORK 2026-10-21: askSession.slice — the byte range a woken session appended to its own
  // transcript, for the Tinker UI's purple ask-session card. Read-only, ~/.claude/projects only.
  ...askSessionHandlers,
  // FORK 2026-12-11: the chat queue (chat-queue.ts): prompts held until a mega-chat is idle.
  ...chatQueueHandlers,
  // FORK 2026-05-11: J15 RSC probes — debug.session.config, debug.session.state,
  // debug.tail.lastN, cron.lastRun, cron.listJobs, wa.lastOutbound, wa.recentOutbound.
  // See bible/probes.md.
  ...debugProbesHandlers,
  ...cronProbesHandlers,
  ...waProbesHandlers,
  ...gatewayProbesHandlers,
  ...pluginProbesHandlers,
  ...debugFlowReplayHandlers,
  ...observabilitySnapshotHandlers,
  ...debugSimulateHandlers,
  ...sloBurnRateHandlers,
  // FORK 2026-04-20: provider-agnostic subagent-spawn RPC (see src/fork/subagents-rpc.ts).
  ...forkSubagentsHandlers,
  // FORK 2026-04-20: prefrontal orchestration observability (recipe state + trail events).
  ...forkPrefrontalStateHandlers,
  // FORK 2026-05-30 (J8 Upgrade 2): curiosity / intrinsic-motivation RPCs
  // (logGap + episodic-buffer surface). Registered like the prefrontal handlers.
  ...forkCuriosityHandlers,
  // FORK 2026-05-31: THE OVERSEER — activate/deactivate/status for the supervisory
  // critic-loop persona. The loop itself runs from onTurnComplete (overseer-runtime).
  ...forkOverseerHandlers,
  // FORK 2026-05-31: Tree-of-Thoughts — fork.reasoning.search runs a bounded deliberate
  // search on a hard problem (wires the previously-dead reasoning-tree/thought-search lib).
  ...forkReasoningHandlers,
  // FORK (Sleep Consolidation, Upgrade 4): strategy-switch review surface —
  // fork.strategy.switch.list / .apply / .review over the durable failure-state map.
  ...forkStrategyHandlers,
  // FORK (Sleep Consolidation, Upgrade 6): Voyager skill-library —
  // fork.skill.search / .recordOutcome over the versioned never-delete Skill library.
  ...forkSkillHandlers,
  // FORK (Sleep Consolidation, Upgrade 3): bi-temporal recall —
  // fork.memory.search threads temporalMode/asOfTime into manager-search (point-in-time recall).
  ...forkMemoryHandlers,
  ...wizardHandlers,
  ...talkHandlers,
  ...toolsCatalogHandlers,
  ...toolsEffectiveHandlers,
  ...ttsHandlers,
  ...skillsHandlers,
  ...sessionsHandlers,
  // FORK 2026-08-18: sessions.attachments / sessions.attachmentStop — the "what is this
  // session still holding, and stop it" surface. Stopping a run delegates to chat.abort;
  // stopping a child process signals ONLY a pid re-read from that same call's snapshot.
  // See server-methods/session-attachments.ts for why there is deliberately no watchdog.
  ...sessionAttachmentsHandlers,
  ...systemHandlers,
  ...updateHandlers,
  ...nodeHandlers,
  ...nodePendingHandlers,
  ...pushHandlers,
  ...sendHandlers,
  ...usageHandlers,
  ...agentHandlers,
  ...agentsHandlers,
  ...forensicHandlers,
};

export async function handleGatewayRequest(
  opts: GatewayRequestOptions & { extraHandlers?: GatewayRequestHandlers },
): Promise<void> {
  const { req, respond, client, isWebchatConnect, context } = opts;
  // FORK 2026-08-04 — the ONLY observability the 185-method RPC surface has. Every core and
  // plugin-registered method funnels through here, so counting happens at this one chokepoint
  // and nowhere else; see rpc-observability.ts for why, and observability.md for the coverage
  // measurement that found this surface at 0/185. Registering the known method names here (not
  // from a list) keeps "never called" honest: the denominator is whatever actually exists.
  registerKnownRpcMethods(Object.keys(coreGatewayHandlers));
  if (opts.extraHandlers) registerKnownRpcMethods(Object.keys(opts.extraHandlers));
  const authError = authorizeGatewayMethod(req.method, client, req.params);
  if (authError) {
    noteRpcRefusal(req.method, "auth");
    respond(false, undefined, authError);
    return;
  }
  if (context.unavailableGatewayMethods?.has(req.method)) {
    noteRpcRefusal(req.method, "unavailable");
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, `${req.method} unavailable during gateway startup`, {
        retryable: true,
        retryAfterMs: 500,
        details: { method: req.method },
      }),
    );
    return;
  }
  if (CONTROL_PLANE_WRITE_METHODS.has(req.method)) {
    const budget = consumeControlPlaneWriteBudget({ client });
    if (!budget.allowed) {
      const actor = resolveControlPlaneActor(client);
      noteRpcRefusal(req.method, "rate-limit");
      context.logGateway.warn(
        `control-plane write rate-limited method=${req.method} ${formatControlPlaneActor(actor)} retryAfterMs=${budget.retryAfterMs} key=${budget.key}`,
      );
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          `rate limit exceeded for ${req.method}; retry after ${Math.ceil(budget.retryAfterMs / 1000)}s`,
          {
            retryable: true,
            retryAfterMs: budget.retryAfterMs,
            details: {
              method: req.method,
              limit: "3 per 60s",
            },
          },
        ),
      );
      return;
    }
  }
  const handler = opts.extraHandlers?.[req.method] ?? coreGatewayHandlers[req.method];
  if (!handler) {
    noteRpcRefusal(req.method, "unknown-method");
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, `unknown method: ${req.method}`),
    );
    return;
  }
  // Fired here — after the handler is RESOLVED and before it runs — so the count means "reached
  // its handler". Firing after `await` would silently undercount every method that throws, which
  // is precisely the population worth seeing.
  noteRpcDispatch(req.method);
  // FORK 2026-11-29: heavy reads wait for a slot of their class, and an equal call already waiting
  // answers this one (rpc-admission.ts). Cheap methods get no ticket and run as before.
  const ticket = getRpcAdmission()?.admit({
    method: req.method,
    params: req.params,
    client,
    isWebchatConnect: isWebchatConnect(client?.connect),
    respond,
  });
  if (ticket?.kind === "joined") {
    context.logGateway?.info?.(`[rpc-admission] ${req.method} answered by an equal waiting call`);
    await ticket.done;
    return;
  }
  if (ticket?.waited) {
    const waitStartedMs = Date.now();
    await ticket.ready;
    const waitedMs = Date.now() - waitStartedMs;
    if (waitedMs >= 1000) {
      context.logGateway?.info?.(`[rpc-admission] ${req.method} waited ${waitedMs} ms for a slot`);
    }
  }
  const answer = ticket?.respond ?? respond;
  const invokeHandler = () =>
    handler({
      req,
      params: (req.params ?? {}) as Record<string, unknown>,
      client,
      isWebchatConnect,
      respond: answer,
      context,
    });
  // FORK 2026-09-25 (logging.md §4.2) — the handler is TIMED at the same chokepoint, which is the
  // only place a per-method latency exists at all: the `⇄ res` line fires for slow and failed
  // calls only, so no percentile could ever be computed from it. Two stack slots and one Date.now()
  // pair per request; the per-minute rollup and the slow-call row are built in rpc-observability.ts.
  // The `finally` cannot swallow a rejection — it neither returns nor throws, and emitEvent is
  // documented never to throw (§7.5) — so a handler's error propagates exactly as before.
  const handlerStartedMs = Date.now();
  let completed = false;
  // FORK 2026-11-28: named for the stall watchdog (src/infra/main-thread-scope.ts).
  const threadScope = beginMainThreadScope("rpc", req.method);
  let thrown: unknown;
  try {
    // All handlers run inside a request scope so that plugin runtime
    // subagent methods (e.g. context engine tools spawning sub-agents
    // during tool execution) can dispatch back into the gateway.
    await withPluginRuntimeGatewayRequestScope({ context, client, isWebchatConnect }, () =>
      ticket
        ? ticket.runInSlot(() => runSyncSection("rpc", req.method, invokeHandler))
        : runSyncSection("rpc", req.method, invokeHandler),
    );
    completed = true;
  } catch (err) {
    thrown = err;
    throw err;
  } finally {
    ticket?.release(thrown);
    endMainThreadScope(threadScope);
    noteRpcHandlerDuration(req.method, Date.now() - handlerStartedMs, !completed);
  }
}
