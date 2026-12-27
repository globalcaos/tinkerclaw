import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import type { NormalizedUsage, UsageLike } from "../agents/usage.js";
import { normalizeUsage } from "../agents/usage.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import {
  isPrimarySessionTranscriptFileName,
  isSessionArchiveArtifactName,
  isUsageCountedSessionTranscriptFileName,
  parseSessionArchiveTimestamp,
  parseUsageCountedSessionIdFromFileName,
} from "../config/sessions/artifacts.js";
import {
  resolveSessionFilePath,
  resolveSessionTranscriptsDirForAgent,
} from "../config/sessions/paths.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { stripEnvelope, stripMessageIdHints } from "../shared/chat-envelope.js";
import { asFiniteNumber } from "../shared/number-coercion.js";
import { normalizeOptionalString } from "../shared/string-coerce.js";
import { countToolResults, extractToolCallNames } from "../utils/transcript-tools.js";
import { estimateUsageCost, resolveModelCostConfig } from "../utils/usage-format.js";
import { yieldToEventLoop, type JsonlSliceOptions } from "./jsonl-slices.js";
import { COST_ERROR_STOP_REASONS, readCostRows, type CostEntry } from "./session-cost-rows.js";
import {
  accountTranscriptFolds,
  flushSavedTranscriptCostsForTest,
  heldTranscriptCosts,
  readTranscriptCosts,
  resetTranscriptCostsForTest,
  setSavedTranscriptCostsDirForTest,
  type TranscriptCosts,
} from "./session-cost-transcripts.js";
import type {
  CostBreakdown,
  CostUsageTotals,
  CostUsageSummary,
  DiscoveredSession,
  ParsedTranscriptEntry,
  ParsedUsageEntry,
  SessionCostSummary,
  SessionDailyLatency,
  SessionDailyMessageCounts,
  SessionDailyModelUsage,
  SessionDailyUsage,
  SessionLatencyStats,
  SessionLogEntry,
  SessionMessageCounts,
  SessionModelUsage,
  SessionToolUsage,
  SessionUsageTimePoint,
  SessionUsageTimeSeries,
} from "./session-cost-usage.types.js";

export type {
  CostUsageDailyEntry,
  CostUsageSummary,
  CostUsageTotals,
  DiscoveredSession,
  SessionCostSummary,
  SessionDailyLatency,
  SessionDailyMessageCounts,
  SessionDailyModelUsage,
  SessionDailyUsage,
  SessionLatencyStats,
  SessionLogEntry,
  SessionMessageCounts,
  SessionModelUsage,
  SessionToolUsage,
  SessionUsageTimePoint,
  SessionUsageTimeSeries,
} from "./session-cost-usage.types.js";

const emptyTotals = (): CostUsageTotals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  totalCost: 0,
  inputCost: 0,
  outputCost: 0,
  cacheReadCost: 0,
  cacheWriteCost: 0,
  missingCostEntries: 0,
});

const extractCostBreakdown = (usageRaw?: UsageLike | null): CostBreakdown | undefined => {
  if (!usageRaw || typeof usageRaw !== "object") {
    return undefined;
  }
  const record = usageRaw as Record<string, unknown>;
  const cost = record.cost as Record<string, unknown> | undefined;
  if (!cost) {
    return undefined;
  }

  const total = asFiniteNumber(cost.total);
  if (total === undefined || total < 0) {
    return undefined;
  }

  return {
    total,
    input: asFiniteNumber(cost.input),
    output: asFiniteNumber(cost.output),
    cacheRead: asFiniteNumber(cost.cacheRead),
    cacheWrite: asFiniteNumber(cost.cacheWrite),
  };
};

const parseTimestamp = (entry: Record<string, unknown>): Date | undefined => {
  const raw = entry.timestamp;
  if (typeof raw === "string") {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.valueOf())) {
      return parsed;
    }
  }
  const message = entry.message as Record<string, unknown> | undefined;
  const messageTimestamp = asFiniteNumber(message?.timestamp);
  if (messageTimestamp !== undefined) {
    const parsed = new Date(messageTimestamp);
    if (!Number.isNaN(parsed.valueOf())) {
      return parsed;
    }
  }
  return undefined;
};

const parseTranscriptEntry = (entry: Record<string, unknown>): ParsedTranscriptEntry | null => {
  const message = entry.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== "object") {
    return null;
  }

  const roleRaw = message.role;
  const role = roleRaw === "user" || roleRaw === "assistant" ? roleRaw : undefined;
  if (!role) {
    return null;
  }

  const usageRaw =
    (message.usage as UsageLike | undefined) ?? (entry.usage as UsageLike | undefined);
  const usage = usageRaw ? (normalizeUsage(usageRaw) ?? undefined) : undefined;

  const provider =
    (typeof message.provider === "string" ? message.provider : undefined) ??
    (typeof entry.provider === "string" ? entry.provider : undefined);
  const model =
    (typeof message.model === "string" ? message.model : undefined) ??
    (typeof entry.model === "string" ? entry.model : undefined);

  const costBreakdown = extractCostBreakdown(usageRaw);
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  const durationMs = asFiniteNumber(message.durationMs ?? entry.durationMs);

  return {
    message,
    role,
    timestamp: parseTimestamp(entry),
    durationMs,
    usage,
    costTotal: costBreakdown?.total,
    costBreakdown,
    provider,
    model,
    stopReason,
    toolNames: extractToolCallNames(message),
    toolResultCounts: countToolResults(message),
  };
};

// FORK 2026-11-28: was `date.toLocaleDateString("en-CA", { timeZone: <host zone> })`, two Intl
// objects per transcript entry (2.7 % of the gateway's busy time in one Pi profile). Same output
// from one formatter per host zone; the zone only changes for this process when TZ is assigned.
// FORK 2026-12-23: and one format per quarter hour. Every zone's midnight falls on a UTC quarter hour.
const DAY_KEY_SPAN_MS = 15 * 60 * 1000;
const DAY_KEYS_MAX = 8192;
let dayKeyFormat:
  | { tzEnv: string | undefined; fmt: Intl.DateTimeFormat; keys: Map<number, string> }
  | undefined;
const formatDayKey = (date: Date): string => {
  const tzEnv = process.env.TZ;
  if (!dayKeyFormat || dayKeyFormat.tzEnv !== tzEnv) {
    dayKeyFormat = {
      tzEnv,
      fmt: new Intl.DateTimeFormat("en-CA", {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
      keys: new Map(),
    };
  }
  const { fmt, keys } = dayKeyFormat;
  const span = Math.floor(date.getTime() / DAY_KEY_SPAN_MS);
  let key = keys.get(span);
  if (key === undefined) {
    key = fmt.format(date);
    if (keys.size >= DAY_KEYS_MAX) {
      keys.clear();
    }
    keys.set(span, key);
  }
  return key;
};

const computeLatencyStats = (values: number[]): SessionLatencyStats | undefined => {
  if (!values.length) {
    return undefined;
  }
  const sorted = values.toSorted((a, b) => a - b);
  const total = sorted.reduce((sum, v) => sum + v, 0);
  const count = sorted.length;
  const p95Index = Math.max(0, Math.ceil(count * 0.95) - 1);
  return {
    count,
    avgMs: total / count,
    p95Ms: sorted[p95Index] ?? sorted[count - 1],
    minMs: sorted[0],
    maxMs: sorted[count - 1],
  };
};

const applyUsageTotals = (totals: CostUsageTotals, usage: NormalizedUsage) => {
  totals.input += usage.input ?? 0;
  totals.output += usage.output ?? 0;
  totals.cacheRead += usage.cacheRead ?? 0;
  totals.cacheWrite += usage.cacheWrite ?? 0;
  const totalTokens =
    usage.total ??
    (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  totals.totalTokens += totalTokens;
};

const applyCostBreakdown = (totals: CostUsageTotals, costBreakdown: CostBreakdown | undefined) => {
  if (costBreakdown === undefined || costBreakdown.total === undefined) {
    return;
  }
  totals.totalCost += costBreakdown.total;
  totals.inputCost += costBreakdown.input ?? 0;
  totals.outputCost += costBreakdown.output ?? 0;
  totals.cacheReadCost += costBreakdown.cacheRead ?? 0;
  totals.cacheWriteCost += costBreakdown.cacheWrite ?? 0;
};

// Legacy function for backwards compatibility (no cost breakdown available)
const applyCostTotal = (totals: CostUsageTotals, costTotal: number | undefined) => {
  if (costTotal === undefined) {
    totals.missingCostEntries += 1;
    return;
  }
  totals.totalCost += costTotal;
};

async function* readJsonlRecords(filePath: string): AsyncGenerator<Record<string, unknown>> {
  const fileStream = fs.createReadStream(filePath, { encoding: "utf-8" });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== "object") {
          continue;
        }
        yield parsed as Record<string, unknown>;
      } catch {
        // Ignore malformed lines
      }
    }
  } finally {
    rl.close();
    fileStream.destroy();
  }
}

type ModelCost = ReturnType<typeof resolveModelCostConfig>;

/**
 * Fill in an entry's cost: what the transcript recorded, or an estimate at the prices in force now.
 * With `prices`, a map for one run over many entries, each model's price is looked up once.
 */
function priceEntry(
  entry: CostEntry,
  config: OpenClawConfig | undefined,
  prices?: Map<string, ModelCost>,
): void {
  if (!entry.usage) {
    return;
  }
  const key = `${entry.provider ?? ""}\u0000${entry.model ?? ""}`;
  let cost = prices?.get(key);
  if (!prices?.has(key)) {
    cost = resolveModelCostConfig({ provider: entry.provider, model: entry.model, config });
    prices?.set(key, cost);
  }
  if (cost?.tieredPricing && cost.tieredPricing.length > 0) {
    // When tiered pricing is configured, always recompute to override
    // the flat-rate cost that the transport layer wrote into the transcript.
    // Clear costBreakdown so downstream aggregation uses the recomputed total
    // instead of the stale flat-rate breakdown from the transport layer.
    entry.costTotal = estimateUsageCost({ usage: entry.usage, cost });
    entry.costBreakdown = undefined;
  } else if (entry.costTotal === undefined) {
    // Fill in missing cost estimates.
    entry.costTotal = estimateUsageCost({ usage: entry.usage, cost });
  }
}

async function scanTranscriptFile(params: {
  filePath: string;
  config?: OpenClawConfig;
  onEntry: (entry: ParsedTranscriptEntry) => void;
}): Promise<void> {
  for await (const parsed of readJsonlRecords(params.filePath)) {
    const entry = parseTranscriptEntry(parsed);
    if (entry) {
      priceEntry(entry, params.config);
      params.onEntry(entry);
    }
  }
}

async function scanUsageFile(params: {
  filePath: string;
  config?: OpenClawConfig;
  onEntry: (entry: ParsedUsageEntry) => void;
}): Promise<void> {
  await scanTranscriptFile({
    filePath: params.filePath,
    config: params.config,
    onEntry: (entry) => {
      if (!entry.usage) {
        return;
      }
      params.onEntry({
        usage: entry.usage,
        costTotal: entry.costTotal,
        costBreakdown: entry.costBreakdown,
        provider: entry.provider,
        model: entry.model,
        timestamp: entry.timestamp,
      });
    },
  });
}

export function resolveExistingUsageSessionFile(params: {
  sessionId?: string;
  sessionEntry?: SessionEntry;
  sessionFile?: string;
  agentId?: string;
}): string | undefined {
  const candidate =
    params.sessionFile ??
    (params.sessionId
      ? resolveSessionFilePath(params.sessionId, params.sessionEntry, {
          agentId: params.agentId,
        })
      : undefined);

  if (candidate && fs.existsSync(candidate)) {
    return candidate;
  }

  const sessionId = params.sessionId?.trim();
  if (!sessionId) {
    return candidate;
  }

  try {
    const sessionsDir = candidate
      ? path.dirname(candidate)
      : resolveSessionTranscriptsDirForAgent(params.agentId);
    const baseFileName = `${sessionId}.jsonl`;
    const entries = fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((entry) => {
      return (
        entry.isFile() &&
        (entry.name === baseFileName ||
          entry.name.startsWith(`${baseFileName}.reset.`) ||
          entry.name.startsWith(`${baseFileName}.deleted.`))
      );
    });

    const primary = entries.find((entry) => entry.name === baseFileName);
    if (primary) {
      return path.join(sessionsDir, primary.name);
    }

    const latestArchive = entries
      .filter((entry) => isSessionArchiveArtifactName(entry.name))
      .map((entry) => entry.name)
      .toSorted((a, b) => {
        const tsA =
          parseSessionArchiveTimestamp(a, "deleted") ??
          parseSessionArchiveTimestamp(a, "reset") ??
          0;
        const tsB =
          parseSessionArchiveTimestamp(b, "deleted") ??
          parseSessionArchiveTimestamp(b, "reset") ??
          0;
        return tsB - tsA || b.localeCompare(a);
      })[0];

    return latestArchive ? path.join(sessionsDir, latestArchive) : candidate;
  } catch {
    return candidate;
  }
}

export async function loadCostUsageSummary(params?: {
  startMs?: number;
  endMs?: number;
  days?: number; // Deprecated, for backwards compatibility
  config?: OpenClawConfig;
  agentId?: string;
}): Promise<CostUsageSummary> {
  const now = new Date();
  let sinceTime: number;
  let untilTime: number;

  if (params?.startMs !== undefined && params?.endMs !== undefined) {
    sinceTime = params.startMs;
    untilTime = params.endMs;
  } else {
    // Fallback to days-based calculation for backwards compatibility
    const days = Math.max(1, Math.floor(params?.days ?? 30));
    const since = new Date(now);
    since.setDate(since.getDate() - (days - 1));
    sinceTime = since.getTime();
    untilTime = now.getTime();
  }

  const dailyMap = new Map<string, CostUsageTotals>();
  const totals = emptyTotals();

  const sessionsDir = resolveSessionTranscriptsDirForAgent(params?.agentId);
  const entries = await fs.promises.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const files = (
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && isUsageCountedSessionTranscriptFileName(entry.name))
        .map(async (entry) => {
          const filePath = path.join(sessionsDir, entry.name);
          const stats = await fs.promises.stat(filePath).catch(() => null);
          if (!stats) {
            return null;
          }
          // Include file if it was modified after our start time
          if (stats.mtimeMs < sinceTime) {
            return null;
          }
          return filePath;
        }),
    )
  ).filter((filePath): filePath is string => Boolean(filePath));

  for (const filePath of files) {
    await scanUsageFile({
      filePath,
      config: params?.config,
      onEntry: (entry) => {
        const ts = entry.timestamp?.getTime();
        if (!ts || ts < sinceTime || ts > untilTime) {
          return;
        }
        const dayKey = formatDayKey(entry.timestamp ?? now);
        const bucket = dailyMap.get(dayKey) ?? emptyTotals();
        applyUsageTotals(bucket, entry.usage);
        if (entry.costBreakdown?.total !== undefined) {
          applyCostBreakdown(bucket, entry.costBreakdown);
        } else {
          applyCostTotal(bucket, entry.costTotal);
        }
        dailyMap.set(dayKey, bucket);

        applyUsageTotals(totals, entry.usage);
        if (entry.costBreakdown?.total !== undefined) {
          applyCostBreakdown(totals, entry.costBreakdown);
        } else {
          applyCostTotal(totals, entry.costTotal);
        }
      },
    });
  }

  const daily = Array.from(dailyMap.entries())
    .map(([date, bucket]) => Object.assign({ date }, bucket))
    .toSorted((a, b) => a.date.localeCompare(b.date));

  // Calculate days for backwards compatibility in response
  const days = Math.ceil((untilTime - sinceTime) / (24 * 60 * 60 * 1000)) + 1;

  return {
    updatedAt: Date.now(),
    days,
    daily,
    totals,
  };
}

const DISCOVERY_SLICE_MS = 20;

function statIfPresent(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/**
 * Scan all transcript files to discover sessions not in the session store.
 * Returns basic metadata for each discovered session.
 */
export async function discoverAllSessions(params?: {
  agentId?: string;
  startMs?: number;
  endMs?: number;
  /**
   * Open each transcript in the window to find its first user message (default true). FORK
   * 2026-12-08: sessions.usage passes false; it never reads the field, and the search opened every
   * in-window transcript (a whole file when it holds no user message) on every discovery.
   */
  readFirstUserMessage?: boolean;
}): Promise<DiscoveredSession[]> {
  const sessionsDir = resolveSessionTranscriptsDirForAgent(params?.agentId);
  const entries = await fs.promises.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const readFirstUserMessage = params?.readFirstUserMessage ?? true;

  const discovered = new Map<string, DiscoveredSession>();

  // FORK 2026-12-08: stat first, then walk the results in directory order so tie-breaking below is
  // unchanged. FORK 2026-12-23 (bug-log `sessions-usage-window-reread`): on the caller's turn, in
  // slices of time. Batches of 16 awaited one after another cost a loop turn each, 1,400 of them for
  // the live folder's 22,000 files, which at 58 ms a turn is over a minute per call; a stat is
  // some microseconds. It also stays out of the thread pool, where a session-store fsync would queue.
  const candidates = entries.filter(
    (entry) => entry.isFile() && isUsageCountedSessionTranscriptFileName(entry.name),
  );
  const statsByIndex: Array<fs.Stats | undefined> = [];
  let sliceStart = performance.now();
  for (const entry of candidates) {
    if (performance.now() - sliceStart >= DISCOVERY_SLICE_MS) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
    statsByIndex.push(statIfPresent(path.join(sessionsDir, entry.name)));
  }

  for (const [index, entry] of candidates.entries()) {
    const filePath = path.join(sessionsDir, entry.name);
    const stats = statsByIndex[index];
    if (!stats) {
      continue;
    }

    // Filter by date range if provided
    if (params?.startMs && stats.mtimeMs < params.startMs) {
      continue;
    }
    // Do not exclude by endMs: a session can have activity in range even if it continued later.

    const sessionId = parseUsageCountedSessionIdFromFileName(entry.name);
    if (!sessionId) {
      continue;
    }
    const isPrimaryTranscript = isPrimarySessionTranscriptFileName(entry.name);

    // Try to read first user message for label extraction
    let firstUserMessage: string | undefined;
    try {
      for await (const parsed of readFirstUserMessage ? readJsonlRecords(filePath) : []) {
        try {
          const message = parsed.message as Record<string, unknown> | undefined;
          if (message?.role === "user") {
            const content = message.content;
            if (typeof content === "string") {
              firstUserMessage = content.slice(0, 100);
            } else if (Array.isArray(content)) {
              for (const block of content) {
                if (
                  typeof block === "object" &&
                  block &&
                  (block as Record<string, unknown>).type === "text"
                ) {
                  const text = (block as Record<string, unknown>).text;
                  if (typeof text === "string") {
                    firstUserMessage = text.slice(0, 100);
                  }
                  break;
                }
              }
            }
            break; // Found first user message
          }
        } catch {
          // Skip malformed lines
        }
      }
    } catch {
      // Ignore read errors
    }

    const existing = discovered.get(sessionId);
    const existingIsPrimary = existing
      ? isPrimarySessionTranscriptFileName(path.basename(existing.sessionFile))
      : false;
    const shouldReplace =
      !existing ||
      (isPrimaryTranscript && !existingIsPrimary) ||
      (isPrimaryTranscript === existingIsPrimary && stats.mtimeMs >= existing.mtime);

    if (shouldReplace) {
      discovered.set(sessionId, {
        sessionId,
        sessionFile: filePath,
        mtime: stats.mtimeMs,
        firstUserMessage: firstUserMessage ?? existing?.firstUserMessage,
      });
      continue;
    }

    if (!existing.firstUserMessage && firstUserMessage) {
      existing.firstUserMessage = firstUserMessage;
      discovered.set(sessionId, existing);
    }
  }

  // Sort by mtime descending (most recent first)
  return Array.from(discovered.values()).toSorted((a, b) => b.mtime - a.mtime);
}

export type LoadSessionCostSummaryParams = {
  sessionId?: string;
  sessionEntry?: SessionEntry;
  sessionFile?: string;
  config?: OpenClawConfig;
  agentId?: string;
  startMs?: number;
  endMs?: number;
};

/**
 * FORK 2026-12-23 (bug-log `sessions-usage-window-reread`) — a transcript is read once, into rows
 * any window can be folded from (session-cost-transcripts.ts), and a summary is kept per transcript
 * and per window that CUTS it.
 *
 * The folds were kept per window asked for, and every window a panel asks for ends today: at
 * midnight each of them found nothing and read every transcript of the week again from byte 0, two
 * loop turns per 256 KiB. On the live gateway one such call took 31 minutes. Most transcripts lie
 * wholly inside the window, before and after midnight, and for those the summary is the same one.
 *
 * What the earlier forks of this memo settled still holds (2026-08-16, 08-28, 11-28): the file's
 * exact identity (inode, mtime in ns, size) is checked on every call, so this is not a TTL cache and
 * trades no staleness; N callers at once cost one read; a read that fails is never kept; and a
 * summary equals a full scan of the same bytes.
 */
type WindowFold = {
  /** The transcript's identity when `summary` was made. */
  identity: string;
  /** Numbers of the transcript's rows that `fold` has taken in. */
  used: number;
  /** The price of each model met (provider\u0000model → JSON), as it was then. */
  prices: Map<string, string>;
  fold: CostFold;
  summary: SessionCostSummary;
  bytes: number;
};

/** The panels ask three windows, and a transcript is cut by the older end of each at most. */
const WINDOWS_PER_TRANSCRIPT = 4;
const windowFolds = new WeakMap<TranscriptCosts, Map<string, WindowFold>>();
const transcriptTurns = new KeyedAsyncQueue();

/** Test seam: drop the memo so a test that rewrites a transcript mid-run is not fooled. */
export function resetSessionCostSummaryCacheForTest(maxBytes?: number): void {
  resetTranscriptCostsForTest(maxBytes);
  pricesNow = undefined;
}
/** Test seam: where the transcripts' rows are saved (null = nowhere, the default under vitest). */
export const setSessionCostFoldPersistPathForTest = setSavedTranscriptCostsDirForTest;
/** Test seam: save the rows held now. */
export const flushSessionCostFoldsForTest = flushSavedTranscriptCostsForTest;

/** One transcript line → its unpriced entry. Bump COST_PARSER_VERSION for changes to parsed rows. */
function parseCostLine(line: string): CostEntry | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return parsed && typeof parsed === "object"
    ? parseTranscriptEntry(parsed as Record<string, unknown>)
    : null;
}

/**
 * The models' prices, each looked up again every few seconds. A summary now lives as long as the
 * process, where midnight used to make every one again: it is made again when a price it used has
 * changed (a config reload, or the price list that loads some time after a start).
 */
const PRICES_MAX_AGE_MS = 5_000;
let pricesNow:
  | { config: OpenClawConfig | undefined; at: number; json: Map<string, string> }
  | undefined;

const priceJson = (cost: ModelCost): string => JSON.stringify(cost ?? null);

function pricesOf(config: OpenClawConfig | undefined): Map<string, string> {
  const now = performance.now();
  if (!pricesNow || pricesNow.config !== config || now - pricesNow.at >= PRICES_MAX_AGE_MS) {
    pricesNow = { config, at: now, json: new Map() };
  }
  return pricesNow.json;
}

// The short-lived price lookup is shared across transcripts. Bound both its size and its
// strings independently of the LRU. Uncached prices are simply looked up again.
function rememberPrice(prices: Map<string, string>, key: string, price: string): void {
  if (key.length + price.length > 2048) {
    prices.delete(key);
    return;
  }
  if (prices.size < 1024 || prices.has(key)) {
    prices.set(key, price);
  }
}

function pricesStillHold(
  used: ReadonlyMap<string, string>,
  config: OpenClawConfig | undefined,
): boolean {
  const prices = pricesOf(config);
  for (const [key, then] of used) {
    let now = prices.get(key);
    if (now === undefined) {
      const [provider, model] = key.split("\u0000");
      now = priceJson(
        resolveModelCostConfig({
          provider: provider || undefined,
          model: model || undefined,
          config,
        }),
      );
      rememberPrice(prices, key, now);
    }
    if (now !== then) {
      return false;
    }
  }
  return true;
}

/** The bounds of `window` that leave out an entry of this transcript. */
function cuttingWindow(costs: TranscriptCosts, window: CostFoldWindow): CostFoldWindow {
  const { startMs, endMs } = window;
  const first = Math.min(costs.rows.minTs ?? Infinity, costs.open?.minTs ?? Infinity);
  const last = Math.max(costs.rows.maxTs ?? -Infinity, costs.open?.maxTs ?? -Infinity);
  return {
    startMs: startMs !== undefined && startMs > first ? startMs : undefined,
    endMs: endMs !== undefined && endMs < last ? endMs : undefined,
  };
}

/** What a fold depends on beside the rows: the bounds, and the zone its day keys are written in. */
function windowFoldKey(window: CostFoldWindow): string {
  return `${window.startMs ?? ""}|${window.endMs ?? ""}|${process.env.TZ ?? ""}`;
}

function keptSummary(
  costs: TranscriptCosts,
  params: LoadSessionCostSummaryParams,
): SessionCostSummary | undefined {
  const folds = windowFolds.get(costs);
  const key = windowFoldKey(cuttingWindow(costs, params));
  const kept = folds?.get(key);
  if (!folds || kept?.identity !== costs.identity || !pricesStillHold(kept.prices, params.config)) {
    return undefined;
  }
  // LRU: re-insert, so the windows being read outlive those that have passed.
  folds.delete(key);
  folds.set(key, kept);
  return kept.summary.sessionId === params.sessionId
    ? kept.summary
    : { ...kept.summary, sessionId: params.sessionId };
}

/** Fold the rows of `costs` that this window's fold has not taken in yet, in slices. */
async function foldTranscript(
  costs: TranscriptCosts,
  params: LoadSessionCostSummaryParams,
  sessionFile: string,
  slices: JsonlSliceOptions | undefined,
): Promise<SessionCostSummary> {
  const window = cuttingWindow(costs, params);
  const key = windowFoldKey(window);
  const folds = windowFolds.get(costs) ?? new Map<string, WindowFold>();
  windowFolds.set(costs, folds);
  const made = folds.get(key);
  const kept = made && pricesStillHold(made.prices, params.config) ? made : undefined;
  const prices = new Map<string, ModelCost>();
  const step = (target: CostFold) => (entry: CostEntry) => {
    priceEntry(entry, params.config, prices);
    applyCostFoldEntry(target, entry, window);
  };
  // The kept summary shares its parts with the fold it was made from: step a copy.
  const fold = kept ? cloneCostFold(kept.fold) : newCostFold();
  const sliceMs = slices?.sliceMs ?? Number.POSITIVE_INFINITY;
  const runSlice = slices?.runSlice ?? (<T>(fn: () => T): T => fn());
  let at = kept?.used ?? 0;
  while (at < costs.used) {
    at = runSlice(() => {
      const until = performance.now() + sliceMs;
      return readCostRows({
        rows: costs.rows,
        from: at,
        to: costs.used,
        onEntry: step(fold),
        stop: () => performance.now() >= until,
      });
    });
    if (at < costs.used) {
      await (slices?.pause ?? yieldToEventLoop)();
    }
  }
  let served = fold;
  if (costs.open) {
    // Entries whose line has no newline yet are served from a copy: the next read takes them again.
    served = cloneCostFold(fold);
    readCostRows({ rows: costs.open, from: 0, to: costs.open.used, onEntry: step(served) });
  }
  const usedPrices = new Map(kept?.prices);
  for (const [model, cost] of prices) {
    const now = priceJson(cost);
    rememberPrice(pricesOf(params.config), model, now);
    if ((usedPrices.get(model) ?? now) !== now) {
      // Changed since `kept` was made: its entries are priced again, from the first row.
      return await foldTranscript(costs, params, sessionFile, slices);
    }
    usedPrices.set(model, now);
  }
  const summary = finishCostFold(served, params.sessionId, sessionFile);
  folds.delete(key);
  folds.set(key, {
    identity: costs.identity,
    used: costs.used,
    prices: usedPrices,
    bytes: windowBytes(key, fold, summary, usedPrices),
    fold,
    summary,
  });
  for (const oldest of folds.keys()) {
    if (folds.size <= WINDOWS_PER_TRANSCRIPT) {
      break;
    }
    folds.delete(oldest);
  }
  let bytes = 0;
  for (const window of folds.values()) {
    bytes += window.bytes;
  }
  accountTranscriptFolds(sessionFile, costs, folds.size, bytes);
  return summary;
}

export async function loadSessionCostSummary(
  params: LoadSessionCostSummaryParams,
  slices?: JsonlSliceOptions,
): Promise<SessionCostSummary | null> {
  const sessionFile = resolveExistingUsageSessionFile(params);
  const held = sessionFile ? heldTranscriptCosts(sessionFile) : "missing";
  if (!sessionFile || held === "missing") {
    // No file, or none that can be identified: nothing to keep its rows under.
    return await computeSessionCostSummary(params);
  }
  const summary = held === "stale" ? undefined : keptSummary(held, params);
  if (summary) {
    return summary;
  }
  // One read of a transcript at a time; a second caller finds its rows, and often its fold, made.
  return await transcriptTurns.enqueue(sessionFile, async () => {
    const costs = await readTranscriptCosts({
      filePath: sessionFile,
      parseLine: parseCostLine,
      slices,
    });
    return keptSummary(costs, params) ?? (await foldTranscript(costs, params, sessionFile, slices));
  });
}

// FORK 2026-11-28 — the per-session summary as a FOLD: a state, one step per transcript entry, and
// a finish. The full scan below is exactly the old computeSessionCostSummary (same entries, same
// order, same step); loadSessionCostSummary keeps the state between calls and steps it over the
// entries added since, instead of re-reading the whole transcript on every change.
const COST_FOLD_MAX_LATENCY_MS = 12 * 60 * 60 * 1000;

type CostFoldWindow = { startMs?: number; endMs?: number };

type CostFold = {
  totals: CostUsageTotals;
  firstActivity: number | undefined;
  lastActivity: number | undefined;
  activityDates: Set<string>;
  daily: Map<string, { tokens: number; cost: number }>;
  dailyMessages: Map<string, SessionDailyMessageCounts>;
  dailyLatency: Map<string, number[]>;
  dailyModelUsage: Map<string, SessionDailyModelUsage>;
  messageCounts: SessionMessageCounts;
  toolUsage: Map<string, number>;
  modelUsage: Map<string, SessionModelUsage>;
  latencyValues: number[];
  lastUserTimestamp: number | undefined;
};

// Estimate once per fold, never on a hit. Each latency is retained twice (overall and
// per day), with room for array growth. The served summary also includes the open line.
// Charge map keys, objects and summary arrays even when some of their strings are shared.
function windowBytes(
  key: string,
  fold: CostFold,
  summary: SessionCostSummary,
  prices: ReadonlyMap<string, string>,
): number {
  let bytes =
    1536 +
    2 * (key.length + (summary.sessionId?.length ?? 0)) +
    32 * fold.latencyValues.length +
    896 * (summary.activityDates?.length ?? fold.activityDates.size);
  for (const { name } of summary.toolUsage?.tools ?? []) {
    bytes += 160 + 2 * name.length;
  }
  for (const { provider, model } of summary.modelUsage ?? []) {
    bytes += 640 + 4 * ((provider?.length ?? 0) + (model?.length ?? 0));
  }
  for (const { provider, model } of summary.dailyModelUsage ?? []) {
    bytes += 320 + 4 * ((provider?.length ?? 0) + (model?.length ?? 0));
  }
  for (const [model, price] of prices) {
    bytes += 112 + 2 * (model.length + price.length);
  }
  return bytes;
}

function newCostFold(): CostFold {
  return {
    totals: emptyTotals(),
    firstActivity: undefined,
    lastActivity: undefined,
    activityDates: new Set(),
    daily: new Map(),
    dailyMessages: new Map(),
    dailyLatency: new Map(),
    dailyModelUsage: new Map(),
    messageCounts: { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0, errors: 0 },
    toolUsage: new Map(),
    modelUsage: new Map(),
    latencyValues: [],
    lastUserTimestamp: undefined,
  };
}

function cloneCostFold(fold: CostFold): CostFold {
  return {
    totals: { ...fold.totals },
    firstActivity: fold.firstActivity,
    lastActivity: fold.lastActivity,
    activityDates: new Set(fold.activityDates),
    daily: new Map([...fold.daily].map(([k, v]) => [k, { ...v }])),
    dailyMessages: new Map([...fold.dailyMessages].map(([k, v]) => [k, { ...v }])),
    dailyLatency: new Map([...fold.dailyLatency].map(([k, v]) => [k, v.slice()])),
    dailyModelUsage: new Map([...fold.dailyModelUsage].map(([k, v]) => [k, { ...v }])),
    messageCounts: { ...fold.messageCounts },
    toolUsage: new Map(fold.toolUsage),
    modelUsage: new Map(
      [...fold.modelUsage].map(([k, v]) => [k, { ...v, totals: { ...v.totals } }]),
    ),
    latencyValues: fold.latencyValues.slice(),
    lastUserTimestamp: fold.lastUserTimestamp,
  };
}

function applyCostFoldEntry(fold: CostFold, entry: CostEntry, window: CostFoldWindow): void {
  const ts = entry.timestamp?.getTime();

  // Filter by date range if specified
  if (window.startMs !== undefined && ts !== undefined && ts < window.startMs) {
    return;
  }
  if (window.endMs !== undefined && ts !== undefined && ts > window.endMs) {
    return;
  }

  const dayKey = entry.timestamp ? formatDayKey(entry.timestamp) : undefined;
  if (ts !== undefined) {
    if (!fold.firstActivity || ts < fold.firstActivity) {
      fold.firstActivity = ts;
    }
    if (!fold.lastActivity || ts > fold.lastActivity) {
      fold.lastActivity = ts;
    }
  }

  if (entry.role === "user") {
    fold.messageCounts.user += 1;
    fold.messageCounts.total += 1;
    if (entry.timestamp) {
      fold.lastUserTimestamp = entry.timestamp.getTime();
    }
  }
  if (entry.role === "assistant") {
    fold.messageCounts.assistant += 1;
    fold.messageCounts.total += 1;
    if (ts !== undefined && dayKey !== undefined) {
      const latencyMs =
        entry.durationMs ??
        (fold.lastUserTimestamp !== undefined
          ? Math.max(0, ts - fold.lastUserTimestamp)
          : undefined);
      if (
        latencyMs !== undefined &&
        Number.isFinite(latencyMs) &&
        latencyMs <= COST_FOLD_MAX_LATENCY_MS
      ) {
        fold.latencyValues.push(latencyMs);
        const dailyLatencies = fold.dailyLatency.get(dayKey) ?? [];
        dailyLatencies.push(latencyMs);
        fold.dailyLatency.set(dayKey, dailyLatencies);
      }
    }
  }

  if (entry.toolNames.length > 0) {
    fold.messageCounts.toolCalls += entry.toolNames.length;
    for (const name of entry.toolNames) {
      fold.toolUsage.set(name, (fold.toolUsage.get(name) ?? 0) + 1);
    }
  }

  if (entry.toolResultCounts.total > 0) {
    fold.messageCounts.toolResults += entry.toolResultCounts.total;
    fold.messageCounts.errors += entry.toolResultCounts.errors;
  }

  if (entry.stopReason && COST_ERROR_STOP_REASONS.has(entry.stopReason)) {
    fold.messageCounts.errors += 1;
  }

  if (dayKey !== undefined) {
    fold.activityDates.add(dayKey);
    const daily = fold.dailyMessages.get(dayKey) ?? {
      date: dayKey,
      total: 0,
      user: 0,
      assistant: 0,
      toolCalls: 0,
      toolResults: 0,
      errors: 0,
    };
    daily.total += entry.role === "user" || entry.role === "assistant" ? 1 : 0;
    if (entry.role === "user") {
      daily.user += 1;
    } else if (entry.role === "assistant") {
      daily.assistant += 1;
    }
    daily.toolCalls += entry.toolNames.length;
    daily.toolResults += entry.toolResultCounts.total;
    daily.errors += entry.toolResultCounts.errors;
    if (entry.stopReason && COST_ERROR_STOP_REASONS.has(entry.stopReason)) {
      daily.errors += 1;
    }
    fold.dailyMessages.set(dayKey, daily);
  }

  if (!entry.usage) {
    return;
  }

  applyUsageTotals(fold.totals, entry.usage);
  if (entry.costBreakdown?.total !== undefined) {
    applyCostBreakdown(fold.totals, entry.costBreakdown);
  } else {
    applyCostTotal(fold.totals, entry.costTotal);
  }

  if (dayKey !== undefined) {
    const entryTokens =
      (entry.usage.input ?? 0) +
      (entry.usage.output ?? 0) +
      (entry.usage.cacheRead ?? 0) +
      (entry.usage.cacheWrite ?? 0);
    const entryCost =
      entry.costBreakdown?.total ??
      (entry.costBreakdown
        ? (entry.costBreakdown.input ?? 0) +
          (entry.costBreakdown.output ?? 0) +
          (entry.costBreakdown.cacheRead ?? 0) +
          (entry.costBreakdown.cacheWrite ?? 0)
        : (entry.costTotal ?? 0));

    const existing = fold.daily.get(dayKey) ?? { tokens: 0, cost: 0 };
    fold.daily.set(dayKey, {
      tokens: existing.tokens + entryTokens,
      cost: existing.cost + entryCost,
    });

    if (entry.provider || entry.model) {
      const modelKey = `${dayKey}::${entry.provider ?? "unknown"}::${entry.model ?? "unknown"}`;
      const dailyModel =
        fold.dailyModelUsage.get(modelKey) ??
        ({
          date: dayKey,
          provider: entry.provider,
          model: entry.model,
          tokens: 0,
          cost: 0,
          count: 0,
        } as SessionDailyModelUsage);
      dailyModel.tokens += entryTokens;
      dailyModel.cost += entryCost;
      dailyModel.count += 1;
      fold.dailyModelUsage.set(modelKey, dailyModel);
    }
  }

  if (entry.provider || entry.model) {
    const key = `${entry.provider ?? "unknown"}::${entry.model ?? "unknown"}`;
    const existing =
      fold.modelUsage.get(key) ??
      ({
        provider: entry.provider,
        model: entry.model,
        count: 0,
        totals: emptyTotals(),
      } as SessionModelUsage);
    existing.count += 1;
    applyUsageTotals(existing.totals, entry.usage);
    if (entry.costBreakdown?.total !== undefined) {
      applyCostBreakdown(existing.totals, entry.costBreakdown);
    } else {
      applyCostTotal(existing.totals, entry.costTotal);
    }
    fold.modelUsage.set(key, existing);
  }
}

function finishCostFold(
  fold: CostFold,
  sessionId: string | undefined,
  sessionFile: string,
): SessionCostSummary {
  // Convert daily map to sorted array
  const dailyBreakdown: SessionDailyUsage[] = Array.from(fold.daily.entries())
    .map(([date, data]) => ({ date, tokens: data.tokens, cost: data.cost }))
    .toSorted((a, b) => a.date.localeCompare(b.date));

  const dailyMessageCounts: SessionDailyMessageCounts[] = Array.from(
    fold.dailyMessages.values(),
  ).toSorted((a, b) => a.date.localeCompare(b.date));

  const dailyLatency: SessionDailyLatency[] = Array.from(fold.dailyLatency.entries())
    .map(([date, values]) => {
      const stats = computeLatencyStats(values);
      if (!stats) {
        return null;
      }
      return Object.assign({ date }, stats);
    })
    .filter((entry): entry is SessionDailyLatency => Boolean(entry))
    .toSorted((a, b) => a.date.localeCompare(b.date));

  const dailyModelUsage: SessionDailyModelUsage[] = Array.from(
    fold.dailyModelUsage.values(),
  ).toSorted((a, b) => a.date.localeCompare(b.date) || b.cost - a.cost);

  const toolUsage: SessionToolUsage | undefined = fold.toolUsage.size
    ? {
        totalCalls: Array.from(fold.toolUsage.values()).reduce((sum, count) => sum + count, 0),
        uniqueTools: fold.toolUsage.size,
        tools: Array.from(fold.toolUsage.entries())
          .map(([name, count]) => ({ name, count }))
          .toSorted((a, b) => b.count - a.count),
      }
    : undefined;

  const modelUsage = fold.modelUsage.size
    ? Array.from(fold.modelUsage.values()).toSorted((a, b) => {
        const costDiff = (b.totals?.totalCost ?? 0) - (a.totals?.totalCost ?? 0);
        if (costDiff !== 0) {
          return costDiff;
        }
        return (b.totals?.totalTokens ?? 0) - (a.totals?.totalTokens ?? 0);
      })
    : undefined;

  const { firstActivity, lastActivity } = fold;
  return {
    sessionId,
    sessionFile,
    firstActivity,
    lastActivity,
    durationMs:
      firstActivity !== undefined && lastActivity !== undefined
        ? Math.max(0, lastActivity - firstActivity)
        : undefined,
    activityDates: Array.from(fold.activityDates).toSorted(),
    dailyBreakdown,
    dailyMessageCounts,
    dailyLatency: dailyLatency.length ? dailyLatency : undefined,
    dailyModelUsage: dailyModelUsage.length ? dailyModelUsage : undefined,
    messageCounts: fold.messageCounts,
    toolUsage,
    modelUsage,
    latency: computeLatencyStats(fold.latencyValues),
    ...fold.totals,
  };
}

/** Test seam: the full readline scan, no memo (the path every summary took before the fold cache). */
export async function __computeSessionCostSummaryForTest(
  params: LoadSessionCostSummaryParams,
): Promise<SessionCostSummary | null> {
  return await computeSessionCostSummary(params);
}

async function computeSessionCostSummary(
  params: LoadSessionCostSummaryParams,
): Promise<SessionCostSummary | null> {
  const sessionFile = resolveExistingUsageSessionFile(params);
  if (!sessionFile || !fs.existsSync(sessionFile)) {
    return null;
  }
  const fold = newCostFold();
  await scanTranscriptFile({
    filePath: sessionFile,
    config: params.config,
    onEntry: (entry) => applyCostFoldEntry(fold, entry, params),
  });
  return finishCostFold(fold, params.sessionId, sessionFile);
}

export async function loadSessionUsageTimeSeries(params: {
  sessionId?: string;
  sessionEntry?: SessionEntry;
  sessionFile?: string;
  config?: OpenClawConfig;
  agentId?: string;
  maxPoints?: number;
}): Promise<SessionUsageTimeSeries | null> {
  const sessionFile = resolveExistingUsageSessionFile(params);
  if (!sessionFile || !fs.existsSync(sessionFile)) {
    return null;
  }

  const points: SessionUsageTimePoint[] = [];
  let cumulativeTokens = 0;
  let cumulativeCost = 0;

  await scanUsageFile({
    filePath: sessionFile,
    config: params.config,
    onEntry: (entry) => {
      const ts = entry.timestamp?.getTime();
      if (!ts) {
        return;
      }

      const input = entry.usage.input ?? 0;
      const output = entry.usage.output ?? 0;
      const cacheRead = entry.usage.cacheRead ?? 0;
      const cacheWrite = entry.usage.cacheWrite ?? 0;
      const totalTokens = entry.usage.total ?? input + output + cacheRead + cacheWrite;
      const cost = entry.costTotal ?? 0;

      cumulativeTokens += totalTokens;
      cumulativeCost += cost;

      points.push({
        timestamp: ts,
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens,
        cost,
        cumulativeTokens,
        cumulativeCost,
      });
    },
  });

  // Sort by timestamp
  const sortedPoints = points.toSorted((a, b) => a.timestamp - b.timestamp);

  // Optionally downsample if too many points
  const maxPoints = params.maxPoints ?? 100;
  if (sortedPoints.length > maxPoints) {
    const step = Math.ceil(sortedPoints.length / maxPoints);
    const downsampled: SessionUsageTimePoint[] = [];
    let downsampledCumulativeTokens = 0;
    let downsampledCumulativeCost = 0;
    for (let i = 0; i < sortedPoints.length; i += step) {
      const bucket = sortedPoints.slice(i, i + step);
      const bucketLast = bucket[bucket.length - 1];
      if (!bucketLast) {
        continue;
      }

      let bucketInput = 0;
      let bucketOutput = 0;
      let bucketCacheRead = 0;
      let bucketCacheWrite = 0;
      let bucketTotalTokens = 0;
      let bucketCost = 0;
      for (const point of bucket) {
        bucketInput += point.input;
        bucketOutput += point.output;
        bucketCacheRead += point.cacheRead;
        bucketCacheWrite += point.cacheWrite;
        bucketTotalTokens += point.totalTokens;
        bucketCost += point.cost;
      }

      downsampledCumulativeTokens += bucketTotalTokens;
      downsampledCumulativeCost += bucketCost;

      downsampled.push({
        timestamp: bucketLast.timestamp,
        input: bucketInput,
        output: bucketOutput,
        cacheRead: bucketCacheRead,
        cacheWrite: bucketCacheWrite,
        totalTokens: bucketTotalTokens,
        cost: bucketCost,
        cumulativeTokens: downsampledCumulativeTokens,
        cumulativeCost: downsampledCumulativeCost,
      });
    }
    return { sessionId: params.sessionId, points: downsampled };
  }

  return { sessionId: params.sessionId, points: sortedPoints };
}

export async function loadSessionLogs(params: {
  sessionId?: string;
  sessionEntry?: SessionEntry;
  sessionFile?: string;
  config?: OpenClawConfig;
  agentId?: string;
  limit?: number;
}): Promise<SessionLogEntry[] | null> {
  const sessionFile = resolveExistingUsageSessionFile(params);
  if (!sessionFile || !fs.existsSync(sessionFile)) {
    return null;
  }

  const logs: SessionLogEntry[] = [];
  const limit = params.limit ?? 50;

  for await (const parsed of readJsonlRecords(sessionFile)) {
    try {
      const message = parsed.message as Record<string, unknown> | undefined;
      if (!message) {
        continue;
      }

      const role = message.role as string | undefined;
      if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "toolResult") {
        continue;
      }

      const contentParts: string[] = [];
      const rawToolName = message.toolName ?? message.tool_name ?? message.name ?? message.tool;
      const toolName = normalizeOptionalString(rawToolName);
      if (role === "tool" || role === "toolResult") {
        contentParts.push(`[Tool: ${toolName ?? "tool"}]`);
        contentParts.push("[Tool Result]");
      }

      // Extract content
      const rawContent = message.content;
      if (typeof rawContent === "string") {
        contentParts.push(rawContent);
      } else if (Array.isArray(rawContent)) {
        // Handle content blocks (text, tool_use, etc.)
        const contentText = rawContent
          .map((block: unknown) => {
            if (typeof block === "string") {
              return block;
            }
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string") {
              return b.text;
            }
            if (b.type === "tool_use") {
              const name = typeof b.name === "string" ? b.name : "unknown";
              return `[Tool: ${name}]`;
            }
            if (b.type === "tool_result") {
              return `[Tool Result]`;
            }
            return "";
          })
          .filter(Boolean)
          .join("\n");
        if (contentText) {
          contentParts.push(contentText);
        }
      }

      // OpenAI-style tool calls stored outside the content array.
      const rawToolCalls =
        message.tool_calls ?? message.toolCalls ?? message.function_call ?? message.functionCall;
      const toolCalls = Array.isArray(rawToolCalls)
        ? rawToolCalls
        : rawToolCalls
          ? [rawToolCalls]
          : [];
      if (toolCalls.length > 0) {
        for (const call of toolCalls) {
          const callObj = call as Record<string, unknown>;
          const directName = typeof callObj.name === "string" ? callObj.name : undefined;
          const fn = callObj.function as Record<string, unknown> | undefined;
          const fnName = typeof fn?.name === "string" ? fn.name : undefined;
          const name = directName ?? fnName ?? "unknown";
          contentParts.push(`[Tool: ${name}]`);
        }
      }

      let content = contentParts.join("\n").trim();
      if (!content) {
        continue;
      }
      content = stripInboundMetadata(content);
      if (role === "user") {
        content = stripMessageIdHints(stripEnvelope(content)).trim();
      }
      if (!content) {
        continue;
      }

      // Truncate very long content
      const maxLen = 2000;
      if (content.length > maxLen) {
        content = content.slice(0, maxLen) + "…";
      }

      // Get timestamp
      let timestamp = 0;
      if (typeof parsed.timestamp === "string") {
        timestamp = new Date(parsed.timestamp).getTime();
      } else if (typeof message.timestamp === "number") {
        timestamp = message.timestamp;
      }

      // Get usage for assistant messages
      let tokens: number | undefined;
      let cost: number | undefined;
      if (role === "assistant") {
        const usageRaw = message.usage as Record<string, unknown> | undefined;
        const usage = normalizeUsage(usageRaw);
        if (usage) {
          tokens =
            usage.total ??
            (usage.input ?? 0) +
              (usage.output ?? 0) +
              (usage.cacheRead ?? 0) +
              (usage.cacheWrite ?? 0);
          const breakdown = extractCostBreakdown(usageRaw);
          if (breakdown?.total !== undefined) {
            cost = breakdown.total;
          } else {
            const costConfig = resolveModelCostConfig({
              provider: message.provider as string | undefined,
              model: message.model as string | undefined,
              config: params.config,
            });
            cost = estimateUsageCost({ usage, cost: costConfig });
          }
        }
      }

      logs.push({
        timestamp,
        role,
        content,
        tokens,
        cost,
      });
    } catch {
      // Ignore malformed lines
    }
  }

  // Sort by timestamp and limit
  const sortedLogs = logs.toSorted((a, b) => a.timestamp - b.timestamp);

  // Return most recent logs
  if (sortedLogs.length > limit) {
    return sortedLogs.slice(-limit);
  }

  return sortedLogs;
}
