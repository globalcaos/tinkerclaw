/**
 * FORK 2026-10-09 — a background Fractal run starts as a COPY of the conversation it reflects on.
 *
 * The need: a Fractal turn that runs in the background and never makes the owner wait for it. Since 2026-10-08 the Tinker page sent the Fractal turn into the SAME session as the
 * prompt it reflects on, so the chat stayed busy for the whole reflection and his next prompt waited
 * behind it. The page now sends it into a session of its own (`agent:<id>:fractal:<P>`), which runs
 * beside the chat instead of after it.
 *
 * A fresh session would reflect blind: a new claude worker receives only the latest message
 * (stream.ts extractUserText), never the transcript. So the run's id carries its parent: chat.send
 * uses the idempotencyKey as the run id, and the page sends the Fractal turn as `fractal-<P>`, where
 * P is the run of the prompt it reflects on. When such a run lands on a session with no conversation
 * of its own, its worker starts as `claude --resume <P's CLI session> --fork-session`: every tool
 * call and result of turn P is in its context, and the chat's own CLI session is never written to.
 *
 * The index is in memory and bounded. A gateway restart between P's end and the Fractal's start
 * (the page waits 1.5 s) loses it; the run then starts fresh and its prompt names the parent chat, so
 * the model can still read it with sessions_history.
 *
 * FORK 2026-12-17 (mega-chat subjects) — NOT for a mega-chat root. Its CLI conversation carries every subject, and a
 * fork copies it as it is when the side-run slot is granted (slots waited 20-30 min on 2026-12-17, so a reflection on
 * the 21:28 turn saw three later subjects). The page sends a root's reflection with the subject's arc in its prompt and
 * FRACTAL_ARC_MARKER in its first line (tinker-ui fractal-arc.ts); such a run starts FRESH, the arc is its context.
 */

export const FRACTAL_RUN_PREFIX = "fractal-";

/** Must equal `FRACTAL_ARC_MARKER` in tinker-ui/src/fractal-run-id.ts. */
export const FRACTAL_ARC_MARKER = "⟦fractal-arc⟧";

/**
 * The prompt of a mega-chat root's reflection: the marker sits on the line of its `⟦AGENT:🌿 Fractal…⟧` tag. Any line,
 * not only the first: a hook may put context or a timestamp before the page's text.
 */
export function carriesSubjectArc(prompt: string | undefined): boolean {
  if (typeof prompt !== "string" || !prompt.includes(FRACTAL_ARC_MARKER)) {
    return false;
  }
  return prompt
    .split("\n")
    .some((line) => line.includes("⟦AGENT:") && line.includes(FRACTAL_ARC_MARKER));
}

/** Runs remembered. One Tinker owner sends a few hundred prompts a day at most. */
export const RUN_INDEX_CAP = 512;

const servedRuns = new Map<string, { workerKey: string; claudeSession?: string }>();

/** Record that run `runId` was served by the pool worker `workerKey`. */
export function noteRunWorker(runId: string | undefined, workerKey: string): void {
  if (!runId || !workerKey) {
    return;
  }
  servedRuns.delete(runId);
  servedRuns.set(runId, { workerKey });
  if (servedRuns.size > RUN_INDEX_CAP) {
    const oldest = servedRuns.keys().next().value;
    if (oldest !== undefined) {
      servedRuns.delete(oldest);
    }
  }
}

/**
 * Record the CLI session run `runId` ended in. FORK 2026-12-22 (bug id `fork-of-a-rewound-chat`): Rewind and `/clear`
 * bind the chat to a conversation without this run, and a Fractal that started after that got a copy of it. Call it at
 * the run's end: before that the CLI may still start a session of its own.
 */
export function noteRunSession(
  runId: string | undefined,
  claudeSession: string | null | undefined,
): void {
  const run = runId ? servedRuns.get(runId) : undefined;
  if (run && claudeSession) {
    run.claudeSession = claudeSession;
  }
}

/** The run a Fractal run reflects on (`fractal-<P>` → P), or null for any other run. */
export function forkParentRunId(runId: string | undefined): string | null {
  if (!runId || !runId.startsWith(FRACTAL_RUN_PREFIX)) {
    return null;
  }
  const parent = runId.slice(FRACTAL_RUN_PREFIX.length);
  return parent ? parent : null;
}

export type ForkSource = { parentRunId: string; parentWorkerKey: string; resumeSessionId: string };

/**
 * The CLI session a new worker for `runId` should fork from, or null when it should start as usual.
 *
 * Null unless the run is a Fractal run AND its session has no conversation of its own: a Fractal
 * turn sent into the chat's own session (a page still on the 2026-10-08 bundle) keeps resuming
 * that session, exactly as before. Null too for a mega-chat root's reflection (`subjectArc`): it
 * starts fresh on the arc its prompt carries.
 */
export function forkSourceFor(params: {
  runId: string | undefined;
  hasOwnConversation: boolean;
  subjectArc?: boolean;
  claudeSessionOf: (workerKey: string) => string | undefined;
}): ForkSource | null {
  const parentRunId = forkParentRunId(params.runId);
  if (!parentRunId || params.hasOwnConversation || params.subjectArc) {
    return null;
  }
  const parent = servedRuns.get(parentRunId);
  if (!parent) {
    return null;
  }
  const parentWorkerKey = parent.workerKey;
  const resumeSessionId = parent.claudeSession ?? params.claudeSessionOf(parentWorkerKey);
  return resumeSessionId ? { parentRunId, parentWorkerKey, resumeSessionId } : null;
}

/** Test seam: forget every run. */
export function clearRunWorkerIndex(): void {
  servedRuns.clear();
}
