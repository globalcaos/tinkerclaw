import { REST_CUTOFF, SUBJECT_ID_RE } from "./subject-groups.js";

type Marks = Record<string, number>;
type Snapshot = { rev: number; areas: Record<string, Marks> };
type Tap = { area: string; topic: string; dismissed: boolean };
type Write = Tap | { area: string; importTopics: Marks };
const legacyKey = (area: string) => "tinker:subject-dismissed:" + area;

function validMarks(raw: unknown) {
  const marks = new Map<string, number>();
  if (raw && typeof raw === "object") {
    for (const [id, at] of Object.entries(raw)) {
      if (SUBJECT_ID_RE.test(id) && typeof at === "number" && Number.isSafeInteger(at) && at > 0) {
        marks.set(id, at);
      }
    }
  }
  return marks;
}

// GET, live events and POST replies can come out of order. Keep the newest snapshot,
// with just the unconfirmed taps over it. Only taps on the same topic wait for each other.
export function topicDismissals(
  post: (write: Write) => Promise<unknown>,
  changed: (
    area: string,
    before: ReadonlyMap<string, number>,
    after: ReadonlyMap<string, number>,
  ) => void,
  failed: (err: unknown) => void,
  readLegacy: (key: string) => string | null,
  seat: () => string = () => "",
) {
  let shared: Snapshot = { rev: -1, areas: {} };
  const views = new Map<string, Map<string, number>>();
  const pending = new Map<string, { tap: Tap; at: number }>();
  const legacy = new Map<string, Marks>();
  const importing = new Set<string>();

  // The shared undismissal stores 0, not when it happened. Remember the tap on
  // this screen, scoped to the seat; never turn a visual rest into a server mark.
  const openings = new Map<string, Map<string, number>>();
  const openKey = (area: string) => `tinker:topic-opened:${encodeURIComponent(seat())}:${area}`;
  function reopened(area: string) {
    const key = openKey(area);
    if (!openings.has(key)) {
      let times = new Map<string, number>();
      try {
        // Keep old reopen times. New writes use one key per topic so two tabs can
        // never overwrite each other's openings with different area snapshots.
        times = validMarks(JSON.parse(localStorage.getItem(key) ?? "{}"));
        const prefix = key + ":";
        for (const name of Object.keys(localStorage)) {
          if (!name.startsWith(prefix)) continue;
          const id = name.slice(prefix.length);
          const at = Number(localStorage.getItem(name));
          if (SUBJECT_ID_RE.test(id) && Number.isSafeInteger(at) && at > (times.get(id) ?? 0)) {
            times.set(id, at);
          }
        }
      } catch (err) {
        console.error("[topic-dismiss] cannot read reopen times", err);
      }
      openings.set(key, times);
    }
    return openings.get(key)!;
  }

  // An old topic first drawn open cannot become "already closed" when a delayed board
  // or receipt arrives. Keep the decision across reloads without creating a shared tap.
  function rememberOpenTopics(area: string, topics: readonly string[], at = REST_CUTOFF) {
    const times = reopened(area);
    for (const id of topics) {
      if ((times.get(id) ?? 0) >= at) continue;
      times.set(id, at);
      try {
        localStorage.setItem(openKey(area) + ":" + id, String(at));
      } catch (err) {
        console.error("[topic-dismiss] cannot store reopen time", err);
      }
    }
  }

  function refresh(area: string) {
    const before = views.get(area);
    const next = validMarks({ ...legacy.get(area), ...shared.areas[area] });
    for (const { tap, at } of pending.values()) {
      if (tap.area !== area) continue;
      if (tap.dismissed) next.set(tap.topic, at);
      else next.delete(tap.topic);
    }
    if (before && before.size === next.size && [...next].every(([id, at]) => before.get(id) === at))
      return;
    views.set(area, next);
    if (before) changed(area, before, next);
  }

  // Import once, after this desk's first snapshot, keeping any more recent shared decision.
  async function migrate(area: string) {
    const old = legacy.get(area);
    if (!old || shared.rev < 0 || importing.has(area)) return;
    importing.add(area);
    const entries = Object.entries(old).filter(
      ([id]) => !Object.hasOwn(shared.areas[area] ?? {}, id),
    );
    try {
      // Stay below the pending route's 4 KiB request limit.
      for (let i = 0; i < entries.length; i += 64) {
        const importTopics = Object.fromEntries(entries.slice(i, i + 64));
        if (!adopt(await post({ area, importTopics }))) throw new Error("Missing topic state");
      }
      legacy.delete(area);
      refresh(area);
      localStorage.removeItem(legacyKey(area));
    } catch (err) {
      console.error("[topic-dismiss] could not import earlier folds", err);
    } finally {
      importing.delete(area);
    }
  }

  function adopt(body: unknown): boolean {
    const next = (body as { topicDismissals?: Snapshot } | null)?.topicDismissals;
    if (
      !next ||
      !Number.isSafeInteger(next.rev) ||
      next.rev < 0 ||
      !next.areas ||
      typeof next.areas !== "object" ||
      Array.isArray(next.areas)
    )
      return false;
    if (next.rev <= shared.rev) return true;
    shared = next;
    for (const area of views.keys()) {
      refresh(area);
      void migrate(area);
    }
    return true;
  }

  function of(area: string): ReadonlyMap<string, number> {
    if (!views.has(area)) {
      try {
        const raw = readLegacy(legacyKey(area));
        const old = raw && validMarks(JSON.parse(raw));
        if (old && old.size) legacy.set(area, Object.fromEntries(old));
      } catch (err) {
        console.error("[topic-dismiss] cannot read earlier folds", err);
      }
      refresh(area);
      void migrate(area);
    }
    return views.get(area)!;
  }

  async function set(tap: Tap) {
    const key = tap.area + "/" + tap.topic;
    const busy = pending.has(key);
    const at = Date.now();
    if (!tap.dismissed) rememberOpenTopics(tap.area, [tap.topic], at);
    pending.set(key, { tap, at });
    refresh(tap.area);
    if (busy) return;
    while (pending.has(key)) {
      const write = pending.get(key)!;
      try {
        if (!adopt(await post(write.tap))) throw new Error("Missing topic state");
      } catch (err) {
        if (pending.get(key) === write) failed(err);
      }
      if (pending.get(key) === write) pending.delete(key);
    }
    refresh(tap.area);
  }

  return { of, adopt, set, reopened, rememberOpenTopics };
}
