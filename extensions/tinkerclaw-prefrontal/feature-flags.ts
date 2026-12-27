// extensions/prefrontal/feature-flags.ts
// FORK: Feature flags — per-hook enable/disable for ablation studies.

export interface PrefrontalFeatureFlags {
  explorationGate: boolean;
  antiGoldplating: boolean;
  forcingQuestions: boolean;
  permissionHooks: boolean;
  effortRouting: boolean;
  corfTrigger: boolean;
  faarTracking: boolean;
}

export const DEFAULT_FEATURE_FLAGS: PrefrontalFeatureFlags = {
  explorationGate: true,
  antiGoldplating: true,
  forcingQuestions: true,
  permissionHooks: true,
  effortRouting: true,
  // FORK 2026-12-22: off. It orders a debate for any request that names, say, security: that is the operator's choice.
  corfTrigger: false,
  faarTracking: true,
};

export function resolveFeatureFlags(
  configFlags?: Partial<PrefrontalFeatureFlags>,
): PrefrontalFeatureFlags {
  const flags = { ...DEFAULT_FEATURE_FLAGS };
  for (const key of Object.keys(flags) as Array<keyof PrefrontalFeatureFlags>) {
    // Only a real yes or no counts: a key left empty (null) must not switch a gate off.
    const value = configFlags?.[key];
    if (typeof value === "boolean") {
      flags[key] = value;
    }
  }
  return flags;
}

export function isEnabled(
  flags: PrefrontalFeatureFlags,
  feature: keyof PrefrontalFeatureFlags,
): boolean {
  return flags[feature] === true;
}
