import { billingRoute } from "../../src/shared/account-billing.js";
import { providerExhausted, toResetMs, type QuotaWindow } from "../../src/shared/quota-window.js";
import { modelCoolingKey } from "../../src/shared/thalamus-supply.js";

export interface ModelUsageInfo {
  topPct: number;
  bottomPct: number;
  tooltip: string;
  /**
   * FORK 2026-12-22: nobody could read the week, which is the lower bar (`week`), the upper bar
   * (`top`) or either (`both`), so those percentages are placeholders, not readings: drawn as gray
   * dashes, never as an empty 0 % bar.
   * NOT `disconnected`: the model may well serve, so no picker crosses it out for this.
   */
  unknown?: "week" | "top" | "both";
  disconnected?: boolean;
  /**
   * This row's quota is spent RIGHT NOW: one of its windows is at 100% and has
   * not yet rolled over.
   *
   * This EXTENDS the unavailability vocabulary `disconnected` already speaks —
   * both mean "this row cannot serve", so a picker crosses a model out when
   * either is set, and neither needs the other to change meaning. Absent rather
   * than `false` when there is capacity, matching `disconnected`.
   */
  exhausted?: boolean;
  /**
   * When the BINDING exhausted window rolls over, in epoch ms.
   *
   * NOT a restatement of `resetIso`: that one is the instant the tooltip's
   * `reset:` row counts down to and is present whether or not the row is full,
   * while this is set only alongside `exhausted` and only when the provider
   * publishes a rollover instant at all — Copilot, Gemini and OpenAI spend can
   * be exhausted with no reset to offer.
   */
  resetAtMs?: number;
  /**
   * The instant the tooltip's `reset:` row counts down to, so a caller can
   * re-stamp that row without re-deriving the whole row from provider state.
   * Absent for providers that publish no reset (Gemini, Copilot, OpenAI spend).
   */
  resetIso?: string | null;
  /**
   * FORK 2026-11-14: the OTHER Claude subscription, kept in reserve for a switch or a
   * 5-hour limit. Drawn as a line of its own under the account in use; the fields above stay that one,
   * so `exhausted` (the picker's cross) still answers "can this row serve now".
   * Absent when the gateway knows of no second account.
   */
  reserve?: {
    topPct: number;
    bottomPct: number;
    exhausted?: boolean;
    /** The instant the hover's SECOND `reset:` row counts down to. */
    resetIso?: string | null;
    /** The same for every reserve on the hover, in its order (three subscriptions, 2026-12-02). */
    resetIsos: (string | null)[];
    /** One line per reserve, in the hover's order (2026-12-02: a line per subscription). */
    lines: Pick<ModelUsageInfo, "topPct" | "bottomPct" | "unknown">[];
  };
}

export interface ModelTokenTotals {
  all: Record<string, number>;
  bySession: Record<string, Record<string, number>>;
}

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const clampPct = (value: number): number => Math.min(Math.max(value, 0), 100);

const sessionKeyOf = (session: JsonRecord): string | null =>
  asString(session.key) ?? asString(session.sessionKey);

/**
 * One usage window as it appears in a hover: a short label and a percentage.
 *
 * The label is per-provider because the windows genuinely differ — Anthropic and
 * ChatGPT meter a 5h and a 7d pool, Grok only a weekly one, Gemini counts
 * requests per minute and per day. Only the SHAPE is unified.
 */
export interface UsageWindowLine {
  label: string;
  /** null: nobody could read this window, shown as `7d: no data`. */
  pct: number | null;
  /** Raw counts or amounts, appended after the percentage, e.g. `rpm: 0% (0/15)`. */
  suffix?: string | null;
}

/**
 * "3d 12h 34m" — time remaining until a window rolls over.
 *
 * A countdown rather than a wall-clock date (FORK 2026-07-31, e.g. reset:
 * 3d 12h 34m): the question a reset line answers is "how long until I get
 * capacity back", and a date makes the reader do the subtraction. Units below
 * the largest are kept so the number stays actionable near the boundary.
 */
export function formatResetCountdown(iso: unknown, nowMs = Date.now()): string | null {
  const value = asString(iso);
  if (!value) {
    return null;
  }
  const target = new Date(value).getTime();
  if (!Number.isFinite(target)) {
    return null;
  }
  const diffMs = target - nowMs;
  if (diffMs <= 0) {
    return "now";
  }
  const days = Math.floor(diffMs / 86400000);
  const hours = Math.floor((diffMs % 86400000) / 3600000);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  if (days > 0) {
    return `${days}d ${hours}h ${mins}m`;
  }
  if (hours > 0) {
    return `${hours}h ${mins}m`;
  }
  return mins > 0 ? `${mins}m` : "<1m";
}

/** "Wed 16:00" — the schedulable half of the reset row. */
export function formatResetClock(iso: unknown, nowMs = Date.now()): string | null {
  const value = asString(iso);
  if (!value) {
    return null;
  }
  const target = new Date(value);
  if (!Number.isFinite(target.getTime()) || target.getTime() <= nowMs) {
    return null;
  }
  const day = target.toLocaleDateString(undefined, { weekday: "short" });
  const time = target.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `${day} ${time}`;
}

/**
 * `as of 23:34` behind a figure read over an hour ago, null for a younger one.
 * FORK 2026-12-22: the last numbers of a source that had stopped read as if they were of now.
 */
function ageNote(fetchedAt: unknown, nowMs: number): string | null {
  const at = toResetMs(asString(fetchedAt));
  if (at === undefined || nowMs - at < 3_600_000) {
    return null;
  }
  const read = new Date(at);
  const time = read.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (nowMs - at < 20 * 3_600_000) {
    return `as of ${time}`;
  }
  // Past a week a weekday no longer names one day.
  const recent = nowMs - at < 6 * 86_400_000;
  const day = read.toLocaleDateString(
    undefined,
    recent ? { weekday: "short" } : { day: "numeric", month: "short" },
  );
  return `as of ${day} ${time}`;
}

/**
 * The one place a usage hover is formatted, for every provider.
 *
 * FORK 2026-07-31: one shared wording for the hover message across providers.
 * Before this, each provider branch invented its own wording — "shared: 5h 1%",
 * "RPM: 0/15 (0%)", "Weekly: 100% of quota", "Premium: 100% used" — so two
 * adjacent rows in the same panel could not be compared at a glance. The shape
 * is now fixed:
 *
 *     5h: 20%
 *     7d: 34%
 *     reset: 3d 12h 34m
 *
 * with `reset` present only when the provider actually tells us, and at most one
 * trailing context line (an account or plan name) when it disambiguates
 * something the bars cannot.
 */
export function formatUsageTooltip(
  lines: readonly UsageWindowLine[],
  resetIso?: unknown,
  nowMs = Date.now(),
  extra?: readonly (string | null | undefined)[],
): string {
  const out = lines.map((line) =>
    line.pct == null
      ? `${line.label}: no data`
      : `${line.label}: ${Math.round(clampPct(line.pct))}%${line.suffix ? ` (${line.suffix})` : ""}`,
  );
  const reset = formatResetCountdown(resetIso, nowMs);
  if (reset) {
    // The wall-clock time rides along with the countdown: the span answers "how
    // long do I wait", the clock answers "can I schedule the rest of my morning".
    const clock = formatResetClock(resetIso, nowMs);
    out.push(clock ? `reset: ${reset} (${clock})` : `reset: ${reset}`);
  }
  for (const line of extra ?? []) {
    if (line) {
      out.push(line);
    }
  }
  return out.join("\n");
}

/** Matches the one `reset:` row `formatUsageTooltip` emits, so it can be swapped in place. */
const RESET_ROW = /^reset: .*$/m;

/**
 * Re-stamp an already-rendered hover's `reset:` row against a newer clock.
 *
 * The countdown is minted at PAINT time, and the MODELS panel only repaints when
 * `budget.usage` lands — a five-minute poll. So the row a user reads while waiting
 * out an exhausted window could be five minutes stale, which is exactly the moment
 * the number matters most (FORK 2026-08-28: refreshed every minute).
 * Rewriting the one row in place keeps the minute tick off the panel's innerHTML
 * swap, which would otherwise drop hover state and scroll position every minute.
 *
 * A tooltip that never carried a reset row is returned untouched: this refreshes a
 * row, it does not invent one the provider never sent.
 */
export function refreshTooltipReset(
  tooltip: string,
  resetIso: unknown,
  nowMs = Date.now(),
): string {
  const reset = formatResetCountdown(resetIso, nowMs);
  if (!reset || !RESET_ROW.test(tooltip)) {
    return tooltip;
  }
  const clock = formatResetClock(resetIso, nowMs);
  return tooltip.replace(RESET_ROW, clock ? `reset: ${reset} (${clock})` : `reset: ${reset}`);
}

/**
 * The same re-stamp for a hover with several `reset:` rows: the n-th row counts down to the n-th
 * instant. FORK 2026-11-14: a Claude hover carries two, the account in use first and the reserve
 * second. An instant with no countdown leaves its row as painted.
 */
export function refreshTooltipResets(
  tooltip: string,
  resetIsos: readonly unknown[],
  nowMs = Date.now(),
): string {
  let i = 0;
  return tooltip.replace(/^reset: .*$/gm, (row) => {
    const iso = resetIsos[i++];
    const reset = formatResetCountdown(iso, nowMs);
    if (!reset) {
      return row;
    }
    const clock = formatResetClock(iso, nowMs);
    return clock ? `reset: ${reset} (${clock})` : `reset: ${reset}`;
  });
}

/**
 * Which window's reset the hover quotes, given the windows SHORTEST-first.
 *
 * Normally the longest: that is the one a user plans around, and a 5h pool rolls
 * over on its own soon enough to not be news.
 *
 * But a FULL window changes the question from "when do I plan around this" to
 * "when can I send the next message", and the answer is the shortest exhausted
 * window's reset (FORK 2026-08-28, the owner, with codex/sol pinned at `5h: 100%`:
 * the row quoted the weekly reset a week out while capacity was in fact ~1h40m
 * away — the one number he needed was the one window whose reset we hid).
 */
export function pickResetIso(
  windows: readonly { pct: number; iso: string | null }[],
): string | null {
  const capped = windows.find((w) => w.pct >= 100 && w.iso);
  if (capped) {
    return capped.iso;
  }
  // Longest-first fallback, so a longer window missing its timestamp still yields
  // the shorter one rather than dropping the row entirely.
  for (let i = windows.length - 1; i >= 0; i--) {
    if (windows[i].iso) {
      return windows[i].iso;
    }
  }
  return null;
}

/**
 * Aggregate multiple sessions. Later sources replace an earlier session with the same key,
 * which lets an explicit sessions.usage lookup safely supplement the bounded general list.
 */
export function aggregateModelTokenUsage(...sessionLists: readonly unknown[][]): ModelTokenTotals {
  const sessions = new Map<string, JsonRecord>();
  let anonymousIndex = 0;

  for (const list of sessionLists) {
    for (const value of list) {
      const session = asRecord(value);
      if (!session) {
        continue;
      }
      sessions.set(sessionKeyOf(session) ?? `\0anonymous:${anonymousIndex++}`, session);
    }
  }

  const all: Record<string, number> = {};
  const bySession: Record<string, Record<string, number>> = {};
  for (const session of sessions.values()) {
    const sessionKey = sessionKeyOf(session) ?? "";
    const usage = asRecord(session.usage);
    const modelUsage = usage?.modelUsage;
    if (!Array.isArray(modelUsage)) {
      continue;
    }
    for (const value of modelUsage) {
      const item = asRecord(value);
      const model = asString(item?.model);
      const totals = asRecord(item?.totals);
      const tokens = asNumber(totals?.totalTokens) ?? 0;
      if (!model || tokens <= 0) {
        continue;
      }
      const provider = asString(item?.provider) ?? "unknown";
      const modelId = `${provider}/${model}`;
      all[modelId] = (all[modelId] ?? 0) + tokens;
      (bySession[sessionKey] ??= {})[modelId] = (bySession[sessionKey][modelId] ?? 0) + tokens;
    }
  }

  return { all, bySession };
}

/**
 * Map a provider's own window name onto the shared vocabulary.
 *
 * ChatGPT calls its pools things like "Weekly" and "5h"; Anthropic uses
 * `five_hour`/`seven_day`. Rendering each vendor's spelling made the panel read
 * like four different tools, so names that mean the same window collapse to the
 * same label and anything unrecognised falls through lowercased.
 */
export function canonicalWindowLabel(name: string): string {
  if (/(^|[^0-9])5\s*h|hour/i.test(name)) {
    return "5h";
  }
  if (/week|7\s*d/i.test(name)) {
    return "7d";
  }
  if (/month|30\s*d/i.test(name)) {
    return "30d";
  }
  if (/day|daily/i.test(name)) {
    return "1d";
  }
  return name.toLowerCase();
}

const firstString = (record: JsonRecord, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value) {
      return value;
    }
  }
  return null;
};

/**
 * The `exhausted` / `resetAtMs` half of a row, or nothing when there is capacity.
 *
 * Windows are passed SHORTEST FIRST (5h before 7d), because `providerExhausted`
 * returns the first match: the binding window is the soonest constraint the caller
 * has to wait out, not the longest one it plans around. Spread into the row so a
 * row with headroom is byte-identical to what it was before this existed.
 */
const exhaustionOf = (
  windows: readonly QuotaWindow[],
  nowMs: number,
): { exhausted?: boolean; resetAtMs?: number } => {
  const binding = providerExhausted(windows, nowMs);
  return binding ? { exhausted: true, resetAtMs: binding.resetAtMs } : {};
};

/**
 * FORK 2026-12-22: past its reset a window's share is not the next window's, and the payload may repeat
 * it for as long as nobody uses the account: a full 5-hour window went on reading `5h: 100%`.
 */
const hasEnded = (iso: unknown, nowMs: number): boolean =>
  (toResetMs(asString(iso)) ?? Infinity) <= nowMs;

// 2026-11-18: refresh-chatgpt-usage.mjs stamps `api_key_status: "error"` (and the gateway passes
// the reason as `error` from this date) when it cannot read the account, and keeps the last good
// windows. Those windows roll over into "capacity left", so a dead sign-in read as a live row and
// Terra stayed pickable for eight days after the 10 November expiry. A sign-in failure (no token
// on disk, a refresh the server refused, a 401/403) cannot serve: `disconnected`, with the fix in
// the hover. A passing failure (network, 5xx, 429) keeps the last windows. Without a reason (a
// gateway older than this) any failure counts: the cross is a warning, the click still goes out.
const CHATGPT_RELOGIN = "openclaw models auth login --provider openai-codex";
const CHATGPT_SIGNIN_DEAD = /no oauth tokens|oauth refresh HTTP 4\d\d|^HTTP 40[13]\b/i;

function chatGptSignInDead(chatgpt: JsonRecord): ModelUsageInfo | null {
  if (asString(chatgpt.api_key_status) !== "error") {
    return null;
  }
  const reason = asString(chatgpt.error);
  if (reason && !CHATGPT_SIGNIN_DEAD.test(reason)) {
    return null;
  }
  const tooltip = reason
    ? `ChatGPT sign-in expired (${reason}). Sign in again: ${CHATGPT_RELOGIN}`
    : `ChatGPT usage check is failing; if the sign-in expired: ${CHATGPT_RELOGIN}`;
  return { topPct: 100, bottomPct: 100, tooltip, disconnected: true };
}

/** The meter's plan_type → the name on OpenAI's price page (2026-12-08). */
const CHATGPT_PLAN_NAMES: Readonly<Record<string, string>> = {
  plus: "Plus",
  pro: "Pro",
  promax: "Pro 500 (25× Plus)",
  team: "Business",
  business: "Business",
};

function getChatGptUsage(chatgptValue: unknown, nowMs: number): ModelUsageInfo | null {
  const chatgpt = asRecord(chatgptValue);
  const dead = chatgpt ? chatGptSignInDead(chatgpt) : null;
  if (dead) {
    return dead;
  }
  const models = asRecord(chatgpt?.models);
  if (!chatgpt || !models) {
    return null;
  }

  // Order by window LENGTH, not by the order the vendor happened to serialise
  // them: the block reads 5h above 7d, and the reset must come from the longest
  // window rather than from whichever entry landed last. Taking the last entry
  // positionally put the reset on the 5-hour pool whenever the payload listed
  // Weekly first, which is exactly how it arrives today.
  // Unrecognised window names sort LAST so a vendor addition can never displace a
  // real window from the two the block shows.
  // FORK 2026-12-22: an ended 5-hour window is left out (none is open now); an ended week has not been
  // read yet, which is `pct: null`.
  const windowRank = (label: string): number =>
    ({ "5h": 1, "1d": 2, "7d": 3, "30d": 4 })[label] ?? 99;
  const windows = Object.entries(models)
    .flatMap(([name, value]) => {
      const window = asRecord(value);
      const utilization = asNumber(window?.utilization_pct);
      const label = canonicalWindowLabel(name);
      if (!window || utilization == null) {
        return [];
      }
      const iso = firstString(window, ["resets_at", "reset_at", "resetAt"]);
      if (!hasEnded(iso, nowMs)) {
        return [{ label, pct: utilization, iso, rank: windowRank(label) }];
      }
      return label === "5h" ? [] : [{ label, pct: null, iso: null, rank: windowRank(label) }];
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 2);
  if (windows.length === 0) {
    return null;
  }

  // `windows` is already sorted shortest-first, which is the order pickResetIso
  // needs: it prefers an EXHAUSTED short window over the long one a user plans by.
  const resetIso = pickResetIso(windows.map(({ pct, iso }) => ({ pct: pct ?? 0, iso })));
  // FORK 2026-12-08: the owner asked to see the new OpenAI seat and its allowance; the plan the meter READ
  // (wham/usage plan_type, sent as plus_limits.plan) heads the hover. It replaces the 2026-07-31 "no plan line"
  // rule. Known names are spelled out; an unknown one is shown as the meter wrote it.
  const suffix = ageNote(chatgpt.fetchedAt, nowMs);
  const lines = windows.map(({ label, pct }) => ({ label, pct, suffix }));
  const planRaw = asString(asRecord(chatgpt.plus_limits)?.plan);
  const planName = planRaw ? (CHATGPT_PLAN_NAMES[planRaw.toLowerCase()] ?? planRaw) : undefined;
  const tooltip = `${planName ? `ChatGPT ${planName}\n` : ""}${formatUsageTooltip(lines, resetIso, nowMs)}`;

  // FORK 2026-12-13 (14:24): the top bar is the 5-hour window and the orange bar the week.
  // With no 5-hour window open the meter sends Weekly alone, and it used to land in the top slot,
  // so the week grew in the 5-hour bar while the orange bar sat at 0%. Place each window by what it
  // is: no 5-hour window means an empty top bar.
  const shortWindow = windows[0].label === "5h" ? windows[0] : undefined;
  const longWindow = shortWindow ? windows[1] : windows[windows.length - 1];
  return {
    topPct: clampPct(shortWindow?.pct ?? 0),
    bottomPct: clampPct(longWindow?.pct ?? 0),
    ...(longWindow?.pct === null
      ? { unknown: shortWindow ? ("week" as const) : ("both" as const) }
      : {}),
    tooltip,
    resetIso,
    // `windows` is sorted shortest-first above, which is exactly the order the
    // binding window has to be picked in.
    ...exhaustionOf(
      windows.map(({ pct, iso }) => ({ usedPercent: pct ?? 0, resetAtMs: toResetMs(iso) })),
      nowMs,
    ),
  };
}

/**
 * One Claude account's two bars and hover lines for a model row: the 5-hour window on top, the
 * week below. The week is the model's own weekly cap when it has one and that cap is the fuller
 * (Fable, 2026-11-13), Sonnet's weekly pool on a Sonnet row, else the account's week.
 *
 * FORK 2026-11-14: moved out of `getModelUsage` so the same rule draws BOTH
 * subscriptions, the one in use and the one in reserve. `notes` are the provenance from the gateway
 * (`read 23:34`, `limit hit 20:45`), printed after the percentage they belong to. A figure without
 * one was read at `fetchedAt`, which is printed once it is old (FORK 2026-12-22).
 */
function claudeAccountUsage(
  limits: JsonRecord,
  name: string,
  nowMs: number,
  extra: readonly (string | null | undefined)[],
  notes?: JsonRecord | null,
  fetchedAt?: unknown,
): ModelUsageInfo {
  const open = (value: unknown): JsonRecord | null => {
    const window = asRecord(value);
    return hasEnded(window?.resets_at, nowMs) ? null : window;
  };
  const fiveHour = open(limits.five_hour);
  const sevenDay = open(limits.seven_day);
  const sevenDaySonnet = open(limits.seven_day_sonnet);
  const fiveHourPct = asNumber(fiveHour?.utilization);
  const sonnetPct = asNumber(sevenDaySonnet?.utilization);
  // FORK 2026-12-22: null when nobody could read the week. It used to become 0 %, which reads as an
  // account with all its room.
  const sevenDayPct = asNumber(sevenDay?.utilization);
  // 2026-11-13: a model with its own weekly cap (Fable) answers to that cap when it is the fuller one.
  const scopedAll = asRecord(limits.scoped);
  const scopedKey = scopedAll
    ? Object.keys(scopedAll).find((k) => name.toLowerCase().includes(k))
    : undefined;
  const scoped = scopedKey ? open(scopedAll?.[scopedKey]) : null;
  const scopedPct = asNumber(scoped?.utilization);
  const useScoped = scopedPct != null && scopedPct >= (sevenDayPct ?? 0);
  const useSonnet = !useScoped && name.includes("sonnet") && sonnetPct != null;
  const longWindow = useScoped ? scoped : useSonnet ? sevenDaySonnet : sevenDay;
  const longPct = useScoped ? scopedPct : useSonnet ? sonnetPct : sevenDayPct;
  const longLabel = useScoped ? `7d ${scopedKey}` : useSonnet ? "7d sonnet" : "7d";
  const noteOf = (window: JsonRecord | null, note: unknown) =>
    asString(note) ?? ageNote(window?.fetchedAt ?? fetchedAt, nowMs);
  const longNote = noteOf(
    longWindow,
    useScoped
      ? asRecord(notes?.scoped)?.[scopedKey as string]
      : useSonnet
        ? notes?.seven_day_sonnet
        : notes?.seven_day,
  );
  // FORK 2026-11-03: Anthropic can answer with no 5h window at all (`five_hour: null`; an
  // account with no session limit open). The hover leaves the 5h row out, never "5h: 0%".
  // FORK 2026-12-13 (14:24): the bars follow the same rule as every row: no 5-hour window
  // open means an empty top bar, and the week grows in the orange bar.
  if (fiveHourPct == null) {
    const resetIso = asString(longWindow?.resets_at);
    return {
      topPct: 0,
      bottomPct: longPct ?? 0,
      ...(longPct == null ? { unknown: "both" as const } : {}),
      tooltip: formatUsageTooltip(
        [{ label: longLabel, pct: longPct, suffix: longNote }],
        resetIso,
        nowMs,
        extra,
      ),
      resetIso,
      ...exhaustionOf([{ usedPercent: longPct ?? 0, resetAtMs: toResetMs(resetIso) }], nowMs),
    };
  }
  // Same rule as the ChatGPT row: an exhausted 5h pool answers "when can I send
  // again", so its reset outranks the weekly one it normally defers to.
  const resetIso = pickResetIso([
    { pct: fiveHourPct, iso: asString(fiveHour?.resets_at) },
    { pct: longPct ?? 0, iso: asString(longWindow?.resets_at) },
  ]);
  return {
    topPct: fiveHourPct,
    bottomPct: longPct ?? 0,
    ...(longPct == null ? { unknown: "week" as const } : {}),
    tooltip: formatUsageTooltip(
      [
        { label: "5h", pct: fiveHourPct, suffix: noteOf(fiveHour, notes?.five_hour) },
        { label: longLabel, pct: longPct, suffix: longNote },
      ],
      resetIso,
      nowMs,
      extra,
    ),
    resetIso,
    ...exhaustionOf(
      [
        { usedPercent: fiveHourPct, resetAtMs: toResetMs(asString(fiveHour?.resets_at)) },
        { usedPercent: longPct ?? 0, resetAtMs: toResetMs(asString(longWindow?.resets_at)) },
      ],
      nowMs,
    ),
  };
}

/**
 * Lays the rate-limit headers of a finished turn over the Claude usage the page holds.
 *
 * FORK 2026-12-22: a window whose header did not come stays as it is: an answer with the 5-hour
 * header alone set a week of 96 % to 0 %. Headers from before the report say nothing new. A window they
 * change was read when they came, not when the report was.
 */
export function foldRateLimitHeaders(
  claude: JsonRecord,
  rateLimit: unknown,
  nowMs = Date.now(),
): void {
  const headers = asRecord(rateLimit);
  const readAt = asNumber(headers?.ts);
  if (!headers || (readAt ?? Infinity) < (toResetMs(asString(claude.fetchedAt)) ?? 0)) {
    return;
  }
  const limits = asRecord(claude.limits) ?? {};
  const notes = asRecord(claude.notes);
  const fetchedAt = readAt == null ? undefined : new Date(readAt).toISOString();
  const names = { h5: "five_hour", d7: "seven_day", d7Sonnet: "seven_day_sonnet" };
  for (const [header, name] of Object.entries(names)) {
    const utilization = asNumber(headers[header]);
    if (utilization != null) {
      // The headers bring no reset, and that of an ended window is not the next one's.
      const iso = asString(asRecord(limits[name])?.resets_at);
      limits[name] = { utilization, resets_at: hasEnded(iso, nowMs) ? null : iso, fetchedAt };
      delete notes?.[name];
    }
  }
  claude.limits = limits;
}

/**
 * KNOWN COVERAGE LIMIT — read before trusting a falsy `exhausted`.
 *
 * This function understands exactly eight providers: codex, openai-codex,
 * anthropic, claude-code, google, openai, xai and github-copilot. Everything else
 * returns null, so `exhausted` is not "we checked and there is capacity", it is
 * "we have no quota signal for this row at all". In today's picker that silence
 * covers every `openrouter/*` model — all 20 of them, every Kimi, Qwen, GLM and
 * DeepSeek — plus ollama, none of which can EVER report exhausted here.
 *
 * `openai/*` is a weaker signal than it looks: it meters SPEND against a
 * hardcoded $50 cap invented below, not a vendor window, and carries no reset at
 * all — so it reads as exhausted once local spend reaches that cap and stays
 * that way until the month figure itself drops.
 */
export function getModelUsage(
  provider: string,
  modelId: string,
  keyId: string | undefined,
  budgetUsageValue: unknown,
  modelConfigValue: unknown,
  nowMs = Date.now(),
): ModelUsageInfo | null {
  const budgetUsage = asRecord(budgetUsageValue);
  if (!budgetUsage || provider === "ollama") {
    return null;
  }
  const modelConfig = asRecord(modelConfigValue);
  const name = modelId.split("/").slice(1).join("/") || modelId;

  const billing = asRecord(asRecord(budgetUsage.billingRoutes)?.[provider]);
  const extraUntil = asNumber(billing?.extraUsageUntilMs);
  const extraCooling = budgetUsage.claudeExtraCooling;
  const hasExtra =
    provider === "claude-code" &&
    !keyId &&
    extraUntil !== null &&
    extraUntil > nowMs &&
    Array.isArray(extraCooling) &&
    !extraCooling.includes("anthropic") &&
    !extraCooling.includes(modelCoolingKey(modelId));
  const billingNote = hasExtra
    ? "Claude extra usage available"
    : billing?.kind === "subscription"
      ? `Included quota: ${billing.availability}`
      : billing?.kind === "metered"
        ? "Metered route"
        : "Execution billing unverified";
  const withBilling = (usage: ModelUsageInfo | null): ModelUsageInfo | null =>
    usage && billing ? { ...usage, tooltip: `${usage.tooltip}\n${billingNote}` } : usage;

  if (provider === "codex" || provider === "openai-codex") {
    return withBilling(getChatGptUsage(budgetUsage.chatgpt, nowMs));
  }

  if (provider === "anthropic" || provider === "claude-code") {
    const authProfiles = asRecord(modelConfig?.authProfiles);
    const profile = keyId ? asRecord(authProfiles?.[keyId]) : null;
    if (profile?.disabled) {
      const reason = asString(profile.disabledReason) ?? "cooldown";
      const label = keyId?.split(":").slice(1).join(":") || keyId || "api";
      return { topPct: 100, bottomPct: 100, tooltip: `${label}: ${reason}`, disconnected: true };
    }

    const profileKey = keyId?.split(":").slice(1).join(":") || "";
    const profiles = asRecord(budgetUsage.claudeProfiles);
    const matched = profileKey ? asRecord(profiles?.[profileKey]) : null;
    const claude = matched ?? asRecord(budgetUsage.claude);
    const limits = asRecord(claude?.limits);
    if (!limits && profileKey) {
      return {
        topPct: 0,
        bottomPct: 0,
        tooltip: `${profileKey}: disconnected`,
        disconnected: true,
      };
    }

    // Only a NAMED profile earns the trailing context line; the shared default
    // would put the same noise on every row without disambiguating anything.
    // No limits on the shared row (2026-12-22): every source failed, and the row says "no data".
    const live = claudeAccountUsage(
      limits ?? {},
      name,
      nowMs,
      [matched ? profileKey : null],
      asRecord(claude?.notes),
      claude?.fetchedAt,
    );
    if (hasExtra) {
      delete live.exhausted;
      delete live.resetAtMs;
    }
    // FORK 2026-11-14 (00:18 and 00:19): the other subscription, kept in reserve for a
    // switch or a 5-hour limit, is drawn too, and the hover names both.
    // The gateway sends it only when it knows the account in use; a row bound to some other named
    // profile keeps its own bars. No reserve in the payload (one account, no seat keeper): as before.
    // FORK 2026-12-02: one line per subscription, the account in use first, then every
    // reserve in the gateway's order (soonest week reset first). The hover lists them the same way.
    const reserveRecs = Array.isArray(budgetUsage.claudeReserves)
      ? budgetUsage.claudeReserves
      : [budgetUsage.claudeReserve];
    const reserves = reserveRecs.map(asRecord).flatMap((rec) => {
      const recLimits = asRecord(rec?.limits);
      return rec && recLimits
        ? [
            {
              name: asString(rec.label) ?? "other account",
              usage: claudeAccountUsage(recLimits, name, nowMs, [], asRecord(rec.notes)),
            },
          ]
        : [];
    });
    if (reserves.length === 0 || (matched && !asString(claude?.account))) {
      return withBilling(live);
    }
    const reserve = reserves[0].usage;
    const liveName = asString(claude?.accountLabel) ?? "this account";
    const reserveText = reserves.map((r) => `${r.name} · reserve\n${r.usage.tooltip}`).join("\n");
    return {
      ...live,
      tooltip: `${liveName} · in use\n${live.tooltip}\n${reserveText}${billing ? `\n${billingNote}` : ""}`,
      reserve: {
        topPct: reserve.topPct,
        bottomPct: reserve.bottomPct,
        resetIso: reserve.resetIso ?? null,
        resetIsos: reserves.map((r) => r.usage.resetIso ?? null),
        lines: reserves.map(({ usage: u }) => ({
          topPct: u.topPct,
          bottomPct: u.bottomPct,
          unknown: u.unknown,
        })),
        ...(reserve.exhausted ? { exhausted: true } : {}),
      },
    };
  }

  if (provider === "google") {
    const gemini = asRecord(budgetUsage.gemini);
    const rpmLimit = asNumber(gemini?.rpm_limit) ?? 0;
    const rpmUsed = asNumber(gemini?.rpm_used) ?? 0;
    const rpdLimit = asNumber(gemini?.rpd_limit) ?? 0;
    const rpdUsed = asNumber(gemini?.rpd_used) ?? 0;
    if (!gemini || !rpdLimit) {
      return null;
    }
    const rpmPct = rpmLimit > 0 ? clampPct((rpmUsed / rpmLimit) * 100) : 0;
    const rpdPct = clampPct((rpdUsed / rpdLimit) * 100);
    // Gemini meters requests, not tokens, and publishes no reset timestamp, so
    // this is the honest two-line subset of the shared shape. The raw counts ride
    // on the labels because "0%" of 1500 and "0%" of 15 are very different facts.
    return {
      topPct: rpmPct,
      bottomPct: rpdPct,
      tooltip: formatUsageTooltip(
        [
          { label: "rpm", pct: rpmPct, suffix: `${rpmUsed}/${rpmLimit}` },
          { label: "rpd", pct: rpdPct, suffix: `${rpdUsed}/${rpdLimit}` },
        ],
        null,
        nowMs,
      ),
      // Gemini publishes no rollover instant for either pool, so a full one reads
      // as exhausted until the number itself drops — including the per-MINUTE
      // pool, which a burst can fill and which the five-minute poll will then keep
      // crossed out longer than the window it describes actually lasts.
      ...exhaustionOf([{ usedPercent: rpmPct }, { usedPercent: rpdPct }], nowMs),
    };
  }

  if (provider === "openai" && billingRoute(provider, name) === "metered") {
    const openaiCosts = asRecord(budgetUsage.openaiCosts);
    const monthSpend = asNumber(openaiCosts?.monthSpend);
    if (monthSpend == null) {
      return null;
    }
    const cap = 50;
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const dailyBreakdown = Array.isArray(openaiCosts.dailyBreakdown)
      ? openaiCosts.dailyBreakdown
      : [];
    const todayEntry = dailyBreakdown
      .map(asRecord)
      .find((entry) => asString(entry?.date) === today);
    const todaySpend = asNumber(todayEntry?.amount) ?? 0;
    const todayPct = clampPct((todaySpend / cap) * 100);
    const monthPct = clampPct((monthSpend / cap) * 100);
    // Metered spend, not a subscription window: the percentages are of a local
    // $50 budget, so the dollar figures stay on the labels. No vendor-published
    // reset exists for this view, so no reset line is invented.
    return {
      topPct: todayPct,
      bottomPct: monthPct,
      tooltip: formatUsageTooltip(
        [
          { label: "today", pct: todayPct, suffix: `$${todaySpend.toFixed(2)}` },
          { label: "month", pct: monthPct, suffix: `$${monthSpend.toFixed(2)}/$${cap}` },
        ],
        null,
        nowMs,
      ),
      // Spend against the local cap above, not a vendor window: this says "the
      // budget we set is gone", and with no reset to publish it stays that way
      // until the figure drops.
      ...exhaustionOf([{ usedPercent: todayPct }, { usedPercent: monthPct }], nowMs),
    };
  }

  if (provider === "xai") {
    const xai = asRecord(budgetUsage.xai);
    const rawPct = asNumber(xai?.usage_pct);
    if (rawPct == null) {
      return null;
    }
    const usage = clampPct(rawPct);
    // Grok has NO short window (2026-07-31: unlike OpenAI and Anthropic, it has
    // no 5h window), so the 5h row is genuinely ABSENT rather than
    // rendered as a zero — the reason this shape has to tolerate missing rows at
    // all. The account's period type names the one row it does have: a unified
    // billing account meters weekly, which canonicalises to `7d`.
    const periodType = asString(xai?.period_type);
    const label = periodType ? canonicalWindowLabel(periodType) : "used";
    // The per-product split is shown only where it disagrees with the headline;
    // today GrokBuild is the sole product and reports the same number, so it stays
    // hidden rather than repeating the line above it.
    const products = Array.isArray(xai?.products) ? xai.products : [];
    const productLines = products.map(asRecord).flatMap((entry) => {
      const productPct = asNumber(entry?.usage_pct);
      const productName = asString(entry?.product);
      return productPct != null &&
        productName &&
        Math.round(clampPct(productPct)) !== Math.round(usage)
        ? [{ label: productName, pct: productPct }]
        : [];
    });
    // FORK 2026-12-13 (14:24): no 5-hour window means an empty top bar; the one pool grows
    // in the orange bar, like the week on every other row.
    // One window means nothing to pick between — but it still counts down, so the
    // instant rides along and the minute tick keeps it honest like every other row.
    const resetIso = asString(xai?.period_end);
    return {
      topPct: 0,
      bottomPct: usage,
      tooltip: formatUsageTooltip([{ label, pct: usage }, ...productLines], resetIso, nowMs, [
        xai?.on_demand_cap_cents === 0
          ? "Reported on-demand cap: zero"
          : typeof xai?.on_demand_cap_cents === "number"
            ? "On-demand cap: nonzero"
            : "On-demand cap: unverified",
        ...(billing ? [billingNote] : []),
      ]),
      resetIso,
      // One pool, so nothing to order: the single window IS the binding one.
      ...exhaustionOf([{ usedPercent: usage, resetAtMs: toResetMs(resetIso) }], nowMs),
    };
  }

  if (provider === "github-copilot") {
    const copilot = asRecord(budgetUsage.copilot);
    if (!copilot) {
      return null;
    }
    // FORK 2026-12-22: null when GitHub sent no figure for the pool. It used to become 0 %.
    const premium = asNumber(copilot.premium_used_pct);
    const chat = asNumber(copilot.chat_used_pct);
    const unknown: ModelUsageInfo["unknown"] =
      premium == null ? (chat == null ? "both" : "top") : "week";
    // Copilot meters two POOLS rather than two time windows, and its quota rolls on
    // the account's billing date, which the payload does not carry — so no reset is
    // invented here. The trailing context line carries the plan instead, which is
    // what explains a premium pool sitting pinned at 100%.
    const plan = asString(copilot.plan);
    const price = asNumber(copilot.plan_price_usd);
    return {
      topPct: clampPct(premium ?? 0),
      bottomPct: clampPct(chat ?? 0),
      ...(premium == null || chat == null ? { unknown } : {}),
      tooltip: formatUsageTooltip(
        [
          { label: "premium", pct: premium },
          { label: "chat", pct: chat },
        ],
        null,
        nowMs,
        [plan ? `plan: ${plan}${price != null ? ` · $${price}/mo` : ""}` : null],
      ),
      // Two POOLS, not two time windows, so "shortest first" has nothing to say —
      // they are ordered to match the bars. Copilot's quota rolls on a billing date
      // the payload never carries, so a full premium pool is exhausted with no
      // reset to offer, which is the deliberate no-rollover rule, not a gap.
      ...exhaustionOf([{ usedPercent: premium ?? 0 }, { usedPercent: chat ?? 0 }], nowMs),
    };
  }

  return null;
}
