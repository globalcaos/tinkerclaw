// extensions/prefrontal/prefrontal-monitor.ts
// FORK: Prefrontal monitoring loop — builds tree state from subagent registry,
// detects stalls, emits WebSocket updates to Tinker UI.

import type {
  PrefrontalTreeNode,
  PrefrontalTreeResponse,
  PrefrontalConfig,
} from "./prefrontal-types.js";
import { extractProvider } from "./prefrontal-types.js";

export interface SubagentRunInfo {
  runId: string;
  childSessionKey: string;
  requesterSessionKey: string;
  task: string;
  label?: string;
  model?: string;
  /** BROCA visibility (2026-06-06): the skill this subagent's recipe step invokes
   * (if any), surfaced onto the tree node so the UI can color skill-backed nodes.
   * Populated from the spawn event when it carries skill metadata. */
  skill?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  outcome?: { status: string; error?: string };
}

export interface ActiveMainSession {
  sessionKey: string;
  provider: string;
  model: string;
  phase: string;
}

export interface PrefrontalMonitor {
  /** One root for the gateway, over the workers of every chat. */
  buildTree(runs: SubagentRunInfo[]): PrefrontalTreeResponse;
  /** The tree of these runs, or of this turn when there are none. It is not kept, unlike that of buildTree. */
  treeOf(runs: SubagentRunInfo[], turn: ActiveMainSession | null): PrefrontalTreeResponse;
  detectStalls(
    tree: PrefrontalTreeResponse,
    lastEventTimestamps: Map<string, number>,
    now: number,
  ): string[];
  updateNodeProgress(runId: string, progress: number, summary: string): void;
  getTreeState(): PrefrontalTreeResponse;
  /** Set the active main session so we always show a root node when LLM is active. */
  setActiveMain(info: ActiveMainSession | null): void;
  /** FORK 2026-08-04: drop the per-node state for a run the caller has evicted
   * (see subagent-run-prune.ts). `nodeProgress` is keyed by runId and was never deleted,
   * so pruning only index.ts's run map would relocate the unbounded growth here rather
   * than end it. Purely additive — every consumer builds through createPrefrontalMonitor,
   * nothing in the repo hand-implements this interface. */
  forgetRun(runId: string): void;
}

export function createPrefrontalMonitor(config: PrefrontalConfig): PrefrontalMonitor {
  let currentTree: PrefrontalTreeResponse = { active: false, root: null };
  const nodeProgress = new Map<string, { progress: number; summary: string }>();
  let activeMain: ActiveMainSession | null = null;

  function runToNode(run: SubagentRunInfo, now: number): PrefrontalTreeNode {
    const provider = extractProvider(run.model ?? "unknown/unknown");
    const age = run.startedAt ? Math.round((now - run.startedAt) / 1000) : 0;
    const stored = nodeProgress.get(run.runId);

    let status: PrefrontalTreeNode["status"] = "running";
    if (run.endedAt) {
      status = run.outcome?.status === "ok" ? "completed" : "failed";
    }

    return {
      runId: run.runId,
      model: run.model ?? "unknown",
      provider,
      label: run.label ?? run.task.slice(0, 60),
      // BROCA visibility (2026-06-06): carry the run's skill onto the tree node
      // (PrefrontalTreeNode.skill) so the UI colors skill-backed nodes.
      ...(run.skill ? { skill: run.skill } : {}),
      status,
      progress: stored?.progress ?? 0,
      lastEventAge: age,
      // FORK 2026-05-31: fall back to the subagent's task so the panel renders a
      // "↳ <task>" sub-line ("what this subagent is doing"). A live progress note
      // (stored.summary) wins when present — it's more current than the task text.
      // Bound the fallback: task bodies can be multi-KB (kit step text) and this
      // broadcasts every monitor cycle — the panel only shows one ellipsised line.
      summary: stored?.summary ?? (run.task ? run.task.slice(0, 200) : undefined),
      children: [],
    };
  }

  function buildTree(runs: SubagentRunInfo[]): PrefrontalTreeResponse {
    // FORK 2026-12-22: the subagents of every chat, not of the first one that spawned any, and not those that a subagent
    // spawned itself. The run of such a parent can leave the map first, so its key has to tell what it is. A run from
    // the recovery file has no session key of its own.
    const childKeys = new Set(runs.map((r) => r.childSessionKey).filter(Boolean));
    const ofChats = runs.filter(
      ({ requesterSessionKey: key }) => !childKeys.has(key) && !key.includes(":subagent:"),
    );
    currentTree = treeOf(ofChats, activeMain);
    return currentTree;
  }

  function treeOf(runs: SubagentRunInfo[], turn: ActiveMainSession | null): PrefrontalTreeResponse {
    const now = Date.now();

    if (runs.length === 0) {
      // No subagents, but if there's an active main session, show it as a single root node
      if (turn) {
        const root: PrefrontalTreeNode = {
          runId: "main",
          model: turn.model,
          provider: turn.provider,
          label: "Prefrontal",
          status:
            turn.phase === "completed"
              ? "completed"
              : turn.phase === "responding"
                ? "running"
                : "planning",
          progress: 0,
          lastEventAge: 0,
          children: [],
        };
        return { active: true, root };
      }
      return { active: false, root: null };
    }

    const childNodes = runs.map((r) => runToNode(r, now));

    childNodes.sort((a, b) => {
      if (a.status === "completed" && b.status !== "completed") {
        return 1;
      }
      if (a.status !== "completed" && b.status === "completed") {
        return -1;
      }
      return 0;
    });

    const root: PrefrontalTreeNode = {
      runId: "prefrontal",
      model: config.model,
      provider: extractProvider(config.model),
      label: "Prefrontal",
      status: childNodes.length > 0 ? "monitoring" : "planning",
      progress: calculateOverallProgress(childNodes),
      lastEventAge: 0,
      children: childNodes,
    };

    return { active: true, root };
  }

  function calculateOverallProgress(nodes: PrefrontalTreeNode[]): number {
    if (nodes.length === 0) {
      return 0;
    }
    const total = nodes.reduce((sum, n) => sum + n.progress, 0);
    return Math.round(total / nodes.length);
  }

  function detectStalls(
    tree: PrefrontalTreeResponse,
    lastEventTimestamps: Map<string, number>,
    now: number,
  ): string[] {
    const stalledRunIds: string[] = [];
    if (!tree.root) {
      return stalledRunIds;
    }

    for (const child of tree.root.children) {
      if (child.status === "completed" || child.status === "failed") {
        continue;
      }

      const lastEvent = lastEventTimestamps.get(child.runId);
      if (!lastEvent) {
        continue;
      }

      const age = now - lastEvent;
      if (age > config.staleThresholdMs) {
        child.status = "stalled";
        child.lastEventAge = Math.round(age / 1000);
        stalledRunIds.push(child.runId);
      }
    }

    return stalledRunIds;
  }

  function updateNodeProgress(runId: string, progress: number, summary: string): void {
    nodeProgress.set(runId, { progress, summary });

    if (currentTree.root) {
      const node = currentTree.root.children.find((c) => c.runId === runId);
      if (node) {
        node.progress = progress;
        node.summary = summary;
      }
    }
  }

  function getTreeState(): PrefrontalTreeResponse {
    return currentTree;
  }

  function setActiveMain(info: ActiveMainSession | null): void {
    activeMain = info;
  }

  function forgetRun(runId: string): void {
    // Only nodeProgress needs clearing: `currentTree` is reassigned wholesale by the
    // next buildTree(), which runs in the same synchronous block as the prune that
    // called us, so no caller can ever observe a cached tree holding an evicted run.
    nodeProgress.delete(runId);
  }

  return {
    buildTree,
    treeOf,
    detectStalls,
    updateNodeProgress,
    getTreeState,
    setActiveMain,
    forgetRun,
  };
}
