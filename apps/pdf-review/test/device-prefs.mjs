// Reading speed and view mode kept per device (2026-11-21, need: the viewer remembers the play speed and the view
// mode, continuous or not, for the phone and the laptop separately). Each mode picks a speed and a view mode, then opens
// the viewer in a fresh browser with empty storage (another door: the Tinker frame, the tailnet door, the phone app)
// and expects both back; the other device's choices stay untouched. A throwaway server and document (contract-lib.mjs).
//   MODE=desktop node test/device-prefs.mjs   ·   MODE=phone node test/device-prefs.mjs   (Pi: PW_CHROMIUM=/usr/bin/chromium)
import { testServer, makeDoc, launch, context, open, check, until, finish, PHONE, MODE } from "./contract-lib.mjs";

const srv = testServer("device-prefs", 18891 + (PHONE ? 100 : 0));
const A = makeDoc(srv, "prefs");
await srv.start();
const browser = await launch();
const errors = [];
const DEV = PHONE ? "phone" : "laptop";
const OTHER = PHONE ? "laptop" : "phone";
const PAGE = 3; // pdf.js ScrollMode.PAGE

const loaded = (page) => until(() => page.evaluate(() => (window.PDFViewerApplication?.pagesCount || 0) > 0 && !!document.getElementById("readerSpeed")), 20000, 200);
const setSpeed = (page, v) => page.evaluate((v) => {
  const s = document.getElementById("readerSpeed");
  s.value = v;
  s.dispatchEvent(new Event("change", { bubbles: true }));
}, v);

// 1. Choose on this device.
let page = await open(await context(browser), A.url, errors);
await loaded(page);
const speeds = await page.evaluate(() => [...document.getElementById("readerSpeed").options].map((o) => o.value));
const want = speeds.find((v) => v !== "1") || speeds.at(-1);
await setSpeed(page, want);
if (PHONE) await page.evaluate(() => document.getElementById("viewMode").click()); // ↕ Scroll → ⇆ Pages
else await page.evaluate((m) => { window.PDFViewerApplication.pdfViewer.scrollMode = m; }, PAGE); // the ⋙ menu's Page scrolling
await until(async () => {
  const p = await (await fetch(`${srv.base}/api/prefs?device=${DEV}`)).json();
  return p.speed === want && (PHONE ? p.mode === "page" : p.scrollMode === String(PAGE));
}, 5000, 100);
const kept = await (await fetch(`${srv.base}/api/prefs?device=${DEV}`)).json();
check(kept.speed === want, `the server keeps the ${DEV} speed`, JSON.stringify(kept));
check(PHONE ? kept.mode === "page" : kept.scrollMode === String(PAGE), `the server keeps the ${DEV} view mode`, JSON.stringify(kept));
const other = await (await fetch(`${srv.base}/api/prefs?device=${OTHER}`)).json();
check(Object.keys(other).length === 0, `the ${OTHER} keeps its own choices`, JSON.stringify(other));

// 2. A fresh browser (empty storage) opens in the same choices.
page = await open(await context(browser), A.url, errors);
await loaded(page);
await until(() => page.evaluate((m) => window.PDFViewerApplication.pdfViewer.scrollMode === m, PAGE), 8000, 200);
const now = await page.evaluate(() => ({ speed: document.getElementById("readerSpeed").value, scroll: window.PDFViewerApplication.pdfViewer.scrollMode, btn: document.getElementById("viewMode")?.dataset.mode }));
check(now.speed === want, "a fresh browser shows the kept speed", JSON.stringify(now));
check(now.scroll === PAGE, "a fresh browser opens in the kept view mode", JSON.stringify(now));
if (PHONE) check(now.btn === "page", "the phone's ↕/⇆ button shows the kept mode", JSON.stringify(now));

check(errors.length === 0, "no page errors", errors.join(" | "));
await browser.close();
await srv.stop();
finish();
