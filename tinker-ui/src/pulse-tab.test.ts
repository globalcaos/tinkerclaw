// FORK 2026-12-22 (bug-log `pulse-tab-hides-failures`): the Pulse tab when the points of a metric cannot be fetched, or
// never came. The page's own loader, lifted out of app.ts (a browser entry without exports); the answers are invented.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { healthMarker, renderPresenceGraphsHtml } from "./panels/presence-graph.js";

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

type Metric = { id: string; template: string };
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
) {
  const body = () => ({ innerHTML: "", dataset: {} as Record<string, string> });
  const kpis = body();
  const graphs = body();
  const scope = {
    ensureExecPanel: () => ({
      querySelector: (q: string) => (q === "#exec-kpis-body" ? kpis : graphs),
    }),
    execTokenGroup: async () => null,
    execAwaitGateway: async () => {},
    req: async (method: string, p: { id: string }) =>
      method === "control-panel.list"
        ? { metrics: metrics.map((m) => ({ ...m, class: "SNAPSHOT" })), health }
        : { observations: await points(p.id) },
    healthMarker,
    renderPresenceGraphsHtml,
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
  return { kpis: text(kpis.innerHTML), graphs: text(graphs.innerHTML) };
}

describe("the Pulse tab", () => {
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
