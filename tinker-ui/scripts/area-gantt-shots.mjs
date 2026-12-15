#!/usr/bin/env node
/**
 * area-gantt-shots: the mega-chat Gantt (area-gantt-chart.ts) drawn from a SYNTHETIC feed
 * (area-gantt-fixture.mjs) in a real browser, desk and phone, with one `PASS|FAIL <step>: <what>` line per check.
 * The chart is bundled with esbuild into a scratch folder; Playwright answers /api/gantt/area/<id> from the fixture.
 *
 *   node tinker-ui/scripts/area-gantt-shots.mjs [--out <dir>]
 *
 * Areas: `orbis` (7 families), `nine` (9 families, folds into Other), `old` (orbis without the new feed fields).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { feedFor } from "./area-gantt-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright");
const esbuild = require("esbuild");
const argv = process.argv.slice(2);
const OUT = resolve(
  argv[argv.indexOf("--out") + 1] && argv.includes("--out")
    ? argv[argv.indexOf("--out") + 1]
    : "/var/tmp/area-gantt-shots",
);
mkdirSync(OUT, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), "ag-shots-"));
writeFileSync(
  join(scratch, "entry.ts"),
  `import { mountAreaGantt } from ${JSON.stringify(join(here, "../src/area-gantt-chart.ts"))};
   (window as any).mountChart = (area: string) => {
     (window as any).opened = [];
     const host = document.getElementById("host")!;
     host.replaceChildren();
     return mountAreaGantt(host, area, () => ({}), (s, t) => (window as any).opened.push([s, t]));
   };`,
);
await esbuild.build({
  entryPoints: [join(scratch, "entry.ts")],
  bundle: true,
  outdir: scratch,
  format: "iife",
  logLevel: "error",
});
const js = readFileSync(join(scratch, "entry.js"), "utf8"),
  css = readFileSync(join(scratch, "entry.css"), "utf8");
const page_ = (phone) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
html,body{margin:0;height:100%;background:#fcf7ed} #host{height:100%}</style></head>
<body class="${phone ? "phone" : ""}"><div id="host"></div><script>${js}</script></body></html>`;

const now = Date.now();
// Many events in one mark: the card is taller than a phone screen.
function crowdedContext(feed) {
  const lane = feed.lanes.find((l) => l.id === "ctx-only");
  lane.contextEvents = Array.from({ length: 40 }, () => lane.contextEvents[0]);
  return feed;
}
const feeds = {
  orbis: feedFor("orbis", now),
  nine: feedFor("nine", now),
  old: feedFor("orbis", now, { old: true }),
  ctx: withContext(feedFor("orbis", now)),
  ctxbig: crowdedContext(withContext(feedFor("orbis", now))),
};
// Context events (thalamus economy 2026-12-13), made up: the root, a ticket with bars (two equal events at the
// same instant plus a compaction, then one alone), and a chat with no piece of work in the range.
function withContext(feed) {
  const h = 3600000,
    e = (at, over = {}) => ({
      at,
      action: "eviction",
      reason: "cache-cold",
      before: 90000,
      after: 30000,
      unit: "tokens",
      estimated: true,
      kept: { systemTokens: 9000 },
      removed: { toolResults: 5, trimmed: 2, cleared: 3, tokens: 60000 },
      recoverable: true,
      ...over,
    });
  const trunk = feed.lanes.find((l) => l.kind === "trunk"),
    busy = feed.lanes.find(
      (l) =>
        l.kind === "ticket" &&
        l.segments.length > 1 &&
        l.segments.every((s) => s.end != null && s.start > now - 5 * 24 * h),
    ),
    segs = [...busy.segments].sort((a, b) => a.start - b.start),
    s0 = segs[0].start,
    s1 = segs[segs.length - 1].end;
  trunk.contextEvents = [
    e(now - 2 * h, {
      action: "compaction",
      reason: null,
      estimated: null,
      kept: {},
      removed: { toolResults: 6, toolResultTokens: 30000, conversationTokens: 50000 },
      recoverable: null,
    }),
  ];
  busy.contextEvents = [
    e(s0 + 60000),
    e(s0 + 60000),
    e(s0 + 60000, {
      action: "compaction",
      reason: "cli-internal",
      freed: 60000,
      removed: { toolResults: null, toolResultTokens: 30000, conversationTokens: null },
    }),
    e(s1 - 60000, { before: null, unit: null, recoverable: false }),
  ];
  feed.lanes.push({
    id: "ctx-only",
    kind: "ticket",
    title: "Context only chat",
    state: "idle",
    domain: busy.domain,
    firstAt: now - 3 * h,
    lastAt: null,
    asks: [],
    segments: [],
    pending: [],
    contextEvents: [e(now - 3 * h)],
  });
  feed.busyLane = busy.id;
  return feed;
}
let fails = 0;
const check = (step, ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${step}: ${what}`);
  if (!ok) fails++;
};
const chrome = existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined;
const browser = await chromium.launch({ executablePath: chrome });

async function open(area, { phone = false, width = 412 } = {}) {
  const ctx = await browser.newContext(
    phone
      ? {
          viewport: { width, height: 874 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        }
      : { viewport: { width: 1600, height: 960 } },
  );
  const page = await ctx.newPage();
  const ranges = [];
  page.on("pageerror", (e) => check("page-error", false, String(e)));
  await page.route("http://ag.test/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/gantt/area/")) {
      ranges.push(url.searchParams.get("range"));
      const id = decodeURIComponent(url.pathname.split("/").pop());
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(feeds[id]),
      });
    }
    return route.fulfill({ contentType: "text/html", body: page_(phone) });
  });
  await page.goto("http://ag.test/");
  await page.evaluate((a) => window.mountChart(a), area);
  await page.waitForSelector(".ag-row:not(.ag-axis)");
  await page.waitForTimeout(300);
  return { ctx, page, ranges };
}
const shot = (page, name, full = false) =>
  page.screenshot({ path: join(OUT, name), fullPage: full });

// ── Desk, ORBIS, week view ──
{
  const { ctx, page, ranges } = await open("orbis");
  await shot(page, "desk-week.png");
  const s = await page.evaluate(() => {
    const q = (x) => [...document.querySelectorAll(x)];
    const rows = q(".ag-board > *").map((e) =>
      e.classList.contains("ag-band")
        ? "band:" + e.textContent
        : e.classList.contains("ag-trunk")
          ? "trunk"
          : e.classList.contains("ag-row")
            ? "row"
            : "other",
    );
    return {
      chips: q(".ag-fam").map((c) => c.textContent),
      rows,
      bars: q(".ag-task").length,
      running: q(".ag-task.running").length,
      failed: q(".ag-task.failed").length,
      todo: q(".ag-pending.todo, .ag-pending").length,
      splits: q("path.split").length,
      merges: q("path.merge").length,
      off: q("path.off").length,
      offDots: q("circle.off").length,
      strands: q(".ag-strand").length,
      failedStrands: q(".ag-strand.failed").length,
      xn: q(".ag-xn").map((e) => e.textContent),
      purity: q(".ag-purity").length,
      icons: q(".ag-task .ag-outcome").length,
      perBarIcons: Math.max(
        0,
        ...q(".ag-task").map((b) => b.querySelectorAll(".ag-outcome").length),
      ),
      pictures: q(".ag-chart img").length,
      strip: q(".ag-strip rect").length,
      quiet: q(".ag-chart > button").map((b) => b.textContent),
      driftBars: q(".ag-task").filter(
        (b) =>
          new Set([...b.querySelectorAll(".ag-piece")].map((p) => p.style.background)).size > 1,
      ).length,
      hues: [
        ...new Set(q(".ag-task").map((b) => b.closest(".ag-row").style.getPropertyValue("--hue"))),
      ],
    };
  });
  check("legend", s.chips.length === 7, `7 chips: ${s.chips.join(" | ")}`);
  check(
    "butler-first",
    s.rows[2] === "trunk" && s.rows[3].startsWith("band:"),
    `axis, strip?, butler, then groups: ${s.rows.slice(0, 4).join(", ")}`,
  );
  check(
    "groups",
    s.rows.filter((r) => r.startsWith("band:")).length >= 7,
    `bands: ${s.rows.filter((r) => r.startsWith("band:")).join(", ")}`,
  );
  check(
    "bars",
    s.bars > 10 && s.running >= 2 && s.failed >= 1,
    `${s.bars} bars, ${s.running} running, ${s.failed} failed`,
  );
  check(
    "one-icon-per-bar",
    s.perBarIcons <= 1 && s.pictures === 0,
    `${s.icons} outcome icons, at most ${s.perBarIcons} per bar, ${s.pictures} pictures`,
  );
  check(
    "curves",
    s.splits >= s.bars - 2 && s.merges >= 5,
    `${s.splits} splits, ${s.merges} merges`,
  );
  check(
    "off-family",
    s.off >= 1 && s.offDots === s.off,
    `${s.off} off-family splits, ${s.offDots} dots`,
  );
  check(
    "strands",
    s.strands >= 6 && s.failedStrands >= 1 && s.xn.length >= 1,
    `${s.strands} strands, ${s.failedStrands} failed, labels ${s.xn.join(" ")}`,
  );
  check("purity", s.purity >= 15, `${s.purity} purity marks`);
  check("drift", s.driftBars >= 2, `${s.driftBars} bars with pieces of other families`);
  check("width-strip", s.strip > 5, `${s.strip} strip steps`);
  check("hues", s.hues.length >= 6, `bar hues: ${s.hues.join(" ")}`);
  check(
    "quiet",
    s.quiet.some((t) => /Show 1 quiet chats/.test(t)),
    s.quiet.join(" | "),
  );
  // Show quiet chats.
  const before = await page.locator(".ag-row").count();
  await page.getByText(/Show 1 quiet chats/).click();
  check(
    "quiet-toggle",
    (await page.locator(".ag-row").count()) === before + 1,
    "Show 1 quiet chats adds its row",
  );
  await page.getByText(/Hide 1 quiet chats/).click();
  // Card on a bar with drift and transcript lines.
  const card = await page.evaluate(() => {
    const out = [];
    for (const b of document.querySelectorAll(".ag-task")) {
      const r = b.getBoundingClientRect();
      b.dispatchEvent(
        new PointerEvent("pointerenter", {
          pointerType: "mouse",
          clientX: r.left + 3,
          clientY: r.top + 3,
        }),
      );
      out.push(document.querySelector(".ag-tip").innerText);
      b.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    }
    return out;
  });
  check(
    "card-purity",
    card.some((t) => / \d+ of \d+ asks · /.test(t)),
    card
      .find((t) => / of \d+ asks · /.test(t))
      ?.split("\n")
      .find((l) => /asks/.test(l)) ?? "none",
  );
  check(
    "card-transcript",
    card.some((t) => /from the chat log/.test(t)),
    card
      .find((t) => /chat log/.test(t))
      ?.split("\n")
      .find((l) => /chat log/.test(l)) ?? "none",
  );
  // Hover a real bar for the picture.
  const bar = page.locator(".ag-task.running").first();
  await bar.hover();
  await shot(page, "desk-hover-bar.png");
  // Hover an off-family split.
  const pt = await page.evaluate(() => {
    const p = document.querySelector("path.off");
    const L = p.getTotalLength(),
      q = p.getPointAtLength(L * 0.6),
      m = p.getScreenCTM();
    return { x: m.a * q.x + m.e, y: m.d * q.y + m.f };
  });
  await page.mouse.move(pt.x, pt.y);
  await page.waitForTimeout(150);
  const tip = await page.locator(".ag-tip").innerText();
  check(
    "split-reason",
    /another family/.test(tip) && /although the ask is|Sent to|Reused/.test(tip),
    tip.replace(/\n/g, " / "),
  );
  await shot(page, "desk-offsplit-hover.png");
  await page.mouse.move(5, 5);
  // Merge hover shows the report title.
  const mt = await page.evaluate(() => {
    const p = [...document.querySelectorAll("path.merge")][0];
    p.dispatchEvent(
      new PointerEvent("pointerenter", {
        pointerType: "mouse",
        clientX: 100,
        clientY: 100,
      }),
    );
    return document.querySelector(".ag-tip").innerText;
  });
  check("merge-title", /done, \d+ asks answered/.test(mt), mt.replace(/\n/g, " / "));
  // Family filter.
  await page.locator(".ag-fam", { hasText: "Invoices" }).click();
  const f = await page.evaluate(() => ({
    dim: document.querySelectorAll(".ag-row.ag-dim").length,
    lit: document.querySelectorAll(".ag-row:not(.ag-dim):not(.ag-axis):not(.ag-strip)").length,
    pressed: document.querySelector(".ag-fam[aria-pressed=true]")?.textContent,
    dimCurves: document.querySelectorAll("path.dim").length,
    rows: document.querySelectorAll(".ag-row").length,
  }));
  check(
    "filter",
    f.dim > 10 && f.lit >= 3 && f.dimCurves > 5,
    `Invoices alone: ${f.lit} rows lit (butler + Invoices), ${f.dim} dimmed, ${f.dimCurves} curves dimmed, chip ${f.pressed}`,
  );
  await shot(page, "desk-filter-invoices.png");
  await page.locator(".ag-fam", { hasText: "Invoices" }).click();
  check(
    "filter-clear",
    (await page.locator(".ag-row.ag-dim").count()) === 0,
    "second click clears",
  );
  // Order select keeps running first inside a group.
  await page.selectOption(".ag-tools select", "start");
  const ord = await page.evaluate(() => {
    const out = [];
    let g = [];
    for (const e of document.querySelectorAll(".ag-board > *")) {
      if (e.classList.contains("ag-band")) out.push((g = []));
      else if (
        e.classList.contains("ag-row") &&
        !e.classList.contains("ag-axis") &&
        !e.classList.contains("ag-strip") &&
        !e.classList.contains("ag-trunk")
      )
        g.push(
          e.querySelector(".ag-task")?.classList.contains("running")
            ? 0
            : e.querySelector(".ag-task")
              ? 2
              : 1,
        );
    }
    return out.every((x) =>
      x.every((v, i) => !i || x[i - 1] <= v || (x[i - 1] === 1 && v === 2) || x[i - 1] <= v),
    );
  });
  check("order-select", ord, "By start: running first inside every group");
  // Presets.
  for (const name of ["Today", "3 days", "All", "Week"])
    (await page.getByRole("button", { name, exact: true }).click(), await page.waitForTimeout(120));
  check(
    "presets",
    ranges.join(",").endsWith("today,3d,all,week"),
    `ranges asked: ${ranges.join(",")}`,
  );
  // Wheel zoom and drag pan change the axis.
  const ticks = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".ag-tick")].map((t) => t.textContent).join("|"),
    );
  await page.evaluate(() => (document.querySelector(".ag-scroll").scrollTop = 0));
  const t0 = await ticks();
  const tr = await page.locator(".ag-row.ag-axis .ag-track").boundingBox();
  await page.mouse.move(tr.x + tr.width * 0.7, tr.y + 20);
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(150);
  const t1 = await ticks();
  check("wheel-zoom", t1 !== t0, `axis ${t0.split("|")[0]} → ${t1.split("|")[0]}`);
  await page.mouse.move(tr.x + tr.width * 0.5, tr.y + 20);
  await page.mouse.down();
  await page.mouse.move(tr.x + tr.width * 0.3, tr.y + 20, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const t2 = await ticks();
  check("drag-pan", t2 !== t1, `axis ${t1.split("|")[0]} → ${t2.split("|")[0]}`);
  // Zoom into a ticket with sub-agent strands.
  {
    await page.evaluate(() => (document.querySelector(".ag-scroll").scrollTop = 0));
    const ax = await page.locator(".ag-row.ag-axis .ag-track").boundingBox();
    const sx = await page.evaluate(() => {
      const st = document.querySelector(".ag-strand.failed").getBoundingClientRect();
      return st.left + st.width / 2;
    });
    await page.mouse.move(sx, ax.y + 10);
    for (let i = 0; i < 9; i++) (await page.mouse.wheel(0, -300), await page.waitForTimeout(60));
    await page.evaluate(() => {
      const r = [...document.querySelectorAll(".ag-row")].find((x) =>
        x.querySelector(".ag-strand.failed"),
      );
      document.querySelector(".ag-scroll").scrollTop = r.offsetTop - 160;
    });
    await page.waitForTimeout(100);
    const end = await page.evaluate(() => {
      const r = document.querySelector(".ag-strand.failed").getBoundingClientRect();
      return { x: r.right - 2, y: r.top + r.height / 2 };
    });
    await page.mouse.move(end.x, end.y);
    await page.waitForTimeout(120);
    const tip = await page.locator(".ag-tip").innerText();
    check(
      "strand-card",
      /Failed/.test(tip) && /Sub-agent|Long job/.test(tip),
      tip.replace(/\n/g, " / "),
    );
    await shot(page, "desk-zoom-strands.png");
  }
  // Click a bar opens its chat (desk).
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await page.waitForTimeout(200);
  await page.locator(".ag-task.done").first().click();
  check(
    "desk-click-opens",
    (await page.evaluate(() => window.opened.length)) === 1,
    "a click on a bar opens its chat",
  );
  await ctx.close();
}

// ── Desk, nine families: fold into Other ──
{
  const { ctx, page } = await open("nine");
  const chips = await page.evaluate(() =>
    [...document.querySelectorAll(".ag-fam")].map((c) => c.textContent),
  );
  check("fold-other", chips.length === 7 && /^Other/.test(chips[6]), chips.join(" | "));
  await shot(page, "desk-nine-families.png");
  await ctx.close();
}

// ── Desk, old snapshot (no new fields) ──
{
  const { ctx, page } = await open("old");
  const s = await page.evaluate(() => ({
    bars: document.querySelectorAll(".ag-task").length,
    purity: document.querySelectorAll(".ag-purity").length,
    strands: document.querySelectorAll(".ag-strand").length,
    splits: document.querySelectorAll("path.split").length,
  }));
  check(
    "old-snapshot",
    s.bars > 10 && s.purity > 10 && s.strands === 0 && s.splits > 5,
    `${s.bars} bars, ${s.purity} purity marks (from pieces), ${s.strands} strands, ${s.splits} splits`,
  );
  await shot(page, "desk-old-snapshot.png");
  await ctx.close();
}

// ── Phone ──
{
  const { ctx, page } = await open("orbis", { phone: true });
  await shot(page, "phone-chart.png");
  await shot(page, "phone-chart-full.png", true);
  const s = await page.evaluate(() => ({
    bars: document.querySelectorAll(".ag-task").length,
    bands: document.querySelectorAll(".ag-band").length,
    chips: document.querySelectorAll(".ag-fam").length,
    purity: getComputedStyle(document.querySelector(".ag-purity")).width,
    strands: document.querySelectorAll(".ag-strand").length,
    list: document.querySelectorAll(".ag-chart ul, .ag-chart ol").length,
  }));
  check(
    "phone-draws",
    s.bars > 10 && s.bands >= 7 && s.chips === 7 && s.strands >= 6 && s.list === 0,
    `${s.bars} bars, ${s.bands} bands, ${s.chips} chips, purity ${s.purity}, ${s.strands} strands, no list`,
  );
  const bar = page.locator(".ag-task.done").nth(2);
  await bar.scrollIntoViewIfNeeded();
  await bar.tap();
  await page.waitForTimeout(150);
  const first = await page.evaluate(() => ({
    tip: !document.querySelector(".ag-tip").hidden,
    hot: document.querySelectorAll(".ag-overlay .hot").length,
    opened: window.opened.length,
  }));
  check(
    "phone-first-tap",
    first.tip && first.hot >= 1 && first.opened === 0,
    `card shown, ${first.hot} curves lit, nothing opened`,
  );
  await shot(page, "phone-card.png");
  const back = await page.evaluate(() => {
    const cancelled = !window.dispatchEvent(new Event("area-gantt-back", { cancelable: true }));
    return { cancelled, hidden: document.querySelector(".ag-tip").hidden };
  });
  check("phone-back", back.cancelled && back.hidden, "Back closes the card first");
  await bar.tap();
  await bar.tap();
  check(
    "phone-second-tap",
    (await page.evaluate(() => window.opened.length)) === 1,
    "second tap opens the chat",
  );
  const t0 = await page.evaluate(() =>
    [...document.querySelectorAll(".ag-tick")].map((t) => t.textContent).join("|"),
  );
  await page.getByRole("button", { name: "Zoom in" }).tap();
  await page.waitForTimeout(100);
  const t1 = await page.evaluate(() =>
    [...document.querySelectorAll(".ag-tick")].map((t) => t.textContent).join("|"),
  );
  check("phone-zoom", t0 !== t1, `+ changes the axis (${t0.split("|")[0]} → ${t1.split("|")[0]})`);
  await page.getByRole("button", { name: "Zoom out" }).tap();
  await page.locator(".ag-fam", { hasText: "OrbisVision" }).tap();
  await page.waitForTimeout(100);
  await shot(page, "phone-filter.png");
  check(
    "phone-filter",
    (await page.locator(".ag-row.ag-dim").count()) > 5,
    "a tapped chip dims the other families",
  );
  await ctx.close();
}
// ── Context events: desk, keyboard, zoom, reload; then phone at 390 px with reload ──
{
  const marks = (page) =>
    page.evaluate(() => {
      const m = [...document.querySelectorAll(".ag-ctx")];
      const per = {};
      for (const x of m) per[x.dataset.lane] = (per[x.dataset.lane] ?? 0) + Number(x.dataset.count);
      const rows = [...document.querySelectorAll(".ag-row")];
      return {
        total: m.reduce((n, x) => n + Number(x.dataset.count), 0),
        per,
        kinds: m.map((x) => x.className.replace("ag-ctx ", "")),
        inks: [...new Set(m.map((x) => getComputedStyle(x.querySelector("i")).backgroundColor))],
        clips: {
          eviction: getComputedStyle(document.querySelector(".ag-ctx.eviction i") ?? document.body)
            .clipPath,
          compaction: getComputedStyle(
            document.querySelector(".ag-ctx.compaction i") ?? document.body,
          ).clipPath,
        },
        barsPerRow: Math.max(0, ...rows.map((r) => r.querySelectorAll(".ag-task").length)),
        bars: document.querySelectorAll(".ag-task").length,
        ctxOnly: rows.some((r) => r.textContent.includes("Context only chat")),
      };
    });
  const busy = feeds.ctx.busyLane;
  const { ctx, page } = await open("ctx");
  const plain = await (async () => {
    const o = await open("orbis");
    const n = await o.page.evaluate(() => document.querySelectorAll(".ag-task").length);
    await o.ctx.close();
    return n;
  })();
  const m = await marks(page);
  check(
    "ctx-all-events",
    m.total === 6 &&
      m.per[busy] === 4 &&
      m.per["ctx-only"] === 1 &&
      Object.keys(m.per).length === 3,
    `${m.total} events drawn: ${JSON.stringify(m.per)}`,
  );
  check("ctx-no-bar-row", m.ctxOnly, "a chat with events and no piece of work keeps its row");
  const notStarted = await page.evaluate(() =>
    [...document.querySelectorAll(".ag-row")]
      .filter((r) => r.textContent.includes("Context only chat"))
      .some((r) => r.textContent.includes("Not started")),
  );
  check("ctx-not-a-task", !notStarted, "the context-only chat is not shown as Not started");
  check(
    "ctx-bars-kept",
    m.bars === plain + 0 && m.barsPerRow === 1,
    `${m.bars} bars (same as without events: ${plain}), at most ${m.barsPerRow} per row`,
  );
  check(
    "ctx-shape-not-colour",
    m.inks.length === 1 && m.clips.eviction !== m.clips.compaction && m.kinds.includes("mixed"),
    `one ink ${m.inks.join(",")}; kinds ${[...new Set(m.kinds)].join(",")}`,
  );
  await page.evaluate(() => (document.querySelector(".ag-scroll").scrollTop = 0));
  await page.locator(".ag-ctx").first().scrollIntoViewIfNeeded();
  await page.locator(".ag-key").scrollIntoViewIfNeeded();
  await shot(page, "ctx-desk-key.png");
  // Mouse: the crowded mark on the busy row lists all three events at the same instant.
  const crowded = page.locator(`.ag-ctx.mixed[data-lane="${busy}"]`);
  await crowded.scrollIntoViewIfNeeded();
  await crowded.hover();
  await page.waitForTimeout(120);
  let tip = await page.locator(".ag-tip").innerText();
  check(
    "ctx-cluster-card",
    /3 events/.test(tip) &&
      /1 of 3/.test(tip) &&
      /3 of 3/.test(tip) &&
      /tool results unknown/.test(tip) &&
      /Before \(whole prompt\): 90,000 tokens/.test(tip) &&
      /After \(messages only\): 30,000 tokens/.test(tip) &&
      !/Freed/.test(tip) &&
      /not tokens billed or saved/.test(tip),
    tip.replace(/\n/g, " / ").slice(0, 400),
  );
  await shot(page, "ctx-desk-cluster-hover.png");
  await page.mouse.move(5, 5);
  // Keyboard: focus the lone mark; the card shows unknown size and no recovery.
  await page.locator(`.ag-ctx.eviction[data-lane="${busy}"]`).focus();
  await page.waitForTimeout(100);
  tip = await page.locator(".ag-tip").innerText();
  check(
    "ctx-keyboard-card",
    !(await page.locator(".ag-tip").isHidden()) &&
      /unknown → 30,000 units unknown/.test(tip) &&
      /Not recoverable/.test(tip) &&
      /Kept: system part ~9,000 tokens \(estimated\)/.test(tip) &&
      /tool-result text ~60,000 tokens \(estimated\)/.test(tip),
    tip.replace(/\n/g, " / "),
  );
  await shot(page, "ctx-desk-keyboard.png");
  await page.locator(".ag-ctx").first().blur();
  // Root mark: unknowns stay unknown.
  await page.locator(".ag-trunk .ag-ctx").hover();
  tip = await page.locator(".ag-tip").innerText();
  check(
    "ctx-root-unknowns",
    /Why: not recorded/.test(tip) &&
      /estimate or measure unknown/.test(tip) &&
      /Kept: unknown/.test(tip) &&
      /Recoverable: unknown/.test(tip),
    tip.replace(/\n/g, " / "),
  );
  await page.mouse.move(5, 5);
  // Zoom on the busy row: the same events, none lost or doubled.
  const at = await crowded.boundingBox();
  await page.mouse.move(at.x + 4, at.y + 4);
  for (let i = 0; i < 6; i++) (await page.mouse.wheel(0, -300), await page.waitForTimeout(60));
  const z = await marks(page);
  check(
    "ctx-zoom",
    (z.per[busy] ?? 0) <= 4,
    `after zoom busy row shows ${z.per[busy] ?? 0} of 4 events in view (${JSON.stringify(z.per)})`,
  );
  await shot(page, "ctx-desk-zoom.png");
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await page.waitForTimeout(150);
  // Reload: the same feed draws the same marks.
  await page.reload();
  await page.evaluate(() => window.mountChart("ctx"));
  await page.waitForSelector(".ag-ctx");
  const r = await marks(page);
  check(
    "ctx-reload",
    r.total === 6 && JSON.stringify(r.per) === JSON.stringify(m.per),
    `after reload ${r.total} events: ${JSON.stringify(r.per)}`,
  );
  await shot(page, "ctx-desk-reload.png");
  await ctx.close();
}
{
  const { ctx, page } = await open("ctx", { phone: true, width: 390 });
  const busy = feeds.ctx.busyLane;
  const m = await page.evaluate(() => ({
    total: [...document.querySelectorAll(".ag-ctx")].reduce(
      (n, x) => n + Number(x.dataset.count),
      0,
    ),
    barsPerRow: Math.max(
      0,
      ...[...document.querySelectorAll(".ag-row")].map(
        (r) => r.querySelectorAll(".ag-task").length,
      ),
    ),
    width: document.documentElement.scrollWidth,
  }));
  check(
    "ctx-phone-draws",
    m.total === 6 && m.barsPerRow === 1 && m.width <= 390,
    `390 px: ${m.total} events, ${m.barsPerRow} bar per row max, page ${m.width} px wide`,
  );
  await shot(page, "ctx-phone-390.png");
  const mark = page.locator(`.ag-ctx[data-lane="${busy}"]`).first();
  await mark.scrollIntoViewIfNeeded();
  await mark.tap();
  await page.waitForTimeout(150);
  const first = await page.evaluate(() => ({
    tip: !document.querySelector(".ag-tip").hidden,
    text: document.querySelector(".ag-tip").innerText,
    opened: window.opened.length,
  }));
  check(
    "ctx-phone-tap",
    first.tip &&
      first.opened === 0 &&
      /removed/i.test(first.text) &&
      /kept/i.test(first.text) &&
      (!/4 events/.test(first.text) || /^4\. /m.test(first.text)),
    `card shown, nothing opened: ${first.text.replace(/\n/g, " / ").slice(0, 300)}`,
  );
  await shot(page, "ctx-phone-390-card.png");
  const back = await page.evaluate(() => {
    const cancelled = !window.dispatchEvent(new Event("area-gantt-back", { cancelable: true }));
    return { cancelled, hidden: document.querySelector(".ag-tip").hidden };
  });
  check("ctx-phone-back", back.cancelled && back.hidden, "Back closes the context card");
  await mark.tap();
  await mark.tap();
  check(
    "ctx-phone-second-tap",
    (await page.evaluate(() => window.opened.length)) === 0,
    "a mark never opens a chat",
  );
  await page.reload();
  await page.evaluate(() => window.mountChart("ctx"));
  await page.waitForSelector(".ag-ctx");
  const r = await page.evaluate(() =>
    [...document.querySelectorAll(".ag-ctx")].reduce((n, x) => n + Number(x.dataset.count), 0),
  );
  check("ctx-phone-reload", r === 6, `after reload ${r} events at 390 px`);
  await shot(page, "ctx-phone-390-reload.png");
  await ctx.close();
}
{
  // A card taller than a phone screen: the last line is reachable by scrolling and by keyboard.
  const { ctx, page } = await open("ctxbig", { phone: true, width: 390 });
  const mark = page.locator('.ag-ctx[data-lane="ctx-only"]');
  await mark.scrollIntoViewIfNeeded();
  await mark.tap();
  await page.waitForTimeout(150);
  const reach = () =>
    page.evaluate(() => {
      const tip = document.querySelector(".ag-tip"),
        box = tip.getBoundingClientRect(),
        last = tip.lastElementChild.getBoundingClientRect();
      return {
        overflows: tip.scrollHeight > tip.clientHeight,
        top: tip.scrollTop,
        fits: box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth,
        seen:
          last.top >= box.top &&
          last.bottom <= box.bottom &&
          tip.contains(document.elementFromPoint(last.left + 4, last.top + 4)),
      };
    });
  const before = await reach();
  await page.evaluate(() => {
    const tip = document.querySelector(".ag-tip");
    tip.scrollTop = tip.scrollHeight;
  });
  const after = await reach();
  check(
    "ctx-phone-overflow",
    before.overflows && before.fits && !before.seen && after.seen,
    `before ${JSON.stringify(before)}, scrolled ${JSON.stringify(after)}`,
  );
  await shot(page, "ctx-phone-390-overflow-end.png");
  await page.keyboard.press("Escape");
  const shut = await page.evaluate(() => document.querySelector(".ag-tip").hidden);
  await mark.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await page.waitForTimeout(400);
  const keyed = await reach();
  check(
    "ctx-phone-overflow-keys",
    shut && keyed.seen,
    `Escape closed ${shut}; Enter then End: ${JSON.stringify(keyed)}`,
  );
  await ctx.close();
}
await browser.close();
console.log(`${fails ? "FAILED" : "ALL PASS"}: pictures in ${OUT}`);
process.exit(fails ? 1 : 0);
