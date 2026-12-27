// The tutors' model call (2026-10-25, `src/tutor.ts`), through the gateway's embedded runner the way the amygdala's
// reviewer makes it (`extensions/tinkerclaw-amygdala/src/explain-run.ts`): no tools, no persona, no thinking trace, a
// throwaway transcript. It runs as `temp:thalamus-tutor:*`, a session the router, the tutor itself and restart recovery
// skip, and beside the shared `sessions` lane, so a chat turn never waits behind a review.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSideRun } from "openclaw/plugin-sdk/fork-side-runs";
import type { TutorRun } from "./tutor.js";

export const TUTOR_SESSION_KEY = "temp:thalamus-tutor";

/** The part of the plugin API the call needs (a fake in tests). */
export type EmbeddedTutorApi = {
  currentConfig(): unknown;
  runEmbeddedPiAgent(params: Record<string, unknown>): Promise<unknown>;
  resolveAgentDir(cfg: unknown, agentId: string): string;
  resolveAgentWorkspaceDir(cfg: unknown, agentId: string): string;
};

export function defaultAgentId(cfg: unknown): string {
  const list = (cfg as { agents?: { list?: { id?: string; default?: boolean }[] } } | undefined)
    ?.agents?.list;
  const pick = (list ?? []).find((a) => a?.default) ?? list?.[0];
  return pick?.id?.trim() || "main";
}

/** The first non-error, non-reasoning text of a run, or null. */
export function firstText(result: unknown): string | null {
  const payloads = (result as { payloads?: unknown } | null)?.payloads;
  if (!Array.isArray(payloads)) {
    return null;
  }
  for (const p of payloads as ({
    text?: unknown;
    isError?: boolean;
    isReasoning?: boolean;
  } | null)[]) {
    if (!p || p.isError || p.isReasoning) {
      continue;
    }
    const t = typeof p.text === "string" ? p.text.trim() : "";
    if (t) {
      return t;
    }
  }
  return null;
}

/**
 * `tmpRoot`: where each run's throwaway transcript folder goes. 2026-12-11: it was `os.tmpdir()`, the Pi's RAM-backed
 * /tmp, which filled and failed reviews with ENOSPC; the runtime now passes a folder under the plugin's data dir.
 */
export function embeddedTutorRun(
  api: EmbeddedTutorApi,
  timeoutMs: number,
  tmpRoot: string = tmpdir(),
): TutorRun {
  return async (prompt, rung, signal, started) => {
    const slash = rung.indexOf("/");
    if (slash <= 0) {
      throw new Error(`bad rung ${rung}`);
    }
    const cfg = api.currentConfig();
    const agentId = defaultAgentId(cfg);
    // FORK 2026-11-29: a side run waits for the side-run governor's slot. The caller's own clock still ends the wait;
    // a withdrawn request fails the rung the way a timeout does.
    const lease = await acquireSideRun({ kind: "thalamus-tutor", signal });
    if (!lease) {
      throw signal.reason instanceof Error ? signal.reason : new Error("side run withdrawn");
    }
    const runId = `thalamus-tutor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let dir: string | undefined;
    // FORK 2026-12-22: the folder is made inside the try. A full disk must not keep the one slot all side runs share.
    try {
      started?.();
      mkdirSync(tmpRoot, { recursive: true });
      dir = mkdtempSync(join(tmpRoot, "thalamus-tutor-"));
      const result = await api.runEmbeddedPiAgent({
        sessionId: runId,
        sessionKey: `${TUTOR_SESSION_KEY}:${runId}`,
        agentId,
        sessionFile: join(dir, "run.jsonl"),
        workspaceDir: api.resolveAgentWorkspaceDir(cfg, agentId),
        agentDir: api.resolveAgentDir(cfg, agentId),
        config: cfg,
        prompt,
        provider: rung.slice(0, slash),
        model: rung.slice(slash + 1),
        disableTools: true,
        modelRun: true,
        promptMode: "none",
        thinkLevel: "off",
        reasoningLevel: "off",
        verboseLevel: "off",
        timeoutMs,
        runId,
        abortSignal: signal,
        cleanupBundleMcpOnRunEnd: true,
        enqueue: (task: () => Promise<unknown>) => task(),
      });
      return firstText(result);
    } finally {
      lease.release();
      try {
        if (dir) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        /* a leftover temp dir is harmless */
      }
    }
  };
}
