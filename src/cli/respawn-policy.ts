import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { getCommandPositionalsWithRootOptions } from "./argv.js";

const GATEWAY_RUN_BOOLEAN_FLAGS = [
  "--allow-unconfigured",
  "--claude-cli-logs",
  "--cli-backend-logs",
  "--compact",
  "--dev",
  "--force",
  "--raw-stream",
  "--reset",
  "--tailscale-reset-on-exit",
  "--verbose",
] as const;

const GATEWAY_RUN_VALUE_FLAGS = [
  "--auth",
  "--bind",
  "--password",
  "--password-file",
  "--port",
  "--raw-stream-path",
  "--tailscale",
  "--token",
  "--ws-log",
] as const;

function isForegroundGatewayRunArgv(argv: string[]): boolean {
  const positionals = getCommandPositionalsWithRootOptions(argv, {
    commandPath: ["gateway"],
    booleanFlags: GATEWAY_RUN_BOOLEAN_FLAGS,
    valueFlags: GATEWAY_RUN_VALUE_FLAGS,
  });
  if (!positionals) {
    return false;
  }
  return positionals.length === 0 || (positionals.length === 1 && positionals[0] === "run");
}

// FORK 2026-11-29: `mcp tools`, the stdio proxy Claude Code starts for the `jarvis` server, talks
// only to the loopback gateway over plain HTTP. It needs neither the CA bundle nor the warning flag
// the respawn adds, and the respawn made it two Node processes (the launcher alone held 72 MB).
function isMcpToolsArgv(commandPath: string[]): boolean {
  return commandPath[0] === "mcp" && commandPath[1] === "tools";
}

export function shouldSkipRespawnForArgv(argv: string[]): boolean {
  const invocation = resolveCliArgvInvocation(argv);
  return (
    invocation.hasHelpOrVersion ||
    (invocation.primary === "gateway" && isForegroundGatewayRunArgv(argv)) ||
    isMcpToolsArgv(invocation.commandPath)
  );
}
