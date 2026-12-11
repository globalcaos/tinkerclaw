import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { resolveBundledPluginsDir } from "./bundled-dir.js";
import { normalizePluginsConfig } from "./config-state.js";
import { hasOptionalMissingPluginManifestFile } from "./installed-plugin-index-manifest.js";
import {
  getPersistedInstalledPluginIndexWriteGeneration,
  inspectPersistedInstalledPluginIndex,
  readPersistedInstalledPluginIndexSync,
  resolveInstalledPluginIndexStorePath,
  refreshPersistedInstalledPluginIndex,
  type InstalledPluginIndexStoreInspection,
  type InstalledPluginIndexStoreOptions,
} from "./installed-plugin-index-store.js";
import {
  getInstalledPluginRecord,
  extractPluginInstallRecordsFromInstalledPluginIndex,
  isInstalledPluginEnabled,
  listInstalledPluginRecords,
  loadInstalledPluginIndex,
  resolveInstalledPluginIndexPolicyHash,
  type InstalledPluginIndex,
  type InstalledPluginIndexRecord,
  type LoadInstalledPluginIndexParams,
  type RefreshInstalledPluginIndexParams,
} from "./installed-plugin-index.js";
import { resolvePluginCacheInputs } from "./roots.js";

export type PluginRegistrySnapshot = InstalledPluginIndex;
export type PluginRegistryRecord = InstalledPluginIndexRecord;
export type PluginRegistryInspection = InstalledPluginIndexStoreInspection;
export type PluginRegistrySnapshotSource = "provided" | "persisted" | "derived";
export type PluginRegistrySnapshotDiagnosticCode =
  | "persisted-registry-disabled"
  | "persisted-registry-missing"
  | "persisted-registry-stale-policy"
  | "persisted-registry-stale-source";

export type PluginRegistrySnapshotDiagnostic = {
  level: "info" | "warn";
  code: PluginRegistrySnapshotDiagnosticCode;
  message: string;
};

export type PluginRegistrySnapshotResult = {
  snapshot: PluginRegistrySnapshot;
  source: PluginRegistrySnapshotSource;
  diagnostics: readonly PluginRegistrySnapshotDiagnostic[];
};

// FORK 2026-10-15 (bug-log `stale-plugin-registry-rebuild-storm`): was 1 s. With a stale persisted registry every
// embedded run past that second rebuilt the index from every manifest on the gateway's one thread (39% of it). The
// key already carries the config's policy hash, roots and load paths, so a plugin config change still misses.
const DERIVED_SNAPSHOT_CACHE_MS = 60_000;
// One line per fallback reason per process: the stale verdict used to be returned and never logged, so the registry
// sat stale from 2026-09-23 to 2026-10-15 without a trace.
const warnedFallbackCodes = new Set<string>();
const log = createSubsystemLogger("plugins/registry");
// `writeGeneration` (FORK 2026-12-08, §14-R1): a persisted index written by this process (an install, an
// uninstall, a refresh) drops every derived result made before it, instead of serving it out its minute.
const derivedSnapshotCache = new Map<
  string,
  { expiresAt: number; writeGeneration: number; result: PluginRegistrySnapshotResult }
>();

export function clearPluginRegistrySnapshotCache(): void {
  derivedSnapshotCache.clear();
  comparablePathCache.clear();
  persistedSourceCheckMemo = new WeakMap();
}

export const DISABLE_PERSISTED_PLUGIN_REGISTRY_ENV = "OPENCLAW_DISABLE_PERSISTED_PLUGIN_REGISTRY";

function formatDeprecatedPersistedRegistryDisableWarning(): string {
  return `${DISABLE_PERSISTED_PLUGIN_REGISTRY_ENV} is a deprecated break-glass compatibility switch; use \`openclaw plugins registry --refresh\` or \`openclaw doctor --fix\` to repair registry state.`;
}

export type LoadPluginRegistryParams = LoadInstalledPluginIndexParams &
  InstalledPluginIndexStoreOptions & {
    index?: PluginRegistrySnapshot;
    preferPersisted?: boolean;
  };

export type GetPluginRecordParams = LoadPluginRegistryParams & {
  pluginId: string;
};

function hasEnvFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim().toLowerCase();
  return Boolean(value && value !== "0" && value !== "false" && value !== "no");
}

// FORK 2026-12-08 (bug-log `plugin-registry-key-stat-storm`, turn-latency.md §14-R1): the check below ran up to four
// existsSync per enabled plugin on every persisted-registry lookup (200 ms of a 47.7 s profile on the Pi). The
// persisted index is now one object per file version (installed-plugin-index-store.ts), so the verdict is kept per
// index object for PERSISTED_SOURCE_RECHECK_MS. A plugin's files deleted by hand, without an uninstall or a
// refresh, are noticed within the window; an uninstall or refresh rewrites the index, a new object, checked at once.
const PERSISTED_SOURCE_RECHECK_MS = 5_000;
let persistedSourceCheckMemo = new WeakMap<
  InstalledPluginIndex,
  { missing: boolean; expiresAt: number }
>();

function hasMissingPersistedPluginSourceCached(index: InstalledPluginIndex): boolean {
  const now = Date.now();
  const memo = persistedSourceCheckMemo.get(index);
  if (memo && memo.expiresAt > now) {
    return memo.missing;
  }
  const missing = hasMissingPersistedPluginSource(index);
  persistedSourceCheckMemo.set(index, { missing, expiresAt: now + PERSISTED_SOURCE_RECHECK_MS });
  return missing;
}

function hasMissingPersistedPluginSource(index: InstalledPluginIndex): boolean {
  return index.plugins.some((plugin) => {
    if (!plugin.enabled) {
      return false;
    }
    return (
      !fs.existsSync(plugin.rootDir) ||
      (!hasOptionalMissingPluginManifestFile(plugin) && !fs.existsSync(plugin.manifestPath)) ||
      (plugin.source ? !fs.existsSync(plugin.source) : false) ||
      (plugin.setupSource ? !fs.existsSync(plugin.setupSource) : false)
    );
  });
}

// FORK 2026-11-28: the persisted-root check below ran realpathSync (an lstat per path segment) on the
// bundled plugins dir and on every bundled plugin's root, on each registry load: 3-5 % of the gateway's
// busy time on the Pi. Plugin roots do not move while the process runs, so each answer is kept a minute.
const COMPARABLE_PATH_CACHE_MS = 60_000;
const COMPARABLE_PATH_CACHE_MAX = 2048;
const comparablePathCache = new Map<string, { expiresAt: number; value: string }>();

function resolveComparablePath(filePath: string): string {
  const now = Date.now();
  const hit = comparablePathCache.get(filePath);
  if (hit && hit.expiresAt > now) {
    return hit.value;
  }
  let value: string;
  try {
    value = fs.realpathSync(filePath);
  } catch {
    value = path.resolve(filePath);
  }
  if (comparablePathCache.size >= COMPARABLE_PATH_CACHE_MAX) {
    comparablePathCache.clear();
  }
  comparablePathCache.set(filePath, { expiresAt: now + COMPARABLE_PATH_CACHE_MS, value });
  return value;
}

function isPathInsideOrEqual(childPath: string, parentPath: string): boolean {
  const relative = path.relative(
    resolveComparablePath(parentPath),
    resolveComparablePath(childPath),
  );
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function hasMismatchedPersistedBundledPluginRoot(
  index: InstalledPluginIndex,
  env: NodeJS.ProcessEnv,
): boolean {
  const bundledPluginsDir = resolveBundledPluginsDir(env);
  if (!bundledPluginsDir) {
    return false;
  }
  return index.plugins.some(
    (plugin) =>
      plugin.origin === "bundled" && !isPathInsideOrEqual(plugin.rootDir, bundledPluginsDir),
  );
}

function resolveDerivedSnapshotCacheKey(
  params: LoadPluginRegistryParams,
  env: NodeJS.ProcessEnv,
): string | null {
  // FORK 2026-10-23 (JarvisPi): preferPersisted:false used to mean "never cached" too. Its callers include the
  // provider env-var map behind every auth probe (secrets/provider-env-vars.ts), and a tool build probes dozens
  // of providers, so each embedded run rebuilt the index again and again on the gateway's one thread
  // (`wrap-openclaw-tools` took 7-9 s a run). The mode is part of the key below, so a fresh-mode caller never
  // gets a persisted-mode result; `cache: false` still opts out.
  if (
    params.cache === false ||
    params.pluginIndexFilePath ||
    params.installRecords ||
    params.candidates ||
    params.diagnostics ||
    params.now
  ) {
    return null;
  }

  const normalizedPlugins = normalizePluginsConfig(params.config?.plugins);
  const { roots, loadPaths } = resolvePluginCacheInputs({
    workspaceDir: params.workspaceDir,
    loadPaths: normalizedPlugins.loadPaths,
    env,
  });
  return JSON.stringify({
    preferPersisted: params.preferPersisted !== false,
    persistedStore: resolveInstalledPluginIndexStorePath(params),
    roots,
    loadPaths,
    policyHash: resolveInstalledPluginIndexPolicyHash(params.config),
    hostContractVersion: resolveCompatibilityHostVersion(env),
    disablePersisted: env[DISABLE_PERSISTED_PLUGIN_REGISTRY_ENV] ?? "",
    disableBundled: env.OPENCLAW_DISABLE_BUNDLED_PLUGINS ?? "",
    vitest: env.VITEST ?? "",
  });
}

export function loadPluginRegistrySnapshotWithMetadata(
  params: LoadPluginRegistryParams = {},
): PluginRegistrySnapshotResult {
  if (params.index) {
    return {
      snapshot: params.index,
      source: "provided",
      diagnostics: [],
    };
  }

  const env = params.env ?? process.env;
  const diagnostics: PluginRegistrySnapshotDiagnostic[] = [];
  const disabledByCaller = params.preferPersisted === false;
  const disabledByEnv = hasEnvFlag(env, DISABLE_PERSISTED_PLUGIN_REGISTRY_ENV);
  const persistedReadsEnabled = !disabledByCaller && !disabledByEnv;
  const persistedInstallRecordReadsEnabled = !disabledByEnv;
  const derivedCacheKey = disabledByEnv ? null : resolveDerivedSnapshotCacheKey(params, env);
  const writeGeneration = getPersistedInstalledPluginIndexWriteGeneration();
  if (derivedCacheKey) {
    const cached = derivedSnapshotCache.get(derivedCacheKey);
    if (cached && cached.expiresAt > Date.now() && cached.writeGeneration === writeGeneration) {
      return cached.result;
    }
  }
  let persistedIndex: InstalledPluginIndex | null = null;
  if (persistedInstallRecordReadsEnabled) {
    persistedIndex = readPersistedInstalledPluginIndexSync(params);
    if (persistedReadsEnabled && persistedIndex) {
      if (
        params.config &&
        persistedIndex.policyHash !== resolveInstalledPluginIndexPolicyHash(params.config)
      ) {
        diagnostics.push({
          level: "warn",
          code: "persisted-registry-stale-policy",
          message:
            "Persisted plugin registry policy does not match current config; using derived plugin index. Run `openclaw plugins registry --refresh` to update the persisted registry.",
        });
      } else if (hasMissingPersistedPluginSourceCached(persistedIndex)) {
        diagnostics.push({
          level: "warn",
          code: "persisted-registry-stale-source",
          message:
            "Persisted plugin registry points at missing plugin files; using derived plugin index. Run `openclaw plugins registry --refresh` to update the persisted registry.",
        });
      } else if (hasMismatchedPersistedBundledPluginRoot(persistedIndex, env)) {
        diagnostics.push({
          level: "warn",
          code: "persisted-registry-stale-source",
          message:
            "Persisted plugin registry points at a different bundled plugin tree; using derived plugin index. Run `openclaw plugins registry --refresh` to update the persisted registry.",
        });
      } else {
        return {
          snapshot: persistedIndex,
          source: "persisted",
          diagnostics,
        };
      }
    } else if (persistedReadsEnabled) {
      diagnostics.push({
        level: "info",
        code: "persisted-registry-missing",
        message: "Persisted plugin registry is missing or invalid; using derived plugin index.",
      });
    }
  } else {
    diagnostics.push({
      level: "warn",
      code: "persisted-registry-disabled",
      message: disabledByEnv
        ? `${formatDeprecatedPersistedRegistryDisableWarning()} Using legacy derived plugin index.`
        : "Persisted plugin registry reads are disabled by the caller; using derived plugin index.",
    });
  }

  for (const d of diagnostics) {
    if (d.level === "warn" && !warnedFallbackCodes.has(d.code)) {
      warnedFallbackCodes.add(d.code);
      log.warn(d.message);
    }
  }
  const result: PluginRegistrySnapshotResult = {
    snapshot: loadInstalledPluginIndex({
      ...params,
      installRecords:
        params.installRecords ??
        extractPluginInstallRecordsFromInstalledPluginIndex(persistedIndex),
    }),
    source: "derived",
    diagnostics,
  };
  if (derivedCacheKey) {
    derivedSnapshotCache.set(derivedCacheKey, {
      expiresAt: Date.now() + DERIVED_SNAPSHOT_CACHE_MS,
      writeGeneration,
      result,
    });
  }
  return result;
}

function resolveSnapshot(params: LoadPluginRegistryParams = {}): PluginRegistrySnapshot {
  return loadPluginRegistrySnapshotWithMetadata(params).snapshot;
}

export function loadPluginRegistrySnapshot(
  params: LoadPluginRegistryParams = {},
): PluginRegistrySnapshot {
  return resolveSnapshot(params);
}

export function listPluginRecords(
  params: LoadPluginRegistryParams = {},
): readonly PluginRegistryRecord[] {
  return listInstalledPluginRecords(resolveSnapshot(params));
}

export function getPluginRecord(params: GetPluginRecordParams): PluginRegistryRecord | undefined {
  return getInstalledPluginRecord(resolveSnapshot(params), params.pluginId);
}

export function isPluginEnabled(params: GetPluginRecordParams): boolean {
  return isInstalledPluginEnabled(resolveSnapshot(params), params.pluginId, params.config);
}

export function inspectPluginRegistry(
  params: LoadInstalledPluginIndexParams & InstalledPluginIndexStoreOptions = {},
): Promise<PluginRegistryInspection> {
  return inspectPersistedInstalledPluginIndex(params);
}

export function refreshPluginRegistry(
  params: RefreshInstalledPluginIndexParams & InstalledPluginIndexStoreOptions,
): Promise<PluginRegistrySnapshot> {
  return refreshPersistedInstalledPluginIndex(params);
}
