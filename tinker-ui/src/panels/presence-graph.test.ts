/**
 * FORK 2026-09-10 — Pulse graphs: linked X axis + pointer reorder.
 *
 * The owner: stretch every chart to the longest series, then zoom/pan one and
 * the rest follow; drag the cards to change their order. These specs pin
 * the helpers the UI calls; the SVG paint is a look, not a string match.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  applyLinkX,
  attachPresenceGraphs,
  healthMarker,
  loadLinkX,
  longestRange,
  PG_LINK_KEY,
  PG_ORDER_KEY,
  renderPresenceGraphsHtml,
  resetPresenceGraphStateForTests,
  seriesPoints,
  type GGroup,
} from "./presence-graph";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 5, 1, 12); // 2026-06-01 noon UTC
const T1 = T0 + 10 * DAY;
const T2 = T0 + 100 * DAY;

function group(key: string, tStart: number, tEnd: number): GGroup {
  return {
    key,
    title: key,
    series: [
      {
        id: key,
        label: key,
        points: [
          { ts: tStart, value: 1 },
          { ts: tEnd, value: 2 },
        ],
      },
    ],
  };
}

afterEach(() => {
  resetPresenceGraphStateForTests();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("longestRange", () => {
  it("is the union of every loaded group — the longest series wins", () => {
    const html = renderPresenceGraphsHtml([group("short", T1, T1 + DAY), group("long", T0, T2)]);
    expect(html).toContain('data-group="short"');
    const r = longestRange();
    expect(r.t0).toBeLessThanOrEqual(T0 + DAY);
    expect(r.t1).toBeGreaterThanOrEqual(T2 - DAY);
    expect(r.t1 - r.t0).toBeGreaterThan(80 * DAY);
  });
});

describe("applyLinkX", () => {
  it("persists the toggle and stretches every chart to the longest span", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    root.innerHTML = renderPresenceGraphsHtml([
      group("short", T1, T1 + DAY),
      group("long", T0, T2),
    ]);
    attachPresenceGraphs(root);
    applyLinkX(root, true);
    expect(loadLinkX()).toBe(true);
    expect(localStorage.getItem(PG_LINK_KEY)).toBe("1");
    const svgs = [...root.querySelectorAll("svg.pg-svg")];
    expect(svgs.length).toBe(2);
    // Linked render shares x-tick labels — both charts now cover months, not days.
    const labels = svgs.map((s) =>
      [...s.querySelectorAll(".pg-xlab")].map((t) => t.textContent).join("|"),
    );
    expect(labels[0]).toBe(labels[1]);
    applyLinkX(root, false);
    expect(loadLinkX()).toBe(false);
  });
});

describe("pointer reorder", () => {
  it("moves a card and persists the new order", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    root.innerHTML = renderPresenceGraphsHtml([
      group("a", T0, T1),
      group("b", T0, T1),
      group("c", T0, T1),
    ]);
    attachPresenceGraphs(root);
    const cards = () =>
      [...root.querySelectorAll<HTMLElement>(".pg-chart")].map((c) => c.dataset.group);
    expect(cards()).toEqual(["a", "b", "c"]);
    const a = root.querySelector<HTMLElement>('.pg-chart[data-group="a"]')!;
    const head = a.querySelector(".pg-head") as HTMLElement;
    // jsdom has no layout / elementFromPoint, so the pointer handler only
    // flips `moved` on the 4px threshold; we apply the DOM move ourselves
    // and let pointerup persist whatever order is now in the container.
    head.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, clientY: 10, button: 0, pointerId: 1 }),
    );
    root.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientY: 240, clientX: 0, pointerId: 1 }),
    );
    root.insertBefore(a, null);
    root.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    expect(JSON.parse(localStorage.getItem(PG_ORDER_KEY) || "[]")).toEqual(["b", "c", "a"]);
  });
});

describe("seriesPoints cumulative", () => {
  it("running-sums daily deltas the way views/clones already do", () => {
    const pts = seriesPoints({
      id: "graph.activity.commits",
      label: "commits",
      cumulative: true,
      points: [
        { ts: T0, value: 2 },
        { ts: T0 + DAY, value: 0 },
        { ts: T0 + 2 * DAY, value: 5 },
      ],
    });
    expect(pts.map((p) => p.value)).toEqual([2, 2, 7]);
  });
});

describe("seriesPoints moving average", () => {
  it("averages the trailing 7 days, and fewer when fewer exist", () => {
    const values = [7, 0, 14, 0, 0, 0, 0, 21];
    const pts = seriesPoints({
      id: "graph.website.public.example.org",
      label: "example.org",
      movingAverage: 7,
      points: values.map((value, i) => ({ ts: T0 + i * DAY, value })),
    });
    expect(pts.map((p) => p.value)).toEqual([7, 3.5, 7, 5.25, 4.2, 3.5, 3, 5]);
  });
  it("leaves a missing day out instead of counting it as zero", () => {
    const pts = seriesPoints({
      id: "graph.website.public.example.org",
      label: "example.org",
      movingAverage: 7,
      points: [
        { ts: T0, value: 4 },
        { ts: T0 + 3 * DAY, value: 8 },
        { ts: T0 + 9 * DAY, value: 2 },
      ],
    });
    expect(pts.map((p) => p.value)).toEqual([4, 6, 5]);
  });
});

// FORK 2026-11-21 — a graph line that stops says so in the chart header.
describe("health marker", () => {
  const NOW = Date.UTC(2026, 10, 21, 12);
  const ok = { state: "ok" as const, newestTs: NOW - DAY, retiredAt: null, reason: null };
  const stale = (since: number, reason: string | null) => ({
    state: "stale" as const,
    newestTs: since,
    retiredAt: null,
    reason,
  });

  it("a healthy graph has no marker", () => {
    expect(healthMarker([{ label: "views", health: ok }], NOW)).toBeNull();
    expect(healthMarker([{ label: "views" }], NOW)).toBeNull();
    const g = { ...group("g", T0, T1), marker: undefined };
    expect(renderPresenceGraphsHtml([g])).not.toContain("pg-health");
  });

  it("a stopped graph reads 'no data since <date>: <reason>' in its header", () => {
    const m = healthMarker(
      [
        {
          label: "subscribers",
          health: stale(
            Date.UTC(2026, 9, 18, 9),
            'no credential configured for "youtubeApiKeyFile"',
          ),
        },
        {
          label: "views",
          health: stale(
            Date.UTC(2026, 9, 18, 9),
            'no credential configured for "youtubeApiKeyFile"',
          ),
        },
      ],
      NOW,
    )!;
    expect(m.kind).toBe("stale");
    expect(m.text).toBe('⚠ no data since 18 Oct: no credential configured for "youtubeApiKeyFile"');
    const html = renderPresenceGraphsHtml([{ ...group("youtube", T0, T1), marker: m }]);
    expect(html).toContain('class="pg-health pg-health-stale"');
    expect(html).toContain("⚠ no data since 18 Oct");
  });

  it("only some lines stopped: counts them, dates the oldest, lists each in the tooltip", () => {
    const m = healthMarker(
      [
        { label: "a", health: ok },
        { label: "b", health: stale(Date.UTC(2026, 9, 29, 12), "x".repeat(90)) },
        { label: "c", health: stale(Date.UTC(2026, 8, 17, 12), null) },
      ],
      NOW,
    )!;
    expect(m.text).toBe("⚠ 2 of 3 lines: no data since 17 Sep");
    expect(m.title.split("\n")).toHaveLength(2);
    expect(m.title).toContain("b: no data since 29 Oct: " + "x".repeat(90));
  });

  it("a line ended on purpose reads 'ended <date>' and never warns", () => {
    const ended = {
      state: "ended" as const,
      newestTs: NOW - 60 * DAY,
      retiredAt: Date.UTC(2026, 9, 1, 12),
      reason: null,
    };
    expect(healthMarker([{ label: "a", health: ended }], NOW)).toEqual({
      kind: "ended",
      text: "ended 1 Oct",
      title: "a: ended 1 Oct",
    });
    expect(
      healthMarker(
        [
          { label: "a", health: ended },
          { label: "b", health: ok },
        ],
        NOW,
      )!.text,
    ).toBe("1 line ended");
  });
});
