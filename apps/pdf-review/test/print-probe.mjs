// Print a chapter from the reader and count the printed pages (2026-12-23: the owner printed a 28-page book chapter and got
// one page and a scroll bar). Runs in a real desktop Chrome off the Pi: bash test/spark-probe.sh test/print-probe.mjs
// (SPARK=<team machine> SPARK_IP=<its tailnet ip> for another machine). Two ways in, each printed by Chrome itself (CDP Page.printToPDF):
//   menu    Chrome's own Print (the ⋮ menu, right click, a print started by the browser): no toolbar button pressed
//   button  the reader's 🖨 toolbar button: the browser's print call is held at the moment Chrome would print, and
//           the page is printed as it stands then
// Writes <out>/<way>.pdf. PRINT_FILE: the served path of the PDF (a copy, never a real paper: the viewer saves marks
// into the open file). PRINT_OUT: where the printed PDFs go.
import { chromium } from "/home/user/src/tinkerclaw/node_modules/playwright-core/index.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
const FILE = process.env.PRINT_FILE || "/papers/open/jarvistest/ch01copy.pdf";
const OUT = process.env.PRINT_OUT || "/tmp/jarvis/print-fix/out";
const WAYS = (process.env.PRINT_WAYS || "menu,button").split(",");
mkdirSync(OUT, { recursive: true });
const b = await chromium.connectOverCDP(process.env.CDP);
// Held print: the native print pdf.js calls once every page is drawn into #printContainer. Instead of printing, the
// layout pdf.js set up for paper is kept (its clean-up after printing is made a no-op), so Chrome can print it now.
const HOLD = () => {
  window.print = function heldPrint() {
    const pc = document.getElementById("printContainer");
    Object.defineProperty(pc, "textContent", { configurable: true, set() {}, get() { return ""; } });
    URL.revokeObjectURL = () => {};
    const ra = Element.prototype.removeAttribute;
    document.body.removeAttribute = function (n) { if (n !== "data-pdfjsprinting") ra.call(this, n); };
    const d = Object.getOwnPropertyDescriptor(Document.prototype, "adoptedStyleSheets");
    Object.defineProperty(document, "adoptedStyleSheets", { configurable: true, get() { return d.get.call(document); }, set() {} });
    window.__held = pc.children.length;
  };
};
let bad = 0;
for (const way of WAYS) {
  const ctx = await b.newContext({ viewport: { width: 1735, height: 1032 }, deviceScaleFactor: 1.1, bypassCSP: !!process.env.PRINT_CSS });
  const p = await ctx.newPage();
  const errs = []; p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => m.type() === "error" && errs.push(m.text()));
  if (way === "button") await p.addInitScript(HOLD);
  await p.goto(`${process.env.VIEWER}/viewer/web/viewer.html?file=${encodeURIComponent(FILE)}`);
  await p.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pageViewsReady && document.querySelector(".page canvas"), null, { timeout: 90000 });
  await p.waitForTimeout(2500);
  if (process.env.PRINT_CSS) await p.addStyleTag({ content: process.env.PRINT_CSS }); // diagnosis only: a rule tried before it is written
  const pages = await p.evaluate(() => window.PDFViewerApplication.pagesCount);
  if (way === "button") {
    await p.click("#printButton");
    await p.waitForFunction(() => window.__held !== undefined, null, { timeout: 240000 });
  }
  const cdp = await ctx.newCDPSession(p);
  const t0 = Date.now();
  const { data } = await cdp.send("Page.printToPDF", { preferCSSPageSize: true, printBackground: false });
  const buf = Buffer.from(data, "base64");
  writeFileSync(`${OUT}/${way}.pdf`, buf);
  const sheets = (buf.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
  // the button prints every page; Chrome's own Print gets one sheet that says where the button is
  const want = way === "button" ? pages : 1;
  if (sheets !== want) bad = 1;
  console.log(`${sheets === want ? "PASS" : "FAIL"} ${way}: ${sheets} sheets printed, ${want} wanted`);
  const held = await p.evaluate(() => window.__held ?? null);
  console.log(`${way}: chapter ${pages} pages, printed -> ${OUT}/${way}.pdf in ${Date.now() - t0} ms` + (held !== null ? `, print container held ${held}` : "") + (errs.length ? `, errors: ${errs.slice(0, 3).join(" | ")}` : ""));
  await ctx.close();
}
await b.close();
process.exit(bad);
