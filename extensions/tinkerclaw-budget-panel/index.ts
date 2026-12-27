/**
 * OpenClaw Budget Panel Plugin
 *
 * Multi-provider budget tracking for Claude, Manus, and Gemini.
 * Wired to real usage data.
 *
 * CREDENTIAL POLICY (2026-09-08 audit). This plugin reads exactly two kinds of
 * thing, and nothing else:
 *
 *   1. Credentials YOU supplied to this gateway — the OpenClaw auth-profile
 *      store, via the plugin SDK's `resolveApiKeyForProfile`, plus explicit
 *      environment variables / plugin config for the third-party APIs.
 *   2. Non-secret local usage counters under
 *      ~/.openclaw/workspace/memory/*-usage.json, which the agent writes.
 *
 *   It does NOT use other applications' credentials. One look into such a store is
 *   left: `accountOfToken` (src/claude-accounts.ts) compares the token in the Claude
 *   Code CLI's login file with the one a usage report was fetched with, to name the
 *   report's account. That token is never sent, stored or logged. Two reads were
 *   removed in this version: the Claude Code CLI's own ~/.claude/.credentials.json
 *   (used as a token fallback) and gcloud's ~/.config/gcloud/service-account.json
 *   (used for the Gemini quota query, now operator-supplied via
 *   `googleServiceAccountFile` / BUDGET_PANEL_GOOGLE_SA_FILE).
 *
 *   It also no longer WRITES any credential: the unused `forceRefreshToken`
 *   helper, which rotated an Anthropic OAuth token and persisted the result back
 *   into both the auth-profile store and a credential file, was dead code and is
 *   gone. Nothing in this plugin mutates a credential store.
 *
 * RECURRING POLLING: `register()` starts a 10-minute timer that refreshes the
 * usage snapshot for every configured provider, and primes it once on boot. See
 * the manifest description for the exact endpoint list.
 *
 * OPT-IN EXTRAS (0.1.2): two gateway surfaces that are not budget tracking are
 * OFF unless plugin config turns them on — `exposeModelConfig` (config.models:
 * model list plus non-secret auth-profile metadata, read from the gateway's
 * runtime config snapshot, never from openclaw.json on disk) and
 * `exposeAnatomyTimeline` (anatomy.recent/before/session: context-timeline
 * events). With both unset the plugin registers only budget.* methods.
 */

import { readFileSync, existsSync } from "fs";
import { createHash } from "node:crypto";
import { join } from "path";
import { resolveApiKeyForProfile, ensureAuthProfileStore } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import {
  CLAUDE_SEAT_MAX_AGE_MS,
  getGrokSeatAvailability,
  getRateLimitSnapshot,
  setBillingSeatReader,
  setUsageSnapshot,
  thalamusBillingForKey,
  readThalamusCooling,
  claudeCoolingApplies,
} from "openclaw/plugin-sdk/fork-usage-metrics";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import {
  accountLabel,
  accountOfToken,
  buildReserves,
  knownLimits,
  readCooling,
  readKeeperReading,
  refreshVaultHealth,
  snapshotSeats,
  readLiveAccount,
  readReports,
  readVault,
  claudeSeatEvidence,
  claudeSeatWindows,
  claudeExtraUsageApproved,
  claudeReportExtraUsage,
  rememberReport,
  vaultSeatEvidence,
  weekOwner,
  type AccountLimits,
} from "./src/claude-accounts.js";
import { codexSubscriptionEvidence } from "./src/codex-subscription.js";
import { grokCreditsUsagePercent } from "./src/grok-credits.js";

/**
 * Anthropic OAuth profile IDs to poll for usage.
 *
 * 2026-09-08: this used to be a hardcoded pair of the fork author's own profile
 * names. It is now operator-supplied — `anthropicProfiles` in plugin config —
 * and when that is unset it is DISCOVERED from this gateway's own auth-profile
 * store (every profile id under the `anthropic:` prefix). Either way the plugin
 * only ever polls credentials you already gave this gateway.
 *
 * Returned as label → profileId; the label is the id without its provider
 * prefix and is used purely as a display/grouping key.
 */
let configuredAnthropicProfiles: string[] | null = null;

export function setAnthropicProfiles(ids: string[] | null): void {
  configuredAnthropicProfiles = ids;
}

export function usageProfiles(): Record<string, string> {
  let ids = configuredAnthropicProfiles;
  if (!ids || ids.length === 0) {
    try {
      const store = ensureAuthProfileStore();
      ids = Object.keys(store?.profiles ?? {}).filter((id) => id.startsWith("anthropic:"));
    } catch (e) {
      console.warn(
        `[budget-panel] auth-profile store unreadable; Anthropic poll list is empty: ${e}`,
      );
      ids = [];
    }
  }
  const out: Record<string, string> = {};
  for (const id of ids) out[id.replace(/^anthropic:/, "")] = id;
  return out;
}

/** The gateway profile that mirrors Claude Code's own login file (src/agents/auth-profiles/constants.ts). */
const CLAUDE_CLI_PROFILE_ID = "anthropic:claude-cli";

/** FORK 2026-12-24: may this report be another account's than the one in use? After a change of login the gateway goes
 *  on with the one from before for a while, and so does the profile that mirrors it: its report counts only once its
 *  `owner` is known to be the account in use. A profile with a token of its own rightly reports its own account. On a
 *  Mac the login is in the Keychain, where this plugin does not look, so a report there seldom has an owner: only one
 *  known to be another account's is left out. */
function mayBeAnothers(label: string, owner: string | undefined): boolean {
  const live = readLiveAccount();
  if (!live || `anthropic:${label}` !== CLAUDE_CLI_PROFILE_ID) {
    return false;
  }
  return owner ? owner !== live : process.platform !== "darwin";
}

/** One profile's last answer: `data` was read at `ts`; null data = rate-limited / failed.
 *  FORK 2026-11-14: `email` is the Claude account the data belongs to, when the token that
 *  fetched it is the one in Claude Code's login file (`accountOfToken`); absent otherwise.
 *  FORK 2026-12-22: `retryAt` is set when a later read failed: ask again from then on. `data` may
 *  still be the report from before, under its own `ts`. */
type ClaudeReport = {
  data: Record<string, any> | null;
  ts: number;
  email?: string;
  verifiedEmail?: string;
  retryAt?: number;
};

/** The last answer per profile label. An entry is replaced, never changed. */
const usageCache: Record<string, ClaudeReport> = {};

/** Last usage report per Claude account (src/claude-accounts.ts `rememberReport`). */
const claudeReportsFile = (): string =>
  join(resolveStateDir(), "budget-panel", "claude-accounts.json");
// Anthropic /api/oauth/usage has a per-ACCESS-TOKEN rate limit of ~5 requests.
// With 30min cache we use ~2 requests/hr, safely under the limit.
const CACHE_TTL_MS = 30 * 60_000;
// Shorter TTL for failed fetches — allows quick recovery after boot-time token races.
const CACHE_TTL_FAILED_MS = 2 * 60_000;
/** How old a report may get while no newer one can be read. Past it the row says "no data"; the
 *  billing gate, too, calls a reading older than an hour no reading (src/agents/billing-gate.ts). */
const KEPT_REPORT_MAX_AGE_MS = 60 * 60_000;
/** From when on the router calls a reading old (`STALE_MS` in src/shared/thalamus-quota-share.ts). It goes by the time
 *  of the snapshot, so a reading that is older itself must not get into one. */
const ROUTER_STALE_MS = 30 * 60_000;
/** How often the usage of every provider is read. */
const POLL_MS = 10 * 60_000;
/** How long a COLD `budget.usage` (no snapshot published yet) may wait on the first poll, and a
 *  call with `forceRefresh` on the poll it asked for. Every other call is answered from the cached
 *  snapshot. Sized well inside the browser's 60s REQ_TIMEOUT_MS so the handler always answers —
 *  with partial or older data if need be — rather than letting the tab time out. */
const COLD_START_WAIT_MS = 10_000;

/**
 * Wall-clock ceiling for ANY upstream quota fetch in this file.
 *
 * FORK 2026-09-03: the token budget panel did not load correctly.
 * node's `fetch` has NO default timeout, and two fetches here shipped without one. Every
 * quota fetch in this file runs inside `refreshUsageSnapshot()`'s single shared in-flight
 * promise, so one unbounded socket does not degrade one provider's row — it wedges the
 * whole promise, and with it every `budget.usage` response, for the life of the process.
 *
 * 8s matches the Anthropic usage fetches, which already had it right.
 */
const FETCH_TIMEOUT_MS = 8_000;

/**
 * Hard ceiling on one whole snapshot refresh.
 *
 * The per-fetch timeout above removes the two KNOWN unbounded legs; this removes the
 * FAILURE MODE, so the next leg added without a timeout costs a slow poll instead of a
 * dead panel. Sized well above the sum of the individual fetch timeouts so it only fires
 * when something is genuinely stuck rather than merely slow.
 */
const SNAPSHOT_REFRESH_TIMEOUT_MS = 60_000;

/**
 * How long a poll that outlived the deadline above is still waited for. Refreshes inside this
 * time join it instead of sending every fetch a second time. Far above any real poll and half the
 * 10-minute timer, so a poll that never finishes costs one tick: the next one starts fresh.
 */
const SNAPSHOT_POLL_ABANDON_MS = 5 * 60_000;

/** Per-profile "already warned" guard for resolveToken failures.
 *  Anthropic OAuth refresh can fail every poll cycle (e.g. a stale refresh token on a
 *  tracking-only profile). Logging the error each cycle floods the gateway log with
 *  harmless noise (this path is usage-tracking only; the brain does not use it).
 *  Log the failure ONCE, then stay quiet until the next SUCCESS resets the guard. */
const resolveTokenWarned: Set<string> = new Set();

/**
 * FORK 2026-12-12: a report refused because the gateway still holds the login from before a seat
 * switch said "asking again in 2 min", but nothing asked: the next fetch came from the 10-minute
 * snapshot timer or a cold `budget.usage`. One refetch per profile is now armed at the refusal,
 * after the failed-fetch TTL, and runs the normal snapshot refresh (set in `register`).
 */
let refetchAfterSwitch: (() => void) | undefined;
const switchRefetchArmed: Set<string> = new Set();
export function armSwitchRefetch(
  label: string,
  run: () => void,
  delayMs = CACHE_TTL_FAILED_MS + 1_000,
): boolean {
  if (switchRefetchArmed.has(label)) return false;
  switchRefetchArmed.add(label);
  const t = setTimeout(() => {
    switchRefetchArmed.delete(label);
    run();
  }, delayMs);
  if (typeof t.unref === "function") t.unref();
  return true;
}

/** The providers whose logins may be sent to Anthropic. Claude Code's own is filed as `claude-cli`. */
const ANTHROPIC_LOGINS: ReadonlySet<string> = new Set(["anthropic", "claude-cli"]);

/** Resolve a fresh token for a profile using the gateway's own auth system (with auto-refresh).
 *  `providers`: whose logins the caller may send on; any other profile answers null, so an id
 *  mistyped in the plugin config never hands one vendor's key to another. */
async function resolveToken(
  profileId: string,
  log: (...args: any[]) => void = console.log,
  providers?: ReadonlySet<string>,
): Promise<string | null> {
  try {
    const store = ensureAuthProfileStore();
    const result = await resolveApiKeyForProfile({ store, profileId });
    if (result && providers && !providers.has(result.provider)) {
      throw new Error(`a ${result.provider} login, not one of ${[...providers].join(", ")}`);
    }
    const apiKey = result?.apiKey ?? null;
    if (apiKey) {
      // Recovered — clear the guard so a future failure logs once again.
      resolveTokenWarned.delete(profileId);
    }
    return apiKey;
  } catch (e) {
    if (!resolveTokenWarned.has(profileId)) {
      resolveTokenWarned.add(profileId);
      log(
        `[budget-panel] resolveToken ${profileId}: ${e} (further failures for this profile suppressed until it recovers)`,
      );
    }
    return null;
  }
}

function scopedLimits(
  list: unknown,
): Record<string, { utilization: number; resets_at: string | null }> {
  const out: Record<string, { utilization: number; resets_at: string | null }> = {};
  for (const lim of Array.isArray(list) ? list : []) {
    const name = String(lim?.scope?.model?.display_name ?? "").toLowerCase();
    const used = Number(lim?.percent ?? Number.NaN);
    const window = windowOf({ utilization: used, resets_at: lim?.resets_at });
    if (lim?.kind === "weekly_scoped" && name && Number.isFinite(used) && window) {
      out[name] = window;
    }
  }
  return out;
}

type ReportWindow = { utilization?: number; resets_at?: string | null } | null;

/** A usage report's windows, as the page shows them and `rememberReport` keeps them. */
function reportLimits(live: {
  five_hour?: ReportWindow;
  seven_day?: ReportWindow;
  seven_day_sonnet?: ReportWindow;
  limits?: unknown;
}): AccountLimits {
  return {
    five_hour: windowOf(live.five_hour),
    seven_day: windowOf(live.seven_day),
    seven_day_sonnet: windowOf(live.seven_day_sonnet),
    // 2026-11-13: a model's own weekly cap (the report lists Fable at half the week). Without it
    // the page saw only the seat's week (62 %) while Fable's share sat at 100 %, uncrossed.
    scoped: scopedLimits(live.limits),
  };
}

/** The question under way for each login. The gateway registers its plugins four or five times in
 *  one start, and every registration has a poll of its own. */
const asking = new Map<string, { since: number; answer: Promise<ClaudeReport> }>();

/** Fetch live usage for a single OAuth profile. `force` reads again although the last answer is
 *  still young.
 *  FORK 2026-12-23: one question at a time, since a token has about five (see CACHE_TTL_MS), and a
 *  refused one took the number away that the other one had just read. A forced read does not join:
 *  the question under way may still have the login from before. Nor does anyone wait for one that hangs. */
function fetchProfileUsage(
  label: string,
  log: (...args: any[]) => void = console.log,
  force = false,
): Promise<ClaudeReport> {
  const running = asking.get(label);
  if (running && !force && Date.now() - running.since < SNAPSHOT_REFRESH_TIMEOUT_MS) {
    return running.answer;
  }
  const answer = askProfileUsage(label, log, force).finally(() => {
    if (asking.get(label)?.answer === answer) {
      asking.delete(label);
    }
  });
  asking.set(label, { since: Date.now(), answer });
  return answer;
}

/** Read-only: on 429 we serve cache rather than rotating a token, because rotation would mutate the
 *  credential the agent runner is using. */
async function askProfileUsage(
  label: string,
  log: (...args: any[]) => void,
  force: boolean,
): Promise<ClaudeReport> {
  const cached = usageCache[label];
  // FORK 2026-11-14: once the seat keeper has moved Claude Code to another account, a report
  // fetched for the previous one is that account's, not the live one's: fetch again, and on an
  // error answer "unknown" rather than the other account's numbers.
  // FORK 2026-11-27: a report filed without a name (its token was not the login file's) is named
  // by when its week ends, so one left from before a switch is seen as the other account's too.
  // Only for the profile that mirrors Claude Code's login: a profile with a token of its own
  // rightly reports its own account, whichever one is live.
  const liveEmail = readLiveAccount();
  const byWeek = (report: Record<string, any> | null | undefined): string | undefined =>
    usageProfiles()[label] === CLAUDE_CLI_PROFILE_ID
      ? weekOwner(report, readVault().readings)
      : undefined;
  const cachedOwner = cached?.email ?? byWeek(cached?.data);
  const switched =
    !!(cachedOwner && liveEmail && cachedOwner !== liveEmail) ||
    (!!cached?.data && mayBeAnothers(label, cachedOwner));
  const ttl = cached?.data ? CACHE_TTL_MS : CACHE_TTL_FAILED_MS;
  if (cached && !switched && !force && Date.now() < (cached.retryAt ?? cached.ts + ttl)) {
    return cached;
  }
  // FORK 2026-12-22: no new report. The last one stays, but under its own time and for an hour at
  // most: stamped anew, a login refused for days showed last week's number as read just now, and
  // the billing gate believed it.
  const keepPrior = (retryMs: number): ClaudeReport => {
    if (usageCache[label] !== cached) {
      return usageCache[label]; // a forced read has had its answer meanwhile
    }
    const now = Date.now();
    const end = !switched && cached?.data ? cached.ts + KEPT_REPORT_MAX_AGE_MS : 0;
    // The last poll before that hour is over asks in any case, a minute early at least, as an answer takes a moment:
    // one refusal alone left the row empty and the billing gate shut for ten minutes.
    const lastPoll = end - POLL_MS - 60_000;
    return (usageCache[label] =
      cached && now < end
        ? { ...cached, retryAt: Math.min(now + retryMs, now < lastPoll ? lastPoll : end) }
        : { data: null, ts: now, retryAt: now + retryMs });
  };
  const profileId = usageProfiles()[label];
  const token = profileId ? await resolveToken(profileId, log, ANTHROPIC_LOGINS) : null;
  if (!token) {
    return keepPrior(CACHE_TTL_FAILED_MS);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 429) {
        // Usage API rate limit — return cached data, do NOT rotate token.
        // Token rotation invalidates the old refresh token (Anthropic strict
        // rotation) which kills the agent runner's in-memory credentials.
        log(`[budget-panel] ${label}: 429 on usage API, using cached data`);
        // Asked again after the usual half hour, a token has about 5 questions (see CACHE_TTL_MS); without a number to
        // show meanwhile, at the next poll.
        return keepPrior(cached?.data && !switched ? CACHE_TTL_MS : CACHE_TTL_FAILED_MS);
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        log(`[budget-panel] ${label}: HTTP ${res.status} ${body.slice(0, 120)}`);
        return keepPrior(CACHE_TTL_FAILED_MS);
      }
      const data = (await res.json()) as Record<string, any>;
      // FORK 2026-11-27: the gateway re-reads Claude Code's login at most every 15 min, so just
      // after a seat switch this token is still the previous account's and so is its report
      // (src/claude-accounts.ts `weekOwner`). Do not file it as the live account's: answer
      // unknown and ask again after the short TTL, by when the gateway holds the new login.
      const verifiedEmail = accountOfToken(token);
      const owner = verifiedEmail ?? byWeek(data);
      if (owner && liveEmail && owner !== liveEmail) {
        log(
          `[budget-panel] ${label}: usage report is ${accountLabel(owner)}'s week but the live account is ${accountLabel(liveEmail)} (the gateway still holds the login from before the switch); not shown as live, asking again in 2 min`,
        );
        armSwitchRefetch(label, refetchAfterSwitch ?? (() => void fetchProfileUsage(label, log)));
        return (usageCache[label] = { data: null, ts: Date.now() });
      }
      // FORK 2026-12-24: nor is one filed that nothing tells the owner of. The last report of the account in use stays
      // for its hour meanwhile: a token that was only renewed looks no different.
      if (liveEmail && mayBeAnothers(label, owner)) {
        const kept = keepPrior(CACHE_TTL_FAILED_MS);
        if (!kept.data) {
          log(
            `[budget-panel] ${label}: nothing tells whose usage report this is, and the live account is ${accountLabel(liveEmail)}; not shown as live, asking again in 2 min`,
          );
          armSwitchRefetch(label, refetchAfterSwitch ?? (() => void fetchProfileUsage(label, log)));
        }
        return kept;
      }
      const entry = (usageCache[label] = { data, ts: Date.now(), email: owner, verifiedEmail });
      if (owner) {
        // Kept here, not when a page asks: with no page open, a seat switch would lose the figures
        // of the account that goes to reserve. Not awaited: the poll does not wait for the file's lock.
        void rememberReport(claudeReportsFile(), owner, reportLimits(data), entry.ts);
      }
      return entry;
    } catch (e) {
      log(`[budget-panel] ${label}: ${e}`);
      return keepPrior(CACHE_TTL_FAILED_MS);
    }
  }
  return keepPrior(CACHE_TTL_FAILED_MS);
}

/** Fetch live usage from all profiles sequentially. */
async function fetchAllClaudeUsage(
  log: (...args: any[]) => void = console.log,
  force = false,
): Promise<Record<string, ClaudeReport>> {
  const result: Record<string, ClaudeReport> = {};
  for (const p of Object.keys(usageProfiles())) {
    result[p] = await fetchProfileUsage(p, log, force);
  }
  // FORK 2026-09-08: the old fallback here read the Claude Code CLI's own
  // ~/.claude/.credentials.json when every configured profile failed. That is
  // another application's credential store, so it is gone. When a profile's
  // refresh token dies the row now degrades to "no data" (within the hour, see
  // KEPT_REPORT_MAX_AGE_MS) until the operator re-authenticates that profile in
  // this gateway — which is the honest signal.
  return result;
}

/** FORK: the ONE parser for every provider timestamp that reaches the usage snapshot.
 *  Anthropic (`resets_at`), xAI (`currentPeriod.end`) and Codex (`resets_at`) all hand us
 *  ISO-8601 strings. Hoisted out of publishUsageSnapshot on 2026-08-29 so the non-Anthropic
 *  producers below cannot grow a second, subtly-different parser. */
function isoToMs(s: unknown): number | undefined {
  if (typeof s !== "string") return undefined;
  const ms = new Date(s).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/** One window of a Claude report, or undefined when nobody read it or it is over.
 *  FORK 2026-11-03: `five_hour: null` means no session window is open on that account. Leave it out; a
 *  filled-in 0% read as fresh 5h headroom on the panel.
 *  FORK 2026-12-22: the same for every window: one without a percentage is unknown, and the page draws a
 *  missing window as unknown. One past its reset is no reading either: its share is not the next
 *  window's, and the provider repeats it until somebody uses the account again. */
function windowOf(
  w: { utilization?: unknown; resets_at?: string | null } | null | undefined,
): { utilization: number; resets_at: string | null } | undefined {
  if (
    typeof w?.utilization !== "number" ||
    !Number.isFinite(w.utilization) || // JSON.parse makes Infinity of a number too large for a double
    (isoToMs(w.resets_at) ?? Infinity) <= Date.now()
  ) {
    return undefined;
  }
  return { utilization: w.utilization, resets_at: w.resets_at ?? null };
}

/** Structural mirror of `UsageWindowEntry` in src/infra/usage-snapshot-store.ts. Declared
 *  locally on purpose: the published SDK surface `openclaw/plugin-sdk/fork-usage-metrics`
 *  exports `setUsageSnapshot` but not the type, and an extension must never reach into
 *  `../../src/**` — that path does not exist on a vanilla OpenClaw install. TypeScript still
 *  checks it structurally at the setUsageSnapshot() call, so core-type drift fails the build. */
export type QuotaWindow = { label: string; usedPercent: number; resetAtMs?: number };

/** The non-Anthropic quota payloads. Fetched by the snapshot poller in register(), NOT by the
 *  `budget.usage` RPC — before 2026-08-29 all four lived inside that handler, so a gateway with
 *  no Tinker UI tab connected had ZERO quota data for every provider except Anthropic. */
export type ExtraUsage = {
  xai: XaiQuota | null;
  copilot: Record<string, unknown> | null;
  gemini: GeminiUsageResult | null;
  chatgpt: Record<string, any> | null;
  openaiCosts: { monthSpend: number; dailyBreakdown: { date: string; amount: number }[] } | null;
};

/** What one poll produced: the Anthropic profiles plus everything else. */
type RefreshResult = {
  liveProfiles: Record<string, ClaudeReport>;
  extras: ExtraUsage;
};

const clampPct = (n: unknown): number => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0;
};

/** Rank a Codex/ChatGPT window label shortest-first. Regex rather than a lookup table so a
 *  window the vendor invents later ("3h", "Monthly") still sorts sanely; anything unrecognised
 *  sorts LAST, never first, so it can never masquerade as the binding constraint. */
function codexWindowRank(label: string): number {
  if (/^\d+\s*h/i.test(label)) return 0;
  if (/day/i.test(label)) return 1;
  if (/week/i.test(label)) return 2;
  if (/month/i.test(label)) return 3;
  return 9;
}

/** How full one window of memory/chatgpt-usage.json is, 0-100: by its request counters, else the
 *  file's own `utilization_pct`. Undefined when it has neither (the fetch script then writes null).
 *  FORK 2026-12-22: one rule for the snapshot and the `budget.usage` reply; the reply had its own,
 *  which said 0 % for every window without counters. */
function chatgptUsedPct(
  val:
    | {
        rate_limits?: { limit_requests?: string; remaining_requests?: string };
        utilization_pct?: number | string | null;
      }
    | null
    | undefined,
): number | undefined {
  const limitReq = Number.parseInt(val?.rate_limits?.limit_requests ?? "") || 0;
  const remainReq = Number.parseInt(val?.rate_limits?.remaining_requests ?? "") || 0;
  const used =
    limitReq > 0
      ? ((limitReq - remainReq) / limitReq) * 100
      : Number(val?.utilization_pct ?? Number.NaN);
  return Number.isFinite(used) ? used : undefined;
}

/** FORK 2026-08-29: fold the already-paid-for vendor payloads into the provider-agnostic
 *  `windows` map that UsageSnapshot now carries.
 *
 *  ORDER WITHIN EACH ARRAY IS LOAD-BEARING — shortest window first. A consumer takes the FIRST
 *  exhausted entry as the BINDING window (the deadline it must actually wait for), so appending
 *  in fetch order instead of duration order silently changes routing and nothing fails loudly.
 *
 *  Exported for src/provider-windows.test.ts — the order invariant above has no other guard. */
export function buildProviderWindows(extras: ExtraUsage | null): Record<string, QuotaWindow[]> {
  const out: Record<string, QuotaWindow[]> = {};
  if (!extras) return out;

  // xAI — a single subscription pool; the server names its own period (weekly / monthly).
  if (extras.xai) {
    out.xai = [
      {
        label: extras.xai.period_type || "period",
        usedPercent: clampPct(extras.xai.usage_pct),
        resetAtMs: isoToMs(extras.xai.period_end),
      },
    ];
  }

  // GitHub Copilot — two pools sharing ONE monthly period, so shortest-first is a tie here and
  // the order below exists only for determinism; do not read it as a duration ranking. No reset
  // instant: /copilot_internal/user reports percent_remaining only, and inventing a month
  // boundary would be a guess dressed as data. A pool without a figure is left out: absent is unknown.
  if (extras.copilot) {
    const c = extras.copilot as { premium_used_pct?: number; chat_used_pct?: number };
    const pools = [
      { label: "monthly-chat", used: c.chat_used_pct },
      { label: "monthly-premium", used: c.premium_used_pct },
    ].flatMap(({ label, used }) =>
      typeof used === "number" ? [{ label, usedPercent: clampPct(used) }] : [],
    );
    if (pools.length > 0) {
      out["github-copilot"] = pools;
    }
  }

  // Google / Gemini — the requests-per-day window (tinker-ui calls the same thing "rpd").
  // The RPM window is DELIBERATELY EXCLUDED: it is a rolling 60-second count with no reset
  // instant, so publishing it shortest-first would let a one-minute blip become the "binding"
  // constraint with an unknowable deadline — strictly worse than not knowing.
  if (extras.gemini && extras.gemini.rpd_limit > 0) {
    out.google = [
      {
        label: "daily",
        usedPercent: clampPct((extras.gemini.rpd_used / extras.gemini.rpd_limit) * 100),
      },
    ];
  }

  // OpenAI Codex / ChatGPT — memory/chatgpt-usage.json carries one entry per window
  // (live keys today: "5h", "Weekly"), each with its own resets_at.
  // FORK 2026-12-22: only while the file is young. When the script that writes it had stopped, a week
  // that was full in its last run closed ChatGPT for good.
  // FORK 2026-12-24: young by the router's measure, and read at a time somebody knows. After a failed read the script
  // writes a new time and the status `error` over the windows from before: each poll made a new reading of them, and a
  // week that ran dry looked like one nobody uses.
  const chatgptAge = Date.now() - (isoToMs(extras.chatgpt?.fetchedAt) ?? Number.NaN);
  if (
    extras.chatgpt &&
    extras.chatgpt.api_key_status !== "error" &&
    chatgptAge >= 0 &&
    chatgptAge <= ROUTER_STALE_MS
  ) {
    const models = (extras.chatgpt.models ?? {}) as Record<string, any>;
    const ranked: Array<QuotaWindow & { rank: number }> = [];
    for (const [label, val] of Object.entries(models)) {
      const used = chatgptUsedPct(val);
      if (used === undefined) continue;
      ranked.push({
        label,
        usedPercent: clampPct(used),
        resetAtMs: isoToMs(val?.resets_at),
        rank: codexWindowRank(label),
      });
    }
    ranked.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
    if (ranked.length > 0) {
      out["openai-codex"] = ranked.map(({ rank: _rank, ...w }) => w);
    }
  }

  // NOT a window: fetchOpenAICosts() yields month-to-date DOLLARS with no cap attached, and a
  // window needs a denominator. The cap lives per-model in openclaw.json (`monthlyCapUsd`),
  // which this layer never sees. See the `providers.openai` note in usage-snapshot-store.ts.
  return out;
}

/** Last Anthropic block we published, and WHEN its report was fetched. Retained because the Anthropic
 *  OAuth-usage poll fails independently of the other vendors (dead refresh token, per-token rate
 *  limit) and the published SDK surface exposes only `setUsageSnapshot` — there is no read-back.
 *  Without it, a poll where only xAI answered would wipe the allocator's Anthropic signal.
 *  FORK 2026-12-22: no block when that report had no week, and nothing of it once it is an hour old. */
let lastAnthropic: {
  block?: {
    sevenDayUtilization: number;
    fiveHourUtilization: number;
    sevenDayResetAt?: number;
    fiveHourResetAt?: number;
    accounts: Array<{
      label: string;
      sevenDayUtilization: number;
      fiveHourUtilization: number;
      sevenDayResetAt?: number;
      fiveHourResetAt?: number;
    }>;
  };
  at: number;
  /** Whose report each profile brought, as far as it is known. */
  owners: Record<string, string | undefined>;
} | null = null;

/** FORK 2026-12-24: has the login changed since the last report of it, with none of the new account's read yet? */
const loginChanged = (): boolean =>
  Object.entries(lastAnthropic?.owners ?? {}).some(([label, owner]) => mayBeAnothers(label, owner));

/** FORK 2026-06-18 (bible §5.84a): publish live Anthropic usage into the in-process snapshot bridge
 *  for the burn-down effort allocator (`deriveQuotaPressure` reads it synchronously). v1 simplification:
 *  MAX utilization across profiles + the SOONEST reset (the imminent deadline we must not waste);
 *  per-account aggregation with distinct caps/resets is a documented v2 refinement.
 *
 *  FORK 2026-08-29: also publishes `windows` for xAI / Copilot / Google / Codex, so quota-aware
 *  routing stops being Anthropic-only. `providers.anthropic` is unchanged — both of its readers
 *  (agents/effort-allocator.ts, agents/billing-gate.ts) see exactly what they saw before. */
let publishedAt = 0;
function publishUsageSnapshot(
  liveProfiles: Record<string, ClaudeReport>,
  extras: ExtraUsage | null = null,
): void {
  let maxSeven = 0;
  let maxFive = 0;
  let soonestSeven: number | undefined;
  let soonestFive: number | undefined;
  let any = false;
  let anyFive = false;
  let anyWeek = false;
  let readAt = 0; // of the newest report here, with a week or without; one kept for a login that fails is not read now
  // FORK 2026-06-19 (§5.84b): keep the per-account rows alongside the collapsed
  // MAX/SOONEST so the burn-down allocator can pick the BINDING (max-headroom) account.
  const accounts: Array<{
    label: string;
    sevenDayUtilization: number;
    fiveHourUtilization: number;
    sevenDayResetAt?: number;
    fiveHourResetAt?: number;
  }> = [];
  const owners: Record<string, string | undefined> = {};
  for (const [label, { data, ts, email }] of Object.entries(liveProfiles)) {
    if (!data || mayBeAnothers(label, email)) continue;
    owners[label] = email;
    any = true;
    readAt = Math.max(readAt, ts);
    const five = windowOf(data.five_hour);
    anyFive ||= five !== undefined;
    const f5 = five?.utilization ?? 0; // no session window is open: all of it is there
    maxFive = Math.max(maxFive, f5);
    const fr = isoToMs(five?.resets_at);
    if (fr !== undefined && (soonestFive === undefined || fr < soonestFive)) {
      soonestFive = fr;
    }
    // FORK 2026-12-22: a week nobody read is no week of 0 %.
    const week = windowOf(data.seven_day);
    if (!week) {
      continue;
    }
    anyWeek = true;
    const s7 = week.utilization;
    maxSeven = Math.max(maxSeven, s7);
    const sr = isoToMs(week.resets_at);
    if (sr !== undefined && (soonestSeven === undefined || sr < soonestSeven)) {
      soonestSeven = sr;
    }
    accounts.push({
      label,
      sevenDayUtilization: s7,
      fiveHourUtilization: f5,
      sevenDayResetAt: sr,
      fiveHourResetAt: fr,
    });
  }
  const windows = buildProviderWindows(extras);
  if (any) {
    lastAnthropic = {
      block: anyWeek
        ? {
            sevenDayUtilization: maxSeven,
            fiveHourUtilization: maxFive,
            sevenDayResetAt: soonestSeven,
            fiveHourResetAt: soonestFive,
            accounts,
          }
        : undefined,
      at: readAt,
      owners,
    };
  }
  // FORK 2026-12-24: the block is the account's from before; it went on opening the paid models for the new one.
  const changed = loginChanged();
  if (lastAnthropic && changed) {
    lastAnthropic.block = undefined;
  }
  if (anyFive || anyWeek) {
    // 5-hour before 7-day: shortest first (see UsageSnapshot.windows).
    windows.anthropic = [
      { label: "5-hour", usedPercent: clampPct(maxFive), resetAtMs: soonestFive },
      ...(anyWeek
        ? [{ label: "7-day", usedPercent: clampPct(maxSeven), resetAtMs: soonestSeven }]
        : []),
    ];
  }
  // Nothing arrived at all — keep the last good snapshot rather than zeroing on a transient
  // failure. This is the pre-2026-08-29 guard, now also satisfied by windows-only data.
  // FORK 2026-12-22: for an hour, after which it says nothing of now.
  if (!any && !changed && Object.keys(windows).length === 0) {
    if (Date.now() - publishedAt >= KEPT_REPORT_MAX_AGE_MS) {
      setUsageSnapshot(null);
    } else if (extras) {
      // Still revoke private Grok proof if the poll completed without fresh evidence.
      setUsageSnapshot(undefined);
    }
    return;
  }
  publishedAt = Date.now();

  // 2026-12-21: every Claude seat, not only the live one, so a router can weigh all weeks and resets.
  const vault = readVault();
  const seats = snapshotSeats(vault, Date.now(), CLAUDE_SEAT_MAX_AGE_MS);
  const account = readLiveAccount();
  const keptOfIt =
    account && seats.find((seat) => seat.label === accountLabel(account, vault.accounts));
  // FORK 2026-12-22: the block of a login that died days ago went on setting the effort of every agent.
  const live =
    lastAnthropic && Date.now() - lastAnthropic.at < KEPT_REPORT_MAX_AGE_MS
      ? lastAnthropic.block
      : undefined;
  // The week of the account in use: the seats in reserve alone never speak for Claude. A spent one opened the paid
  // models and sent Auto away while the account in use had all its room.
  const claude = live ?? keptOfIt;
  const quota = extras?.xai;
  const grok = quota && xaiCache?.data === quota ? xaiCache.evidence : undefined;
  setUsageSnapshot(
    {
      // Deliberately the ANTHROPIC fetch time, not now(). billing-gate.ts treats this as "how old
      // is the usage data" and BLOCKS every metered model when it is stale; a poll that refreshed
      // only xAI must never report dead Anthropic auth as fresh. No memo ⇒ 0 ⇒ read as stale ⇒
      // blocks, which is byte-for-byte what happened when the snapshot was null.
      lastSuccessfulFetch: lastAnthropic?.at ?? 0,
      windows,
      windowsUpdatedAt: Date.now(),
      providers: claude
        ? {
            anthropic: {
              sevenDayUtilization: claude.sevenDayUtilization,
              fiveHourUtilization: claude.fiveHourUtilization,
              sevenDayResetAt: claude.sevenDayResetAt,
              fiveHourResetAt: claude.fiveHourResetAt,
              accounts: keptOfIt ? seats : [...(live?.accounts ?? []), ...seats],
            },
          }
        : {},
    },
    grok,
  );
}

/** ─── OpenAI Costs via Admin API ─── */
let openaiCostsCache: {
  data: { monthSpend: number; dailyBreakdown: { date: string; amount: number }[] } | null;
  ts: number;
} | null = null;
const OPENAI_COSTS_CACHE_TTL_MS = 30 * 60_000;

async function fetchOpenAICosts(
  log: (...args: any[]) => void = console.log,
): Promise<{ monthSpend: number; dailyBreakdown: { date: string; amount: number }[] } | null> {
  if (
    openaiCostsCache &&
    openaiCostsCache.data &&
    Date.now() - openaiCostsCache.ts < OPENAI_COSTS_CACHE_TTL_MS
  ) {
    return openaiCostsCache.data;
  }
  const adminKey = process.env.OPENAI_ADMIN_API_KEY;
  if (!adminKey) {
    log("[budget-panel] OPENAI_ADMIN_API_KEY not set, skipping costs fetch");
    return null;
  }
  try {
    // FORK 2026-12-22: the month in UTC, like the day buckets of the answer. Local midnight also
    // counted the last day of the month before on a machine east of UTC.
    const now = new Date();
    const startTime = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
    const url = `https://api.openai.com/v1/organization/costs?start_time=${startTime}&limit=31&bucket_width=1d&group_by=line_item`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${adminKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log(`[budget-panel] OpenAI costs: HTTP ${res.status} ${body.slice(0, 120)}`);
      openaiCostsCache = { data: null, ts: Date.now() };
      return null;
    }
    const data = (await res.json()) as any;
    let monthSpend = 0;
    const dailyBreakdown: { date: string; amount: number }[] = [];
    for (const bucket of data.data || []) {
      // The API states a bucket's start in Unix seconds and nothing else.
      const startMs = Number(bucket.start_time) * 1000;
      const date = Number.isFinite(startMs) ? new Date(startMs).toISOString().slice(0, 10) : "";
      let dayTotal = 0;
      for (const r of bucket.results || []) {
        const amt = r.amount?.value ?? (typeof r.amount === "number" ? r.amount : 0);
        dayTotal += typeof amt === "number" ? amt : parseFloat(amt) || 0;
      }
      monthSpend += dayTotal;
      if (dayTotal > 0) {
        dailyBreakdown.push({ date, amount: dayTotal });
      }
    }
    const result = { monthSpend, dailyBreakdown };
    openaiCostsCache = { data: result, ts: Date.now() };
    log(`[budget-panel] OpenAI costs: $${monthSpend.toFixed(2)} this month`);
    return result;
  } catch (e) {
    log(`[budget-panel] OpenAI costs error: ${e}`);
    openaiCostsCache = { data: null, ts: Date.now() };
    return null;
  }
}
/** ─── Gemini Usage via Google Cloud Monitoring ─── */
import { createSign } from "crypto";

/**
 * Google service-account key used for the Gemini quota query.
 *
 * 2026-09-08: this used to default to `~/.config/gcloud/service-account.json` —
 * gcloud's own credential store, which this plugin was never granted. It is now
 * operator-supplied via `googleServiceAccountFile` in plugin config or the
 * BUDGET_PANEL_GOOGLE_SA_FILE environment variable. With neither set the Gemini
 * quota poll is skipped; nothing is guessed.
 */
let configuredGoogleSaFile: string | null = null;

export function setGoogleServiceAccountFile(file: string | null): void {
  configuredGoogleSaFile = file;
}

export function googleServiceAccountFile(): string | null {
  return configuredGoogleSaFile || process.env.BUDGET_PANEL_GOOGLE_SA_FILE || null;
}

interface GeminiUsageResult {
  rpm_used: number; // requests in last minute
  rpm_limit: number; // RPM limit
  rpd_used: number; // requests today
  rpd_limit: number; // RPD limit
}

let geminiUsageCache: { data: GeminiUsageResult | null; ts: number } | null = null;
const GEMINI_CACHE_TTL_MS = 10 * 60_000;

/** Google access token cache (reused across calls, 1h lifetime). */
let googleTokenCache: { token: string; exp: number } | null = null;

function signJwt(payload: Record<string, any>, privateKey: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${body}`);
  const signature = signer.sign(privateKey, "base64url");
  return `${header}.${body}.${signature}`;
}

async function getGoogleToken(sa: any, log: (...a: any[]) => void): Promise<string | null> {
  if (googleTokenCache && Date.now() < googleTokenCache.exp) {
    return googleTokenCache.token;
  }
  const now = Math.floor(Date.now() / 1000);
  const jwt = signJwt(
    {
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/monitoring.read",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    },
    sa.private_key,
  );
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    log(`[budget-panel] Google token error: ${res.status}`);
    return null;
  }
  const { access_token } = (await res.json()) as any;
  googleTokenCache = { token: access_token, exp: Date.now() + 3500_000 };
  return access_token;
}

async function queryRequestCount(
  token: string,
  projectId: string,
  hoursBack: number,
): Promise<number> {
  const end = new Date();
  const start = new Date(end.getTime() - hoursBack * 3600_000);
  const filter = encodeURIComponent(
    'metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.labels.service="generativelanguage.googleapis.com"',
  );
  const url =
    `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries` +
    `?filter=${filter}` +
    `&interval.startTime=${start.toISOString().replace(/\.\d+Z$/, "Z")}` +
    `&interval.endTime=${end.toISOString().replace(/\.\d+Z$/, "Z")}` +
    `&aggregation.alignmentPeriod=${hoursBack * 3600}s` +
    `&aggregation.perSeriesAligner=ALIGN_SUM`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  // Never 0 here: "nothing used" would be published as free headroom. The caller logs this,
  // publishes no Gemini window and asks again on the next poll.
  if (!res.ok) {
    throw new Error(`Google monitoring answered HTTP ${res.status}`);
  }
  const data = (await res.json()) as any;
  let total = 0;
  for (const ts of data.timeSeries || []) {
    for (const p of ts.points || []) {
      total += parseInt(p.value?.int64Value ?? "0") || 0;
    }
  }
  return total;
}

async function fetchGeminiUsage(
  log: (...args: any[]) => void = console.log,
): Promise<GeminiUsageResult | null> {
  if (
    geminiUsageCache &&
    geminiUsageCache.data &&
    Date.now() - geminiUsageCache.ts < GEMINI_CACHE_TTL_MS
  ) {
    return geminiUsageCache.data;
  }

  const saPath = googleServiceAccountFile();
  if (!saPath) {
    log(
      "[budget-panel] no Google service account configured (googleServiceAccountFile / BUDGET_PANEL_GOOGLE_SA_FILE) — skipping Gemini quota",
    );
    return null;
  }
  let sa: any;
  try {
    sa = JSON.parse(readFileSync(saPath, "utf-8"));
  } catch {
    log(`[budget-panel] Google service account not readable at ${saPath}`);
    return null;
  }

  try {
    const token = await getGoogleToken(sa, log);
    if (!token) {
      return null;
    }

    // Query RPM window (1 min) and RPD window (24h) in parallel
    const [rpm_used, rpd_used] = await Promise.all([
      queryRequestCount(token, sa.project_id, 1 / 60), // 1 minute
      queryRequestCount(token, sa.project_id, 24), // 24 hours
    ]);

    // Read limits from gemini-usage.json (use highest-traffic model's limits)
    let rpm_limit = 0,
      rpd_limit = 0;
    try {
      const gf = JSON.parse(
        readFileSync(`${process.env.HOME}/.openclaw/workspace/memory/gemini-usage.json`, "utf-8"),
      );
      for (const val of Object.values(gf.models || {}) as any[]) {
        const rl = val?.rate_limits || {};
        if ((rl.rpd ?? 0) > rpd_limit) {
          rpd_limit = rl.rpd;
          rpm_limit = rl.rpm ?? 0;
        }
      }
    } catch (e) {
      log(`[budget-panel] gemini-usage.json unreadable: ${e}`);
    }

    const result: GeminiUsageResult = { rpm_used, rpm_limit, rpd_used, rpd_limit };
    log(`[budget-panel] Gemini: ${rpm_used}/${rpm_limit} RPM, ${rpd_used}/${rpd_limit} RPD`);
    geminiUsageCache = { data: result, ts: Date.now() };
    return result;
  } catch (e) {
    log(`[budget-panel] Gemini usage error: ${e}`);
    return null;
  }
}

import { BudgetTracker, type UsageReply } from "./src/tracker.js";

// ─── GitHub Copilot quota (2026-07-30) ───
// api.github.com/copilot_internal/user returns premium_interactions + chat
// percent_remaining. Paid individual plans bill in AI credits (1 credit=$0.01):
//   Pro $10 → 1,500 credits · Pro+ $39 → 7,000 · Max $100 → 20,000.
// Free limited: Premium often empty; frontier models (gpt-5.5 etc.) policy-disabled.
const COPILOT_CACHE_TTL_MS = 10 * 60_000;
/** `account`: a hash of the login that asked, so a changed login never gets the last one's quota. */
let copilotCache: { account: string; data: Record<string, unknown> | null; ts: number } | null =
  null;

// Plan → included AI credits (GitHub docs 2026-07-30). Free has no credit pool.
const COPILOT_PLAN_CREDITS: Record<string, { price: number; credits: number; label: string }> = {
  free: { price: 0, credits: 0, label: "Free / free_limited" },
  free_limited_copilot: { price: 0, credits: 0, label: "Free limited" },
  individual: { price: 10, credits: 1500, label: "Pro (individual)" },
  pro: { price: 10, credits: 1500, label: "Pro" },
  pro_plus: { price: 39, credits: 7000, label: "Pro+" },
  "pro+": { price: 39, credits: 7000, label: "Pro+" },
  max: { price: 100, credits: 20000, label: "Max" },
  business: { price: 19, credits: 0, label: "Business (pooled)" },
  enterprise: { price: 39, credits: 0, label: "Enterprise (pooled)" },
};

type CopilotUser = {
  copilot_plan?: string;
  access_type_sku?: string;
  quota_snapshots?: {
    premium_interactions?: { percent_remaining?: number | null };
    chat?: { percent_remaining?: number | null };
  };
};

/**
 * The account's Copilot quota as the page and the usage snapshot read it. FORK 2026-12-22: a free or limited plan answers
 * `percent_remaining: null`, or nothing. That pool is left out: as 0 % used it read as a full quota, to a person and to the
 * router.
 */
export function copilotQuotaOf(data: CopilotUser): Record<string, unknown> {
  const planRaw = (data.copilot_plan || data.access_type_sku || "").toLowerCase();
  const planInfo =
    COPILOT_PLAN_CREDITS[planRaw] ||
    (planRaw.includes("free")
      ? COPILOT_PLAN_CREDITS.free_limited_copilot
      : planRaw.includes("pro+") || planRaw.includes("pro_plus")
        ? COPILOT_PLAN_CREDITS.pro_plus
        : planRaw.includes("max")
          ? COPILOT_PLAN_CREDITS.max
          : planRaw.includes("pro") || planRaw.includes("individual")
            ? COPILOT_PLAN_CREDITS.pro
            : undefined);
  // FORK 2026-12-22: null when GitHub sends no figure for a pool; 0 read as a pool with all its room.
  const usedOf = (remaining: number | null | undefined): number | null =>
    typeof remaining === "number" ? clampPct(100 - remaining) : null;
  const premium = usedOf(data.quota_snapshots?.premium_interactions?.percent_remaining);
  const chat = usedOf(data.quota_snapshots?.chat?.percent_remaining);
  return {
    premium_used_pct: premium,
    chat_used_pct: chat,
    plan: planInfo?.label || data.copilot_plan || data.access_type_sku || "unknown",
    plan_raw: planRaw,
    plan_price_usd: planInfo?.price ?? null,
    monthly_ai_credits: planInfo?.credits ?? null,
    fetchedAt: new Date().toISOString(),
    note:
      (planInfo?.credits ?? 0) > 0
        ? `Included ≈ ${planInfo!.credits} AI credits/mo (1 credit = $0.01). GPT-5.5 burns credits at $5 in / $30 out per Mtok.`
        : "Free/limited: frontier models (gpt-5.5, Sol, Opus 5…) policy-disabled until Pro+",
  };
}

async function fetchCopilotQuota(
  githubToken: string | null,
  log: (...a: any[]) => void,
): Promise<Record<string, unknown> | null> {
  if (!githubToken) {
    return null;
  }
  const account = createHash("sha256").update(githubToken).digest("hex");
  if (copilotCache?.account === account && Date.now() - copilotCache.ts < COPILOT_CACHE_TTL_MS) {
    return copilotCache.data;
  }
  try {
    const res = await fetch("https://api.github.com/copilot_internal/user", {
      headers: {
        Authorization: `token ${githubToken}`,
        "Editor-Version": "vscode/1.98.0",
        "User-Agent": "GitHubCopilotChat/0.26.7",
        "X-Github-Api-Version": "2025-04-01",
        Accept: "application/json",
      },
      // FORK 2026-09-03: the token budget panel did not load correctly.
      // This fetch carried NO timeout, and node's fetch has no default one — a socket that
      // opens and never answers hangs for ever. It runs inside refreshUsageSnapshot()'s
      // shared in-flight promise, so hanging here wedged that promise permanently: every
      // later `budget.usage` awaited a promise that could no longer settle, the UI's
      // budgetUsageData stayed null, and getModelUsage() returned null at its top gate for
      // EVERY model — which is why all the usage bars vanished at once while the model rows
      // (which have a localStorage snapshot) kept rendering. Observed live: the recurring
      // "Copilot: Premium 100%" log line and the last `budget.usage` response stop on the
      // very same poll (2026-09-02 21:14:47) and neither returns for hours.
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      log(`[budget-panel] Copilot usage HTTP ${res.status}`);
      copilotCache = { account, data: null, ts: Date.now() };
      return null;
    }
    const out = copilotQuotaOf((await res.json()) as CopilotUser);
    copilotCache = { account, data: out, ts: Date.now() };
    return out;
  } catch (e) {
    log(`[budget-panel] Copilot usage fetch failed: ${e}`);
    copilotCache = { account, data: null, ts: Date.now() };
    return null;
  }
}

// ─── xAI quota (2026-07-27: find a source for xAI quota info) ───
// SUPERSEDED 2026-07-30. The original implementation read the quota off
// `x-ratelimit-*` response headers from a 1-token probe. Those headers are a
// STATIC CEILING, not a counter: measured over five consecutive calls they sat at
// 53,000,000/53,000,000 and never moved, so the bar could only ever render 0%.
// It also cost a real chat call every 30 minutes to learn nothing.
//
// The real source is the subscription's own ledger, which the SuperGrok oauth
// token can read for free:
//
//   GET https://cli-chat-proxy.grok.com/v1/billing?format=credits
//
// `?format=credits` is load-bearing. Without it the server replies in a shape its
// own client marks deprecated — a monthly dollar budget that is vestigial for
// unified-billing accounts and reported 33% where the binding weekly pool was at
// 78%. xAI open-sourced that client (github.com/xai-org/grok-build, crate
// `xai-grok-pager`); `credit_balance_from_config` in `app/effects/helpers.rs` is
// the reference for the precedence used here — server percentage over anything
// derived, `currentPeriod.end` over `billingPeriodEnd`.
//
// Cheap now (no tokens spent), so the cache exists only to avoid hammering; the
// upstream figure itself lags 30-60s behind a call, so finer polling buys nothing.
const XAI_CACHE_TTL_MS = 5 * 60_000;

type XaiQuota = {
  usage_pct: number;
  period_type?: string;
  period_start?: string;
  period_end?: string;
  products?: { product: string; usage_pct: number }[];
  on_demand_cap_cents?: number;
  on_demand_used_cents?: number;
  fetchedAt: string;
};

let xaiCache: {
  account: string;
  data: XaiQuota | null;
  evidence?: NonNullable<Parameters<typeof setUsageSnapshot>[1]>;
  ts: number;
} | null = null;

async function fetchXaiQuota(
  apiKey: string | null,
  log: (...a: any[]) => void,
): Promise<XaiQuota | null> {
  if (!apiKey) {
    return null;
  }
  const account = createHash("sha256").update(apiKey).digest("hex");
  if (xaiCache?.account === account && Date.now() - xaiCache.ts < XAI_CACHE_TTL_MS) {
    return xaiCache.data;
  }
  try {
    // The proxy version-gates its clients: without the Grok-CLI identity headers
    // it answers HTTP 426 no matter how valid the token is.
    const res = await fetch("https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "grok-pager/0.2.116 grok-shell/0.2.116 (linux; x86_64)",
        "x-grok-client-identifier": "grok-pager",
        "x-grok-client-version": "0.2.116",
      },
      redirect: "error",
      // FORK 2026-09-03: the second of the two unbounded fetches in this file (see the
      // Copilot one above for the full failure story). Same leg, same shared promise, same
      // consequence — an unbounded fetch here takes every usage bar in the UI down with it.
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      log(`[budget-panel] xAI billing: HTTP ${res.status}; skipping`);
      xaiCache = { account, data: null, ts: Date.now() };
      return null;
    }
    const cfg = ((await res.json()) as { config?: Record<string, any> })?.config;
    // Prefer the server's own percentage; fall back to the deprecated dollar
    // fields only when an older server omits it.
    const limitCents = Number(cfg?.monthlyLimit?.val ?? 0);
    const usedCents = Number(cfg?.used?.val ?? 0);
    const fetchedAtMs = Date.now();
    const creditsPct = grokCreditsUsagePercent(cfg, fetchedAtMs);
    const pct = creditsPct ?? (limitCents > 0 ? (usedCents / limitCents) * 100 : null);
    if (pct == null || !Number.isFinite(pct)) {
      log("[budget-panel] xAI billing: no usage percentage in response; skipping");
      xaiCache = { account, data: null, ts: Date.now() };
      return null;
    }
    const rawCap: unknown = cfg?.onDemandCap?.val;
    const cap = typeof rawCap === "number" && Number.isFinite(rawCap) ? rawCap : undefined;
    const data: XaiQuota = {
      usage_pct: Math.min(100, Math.max(0, pct)),
      period_type: String(cfg?.currentPeriod?.type ?? "")
        .replace(/^USAGE_PERIOD_TYPE_/, "")
        .toLowerCase(),
      period_start: cfg?.currentPeriod?.start ?? cfg?.billingPeriodStart,
      period_end: cfg?.currentPeriod?.end ?? cfg?.billingPeriodEnd,
      products: Array.isArray(cfg?.productUsage)
        ? cfg.productUsage.map((p: any) => ({
            product: String(p?.product ?? "?"),
            usage_pct: Number(p?.usagePercent ?? 0),
          }))
        : [],
      on_demand_cap_cents: cap,
      on_demand_used_cents: Number(cfg?.onDemandUsed?.val ?? 0),
      fetchedAt: new Date(fetchedAtMs).toISOString(),
    };
    xaiCache = {
      account,
      data,
      ts: fetchedAtMs,
      // UI fallback percentages are not attestation. Only accept the credits ledger.
      evidence:
        creditsPct !== undefined
          ? {
              route: "grok-cli",
              account,
              fetchedAtMs,
              windows: [{ usedPercent: pct, resetAtMs: isoToMs(cfg?.currentPeriod?.end) }],
              overageDisabled: cap === 0,
            }
          : undefined,
    };
    return data;
  } catch (e) {
    log(`[budget-panel] xAI quota fetch failed: ${e}`);
    xaiCache = { account, data: null, ts: Date.now() };
    return null;
  }
}

/** FORK 2026-08-29: gather every non-Anthropic quota payload in one place.
 *
 *  These fetches used to live inside the `budget.usage` RPC handler, so they only ran while a
 *  Tinker UI tab was connected: a headless gateway had ZERO quota data for xAI, Copilot, Codex
 *  and Gemini, and "quota-aware" routing quietly changed behaviour depending on whether a
 *  browser was open. The snapshot poller owns them now.
 *
 *  Every fetcher below is cache-backed (5-30 min TTL), so the RPC calling this on top of the
 *  10-minute timer costs no extra upstream requests. Each leg is independently fault-isolated:
 *  one dead credential must not blank the other three. */
async function collectExtraUsage(
  log: (...a: any[]) => void,
  readChatgptUsage: () => Record<string, any> | null,
): Promise<ExtraUsage> {
  const settle = async <T>(work: () => Promise<T | null>): Promise<T | null> => {
    try {
      return await work();
    } catch (e) {
      log(`[budget-panel] extra-usage leg failed: ${e}`);
      return null;
    }
  };
  const [gemini, openaiCosts, xai, copilot] = await Promise.all([
    settle(() => fetchGeminiUsage(log)),
    settle(() => fetchOpenAICosts(log)),
    settle(async () => await fetchXaiQuota(await resolveToken("xai:default", log), log)),
    settle(async () => {
      return await fetchCopilotQuota(await resolveToken("github-copilot:github", log), log);
    }),
  ]);
  let chatgpt: Record<string, any> | null = null;
  try {
    chatgpt = readChatgptUsage();
  } catch (e) {
    log(`[budget-panel] chatgpt-usage.json read failed: ${e}`);
  }
  return { xai, copilot, gemini, chatgpt, openaiCosts };
}

/**
 * Shape the config.models response: model routing plus NON-SECRET auth-profile metadata.
 * Profiles are reduced to {provider, mode, label}; anything else on a profile entry (for example
 * a credential file path) is dropped.
 */
export function projectModelConfig(cfg: Record<string, unknown>): {
  primary: string;
  fallbacks: string[];
  models: Record<string, any>;
  authProfiles: Record<string, { provider?: string; mode?: string; label?: string }>;
  authOrder: Record<string, string[]>;
} {
  const agentDefaults = (cfg.agents as any)?.defaults || {};
  const modelCfg = agentDefaults.model || {};
  const primary: string = typeof modelCfg === "string" ? modelCfg : modelCfg.primary || "";
  const fallbacks: string[] = modelCfg.fallbacks || [];
  const models: Record<string, any> = agentDefaults.models || {};
  const authCfg = (cfg as any).auth || {};
  const authProfiles: Record<string, { provider?: string; mode?: string; label?: string }> = {};
  for (const [id, raw] of Object.entries((authCfg.profiles || {}) as Record<string, any>)) {
    const out: { provider?: string; mode?: string; label?: string } = {};
    if (typeof raw?.provider === "string") out.provider = raw.provider;
    if (typeof raw?.mode === "string") out.mode = raw.mode;
    if (typeof raw?.label === "string") out.label = raw.label;
    authProfiles[id] = out;
  }
  const authOrder: Record<string, string[]> = authCfg.order || {};
  return { primary, fallbacks, models, authProfiles, authOrder };
}

export default function register(api: OpenClawPluginApi) {
  const homeDir = process.env.HOME || "/tmp";
  const workspaceDir =
    (api.config as any)?.agents?.defaults?.workspace || `${homeDir}/.openclaw/workspace`;
  const tracker = new BudgetTracker(workspaceDir);

  // Paths to usage JSON files (hardcoded for reliability)
  const usageFiles = {
    claude: `${homeDir}/.openclaw/workspace/memory/claude-usage.json`,
    gemini: `${homeDir}/.openclaw/workspace/memory/gemini-usage.json`,
    manus: `${homeDir}/.openclaw/workspace/memory/manus-usage.json`,
    chatgpt: `${homeDir}/.openclaw/workspace/memory/chatgpt-usage.json`,
  };

  const log = api.log?.info ?? console.log;
  log(`[budget-panel] Using files: ${JSON.stringify(usageFiles)}`);

  // Plugin config is read HERE, before the boot prime below, because the prime
  // starts fetching immediately and must already know which profiles to poll
  // and where (if anywhere) the operator's Google key lives.
  const config = api.config as Record<string, unknown>;
  // Access-only clones use the pushed OAuth login directly. Read quota with that
  // same credential and invalidate the evidence as soon as the token changes.
  const codexEndpoint = "https://chatgpt.com/backend-api/codex";
  const codexCredential = () => {
    const provider = api.config.models?.providers?.["openai-codex"];
    if (
      provider?.baseUrl !== codexEndpoint ||
      provider.api !== "openai-codex-responses" ||
      provider.apiKey ||
      provider.headers ||
      provider.models.some((model) => model.headers || (model.api && model.api !== provider.api)) ||
      api.config.agents?.list?.length
    ) {
      return;
    }
    const profiles = Object.entries(ensureAuthProfileStore().profiles).filter(
      ([, profile]) => profile.provider === "openai-codex",
    );
    if (profiles.length !== 1) return;
    const [id, profile] = profiles[0];
    const order = api.config.auth?.order?.["openai-codex"];
    if (order && (order.length !== 1 || order[0] !== id)) return;
    if (
      profile.type !== "oauth" ||
      profile.refresh ||
      !profile.access ||
      !profile.accountId ||
      !(profile.expires > Date.now())
    ) {
      return;
    }
    const account = createHash("sha256")
      .update(profile.accountId)
      .update("\\0")
      .update(profile.access)
      .digest("hex");
    return { access: profile.access, accountId: profile.accountId, account };
  };
  let codexEvidence: ReturnType<typeof codexSubscriptionEvidence>;
  async function refreshCodexEvidence() {
    try {
      const credential = codexCredential();
      if (!credential) return;
      const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
        headers: {
          Authorization: `Bearer ${credential.access}`,
          "ChatGPT-Account-Id": credential.accountId,
          "User-Agent": "CodexBar",
          Accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      codexEvidence = response.ok
        ? codexSubscriptionEvidence(await response.json(), credential.account, Date.now())
        : undefined;
      if (!response.ok) log(`[budget-panel] Codex quota HTTP ${response.status}`);
    } catch {
      codexEvidence = undefined;
      log("[budget-panel] Codex subscription quota read failed");
    }
  }
  setBillingSeatReader("openai-codex", (endpoint) => {
    if (endpoint !== codexEndpoint || !codexEvidence) return;
    const credential = codexCredential();
    if (credential?.account !== codexEvidence.account) return;
    return {
      route: { provider: "openai-codex", endpoint, auth: "oauth", account: credential.account },
      evidence: codexEvidence,
    };
  });

  setBillingSeatReader("xai", (endpoint) => {
    const provider = api.config.models?.providers?.xai;
    if (!endpoint || endpoint !== provider?.baseUrl || provider.apiKey || process.env.XAI_API_KEY)
      return;
    const order = api.config.auth?.order?.xai;
    if (order?.length !== 1 || order[0] !== "xai:default") return;
    const store = ensureAuthProfileStore();
    const credential = store.profiles[order[0]];
    const token =
      credential?.type === "oauth"
        ? credential.access
        : credential?.type === "token"
          ? credential.token
          : credential?.type === "api_key"
            ? credential.key
            : undefined;
    if (
      !credential ||
      !token ||
      (credential.type !== "api_key" &&
        credential.expires != null &&
        credential.expires <= Date.now())
    )
      return;
    const account = createHash("sha256").update(token).digest("hex");
    const evidence = xaiCache?.evidence;
    if (
      !evidence ||
      evidence.account !== account ||
      getGrokSeatAvailability(token) === "unverified"
    )
      return;
    return { route: { provider: "xai", endpoint, auth: "grok-login", account }, evidence };
  });
  setBillingSeatReader("claude-code", (endpoint) => {
    if (
      (endpoint && endpoint !== "local://claude-cli") ||
      api.config.agents?.defaults?.cliBackends?.["claude-code"] ||
      process.env.CLAUDE_CONFIG_DIR ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.ANTHROPIC_AUTH_TOKEN ||
      process.env.ANTHROPIC_BASE_URL
    )
      return;
    const cached = usageCache["claude-cli"];
    const account = readLiveAccount();
    if (!account) return;
    const data = cached?.verifiedEmail === account ? cached.data : undefined;
    const now = Date.now();
    // With an LLM vault client this is the vault's live health row of the live seat (O4, with its
    // reset times and extra-usage flag); without one, the keeper's readings.json.
    const reading = readKeeperReading(account);
    const vault = vaultSeatEvidence(reading, account, now, CLAUDE_SEAT_MAX_AGE_MS);
    const approved = claudeExtraUsageApproved(account, resolveStateDir());
    const report =
      data && cached && now - cached.ts < CLAUDE_SEAT_MAX_AGE_MS
        ? {
            route: "claude-cli" as const,
            account,
            fetchedAtMs: cached.ts,
            overageDisabled: data.extra_usage?.is_enabled === false,
            windows: claudeSeatWindows(data, isoToMs),
            extraUsage: approved ? claudeReportExtraUsage(data.extra_usage) : undefined,
          }
        : undefined;
    const evidence = claudeSeatEvidence({ report, vault, reading, approved });
    if (!evidence) {
      return;
    }
    return { route: { provider: "claude-code", auth: "cli-login", account }, evidence };
  });
  // 0.1.2: read the plugin's own config block (plugins.entries.<id>.config) as the loader hands
  // it over. The old lookup, config.plugins["tinkerclaw-budget-panel"], never matched the real
  // config shape, so budgets, anthropicProfiles and googleServiceAccountFile were all ignored.
  const pluginConfig = api.pluginConfig as Record<string, unknown> | undefined;

  const profileIds = pluginConfig?.anthropicProfiles;
  setAnthropicProfiles(
    Array.isArray(profileIds) ? profileIds.filter((x): x is string => typeof x === "string") : null,
  );
  const saFile = pluginConfig?.googleServiceAccountFile;
  setGoogleServiceAccountFile(typeof saFile === "string" && saFile ? saFile : null);

  // Helper to safely read JSON files
  function readUsageFile(path: string): Record<string, unknown> | null {
    try {
      if (!existsSync(path)) {
        log(`[budget-panel] usage file missing: ${path}`);
        return null;
      }
      return JSON.parse(readFileSync(path, "utf-8"));
    } catch (e) {
      log(`[budget-panel] usage file unreadable ${path}: ${e}`);
      return null;
    }
  }

  // FORK 2026-06-18 (bible §5.84a) · WIDENED 2026-08-29: keep the quota signal fresh with NO
  // Tinker UI open. Anthropic was already polled here; the xAI / Copilot / Codex / Gemini reads
  // have MOVED here out of the `budget.usage` RPC handler, where they only ran while a browser
  // tab was connected — so a headless gateway had zero non-Anthropic quota data and any
  // quota-aware routing silently degraded to Anthropic-only. The RPC renders what this wrote.
  //
  // POSITION IS LOAD-BEARING: the prime call below runs synchronously, so this block must sit
  // AFTER `log`, `usageFiles` and `readUsageFile` are initialised. Hoisted back up next to the
  // other setup, the boot prime dies in the temporal dead zone.
  const readChatgptFile = () => readUsageFile(usageFiles.chatgpt) as Record<string, any> | null;
  let lastRefresh: RefreshResult | null = null;
  let refreshInFlight: Promise<RefreshResult | null> | null = null;
  // The fetches of one poll. They may outlive the refresh that started them: whatever they bring
  // home is published when it lands, and until then the next refresh joins them. A read somebody
  // asks for (`force`) does not: the poll under way may still have the login from before.
  let poll: { work: Promise<void>; startedAt: number } | null = null;
  let lastPublishedSince = 0; // when the poll began whose result was published last
  const joinPoll = (force: boolean): Promise<void> => {
    if (poll && !force && Date.now() - poll.startedAt < SNAPSHOT_POLL_ABANDON_MS) {
      return poll.work;
    }
    const started = { work: Promise.resolve(), startedAt: Date.now() };
    started.work = Promise.all([
      fetchAllClaudeUsage(log, force),
      collectExtraUsage(log, readChatgptFile),
      refreshCodexEvidence(),
      refreshVaultHealth(),
    ])
      .then(([liveProfiles, extras]) => {
        if (started.startedAt < lastPublishedSince) {
          return; // given up, and a newer poll has given its result by now
        }
        lastPublishedSince = started.startedAt;
        publishUsageSnapshot(liveProfiles, extras);
        lastRefresh = { liveProfiles, extras };
      })
      // best-effort — the allocator falls back to task-weighted when the snapshot is absent
      .catch((e) => log(`[budget-panel] usage snapshot refresh failed: ${e}`))
      .finally(() => {
        if (poll === started) {
          poll = null;
        }
      });
    poll = started;
    return started.work;
  };
  const refreshUsageSnapshot = (force = false): Promise<RefreshResult | null> => {
    // Collapse overlapping refreshes (a timer tick landing on top of an RPC) onto one poll.
    if (refreshInFlight) return refreshInFlight;
    const run = (async (): Promise<RefreshResult | null> => {
      // FORK 2026-09-03: the token budget panel did not load correctly.
      //
      // THE SHARED PROMISE MUST ALWAYS SETTLE. `refreshInFlight` is the memo every caller
      // waits on, and it is cleared only in the `finally` below — i.e. only when this async
      // body settles. On 2026-09-02 an unbounded Copilot/xAI fetch (both now carry
      // FETCH_TIMEOUT_MS) never returned, so this body never settled, `refreshInFlight` was
      // never cleared, and from 21:14:47 onward EVERY `budget.usage` awaited a promise that
      // could not complete: 9+ requests outstanding, no response and no error, until the
      // gateway was restarted. Downstream, the UI's budgetUsageData stayed null and
      // getModelUsage() returned null at its top gate for every model, so all the usage bars
      // disappeared at once — while the model rows kept rendering from their localStorage
      // snapshot, which is exactly what made it look like "the models load but the bars
      // don't" rather than like a dead socket.
      //
      // The per-fetch timeouts fix the two legs we know about. This deadline fixes the CLASS:
      // whatever is added below, this promise settles and clears itself, so the worst a new
      // unbounded call can cost is one slow poll — never a permanently dead panel.
      // The timer is unref'd the same way usageSnapshotTimer is below, so a pending deadline
      // can never hold the process open on shutdown.
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
      const deadline = new Promise<"timeout">((resolve) => {
        deadlineTimer = setTimeout(() => resolve("timeout"), SNAPSHOT_REFRESH_TIMEOUT_MS);
        if (deadlineTimer && typeof deadlineTimer.unref === "function") {
          deadlineTimer.unref();
        }
      });
      try {
        if ((await Promise.race([joinPoll(force), deadline])) === "timeout") {
          // Deliberately NOT fatal, and deliberately does not poison `lastRefresh`: the
          // stranded work publishes when it lands (joinPoll). Serving the previous snapshot
          // beats serving nothing — a stale bar is readable, a missing bar is not.
          setUsageSnapshot(undefined);
          log(
            `[budget-panel] usage snapshot refresh exceeded ${SNAPSHOT_REFRESH_TIMEOUT_MS}ms — serving last known snapshot`,
          );
        }
      } finally {
        // Clear the deadline when the work wins the race, so a completed refresh leaves no
        // pending timer behind (unref'd already, but a 10-minute poll would still accumulate
        // one per cycle over a long-lived gateway).
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
        }
        refreshInFlight = null;
      }
      return lastRefresh;
    })();
    refreshInFlight = run;
    return run;
  };
  // FORK 2026-12-22: the poll behind `forceRefresh`. One that already runs may have read the old
  // login, so wait for it (it always settles, see above) and read again. Callers that wait
  // together share that read.
  let nextForcedRefresh: Promise<RefreshResult | null> | null = null;
  const forceUsageRefresh = (): Promise<RefreshResult | null> => {
    const read = () => {
      nextForcedRefresh = null;
      return refreshUsageSnapshot(true);
    };
    return (nextForcedRefresh ??= Promise.resolve(refreshInFlight).then(read, read));
  };
  refetchAfterSwitch = () => void refreshUsageSnapshot();
  void refreshUsageSnapshot(); // prime on boot
  const usageSnapshotTimer = setInterval(() => void refreshUsageSnapshot(), POLL_MS);
  if (typeof usageSnapshotTimer.unref === "function") usageSnapshotTimer.unref();

  // Load budgets from config (config/pluginConfig resolved above, before the prime).
  if (pluginConfig?.claudeBudget) {
    tracker.setProviderBudget("claude", Number(pluginConfig.claudeBudget));
  }
  if (pluginConfig?.manusBudget) {
    tracker.setProviderBudget("manus", Number(pluginConfig.manusBudget));
  }
  if (pluginConfig?.geminiBudget) {
    tracker.setProviderBudget("gemini", Number(pluginConfig.geminiBudget));
  }

  // Helper to fetch Claude usage from OpenClaw's cost tracking
  async function refreshClaudeUsage(client: any) {
    try {
      // Get current month dates
      const now = new Date();
      const startDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
      const endDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

      // Call the usage.cost method internally
      const result = await new Promise<any>((resolve, reject) => {
        if (client?.request) {
          client.request("usage.cost", { startDate, endDate }).then(resolve).catch(reject);
        } else {
          reject(new Error("No client"));
        }
      });

      if (result?.totals?.totalCost !== undefined) {
        tracker.updateUsage("claude", result.totals.totalCost);
      }
    } catch (e) {
      // Silently fail - will show cached/default value
    }
  }

  // `poll`: also start a new read of the providers. The gateway method does, off its response path.
  const answerUsage = async (
    {
      params,
      respond,
    }: Pick<
      Parameters<Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>[0],
      "params" | "respond"
    >,
    poll: boolean,
  ) => {
    const startedAt = Date.now();
    try {
      // Allow callers to read past the Claude usage cache (e.g. after re-auth)
      const force = Boolean((params as Record<string, unknown> | undefined)?.forceRefresh);
      const claudeFileData = readUsageFile(usageFiles.claude) as any;
      const manusData = readUsageFile(usageFiles.manus) as any;
      // (`geminiData` used to be read here from usageFiles.gemini and was never referenced —
      //  verified zero uses 2026-08-29 — so the disk read is gone with it.)

      // FORK 2026-08-29: the poller owns every fetch now (see refreshUsageSnapshot). This RENDERS
      // what the snapshot was built from instead of fetching a second, private copy here. That is
      // the fix for "non-Anthropic quota only exists while a browser is open": both paths read
      // one poll.
      //
      // FORK 2026-09-03: the budget graphs did not show — but it used to `await` that
      // refresh, which put a live multi-provider network fan-out ON THE RPC'S RESPONSE PATH. The
      // browser gives every RPC 60s (REQ_TIMEOUT_MS); a refresh routinely takes longer, so
      // `budget.usage` rejected, `budgetUsageData` stayed null, and every consumer of it — the
      // per-model quota gauges, util7d, the weekly-reset countdown — rendered empty while the
      // rest of the panel (fed by the fast `budget.status`) drew fine. Exactly the "graphs are
      // missing but the panel is there" shape.
      //
      // A cached snapshot is ALWAYS the right thing to answer with: the poller refreshes it every
      // 10 minutes and quota windows move on the hour, so a snapshot minutes old is materially
      // identical to one fetched now — and it is unconditionally better than the nothing a
      // timeout returns. So: serve what we have, and keep the refresh warm off the response path.
      // Only a genuine cold start (no snapshot ever published) waits, and even then under a
      // deadline well inside the browser's budget, so this handler can no longer hang.
      //
      // MERGE NOTE 2026-09-03 — this and SNAPSHOT_REFRESH_TIMEOUT_MS above are complementary, not
      // redundant: that one bounds the POLL (the shared promise always settles), this one bounds
      // how long a REQUEST is willing to wait for a poll it does not need. Together the steady
      // state costs one cache read and the cold start is capped twice over.
      //
      // FORK 2026-12-22: a call with `forceRefresh` waits as well, under the same deadline, and
      // answers what that read found; past the deadline it answers the last snapshot like the rest.
      // It used to answer the snapshot from before the read it had just asked for.
      if (lastRefresh && !force && poll) {
        // Already collapsed by refreshInFlight when a poll is in progress — never a second fetch.
        void refreshUsageSnapshot();
      }
      const refreshed =
        (force ? null : lastRefresh) ??
        (await Promise.race([
          force ? forceUsageRefresh() : refreshUsageSnapshot(),
          new Promise<RefreshResult | null>((r) => {
            // unref: losing this race must not keep the gateway's event loop alive.
            const t = setTimeout(() => r(null), COLD_START_WAIT_MS);
            if (typeof t.unref === "function") t.unref();
          }),
        ])) ??
        lastRefresh;
      // FORK 2026-12-24: without a report from before a change of login, up to the next poll.
      const liveProfiles = Object.fromEntries(
        Object.entries(refreshed?.liveProfiles ?? {}).filter(
          ([label, { email }]) => !mayBeAnothers(label, email),
        ),
      );
      const geminiLive = refreshed?.extras.gemini ?? null;
      // Fall back to a direct read if the very first poll threw: the file is local and free, and
      // rendering nothing here would be a regression against the pre-2026-08-29 handler.
      const chatgptData = refreshed?.extras.chatgpt ?? readChatgptFile();

      function buildClaudeProfile(report: ClaudeReport | undefined) {
        const live = report?.data;
        if (!live) {
          return null;
        }
        return {
          mode: "subscription",
          plan: "max",
          fetchedAt: new Date(report.ts).toISOString(),
          limits: reportLimits(live),
        };
      }

      // Per-profile usage (keyed by "cli-sv", "cli-gm")
      const claudeProfiles: Record<string, any> = {};
      for (const [profile, report] of Object.entries(liveProfiles)) {
        const built = buildClaudeProfile(report);
        if (built) {
          claudeProfiles[profile] = built;
        }
      }

      // Backwards-compatible "claude" key: use first available profile or file fallback
      const firstLabel = Object.keys(liveProfiles).find((k) => liveProfiles[k].data);
      const shown = firstLabel ? liveProfiles[firstLabel] : undefined;
      // File data older than 7 days is no reading: every window in it has rolled over since.
      const STALE_FILE_MS = 7 * 24 * 60 * 60 * 1000;
      const fileIsStale =
        claudeFileData?.fetchedAt &&
        Date.now() - new Date(claudeFileData.fetchedAt).getTime() > STALE_FILE_MS;
      // FORK 2026-07-09: when the OAuth-usage poll yields nothing (e.g. the
      // tracking profile's refresh token is dead) fall back to the live rate-limit
      // snapshot harvested from the brain's OWN Anthropic response headers — a
      // token-free source that reflects real fable/claude-code traffic. Ranked
      // above the on-disk file because it is fresher (updated every request).
      // FORK 2026-12-22: only while they are young; the headers of a call three days ago were shown
      // as the 5-hour window of now.
      const snap = getRateLimitSnapshot();
      const snapResult =
        snap && Date.now() - snap.ts < KEPT_REPORT_MAX_AGE_MS
          ? {
              mode: "subscription",
              plan: "max",
              fetchedAt: new Date(snap.ts).toISOString(),
              limits: {
                five_hour: windowOf({ utilization: snap.h5 }),
                seven_day: windowOf({ utilization: snap.d7 }),
                seven_day_sonnet: windowOf({ utilization: snap.d7Sonnet }),
              },
            }
          : null;
      const fileResult =
        claudeFileData && !fileIsStale
          ? {
              mode: claudeFileData.mode || "subscription",
              plan: claudeFileData.plan || "max",
              rateLimitTier: claudeFileData.rateLimitTier || "unknown",
              fetchedAt: claudeFileData.fetchedAt,
              limits: claudeFileData.limits && {
                ...claudeFileData.limits,
                five_hour: windowOf(claudeFileData.limits.five_hour),
                seven_day: windowOf(claudeFileData.limits.seven_day),
                seven_day_sonnet: windowOf(claudeFileData.limits.seven_day_sonnet),
              },
            }
          : null;
      // FORK 2026-12-22: with no source left there are no `limits` at all. Two made-up 0 % windows
      // stood here, and the panel drew an account nobody could read as one with all its room.
      // FORK 2026-12-24: nor are the headers or the file taken for the new account's after a change of login.
      const claudeResult = buildClaudeProfile(shown) ??
        (loginChanged() ? null : (snapResult ?? fileResult)) ?? {
          mode: "subscription",
          plan: "max",
        };

      // FORK 2026-11-14: name the Claude account the top half of each bar shows, keep its
      // report for when it moves to reserve, and add the account in reserve for the lower half
      // (src/claude-accounts.ts). A failure here only drops the reserve, never the reply.
      let claudeReserves: ReturnType<typeof buildReserves> = [];
      try {
        const live = readLiveAccount();
        const vault = readVault();
        if (live && firstLabel && shown?.email === live) {
          const named = { account: live, accountLabel: accountLabel(live, vault.accounts) };
          Object.assign(claudeResult, named);
          if (claudeProfiles[firstLabel]) {
            Object.assign(claudeProfiles[firstLabel], named);
          }
        }
        const known = {
          readings: vault.readings,
          reports: readReports(claudeReportsFile()),
          cooling: readCooling(),
          switchLog: vault.switchLog,
          now: Date.now(),
        };
        // FORK 2026-11-27: no usage report for the live account yet (just after a seat switch,
        // see fetchProfileUsage): show what the keeper last read of it, not an empty 0 %.
        // FORK 2026-12-22: the same while no newer report can be read: the keeper may have read the
        // account after the one kept here.
        const kept = shown?.email === live && shown?.retryAt !== undefined;
        const liveKnown = live && (!shown || kept) ? knownLimits(live, known) : undefined;
        if (live && liveKnown) {
          Object.assign(claudeResult, {
            account: live,
            accountLabel: accountLabel(live, vault.accounts),
            limits: liveKnown.limits,
            // Each figure comes with its own time, so there is no one time for all.
            notes: liveKnown.notes,
            fetchedAt: undefined,
          });
        }
        claudeReserves = buildReserves({ live, accounts: vault.accounts, ...known });
      } catch (e) {
        log(`[budget-panel] claude reserve: ${e}`);
      }

      const billingForKey = thalamusBillingForKey(api.config, Date.now());
      const billingRoutes = Object.fromEntries(
        [
          "openai-codex",
          "codex",
          "claude-code",
          "anthropic",
          "xai",
          "openai",
          "google",
          "deepinfra",
          "openrouter",
          "moonshot",
          "ollama",
        ].map((provider) => [provider, billingForKey(`${provider}/`)]),
      );
      const claudeExtraUntil = billingRoutes["claude-code"].extraUsageUntilMs;
      const claudeExtraCooling = claudeExtraUntil
        ? Object.entries(readThalamusCooling().entries)
            .filter(
              ([key, entry]) =>
                (key === "anthropic" || key.startsWith("model:")) &&
                claudeCoolingApplies(entry, true),
            )
            .map(([key]) => key)
        : [];
      const result: Record<string, unknown> = {
        billingRoutes,
        ...(claudeExtraUntil ? { claudeExtraCooling } : {}),
        claude: claudeResult,
        claudeProfiles,
        // `claudeReserve` (the next one) stays for a page built before 2026-12-02.
        ...(claudeReserves.length > 0 ? { claudeReserve: claudeReserves[0], claudeReserves } : {}),
        gemini: geminiLive,
        manus: (() => {
          if (!manusData) {
            return {
              daily: { used: 0, limit: 300, pct: 0 },
              monthly: { used: 0, limit: 4000, pct: 0 },
              addon: 0,
            };
          }
          // Handle manus-usage.json structure (from manus-usage-fetch.py)
          const daily = manusData.credits?.daily_refresh || {};
          const monthly = manusData.credits?.breakdown?.monthly || {};
          // Support both formats: new (daily.used) and legacy (daily.current = remaining)
          const dailyUsed =
            daily.used ?? (daily.limit ? daily.limit - (daily.current ?? daily.limit) : 0);
          const dailyLimit = daily.limit || 300;
          const monthlyUsed = monthly.used || manusData.credits_used || 0;
          const monthlyLimit = monthly.limit || manusData.credits_budget || 4000;
          const addon = manusData.credits?.breakdown?.addon || 0;
          return {
            daily: {
              used: dailyUsed,
              limit: dailyLimit,
              pct: dailyLimit ? (dailyUsed / dailyLimit) * 100 : 0,
            },
            monthly: {
              used: monthlyUsed,
              limit: monthlyLimit,
              pct: monthlyLimit ? (monthlyUsed / monthlyLimit) * 100 : 0,
            },
            addon,
          };
        })(),
      };

      // OpenAI API Costs (via Admin key) — fetched by the poller (collectExtraUsage), read here.
      // NOT folded into `windows`: this is month-to-date DOLLARS with no cap attached, and a window
      // needs a denominator. The cap lives per-model in openclaw.json (`monthlyCapUsd`), which this
      // layer never sees. See the `providers.openai` note in usage-snapshot-store.ts.
      const openaiCosts = refreshed?.extras.openaiCosts ?? null;
      if (openaiCosts) {
        result.openaiCosts = openaiCosts;
      }

      // xAI quota — the subscription's own ledger, free to read (see fetchXaiQuota).
      // Fetched by the poller (collectExtraUsage), read here.
      const xaiQuota = refreshed?.extras.xai ?? null;
      if (xaiQuota) {
        result.xai = xaiQuota;
        log(
          `[budget-panel] xAI quota: ${xaiQuota.usage_pct.toFixed(0)}% of the ${xaiQuota.period_type || "current"} allowance, resets ${xaiQuota.period_end ?? "?"}`,
        );
      }

      // GitHub Copilot Premium + Chat windows (same source as openclaw models status).
      // Fetched by the poller (collectExtraUsage), read here.
      const copilotQuota = refreshed?.extras.copilot ?? null;
      if (copilotQuota) {
        result.copilot = copilotQuota;
        const used = (pct: unknown) => (typeof pct === "number" ? `${pct}%` : "no data");
        log(
          `[budget-panel] Copilot: Premium ${used(copilotQuota.premium_used_pct)} · Chat ${used(copilotQuota.chat_used_pct)} · ${copilotQuota.plan}`,
        );
      }

      // ChatGPT / OpenAI
      result.chatgpt = (() => {
        if (!chatgptData) {
          return null;
        }
        const models: Record<string, any> = {};
        for (const [key, val] of Object.entries(chatgptData.models || {}) as [string, any][]) {
          const rl = val?.rate_limits || {};
          const limitReq = parseInt(rl.limit_requests) || 0;
          const remainReq = parseInt(rl.remaining_requests) || 0;
          const limitTok = parseInt(rl.limit_tokens) || 0;
          const remainTok = parseInt(rl.remaining_tokens) || 0;
          models[key] = {
            status: val?.status || "unknown",
            utilization_pct: chatgptUsedPct(val),
            requests: { used: limitReq - remainReq, limit: limitReq, remaining: remainReq },
            tokens: { used: limitTok - remainTok, limit: limitTok, remaining: remainTok },
            // FORK 2026-07-31: the sol-terra-luna row lacked its reset
            // time. This rebuilds the window rather than spreading it, so every
            // field not named here was silently dropped — including `resets_at`,
            // which the source file has carried all along
            // (memory/chatgpt-usage.json → models.Weekly.resets_at). The panel was
            // not missing the data; this loop was throwing it away.
            resets_at: val?.resets_at ?? null,
          };
        }
        return {
          fetchedAt: chatgptData.fetchedAt,
          api_key_status: chatgptData.api_key_status,
          // 2026-11-18: the reason the producer could not read the account, so the picker can
          // tell a dead sign-in (red cross) from a passing network failure (model-usage.ts).
          error: typeof chatgptData.error === "string" ? chatgptData.error : null,
          models,
          plus_limits: chatgptData.plus_subscription_limits || {},
        };
      })();

      const ms = Date.now() - startedAt;
      const shape = {
        ms,
        cold: !lastRefresh,
        keys: Object.keys(result),
        claude: !!(result.claude as { limits?: unknown } | undefined)?.limits,
        claudeProfiles: result.claudeProfiles
          ? Object.keys(result.claudeProfiles as object).length
          : 0,
        gemini: !!(result.gemini as { rpd_limit?: number } | undefined)?.rpd_limit,
        xai: result.xai != null,
        copilot: result.copilot != null,
        chatgpt: result.chatgpt != null,
        openaiCosts: result.openaiCosts != null,
      };
      log(`[budget-panel] budget.usage served ${JSON.stringify(shape)}`);
      if (!shape.claude && !shape.xai && !shape.copilot && !shape.chatgpt && !shape.openaiCosts) {
        log(`[budget-panel] budget.usage EMPTY of every quota leg — UI bars will vanish`);
      }
      respond(true, result, undefined);
    } catch (e) {
      log(`[budget-panel] budget.usage THREW after ${Date.now() - startedAt}ms: ${e}`);
      respond(false, undefined, { code: -32000, message: `budget.usage threw: ${e}` });
    }
  };
  // Register gateway method: budget.usage (live API + JSON fallback)
  api.registerGatewayMethod("budget.usage", (call) => answerUsage(call, true));

  /** The status of the three providers by the same reading as `budget.usage`. It asks no provider for a
   *  new one: the page /budget loads itself again every 30 s. */
  const currentStatus = async () => {
    const usage = await new Promise<UsageReply | null>((resolve) => {
      const respond = (ok: boolean, reply?: unknown) => resolve(ok ? (reply as UsageReply) : null);
      void answerUsage({ params: {}, respond }, false);
    });
    return tracker.getStatus(usage);
  };

  // Register gateway method: budget.status
  api.registerGatewayMethod("budget.status", async ({ respond }) => {
    const startedAt = Date.now();
    try {
      const status = await currentStatus();
      log(
        `[budget-panel] budget.status served ${JSON.stringify({ ms: Date.now() - startedAt, providers: status.providers.map((p) => p.name), totalPct: status.totalPct })}`,
      );
      respond(true, status, undefined);
    } catch (e) {
      log(`[budget-panel] budget.status THREW after ${Date.now() - startedAt}ms: ${e}`);
      respond(false, undefined, { code: -32000, message: `budget.status threw: ${e}` });
    }
  });

  // Register gateway method: budget.update (manual updates)
  api.registerGatewayMethod("budget.update", async ({ respond, params }) => {
    const provider = typeof params?.provider === "string" ? params.provider : undefined;
    const used = typeof params?.used === "number" ? params.used : undefined;

    if (!provider || used === undefined) {
      respond(false, undefined, { code: -32602, message: "Missing: provider, used" });
      return;
    }

    const updated = tracker.updateUsage(provider, used);
    respond(true, { updated, status: await currentStatus() }, undefined);
  });

  // Register gateway method: budget.refresh (force refresh from sources)
  api.registerGatewayMethod("budget.refresh", async ({ respond, client }) => {
    if (client) {
      await refreshClaudeUsage(client);
    }
    respond(true, await currentStatus(), undefined);
  });

  // OPT-IN: config.models (model list for the Tinker UI MODELS panel). Not budget tracking, so it
  // is only registered when `exposeModelConfig: true`. It reads the gateway's live runtime config
  // snapshot (api.runtime.config.current()), not ~/.openclaw/openclaw.json, and returns auth
  // profiles as {provider, mode, label} only — no credential paths, tokens or keys.
  if (pluginConfig?.exposeModelConfig === true) {
    api.registerGatewayMethod("config.models", async ({ respond }) => {
      try {
        const runtimeCurrent = (api as any).runtime?.config?.current;
        const liveConfig = (
          typeof runtimeCurrent === "function" ? runtimeCurrent() : config
        ) as Record<string, unknown>;
        respond(true, projectModelConfig(liveConfig), undefined);
      } catch (e) {
        log(`[budget-panel] config.models THREW: ${e}`);
        respond(false, undefined, { code: -32000, message: `config.models threw: ${e}` });
      }
    });
  }

  // OPT-IN: anatomy.* (context-timeline events for the Tinker UI timeline panel). Not budget
  // tracking, so only registered when `exposeAnatomyTimeline: true`. Reads the in-process anatomy
  // DB if another fork component created one; returns at most `limit` events (recent: ≤2000 over
  // ≤8760 h; before/session: ≤500).
  if (pluginConfig?.exposeAnatomyTimeline === true) {
    const getAnatomyDb = () => (globalThis as any).__anatomyDb;

    api.registerGatewayMethod("anatomy.recent", async ({ params, respond }) => {
      const db = getAnatomyDb();
      if (!db) {
        return respond(true, { count: 0, events: [] }, undefined);
      }
      const hours = Math.min(Math.max(params?.hours ?? 8760, 1), 8760);
      const limit = Math.min(Math.max(params?.limit ?? 50, 1), 2000);
      const events = db.queryRecentEvents(hours, limit);
      respond(true, { count: events.length, events }, undefined);
    });

    api.registerGatewayMethod("anatomy.before", async ({ params, respond }) => {
      const db = getAnatomyDb();
      if (!db) {
        return respond(true, { count: 0, events: [] }, undefined);
      }
      const beforeMs = params?.beforeMs;
      if (!beforeMs) {
        return respond(true, { count: 0, events: [] }, undefined);
      }
      const limit = Math.min(Math.max(params?.limit ?? 50, 1), 500);
      const events = db.queryEventsBefore ? db.queryEventsBefore(beforeMs, limit) : [];
      respond(true, { count: events.length, events }, undefined);
    });

    api.registerGatewayMethod("anatomy.session", async ({ params, respond }) => {
      const db = getAnatomyDb();
      if (!db) {
        return respond(true, { count: 0, events: [] }, undefined);
      }
      const sk = params?.sessionKey;
      if (!sk) {
        return respond(true, { count: 0, events: [] }, undefined);
      }
      const limit = Math.min(Math.max(params?.limit ?? 200, 1), 500);
      const events = db.querySessionEvents(sk, limit);
      respond(true, { sessionKey: sk, count: events.length, events }, undefined);
    });
  }

  // Register HTTP route for dashboard
  api.registerHttpRoute({
    path: "/budget",
    auth: "plugin",
    match: "exact",
    handler: async (req, res) => {
      // The page asks for no login, so only a visitor on this computer sees the shares. Behind a proxy
      // everybody seems to be on this computer: these headers tell (hasForwardedRequestHeaders in src/gateway/auth.ts).
      const proxied = [
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-proto",
        "x-forwarded-host",
        "x-real-ip",
      ].some((header) => req.headers[header]);
      const here = !proxied && /^(::1$|(::ffff:)?127\.)/.test(req.socket.remoteAddress ?? "");
      const status = here ? await currentStatus() : tracker.getStatus();
      const html = generateDashboardHtml(status);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    },
  });

  // Register tool for agents (optional)
  if (api.registerTool) {
    api.registerTool(
      () => ({
        name: "budget_check",
        label: "Budget check",
        description: "Check multi-provider budget status (Claude, Manus, Gemini)",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const status = await currentStatus();
          return {
            content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
            details: status,
          };
        },
      }),
      { optional: true },
    );
  }

  log("[budget-panel] Plugin loaded - dashboard at /budget");
}

/** The usage files are written by other programs: their text goes into the page as text. */
const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );

function generateDashboardHtml(status: ReturnType<BudgetTracker["getStatus"]>): string {
  const getEmoji = (pct: number) => (pct >= 90 ? "🔴" : pct >= 70 ? "🟠" : pct >= 50 ? "🟡" : "🟢");
  const getColor = (pct: number) =>
    pct >= 90 ? "#ef4444" : pct >= 70 ? "#f97316" : pct >= 50 ? "#eab308" : "#22c55e";

  const providerRows = status.providers
    .map((p) =>
      p.pct === null
        ? `
    <div class="provider">
      <div class="provider-header">
        <span class="provider-name">⚪ ${escapeHtml(p.name)}</span>
      </div>
      <div class="provider-detail">${escapeHtml([p.used, p.remaining].filter(Boolean).join(" · "))}</div>
    </div>
  `
        : `
    <div class="provider">
      <div class="provider-header">
        <span class="provider-name">${getEmoji(p.pct)} ${escapeHtml(p.name)}</span>
        <span class="provider-pct" style="color: ${getColor(p.pct)}">${p.pct.toFixed(1)}%</span>
      </div>
      <div class="bar-container">
        <div class="bar" style="width: ${Math.min(p.pct, 100)}%; background: ${getColor(p.pct)}"></div>
      </div>
      <div class="provider-detail">${escapeHtml(`${p.used} ${p.unit} used · ${p.remaining} ${p.unit} remaining`)}</div>
    </div>
  `,
    )
    .join("");

  const alerts = status.providers
    .flatMap(({ name, pct }) =>
      pct !== null && pct >= 70
        ? [
            `<div class="alert" style="border-color: ${getColor(pct)}">⚠️ ${escapeHtml(name)} at ${pct.toFixed(0)}%</div>`,
          ]
        : [],
    )
    .join("");

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>🎛️ Budget Panel</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui; background: #0a0a1a; color: #e0e0e0; padding: 20px; min-height: 100vh; }
    .container { max-width: 400px; margin: 0 auto; }
    h1 { text-align: center; margin-bottom: 24px; font-size: 24px; }
    .panel { background: #1a1a2e; border-radius: 16px; padding: 20px; border: 1px solid #2a2a4a; }
    .provider { margin-bottom: 20px; }
    .provider:last-child { margin-bottom: 0; }
    .provider-header { display: flex; justify-content: space-between; margin-bottom: 8px; }
    .provider-name { font-weight: 600; }
    .provider-pct { font-family: monospace; font-weight: 700; }
    .bar-container { height: 10px; background: #2a2a4a; border-radius: 5px; overflow: hidden; margin-bottom: 6px; }
    .bar { height: 100%; border-radius: 5px; }
    .provider-detail { font-size: 12px; color: #888; }
    .alerts { margin-top: 20px; }
    .alert { background: rgba(255,100,100,0.1); border-left: 3px solid; padding: 10px 12px; margin-bottom: 8px; border-radius: 0 8px 8px 0; font-size: 13px; }
    .refresh { display: block; width: 100%; margin-top: 20px; padding: 12px; background: #2a2a4a; border: none; border-radius: 8px; color: #e0e0e0; cursor: pointer; font-size: 14px; }
    .refresh:hover { background: #3a3a5a; }
    .timestamp { text-align: center; margin-top: 16px; font-size: 11px; color: #666; }
  </style>
</head>
<body>
  <div class="container">
    <h1>🎛️ Multi-Provider Budget</h1>
    <div class="panel">${providerRows}</div>
    ${alerts ? `<div class="alerts">${alerts}</div>` : ""}
    <button class="refresh" onclick="location.reload()">🔄 Refresh</button>
    <div class="timestamp">Updated: ${new Date().toLocaleString()}</div>
  </div>
  <script>setTimeout(() => location.reload(), 30000);</script>
</body>
</html>`;
}

export type { BudgetTracker };
