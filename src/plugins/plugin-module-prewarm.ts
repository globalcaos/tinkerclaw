// FORK 2026-11-29: the plugin modules the first agent run imports, imported ahead of it in slices.
//
// The first agent run after a gateway start blocked the main thread for 5.2 s (Pi boot profile):
// building its tools and model hooks loads plugin registries the start did not, and most of that
// time is `require` of plugin modules this process has not imported yet (on Spark: 1.3 s of a 2 s
// first media-provider lookup, 0.5 s of it resolving package.json files). Every such require runs
// in one synchronous block.
//
// The gateway records each plugin module path the loader requires (in order) and writes the list
// to <state>/cache/plugin-module-paths.json. At the next start, once the reconnect storm is over,
// it imports the paths it has not loaded yet with `import()`, one per event-loop turn: resolution
// and file reads become async, each module graph evaluates on its own, and the later require of the
// same path finds it in the module cache. A path that no longer exists is skipped. Nothing is
// registered: importing a module only evaluates it, which the first run would have done anyway.
// OPENCLAW_PLUGIN_MODULE_PREWARM=0 turns both the recording and the import off.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
// Node built-ins only: native-module-require.ts, a leaf of the loader, imports this file.

const FILE_NAME = "plugin-module-paths.json";
const MAX_PATHS = 2000;
export const PLUGIN_MODULE_PREWARM_DELAY_MS = 100_000;

type RecorderState = {
  enabled: boolean;
  paths: Set<string>;
  file: string | null;
  writeTimer: ReturnType<typeof setTimeout> | null;
};

const recorder: RecorderState = { enabled: false, paths: new Set(), file: null, writeTimer: null };

function disabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  // Test gateways get neither the recording nor the import unless a test asks for them.
  return (
    env.OPENCLAW_PLUGIN_MODULE_PREWARM === "0" ||
    (Boolean(env.VITEST) && env.OPENCLAW_PLUGIN_MODULE_PREWARM !== "1")
  );
}

export function resolvePluginModulePathsFile(stateDir: string): string {
  return path.join(stateDir, "cache", FILE_NAME);
}

function writeRecorded(): void {
  recorder.writeTimer = null;
  if (!recorder.file) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(recorder.file), { recursive: true });
    const tmp = `${recorder.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, paths: [...recorder.paths] }), {
      mode: 0o600,
    });
    fs.renameSync(tmp, recorder.file);
  } catch {
    // Evidence for the next start, never a dependency of this one.
  }
}

/** The loader calls this after each successful native require of a plugin module. */
export function notePluginModuleRequired(modulePath: string): void {
  if (!recorder.enabled || recorder.paths.has(modulePath) || recorder.paths.size >= MAX_PATHS) {
    return;
  }
  recorder.paths.add(modulePath);
  if (!recorder.writeTimer) {
    recorder.writeTimer = setTimeout(writeRecorded, 30_000);
    recorder.writeTimer.unref?.();
  }
}

export function readRecordedPluginModulePaths(file: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      version?: number;
      paths?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.paths)) {
      return [];
    }
    return parsed.paths.filter((p): p is string => typeof p === "string" && path.isAbsolute(p));
  } catch {
    return [];
  }
}

export type PrewarmResult = {
  listed: number;
  imported: number;
  skipped: number;
  failed: number;
  ms: number;
};

/** Import `paths` one per event-loop turn; `alreadyLoaded` ones are skipped. */
export async function prewarmPluginModules(params: {
  paths: string[];
  alreadyLoaded?: ReadonlySet<string>;
  importModule?: (url: string) => Promise<unknown>;
  yieldTurn?: () => Promise<void>;
  exists?: (p: string) => boolean;
}): Promise<PrewarmResult> {
  const started = Date.now();
  const importModule = params.importModule ?? ((url: string) => import(url));
  const yieldTurn =
    params.yieldTurn ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const exists = params.exists ?? ((p: string) => fs.existsSync(p));
  const result: PrewarmResult = {
    listed: params.paths.length,
    imported: 0,
    skipped: 0,
    failed: 0,
    ms: 0,
  };
  for (const p of params.paths) {
    if (params.alreadyLoaded?.has(p) || !exists(p)) {
      result.skipped += 1;
      continue;
    }
    try {
      await importModule(pathToFileURL(p).href);
      result.imported += 1;
    } catch {
      // The loader will meet the same error, and report it, when it requires this path.
      result.failed += 1;
    }
    await yieldTurn();
  }
  result.ms = Date.now() - started;
  return result;
}

/**
 * Gateway start: record this process's plugin module requires for the next start, and import the
 * previous start's list after `delayMs` (past the 90 s reconnect window).
 */
export function startPluginModulePrewarm(params: {
  log: { info: (msg: string) => void };
  stateDir: string;
  delayMs?: number;
  env?: NodeJS.ProcessEnv;
}): void {
  if (disabledByEnv(params.env)) {
    return;
  }
  const file = resolvePluginModulePathsFile(params.stateDir);
  // Read before this process overwrites it with its own list.
  const previous = readRecordedPluginModulePaths(file);
  recorder.enabled = true;
  recorder.file = file;
  if (previous.length === 0) {
    return;
  }
  const timer = setTimeout(() => {
    void prewarmPluginModules({ paths: previous, alreadyLoaded: recorder.paths }).then((r) => {
      params.log.info(
        `[plugin-prewarm] imported ${r.imported} of ${r.listed} plugin module(s) in ${r.ms} ms ` +
          `(${r.skipped} already loaded or gone, ${r.failed} failed)`,
      );
    });
  }, params.delayMs ?? PLUGIN_MODULE_PREWARM_DELAY_MS);
  timer.unref?.();
}

export function resetPluginModulePrewarmForTest(): void {
  if (recorder.writeTimer) {
    clearTimeout(recorder.writeTimer);
  }
  recorder.enabled = false;
  recorder.paths = new Set();
  recorder.file = null;
  recorder.writeTimer = null;
}

export function flushPluginModulePathsForTest(): void {
  if (recorder.writeTimer) {
    clearTimeout(recorder.writeTimer);
  }
  writeRecorded();
}
