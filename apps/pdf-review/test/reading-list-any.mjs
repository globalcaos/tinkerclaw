// The read-aloud list of ANY PDF, as JSON lines, from a private server on its own port and state dir: it never touches
// the live viewer's bookmarks, Recent list or marks. Copy the PDF under /tmp/jarvis/<task>/ first (OPEN_ROOT).
// node test/reading-list-any.mjs <port> <pdf>...        → {file,page,text,cont,tail,pause} per sentence
// PAGES=8,16 node test/reading-list-any.mjs <port> <pdf> → the blocks of those pages instead (pdfReader.blocks)
// Spot cuts: a sentence with no closing punctuation followed by a lowercase start is a line or page cut (2026-11-21).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, openSync } from "node:fs";
const app = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const require = createRequire(app + "/../../package.json");
const { chromium } = require("playwright");
const [port, ...pdfs] = process.argv.slice(2);
const root = process.env.OPEN_ROOT || "/tmp/jarvis";
const dir = `${root}/reading-list-srv${port}`;
mkdirSync(dir + "/state", { recursive: true });
const base = `http://127.0.0.1:${port}`;
const proc = spawn(app + "/.venv/bin/python", [app + "/server.py"], {
  env: { ...process.env, PDF_REVIEW_PORT: port, PDF_REVIEW_OPEN_ROOTS: root, PDF_REVIEW_STATE: dir + "/state", PDF_REVIEW_TRASH: dir + "/trash", TC_SESSION_KEY: "" },
  stdio: ["ignore", openSync(dir + "/log", "a"), openSync(dir + "/log", "a")],
});
process.on("exit", () => proc.kill("SIGKILL"));
for (let i = 0; i < 80; i++) { try { if ((await fetch(base + "/api/history")).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }
const b = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || "/usr/bin/chromium" });
const pages = (process.env.PAGES || "").split(",").filter(Boolean).map(Number);
for (const pdf of pdfs) {
  const where = (await (await fetch(base + "/api/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: pdf }) })).json()).path;
  const pg = await b.newPage();
  await pg.route("**/api/bookmark*", (rt) => rt.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await pg.goto(`${base}/viewer/web/viewer.html?file=${encodeURIComponent(where.split("/").map(encodeURIComponent).join("/"))}`);
  await pg.waitForFunction(() => window.pdfReader && PDFViewerApplication.pdfDocument, null, { timeout: 60000 });
  const file = pdf.split("/").pop();
  if (pages.length) {
    for (const p of pages) for (const x of await pg.evaluate((p) => window.pdfReader.blocks(p), p)) console.log(JSON.stringify({ file, page: p, ...x }));
  } else {
    const n = await pg.evaluate(() => PDFViewerApplication.pagesCount);
    for (let p = 1; p <= n; p++) for (const s of await pg.evaluate((p) => window.pdfReader.sentences(p), p))
      console.log(JSON.stringify({ file, page: s.page, text: s.text, cont: s.cont?.page, tail: s.tail, pause: s.pause || "" }));
  }
  await pg.close();
}
await b.close();
proc.kill("SIGKILL");
