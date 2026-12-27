// extensions/prefrontal/prefrontal-types.ts
// FORK: Prefrontal agent types — shared between gateway extension and Tinker UI API responses.

export interface PrefrontalTreeNode {
  runId: string;
  model: string;
  provider: string;
  label: string;
  status: "planning" | "running" | "monitoring" | "stalled" | "completed" | "failed" | "respawning";
  progress: number;
  lastEventAge: number;
  skill?: string;
  summary?: string;
  // FORK 2026-05-29: per-subagent vitals joined from the topology graph so the
  // RECIPES panel can show how each subagent is going (tokens / tool-calls /
  // current phase + tool arg). Optional — absent when topology has no node yet.
  tokens?: number;
  toolCalls?: number;
  phase?: string;
  currentToolArg?: string;
  children: PrefrontalTreeNode[];
}

export interface PrefrontalTreeResponse {
  active: boolean;
  sessionFilter?: string;
  root: PrefrontalTreeNode | null;
}

export interface PrefrontalConfig {
  enabled: boolean;
  model: string;
  summaryModel: string;
  monitorIntervalMs: number;
  staleThresholdMs: number;
  guardianStaleThresholdMs: number;
  maxConcurrentWorkers: number;
  autoRoute: boolean;
  effortRouting: {
    minimal: string[];
    standard: string[];
    maximum: string[];
  };
}

export interface PrefrontalRecoveryState {
  timestamp: string;
  prefrontalSessionKey: string;
  activeSubagents: Array<{
    runId: string;
    childSessionKey: string;
    task: string;
    model: string;
    status: "running" | "stalled";
  }>;
  pendingTasks: string[];
  originalPrompt: string;
}

// FORK: Defaults now target the claude-code bridge (Anthropic subscription via
// the claude CLI) — the anthropic API provider path is suspended on this fork,
// so prefrontal's planner + summariser + subagent dispatch would otherwise 400
// on every call. Runtime config in openclaw.json can still override per-deploy.
export const DEFAULT_PREFRONTAL_CONFIG: PrefrontalConfig = {
  enabled: false,
  model: "claude-code/claude-opus-5-5",
  summaryModel: "claude-code/claude-sonnet-5-5",
  monitorIntervalMs: 120_000,
  staleThresholdMs: 180_000,
  guardianStaleThresholdMs: 300_000,
  maxConcurrentWorkers: 8,
  autoRoute: true,
  effortRouting: {
    minimal: ["claude-code/claude-haiku-5-5", "ollama/qwen3:14b"],
    standard: ["claude-code/claude-sonnet-5-5", "google/gemini-2.5-pro"],
    maximum: ["claude-code/claude-opus-5-5"],
  },
};

/** Positive, and not longer than a timer can wait: setInterval turns a longer delay into 1 ms. */
const isUsableNumber = (value: number) => value > 0 && value <= 2 ** 31 - 1;

/**
 * FORK 2026-12-22: the defaults, then the documented keys at the top level of the plugin's config, then its nested
 * `prefrontal` object (older set-ups). A value of the wrong type or an unusable number is ignored.
 */
export function resolvePrefrontalConfig(pluginConfig: Record<string, unknown>): PrefrontalConfig {
  const resolved: Record<string, unknown> = { ...DEFAULT_PREFRONTAL_CONFIG };
  for (const source of [pluginConfig, pluginConfig.prefrontal]) {
    for (const [key, fallback] of Object.entries(DEFAULT_PREFRONTAL_CONFIG)) {
      const value = (source as Record<string, unknown> | null | undefined)?.[key];
      if (value === null || typeof value !== typeof fallback) {
        continue;
      }
      if (typeof value !== "number" || isUsableNumber(value)) {
        resolved[key] = value;
      }
    }
  }
  return resolved as unknown as PrefrontalConfig;
}

export function extractProvider(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : "unknown";
}
