// FORK 2026-12-05 (mega-chat phase 2, bible §5.88; tinker-ui.md §5.8BH): the MEMORY OF ENDED JOBS behind the job
// tickets of the tickets rail.
//
// Every job a chat sets running (the page's job census: long jobs, child runs, background tasks) is also a card in the
// rail. The census forgets an ended job: the long-job list holds running jobs only, and the gateway lists a child for
// ~90 s after it ends. So the page remembers each ended job here, with its verdict, for 24 h, and keeps that memory
// across a reload in localStorage. A background task is never remembered: its card lives only while it runs.
//
// Pure: no DOM, no fetch, no clock. app.ts feeds each answered poll in, reads a long job's verdict from its state.json
// once, and stores the result.
import type { LongjobJob } from "./longjob-rows.js";

/** Where the memory is kept across a reload (the page's own storage, never the desk file). */
export const JOB_MEMORY_KEY = "tinker.jobTickets";
/** Ended jobs kept per chat, newest first. */
export const ENDED_PER_CHAT = 12;
/** How long an ended job, and a removed card's id, are kept after the job's end. */
export const ENDED_KEEP_MS = 24 * 3600_000;

/** The kinds that are remembered once ended (a background task is not). */
export type EndedKind = "child" | "agents" | "process";

/**
 * done / failed: the job's own verdict. pending: a long job just left the list and its state.json is being read.
 * unknown: it ended but its result could not be read.
 */
export type EndedVerdict = "done" | "failed" | "pending" | "unknown";

/** One ended job as the memory keeps it. No task text: that is read from the chat when the card is drawn. */
export type EndedJob = {
  id: string;
  kind: EndedKind;
  label: string;
  /** A child's model; an agents job's distinct models, comma separated; "" when none is known. */
  model: string;
  /** The chat that set it running. */
  session: string;
  /** A child's own session (what its work and its lines are read from). */
  childSessionKey?: string;
  startedAt: number | null;
  endedAt: number;
  verdict: EndedVerdict;
};

export type JobMemory = {
  /** Newest end first. */
  ended: EndedJob[];
  /** Ids of removed cards, each with the time it can be forgotten. */
  removed: Record<string, number>;
  /** The long jobs running in the last answered list; not stored (a reload starts from the next answer). */
  running: LongjobJob[];
};

export function emptyJobMemory(): JobMemory {
  return { ended: [], removed: {}, running: [] };
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

function longKind(job: LongjobJob): EndedKind {
  return job.kind === "agents" ? "agents" : "process";
}

function modelsOf(job: LongjobJob): string {
  if (typeof job.model === "string" && job.model) {
    return job.model;
  }
  const seen: string[] = [];
  for (const a of Array.isArray(job.agents) ? job.agents : []) {
    if (typeof a?.model === "string" && a.model && !seen.includes(a.model)) {
      seen.push(a.model);
    }
  }
  return seen.join(",");
}

/** The verdict a finished long job's state.json `status` gives: done is a success, a final word that is not one fails. */
export function verdictOfState(status: unknown): EndedVerdict {
  if (status === "done" || status === "ok") {
    return "done";
  }
  if (typeof status !== "string" || !status || status === "running") {
    return "unknown";
  }
  return "failed";
}

/**
 * The newest ENDED_PER_CHAT ended jobs of each chat, each for ENDED_KEEP_MS after its end; removed ids for the same
 * time. `chatKey` gives one chat's two key forms (`tinker:x` and `agent:main:tinker:x`) one name.
 */
export function pruneJobMemory(mem: JobMemory, now: number, chatKey = (s: string) => s): JobMemory {
  const perChat = new Map<string, number>();
  const ended = mem.ended
    .filter((j) => j.endedAt + ENDED_KEEP_MS > now)
    .toSorted((a, b) => b.endedAt - a.endedAt)
    .filter((j) => {
      const k = chatKey(j.session);
      const n = perChat.get(k) ?? 0;
      perChat.set(k, n + 1);
      return n < ENDED_PER_CHAT;
    });
  const removed: Record<string, number> = {};
  for (const [id, until] of Object.entries(mem.removed)) {
    if (until > now) {
      removed[id] = until;
    }
  }
  return { ended, removed, running: mem.running };
}

/**
 * One poll of the census into the memory. A list that did not answer is null and changes nothing: a server hiccup is
 * not an ended job. A child seen done or failed is remembered with that verdict. A long job that ran in the last
 * answered list and is missing from this answered one has ended: remembered as pending until its verdict is read.
 */
export function noteJobCensus(
  mem: JobMemory,
  lists: { longjobs: readonly LongjobJob[] | null; children: readonly LongjobJob[] | null },
  now: number,
  chatKey = (s: string) => s,
): JobMemory {
  const known = new Set(mem.ended.map((j) => j.id));
  const add: EndedJob[] = [];
  const keep = (id: string) => !known.has(id) && !(id in mem.removed);
  let running = mem.running;
  if (lists.longjobs) {
    const live = lists.longjobs.filter(
      (j) =>
        j && typeof j.id === "string" && typeof j.session === "string" && j.status === "running",
    );
    const still = new Set(live.map((j) => j.id));
    for (const j of mem.running) {
      if (!still.has(j.id) && keep(j.id)) {
        known.add(j.id);
        add.push({
          id: j.id,
          kind: longKind(j),
          label: j.label || j.id,
          model: modelsOf(j),
          session: j.session as string,
          startedAt: finite(j.startedAt) ? j.startedAt : null,
          endedAt: now,
          verdict: "pending",
        });
      }
    }
    running = live;
  }
  for (const c of lists.children ?? []) {
    if (
      !c ||
      typeof c.id !== "string" ||
      typeof c.session !== "string" ||
      (c.status !== "done" && c.status !== "failed") ||
      !keep(c.id)
    ) {
      continue;
    }
    known.add(c.id);
    add.push({
      id: c.id,
      kind: "child",
      label: c.label || c.id,
      model: typeof c.model === "string" ? c.model : "",
      session: c.session,
      ...(typeof c.childSessionKey === "string" && c.childSessionKey
        ? { childSessionKey: c.childSessionKey }
        : {}),
      startedAt: finite(c.startedAt) ? c.startedAt : null,
      endedAt: finite(c.endedAt) ? c.endedAt : now,
      verdict: c.status,
    });
  }
  // Nothing ended and nothing expired: the same `ended` and `removed`, so the page stores nothing.
  const expired =
    mem.ended.some((j) => j.endedAt + ENDED_KEEP_MS <= now) ||
    Object.values(mem.removed).some((until) => until <= now);
  if (add.length === 0 && !expired) {
    return running === mem.running ? mem : { ...mem, running };
  }
  return pruneJobMemory(
    { ended: [...add, ...mem.ended], removed: mem.removed, running },
    now,
    chatKey,
  );
}

/** The long jobs whose verdict is still to be read. */
export function pendingVerdicts(mem: JobMemory): EndedJob[] {
  return mem.ended.filter((j) => j.verdict === "pending");
}

/** A long job's verdict, read later; `endedAt` when its state.json names the time of its last write. */
export function setJobVerdict(
  mem: JobMemory,
  id: string,
  verdict: EndedVerdict,
  endedAt?: number,
): JobMemory {
  if (!mem.ended.some((j) => j.id === id)) {
    return mem;
  }
  return {
    ...mem,
    ended: mem.ended
      .map((j) => (j.id === id ? { ...j, verdict, ...(finite(endedAt) ? { endedAt } : {}) } : j))
      .toSorted((a, b) => b.endedAt - a.endedAt),
  };
}

/** Removes ended jobs' cards: forgotten now, their ids kept until 24 h after their end so a list cannot bring them back. */
export function removeEndedJobs(mem: JobMemory, ids: readonly string[], now: number): JobMemory {
  const gone = new Set(ids);
  if (gone.size === 0) {
    return mem;
  }
  const removed = { ...mem.removed };
  for (const id of gone) {
    const j = mem.ended.find((x) => x.id === id);
    removed[id] = Math.max(removed[id] ?? 0, (j ? j.endedAt : now) + ENDED_KEEP_MS);
  }
  return { ...mem, ended: mem.ended.filter((j) => !gone.has(j.id)), removed };
}

/** The stored form: the ended jobs and the removed ids, nothing else. */
export function serializeJobMemory(mem: JobMemory): string {
  return JSON.stringify({ v: 1, ended: mem.ended, removed: mem.removed });
}

const KINDS: ReadonlySet<unknown> = new Set(["child", "agents", "process"]);
const VERDICTS: ReadonlySet<unknown> = new Set(["done", "failed", "pending", "unknown"]);

function endedFrom(x: unknown): EndedJob | null {
  const o = x as Record<string, unknown> | null;
  if (
    !o ||
    typeof o !== "object" ||
    typeof o.id !== "string" ||
    !o.id ||
    typeof o.session !== "string" ||
    !o.session ||
    !KINDS.has(o.kind) ||
    !finite(o.endedAt)
  ) {
    return null;
  }
  // A verdict that was being read when the page closed is read again.
  const verdict = VERDICTS.has(o.verdict) ? (o.verdict as EndedVerdict) : "unknown";
  return {
    id: o.id,
    kind: o.kind as EndedKind,
    label: typeof o.label === "string" && o.label ? o.label : o.id,
    model: typeof o.model === "string" ? o.model : "",
    session: o.session,
    ...(typeof o.childSessionKey === "string" && o.childSessionKey
      ? { childSessionKey: o.childSessionKey }
      : {}),
    startedAt: finite(o.startedAt) ? o.startedAt : null,
    endedAt: o.endedAt,
    verdict,
  };
}

/** The memory from its stored form; anything broken or missing reads as an empty memory (or loses only that entry). */
export function parseJobMemory(
  raw: string | null | undefined,
  now: number,
  chatKey = (s: string) => s,
): JobMemory {
  let data: unknown = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    return emptyJobMemory();
  }
  const o = data as { ended?: unknown; removed?: unknown } | null;
  if (!o || typeof o !== "object") {
    return emptyJobMemory();
  }
  const ended = (Array.isArray(o.ended) ? o.ended : [])
    .map(endedFrom)
    .filter((j): j is EndedJob => j !== null);
  const removed: Record<string, number> = {};
  if (o.removed && typeof o.removed === "object" && !Array.isArray(o.removed)) {
    for (const [id, until] of Object.entries(o.removed as Record<string, unknown>)) {
      if (finite(until)) {
        removed[id] = until;
      }
    }
  }
  const seen = new Set<string>();
  const unique = ended.filter((j) => {
    if (j.id in removed || seen.has(j.id)) {
      return false;
    }
    seen.add(j.id);
    return true;
  });
  return pruneJobMemory({ ended: unique, removed, running: [] }, now, chatKey);
}
