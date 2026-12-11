/**
 * FORK: tinkerclaw-heavy-guard — plugin entry (offload v2, 2026-12-08).
 *
 * A before_tool_call guard for shell tools (exec, and the names a codex harness relays): heavy work a model starts on
 * the gateway's machine is refused with the exact command that runs it elsewhere. The rules are data in a file the
 * owner keeps (config rulesPath, default ~/.openclaw/heavy-rules.json; a sample ships beside this file); the host
 * registry is pigov's state.json. Without a rules file, or with the off file or OPENCLAW_HEAVY_GUARD=off, every
 * command runs.
 */
import { definePluginEntry, type OpenClawPluginApi } from "./api.js";
import { createHeavyGuard, type HeavyGuardConfig } from "./src/guard.js";

export default definePluginEntry({
  id: "tinkerclaw-heavy-guard",
  name: "Heavy Guard",
  description:
    "FORK: refuses heavy shell commands (builds, test suites, encodes, renders, containers) on the gateway's machine and names the command that runs them on a bigger one.",
  register(api: OpenClawPluginApi) {
    const cfg = (api.pluginConfig ?? {}) as HeavyGuardConfig;
    const guard = createHeavyGuard(cfg, { log: (msg) => api.logger.info(`[heavy-guard] ${msg}`) });
    api.on("before_tool_call", (event, ctx) => guard(event, ctx));
  },
});
