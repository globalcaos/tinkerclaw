// FORK 2026-11-14: the MODELS panel shows BOTH Claude subscriptions. Each Claude
// row's bars split in two halves: the top half is the account the Pi uses now (in auto mode, the
// one whose week resets first), the lower half the other one, kept in reserve for a switch or a
// 5-hour limit. The hover lists both (00:19).
//
// WHERE THE RESERVE'S NUMBERS COME FROM. No extra call to Anthropic. The seat keeper
// (an external seat-keeper process, if one runs) already reads every
// account's week from a one-word call every 30 minutes and keeps it in
// ~/.config/claude-seats/readings.json; reading the usage page with a second login while a burner
// runs on that account gets the burner HTTP 429 (recipe claude-seats). A model's own weekly cap
// (Fable's half of the week) is not in that reading: Claude Code's rate-limit line carries only the
// 5-hour, 7-day and overage windows. So it comes from:
//   1. the last usage report this plugin fetched while that account was in use, kept per account
//      (`rememberReport`), until its window resets;
//   2. a model limit Thalamus filed (thalamus-cooling.json, `model:<family>`), credited to the
//      account in use when it was filed (the keeper's switch.log).
// An install with no keeper has no vault folder: no reserve, and the panel draws as before.

import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get as httpsGet } from "node:https";
import { homedir } from "os";
import { join } from "path";
import { withFileLock } from "openclaw/plugin-sdk/file-lock";

export type UsageWin = { utilization: number; resets_at: string | null };

/** The shape `buildClaudeProfile` sends the page, utilization in percent. */
export type AccountLimits = {
  five_hour?: UsageWin;
  seven_day?: UsageWin;
  seven_day_sonnet?: UsageWin;
  scoped?: Record<string, UsageWin>;
};

/** One account in the keeper's readings.json: its week as a fraction 0..1, times in epoch seconds. */
export type KeeperReading = {
  utilization?: number;
  resetsAt?: number;
  status?: string;
  at?: number;
  lastError?: string;
  errorAt?: number;
  /** A keeper that also keeps the 5-hour window writes it here (absent when none is open). */
  fiveHour?: { utilization?: number; resetsAt?: number; status?: string };
  /** Claude Code's overage fields from the same rate-limit line (keeper, since 2026-12-12). */
  overage?: { status?: string; disabledReason?: string; using?: boolean };
};

export type StoredReport = { limits: AccountLimits; fetchedAt: number };

/**
 * One entry of Thalamus' cooling file; only `model:<family>` keys are read here, with or without
 * the account that hit the limit (`model:<family>@<account>`).
 */
export type CoolingEntry = { until?: number; since?: number; detail?: string };

export type ClaudeReserve = {
  account: string;
  label: string;
  limits: AccountLimits;
  /** Where each figure comes from and how old it is, printed after its percentage on the hover. */
  notes: {
    five_hour?: string;
    seven_day?: string;
    seven_day_sonnet?: string;
    scoped?: Record<string, string>;
  };
};

export const VAULT_DIR = join(homedir(), ".config", "claude-seats");

/**
 * "owner at gmail.com" → "gmail"; "owner at acme.ai" → "acme". When another of `accounts` would get the
 * same label (two Gmail logins, 2026-12-02), the part before the @ names it instead.
 */
export function accountLabel(email: string, accounts: readonly string[] = []): string {
  const byDomain = (e: string) => (e.split("@")[1] ?? "").split(".")[0] || e;
  const label = byDomain(email);
  return accounts.some((a) => a !== email && byDomain(a) === label)
    ? email.split("@")[0] || email
    : label;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "23:34" for a time within the last 20 hours, else "Fri 23:34" (gateway local time). */
export function stamp(ms: number, now: number): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return now - ms < 20 * 3_600_000 ? hm : `${DAYS[d.getDay()]} ${hm}`;
}

const SWITCH_LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (\S+@\S+) -> (\S+@\S+)/;

/**
 * The account in use at `tMs`, from the keeper's switch.log (local time, one
 * "<date> <time> <from> -> <to> (why)" line per switch, oldest first): the target of the last
 * switch at or before `tMs`, else the source of the first switch after it. Undefined with no
 * switch line at all.
 */
export function liveAccountAt(log: string, tMs: number): string | undefined {
  let before: string | undefined;
  let after: string | undefined;
  for (const line of log.split("\n")) {
    const m = SWITCH_LINE.exec(line);
    if (!m) {
      continue;
    }
    const t = new Date(`${m[1]}T${m[2]}`).getTime();
    if (!Number.isFinite(t)) {
      continue;
    }
    if (t <= tMs) {
      before = m[4];
    } else if (!after) {
      after = m[3];
    }
  }
  return before ?? after;
}

const alive = (w: UsageWin | undefined, now: number): w is UsageWin =>
  !!w && typeof w.utilization === "number" && (!w.resets_at || Date.parse(w.resets_at) > now);

const isoOfSeconds = (s: number): string => new Date(s * 1000).toISOString();

/** Anthropic's reset time and the keeper's reading of it are the same week when this close. */
const SAME_RESET_MS = 5 * 60_000;

/**
 * Whose usage report this is, told by when its week ends: the one account whose week, as the
 * keeper last read it, resets at that moment. Undefined when the report has no week reset, no
 * reading matches it, or two accounts' weeks end together.
 *
 * FORK 2026-11-27: `accountOfToken` names a report only when its token is the one in Claude
 * Code's login file. The gateway re-reads that file at most every 15 min, so just after a seat
 * switch the poll still asks with the previous account's token. That report came back unnamed
 * and was shown as the live account's for 30 min: 24 min after a switch to a fresh week, both
 * halves of every Claude bar read 97 %, the account in reserve.
 */
export function weekOwner(
  report: { seven_day?: { resets_at?: string | null } | null } | null | undefined,
  readings: Readonly<Record<string, KeeperReading | undefined>>,
): string | undefined {
  const iso = report?.seven_day?.resets_at;
  const reset = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(reset)) {
    return undefined;
  }
  const owners = Object.keys(readings).filter((a) => {
    const r = readings[a]?.resetsAt;
    return typeof r === "number" && Math.abs(r * 1000 - reset) <= SAME_RESET_MS;
  });
  return owners.length === 1 ? owners[0] : undefined;
}

type KnownInput = {
  readings: Readonly<Record<string, KeeperReading | undefined>>;
  reports: Readonly<Record<string, StoredReport | undefined>>;
  cooling: Readonly<Record<string, CoolingEntry | undefined>>;
  switchLog: string;
  now: number;
};

/**
 * Every account not in use of which something is known, the one whose week resets first at the
 * front (the keeper's own order). Each gets its own line under the account in use, and its
 * block on the hover (2026-12-02, the third subscription). Pure: every input is passed in.
 */
export function buildReserves(
  input: { live: string | undefined; accounts: readonly string[] } & KnownInput,
): ClaudeReserve[] {
  const { live, now } = input;
  if (!live) {
    return [];
  }
  const others = input.accounts.filter((a) => a !== live);
  const resetOf = (a: string): number => {
    const r = input.readings[a]?.resetsAt;
    if (typeof r === "number" && r * 1000 > now) {
      return r * 1000;
    }
    const stored = Date.parse(input.reports[a]?.limits?.seven_day?.resets_at ?? "");
    return stored > now ? stored : Number.POSITIVE_INFINITY;
  };
  const order = (a: string, b: string): number => {
    const [ra, rb] = [resetOf(a), resetOf(b)];
    return ra === rb ? 0 : ra - rb;
  };
  return [...others].sort(order).flatMap((account) => {
    const known = knownLimits(account, input);
    return known ? [{ account, label: accountLabel(account, input.accounts), ...known }] : [];
  });
}

/**
 * What is known of one account without asking Anthropic for it: its last stored report, the
 * keeper's reading of its week, and the model limits Thalamus filed while it was in use.
 * Undefined when nothing is known. Pure: every input is passed in.
 */
export function knownLimits(
  account: string,
  input: KnownInput,
): Pick<ClaudeReserve, "limits" | "notes"> | undefined {
  const { now } = input;
  const limits: AccountLimits = {};
  const notes: ClaudeReserve["notes"] = {};

  // 1. What was last known while it was in use, for the windows that have not reset since.
  const report = input.reports[account];
  if (report?.limits) {
    const asOf = `as of ${stamp(report.fetchedAt, now)}`;
    const l = report.limits;
    if (alive(l.five_hour, now)) {
      limits.five_hour = l.five_hour;
      notes.five_hour = asOf;
    }
    if (alive(l.seven_day, now)) {
      limits.seven_day = l.seven_day;
      notes.seven_day = asOf;
    }
    if (alive(l.seven_day_sonnet, now)) {
      limits.seven_day_sonnet = l.seven_day_sonnet;
      notes.seven_day_sonnet = asOf;
    }
    for (const [family, w] of Object.entries(l.scoped ?? {})) {
      if (alive(w, now)) {
        (limits.scoped ??= {})[family] = w;
        (notes.scoped ??= {})[family] = asOf;
      }
    }
  }

  // 2. The keeper's reading of the week (and 5-hour window, when it keeps one), unless the report
  // above is the newer one (FORK 2026-12-22). O4 (2026-12-17): a reading from before its reset is NOT
  // a fresh week. Its 0 % was derived, never read, and the page draws it as verified room; the week is
  // unknown until a reading taken after the reset arrives, and a stored report of the old week goes
  // with it.
  // A report fetched after the reading keeps the windows it gives: its week, and its 5-hour window
  // also when it has no week.
  const reading = input.readings[account];
  const older = limits.seven_day && (reading?.at ?? Infinity) * 1000 <= (report?.fetchedAt ?? 0);
  const kr = older ? undefined : reading;
  const passed = typeof kr?.resetsAt === "number" && kr.resetsAt * 1000 <= now;
  if (kr && typeof kr.utilization === "number") {
    const reportIsNewer = !!report && typeof kr.at === "number" && kr.at * 1000 < report.fetchedAt;
    if (passed) {
      delete limits.seven_day;
      delete notes.seven_day;
    } else {
      limits.seven_day = {
        utilization: Math.round(kr.utilization * 100),
        resets_at: typeof kr.resetsAt !== "number" ? null : isoOfSeconds(kr.resetsAt),
      };
      if (typeof kr.at === "number") {
        notes.seven_day = `read ${stamp(kr.at * 1000, now)}`;
      }
    }
    // The two windows run apart: this one can still be open when the week has ended.
    const fh = kr.fiveHour;
    if (
      fh &&
      typeof fh.utilization === "number" &&
      typeof fh.resetsAt === "number" &&
      fh.resetsAt * 1000 > now &&
      (!reportIsNewer || !limits.five_hour)
    ) {
      limits.five_hour = {
        utilization: Math.round(fh.utilization * 100),
        resets_at: isoOfSeconds(fh.resetsAt),
      };
      if (typeof kr.at === "number") {
        notes.five_hour = `read ${stamp(kr.at * 1000, now)}`;
      }
    }
  }

  // 3. A model limit Thalamus filed while this account was in use: that model is spent on it
  // until the reset the error stated.
  for (const [key, entry] of Object.entries(input.cooling)) {
    if (!key.startsWith("model:") || !entry || typeof entry.until !== "number") {
      continue;
    }
    if (entry.until <= now || typeof entry.since !== "number") {
      continue;
    }
    if (liveAccountAt(input.switchLog, entry.since) !== account) {
      continue;
    }
    const family = key.slice("model:".length).split("@")[0];
    (limits.scoped ??= {})[family] = {
      utilization: 100,
      resets_at: new Date(entry.until).toISOString(),
    };
    (notes.scoped ??= {})[family] = `limit hit ${stamp(entry.since, now)}`;
  }

  if (!limits.five_hour && !limits.seven_day && !limits.seven_day_sonnet && !limits.scoped) {
    return undefined;
  }
  return { limits, notes };
}

// ── file readers: never throw, a missing or broken file reads as empty ──────────────────────

type Cached = { mtimeMs: number; size: number; value: unknown };
const fileCache = new Map<string, Cached>();

function readJsonCached<T>(file: string, fallback: T): T {
  try {
    const st = statSync(file);
    const hit = fileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.value as T;
    }
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    // `null` or a bare number parses too, and a caller looking a key up in `null` would throw.
    const value = parsed && typeof parsed === "object" ? (parsed as T) : fallback;
    fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    return fallback;
  }
}

/** The account Claude Code is signed in to now (~/.claude.json; the keeper rewrites it on a switch). */
export function readLiveAccount(file = join(homedir(), ".claude.json")): string | undefined {
  const cfg = readJsonCached<Record<string, any>>(file, {});
  const email = cfg?.oauthAccount?.emailAddress;
  return typeof email === "string" && email.includes("@") ? email : undefined;
}

/**
 * The account a usage report belongs to, or undefined when it cannot be told. The gateway's
 * claude-cli profile re-reads Claude Code's login through a 15-minute cache, so right after a
 * switch it can still hold the previous account's token: a report is credited to the live
 * account only when the token that fetched it is the one in Claude Code's login file now.
 * Compared in memory, never logged.
 */
export function accountOfToken(
  token: string | null | undefined,
  home = homedir(),
): string | undefined {
  if (!token) {
    return undefined;
  }
  const cred = readJsonCached<Record<string, any>>(join(home, ".claude", ".credentials.json"), {});
  if (cred?.claudeAiOauth?.accessToken !== token) {
    return undefined;
  }
  return readLiveAccount(join(home, ".claude.json"));
}

// ── O4 (2026-12-17): the LLM vault's health is the source of the readings ──────────────────────
// Since the vault went live (12-17 14:00) the seat keeper no longer reads any week, so readings.json
// is frozen. With a vault client set up, the readings come from the vault's public /v1/health
// (the primary vault host first, then its backup): each seat label is matched to an e-mail folder here, and only
// a reading the vault took AFTER that seat's last weekly reset is kept. No answer = no readings
// (unknown), never the frozen file.
//
// 2026-12-19: this is also the claude-code seat reader's evidence (index.ts). The frozen file's rows
// were all 53 h old, so `readKeeperReading(account) ?? <vault>` always took the stale row, dropped it
// as too old, and Thalamus held code with the seat at 0 %. Health rows carry reset times and the
// extra-usage flag, so a seat with room reads "available" without the panel's own usage fetch.

/** Under vitest only a client file the test names counts, never the operator's. */
export const VAULT_CLIENT_FILE = process.env.VITEST
  ? ""
  : join(homedir(), ".config", "llm-vault", "client.json");
/** Ask the vault at most this often; an answer older than VAULT_HEALTH_MAX_AGE_MS is no source. */
const VAULT_HEALTH_TTL_MS = 60_000;
const VAULT_HEALTH_MAX_AGE_MS = 5 * 60_000;

export type VaultHealthRow = {
  provider?: string;
  seat?: string;
  ok?: boolean;
  refreshBlocked?: boolean;
  weekPct?: number | null;
  fivePct?: number | null;
  observedAt?: string | null;
  weekResetsAt?: string | null;
  fiveResetsAt?: string | null;
  unpaid?: boolean;
  extraUsageEnabled?: boolean | null;
  extraUsagePayable?: boolean | null;
};

export type VaultHealth = {
  node?: string;
  logins?: VaultHealthRow[];
  claude?: { mode?: string; pinned?: string | null; current?: string | null };
};

/** The vault's public label of a Claude seat; it never publishes the e-mail. */
export function vaultSeatLabel(email: string): string {
  return "seat-" + createHash("sha256").update(`claude:${email}`).digest("hex").slice(0, 8);
}

const isoToSeconds = (s: unknown): number | undefined => {
  const t = typeof s === "string" ? Date.parse(s) : Number.NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
};

/**
 * The vault's Claude rows as keeper readings, keyed by e-mail. Pure. A row is left out when it has
 * no reading time (a vault older than O4, or never read) or when its week reset has passed since
 * the reading: health shows such a week as 0 %, and that 0 is derived, not read. Age is not judged
 * here: `at` carries the reading time, the hover prints it, and admission applies its own limit.
 * A seat the vault cannot serve (not ok, refresh blocked) is left out too: it is no room to admit.
 */
export function readingsFromVaultHealth(
  health: VaultHealth | undefined,
  accounts: readonly string[],
  nowMs: number,
): Record<string, KeeperReading> {
  const byLabel = new Map(accounts.map((a) => [vaultSeatLabel(a), a]));
  const out: Record<string, KeeperReading> = {};
  for (const row of health?.logins ?? []) {
    const account = row.provider === "claude" && row.seat ? byLabel.get(row.seat) : undefined;
    const at = isoToSeconds(row.observedAt);
    const resetsAt = isoToSeconds(row.weekResetsAt);
    if (!account || at === undefined || resetsAt === undefined || typeof row.weekPct !== "number") {
      continue;
    }
    if (row.ok === false || row.refreshBlocked) {
      continue;
    }
    if (resetsAt * 1000 <= nowMs || at * 1000 > nowMs + 60_000) {
      continue;
    }
    const reading: KeeperReading = {
      utilization: row.weekPct / 100,
      resetsAt,
      at,
      status: row.weekPct >= 100 ? "rejected" : "allowed",
    };
    const fiveAt = isoToSeconds(row.fiveResetsAt);
    if (typeof row.fivePct === "number" && fiveAt !== undefined && fiveAt * 1000 > nowMs) {
      reading.fiveHour = {
        utilization: row.fivePct / 100,
        resetsAt: fiveAt,
        status: row.fivePct >= 100 ? "rejected" : "allowed",
      };
    }
    if (row.extraUsageEnabled === false) {
      // The same answer said extra usage is off: a full week stops, it does not run on paid overage.
      reading.overage = { status: "rejected", disabledReason: "extra usage off", using: false };
    }
    if (row.extraUsageEnabled === true) {
      // Enabled alone says nothing about a balance, a cap or a provider refusal.
      if (row.extraUsagePayable === true) {
        reading.overage = { status: "allowed" };
      } else if (row.extraUsagePayable === false) {
        reading.overage = { status: "rejected" };
      } else {
        reading.overage = { status: "enabled" }; // on, and nothing more is known
      }
    }
    if (row.unpaid) {
      // Billing refused the seat: a reached limit for admission, whatever its week reads.
      reading.status = "rejected";
      reading.lastError = "payment is past due (LLM vault usage read)";
      reading.errorAt = at;
    }
    out[account] = reading;
  }
  return out;
}

/** GET /v1/health from the first endpoint of the vault client that answers; undefined if none. */
export async function fetchVaultHealth(
  clientFile = VAULT_CLIENT_FILE,
  timeoutMs = 2500,
): Promise<VaultHealth | undefined> {
  let endpoints: Array<{ name?: string; url?: string; caFile?: string }> = [];
  try {
    const listed = JSON.parse(readFileSync(clientFile, "utf8"))?.endpoints ?? [];
    if (!Array.isArray(listed)) {
      throw new TypeError("endpoints is not a list");
    }
    endpoints = listed;
  } catch (e) {
    console.error("[budget-panel] vault client file not readable:", e);
    return undefined;
  }
  for (const ep of endpoints) {
    const url = String(ep?.url ?? "").replace(/\/+$/, "");
    if (!url) {
      continue;
    }
    try {
      const ca = ep.caFile ? readFileSync(ep.caFile.replace(/^~(?=\/)/, homedir())) : undefined;
      const body = await new Promise<string>((resolve, reject) => {
        const req = httpsGet(`${url}/v1/health`, { ca, timeout: timeoutMs }, (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
            if (text.length > 1 << 20) {
              req.destroy(new Error("health answer too large"));
            }
          });
          res.on("end", () => resolve(text));
          // A connection that breaks off mid-answer ends neither the answer nor the request.
          res.on("error", reject);
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", reject);
      });
      const health = JSON.parse(body) as VaultHealth;
      if (Array.isArray(health?.logins)) {
        return health;
      }
    } catch (e) {
      console.error(`[budget-panel] vault health from ${ep?.name ?? url} failed:`, e);
    }
  }
  return undefined;
}

let vaultHealthCache: { atMs: number; health: VaultHealth } | undefined;
let vaultHealthAskedMs = Number.NEGATIVE_INFINITY;

/** Sets the cached health (tests, or a caller that fetched it itself). */
export function primeVaultHealth(health: VaultHealth | undefined, atMs = Date.now()): void {
  vaultHealthCache = health ? { atMs, health } : undefined;
  vaultHealthAskedMs = atMs;
}

/** Asks the vault now and waits: right after a start the first snapshot must already hold every seat. */
export async function refreshVaultHealth(clientFile = VAULT_CLIENT_FILE): Promise<void> {
  if (!existsSync(clientFile)) {
    return;
  }
  const health = await fetchVaultHealth(clientFile);
  if (health) {
    primeVaultHealth(health);
  }
}

/** The last health answer while it is young enough; asks again in the background once a minute. */
export function cachedVaultHealth(
  nowMs = Date.now(),
  clientFile = VAULT_CLIENT_FILE,
): VaultHealth | undefined {
  if (nowMs - vaultHealthAskedMs >= VAULT_HEALTH_TTL_MS) {
    vaultHealthAskedMs = nowMs;
    void fetchVaultHealth(clientFile).then((health) => {
      if (health) {
        vaultHealthCache = { atMs: Date.now(), health };
      }
    });
  }
  return vaultHealthCache && nowMs - vaultHealthCache.atMs < VAULT_HEALTH_MAX_AGE_MS
    ? vaultHealthCache.health
    : undefined;
}

/** The keeper's vault: its accounts (one folder per e-mail), their week readings, its switch log. */
export function readVault(
  dir = VAULT_DIR,
  vaultClient = VAULT_CLIENT_FILE,
  nowMs = Date.now(),
): {
  accounts: string[];
  readings: Record<string, KeeperReading>;
  switchLog: string;
} {
  let accounts: string[];
  try {
    accounts = readdirSync(dir)
      .filter((n) => n.includes("@"))
      .sort();
  } catch {
    return { accounts: [], readings: {}, switchLog: "" };
  }
  const readings = existsSync(vaultClient)
    ? readingsFromVaultHealth(cachedVaultHealth(nowMs, vaultClient), accounts, nowMs)
    : readJsonCached<Record<string, KeeperReading>>(join(dir, "readings.json"), {});
  let switchLog = "";
  try {
    switchLog = readFileSync(join(dir, "switch.log"), "utf8");
  } catch {
    switchLog = "";
  }
  return { accounts, readings, switchLog };
}

/** Every Claude seat with its own windows, for UsageSnapshot.providers.anthropic.accounts. A seat with no reading is left out. */
export function snapshotSeats(
  vault: { accounts: readonly string[]; readings: Record<string, KeeperReading> },
  nowMs: number,
  maxAgeMs: number,
) {
  return vault.accounts.flatMap((account) => {
    const r = vault.readings[account];
    if (
      typeof r?.utilization !== "number" ||
      r.lastError ||
      r.at === undefined ||
      r.at * 1000 > nowMs ||
      nowMs - r.at * 1000 > maxAgeMs ||
      !r.resetsAt ||
      r.resetsAt * 1000 <= nowMs
    ) {
      return [];
    }
    return [
      {
        label: accountLabel(account, vault.accounts),
        sevenDayUtilization: r.utilization * 100,
        fiveHourUtilization: (r.fiveHour?.utilization ?? 0) * 100,
        sevenDayResetAt: r.resetsAt === undefined ? undefined : r.resetsAt * 1000,
        fiveHourResetAt:
          r.fiveHour?.resetsAt === undefined ? undefined : r.fiveHour.resetsAt * 1000,
      },
    ];
  });
}

/** One account's reading: from the LLM vault when its client is set up, else the keeper's readings.json. */
export function readKeeperReading(
  account: string,
  dir = VAULT_DIR,
  vaultClient = VAULT_CLIENT_FILE,
  nowMs = Date.now(),
): KeeperReading | undefined {
  if (existsSync(vaultClient)) {
    return readVault(dir, vaultClient, nowMs).readings[account];
  }
  return readJsonCached<Record<string, KeeperReading>>(join(dir, "readings.json"), {})[account];
}

/**
 * Seat evidence for the claude-code route from the keeper's own reading of `account`, for the
 * minutes after a switch when the panel holds no usage report bound to the live account.
 *
 * FORK 2026-12-12: at 16:10 the keeper moved Claude Code to a fresh account and read its week
 * with that account's own login. The panel refused its next report (the gateway still held the
 * old token), so the claude-code route stayed unverified and Auto sent a chat to another model
 * for minutes while the new seat sat at 0 %.
 *
 * `account` must be the key the reading is filed under; the caller passes the live account, so a
 * reading of another account is never used. A reading older than `maxAgeMs`, from the future, or
 * without its week is no evidence. The spend guard keeps its full force: overage counts as
 * disabled only when the same line said overage is rejected, gave a reason, and is not in use.
 */
export function vaultSeatEvidence(
  reading: KeeperReading | undefined,
  account: string,
  nowMs: number,
  maxAgeMs: number,
):
  | {
      route: "claude-cli";
      account: string;
      fetchedAtMs: number;
      overageDisabled: boolean;
      limitReached: boolean;
      windows: Array<{ usedPercent: number; resetAtMs: number | undefined }>;
    }
  | undefined {
  if (!reading || typeof reading.utilization !== "number" || typeof reading.at !== "number") {
    return undefined;
  }
  const fetchedAtMs = reading.at * 1000;
  if (fetchedAtMs > nowMs || nowMs - fetchedAtMs > maxAgeMs) {
    return undefined;
  }
  const over = (resetsAt: number | undefined) =>
    typeof resetsAt === "number" && resetsAt * 1000 <= nowMs;
  if (over(reading.resetsAt)) {
    return undefined; // Read in the week that has ended: nothing is known of this one.
  }
  // A 5-hour window past its reset is over, and its limit with it (see claudeSeatWindows).
  const five = over(reading.fiveHour?.resetsAt) ? undefined : reading.fiveHour;
  const windows: Array<{ usedPercent: number; resetAtMs: number | undefined }> = [];
  // Shortest window first, as claudeSeatWindows orders them.
  if (five && typeof five.utilization === "number") {
    windows.push({
      usedPercent: five.utilization * 100,
      resetAtMs: typeof five.resetsAt === "number" ? five.resetsAt * 1000 : undefined,
    });
  }
  windows.push({
    usedPercent: reading.utilization * 100,
    resetAtMs: typeof reading.resetsAt === "number" ? reading.resetsAt * 1000 : undefined,
  });
  const overage = reading.overage;
  return {
    route: "claude-cli",
    account,
    fetchedAtMs,
    overageDisabled:
      overage?.status === "rejected" && !!overage.disabledReason && overage.using === false,
    limitReached: reading.status === "rejected" || five?.status === "rejected",
    windows,
  };
}

type SeatFigures = Omit<NonNullable<ReturnType<typeof vaultSeatEvidence>>, "limitReached"> & {
  limitReached?: boolean;
  extraUsage?: "available" | "exhausted";
};

/**
 * The live seat's evidence: the panel's own usage report or the vault's row, whichever was read
 * later. A report is up to 32 min old, and a seat can fill up in that time.
 *
 * With the owner's grant for extra usage (`approved`), a refusal the keeper met after its reading is
 * the later word. A row that says nothing about extra usage leaves the report's "off" standing: that
 * is a setting of the account, not a figure that moves with use.
 */
export function claudeSeatEvidence(input: {
  report: SeatFigures | undefined;
  vault: SeatFigures | undefined;
  reading: KeeperReading | undefined;
  approved: boolean;
}): SeatFigures | undefined {
  const { report, vault, reading, approved } = input;
  const vaultAt = Math.max(vault?.fetchedAtMs ?? 0, approved ? (reading?.errorAt ?? 0) * 1000 : 0);
  if (!vault || (report && vaultAt <= report.fetchedAtMs)) {
    return report;
  }
  return {
    ...vault,
    fetchedAtMs: vaultAt,
    overageDisabled:
      vault.overageDisabled || (!reading?.overage && report?.overageDisabled === true),
    extraUsage: approved ? claudeKeeperExtraUsage(reading) : undefined,
  };
}

/** A separate, non-credential operator grant for exactly one live Claude Code seat. */
export function claudeExtraUsageApproved(account: string, stateDir: string): boolean {
  return (
    readJsonCached<{ account?: string }>(join(stateDir, "claude-auto-extra-usage.json"), {})
      ?.account === account
  );
}

export function claudeKeeperExtraUsage(reading: KeeperReading | undefined) {
  if (!reading) {
    return;
  }
  if (reading.lastError && (reading.errorAt ?? 0) >= (reading.at ?? 0)) {
    return "exhausted";
  }
  if (reading.overage?.status === "rejected") {
    return "exhausted";
  }
  if (reading.overage?.status === "allowed") {
    // Switched on and payable. Whether a turn is billed is the windows' question (account-billing.ts).
    return "available";
  }
}

export function claudeReportExtraUsage(
  extra: Record<string, unknown> | undefined,
): "available" | "exhausted" | undefined {
  if (extra?.is_enabled !== true) {
    return extra?.is_enabled === false ? "exhausted" : undefined;
  }
  const used = extra.used_credits;
  const cap = extra.monthly_limit;
  if (typeof cap === "number" && typeof used === "number" && used >= cap) {
    return "exhausted";
  }
  // The provider answers "yes"/"no" (read 2026-12-21); booleans were assumed here before.
  const pays = extra.credits_can_pay;
  if (pays === false || pays === "no" || extra.disabled_reason) {
    return "exhausted";
  }
  if (
    (pays === true || pays === "yes") &&
    (cap === null || (typeof cap === "number" && typeof used === "number" && used < cap))
  ) {
    return "available";
  }
}

/** Thalamus' cooling file (same default and override as src/infra/thalamus-cooling.ts). */
export function readCooling(
  file = process.env.OPENCLAW_THALAMUS_COOLING_FILE?.trim() ||
    join(homedir(), ".openclaw", "thalamus-cooling.json"),
): Record<string, CoolingEntry> {
  return readJsonCached<Record<string, CoolingEntry>>(file, {});
}

export function readReports(file: string): Record<string, StoredReport> {
  return readJsonCached<Record<string, StoredReport>>(file, {});
}

/** A write takes a few milliseconds: another process gets about a second, a lock left behind ten. */
const REPORT_LOCK = {
  retries: { retries: 20, factor: 1.2, minTimeout: 10, maxTimeout: 100, randomize: true },
  stale: 10_000,
};

/**
 * Keeps the newest usage report per account, so an account moved to reserve keeps what was last
 * known of it (above all its own Fable cap). Written through a temp file and a rename; a failed
 * write only costs the reserve its last-known figures. The file is read again under its lock, so a
 * second gateway on the same folder does not lose the account the first one stored.
 */
export async function rememberReport(
  file: string,
  email: string,
  limits: AccountLimits | undefined,
  fetchedAt: number,
): Promise<void> {
  if (!limits) {
    return;
  }
  /** What is stored, or undefined when this account's report there is as new. */
  const olderReports = () => {
    const all = { ...readReports(file) };
    return all[email] && all[email].fetchedAt >= fetchedAt ? undefined : all;
  };
  try {
    if (!olderReports()) {
      return;
    }
    await withFileLock(file, REPORT_LOCK, async () => {
      fileCache.delete(file); // two writes in one millisecond can leave the same time and size
      const all = olderReports();
      if (!all) {
        return;
      }
      all[email] = { limits, fetchedAt };
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n");
      renameSync(tmp, file);
    });
  } catch {
    // see the doc comment
  }
}

/**
 * The windows of a Claude usage report, as seat evidence. A window the report leaves out (`null`: no
 * 5-hour window is open because nothing ran in it) has no usage and is not a reading to distrust, so it
 * is skipped; the 7-day window must be there, or the seat stays unverified. (2026-12-11: an idle
 * `five_hour: null` became NaN and made every Claude model "unverified", so Auto refused every turn.)
 *
 * A 5-hour window whose reset time has passed is skipped the same way: it has already reset and
 * nothing has run in it since. (2026-12-21 00:00: the usage API kept answering `five_hour` 100 %
 * "resets 23:00Z" after 23:00Z, so the seat read "unverified", Thalamus held every code turn, and
 * with no code running the window never reopened to correct itself. The vault saw no 5-hour use.)
 * The 7-day window is never dropped: one past its reset still leaves the seat unverified.
 */
export function claudeSeatWindows(
  data: Record<string, any> | null | undefined,
  isoToMs: (s: unknown) => number | undefined,
  nowMs = Date.now(),
): Array<{ usedPercent: number; resetAtMs: number | undefined }> {
  if (!data || typeof data.seven_day?.utilization !== "number") return [];
  const fiveResetMs = isoToMs(data.five_hour?.resets_at);
  const fiveExpired =
    fiveResetMs !== undefined && Number.isFinite(fiveResetMs) && fiveResetMs <= nowMs;
  return [fiveExpired ? null : data.five_hour, data.seven_day]
    .filter((w) => w && typeof w === "object")
    .map((w) => ({
      usedPercent: typeof w.utilization === "number" ? w.utilization : Number.NaN,
      resetAtMs: isoToMs(w.resets_at),
    }));
}
