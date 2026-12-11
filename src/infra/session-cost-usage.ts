import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { NormalizedUsage, UsageLike } from "../agents/usage.js";
import { normalizeUsage } from "../agents/usage.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { resolveStateDir } from "../config/paths.js";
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
import {
  READLINE_LINE_BREAK,
  readJsonlRangeInSlices,
  readProbe,
  type JsonlSliceOptions,
} from "./jsonl-slices.js";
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
let dayKeyFormat: { tzEnv: string | undefined; fmt: Intl.DateTimeFormat } | undefined;
const formatDayKey = (date: Date): string => {
  const tzEnv = process.env.TZ;
  if (!dayKeyFormat || dayKeyFormat.tzEnv !== tzEnv) {
    dayKeyFormat = {
      tzEnv,
      fmt: new Intl.DateTimeFormat("en-CA", {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    };
  }
  return dayKeyFormat.fmt.format(date);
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

/**
 * One parsed JSONL record → the entry the usage folds consume, with its cost filled in as the
 * scan always did. `seenCost`, when given, is told the cost config used for each provider/model
 * (the persisted session-cost folds below check it is still the same before reusing one).
 */
function prepareTranscriptEntry(
  parsed: Record<string, unknown>,
  config: OpenClawConfig | undefined,
  seenCost?: (provider: string | undefined, model: string | undefined, cost: unknown) => void,
): ParsedTranscriptEntry | null {
  const entry = parseTranscriptEntry(parsed);
  if (!entry) {
    return null;
  }

  if (entry.usage) {
    const cost = resolveModelCostConfig({
      provider: entry.provider,
      model: entry.model,
      config,
    });
    seenCost?.(entry.provider, entry.model, cost);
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
  return entry;
}

async function scanTranscriptFile(params: {
  filePath: string;
  config?: OpenClawConfig;
  onEntry: (entry: ParsedTranscriptEntry) => void;
}): Promise<void> {
  for await (const parsed of readJsonlRecords(params.filePath)) {
    const entry = prepareTranscriptEntry(parsed, params.config);
    if (entry) {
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

const DISCOVERY_STAT_BATCH = 16;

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

  // FORK 2026-12-08: stat in small parallel batches (one await per file made ~7,800 loop turns on
  // the Pi), then walk the results in directory order so tie-breaking below is unchanged. Batches
  // stay small so a session-store fsync is not queued behind hundreds of stats.
  const candidates = entries.filter(
    (entry) => entry.isFile() && isUsageCountedSessionTranscriptFileName(entry.name),
  );
  const statsByIndex: Array<fs.Stats | null> = [];
  for (let i = 0; i < candidates.length; i += DISCOVERY_STAT_BATCH) {
    const batch = candidates.slice(i, i + DISCOVERY_STAT_BATCH);
    const stats = await Promise.all(
      batch.map((entry) => fs.promises.stat(path.join(sessionsDir, entry.name)).catch(() => null)),
    );
    statsByIndex.push(...stats);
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
 * FORK 2026-08-16 — MEMOISED ON FILE IDENTITY.
 * FORK 2026-08-28 — IDENTITY MOVED INTO THE VALUE; SINGLE-FLIGHT; EXACT (bigint) IDENTITY.
 *
 * `sessions.usage` is still the gateway's largest event-loop blocker: journald over 240 min,
 * measured twice independently — n=68, mean 37,681 ms, p50 4,582 ms, max 461,480 ms, 64/68
 * calls over 1s (budget.usage: mean 9,156 ms, max 183,755 ms). ~104 store entries sit against
 * ~12,576 transcript files, so the redundant work is re-parses of transcripts whose bytes have
 * not changed since the previous poll.
 *
 * Three defects in the 2026-08-16 shape, fixed here:
 *
 * 1. The identity lived in the KEY, so every write to a live session ADDED a key instead of
 *    replacing its own, and the FIFO then evicted the idle, unchanged sessions this memo exists
 *    to serve in order to keep superseded copies of the few active ones. The identity now lives
 *    in the VALUE and the key is (file, window): churn overwrites in place, and eviction is LRU
 *    (a hit re-inserts), so what is actually being read outlives what was merely written.
 *
 * 2. No in-flight coalescing. Several panel tabs polling at once each re-parsed the same
 *    transcripts — the 40-460s tail above is that pile-up. N concurrent callers now join one
 *    scan, the same shape as the discovery coalescer in server-methods/usage.ts.
 *
 * 3. Float `mtimeMs` and no `ino`: a same-millisecond same-size write was invisible, and an
 *    atomic rename-into-place can replace every byte while preserving mtime and size. One
 *    statSync(..., { bigint: true }) gives exact mtimeNs plus the inode, so the identity tracks
 *    the BYTES, not the clock. Steady state is one stat per session and ZERO reads.
 *
 * Still deliberately NOT a TTL cache, and still not a staleness tradeoff: any write changes the
 * identity and invalidates on the next call. Totals are byte-identical to the uncached path by
 * construction — this memo only removes repeat executions of a pure function.
 */
/**
 * FORK 2026-12-08 — 512 was smaller than one window. The tickets rail asks sessions.usage for up
 * to 2,000 sessions of the seat's week, and the Pi had 876 transcripts in 7 days: an LRU walked in
 * order over more keys than it holds hits nothing, so every such call re-parsed all of them from
 * byte 0 (434 MB), and the three panels' different windows evicted each other on top. The cap now
 * holds the tickets window plus the two 50-session windows with room to grow. Measured on a copy of
 * the owner's week (802 entries): 3.6 KiB of fold state per entry on the heap, plus its two probe
 * buffers (up to 4 KiB each) off it; the summaries are the ones the answers already hold. At the
 * cap that is at most about 15 MB of heap and 32 MB of buffers.
 */
const SESSION_COST_SUMMARY_CACHE_MAX = 4096;

/**
 * FORK 2026-11-28 — where a summary's fold stopped, so the next call steps it over the appended
 * bytes only. A session that is being written to changes identity on every call, and each change
 * used to re-parse its whole transcript (30-50 MB on the Pi): the panel's sessions.usage folds the
 * 50 most recent sessions, which are exactly the ones being written to, so a call ran 80-100 s.
 * The fold is extended only when the file is provably the same file grown at the end: same inode,
 * not shorter than where the fold stopped, and the same bytes at its head and at the start of the
 * last line it consumed (the probes TranscriptIndex uses). Anything else folds the file from byte 0.
 */
type CommittedCostFold = {
  ino: string;
  /** Bytes consumed, always just after a newline. */
  offset: number;
  headProbe: Buffer;
  lastLineStart: number;
  lastLineProbe: Buffer;
  /** Day-key time zone the fold was built in (formatDayKey). */
  timeZone: string;
  fold: CostFold;
};

type SessionCostSummaryCacheEntry = {
  /** Identity of the bytes the summary was computed from — mismatch means recompute. */
  identity: string;
  summary?: SessionCostSummary | null;
  inFlight?: Promise<SessionCostSummary | null>;
  committed?: CommittedCostFold;
};

const sessionCostSummaryCache = new Map<string, SessionCostSummaryCacheEntry>();

/**
 * Exact content identity: `ino` catches an atomic rename that preserves mtime and size;
 * `mtimeNs` catches a same-size write inside one millisecond that float `mtimeMs` would miss.
 */
function statTranscriptIdentity(filePath: string): string | undefined {
  try {
    const stats = fs.statSync(filePath, { bigint: true });
    return `${stats.ino}|${stats.mtimeNs}|${stats.size}`;
  } catch {
    return undefined;
  }
}

/** Test seam: drop the memo so a test that rewrites a transcript mid-run is not fooled. */
export function resetSessionCostSummaryCacheForTest(): void {
  sessionCostSummaryCache.clear();
  persistedCostFolds = undefined;
  persistedCostFoldsPath = undefined;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
}

function currentDayKeyTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Fold `sessionFile` from `from` (or from byte 0), in slices, into a summary and its state. */
async function foldSessionCostSummary(params: {
  load: LoadSessionCostSummaryParams;
  sessionFile: string;
  from: CommittedCostFold | undefined;
  slices?: JsonlSliceOptions;
}): Promise<{ summary: SessionCostSummary; committed: CommittedCostFold }> {
  const stat = await fs.promises.stat(params.sessionFile, { bigint: true });
  const size = Number(stat.size);
  const ino = String(stat.ino);
  const timeZone = currentDayKeyTimeZone();
  const prev = params.from;
  const from =
    prev !== undefined &&
    prev.ino === ino &&
    prev.timeZone === timeZone &&
    size >= prev.offset &&
    readProbe(params.sessionFile, 0, prev.offset).equals(prev.headProbe) &&
    (prev.lastLineStart < 0 ||
      readProbe(params.sessionFile, prev.lastLineStart, prev.offset).equals(prev.lastLineProbe))
      ? prev
      : undefined;
  const fold = from ? cloneCostFold(from.fold) : newCostFold();
  const seen = noteCostConfig(fold);
  const window = params.load;
  const step = (target: CostFold, onCost: ReturnType<typeof noteCostConfig>) => (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return; // Ignore malformed lines, as readJsonlRecords does
    }
    if (!parsed || typeof parsed !== "object") {
      return;
    }
    const entry = prepareTranscriptEntry(
      parsed as Record<string, unknown>,
      params.load.config,
      onCost,
    );
    if (entry) {
      applyCostFoldEntry(target, entry, window);
    }
  };
  const start = from ? from.offset : 0;
  const range = await readJsonlRangeInSlices({
    filePath: params.sessionFile,
    start,
    end: size,
    onLine: step(fold, seen),
    opts: params.slices,
  });
  const lastLineStart =
    range.lastLineStart >= 0 ? range.lastLineStart : from ? from.lastLineStart : -1;
  const committed: CommittedCostFold = {
    ino,
    offset: range.offset,
    headProbe: readProbe(params.sessionFile, 0, range.offset),
    lastLineStart,
    lastLineProbe:
      lastLineStart >= 0
        ? readProbe(params.sessionFile, lastLineStart, range.offset)
        : Buffer.alloc(0),
    timeZone,
    fold,
  };
  // A last line without a newline is read as readline reads it at EOF, on a copy: it is not
  // committed until its newline lands.
  let served = fold;
  if (range.partial.length > 0) {
    served = cloneCostFold(fold);
    const stepPartial = step(served, noteCostConfig(served));
    for (const piece of range.partial.split(READLINE_LINE_BREAK)) {
      stepPartial(piece);
    }
  }
  return {
    summary: finishCostFold(served, params.load.sessionId, params.sessionFile),
    committed,
  };
}

export async function loadSessionCostSummary(
  params: LoadSessionCostSummaryParams,
  slices?: JsonlSliceOptions,
): Promise<SessionCostSummary | null> {
  const sessionFile = resolveExistingUsageSessionFile(params);
  if (!sessionFile) {
    return await computeSessionCostSummary(params);
  }
  const identity = statTranscriptIdentity(sessionFile);
  if (!identity) {
    // Cannot establish identity ⇒ cannot cache safely. Fall through to a real read.
    return await computeSessionCostSummary(params);
  }

  const cacheKey = `${sessionFile}|${params.startMs ?? ""}|${params.endMs ?? ""}`;
  const cached = sessionCostSummaryCache.get(cacheKey);
  if (cached?.identity === identity) {
    // LRU: re-insert so "recently read" outranks "recently added" when the cap evicts.
    sessionCostSummaryCache.delete(cacheKey);
    sessionCostSummaryCache.set(cacheKey, cached);
    // Coalesce: join the running scan rather than starting a second one over the same bytes.
    if (cached.inFlight) {
      return await cached.inFlight;
    }
    if (cached.summary !== undefined) {
      return cached.summary;
    }
  }

  const from = cached?.committed ?? takePersistedCostFold(cacheKey, params.config);
  const entry: SessionCostSummaryCacheEntry = { identity, committed: from };
  // Pin the already-resolved file so the fold cannot re-resolve to a different transcript
  // (an archive appearing mid-call) and cache its summary under this file's identity.
  const inFlight = foldSessionCostSummary({ load: params, sessionFile, from, slices })
    .then(({ summary, committed }) => {
      entry.summary = summary;
      entry.committed = committed;
      schedulePersistCostFolds();
      return summary;
    })
    .catch((err: unknown) => {
      // A failed scan must never be memoised: an entry with no summary would read as "this
      // session cost nothing" and silently zero a real session's totals.
      if (sessionCostSummaryCache.get(cacheKey) === entry) {
        sessionCostSummaryCache.delete(cacheKey);
      }
      throw err;
    })
    .finally(() => {
      if (entry.inFlight === inFlight) {
        entry.inFlight = undefined;
      }
    });
  entry.inFlight = inFlight;

  // Replace in place when the file changed, so churn cannot grow the map.
  sessionCostSummaryCache.delete(cacheKey);
  sessionCostSummaryCache.set(cacheKey, entry);
  while (sessionCostSummaryCache.size > SESSION_COST_SUMMARY_CACHE_MAX) {
    const oldest = sessionCostSummaryCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    sessionCostSummaryCache.delete(oldest);
  }

  return await inFlight;
}

// ── FORK 2026-11-28: the folds on disk, so a gateway restart does not re-read every transcript ──
//
// After a restart the first sessions.usage re-parsed every session in the window from byte 0 (on
// the Pi, 50 sessions of up to 50 MB). The committed folds are written to
// <state>/cache/session-cost-folds.json (at most one write per 10 s, after a fold changed; the 128
// most recently used) and read back once. A persisted fold is used only where an in-memory one
// would be (same inode, probes, time zone), and only if every provider/model it priced still
// resolves to the same cost config; else the file is folded from byte 0 as before. Never in tests
// unless a test names the file.
const PERSIST_MAX_ENTRIES = 128;
const PERSIST_DELAY_MS = 10_000;
let persistedCostFolds: Map<string, unknown> | undefined;
let persistedCostFoldsPath: string | undefined;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let persistPathForTest: string | null | undefined;

/** Test seam: where the folds persist (null = nowhere, the default under vitest). */
export function setSessionCostFoldPersistPathForTest(filePath: string | null | undefined): void {
  persistPathForTest = filePath;
  persistedCostFolds = undefined;
  persistedCostFoldsPath = undefined;
}

/** Test seam: write the pending folds now. */
export async function flushSessionCostFoldsForTest(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  await persistCostFolds();
}

function costFoldPersistPath(): string | null {
  if (persistPathForTest !== undefined) {
    return persistPathForTest;
  }
  if (process.env.VITEST) {
    return null;
  }
  return path.join(resolveStateDir(), "cache", "session-cost-folds.json");
}

function finiteNumbers(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(finiteNumbers);
  }
  if (value && typeof value === "object") {
    return Object.values(value).every(finiteNumbers);
  }
  return true;
}

function costFoldToJson(c: CommittedCostFold): unknown {
  const f = c.fold;
  const json = {
    ino: c.ino,
    offset: c.offset,
    headProbe: c.headProbe.toString("base64"),
    lastLineStart: c.lastLineStart,
    lastLineProbe: c.lastLineProbe.toString("base64"),
    timeZone: c.timeZone,
    fold: {
      totals: f.totals,
      firstActivity: f.firstActivity ?? null,
      lastActivity: f.lastActivity ?? null,
      activityDates: [...f.activityDates],
      daily: [...f.daily],
      dailyMessages: [...f.dailyMessages],
      dailyLatency: [...f.dailyLatency],
      dailyModelUsage: [...f.dailyModelUsage].map(([k, v]) => [
        k,
        { ...v, provider: v.provider ?? null, model: v.model ?? null },
      ]),
      messageCounts: f.messageCounts,
      toolUsage: [...f.toolUsage],
      modelUsage: [...f.modelUsage].map(([k, v]) => [
        k,
        { ...v, provider: v.provider ?? null, model: v.model ?? null },
      ]),
      latencyValues: f.latencyValues,
      lastUserTimestamp: f.lastUserTimestamp ?? null,
      costConfigs: [...f.costConfigs],
    },
  };
  // JSON cannot carry NaN or Infinity: such a fold is not written, so it is never read back changed.
  return finiteNumbers(json.fold) ? json : undefined;
}

function costFoldFromJson(raw: unknown): CommittedCostFold | undefined {
  try {
    const j = raw as Record<string, never>;
    const f = j.fold as Record<string, never>;
    const undef = <T>(v: T | null): T | undefined => (v === null ? undefined : v);
    const withKeys = <T extends { provider?: string; model?: string }>(v: T): T => ({
      ...v,
      provider: undef(v.provider ?? null),
      model: undef(v.model ?? null),
    });
    const fold: CostFold = {
      totals: { ...(f.totals as CostUsageTotals) },
      firstActivity: undef(f.firstActivity),
      lastActivity: undef(f.lastActivity),
      activityDates: new Set(f.activityDates as string[]),
      daily: new Map(f.daily as Array<[string, { tokens: number; cost: number }]>),
      dailyMessages: new Map(f.dailyMessages as Array<[string, SessionDailyMessageCounts]>),
      dailyLatency: new Map(f.dailyLatency as Array<[string, number[]]>),
      dailyModelUsage: new Map(
        (f.dailyModelUsage as Array<[string, SessionDailyModelUsage]>).map(([k, v]) => [
          k,
          withKeys(v),
        ]),
      ),
      messageCounts: { ...(f.messageCounts as SessionMessageCounts) },
      toolUsage: new Map(f.toolUsage as Array<[string, number]>),
      modelUsage: new Map(
        (f.modelUsage as Array<[string, SessionModelUsage]>).map(([k, v]) => [k, withKeys(v)]),
      ),
      latencyValues: (f.latencyValues as number[]).slice(),
      lastUserTimestamp: undef(f.lastUserTimestamp),
      costConfigs: new Map(f.costConfigs as Array<[string, string]>),
    };
    return {
      ino: String(j.ino),
      offset: Number(j.offset),
      headProbe: Buffer.from(String(j.headProbe), "base64"),
      lastLineStart: Number(j.lastLineStart),
      lastLineProbe: Buffer.from(String(j.lastLineProbe), "base64"),
      timeZone: String(j.timeZone),
      fold,
    };
  } catch {
    return undefined;
  }
}

function takePersistedCostFold(
  cacheKey: string,
  config: OpenClawConfig | undefined,
): CommittedCostFold | undefined {
  const filePath = costFoldPersistPath();
  if (!filePath) {
    return undefined;
  }
  if (!persistedCostFolds || persistedCostFoldsPath !== filePath) {
    persistedCostFolds = new Map();
    persistedCostFoldsPath = filePath;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
        version?: unknown;
        entries?: Array<[string, unknown]>;
      };
      if (raw.version === 1 && Array.isArray(raw.entries)) {
        persistedCostFolds = new Map(raw.entries);
      }
    } catch {
      // Missing or unreadable: start empty.
    }
  }
  const raw = persistedCostFolds.get(cacheKey);
  if (raw === undefined) {
    return undefined;
  }
  persistedCostFolds.delete(cacheKey); // read once; the in-memory entry owns it from here
  const committed = costFoldFromJson(raw);
  if (!committed) {
    return undefined;
  }
  for (const [key, costJson] of committed.fold.costConfigs) {
    const [provider, model] = key.split("\u0000");
    const cost = resolveModelCostConfig({
      provider: provider || undefined,
      model: model || undefined,
      config,
    });
    if (JSON.stringify(cost ?? null) !== costJson) {
      return undefined; // pricing changed since: fold from byte 0
    }
  }
  return committed;
}

function schedulePersistCostFolds(): void {
  if (persistTimer || !costFoldPersistPath()) {
    return;
  }
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    void persistCostFolds();
  }, PERSIST_DELAY_MS);
  persistTimer.unref?.();
}

async function persistCostFolds(): Promise<void> {
  const filePath = costFoldPersistPath();
  if (!filePath) {
    return;
  }
  const entries: Array<[string, unknown]> = [];
  // Newest first (the Map is LRU-ordered, oldest first).
  for (const [key, entry] of [...sessionCostSummaryCache].toReversed()) {
    if (entries.length >= PERSIST_MAX_ENTRIES) {
      break;
    }
    const json = entry.committed && !entry.inFlight ? costFoldToJson(entry.committed) : undefined;
    if (json !== undefined) {
      entries.push([key, json]);
    }
  }
  // Folds read from disk but not used yet this run are kept, behind the live ones.
  for (const [key, json] of persistedCostFolds ?? []) {
    if (entries.length >= PERSIST_MAX_ENTRIES) {
      break;
    }
    if (!sessionCostSummaryCache.has(key)) {
      entries.push([key, json]);
    }
  }
  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    await fs.promises.rename(tmp, filePath);
  } catch {
    // Best effort: the folds are a cache; the next run folds from byte 0.
  }
}

// FORK 2026-11-28 — the per-session summary as a FOLD: a state, one step per transcript entry, and
// a finish. The full scan below is exactly the old computeSessionCostSummary (same entries, same
// order, same step); loadSessionCostSummary keeps the state between calls and steps it over the
// bytes appended since, instead of re-reading the whole transcript on every change.
const COST_FOLD_ERROR_STOP_REASONS = new Set(["error", "aborted", "timeout"]);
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
  /** provider\u0000model → JSON of the cost config the entries were priced with. */
  costConfigs: Map<string, string>;
};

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
    costConfigs: new Map(),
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
    costConfigs: new Map(fold.costConfigs),
  };
}

function noteCostConfig(fold: CostFold) {
  return (provider: string | undefined, model: string | undefined, cost: unknown) => {
    const key = `${provider ?? ""}\u0000${model ?? ""}`;
    if (!fold.costConfigs.has(key)) {
      fold.costConfigs.set(key, JSON.stringify(cost ?? null));
    }
  };
}

function applyCostFoldEntry(
  fold: CostFold,
  entry: ParsedTranscriptEntry,
  window: CostFoldWindow,
): void {
  const ts = entry.timestamp?.getTime();

  // Filter by date range if specified
  if (window.startMs !== undefined && ts !== undefined && ts < window.startMs) {
    return;
  }
  if (window.endMs !== undefined && ts !== undefined && ts > window.endMs) {
    return;
  }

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
    const ts = entry.timestamp?.getTime();
    if (ts !== undefined) {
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
        const dayKey = formatDayKey(entry.timestamp ?? new Date(ts));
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

  if (entry.stopReason && COST_FOLD_ERROR_STOP_REASONS.has(entry.stopReason)) {
    fold.messageCounts.errors += 1;
  }

  if (entry.timestamp) {
    const dayKey = formatDayKey(entry.timestamp);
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
    if (entry.stopReason && COST_FOLD_ERROR_STOP_REASONS.has(entry.stopReason)) {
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

  if (entry.timestamp) {
    const dayKey = formatDayKey(entry.timestamp);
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
