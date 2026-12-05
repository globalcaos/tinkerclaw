/**
 * FORK 2026-11-29: the read stage of the config, for a process that only talks to the gateway. Moved
 * here from src/mcp/jarvis-tools-serve.ts so `openclaw gateway call` can use it as well.
 */
import fs from "node:fs";
import JSON5 from "json5";
import { loadDotEnv } from "../infra/dotenv.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  loadShellEnvFallback,
  resolveShellEnvFallbackTimeoutMs,
  shouldDeferShellEnvFallback,
  shouldEnableShellEnvFallback,
} from "../infra/shell-env.js";
import { isRecord } from "../utils.js";
import { resolveConfigEnvVars } from "./env-substitution.js";
import { applyConfigEnvVars } from "./env-vars.js";
import { resolveConfigIncludes } from "./includes.js";
import { resolveConfigPath, resolveStateDir } from "./paths.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export type GatewayClientConfig = { config: OpenClawConfig; configPath: string };

/**
 * FORK 2026-10-29 — the config read a gateway client needs, and nothing more. Written for the
 * `mcp tools` bridge (src/mcp/jarvis-tools-serve.ts); FORK 2026-11-29: `gateway call` uses it too. It runs the read
 * stage of src/config/io.ts in the same order and through the same helpers: .env hydration,
 * JSON5, `$include` (resolveConfigIncludes, with its file guards), `config.env`, `${VAR}` (a
 * missing var is a warning, as in loadConfig), then finalizeLoadedRuntimeConfig's second
 * `config.env` pass and its opt-in login-shell fallback, which can supply
 * OPENCLAW_GATEWAY_TOKEN and OPENCLAW_GATEWAY_PASSWORD.
 *
 * It skips what getRuntimeConfig() adds on top. None of it reaches the gateway URL or auth:
 * - legacy and doctor rule collection (it loaded a whole channel plugin) and the runtime legacy
 *   migrations, whose gateway rules only rewrite gateway.bind host aliases (display text here)
 *   and seed controlUi origins;
 * - validation and the plugin metadata snapshot: neither the gateway nor the secrets schema has
 *   defaults, and the gateway, which validated the config it runs, refuses a wrong token at the
 *   first /tools/list;
 * - defaults materialization: no default touches gateway.* or secrets.*, and SecretRef file and
 *   exec paths expand `~` in src/secrets/resolve.ts;
 * - read-time recovery and the plugin-install migration, both of which write files. A proxy
 *   that every worker spawns must never rewrite the config.
 *
 * Declared twin: io.ts keeps this stage in private helpers (resolveConfigIncludesForRead,
 * resolveConfigForRead). The collapse is to export that stage from io.ts and call it here.
 */
export async function readGatewayClientConfig(): Promise<GatewayClientConfig> {
  const env = process.env;
  loadDotEnv({ quiet: true });
  const configPath = resolveConfigPath(env, resolveStateDir(env));
  let parsed: unknown = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf-8");
    try {
      parsed = JSON5.parse(raw);
    } catch (err) {
      throw new Error(`config ${configPath} is not valid JSON5: ${formatErrorMessage(err)}`, {
        cause: err,
      });
    }
  }
  const included = resolveConfigIncludes(parsed, configPath);
  if (isRecord(included)) {
    applyConfigEnvVars(included as OpenClawConfig, env);
  }
  const resolved = resolveConfigEnvVars(included, env, {
    onMissing: (warning) => {
      process.stderr.write(
        `openclaw: missing env var "${warning.varName}" at ${warning.configPath}\n`,
      );
    },
  });
  const config: OpenClawConfig = isRecord(resolved) ? (resolved as OpenClawConfig) : {};
  applyConfigEnvVars(config, env);
  const shellEnv = config.env?.shellEnv;
  if (
    (shouldEnableShellEnvFallback(env) || shellEnv?.enabled === true) &&
    !shouldDeferShellEnvFallback(env)
  ) {
    // The expected-key list walks the plugin manifest registry, so it loads only on this
    // opt-in path.
    const { resolveShellEnvExpectedKeys } = await import("./shell-env-expected-keys.js");
    loadShellEnvFallback({
      enabled: true,
      env,
      expectedKeys: resolveShellEnvExpectedKeys(env),
      logger: { warn: (message) => process.stderr.write(`openclaw: ${message}\n`) },
      timeoutMs: shellEnv?.timeoutMs ?? resolveShellEnvFallbackTimeoutMs(env),
    });
  }
  return { config, configPath };
}
