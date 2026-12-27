/**
 * FORK: prefrontal/topology — In-memory graph store for agent/subagent hierarchy
 *
 * Maintains a live directed graph of `PrefrontalNode` entries (main session +
 * subagents) and parent-child `PrefrontalEdge` connections. Nodes are created on
 * subagent spawn or main session LLM activation, enriched with model/provider/token
 * data from gateway session polling, and removed on subagent end. Tracks per-node
 * phase, tool call counts, and staleness detection (marks a running node "stuck" when
 * nothing happened in it for the threshold). Exports `TopologySnapshot` for
 * serialization by the persistence layer and for the `prefrontal.topology` gateway
 * method. Heartbeat sessions are excluded via the static `isHeartbeat()` guard.
 *
 * Wired in by: instantiated in `extensions/prefrontal/index.ts` as `TopologyStore`
 */
import type {
  PluginHookSubagentSpawnedEvent,
  PluginHookSubagentEndedEvent,
  PluginHookSubagentContext,
} from "./hook-types.js";

export type NodeStatus = "working" | "waiting" | "stuck" | "idle";

export interface PrefrontalNode {
  sessionKey: string;
  agentId: string;
  label: string;
  mode: "run" | "session" | "main";
  runId: string;
  parentKey: string | null;
  provider: string;
  model: string;
  status: NodeStatus;
  role: string;
  phase: string;
  /** FORK 2026-05-29: short rendering of the in-flight tool's primary arg. */
  currentToolArg?: string;
  tokens: number;
  depth: number;
  spawnedAt: number;
  updatedAt: number;
  /** Number of tool calls in the current run */
  toolCalls: number;
  /** Whether this is the main/root agent node */
  isMain: boolean;
}

export interface PrefrontalEdge {
  source: string;
  target: string;
}

export interface TopologySnapshot {
  nodes: PrefrontalNode[];
  edges: PrefrontalEdge[];
  updatedAt: number;
}

export class TopologyStore {
  private nodes = new Map<string, PrefrontalNode>();
  private edges: PrefrontalEdge[] = [];
  private changeCount = 0;

  addNode(event: PluginHookSubagentSpawnedEvent, ctx: PluginHookSubagentContext): void {
    const parentKey = ctx.requesterSessionKey ?? null;
    const parentNode = parentKey ? this.nodes.get(parentKey) : null;
    const depth = parentNode ? parentNode.depth + 1 : 1;

    const node: PrefrontalNode = {
      sessionKey: event.childSessionKey,
      agentId: event.agentId,
      label: event.label || event.agentId,
      mode: event.mode,
      runId: event.runId,
      parentKey,
      provider: "",
      model: "",
      status: "working",
      role: "",
      phase: "",
      tokens: 0,
      depth,
      spawnedAt: Date.now(),
      updatedAt: Date.now(),
      toolCalls: 0,
      isMain: false,
    };

    this.nodes.set(event.childSessionKey, node);
    // A child spawned again under the same key keeps one edge, to its newest parent.
    this.edges = this.edges.filter((e) => e.target !== event.childSessionKey);
    if (parentKey) {
      this.edges.push({ source: parentKey, target: event.childSessionKey });
    }
    this.changeCount++;
  }

  removeNode(event: PluginHookSubagentEndedEvent): PrefrontalNode | undefined {
    const node = this.nodes.get(event.targetSessionKey);
    if (!node) {
      return undefined;
    }
    this.nodes.delete(event.targetSessionKey);
    const parent = node.parentKey ? this.nodes.get(node.parentKey) : undefined;
    if (parent) {
      parent.updatedAt = Date.now(); // its wait is over: the staleness clock starts again
    }
    this.edges = this.edges.filter(
      (e) => e.source !== event.targetSessionKey && e.target !== event.targetSessionKey,
    );
    this.changeCount++;
    return node;
  }

  enrichFromSessions(
    sessions: Array<{
      key: string;
      model?: string;
      modelProvider?: string;
      totalTokens?: number;
      updatedAt?: string;
      label?: string;
    }>,
  ): void {
    const sessionMap = new Map(sessions.map((s) => [s.key, s]));
    for (const [key, node] of this.nodes) {
      const session = sessionMap.get(key);
      if (!session) {
        continue;
      }
      if (session.model) {
        node.model = session.model;
      }
      if (session.modelProvider) {
        node.provider = session.modelProvider;
      }
      if (session.totalTokens != null) {
        node.tokens = session.totalTokens;
      }
      if (session.label) {
        node.label = session.label;
      }
      if (session.updatedAt) {
        const ts = new Date(session.updatedAt).getTime();
        if (ts > node.updatedAt) {
          node.updatedAt = ts;
        }
      }
    }
  }

  /**
   * Marks a running node "stuck" when nothing happened in it for `thresholdMs`, and "working" again when something does.
   * Returns the nodes that became stuck. An ended node stays idle.
   */
  detectStaleness(thresholdMs: number): string[] {
    const now = Date.now();
    // FORK 2026-12-22: a parent waits for the agents below it. While one of them has not ended, that one is checked and
    // the parent is not; the end of the last one restarts the parent's clock.
    const signBelow = new Map<string, number>();
    for (const node of this.nodes.values()) {
      const sign = node.status === "idle" ? node.updatedAt : now;
      let key = node.parentKey;
      while (key && (signBelow.get(key) ?? 0) < sign) {
        signBelow.set(key, sign);
        key = this.nodes.get(key)?.parentKey ?? null;
      }
    }
    const stuckKeys: string[] = [];
    for (const [key, node] of this.nodes) {
      if (node.status === "idle") {
        continue;
      }
      const lastSign = Math.max(node.updatedAt, signBelow.get(key) ?? 0);
      const status = now - lastSign > thresholdMs ? "stuck" : "working";
      if (node.status === status) {
        continue;
      }
      node.status = status;
      this.changeCount++;
      if (status === "stuck") {
        stuckKeys.push(key);
      }
    }
    return stuckKeys;
  }

  snapshot(): TopologySnapshot {
    return {
      nodes: Array.from(this.nodes.values()),
      edges: [...this.edges],
      updatedAt: Date.now(),
    };
  }

  restore(snap: TopologySnapshot): void {
    this.nodes.clear();
    this.edges = [];
    for (const n of snap.nodes) {
      // Skip heartbeat nodes that may have been persisted
      if (TopologyStore.isHeartbeat(n.sessionKey)) {
        continue;
      }
      // Update stale labels from before rename
      if (n.label === "Jarvis") {
        n.label = "Main";
      }
      // FORK 2026-12-22: no run survives a restart, and its old `updatedAt` would read as stuck. A run that is resumed
      // reports its next LLM call and is working again.
      n.status = "idle";
      this.nodes.set(n.sessionKey, n);
    }
    // An edge's parent may have no node of its own, so only the heartbeats' edges go.
    this.edges = snap.edges.filter(
      (e) => !TopologyStore.isHeartbeat(e.source) && !TopologyStore.isHeartbeat(e.target),
    );
  }

  get size(): number {
    return this.nodes.size;
  }

  get changes(): number {
    return this.changeCount;
  }

  resetChangeCount(): void {
    this.changeCount = 0;
  }

  getNode(key: string): PrefrontalNode | undefined {
    return this.nodes.get(key);
  }

  allNodes(): PrefrontalNode[] {
    return Array.from(this.nodes.values());
  }

  // ─── Main Session Tracking ───

  /** Create or activate the main session node when LLM activity starts */
  activateMain(info: {
    sessionKey: string;
    provider: string;
    model: string;
    runId: string;
    trigger?: string;
  }): void {
    let node = this.nodes.get(info.sessionKey);
    if (node) {
      // Reactivate existing node
      node.status = "working";
      node.provider = info.provider;
      node.model = info.model;
      node.runId = info.runId;
      node.phase = "";
      node.toolCalls = 0;
      node.updatedAt = Date.now();
    } else {
      node = {
        sessionKey: info.sessionKey,
        agentId: "main",
        label: "Main",
        mode: "main",
        runId: info.runId,
        parentKey: null,
        provider: info.provider,
        model: info.model,
        status: "working",
        role: info.trigger || "main",
        phase: "",
        tokens: 0,
        depth: 0,
        spawnedAt: Date.now(),
        updatedAt: Date.now(),
        toolCalls: 0,
        isMain: true,
      };
      this.nodes.set(info.sessionKey, node);
    }
    this.changeCount++;
  }

  /** Update main node phase (e.g. tool calls, compaction) */
  updatePhase(sessionKey: string, phase: string): void {
    const node = this.nodes.get(sessionKey);
    if (!node) {
      return;
    }
    node.phase = phase;
    node.updatedAt = Date.now();
    this.changeCount++;
  }

  /** Increment tool call count for a session. FORK 2026-05-29: optional `arg`
   * captures a short rendering of the tool's primary argument (e.g. the path or
   * query) so the RECIPES panel can show "tool: Grep(oauth)" not just "tool: Grep". */
  addToolCall(sessionKey: string, toolName: string, arg?: string): void {
    const node = this.nodes.get(sessionKey);
    if (!node) {
      return;
    }
    node.toolCalls++;
    node.phase = `tool: ${toolName}`;
    node.currentToolArg = arg ? arg.slice(0, 60) : undefined;
    node.updatedAt = Date.now();
  }

  /** Mark tool call finished for a session */
  finishToolCall(sessionKey: string): void {
    const node = this.nodes.get(sessionKey);
    if (!node) {
      return;
    }
    node.phase = node.toolCalls > 0 ? `${node.toolCalls} tools used` : "";
    node.currentToolArg = undefined;
    node.updatedAt = Date.now();
  }

  /** Mark main session as completed (set to idle, keep visible) */
  endSession(sessionKey: string, success: boolean, durationMs?: number): void {
    const node = this.nodes.get(sessionKey);
    if (!node) {
      return;
    }
    node.status = "idle";
    const dur = durationMs ? ` (${(durationMs / 1000).toFixed(1)}s)` : "";
    node.phase = success ? `done${dur}` : `error${dur}`;
    node.updatedAt = Date.now();
    this.changeCount++;
  }

  /** Update token count and usage for a session after LLM output */
  updateUsage(sessionKey: string, usage?: { inputTokens?: number; outputTokens?: number }): void {
    const node = this.nodes.get(sessionKey);
    if (!node || !usage) {
      return;
    }
    node.tokens += (usage.inputTokens || 0) + (usage.outputTokens || 0);
    node.updatedAt = Date.now();
  }

  /** Check if a session key represents a heartbeat */
  static isHeartbeat(sessionKey?: string, trigger?: string): boolean {
    if (trigger === "heartbeat") {
      return true;
    }
    if (!sessionKey) {
      return false;
    }
    return sessionKey.includes("heartbeat");
  }
}
