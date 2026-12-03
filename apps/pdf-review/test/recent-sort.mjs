// Sort by name or by last opened (2026-11-20, need: the file dialog's tabs get one switch that sorts by name instead of
// by the date a file was last opened). One switch in the 🕘 dialog's head, in every tab: on, every tab lists by name
// (numbers by value, ch2 before ch10, as server.py by_name); off, by the date each file was last opened, newest first,
// files never opened after them. Untouched, each tab keeps its old order (Recent by date, the book tabs by name). The
// choice is kept on the device (localStorage pdfreview.recentSort). A throwaway book folder on a server this test
// starts itself (contract-lib.mjs), never his books.
//   MODE=desktop node test/recent-sort.mjs   ·   MODE=phone node test/recent-sort.mjs   (Pi: PW_CHROMIUM=/usr/bin/chromium)
import { mkdirSync, copyFileSync } from "node:fs";
import { testServer, makeDoc, launch, context, open, check, until, wait, finish, PHONE, MODE } from "./contract-lib.mjs";

const srv = testServer("recent-sort", 18878 + (PHONE ? 100 : 0));
const BOOKS = `${srv.dir}/books`;
process.env.PDF_REVIEW_BOOKS = BOOKS; // the test server's own book folder
const A = makeDoc(srv, "reading"); // the page the viewer starts on: not a book file
mkdirSync(`${BOOKS}/book1/chapters`, { recursive: true });
for (const n of ["ch1.pdf", "ch2.pdf", "ch3.pdf", "ch10.pdf"]) copyFileSync(A.pdf, `${BOOKS}/book1/chapters/${n}`);
await srv.start();

// Opened in this order, a moment apart: ch2, ch10, ch1 (ch3 never; the phone's fetch-ahead may link it, which is not an
// open). reading-<mode>.pdf is a test fixture under jarvistest/: the viewer never records it as opened.
for (const n of ["ch2.pdf", "ch10.pdf", "ch1.pdf"]) {
  const r = await (await fetch(`${srv.base}/api/open`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: `${BOOKS}/book1/chapters/${n}` }) })).json();
  await fetch(`${srv.base}/api/opened?path=${encodeURIComponent(r.path)}`, { method: "POST" });
  await wait(1100);
}

const browser = await launch();
const ctx = await context(browser);
const errors = [];
const page = await open(ctx, A.url, errors);
const tap = async (sel) => { if (PHONE) await page.tap(sel, { timeout: 5000 }); else await page.click(sel, { timeout: 5000 }); };
async function dialog() {
  await page.evaluate(() => document.getElementById("recentDialog")?.close());
  try { await tap("#recentFiles"); } catch { await page.evaluate(() => document.getElementById("recentFiles").click()); }
  await page.waitForSelector("#recentDialog[open]", { timeout: 10000 });
  await until(() => page.evaluate(() => !/Loading/.test(document.querySelector("#recentDialog .recentList").textContent)), 15000, 200);
  await until(() => page.evaluate(() => !!document.querySelector('#recentDialog .recentTab[data-tab="chapters"]')), 10000, 200);
}
// Recent's own order is the Pi's (/api/history, newest first); on the phone it also holds the files its fetch-ahead
// linked, so it is read from there rather than assumed. byName: server.py by_name, written again here.
const nameKey = (n) => { const s = n.toLowerCase(), d = s.lastIndexOf("."); const stem = d >= 0 ? s.slice(0, d) : "", ext = d >= 0 ? s.slice(d + 1) : s; return [(stem || ext).split(/(\d+)/).map((p, i) => (i % 2 ? +p : p)), ext]; };
const byName = (a, b) => { const [x, e] = nameKey(a), [y, f] = nameKey(b); for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return x.length - y.length || (e < f ? -1 : e > f ? 1 : 0); };
const recentByDate = async () => (await (await fetch(`${srv.base}/api/history`)).json()).files.map((f) => f.name).join(",");
const recentByName = async () => (await recentByDate()).split(",").sort(byName).join(",");
const names = () => page.evaluate(() => [...document.querySelectorAll("#recentDialog .recentRow .recentName")].map((n) => n.textContent).join(","));
const tab = async (id) => { await tap(`#recentDialog .recentTab[data-tab="${id}"]`); await wait(200); };
// The switch: there, on screen inside the dialog, and what it says.
const sw = () => page.evaluate(() => {
  const s = document.querySelector("#recentDialog .recentSort input");
  if (!s) return null;
  const d = document.getElementById("recentDialog").getBoundingClientRect(), r = s.closest(".recentSort").getBoundingClientRect();
  return { on: s.checked, role: s.getAttribute("role"), seen: r.width > 0 && r.height > 0 && r.left >= d.left && r.right <= d.right && r.top >= d.top && r.bottom <= d.bottom && r.right <= innerWidth,
    h: Math.round(r.height), label: s.closest(".recentSort").textContent.trim() };
});
const flip = async () => { await tap("#recentDialog .recentSort"); await wait(250); };

await page.evaluate(() => localStorage.removeItem("pdfreview.recentSort"));
await page.evaluate(() => localStorage.setItem("pdfreview.recentTab", "recent"));
await dialog();
let s = await sw();
check(!!s && s.role === "switch" && s.seen, "a sort switch sits in the dialog's head, on screen", JSON.stringify(s));
check(s && !s.on, "...untouched, it is off on Recent: Recent by last opened, as before", JSON.stringify(s));
const hist = await recentByDate();
check(/^ch1\.pdf,ch10\.pdf,ch2\.pdf/.test(hist.replace(/(^|,)(ch3\.pdf|reading-\w+\.pdf)(?=,|$)/g, "").replace(/^,/, "")), "the Pi's Recent order: ch1, ch10, ch2 as opened", hist);
check((await names()) === hist, "Recent untouched: newest opened first, the Pi's order", await names());
await tab("chapters");
s = await sw();
check(!!s && s.seen && s.on, "the switch is in the Chapters tab too, on: chapters by name, as before", JSON.stringify(s));
check((await names()) === "ch1.pdf,ch2.pdf,ch3.pdf,ch10.pdf", "Chapters untouched: by name, numbers by value", await names());

// Off in Chapters: by last opened, newest first, the one never opened after them.
await flip();
check((await names()) === "ch1.pdf,ch10.pdf,ch2.pdf,ch3.pdf", "switch off: chapters by last opened, never opened last", await names());
check((await page.evaluate(() => localStorage.getItem("pdfreview.recentSort"))) === "date", "the choice is kept on the device");
await tab("recent");
check((await names()) === (await recentByDate()) && !(await sw()).on, "...and holds in every tab: Recent by date", await names());

// On: every tab by name, numbers by value; kept when the dialog opens again, and after a reload.
await flip();
check((await names()) === (await recentByName()) && (await names()).split(",").indexOf("ch2.pdf") < (await names()).split(",").indexOf("ch10.pdf"), "switch on in Recent: by name, ch2 before ch10", await names());
check((await page.evaluate(() => localStorage.getItem("pdfreview.recentSort"))) === "name", "...kept as name");
await dialog();
check((await names()) === (await recentByName()) && (await sw()).on, "the dialog opens again sorted by name", await names());
await page.reload();
await page.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pagesCount > 0, null, { timeout: 60000 });
await dialog();
check((await names()) === (await recentByName()), "...and after the viewer is opened again", await names());
await tab("chapters");
check((await names()) === "ch1.pdf,ch2.pdf,ch3.pdf,ch10.pdf" && (await sw()).on, "Chapters by name with the switch on", await names());
await page.screenshot({ path: `${process.env.SHOTS || srv.dir}/sort-${MODE}.png` });

check(!errors.length, "no page errors", errors.join(" | "));
await browser.close();
await srv.stop();
finish();
