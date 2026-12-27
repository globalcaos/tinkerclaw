/**
 * FORK: tinkerclaw-pulse-panel — Google Analytics 4 poller (real traffic).
 *
 * Replaces the `demo.website.visits` stub. Reads daily sessions for a GA4
 * property via the Data API, authenticating as an OPERATOR-SUPPLIED Google
 * service account granted Viewer on that property. The JSON key file is named
 * by `plugins.tinkerclaw-pulse-panel.credentials.ga4ServiceAccountFile`; there is no default
 * path, so with nothing configured this poller is skipped rather than reading
 * whatever gcloud happens to have left on the machine. No external dep: the SA
 * JWT is signed with node:crypto and exchanged for an access token at
 * oauth2.googleapis.com before the report call to analyticsdata.googleapis.com.
 *
 * source string: "ga4.sessions:<propertyId>"
 * Returns the session count of the date it is now in UTC, so far (partial-day,
 * fine for a daily gauge — dailyLast keeps the last reading of the day).
 * `fetchGa4DailySessions` returns full-day totals for a past range, for the
 * boot backfill in index.ts.
 */
import crypto from "node:crypto";
import { readCredentialFile } from "./credentials.js";
import type { PollerFn } from "./index.js";
const b64url = (b: Buffer | string) =>
  Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let tokenCache: { token: string; exp: number } | null = null;

async function accessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.exp - 60 > now) return tokenCache.token;
  const sa = JSON.parse(readCredentialFile("ga4ServiceAccountFile")) as {
    client_email: string;
    private_key: string;
  };
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/analytics.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const signingInput = `${header}.${claim}`;
  const signature = b64url(crypto.sign("RSA-SHA256", Buffer.from(signingInput), sa.private_key));
  const jwt = `${signingInput}.${signature}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  if (!res.ok) throw new Error(`GA4 token HTTP ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: json.access_token, exp: now + json.expires_in };
  return json.access_token;
}

function parseProperty(args: string): string {
  const property = args.trim();
  if (!/^\d+$/.test(property)) {
    throw new Error(`ga4.sessions needs a numeric propertyId, got "${args}"`);
  }
  return property;
}

type ReportRow = {
  dimensionValues?: Array<{ value: string }>;
  metricValues: Array<{ value: string }>;
};

async function runReport(property: string, body: object): Promise<ReportRow[]> {
  return (await runReportRaw(property, body)).rows;
}

async function runReportRaw(
  property: string,
  body: object,
): Promise<{ rows: ReportRow[]; rowCount: number }> {
  const token = await accessToken();
  const res = await fetch(
    `https://analyticsdata.googleapis.com/v1beta/properties/${property}:runReport`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    throw new Error(`GA4 runReport HTTP ${res.status}: ${await res.text()}`);
  }
  const json = (await res.json()) as { rows?: ReportRow[]; rowCount?: number };
  const rows = json.rows ?? [];
  return { rows, rowCount: json.rowCount ?? rows.length };
}

/**
 * FORK 2026-12-24: GA4's "today" is a day of the property's own time zone, and the page files a reading
 * under its UTC day. In a zone ahead of UTC the last reading of a day was then the first hour of the next
 * one, shown as that day's total. So the row is picked by its date.
 */
export const ga4Sessions: PollerFn = async (args) => {
  const date = new Date().toISOString().slice(0, 10);
  const days = await fetchGa4DailySessions(args, { startDate: "yesterday", endDate: "today" });
  return days.find((d) => d.date === date)?.sessions ?? 0;
};

/** One full day of sessions; `date` is YYYY-MM-DD in the property's time zone. */
export type Ga4Day = { date: string; sessions: number };

const DAY_MS = 86_400_000;

/**
 * FORK 2026-11-21 — daily session totals for a past range, in ONE runReport
 * (`date` dimension). Feeds the boot backfill that refills days the poller
 * missed. GA4 leaves out the rows of days with no sessions, so a day missing
 * between the first and last returned day is returned as 0; days outside that
 * span are not invented.
 */
export async function fetchGa4DailySessions(
  args: string,
  range: { startDate: string; endDate: string } = {
    startDate: "90daysAgo",
    endDate: "yesterday",
  },
): Promise<Ga4Day[]> {
  const property = parseProperty(args);
  const rows = await runReport(property, {
    dateRanges: [range],
    dimensions: [{ name: "date" }],
    metrics: [{ name: "sessions" }],
    orderBys: [{ dimension: { dimensionName: "date" } }],
  });
  const byDay = new Map<number, number>();
  for (const r of rows) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(r.dimensionValues?.[0]?.value ?? "");
    if (!m) {
      continue;
    }
    byDay.set(Date.UTC(+m[1], +m[2] - 1, +m[3]), Number(r.metricValues?.[0]?.value ?? 0));
  }
  if (byDay.size === 0) {
    return [];
  }
  const first = Math.min(...byDay.keys());
  const last = Math.max(...byDay.keys());
  const out: Ga4Day[] = [];
  for (let t = first; t <= last; t += DAY_MS) {
    out.push({ date: new Date(t).toISOString().slice(0, 10), sessions: byDay.get(t) ?? 0 });
  }
  return out;
}

/**
 * FORK 2026-11-21 — read-only breakdown for "where did the visits come from".
 * Backs the `pulsepanel.ga4.report` RPC. Everything the caller sends is checked
 * against an allowlist before GA4 is called: the property must be one a
 * configured `ga4.sessions:*` metric already uses, and dimensions and metrics
 * come from the fixed lists below.
 */
export const GA4_REPORT_DIMENSIONS = [
  "sessionSource",
  "sessionMedium",
  "sessionDefaultChannelGroup",
  "landingPage",
  "pagePath",
  "country",
  "date",
  "deviceCategory",
] as const;
export const GA4_REPORT_METRICS = [
  "sessions",
  "activeUsers",
  "screenPageViews",
  "engagedSessions",
  "averageSessionDuration",
] as const;
const MAX_DIMENSIONS = 3;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
// GA4 date strings: YYYY-MM-DD, NdaysAgo, today, yesterday.
const GA4_DATE = /^(\d{4}-\d{2}-\d{2}|\d+daysAgo|today|yesterday)$/;

export type Ga4ReportRequest = {
  property: string;
  startDate: string;
  endDate: string;
  dimensions: string[];
  metrics: string[];
  limit: number;
};

export type Ga4ReportResult = {
  rows: Array<{ dims: Record<string, string>; values: Record<string, number> }>;
  rowCount: number;
};

/** Properties used by configured `ga4.sessions:<id>` sources, de-duplicated. */
export function ga4PropertiesFromSources(sources: string[]): string[] {
  const out = new Set<string>();
  for (const s of sources) {
    const m = /^ga4\.sessions:\s*(\d+)$/.exec(s.trim()); // the poller allows a space there too
    if (m) {
      out.add(m[1]);
    }
  }
  return [...out];
}

/** Checks raw RPC params; throws an Error whose message names what is wrong. */
export function parseGa4ReportRequest(
  p: Record<string, unknown> | undefined,
  allowedProperties: string[],
): Ga4ReportRequest {
  const property = typeof p?.property === "string" ? p.property.trim() : "";
  if (!property) {
    throw new Error("ga4.report requires `property`");
  }
  if (!allowedProperties.includes(property)) {
    throw new Error(
      `ga4.report: property ${property} is not used by any configured ga4.sessions metric`,
    );
  }
  const startDate = p?.startDate;
  const endDate = p?.endDate;
  if (typeof startDate !== "string" || !GA4_DATE.test(startDate)) {
    throw new Error("ga4.report: `startDate` must be YYYY-MM-DD, NdaysAgo, today or yesterday");
  }
  if (typeof endDate !== "string" || !GA4_DATE.test(endDate)) {
    throw new Error("ga4.report: `endDate` must be YYYY-MM-DD, NdaysAgo, today or yesterday");
  }
  const dimensions = p?.dimensions ?? [];
  if (!Array.isArray(dimensions) || dimensions.some((d) => typeof d !== "string")) {
    throw new Error("ga4.report: `dimensions` must be an array of strings");
  }
  if (dimensions.length > MAX_DIMENSIONS) {
    throw new Error(`ga4.report: at most ${MAX_DIMENSIONS} dimensions`);
  }
  const badDim = dimensions.find(
    (d) => !(GA4_REPORT_DIMENSIONS as readonly string[]).includes(d as string),
  );
  if (badDim !== undefined) {
    throw new Error(
      `ga4.report: dimension ${String(badDim)} is not allowed (${GA4_REPORT_DIMENSIONS.join(", ")})`,
    );
  }
  const metrics = p?.metrics ?? ["sessions"];
  if (
    !Array.isArray(metrics) ||
    metrics.length === 0 ||
    metrics.some((m) => typeof m !== "string")
  ) {
    throw new Error("ga4.report: `metrics` must be a non-empty array of strings");
  }
  const badMetric = metrics.find(
    (m) => !(GA4_REPORT_METRICS as readonly string[]).includes(m as string),
  );
  if (badMetric !== undefined) {
    throw new Error(
      `ga4.report: metric ${String(badMetric)} is not allowed (${GA4_REPORT_METRICS.join(", ")})`,
    );
  }
  let limit = DEFAULT_LIMIT;
  if (p?.limit !== undefined) {
    if (typeof p.limit !== "number" || !Number.isInteger(p.limit) || p.limit < 1) {
      throw new Error("ga4.report: `limit` must be a positive integer");
    }
    limit = Math.min(p.limit, MAX_LIMIT);
  }
  return {
    property,
    startDate,
    endDate,
    dimensions: [...new Set(dimensions as string[])],
    metrics: [...new Set(metrics as string[])],
    limit,
  };
}

/** Runs one breakdown report and maps GA4's positional rows to named fields. */
export async function fetchGa4Report(req: Ga4ReportRequest): Promise<Ga4ReportResult> {
  const { rows, rowCount } = await runReportRaw(req.property, {
    dateRanges: [{ startDate: req.startDate, endDate: req.endDate }],
    dimensions: req.dimensions.map((name) => ({ name })),
    metrics: req.metrics.map((name) => ({ name })),
    orderBys: [{ metric: { metricName: req.metrics[0] }, desc: true }],
    limit: req.limit,
  });
  return {
    rows: rows.map((r) => ({
      dims: Object.fromEntries(
        req.dimensions.map((name, i) => [name, r.dimensionValues?.[i]?.value ?? ""]),
      ),
      values: Object.fromEntries(
        req.metrics.map((name, i) => [name, Number(r.metricValues?.[i]?.value ?? 0)]),
      ),
    })),
    rowCount,
  };
}
