/**
 * The WOULD HAVE explainer's model call, through the gateway's embedded runner (the same call the tab namer makes in
 * `src/gateway/server-methods/suggest-title.ts`): no tools, no persona, no thinking trace, a throwaway transcript. It
 * runs as `temp:jev-explain`, a session Jev itself skips (native.ts), so an explanation is never judged and explained.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSideRun } from "openclaw/plugin-sdk/fork-side-runs";
import type { RunOnce } from "./explain.js";

export const EXPLAIN_SESSION_KEY = "temp:jev-explain";

/** The part of the plugin API the call needs (a fake in tests). */
export interface EmbeddedRunApi {
  currentConfig(): unknown;
  runEmbeddedPiAgent(params: Record<string, unknown>): Promise<unknown>;
  resolveAgentDir(cfg: unknown, agentId: string): string;
  resolveAgentWorkspaceDir(cfg: unknown, agentId: string): string;
}

/** The configured default agent: the first marked default, else the first listed, else "main". */
export function defaultAgentId(cfg: unknown): string {
  const list = (cfg as { agents?: { list?: { id?: string; default?: boolean }[] } } | undefined)
    ?.agents?.list;
  const pick = (list ?? []).find((a) => a?.default) ?? list?.[0];
  return pick?.id?.trim() || "main";
}

/** The first non-error, non-reasoning text of a run, or null. */
export function firstText(result: unknown): string | null {
  const payloads = (result as { payloads?: unknown } | null)?.payloads;
  if (!Array.isArray(payloads)) return null;
  for (const p of payloads as ({
    text?: unknown;
    isError?: boolean;
    isReasoning?: boolean;
  } | null)[]) {
    if (!p || p.isError || p.isReasoning) continue;
    const t = typeof p.text === "string" ? p.text.trim() : "";
    if (t) return t;
  }
  return null;
}

export function embeddedExplainRun(
  api: EmbeddedRunApi,
  timeoutMs: number,
  /**
   * FORK 2026-12-05: `toolsOff` starts the model with no tools at all, its provider's own included (the stand-in judge,
   * stand-in.ts); `sessionKey` names its one-shot sessions; `ungoverned` skips the side-run governor's queue, for a call
   * a tool call is waiting on: the governor runs one side run at a time and holds them while the owner reads, which a
   * 12 s clock cannot wait out. Such a caller bounds itself (stand-in.ts: an hourly cap, two at once). Absent: the
   * explainer's run, unchanged.
   */
  o: { toolsOff?: boolean; sessionKey?: string; ungoverned?: boolean } = {},
): RunOnce {
  const sessionBase = o.sessionKey ?? EXPLAIN_SESSION_KEY;
  return async (prompt, rung, signal) => {
    const slash = rung.indexOf("/");
    if (slash <= 0) throw new Error(`bad rung ${rung}`);
    const cfg = api.currentConfig();
    const agentId = defaultAgentId(cfg);
    // FORK 2026-11-29: a side run waits for the side-run governor's slot. The caller's own clock still ends the wait;
    // a withdrawn request fails the rung the way a timeout does.
    const lease = o.ungoverned
      ? { release: (): void => undefined }
      : await acquireSideRun({ kind: "amygdala", signal });
    if (!lease) {
      throw signal.reason instanceof Error ? signal.reason : new Error("side run withdrawn");
    }
    const dir = mkdtempSync(join(tmpdir(), "amy-explain-"));
    const runId = `jev-explain-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      const result = await api.runEmbeddedPiAgent({
        sessionId: runId,
        // One session per run: a shared key put every review on one serial lane, where they waited ~150 s and then
        // hit their own clock (all failing "timeout", 2026-10-13). Still `temp:*`, so Jev and restart recovery skip it.
        sessionKey: `${sessionBase}:${runId}`,
        agentId,
        sessionFile: join(dir, "run.jsonl"),
        workspaceDir: api.resolveAgentWorkspaceDir(cfg, agentId),
        agentDir: api.resolveAgentDir(cfg, agentId),
        config: cfg,
        prompt,
        provider: rung.slice(0, slash),
        model: rung.slice(slash + 1),
        disableTools: true,
        ...(o.toolsOff ? { providerToolsOff: true } : {}),
        modelRun: true,
        promptMode: "none",
        thinkLevel: "off",
        reasoningLevel: "off",
        verboseLevel: "off",
        timeoutMs,
        runId,
        abortSignal: signal,
        cleanupBundleMcpOnRunEnd: true,
        // 2026-10-15 (bug-log `pre-reply-stall-invisible`): beside the shared `sessions` lane, never in it. Chat turns
        // wait for that lane's slots, and ~100 explanations in 10 minutes made them wait 17-55 s. The explainer and
        // the reviewer already bound themselves (2 + 1 at a time); a lane of their own would put the 2026-10-13 queue
        // wait back on their 180 s clock.
        enqueue: (task: () => Promise<unknown>) => task(),
      });
      return firstText(result);
    } finally {
      lease.release();
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* a leftover temp dir is harmless */
      }
    }
  };
}
