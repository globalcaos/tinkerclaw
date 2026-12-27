// FORK 2026-12-22 (bug model-pin-stale-queued-run, diagnosis only): a wake turn in an Opus-pinned
// mega-chat ran on the local Swift model after waiting 35 min in the sessions lane. The model a run
// carries is chosen before it queues; this line shows, at queue time and at run time, that model next
// to the stored pin, so the next wrong turn names its cause. No message text is logged.
import { resolveStorePath } from "../../config/sessions/paths.js";
import { loadSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";

export type ModelPinStage = "queued" | "run";

type PinFields = Pick<SessionEntry, "providerOverride" | "modelOverride" | "modelOverrideSource">;

/** Where the run came from, by its prompt keys (wake-…, longjob-…, reminder-…) or a transcript resume. */
export function modelPinOrigin(params: {
  continueFromTranscript?: boolean;
  promptKeys?: readonly string[];
}): string {
  if (params.continueFromTranscript) {
    return "resume";
  }
  const keys = params.promptKeys ?? [];
  for (const kind of ["wake", "longjob", "reminder"]) {
    if (keys.some((k) => k.startsWith(`${kind}-`))) {
      return kind;
    }
  }
  return keys.length > 0 ? "prompt" : "none";
}

export function formatModelPinLine(params: {
  stage: ModelPinStage;
  runId: string;
  sessionKey?: string;
  origin: string;
  trigger?: string;
  provider: string;
  model: string;
  pin?: PinFields;
  waitedMs?: number;
}): string {
  const pin = params.pin;
  const pinModel = pin?.modelOverride?.trim();
  const pinRef = pinModel ? `${pin?.providerOverride?.trim() || "?"}/${pinModel}` : "-";
  const runRef = `${params.provider}/${params.model}`;
  const match = pinModel ? (pinRef === runRef ? "yes" : "no") : "-";
  return (
    `[model-pin] stage=${params.stage} runId=${params.runId} sessionKey=${params.sessionKey ?? "-"}` +
    ` origin=${params.origin} trigger=${params.trigger ?? "-"} run=${runRef} pin=${pinRef}` +
    ` pinSource=${pin?.modelOverrideSource ?? "-"} match=${match}` +
    (params.waitedMs === undefined ? "" : ` waitedMs=${params.waitedMs}`)
  );
}

/** The stored pin of a session, from the mtime-checked store cache (read-only, no clone). */
export function readStoredPin(params: {
  cfg?: { session?: { store?: string } };
  sessionKey?: string;
  agentId?: string;
}): PinFields | undefined {
  const sessionKey = params.sessionKey?.trim();
  if (!params.cfg || !sessionKey) {
    return undefined;
  }
  try {
    const storePath = resolveStorePath(params.cfg.session?.store, {
      agentId: params.agentId?.trim(),
    });
    const entry = loadSessionStore(storePath, { clone: false })[sessionKey];
    return entry
      ? {
          providerOverride: entry.providerOverride,
          modelOverride: entry.modelOverride,
          modelOverrideSource: entry.modelOverrideSource,
        }
      : undefined;
  } catch {
    return undefined;
  }
}
