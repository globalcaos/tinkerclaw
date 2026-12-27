// The cron runs whose model came from `auto` (src/shared/thalamus-cron-auto.ts), keyed by the run's session key.
//
// WHAT IT IS FOR. The cron resolver picks the model before the run starts; the Thalamus shadow router sees the run's
// model calls later, inside the plugin. This is how the router learns that the model was Thalamus's own pace pick and
// not the owner's, so the feed row says `cron-auto` with the pace reason instead of a bare keep.
//
// It lives on globalThis because the plugin reaches core through the plugin SDK bundle, and a module-level map could
// exist twice in one process (the same reason the Thalamus plugin keeps its runtimes on a global symbol).

// PACE AUTO (2026-12-13 13:39): ticket chats and spawned workers on Auto are picked by pace too. Their note carries
// `kind: "pace-auto"` so the feed row names the right rule; a turn that does not pace forgets its session's old note.

// CODE: `kind: "code-opus"` marks a mega-chat's code turn, which Opus leads.
// QUOTA SHARE (2026-12-21): `kind: "quota-share"` marks a unit placed by strength, room and time to reset together.
export type AutoPickKind = "cron-auto" | "pace-auto" | "code-opus" | "quota-share";
export type CronAutoNote = {
  key: string;
  effort: string;
  reason: string;
  at: number;
  /** Absent = `cron-auto`, the first kind. */
  kind?: AutoPickKind;
};

const KEY = Symbol.for("openclaw.cronAutoPicks");
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX = 256;

function notes(): Map<string, CronAutoNote> {
  const g = globalThis as { [KEY]?: Map<string, CronAutoNote> };
  return (g[KEY] ??= new Map());
}

export function noteCronAutoPick(
  sessionKey: string,
  note: Omit<CronAutoNote, "at">,
  nowMs = Date.now(),
) {
  const m = notes();
  m.set(sessionKey, { ...note, at: nowMs });
  while (m.size > MAX) m.delete(m.keys().next().value as string);
}

export function cronAutoPickFor(
  sessionKey: string | undefined,
  nowMs = Date.now(),
): CronAutoNote | undefined {
  if (!sessionKey) return undefined;
  const hit = notes().get(sessionKey);
  if (!hit) return undefined;
  if (nowMs - hit.at > TTL_MS) {
    notes().delete(sessionKey);
    return undefined;
  }
  return hit;
}

/** Drop a session's note of this kind, so an old pace pick cannot label a later turn that was not paced. */
export function forgetAutoPick(sessionKey: string | undefined, kind: AutoPickKind) {
  if (!sessionKey) return;
  const hit = notes().get(sessionKey);
  if (hit && (hit.kind ?? "cron-auto") === kind) notes().delete(sessionKey);
}
