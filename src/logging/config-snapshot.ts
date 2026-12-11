// FORK 2026-12-08 (offload v2, round R3): every log line used to resolve the logging config
// several times (file settings, console settings, each redaction call), and each resolution ran
// `resolveConfigPath` with its existsSync probes: ~1 s of the gateway's main thread in a 47.7 s
// profile on the Pi. This module resolves it once and hands out the same snapshot until something
// that could change the answer changes.
//
// It imports nothing at runtime: the callers pass their own `readLoggingConfig` and logger
// override, so the snapshot always reads through the caller's binding (a shared-module test
// runner can hand this module to a file whose `./config.js` is mocked differently).
import type { OpenClawConfig } from "../config/types.openclaw.js";

export type LoggingConfig = OpenClawConfig["logging"] | undefined;
export type LoggingConfigReader = () => LoggingConfig;

/**
 * How long one snapshot is trusted before the config path is resolved again. `readLoggingConfig`
 * keeps the parsed `logging` block per config path for the whole process, so the only thing a
 * re-check can find is a different path (a config file that appeared or moved): the logger sees
 * it within this window instead of on the very next line.
 */
export const LOGGING_CONFIG_RECHECK_MS = 1_000;

export type LoggingConfigSnapshot = {
  readonly at: number;
  readonly generation: number;
  readonly override: unknown;
  readonly configPathEnv: string | undefined;
  readonly stateDirEnv: string | undefined;
  readonly logLevelEnv: string | undefined;
  /** The `logging` block, read on first use through the caller's reader. */
  readonly config: (reader: LoggingConfigReader) => LoggingConfig;
};

let generation = 0;
let current: LoggingConfigSnapshot | null = null;

/**
 * Drop the snapshot so the next log line resolves the logging config again. Called by
 * `resetLogger`/`setLoggerOverride`; a config reload that wants logging changes applied at once
 * calls it too.
 */
export function invalidateLoggingConfigSnapshot(): void {
  generation += 1;
  current = null;
}

function lazyLoggingConfig(): (reader: LoggingConfigReader) => LoggingConfig {
  let readWith: LoggingConfigReader | null = null;
  let value: LoggingConfig;
  return (reader) => {
    if (readWith !== reader) {
      value = reader();
      readWith = reader;
    }
    return value;
  };
}

/**
 * The logging config as of at most `LOGGING_CONFIG_RECHECK_MS` ago. A new snapshot (a new object,
 * so callers can key their own memos on its identity) is made when the window has passed, after
 * `invalidateLoggingConfigSnapshot`, or when an input the old one was built from changed: the
 * logger override, `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR` or `OPENCLAW_LOG_LEVEL`.
 */
export function getLoggingConfigSnapshot(override: unknown): LoggingConfigSnapshot {
  const now = Date.now();
  const env = process.env;
  const snapshot = current;
  if (
    snapshot !== null &&
    snapshot.generation === generation &&
    now >= snapshot.at &&
    now - snapshot.at < LOGGING_CONFIG_RECHECK_MS &&
    snapshot.override === override &&
    snapshot.configPathEnv === env.OPENCLAW_CONFIG_PATH &&
    snapshot.stateDirEnv === env.OPENCLAW_STATE_DIR &&
    snapshot.logLevelEnv === env.OPENCLAW_LOG_LEVEL
  ) {
    return snapshot;
  }
  const next: LoggingConfigSnapshot = {
    at: now,
    generation,
    override,
    configPathEnv: env.OPENCLAW_CONFIG_PATH,
    stateDirEnv: env.OPENCLAW_STATE_DIR,
    logLevelEnv: env.OPENCLAW_LOG_LEVEL,
    config: lazyLoggingConfig(),
  };
  current = next;
  return next;
}
