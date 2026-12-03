// Read-aloud says the names, not the emoji before them (2026-11-22). Need: the book puts an icon before a character's
// name ("🧵 Tom"); the voice must say "Tom", and the reading mark must still lie on the printed words of the sentence
// being read. pdf.js gives a keycap or a flag as a private-use character, so those count too. A real browser on a throwaway document (fixture.mjs) against a server this test starts itself. The
// speech engine is a stand-in: /api/tts answers 0.8 s of silence in the page and records the words it was sent.
//   node test/reader-emoji.mjs     (Pi: PW_CHROMIUM=/usr/bin/chromium; exit 0 = PASS)
import { createRequire } from "node:module";
import { mkdirSync, rmSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { fixtureDoc } from "./fixture.mjs";
const require = createRequire(new globalThis.URL("../../../package.json", import.meta.url));
const { chromium } = require("playwright");
const ROOT = new URL("..", import.meta.url).pathname;
const DIR = "/tmp/jarvis/pdf-reader-emoji";
const PORT = process.env.RE_TEST_PORT || 18874;

rmSync(`${DIR}/state`, { recursive: true, force: true });
mkdirSync(`${DIR}/state`, { recursive: true });
const doc = fixtureDoc(DIR, "reader-emoji", [
  "🧵 Tom and 🛞 Nora met 🥣 Ida at the gate. 1️⃣ Eva waved 👍🏽 at 👩‍💻 Bo under the 🇪🇸 flag.",
  "A plain closing sentence with no icons at all.",
]);
const WANT = ["Tom and Nora met Ida at the gate.", "Eva waved at Bo under the flag."];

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

function wav(ms) {
  const rate = 8000, n = Math.round((rate * ms) / 1000), b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined, args: ["--autoplay-policy=no-user-gesture-required"] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript((WAV) => {
    window.__tts = [];
    const bytes = Uint8Array.from(atob(WAV), (c) => c.charCodeAt(0));
    const fetch0 = window.fetch;
    window.fetch = function (url, opts) {
      if (String(url).endsWith("/api/tts")) {
        window.__tts.push(JSON.parse(opts?.body || "{}").text || "");
        return Promise.resolve(new Response(bytes, { status: 200, headers: { "Content-Type": "audio/wav" } }));
      }
      return fetch0.apply(this, arguments);
    };
  }, wav(800).toString("base64"));
  await page.goto(`${BASE}/viewer/web/viewer.html?file=${encodeURIComponent(doc.served)}`);
  await page.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pagesCount > 0 && window.pdfReader && document.querySelector("#readerVoice option"), null, { timeout: 60000 });
  await page.waitForSelector('.page[data-page-number="1"] .textLayer span', { timeout: 30000 });

  const list = await page.evaluate(() => window.pdfReader.sentences(1));
  const idx = list.findIndex((s) => s.text.includes("Tom"));
  check("the fixture's sentence keeps its emoji in the PDF text", idx >= 0 && /🧵/u.test(list[idx].text), list[idx]?.text);

  await page.evaluate((i) => window.pdfReader.read(1, i), idx);
  await page.waitForFunction(() => window.__tts.length >= 2 && document.querySelector(".readerMark div"), null, { timeout: 30000 });
  const tts = await page.evaluate(() => window.__tts);
  check("the voice is sent the names without emoji", tts[0].endsWith(` ${WANT[0]}`) || tts[0] === WANT[0], JSON.stringify(tts[0]));
  check("keycap, skin tone, ZWJ sequence and flag are dropped too", tts[1] === WANT[1], JSON.stringify(tts[1]));
  check("no pictograph, joiner or selector reaches the voice", !tts.some((t) => /[\p{Extended_Pictographic}\p{Co}\u200D\uFE0F\u20E3]/u.test(t)), JSON.stringify(tts));

  // The mark: the printed words of the first sentence lie inside its boxes, those of the second do not.
  await page.evaluate(() => { window.pdfReader.audio.pause(); });
  await page.evaluate((i) => window.pdfReader.read(1, i), idx);
  await page.waitForFunction((i) => window.pdfReader.cur()?.idx === i && document.querySelector(".readerMark div"), idx, { timeout: 10000 });
  const hits = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll(".readerMark div")].map((b) => b.getBoundingClientRect());
    const where = (word) => {
      for (const span of document.querySelectorAll('.page[data-page-number="1"] .textLayer span')) {
        const node = [...span.childNodes].find((n) => n.nodeType === 3 && n.data.includes(word));
        if (!node) continue;
        const r = document.createRange();
        const at = node.data.indexOf(word);
        r.setStart(node, at); r.setEnd(node, at + word.length);
        const q = r.getBoundingClientRect();
        const x = q.left + q.width / 2, y = q.top + q.height / 2;
        return boxes.some((b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
      }
      return null;
    };
    return Object.fromEntries(["Tom", "Nora", "Ida", "gate", "waved", "under"].map((w) => [w, where(w)]));
  });
  check("the mark covers the names of the sentence read", hits.Tom && hits.Nora && hits.Ida && hits.gate, JSON.stringify(hits));
  check("the mark stops before the next sentence", hits.waved === false && hits.under === false, JSON.stringify(hits));
  check("no page errors", !errors.length, errors.join(" | "));
} finally {
  await browser.close();
  server.kill();
}
const ok = results.length && results.every(Boolean);
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
