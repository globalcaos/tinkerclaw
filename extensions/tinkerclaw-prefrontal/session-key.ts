import { resolveSessionAgentIds } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { canonicalizeMainSessionAlias } from "openclaw/plugin-sdk/session-store-runtime";

/**
 * The full key of a chat, which its plan is kept under. A tab names its chat without the agent (`tinker:x`), but the
 * gateway gives every turn the full key (`agent:main:tinker:x`). A short key becomes the one the gateway makes of it
 * (`resolveSessionStoreKey`); a full one stays as it is.
 */
export function fullSessionKey(key: string, config: OpenClawConfig = {}): string {
  if (/^(?:agent:|(?:global|unknown)$)/.test(key)) {
    return key;
  }
  const agentId = resolveSessionAgentIds({ config }).defaultAgentId;
  return canonicalizeMainSessionAlias({
    cfg: config,
    agentId,
    sessionKey: `agent:${agentId}:${key.toLowerCase()}`,
  });
}
