// Edits and approvals show at once, and the rebuilt PDF's swap is invisible (2026-11-20). Need: an approval or an
// edit shows on the page the instant it is made, and the rebuilt PDF comes in without a flash, a jump of the scroll
// or a reset of the zoom. A real browser on a throwaway document with its own .md, against a server this test starts
// itself (its own port, state and folder). The Pi is made slow on purpose: every POST /api/approve answers 1.5 s
// late, so "at once" cannot mean "as soon as the Pi answers".
//   node test/instant-swap.mjs           desktop          PHONE=1 node test/instant-swap.mjs   phone (411x922, touch)
// (Pi: PW_CHROMIUM=/usr/bin/chromium; exit 0 = PASS)
// Checks: ✓ Approve and ✓ Approve all paint the paragraphs black within 250 ms of the press, before the Pi answers;
// a ✏️ Write save shows its words at once; then the rebuilt PDF swaps in with the zoom (a zoom of his own, not a
// fit), the scroll position and the page kept, no frame without the page on screen, and no approved line blue again.
import { createRequire } from "node:module";
import { mkdirSync, rmSync, openSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fixtureDoc } from "./fixture.mjs";
const require = createRequire(new globalThis.URL("../../../package.json", import.meta.url));
const { chromium } = require("playwright");
const ROOT = new URL("..", import.meta.url).pathname;
const PHONE = !!process.env.PHONE;
const MODE = PHONE ? "phone" : "desktop";
const DIR = `/tmp/jarvis/pdf-native-edit/instant-swap-${MODE}`;
const PORT = process.env.IS_TEST_PORT || (PHONE ? 18877 : 18876);
const NAME = `instant-swap-${MODE}`;
const PI_LATE_MS = 4000;

rmSync(`${DIR}/state`, { recursive: true, force: true });
mkdirSync(`${DIR}/state`, { recursive: true });
const para = (n) => `Paragraph ${n} is plain text about nothing much, long enough to wrap onto a second printed line of the page, item ${n}.`;
const nw = (s) => `<div class="nw" markdown="1">\n\n${s}\n\n</div>`;
const BLUE = new Set([3, 6, 12, 14, 18]);
const doc = fixtureDoc(DIR, NAME, Array.from({ length: 30 }, (_, i) => (BLUE.has(i + 1) ? nw(para(i + 1)) : para(i + 1))));

const LOG = `${DIR}/server.log`;
const server = spawn(`${ROOT}.venv/bin/python`, [`${ROOT}server.py`], {
  env: { ...process.env, PDF_REVIEW_PORT: String(PORT), PDF_REVIEW_OPEN_ROOTS: DIR, PDF_REVIEW_STATE: `${DIR}/state`, PDF_REVIEW_TRASH: `${DIR}/trash`, TC_SESSION_KEY: "" },
  stdio: ["ignore", openSync(LOG, "w"), openSync(LOG, "a")],
});
process.on("exit", () => server.kill());
process.on("uncaughtException", (err) => { console.error(err); server.kill(); process.exit(1); });
const BASE = `http://127.0.0.1:${PORT}`;
for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/api/history`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }

const results = [];
const check = (name, ok, info = "") => { results.push(ok); console.log(`${ok ? "ok  " : "FAIL"} ${name}${info ? `  (${info})` : ""}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
const ctx = await browser.newContext(PHONE ? { viewport: { width: 411, height: 922 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true } : { viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
// The slow Pi: approvals answer late (a POST is never the service worker's, so the route sees it). piAt: when each
// approval was let through to the Pi; a check made before that time was made before the Pi could answer.
const piAt = [];
await ctx.route("**/api/approve**", async (route) => {
  if (route.request().method() === "POST") { await wait(PI_LATE_MS); piAt.push(Date.now()); }
  route.continue();
});
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error" && !/favicon|ERR_|404/.test(m.text())) errors.push(m.text()); });
await page.goto(`${BASE}/viewer/web/viewer.html?file=${encodeURIComponent(doc.served)}`);
await page.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pagesCount > 0 && window.__pdfApprove && window.__pdfWriter, null, { timeout: 60000 });
await page.waitForSelector("#editSource:not([hidden])", { state: "attached", timeout: 15000 });
await page.evaluate(() => { window.__loads = 0; window.PDFViewerApplication.eventBus.on("documentloaded", () => { window.__loads++; }); });
for (let i = 0; i < 40 && (await page.evaluate(() => window.__pdfApprove.items().length)) < BLUE.size; i++) await wait(250);
check("the blue paragraphs have their buttons", (await page.evaluate(() => window.__pdfApprove.items().length)) === BLUE.size);

// Pixels of the new-text blue left in a paragraph's printed lines, on the canvases of its pages as drawn now.
const blueLeft = (match) => page.evaluate((re) => {
  const app = window.PDFViewerApplication;
  const it = window.__pdfApprove.items().find((x) => new RegExp(re).test(x.old)) || window.__blueSeen?.[re];
  if (!it) return -1;
  (window.__blueSeen ||= {})[re] = it;
  let n = 0;
  for (const [pg, x0, y0, x1, y1] of it.lines) {
    const div = app.pdfViewer.getPageView(pg - 1)?.div;
    const cv = div?.querySelector(".canvasWrapper canvas");
    if (!cv?.width || !div.clientWidth) continue;
    const kx = cv.width / it.W, ky = cv.height / it.H;
    const X0 = Math.floor(x0 * kx), Y0 = Math.floor(y0 * ky), w = Math.ceil((x1 - x0) * kx), h = Math.ceil((y1 - y0) * ky);
    const d = cv.getContext("2d").getImageData(X0, Y0, Math.max(1, w), Math.max(1, h)).data;
    for (let i = 0; i < d.length; i += 4) if (d[i + 2] > 200 && d[i] < 120 && d[i + 1] < 190) n++;
  }
  return n;
}, match);
const showPara = (re) => page.evaluate((r) => { const it = window.__pdfApprove.items().find((x) => new RegExp(r).test(x.old)) || window.__blueSeen?.[r]; window.PDFViewerApplication.page = it.page; return it.index; }, re);
const loads = () => page.evaluate(() => window.__loads);
const swapAfter = async (n0, ms = 45000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if ((await loads()) > n0) return true; return false; };

// ---- 1. ✓ Approve: black at once, before the slow Pi answers -------------------------------------------------------
const n0 = await loads();
const idx = await showPara("item 6\\.");
await wait(800);
const blue0 = await blueLeft("item 6\\.");
const t1 = Date.now();
await page.evaluate((i) => document.querySelector(`.apBtn:not(.apAll)[data-index="${i}"]`).click(), idx);
await wait(250);
const blue1 = await blueLeft("item 6\\.");
check("✓ Approve: the paragraph is black within 250 ms, before the Pi answers", blue0 > 50 && blue1 === 0 && piAt.length === 0, `${blue0} blue px before, ${blue1} at ${Date.now() - t1} ms, ${piAt.length} answer(s) let through (the Pi answers after ${PI_LATE_MS} ms)`);

// ---- 2. ✓ Approve all: every paragraph black at once ------------------------------------------------------------------
await page.evaluate(() => { window.PDFViewerApplication.page = 1; });
await wait(800);
const allBefore = [];
for (const k of [3, 12, 14, 18]) { await showPara(`item ${k}\\.`); await wait(300); allBefore.push(await blueLeft(`item ${k}\\.`)); }
await page.evaluate(() => { window.PDFViewerApplication.page = 1; });
await wait(500);
const tAll = Date.now(), pi0 = piAt.length;
await page.evaluate(() => document.querySelector(".apBtn.apAll").click());
await wait(150);
const allAfter = [];
for (const k of [3, 12, 14, 18]) { await showPara(`item ${k}\\.`); await wait(150); allAfter.push(await blueLeft(`item ${k}\\.`)); }
const allDone = Date.now(), allPi = piAt.slice(pi0).filter((t) => t >= tAll);
check("✓ Approve all: every paragraph is black at once, before the Pi answers", allBefore.every((n) => n > 50) && allAfter.every((n) => n === 0) && allPi.every((t) => t > allDone), `before ${allBefore.join(",")}, after ${allAfter.join(",")}, measured by ${allDone - tAll} ms, Pi let through ${allPi.map((t) => t - tAll).join(",") || "not yet"}`);

// ---- 3. ✏️ Write: the typed words show at once -------------------------------------------------------------------------
await page.evaluate(() => document.getElementById("editSource").click());
await page.waitForFunction(() => document.body.classList.contains("writeMode"));
await wait(1200);
await page.evaluate(() => { window.PDFViewerApplication.page = 1; });
await wait(600);
const at = await page.evaluate(() => {
  for (const sp of document.querySelectorAll("#viewer .textLayer span")) {
    const node = sp.firstChild, i = node?.textContent?.indexOf("item 2.") ?? -1;
    if (i < 0) continue;
    const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + 4);
    const b = r.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }
  return null;
});
if (PHONE) await page.touchscreen.tap(at.x, at.y); else await page.mouse.click(at.x, at.y);
await page.waitForSelector(".wrEd.wrOpen", { timeout: 5000 });
await page.evaluate(() => {
  const el = document.querySelector(".wrEd.wrOpen");
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const i = n.textContent.indexOf("plain");
    if (i < 0) continue;
    const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 5);
    getSelection().removeAllRanges(); getSelection().addRange(r);
    return;
  }
});
await page.keyboard.type("quietly rewritten");
await page.evaluate(() => document.querySelector(".wrDone").click());
const shown = await page.evaluate(() => [...document.querySelectorAll(".wrEd")].some((e) => e.textContent.includes("quietly rewritten")));
check("✏️ Write: the saved words show on the page at once", shown);
for (let i = 0; i < 40 && !readFileSync(doc.md, "utf8").includes("quietly rewritten"); i++) await wait(100);
check("✏️ Write: the .md holds them", readFileSync(doc.md, "utf8").includes("quietly rewritten"));
await page.evaluate(() => { const b = document.getElementById("editSource"); if (b.getAttribute("aria-pressed") === "true") b.click(); });

// ---- 4. the swap: zoom, scroll and page kept, never a blank frame, no blue back ----------------------------------------
// A zoom of his own (a pinch on the phone, a pick on the laptop) and a place partway down the document.
await page.evaluate(() => { window.PDFViewerApplication.pdfViewer.currentScaleValue = "1.37"; });
await wait(800);
await page.evaluate(() => { const c = window.PDFViewerApplication.pdfViewer.container; c.scrollTop = Math.round((c.scrollHeight - c.clientHeight) * 0.45); c.scrollLeft = Math.min(23, c.scrollWidth - c.clientWidth); });
await wait(800);
const view = () => page.evaluate(() => { const v = window.PDFViewerApplication.pdfViewer; return { scale: v.currentScale, value: String(v.currentScaleValue), top: v.container.scrollTop, left: v.container.scrollLeft, page: v.currentPageNumber }; });
const before = await view();
check("the view is partway down, at its own zoom", before.top > 200 && before.value === "1.37", JSON.stringify(before));
// Every animation frame until the swap is over: is the page on screen (drawn, or the still copy over it)? And where
// is the view (scale, scroll): a frame at another zoom or place is a jump even when the end state is right.
await page.evaluate(() => {
  const app = window.PDFViewerApplication;
  window.__frames = { n: 0, blank: 0, blankAt: [], off: 0, offAt: [], want: null };
  const seen = () => {
    const f = window.__frames, v = app.pdfViewer;
    f.n++;
    f.want ||= { scale: v.currentScale, top: v.container.scrollTop };
    const frame = document.querySelector(".wrFrame");
    const covered = frame && Number(getComputedStyle(frame).opacity) > 0.99;
    const pv = v.getPageView(v.currentPageNumber - 1);
    const drawn = pv?.canvas?.width > 0 && pv.div?.isConnected && pv.renderingState === 3;
    if (!covered && !drawn) { f.blank++; if (f.blankAt.length < 5) f.blankAt.push(f.n); }
    if (!covered && (Math.abs(v.currentScale - f.want.scale) > 1e-3 || Math.abs(v.container.scrollTop - f.want.top) > 2)) { f.off++; if (f.offAt.length < 5) f.offAt.push(`${f.n}:${v.currentScale.toFixed(2)}@${Math.round(v.container.scrollTop)}`); }
    if (f.n < 4000) requestAnimationFrame(seen);
  };
  requestAnimationFrame(seen);
});
const nSwap = await loads();
check("the rebuilt PDF swapped in", await swapAfter(nSwap), `${(await loads()) - n0} swap(s) in all`);
await wait(2500);
const afterSwap = await view();
const frames = await page.evaluate(() => window.__frames);
check("the zoom is kept through the swap", Math.abs(afterSwap.scale - before.scale) < 1e-3 && afterSwap.value === before.value, `${before.value} -> ${afterSwap.value}`);
check("the scroll position is kept through the swap", Math.abs(afterSwap.top - before.top) <= 1 && Math.abs(afterSwap.left - before.left) <= 1 && afterSwap.page === before.page, `top ${Math.round(before.top)} -> ${Math.round(afterSwap.top)}, left ${before.left} -> ${afterSwap.left}, page ${before.page} -> ${afterSwap.page}`);
check("no frame without the page on screen during the swap", frames.blank === 0, `${frames.blank} of ${frames.n} frames blank ${frames.blankAt.join(",")}`);
check("no frame shown at another zoom or place during the swap", frames.off === 0, `${frames.off} of ${frames.n} frames off ${frames.offAt.join(" ")}`);
const blueBack = [];
for (const k of [3, 6, 12]) { await showPara(`item ${k}\\.`); await wait(500); blueBack.push(await blueLeft(`item ${k}\\.`)); }
check("the approved paragraphs print black in the rebuilt PDF", blueBack.every((n) => n === 0), blueBack.join(","));
check("the rebuilt PDF prints the written words", await page.evaluate(() => [...document.querySelectorAll("#viewer .textLayer")].some((t) => t.textContent.includes("quietly rewritten"))));
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
server.kill();
const failed = results.filter((x) => !x).length;
console.log(`${failed ? "FAIL" : "PASS"} ${results.length - failed}/${results.length} (${MODE})`);
process.exit(failed ? 1 : 0);
