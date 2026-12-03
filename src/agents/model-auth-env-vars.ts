import {
  listKnownProviderAuthEnvVarNames,
  resolveProviderAuthEnvVarCandidates,
} from "../secrets/provider-env-vars.js";
import type { ProviderEnvVarLookupParams } from "../secrets/provider-env-vars.js";
import { scopedToolBuildRead } from "./tool-build-read-scope.js";

export function resolveProviderEnvApiKeyCandidates(
  params?: ProviderEnvVarLookupParams,
): Record<string, readonly string[]> {
  // FORK 2026-11-29 (perf/preflight): built once per tool build for the same inputs
  // (tool-build-read-scope.ts); each build reads the plugin manifest registry.
  return scopedToolBuildRead(
    "resolveProviderEnvApiKeyCandidates",
    [params?.config, params?.workspaceDir, params?.env, params?.includeUntrustedWorkspacePlugins],
    () => resolveProviderAuthEnvVarCandidates(params),
  );
}

export const PROVIDER_ENV_API_KEY_CANDIDATES = resolveProviderEnvApiKeyCandidates();

export function listKnownProviderEnvApiKeyNames(): string[] {
  return listKnownProviderAuthEnvVarNames();
}
