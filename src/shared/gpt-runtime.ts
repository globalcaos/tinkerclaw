// FORK 2026-12-08 (offload v2, lane G) — which runtime runs a GPT turn Thalamus chose.
//
// The Thalamus board, the peers, the seat meter and the effort ladders all name ChatGPT-seat models
// `openai-codex/<id>`. That key used to mean one thing at run time: the embedded (PI) runner, inside
// the gateway process. With `OPENCLAW_GPT_RUNTIME=codex` (the default) the same model runs as
// `codex/<id>` instead: the codex app-server harness, whose app-server lives in its own systemd unit
// (`codex-app-server.service`, scripts/codex-app-server-unit.mjs), so the turn's model loop, tool
// calls and shell children leave the gateway's event loop and cgroup. `embedded` keeps the old path.
//
// One rule, applied only at the router's OUTPUT (the route Thalamus publishes, its chain and panel,
// a subagent leaf): the board keeps `openai-codex/<id>` everywhere inside, so no table is doubled.
// A model the user named or pinned never passes through here and stays exactly as named.
// Both keys spend the same ChatGPT seat (thalamus-supply.ts maps `codex` to the `openai` supply).
//
// The codex runtime needs the app-server UNIT: `plugins.entries.codex.config.appServer` with
// `transport: "websocket"` and a `url`. Without it the codex harness would spawn the managed codex
// binary inside the gateway (stdio), the very place this flag exists to leave, and that binary may
// not serve the routed model at all: the turn throws and model fallback moves it to the Claude rung,
// silently, on every GPT turn (review 2026-12-08). So `codex` is earned by configuration; the env
// can only turn it off.

export type GptRuntime = "codex" | "embedded";

export const GPT_RUNTIME_ENV = "OPENCLAW_GPT_RUNTIME";

const BOARD_PROVIDER = "openai-codex";
const HARNESS_PROVIDER = "codex";

/** The slice of the gateway config this module reads; structural, so any config object fits. */
export type GptRuntimeConfig = {
  plugins?: {
    enabled?: boolean;
    entries?: Record<string, { enabled?: boolean; config?: unknown } | undefined>;
  };
};

/** True when the codex plugin is on and points at an app-server over a websocket URL. */
export function isCodexAppServerUnitConfigured(config: GptRuntimeConfig | undefined): boolean {
  if (config?.plugins?.enabled === false) {
    return false;
  }
  const entry = config?.plugins?.entries?.[HARNESS_PROVIDER];
  if (!entry || entry.enabled === false) {
    return false;
  }
  const appServer = (entry.config as { appServer?: { transport?: unknown; url?: unknown } } | null)
    ?.appServer;
  return (
    appServer?.transport === "websocket" &&
    typeof appServer.url === "string" &&
    /^wss?:\/\/\S+$/i.test(appServer.url.trim())
  );
}

/**
 * `codex` only when the app-server unit is configured AND the env does not ask for `embedded`.
 * No config (a caller that has none) is `embedded`: the safe side never leaves the old path.
 */
export function resolveGptRuntime(
  config: GptRuntimeConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): GptRuntime {
  if (env[GPT_RUNTIME_ENV]?.trim().toLowerCase() === "embedded") {
    return "embedded";
  }
  return isCodexAppServerUnitConfigured(config) ? "codex" : "embedded";
}

function splitKey(key: string): { provider: string; model: string } | undefined {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash >= key.length - 1) {
    return undefined;
  }
  return { provider: key.slice(0, slash).trim().toLowerCase(), model: key.slice(slash + 1) };
}

/** The key a ROUTED GPT model runs under: `openai-codex/<id>` → `codex/<id>` on the codex runtime. */
export function toGptRuntimeKey(key: string, runtime: GptRuntime): string {
  if (runtime !== "codex") {
    return key;
  }
  const parts = splitKey(key);
  return parts?.provider === BOARD_PROVIDER ? `${HARNESS_PROVIDER}/${parts.model}` : key;
}

/** The provider a routed GPT model runs under (same rule as `toGptRuntimeKey`, provider half). */
export function toGptRuntimeProvider(provider: string, runtime: GptRuntime): string {
  return runtime === "codex" && provider.trim().toLowerCase() === BOARD_PROVIDER
    ? HARNESS_PROVIDER
    : provider;
}

/** Back to the board's name: `codex/<id>` → `openai-codex/<id>`. Other keys unchanged. */
export function toGptBoardKey(key: string): string {
  const parts = splitKey(key);
  return parts?.provider === HARNESS_PROVIDER ? `${BOARD_PROVIDER}/${parts.model}` : key;
}

/** The other runtime's name for the same ChatGPT-seat model, or undefined for any other key. */
export function gptRuntimeTwinKey(key: string): string | undefined {
  const parts = splitKey(key);
  if (parts?.provider === BOARD_PROVIDER) {
    return `${HARNESS_PROVIDER}/${parts.model}`;
  }
  if (parts?.provider === HARNESS_PROVIDER) {
    return `${BOARD_PROVIDER}/${parts.model}`;
  }
  return undefined;
}
