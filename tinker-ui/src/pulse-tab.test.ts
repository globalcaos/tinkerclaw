// FORK 2026-12-22 (bug-log `pulse-tab-hides-failures`): the Pulse tab when the points of a metric cannot be fetched, or
// never came. The page's own loader, lifted out of app.ts (a browser entry without exports); the answers are invented.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { healthMarker, renderPresenceGraphsHtml } from "./panels/presence-graph.js";
import { dailyTokenGroup } from "./panels/token-users.js";

const srcRoot = ["tinker-ui/src", "src"]
  .map((p) => join(process.cwd(), p))
  .find((p) => existsSync(join(p, "app.ts")))!;
const APP = readFileSync(join(srcRoot, "app.ts"), "utf8");

/** One function or constant of app.ts, `end` closes it; those of the exec panel sit two spaces deep. */
function lift(signature: string, end = "\n  }\n"): string {
  const start = APP.indexOf(signature);
  if (start < 0) {
    throw new Error(`${signature} moved or was renamed`);
  }
  return APP.slice(start, APP.indexOf(end, start) + end.length);
}
const js = ts.transpileModule(
  [
    lift("function bpErrMsg(", "\n}\n"),
    "function page() {",
    "let execKpiLastLoad = 0; let execKpiRetryTimer = null; const MAX_KPI_ATTEMPTS = 1;",
    lift("  const KPI_LABELS:", "\n  };\n"),
    lift("  function deriveKpiPresentation("),
    lift("  function isGraphTemplate("),
    lift("  function renderKpiRow("),
    lift("  async function loadExecKpis("),
    "return loadExecKpis;\n}",
  ].join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } },
).outputText;

type Metric = { updated_at?: number; id: string; template: string; source?: string };
type Point = { ts: number; value: number };
const graph = (id: string): Metric => ({ id, template: "sparkline" });
const figure = (id: string): Metric => ({ id, template: "single-stat" });
const failing = (id: string) => ({
  id,
  state: "stale",
  newestTs: null,
  retiredAt: null,
  reason: "GA4 runReport HTTP 403",
});
/** The page's `req` rejects with what the gateway answered, a plain object. */
const timedOut = () => Promise.reject({ code: "UNAVAILABLE", message: "request timed out" });

/** Loads the tab; `points` answers `control-panel.query`. Returns the text of both sections. */
async function load(
  metrics: Metric[],
  health: unknown[],
  points: (id: string) => Point[] | Promise<Point[]>,
  snapshot = false,
) {
  const body = () => ({ innerHTML: "", dataset: {} as Record<string, string> });
  const kpis = body();
  const graphs = body();
  const scope = {
    ensureExecPanel: () => ({
      querySelector: (q: string) => (q === "#exec-kpis-body" ? kpis : graphs),
    }),
    dailyTokenGroup,
    document: { documentElement: { dataset: { pulseTokens: snapshot ? "snapshot" : undefined } } },
    execTokenGroup: vi.fn(async () => null),
    execAwaitGateway: async () => {},
    req: async (method: string, p: { id: string }) =>
      method === "control-panel.list"
        ? { metrics: metrics.map((m) => ({ ...m, class: "SNAPSHOT" })), health }
        : { observations: await points(p.id) },
    healthMarker,
    renderPresenceGraphsHtml: vi.fn(renderPresenceGraphsHtml),
    attachGraphInteractions: () => {},
    attachPresenceGraphs: () => {},
    renderKpiSparkline: () => "",
    formatKpiAge: (ms: number) => `${Math.round(ms / 60_000)}m`,
    formatKpiNumber: String,
    escapeHtml: (s: string) => s,
  };
  const loadExecKpis = new Function(...Object.keys(scope), `${js}\nreturn page();`)(
    ...Object.values(scope),
  ) as () => Promise<void>;
  await loadExecKpis();
  const text = (html: string) =>
    html
      .replace(/<svg[\s\S]*?<\/svg>|<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  return {
    kpis: text(kpis.innerHTML),
    graphs: text(graphs.innerHTML),
    html: graphs.innerHTML,
    local: scope.execTokenGroup,
    groups: scope.renderPresenceGraphsHtml.mock.calls.at(-1)?.[0] ?? [],
  };
}

describe("the Pulse tab", () => {
  it("renders a single dated daily chart from pushed rows and preserves query failures", async () => {
    const ts = Date.UTC(2026, 11, 24, 12);
    const { graphs, html, local } = await load(
      ["A", "B"].map((name) => ({
        ...graph("graph.tokens.daily." + name),
        source: "daily-tokens:" + name,
        updated_at: name === "A" ? ts : ts + 5000,
      })),
      [],
      (id) => (id.endsWith("A") ? [{ ts, value: 123 }] : timedOut()),
      true,
    );
    expect(local).not.toHaveBeenCalled();
    expect(html.match(/data-group="tokens"/g)).toHaveLength(1);
    expect(html).toContain(new Date(ts).toISOString());
    expect(graphs).toContain("per day · log scale");
    expect(graphs).toContain("not loaded");
  });

  it("never queries pushed rows on a default installation and still calls its report", async () => {
    const query = vi.fn(() => []);
    const { local, html } = await load(
      [{ ...graph("graph.tokens.daily.a"), source: "daily-tokens:A" }],
      [],
      query,
    );
    expect(local).toHaveBeenCalledOnce();
    expect(query).not.toHaveBeenCalled();
    expect(html).not.toContain('data-group="tokens"');
  });

  it("does not fall back to another report while a snapshot is empty", async () => {
    const { local, html } = await load(
      [{ ...graph("graph.tokens.daily.a"), source: "daily-tokens:A" }],
      [],
      () => [],
      true,
    );
    expect(html).toContain("No token data yet.");
    expect(local).not.toHaveBeenCalled();
    expect(html).not.toContain('data-group="tokens"');
  });

  it("distinguishes a reported zero from a missing day and ignores an invalid timestamp", async () => {
    const { html } = await load(
      [{ ...graph("graph.tokens.daily.a"), source: "daily-tokens:A", updated_at: 1e30 }],
      [],
      () => [{ ts: Date.UTC(2026, 11, 26, 12), value: 0 }],
      true,
    );
    expect(html).toContain('data-group="tokens"');
    expect(html).not.toContain("pg-updated");
    expect(html).not.toContain("No token data yet.");
  });

  it("shows a failed snapshot without drawing a false zero", async () => {
    const { graphs, html } = await load(
      [{ ...graph("graph.tokens.daily.a"), source: "daily-tokens:A" }],
      [],
      timedOut,
      true,
    );
    expect(graphs).toContain("not loaded");
    expect(html).not.toMatch(/NaN|Infinity|<circle[^>]*data-sid/);
  });

  it("keeps the configured site order and hides empty axes until a count is reported", async () => {
    const metrics = ["a.example.org", "b.example.org"].map((host, i) => ({
      ...graph("graph.website.public." + host),
      source: "public-site:|Tag pending|" + (1 - i),
    }));
    const empty = await load(metrics, [], () => [], true);
    const labels = (result: typeof empty) =>
      result.groups.find((g) => g.key === "website")?.series.map((line) => line.label);
    expect(labels(empty)).toEqual(["b.example.org", "a.example.org"]);
    expect(empty.html).toContain('class="pg-body" hidden');
    const regular = await load(metrics, [], () => []);
    expect(labels(regular)).toEqual(["a.example.org", "b.example.org"]);
    expect(regular.html).not.toContain('class="pg-body" hidden');
    const active = await load(
      metrics,
      [],
      (id) => (id.endsWith(".a.example.org") ? [{ ts: Date.UTC(2026, 11, 26), value: 0 }] : []),
      true,
    );
    expect(labels(active)).toEqual(["b.example.org", "a.example.org"]);
    expect(active.html).toContain('circle data-sid="1"');
    expect(active.html).not.toContain('circle data-sid="0"');
    expect(active.html).not.toMatch(/pg-site|pg-legend|example\.org/);
    expect(active.html).toContain('class="pg-body"');
    expect(active.html).not.toContain('class="pg-body" hidden');
  });

  it("keeps separate visit series and hover labels without a legend or captions", async () => {
    const { graphs, html, groups } = await load(
      [
        { ...graph("graph.website.public.example.org"), source: "public-site:|Tag pending" },
        {
          ...graph("graph.webrequests.public.example.org"),
          source: "public-site:2026-12-27|Origin logs",
        },
      ],
      [],
      (id) =>
        id.startsWith("graph.webrequests.") ? [{ ts: Date.UTC(2026, 11, 27), value: 7 }] : [],
    );
    expect(graphs).toContain("GA4 sessions");
    expect(groups.find((g) => g.key === "website")?.series[0]).toMatchObject({
      label: "example.org",
      points: [],
    });
    expect(graphs).toContain("filtered page requests");
    expect(groups.find((g) => g.key === "webrequests")?.series[0]).toMatchObject({
      label: "example.org",
      points: [{ value: 7 }],
    });
    // 2026-12-28: daily visits as a 7-day moving average, said in one line under each site chart.
    for (const key of ["website", "webrequests"]) {
      const grp = groups.find((g) => g.key === key);
      expect(grp?.title).toContain("7-day average");
      expect(grp?.note).toContain("less than 7 days");
      expect(grp?.series[0]).toMatchObject({ movingAverage: 7 });
      expect(grp?.series[0].cumulative).toBeUndefined();
    }
    expect(html).not.toMatch(
      /pg-site|pg-legend|example\.org|Counting since|Cumulative (sessions|origin)/,
    );
  });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says that the points of a graph could not be loaded, not that no graph is configured", async () => {
    const { graphs } = await load([graph("graph.website.visits")], [], timedOut);
    expect(graphs).toContain("Website ⚠ not loaded: request timed out");
  });

  it("counts a line that could not be loaded beside the lines that are drawn", async () => {
    const { graphs } = await load(
      [graph("graph.moltbook.comments"), graph("graph.moltbook.followers")],
      [],
      (id) => (id.endsWith("comments") ? timedOut() : [{ ts: Date.now(), value: 3 }]),
    );
    expect(graphs).toContain("⚠ 1 of 2 lines: not loaded: request timed out");
  });

  it("says why a graph has no point yet when its source has failed since the start", async () => {
    const id = "graph.website.visits";
    const { graphs } = await load([graph(id)], [failing(id)], () => []);
    expect(graphs).toContain("⚠ no data yet: GA4 runReport HTTP 403");
  });

  it("says why a figure has no value; a new one waits for its first poll", async () => {
    const [refused, unread, fresh] = [
      "kpi.github.stars",
      "kpi.github.forks",
      "kpi.npm.downloads.weekly",
    ];
    const { kpis } = await load(
      [figure(refused), figure(unread), figure(fresh)],
      [failing(refused)],
      (id) => (id === unread ? timedOut() : []),
    );
    expect(kpis).toContain("GitHub stars ⚠ no data yet: GA4 runReport HTTP 403");
    expect(kpis).toContain("Forks ⚠ not loaded: request timed out");
    expect(kpis).toContain("npm weekly pending first poll…");
    expect(kpis.match(/pending first poll/g)).toHaveLength(1);
  });
});
