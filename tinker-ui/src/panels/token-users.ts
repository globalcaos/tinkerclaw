// FORK 2026-11-18 (requested: in the left HUD with the graphs, a graph comparing the model tokens
// the other people spent; then a time graph with a coloured line per person, like the other Pulse
// graphs; 2026-11-20: cumulative, starting again every Monday at 07:00, and the same chart on the
// owner's own agent with his own use next to the others'; 2026-12-16: tokens per day, no running
// total, no weekly reset, on a logarithmic Y axis).
//
// The "Tokens per person" chart in the Graphs section of the 🎯 HUD's Pulse tab, drawn by the same
// renderer as every other Pulse graph (presence-graph.ts): one coloured line per person, one point
// per day, zoom, pan, hover and the shared time link. Each point is the tokens that person spent
// on that day. The Y axis is logarithmic (a tick per power of ten), so a day of 50 k and a day of
// 100 M both read on one chart; a day with no use sits on the bottom line. The chart opens on the
// last two weeks; zooming out reaches the older days. (2026-11-20 to 2026-12-16 it was a running
// total that restarted every Monday; the owner replaced it with this.)
//
// Data, by where the page runs:
//   - behind the hive door, for an admin: /tinker/door/api/usage (scripts/hive-door/usage.mjs).
//     The admin looking is left out; every active person has a line, also at zero.
//   - with no door (one person's own agent): /api/usage on the page's own server, when that server
//     has it. Its report marks the owner's row `self`. All lines share one axis
//     (the owner, 2026-11-20), so the sizes compare directly, even when one line is far above.

import type { GGroup } from "./presence-graph.ts";

export type TokenRow = {
  id: string;
  name: string;
  status: string | null;
  /** Tokens on each day of `days`. */
  daily: number[];
  /** The owner of the agent the page runs on (single-user mode). */
  self?: boolean;
};
export type TokenReport = {
  generatedAt: string;
  today: string;
  timeZone?: string;
  /** Sent by the server for the old weekly total; the chart no longer uses it. */
  reset?: { weekday: number; hour: number };
  days: string[];
  rows: TokenRow[];
  ledger: { found: boolean; calls: number; since: string | null };
};

/** The first view: the last two weeks. */
const FIRST_VIEW_DAYS = 14;

/**
 * The report for this page. "door": the hive door's admin route; a failure throws. "local": the
 * page's own server; a server without the route (any answer that is not a report) is simply
 * `null`, so a host that never had it shows no chart and logs nothing.
 */
export async function fetchTokenReport(source: "door" | "local"): Promise<TokenReport | null> {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const base = source === "door" ? "/tinker/door/api/usage" : "/api/usage";
  const res = await fetch(`${base}?tz=${encodeURIComponent(zone)}`, { credentials: "same-origin" });
  const json = (await res.json().catch(() => null)) as (TokenReport & { error?: string }) | null;
  const isReport = Boolean(json && Array.isArray(json.rows) && Array.isArray(json.days));
  if (res.ok && isReport) {
    return json;
  }
  if (source === "local") {
    return null;
  }
  throw new Error(json?.error || (res.ok ? "not a usage report" : `HTTP ${res.status}`));
}

/** Noon UTC of a "YYYY-MM-DD" day: the graph files one point per UTC day, and noon keeps the date. */
function dayTs(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y, m - 1, d, 12);
}

/**
 * The report as one Pulse graph: a line per person in the report's order (the order people were
 * added, so a person keeps their colour). null when there is nothing to draw.
 */
export function tokenUsageGroup(report: TokenReport): GGroup | null {
  if (!report.ledger.found || !report.rows.length || !report.days.length) {
    return null;
  }
  return dailyTokenGroup(
    report.rows.map((r) => ({
      id: `tokens.${r.id}`,
      label: r.status && r.status !== "active" ? `${r.name} (${r.status})` : r.name,
      points: report.days.map((day, i) => ({ ts: dayTs(day), value: r.daily[i] ?? 0 })),
    })),
  );
}

/** A hosted panel can receive already dated, daily points through its own Pulse store. */
export function dailyTokenGroup(series: GGroup["series"]): GGroup {
  return {
    key: "tokens",
    title: "Tokens per person",
    accent: "per day · log scale",
    first: true,
    spanDays: FIRST_VIEW_DAYS,
    logY: true,
    series,
  };
}
