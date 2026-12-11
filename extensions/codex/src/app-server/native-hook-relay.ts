import type {
  NativeHookRelayEvent,
  NativeHookRelayRegistrationHandle,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { JsonObject, JsonValue } from "./protocol.js";

export const CODEX_NATIVE_HOOK_RELAY_EVENTS = [
  "pre_tool_use",
  "post_tool_use",
  "permission_request",
  "before_agent_finalize",
] as const satisfies readonly NativeHookRelayEvent[];

type CodexHookEventName = "PreToolUse" | "PostToolUse" | "PermissionRequest" | "Stop";

const CODEX_HOOK_EVENT_BY_NATIVE_EVENT: Record<NativeHookRelayEvent, CodexHookEventName> = {
  pre_tool_use: "PreToolUse",
  post_tool_use: "PostToolUse",
  permission_request: "PermissionRequest",
  before_agent_finalize: "Stop",
};

export function buildCodexNativeHookRelayConfig(params: {
  relay: NativeHookRelayRegistrationHandle;
  events?: readonly NativeHookRelayEvent[];
  hookTimeoutSec?: number;
}): JsonObject {
  const events = params.events?.length ? params.events : CODEX_NATIVE_HOOK_RELAY_EVENTS;
  const config: JsonObject = {
    "features.codex_hooks": true,
    // FORK 2026-12-08 (offload v2 review): codex 0.172 runs a configured hook only once the user has
    // trusted it (`hooks.state.<hook>.trusted_hash`); an untrusted one is skipped without a word, so
    // no relayed refusal ever arrived (scratch probe 2026-12-08: the hook ran 0 times without this
    // key, every time with it). These hooks are written by the gateway for its own relay, per run.
    bypass_hook_trust: true,
  };
  for (const event of events) {
    const codexEvent = CODEX_HOOK_EVENT_BY_NATIVE_EVENT[event];
    config[`hooks.${codexEvent}`] = [
      {
        matcher: null,
        hooks: [
          {
            type: "command",
            command: params.relay.commandForEvent(event),
            timeout: normalizeHookTimeoutSec(params.hookTimeoutSec),
            async: false,
            statusMessage: "OpenClaw native hook relay",
          },
        ],
      },
    ] satisfies JsonValue;
  }
  return config;
}

export function buildCodexNativeHookRelayDisabledConfig(): JsonObject {
  return {
    "features.codex_hooks": false,
    "hooks.PreToolUse": [],
    "hooks.PostToolUse": [],
    "hooks.PermissionRequest": [],
    "hooks.Stop": [],
  };
}

/**
 * FORK 2026-12-08 (offload v2): codex kills a hook at this timeout. The relay client waits for the
 * gateway until `CODEX_NATIVE_HOOK_RELAY_DEADLINE_MS`, counted from its own process start, and then
 * answers itself (src/agents/harness/native-hook-relay-socket.ts: a late gateway = allowed and
 * logged; a gone gateway = the relay's refusal). The 5 s margin lets the client's answer, not the
 * kill, decide the tool call. 25 s rides out the event-loop stalls of a loaded reference Pi
 * (several seconds, several times a minute on 2026-12-08) without failing the call.
 */
export const CODEX_NATIVE_HOOK_DEFAULT_TIMEOUT_SEC = 30;
export const CODEX_NATIVE_HOOK_RELAY_DEADLINE_MS = 25_000;

function normalizeHookTimeoutSec(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : CODEX_NATIVE_HOOK_DEFAULT_TIMEOUT_SEC;
}
