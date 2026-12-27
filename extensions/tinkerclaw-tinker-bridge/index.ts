/**
 * FORK: tinkerclaw-tinker-bridge (ClawHub: "cc-bridge") — plugin entry.
 *
 * Do NOT combine with tinkerclaw-harness-id (see README): harness-id refuses to
 * load while this plugin is enabled.
 *
 * Registers a new OpenClaw provider `claude-code` that drives the real
 * `claude` CLI as a persistent subprocess pool. Replaces the need for the
 * `anthropic` provider with OAuth gymnastics; inherits the Claude Code
 * subscription entitlement by using the binary Anthropic already blesses.
 *
 * Integration points:
 *   - provider id: "claude-code"
 *   - streaming: persistent subprocess per session, stream-json NDJSON
 *   - memory plugins: unchanged — they build the system prompt we forward
 *   - tool loop: unchanged — disabled inside claude, OpenClaw owns tools
 */
import { resolveDefaultAgentId } from "openclaw/plugin-sdk/agent-runtime";
import {
  definePluginEntry,
  type OpenClawPluginApi,
  type ProviderAuthContext,
  type ProviderAuthResult,
  type ProviderDiscoveryContext,
} from "openclaw/plugin-sdk/plugin-entry";
// FORK 2026-05-10: register the static-side runtime defaults (currently
// `timeoutSeconds: 600`) into the plugin overlay so the LLM idle watchdog
// resolves them without requiring `~/.openclaw/openclaw.json` to mirror
// the value. See `src/agents/plugin-provider-config-overlay.ts`.
import { registerPluginProviderConfigOverlay } from "openclaw/plugin-sdk/provider-config-overlay";
import { checkClaudeCredentials } from "./src/auth.js";
import { conversationInStore, publishBackgroundTasksSeam } from "./src/background-tasks.js";
import { buildClaudeCodeProviderConfig } from "./src/catalog.js";
import {
  DEFAULT_BINARY,
  DEFAULT_CWD,
  DEFAULT_DISALLOWED_TOOLS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  PROVIDER_ID,
  PROVIDER_LABEL,
} from "./src/defaults.js";
import { publishEvictSeam } from "./src/evict-seam.js";
import { resolveFractalGuardMode } from "./src/fractal-guard.js";
import { publishCameIn } from "./src/has-read.js";
import { rearmLimitResumes } from "./src/limit-resume.js";
import {
  armAdoptionScan,
  ensureAdoptionScan,
  registerBridgeDrainParticipant,
} from "./src/restart-reattach.js";
import { publishRewindSeam } from "./src/rewind-seam.js";
import { createClaudeCodeStreamFn } from "./src/stream.js";
import { claudeCodeThinkingProfile } from "./src/thinking-budget.js";
import { resolveWorkerIdleMs, setWorkerIdleMs } from "./src/worker-idle.js";
import {
  configureWorkerEndpoint,
  handleJarvisMcpRequest,
  handleWorkerRpcRequest,
  JARVIS_MCP_PATH,
  probeWorkerEndpoint,
  resolveWorkerMcpMode,
  setWorkerEndpointResolver,
  WORKER_RPC_PATH,
} from "./src/worker-mcp.js";
import { getPool } from "./src/worker-pool.js";
import { resolveBridgeTransport, setBridgeTransport } from "./src/worker-transport.js";
import { setWorkerMcpMode } from "./src/worker.js";

type TinkerBridgeConfig = {
  binary?: string;
  cwd?: string;
  disallowedTools?: string[];
  warmOnBoot?: string[];
  transport?: "pipe" | "file";
  /** FORK 2026-10-25 (src/fractal-guard.ts): "enforce" (default) | "watch" | "off". */
  fractalGuard?: string;
  /** FORK 2026-11-29 (src/worker-mcp.ts): "http" (default) | "stdio". */
  workerMcp?: string;
  /** FORK 2026-11-29 (src/worker-idle.ts): ms with no turn before a chat worker stops; 0 = never. */
  idleMs?: number;
};

export default definePluginEntry({
  id: "tinkerclaw-tinker-bridge",
  name: "cc-bridge",
  description: "FORK: drives the real claude CLI as a persistent subprocess provider.",
  register(api: OpenClawPluginApi) {
    const pluginConfig = (api.pluginConfig ?? {}) as TinkerBridgeConfig;
    const binary = pluginConfig.binary?.trim() || DEFAULT_BINARY;
    const cwd = pluginConfig.cwd?.trim() || DEFAULT_CWD;
    // FORK 2026-12-22: the configured list replaces the default, an empty one too (nothing disabled).
    const disallowedTools = Array.isArray(pluginConfig.disallowedTools)
      ? pluginConfig.disallowedTools
      : DEFAULT_DISALLOWED_TOOLS;
    const fractalGuard = resolveFractalGuardMode(pluginConfig.fractalGuard);

    // FORK 2026-05-10: surface the tinker-bridge runtime defaults to the LLM idle
    // watchdog. `applyConfiguredProviderOverrides` reads `timeoutSeconds` off
    // `cfg.models.providers["claude-code"]`; the overlay merges this value in
    // when the user hasn't set it explicitly in openclaw.json, so heavy tool
    // chains don't SIGTERM at the 120s default.
    registerPluginProviderConfigOverlay(PROVIDER_ID, {
      timeoutSeconds: Math.floor(DEFAULT_REQUEST_TIMEOUT_MS / 1000),
    });

    api.registerProvider({
      id: PROVIDER_ID,
      label: PROVIDER_LABEL,
      envVars: ["CLAUDE_CODE_BINARY", "CLAUDE_CODE_CWD"],
      auth: [
        {
          id: "oauth",
          label: "Claude Code OAuth",
          hint: "Uses ~/.claude/.credentials.json (run `claude` once to log in) or CLAUDE_CODE_OAUTH_TOKEN",
          kind: "custom",
          run: async (_ctx: ProviderAuthContext): Promise<ProviderAuthResult> => {
            const status = checkClaudeCredentials();
            if (!status.ok) {
              throw new Error(`Claude Code OAuth not ready: ${status.reason}`);
            }
            return {
              profiles: [
                {
                  profileId: "claude-code:oauth",
                  credential: {
                    kind: "synthetic",
                    provider: PROVIDER_ID,
                    apiKey: "claude-code-oauth",
                    source: status.source,
                    mode: "oauth",
                  } as unknown as ProviderAuthResult["profiles"][number]["credential"],
                },
              ],
            };
          },
        },
      ],
      discovery: {
        order: "late",
        run: async (_ctx: ProviderDiscoveryContext) => {
          return { provider: buildClaudeCodeProviderConfig() };
        },
      },
      createStreamFn: ({ model }) => {
        // OpenClaw calls this once per provider-model pair at request time.
        // We build a stream fn that routes to the per-session worker pool.
        return createClaudeCodeStreamFn({
          binary,
          cwd,
          disallowedTools,
          fractalGuard,
          sessionKey: (model as unknown as { sessionKey?: string }).sessionKey,
        });
      },
      resolveSyntheticAuth: () => ({
        apiKey: "claude-code-oauth",
        source: "tinkerclaw-tinker-bridge (synthetic OAuth marker)",
        mode: "oauth",
      }),
      shouldDeferSyntheticProfileAuth: ({ resolvedApiKey }) =>
        resolvedApiKey?.trim() === "claude-code-oauth",
      buildUnknownModelHint: () =>
        "Claude Code bridge requires a logged-in `claude` CLI on this host. " +
        "Run `claude` once interactively to populate ~/.claude/.credentials.json.",
      // FORK 2026-06-19: expose the full 7-level thinking profile (…high, xhigh,
      // max) so the Tinker effort slider's top stops are admitted. Core's
      // BASE_THINKING_LEVELS stops at `high` and never admits `max`; a provider
      // profile is used verbatim, so this is the non-deprecated way to widen the
      // ceiling for claude-code. tinker-bridge already budgets these levels
      // (thinkLevelToMaxThinkingTokens). Default is omitted on purpose.
      resolveThinkingProfile: () => claudeCodeThinkingProfile(),
    });

    // FORK 2026-12-23 (bug id transport-falls-back-to-pipes): all below is one for the process. The core also loads the plugin to
    // look something up, after a failed turn even with an empty config, and that load reset it for the gateway at work.
    if (api.registrationMode !== "full") {
      return;
    }

    // FORK 2026-09-30 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b): a gateway restart that cuts no
    // Claude turn. On the file transport (worker-transport.ts) the restart drain freezes each
    // worker at an API-call boundary and the next gateway adopts it and resumes the turn
    // (restart-reattach.ts). Workers a file-transport gateway left are adopted whichever transport
    // is configured now, so switching back to "pipe" strands nothing.
    setBridgeTransport(resolveBridgeTransport(pluginConfig.transport));
    // FORK 2026-11-29 (src/worker-mcp.ts): the gateway serves each worker's `jarvis` tools and its
    // plan calls on loopback, so no worker starts the two-process stdio helper. The endpoint is
    // probed before a worker is told to use it; until it answers, workers start the old way.
    // FORK 2026-12-22 (bug id worker-route-off-in-stdio-mode): the mode says only what a NEW worker is told. The routes
    // are there in both: a worker of a gateway in the other mode is adopted and goes on calling them.
    const workerMcpMode = resolveWorkerMcpMode(pluginConfig.workerMcp);
    setWorkerMcpMode(workerMcpMode);
    setWorkerIdleMs(resolveWorkerIdleMs(pluginConfig.idleMs));
    api.registerHttpRoute({
      path: JARVIS_MCP_PATH,
      auth: "plugin",
      match: "exact",
      handler: handleJarvisMcpRequest,
    });
    api.registerHttpRoute({
      path: WORKER_RPC_PATH,
      auth: "plugin",
      match: "exact",
      handler: handleWorkerRpcRequest,
    });
    // The auth helper is loaded on first use, not at register(): its module graph includes the
    // protocol validators, which the gateway has loaded already and a CLI command that loads
    // plugins should not pay for.
    const endpointParams = async (port?: number) => {
      const [{ resolveGatewayAuth }, { resolveGatewayPort }] = await Promise.all([
        import("openclaw/plugin-sdk/gateway-runtime"),
        import("openclaw/plugin-sdk/core"),
      ]);
      const auth = resolveGatewayAuth({
        authConfig: api.config.gateway?.auth,
        env: process.env,
      });
      return {
        port: port ?? resolveGatewayPort(api.config, process.env),
        authMode: auth.mode,
        token: auth.token,
        password: auth.password,
      };
    };
    // FORK 2026-12-08 (bug-log `worker-mcp-never-armed`): a worker spawned after the server
    // listens but before gateway_start (which waits for every channel and sidecar) arms the
    // endpoint from the same config the gateway reads; the probe still decides.
    setWorkerEndpointResolver(() => endpointParams());
    // gateway_start runs only in the gateway, with the port it listens on, and only for a plugin in
    // the gateway's startup registry (openclaw.plugin.json `activation.onStartup`).
    api.on("gateway_start", async (event) => {
      try {
        configureWorkerEndpoint(await endpointParams(event.port));
        if (workerMcpMode === "http") {
          void probeWorkerEndpoint();
        }
      } catch (err) {
        api.logger.warn(
          `[jarvis-mcp] worker endpoint not configured, workers start the stdio helper: ${String(err)}`,
        );
      }
    });
    // FORK 2026-10-22: Rewind (amygdala2.rewind) moves a tab to a truncated copy of its claude-cli session through this.
    publishRewindSeam();
    // FORK 2026-11-03: EVICT on the claude-code lane (sessions.compact { keepFraction }) moves a chat to an evicted fork.
    publishEvictSeam();
    // FORK 2026-10-25: each chat's live background tasks, for the page's rows and the Fractal wait.
    publishBackgroundTasksSeam(
      getPool,
      () => resolveDefaultAgentId(api.config),
      (session) => conversationInStore(session, api.config.session?.store),
    );
    registerBridgeDrainParticipant(getPool);
    // Runs on first need (boot recovery, the first bridge turn); gateway_start is the backstop for
    // a boot with nothing to recover and no turn, so idle leftovers are still adopted.
    armAdoptionScan(getPool);
    // FORK 2026-12-23: after a restart the prompt ledger asks which prompts claude had read.
    publishCameIn();
    api.on("gateway_start", async () => {
      getPool().going = false; // FORK 2026-12-22: without a supervisor a restart stays in this process, with its pool
      await ensureAdoptionScan();
    });
    // FORK 2026-12-22 (bug id daily-reset-counts-as-new): a new session that nobody asked for (four in the morning, an idle
    // time, a compaction) is no `/new`. The one that goes is named here, before the first run of the new one.
    api.on("session_end", async ({ sessionId, nextSessionId, reason }) => {
      if (nextSessionId && reason !== "new" && reason !== "reset" && reason !== "deleted") {
        await ensureAdoptionScan(); // a worker of the last gateway has to know it too
        getPool().conversationGoesOn(sessionId, nextSessionId);
      }
    });
    // FORK 2026-10-09: wakes armed for chats a usage limit stopped live on disk; a restart between
    // the limit and its reset must not drop them (limit-resume.ts).
    api.on("gateway_start", () => {
      rearmLimitResumes();
    });

    // warmOnBoot is declared in config-schema but deferred: the system prompt
    // is assembled per-turn by memory plugins, and the current pool only
    // honors the prompt from the first spawn. Pre-warming needs the pool to
    // detect a prompt change and respawn with the new one. Tracked as
    // follow-up work; eagerly reading the config now would be misleading.
    void pluginConfig.warmOnBoot;
  },
});
