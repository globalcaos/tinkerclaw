// FORK 2026-11-25 — the owner asked that a child row under the thinking dots (a subagent or a fan-out unit this
// chat set running, longjob-rows.ts kind "child") opens on a click and shows the child's work as if it ran in the
// foreground. The child's row opens a trail drawn by job-trail.ts (the same renderer a long job's trail uses: the
// feed's `.msg.assistant`, `.msg-thinking`, `.tool-row` / `.tool-detail` markup, tool rows that open through
// `expandedTools`). Only the data source differs: a long job's trail comes from tinker-prod-ui's transcript reader,
// a child's from the gateway's `chat.history` for the child's own session key.
//
// A Claude Code session's history is imported from its CLI transcript: its rows carry no seq cursor, and a tool's
// result is folded into its call's row once it lands. So the fetcher keeps the rows it has seen keyed by their
// stable id (`__openclaw.externalId`, else `__openclaw.seq`), reads a short tail on each poll, replaces the rows
// it already holds and appends the new ones, and hands job-trail the whole entry list with `reset`.
//
// Pure functions plus one fetcher factory; no DOM.

import type { TrailEntry, TrailWire, JobTrail } from "./job-trail.js";
import { stripTaskLine } from "./wake-task.js";

/** The first read of a child: its whole history (the gateway's own cap). */
export const CHILD_HISTORY_FIRST_LIMIT = 1000;
/** Each later poll: the tail, enough to cover what a child does in a few seconds. */
export const CHILD_HISTORY_TAIL_LIMIT = 20;
/** The one agent of a child trail (job-trail draws a single agent without a section head). */
export const CHILD_TRAIL_AGENT_KEY = "run";

type Block = Record<string, unknown>;
type Row = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** A tool result as plain text: a string, or the `[{type:"text",text}]` array some paths serialise. */
function resultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : (str((b as { text?: unknown })?.text) ?? "")))
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

function blocksOf(row: Row): Block[] {
  const c = row.content;
  if (typeof c === "string") {
    return c.trim() ? [{ type: "text", text: c }] : [];
  }
  return Array.isArray(c) ? (c.filter((b) => b && typeof b === "object") as Block[]) : [];
}

const TOOL_CALL = new Set(["tool_use", "toolcall", "toolCall", "tool_call", "tooluse"]);
const TOOL_RESULT = new Set(["tool_result", "toolResult", "toolresult"]);

/** A history row's stable key: the CLI transcript's id, else the gateway seq, else null. */
export function childRowKey(row: unknown): string | null {
  const meta = (row as { __openclaw?: { externalId?: unknown; seq?: unknown } } | null)?.__openclaw;
  if (typeof meta?.externalId === "string" && meta.externalId) {
    return `x:${meta.externalId}`;
  }
  if (finite(meta?.seq)) {
    return `s:${meta.seq}`;
  }
  return null;
}

/**
 * A child's history rows as trail entries, in order: its task (each user row), thinking, narration, tool calls,
 * and each result (paired with its call by id, wherever it sits: inside the call's row or in a row of its own).
 */
export function childTrailEntries(rows: readonly unknown[]): TrailEntry[] {
  const out: TrailEntry[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") {
      continue;
    }
    const row = r as Row;
    const role = str(row.role) ?? "";
    const ts = finite(row.timestamp) ? row.timestamp : null;
    const model = str(row.model);
    if (role === "user") {
      // FORK 2026-12-06 (report acts, round 2): a ticket's wake may carry a `⟦TASK⟧` line; it never shows raw.
      const text = stripTaskLine(
        blocksOf(row)
          .filter((b) => b.type === "text")
          .map((b) => str(b.text) ?? "")
          .join("\n"),
      ).trim();
      if (text) {
        out.push({ t: "prompt", text, ts });
      }
      // A user row can also carry tool results (the Anthropic wire shape).
      for (const b of blocksOf(row)) {
        if (TOOL_RESULT.has(str(b.type) ?? "")) {
          out.push(resultEntry(b, ts));
        }
      }
      continue;
    }
    if (role === "toolResult" || role === "tool") {
      const id = str(row.toolCallId) ?? str(row.tool_use_id) ?? str(row.toolUseId);
      if (id) {
        out.push({
          t: "result",
          id,
          content: resultText(row.content),
          isError: row.isError === true || row.is_error === true,
          ts,
        });
      }
      continue;
    }
    if (role !== "assistant") {
      continue;
    }
    for (const b of blocksOf(row)) {
      const type = str(b.type) ?? "";
      if (type === "thinking") {
        out.push({ t: "thinking", text: str(b.thinking) ?? str(b.text) ?? "", ts, model });
      } else if (type === "text") {
        const text = str(b.text) ?? "";
        if (text.trim()) {
          out.push({ t: "text", text, ts, model });
        }
      } else if (TOOL_CALL.has(type)) {
        out.push({
          t: "tool",
          id: str(b.id),
          name: str(b.name) ?? "tool",
          input: b.input ?? b.arguments ?? {},
          ts,
          model,
        });
      } else if (TOOL_RESULT.has(type)) {
        out.push(resultEntry(b, ts));
      }
    }
  }
  return out;
}

function resultEntry(b: Block, ts: number | null): TrailEntry {
  return {
    t: "result",
    id: str(b.tool_use_id) ?? str(b.toolUseId) ?? str(b.toolCallId) ?? str(b.id),
    content: resultText(b.content),
    isError: b.is_error === true || b.isError === true,
    ts,
  };
}

/** The rows of one child seen so far, in order, replaced in place when a re-read brings them back changed. */
export type ChildRowStore = {
  keys: string[];
  rows: Map<string, unknown>;
  keyless: boolean;
  /** Whether the last merge changed a row a reader would see. */
  changed: boolean;
};

export function newChildRowStore(): ChildRowStore {
  return { keys: [], rows: new Map(), keyless: false, changed: false };
}

/**
 * Fold one read into the store. `whole`: the read is the child's whole history (the first read, or a re-read
 * after a gap), so it replaces the store. Returns false when a tail read does not reach back to any row already
 * held (more happened between two polls than one tail covers): the caller then reads the whole history again.
 */
export function mergeChildRows(
  store: ChildRowStore,
  rows: readonly unknown[],
  whole: boolean,
): boolean {
  const keyed = rows.map((r, i) => ({ r, k: childRowKey(r) ?? `i:${i}` }));
  const keyless = rows.some((r) => childRowKey(r) === null);
  if (whole) {
    store.keys = keyed.map((x) => x.k);
    store.rows = new Map(keyed.map((x) => [x.k, x.r]));
    store.keyless = keyless;
    store.changed = true;
    return true;
  }
  if (keyless || store.keyless) {
    return false; // rows with no stable id cannot be matched across reads
  }
  if (store.keys.length > 0 && keyed.length > 0 && !keyed.some((x) => store.rows.has(x.k))) {
    return false;
  }
  store.changed = false;
  for (const { r, k } of keyed) {
    const old = store.rows.get(k);
    if (old === undefined) {
      store.keys.push(k);
      store.changed = true;
    } else if (!store.changed && JSON.stringify(old) !== JSON.stringify(r)) {
      store.changed = true;
    }
    store.rows.set(k, r);
  }
  return true;
}

export function childStoreRows(store: ChildRowStore): unknown[] {
  return store.keys.map((k) => store.rows.get(k));
}

/** The newest timestamp among the rows (null when none has one). */
export function lastRowTime(rows: readonly unknown[]): number | null {
  let last: number | null = null;
  for (const r of rows) {
    const ts = (r as { timestamp?: unknown } | null)?.timestamp;
    if (finite(ts) && (last === null || ts > last)) {
      last = ts;
    }
  }
  return last;
}

/** What the page knows of a child from its row (the gateway's `fork.subagents.children` census). */
export type ChildRunInfo = {
  label?: string;
  status?: string;
  startedAt?: number;
  endedAt?: number;
  childSessionKey?: string;
};

export type ChildTrailFetchDeps = {
  /** Restored trails remain open across chat switches. Only the displayed parent needs rows. */
  visible?: (trail: JobTrail) => boolean;
  /** `chat.history` through the page's gateway client. */
  history: (params: {
    sessionKey: string;
    limit: number;
  }) => Promise<{ messages?: unknown[] } | null>;
  /** The child's row while the census still lists it (it drops ~90 s after the child ends). */
  childOf: (id: string) => ChildRunInfo | undefined;
};

/** The trail status a child's census status maps to; a child the census no longer lists has ended. */
export function childTrailStatus(info: ChildRunInfo | undefined, trail: JobTrail): string {
  const s = info?.status;
  if (s === "running" || s === "done" || s === "failed") {
    return s;
  }
  if (!info && trail.status !== "loading" && trail.status !== "running") {
    return trail.status; // already ended: keep its word (done / failed / ended)
  }
  return "ended";
}

/**
 * The `fetchTrail` of the child trails' controller: reads the child's history and answers in the long-job
 * trail's wire shape, one agent holding every entry (`reset`, since a call's row gains its result in place).
 */
export function createChildTrailFetcher(deps: ChildTrailFetchDeps) {
  const stores = new Map<string, ChildRowStore>();
  return async function fetchChildTrail(
    id: string,
    _cursor: string,
    trail: JobTrail,
  ): Promise<TrailWire> {
    if (deps.visible && !deps.visible(trail)) {
      return { status: trail.status, endedAt: trail.endedAt };
    }
    const info = deps.childOf(id);
    const sessionKey = info?.childSessionKey || trail.source;
    if (!sessionKey) {
      throw new Error("this child's session is not known");
    }
    let store = stores.get(id);
    const first = !store || store.keys.length === 0 || trail.agents.length === 0;
    if (!store || first) {
      store = newChildRowStore();
      stores.set(id, store);
    }
    const tail = first ? CHILD_HISTORY_FIRST_LIMIT : CHILD_HISTORY_TAIL_LIMIT;
    let res = await deps.history({ sessionKey, limit: tail });
    if (!mergeChildRows(store, res?.messages ?? [], first)) {
      // The pane can disappear while the short tail is in flight. Leave the gap for its next poll.
      if (deps.visible && !deps.visible(trail)) {
        return { status: trail.status, endedAt: trail.endedAt };
      }
      res = await deps.history({ sessionKey, limit: CHILD_HISTORY_FIRST_LIMIT });
      mergeChildRows(store, res?.messages ?? [], true);
    }
    const status = childTrailStatus(info, trail);
    const live = status === "running";
    return {
      id,
      label: info?.label || trail.label,
      session: trail.session,
      status,
      startedAt: finite(info?.startedAt) ? info.startedAt : trail.startedAt,
      // A trail reopened after a reload, once the census dropped the child, knows no end: its last row's time.
      endedAt: live
        ? null
        : finite(info?.endedAt)
          ? info.endedAt
          : (trail.endedAt ?? lastRowTime(childStoreRows(store)) ?? Date.now()),
      agents: [
        {
          key: CHILD_TRAIL_AGENT_KEY,
          kind: "child",
          label: info?.label || trail.label,
          startedAt: finite(info?.startedAt) ? info.startedAt : trail.startedAt,
          running: live,
          // Unchanged since the last read: nothing, so the page does not repaint for nothing.
          ...(store.changed
            ? { entries: childTrailEntries(childStoreRows(store)), reset: true }
            : {}),
        },
      ],
    };
  };
}
