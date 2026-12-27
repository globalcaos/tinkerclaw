// What the reader does on screen, for a before/after check of a change meant for paper only (2026-12-23, the print
// fix): open, scroll, page jump, zoom, download, the 💬 comment tool, on a desktop window and on a phone. Screenshots
// go to $SCREEN_OUT/<desk|phone>-<step>.png so two servers' runs can be compared pixel by pixel.
// bash test/spark-probe.sh test/screen-probe.mjs   (PROBE_TARGET_PORT=<port> for another server than :18820)
import { chromium } from "/home/user/src/tinkerclaw/node_modules/playwright-core/index.mjs";
import { mkdirSync } from "node:fs";
const FILE = process.env.PRINT_FILE || "/papers/open/jarvistest/ch01copy.pdf";
const OUT = process.env.SCREEN_OUT || "/tmp/jarvis/print-fix/screen";
mkdirSync(OUT, { recursive: true });
const b = await chromium.connectOverCDP(process.env.CDP);
let bad = 0;
const check = (ok, what) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) bad = 1; };
for (const [dev, opts] of [["desk", { viewport: { width: 1735, height: 1032 }, deviceScaleFactor: 1.1 }],
                           ["phone", { viewport: { width: 411, height: 922 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]]) {
  const ctx = await b.newContext({ ...opts, acceptDownloads: true });
  const p = await ctx.newPage();
  await p.goto(`${process.env.VIEWER}/viewer/web/viewer.html?file=${encodeURIComponent(FILE)}#page=1&zoom=page-width`);
  await p.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pageViewsReady && document.querySelector(".page canvas"), null, { timeout: 90000 });
  await p.waitForTimeout(3000);
  const app = (f) => p.evaluate(f);
  check(await app(() => window.PDFViewerApplication.pagesCount) === 28, `${dev} opens the chapter, 28 pages`);
  await p.screenshot({ path: `${OUT}/${dev}-open.png` });
  const top0 = await app(() => document.getElementById("viewerContainer").scrollTop);
  await p.mouse.move(opts.viewport.width / 2, opts.viewport.height / 2);
  await p.mouse.wheel(0, 1500); await p.waitForTimeout(800);
  check(await app(() => document.getElementById("viewerContainer").scrollTop) > top0 + 500, `${dev} scrolls`);
  await app(() => { window.PDFViewerApplication.page = 10; }); await p.waitForTimeout(1500);
  check(await app(() => window.PDFViewerApplication.page) === 10, `${dev} page jump to 10`);
  await p.screenshot({ path: `${OUT}/${dev}-page10.png` });
  const s0 = await app(() => window.PDFViewerApplication.pdfViewer.currentScale);
  await app(() => window.PDFViewerApplication.zoomIn()); await p.waitForTimeout(1500);
  check(await app(() => window.PDFViewerApplication.pdfViewer.currentScale) > s0, `${dev} zooms in`);
  const dl = p.waitForEvent("download", { timeout: 30000 }).catch(() => null);
  await app(() => window.PDFViewerApplication.eventBus.dispatch("download", { source: window }));
  const d = await dl;
  check(!!d && (await d.path().then((x) => !!x).catch(() => false)), `${dev} download gives the file`);
  const tc = await p.$("#tapComment");
  if (tc && await tc.isVisible()) { await tc.click(); await p.waitForTimeout(500);
    check(await p.evaluate(() => document.getElementById("tapComment").getAttribute("aria-pressed") === "true" || document.getElementById("tapComment").classList.contains("toggled")), `${dev} 💬 comment tool turns on`); }
  else console.log(`---- ${dev}: 💬 button not shown at this size`);
  await ctx.close();
}
await b.close();
process.exit(bad);
