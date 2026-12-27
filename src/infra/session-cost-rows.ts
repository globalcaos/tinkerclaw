/**
 * FORK 2026-12-23 (bug-log `sessions-usage-window-reread`): a transcript as the cost folds need it,
 * packed into numbers.
 *
 * A summary of a transcript is a fold over its user and assistant entries inside one time window.
 * The folds were kept per window, so a window that moved (every one of them does at midnight) had
 * nothing to start from and each transcript was read again from byte 0. These rows hold what any
 * window's fold reads of an entry, in file order, so the next window is folded from memory.
 *
 * A row is a run of numbers: its flags, then one number per flag that says "present", in the order
 * of the ROW_* constants. A user turn takes 2 numbers, an assistant message with usage and cost
 * about 14; the rows of the synthetic week are 1.6 % of its transcripts' size. The numbers are
 * doubles, so a value comes back exactly as it was read and a fold over rows equals a fold over the
 * file.
 *
 * Costs are kept as the transcript recorded them, never as priced here: prices come from the config
 * at fold time (session-cost-usage.ts).
 */
import type { ParsedTranscriptEntry } from "./session-cost-usage.types.js";

/**
 * Bump when the same JSONL could produce different rows (line skipping, parseCostLine,
 * usage normalization, tool extraction or stop reasons). Prices are applied after parsing.
 * The saved file layout has its own version in session-cost-transcripts.ts.
 */
export const COST_PARSER_VERSION = 1;

/** What a cost fold reads of a transcript entry. */
export type CostEntry = Omit<ParsedTranscriptEntry, "message">;

export type CostRows = {
  /** The packed rows; only the first `used` numbers are. */
  data: Float64Array;
  used: number;
  /** Tool names and provider/model pairs, by the index a row holds. */
  tools: string[];
  models: Array<{ provider: string | undefined; model: string | undefined }>;
  /** Earliest and latest entry time (undefined: no entry has one). */
  minTs: number | undefined;
  maxTs: number | undefined;
};

const ROW_ASSISTANT = 1;
const ROW_FAILED = 1 << 1;
const ROW_TS = 1 << 2;
const ROW_DURATION = 1 << 3;
const ROW_TOOLS = 1 << 4;
const ROW_RESULTS = 1 << 5;
/** Usage is present, and with it the provider/model index. */
const ROW_USAGE = 1 << 6;
const ROW_INPUT = 1 << 7;
const ROW_OUTPUT = 1 << 8;
const ROW_CACHE_READ = 1 << 9;
const ROW_CACHE_WRITE = 1 << 10;
const ROW_TOTAL = 1 << 11;
/** The transcript recorded a cost, and with it its total. */
const ROW_COST = 1 << 12;
const ROW_COST_INPUT = 1 << 13;
const ROW_COST_OUTPUT = 1 << 14;
const ROW_COST_CACHE_READ = 1 << 15;
const ROW_COST_CACHE_WRITE = 1 << 16;

const FIRST_CAPACITY = 64;

/** Stop reasons a summary counts as an error. A row keeps only that it was one of them. */
export const COST_ERROR_STOP_REASONS: ReadonlySet<string> = new Set([
  "error",
  "aborted",
  "timeout",
]);

export function newCostRows(): CostRows {
  return {
    data: new Float64Array(FIRST_CAPACITY),
    used: 0,
    tools: [],
    models: [],
    minTs: undefined,
    maxTs: undefined,
  };
}

/** Appends entries to `rows`, one packed row each. The rows already there are never touched. */
export function costRowWriter(rows: CostRows): (entry: CostEntry) => void {
  const toolIndex = new Map(rows.tools.map((name, i) => [name, i]));
  const modelIndex = new Map(rows.models.map((m, i) => [modelKey(m.provider, m.model), i]));
  const push = (value: number): void => {
    if (rows.used === rows.data.length) {
      const grown = new Float64Array(Math.max(FIRST_CAPACITY, rows.data.length * 2));
      grown.set(rows.data);
      rows.data = grown;
    }
    rows.data[rows.used++] = value;
  };
  const indexOfTool = (name: string): number => {
    let i = toolIndex.get(name);
    if (i === undefined) {
      i = rows.tools.push(name) - 1;
      toolIndex.set(name, i);
    }
    return i;
  };
  const indexOfModel = (provider: string | undefined, model: string | undefined): number => {
    const key = modelKey(provider, model);
    let i = modelIndex.get(key);
    if (i === undefined) {
      i = rows.models.push({ provider, model }) - 1;
      modelIndex.set(key, i);
    }
    return i;
  };
  return (entry) => {
    const at = rows.used;
    push(0); // the flags, once every field below has said whether it is there
    let flags = entry.role === "assistant" ? ROW_ASSISTANT : 0;
    const field = (flag: number, value: number | undefined): void => {
      if (value !== undefined) {
        flags |= flag;
        push(value);
      }
    };
    if (entry.stopReason && COST_ERROR_STOP_REASONS.has(entry.stopReason)) {
      flags |= ROW_FAILED;
    }
    const ts = entry.timestamp?.getTime();
    if (ts !== undefined) {
      rows.minTs = rows.minTs === undefined ? ts : Math.min(rows.minTs, ts);
      rows.maxTs = rows.maxTs === undefined ? ts : Math.max(rows.maxTs, ts);
    }
    field(ROW_TS, ts);
    field(ROW_DURATION, entry.durationMs);
    if (entry.toolNames.length > 0) {
      flags |= ROW_TOOLS;
      push(entry.toolNames.length);
      for (const name of entry.toolNames) {
        push(indexOfTool(name));
      }
    }
    if (entry.toolResultCounts.total > 0) {
      flags |= ROW_RESULTS;
      push(entry.toolResultCounts.total);
      push(entry.toolResultCounts.errors);
    }
    const { usage, costBreakdown } = entry;
    if (usage) {
      // Provider, model and cost count only for an entry that has usage (applyCostFoldEntry).
      flags |= ROW_USAGE;
      push(indexOfModel(entry.provider, entry.model));
      field(ROW_INPUT, usage.input);
      field(ROW_OUTPUT, usage.output);
      field(ROW_CACHE_READ, usage.cacheRead);
      field(ROW_CACHE_WRITE, usage.cacheWrite);
      field(ROW_TOTAL, usage.total);
      if (costBreakdown?.total !== undefined) {
        field(ROW_COST, costBreakdown.total);
        field(ROW_COST_INPUT, costBreakdown.input);
        field(ROW_COST_OUTPUT, costBreakdown.output);
        field(ROW_COST_CACHE_READ, costBreakdown.cacheRead);
        field(ROW_COST_CACHE_WRITE, costBreakdown.cacheWrite);
      }
    }
    rows.data[at] = flags;
  };
}

/** Gives back the room the rows did not need: most transcripts never grow again. */
export function trimCostRows(rows: CostRows): void {
  if (rows.data.length > rows.used) {
    rows.data = rows.data.slice(0, rows.used);
  }
}

function modelKey(provider: string | undefined, model: string | undefined): string {
  return JSON.stringify([provider ?? null, model ?? null]);
}

/**
 * Reads the rows from number `from` on, up to `to`, as the entries they were packed from: `onEntry`
 * for each, until `stop` says so after one. Returns where the next row starts (`to` when done).
 */
export function readCostRows(params: {
  rows: CostRows;
  from: number;
  to: number;
  onEntry: (entry: CostEntry) => void;
  stop?: () => boolean;
}): number {
  const { rows, to, onEntry, stop } = params;
  const { data } = rows;
  let at = params.from;
  let flags = 0;
  const field = (flag: number): number | undefined =>
    (flags & flag) !== 0 ? data[at++] : undefined;
  while (at < to) {
    flags = data[at++];
    const ts = field(ROW_TS);
    const durationMs = field(ROW_DURATION);
    const toolNames: string[] = [];
    for (let left = field(ROW_TOOLS) ?? 0; left > 0; left--) {
      toolNames.push(rows.tools[data[at++]]);
    }
    const toolResultCounts =
      (flags & ROW_RESULTS) !== 0
        ? { total: data[at++], errors: data[at++] }
        : { total: 0, errors: 0 };
    const entry: CostEntry = {
      role: (flags & ROW_ASSISTANT) !== 0 ? "assistant" : "user",
      timestamp: ts === undefined ? undefined : new Date(ts),
      durationMs,
      toolNames,
      toolResultCounts,
      stopReason: (flags & ROW_FAILED) !== 0 ? "error" : undefined,
    };
    if ((flags & ROW_USAGE) !== 0) {
      const { provider, model } = rows.models[data[at++]];
      entry.provider = provider;
      entry.model = model;
      entry.usage = {
        input: field(ROW_INPUT),
        output: field(ROW_OUTPUT),
        cacheRead: field(ROW_CACHE_READ),
        cacheWrite: field(ROW_CACHE_WRITE),
        total: field(ROW_TOTAL),
      };
      if ((flags & ROW_COST) !== 0) {
        entry.costBreakdown = {
          total: field(ROW_COST),
          input: field(ROW_COST_INPUT),
          output: field(ROW_COST_OUTPUT),
          cacheRead: field(ROW_COST_CACHE_READ),
          cacheWrite: field(ROW_COST_CACHE_WRITE),
        };
        entry.costTotal = entry.costBreakdown.total;
      }
    }
    onEntry(entry);
    if (stop?.()) {
      break;
    }
  }
  return at;
}
