// The read-aloud mark stays on the words being spoken through a ✏️ Write edit (2026-11-22). Need: while it reads,
// the sentence being spoken is marked on the words the reader sees: in a paragraph open or changed in Write (on the
// typed words), below one (moved with the lines), and after the rebuilt PDF's swap, with no pause needed.
// Same stand-ins as test/read-through-edit.mjs (its own port, state and folder; a throwaway document with invented
// text): /api/tts answers silence, and with NATIVE=1 a stand-in for the phone app's reader does the reading.
//   node test/read-mark-through-edit.mjs            desktop, the page's own voice
//   PHONE=1 node test/read-mark-through-edit.mjs    phone layout (411x922, touch), the page's own voice
//   NATIVE=1 node test/read-mark-through-edit.mjs   phone layout, the app reads (readQueue)
//   LOOK=dark ...                                   the same in the dark look
// (Pi: PW_CHROMIUM=/usr/bin/chromium; exit 0 = PASS)
// The mark counts as shown only when its tint is on the screen where the spoken sentence's words are: read from a
// screenshot, never from the DOM. Moments: M1 a paragraph open in Write, nothing changed (the spoken one, one above
// it, one below it); M2 the change saved, the rebuilt PDF not in yet (Write stays on); M3 the rebuilt PDF swapped in;
// M4 pause and resume, during M2 and after M3. Each check leaves a crop in <dir>/crops.
import { createRequire } from "node:module";
import { mkdirSync, rmSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fixtureDoc } from "./fixture.mjs";
const require = createRequire(new globalThis.URL("../../../package.json", import.meta.url));
const { chromium } = require("playwright");
const { PNG } = require("pngjs");
const ROOT = new URL("..", import.meta.url).pathname;
const NATIVE = !!process.env.NATIVE;
const PHONE = !!process.env.PHONE || NATIVE;
const DARK = process.env.LOOK === "dark";
const MODE = NATIVE ? "native" : PHONE ? "phone" : "desktop";
const NAME = `read-mark-${MODE}${DARK ? "-dark" : ""}`;
const DIR = `${process.env.MARK_TEST_DIR || "/tmp/jarvis/pdf-read-mark"}/${NAME}`;
const PORT = process.env.RT_TEST_PORT || { desktop: 18896, phone: 18897, native: 18898 }[MODE] - (DARK ? 10 : 0);
const CLIP_MS = 3000; // long sentences: each moment holds still while it is photographed
const PARAS = 30;

rmSync(DIR, { recursive: true, force: true });
mkdirSync(`${DIR}/state`, { recursive: true });
mkdirSync(`${DIR}/crops`, { recursive: true });
const para = (n) => [1, 2, 3].map((k) => `Paragraph ${n} sentence ${k} tells the listener something plain about reading, item ${n}x${k}.`).join(" ");
const doc = fixtureDoc(DIR, NAME, Array.from({ length: PARAS }, (_, i) => para(i + 1)));

const LOG = `${DIR}/server.log`;
const server = spawn(`${ROOT}.venv/bin/python`, [`${ROOT}server.py`], {
  env: { ...process.env, PDF_REVIEW_PORT: String(PORT), PDF_REVIEW_OPEN_ROOTS: DIR, PDF_REVIEW_STATE: `${DIR}/state`, PDF_REVIEW_TRASH: `${DIR}/trash`, TC_SESSION_KEY: "" },
  stdio: ["ignore", openSync(LOG, "w"), openSync(LOG, "a")],
});
process.on("exit", () => server.kill());
process.on("uncaughtException", (err) => { console.error(err); server.kill(); process.exit(1); });
const BASE = `http://127.0.0.1:${PORT}`;
let up = false;
for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${BASE}/api/history`)).ok; } catch {} if (!up) await new Promise((r) => setTimeout(r, 250)); }
if (!up || server.exitCode !== null) { console.error(`FAIL the test server did not start on port ${PORT} (see ${LOG})`); process.exit(1); }

const results = [];
const failedMoments = [];
const check = (name, ok, info = "") => { results.push(ok); if (!ok) failedMoments.push(name); console.log(`${ok ? "ok  " : "FAIL"} ${name}${info ? `  (${info})` : ""}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function wav(ms) {
  const rate = 8000, n = Math.round((rate * ms) / 1000), b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined, args: ["--autoplay-policy=no-user-gesture-required"] });
const SCALE = PHONE ? 2.625 : 1;
const ctx = await browser.newContext(PHONE ? { viewport: { width: 411, height: 922 }, deviceScaleFactor: SCALE, isMobile: true, hasTouch: true } : { viewport: { width: 1100, height: 900 }, deviceScaleFactor: SCALE });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error" && !/favicon|ERR_|404/.test(m.text())) errors.push(m.text()); });
// The stand-ins of test/read-through-edit.mjs, cut to what this test needs: the voice, and the phone app's reader.
await page.addInitScript(({ NATIVE, CLIP_MS, WAV, DARK }) => {
  localStorage.setItem("reader.look", DARK ? "dark" : "light");
  const bytes = Uint8Array.from(atob(WAV), (c) => c.charCodeAt(0));
  const fetch0 = window.fetch;
  window.fetch = function (url) {
    // Provide the silent engine's menu entry even on a host without installed voices.
    if (String(url).endsWith("/api/voices")) {
      return Promise.resolve(Response.json({ default: "kokoro:test", voices: ["kokoro:test"] }));
    }
    if (String(url).endsWith("/api/tts")) return Promise.resolve(new Response(bytes, { status: 200, headers: { "Content-Type": "audio/wav" } }));
    return fetch0.apply(this, arguments);
  };
  if (!NATIVE) return;
  const A = { q: "", doc: "", items: [], at: 0, playing: false, more: false, gen: 0, timer: 0 };
  const fire = (state) => {
    const it = A.items[Math.min(A.at, A.items.length - 1)];
    window.dispatchEvent(new CustomEvent("jarvis-native", { detail: { ev: "reader", state, q: A.q, doc: A.doc, active: true, playing: A.playing, rate: "1",
      ...(it ? { page: it[4], idx: it[5], from: it[6] } : {}) } }));
  };
  const speak = () => {
    clearTimeout(A.timer);
    if (!A.playing) return;
    const it = A.items[A.at];
    if (!it) { if (!A.more) { A.playing = false; fire("ended"); } return; }
    const gen = A.gen;
    A.timer = setTimeout(() => { if (gen !== A.gen || !A.playing) return; A.at++; speak(); }, CLIP_MS);
    fire("at");
  };
  window.JarvisNative = {
    speak: () => {}, stopSpeaking: () => {}, voices: () => {},
    readQueue(j) { const o = JSON.parse(j); A.q = o.q; A.doc = o.doc; A.items = [...o.items]; A.more = !!o.more; A.at = 0; A.gen++; A.playing = A.items.length > 0 || A.more; speak(); },
    readAppend(j) { const o = JSON.parse(j); if (o.q !== A.q) return; A.items.push(...o.items); A.more = !!o.more; },
    readCtl(cmd) {
      if (cmd === "pause" && A.playing) { A.playing = false; A.gen++; clearTimeout(A.timer); fire("paused"); }
      else if (cmd === "resume" && !A.playing && A.items.length) { A.playing = true; A.gen++; speak(); }
      else if (cmd === "stop") { A.playing = false; A.gen++; clearTimeout(A.timer); A.items = []; fire("stopped"); }
      else if (cmd === "state") fire("state");
    },
  };
  localStorage.setItem("reader.voice", "phone");
  localStorage.setItem("reader.phoneVoice", "1");
  localStorage.setItem("reader.kokoro", "1");
}, { NATIVE, CLIP_MS, WAV: wav(CLIP_MS).toString("base64"), DARK });

await page.goto(`${BASE}/viewer/web/viewer.html?file=${encodeURIComponent(doc.served)}`);
await page.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pagesCount > 0 && window.pdfReader && window.__pdfWriter && document.querySelector("#readerVoice option"), null, { timeout: 60000 });
await page.waitForSelector("#editSource:not([hidden])", { state: "attached", timeout: 15000 });
await page.evaluate(() => { window.__loads = 0; window.PDFViewerApplication.eventBus.on("documentloaded", () => window.__loads++); });
check("the look is the one asked for", (await page.evaluate(() => document.documentElement.classList.contains("pdfDark"))) === DARK, DARK ? "dark" : "light");

const reading = () => page.evaluate(() => document.getElementById("readerPlay").classList.contains("on"));
const loads = () => page.evaluate(() => window.__loads);
// The sentence being spoken: [paragraph, sentence] read off its printed words, and the page it is printed on.
const cur = () => page.evaluate(async () => {
  const c = window.pdfReader.cur();
  if (!c) return null;
  const e = (await window.pdfReader.sentences(c.page))[c.idx];
  const m = /Paragraph (\d+) sentence (\d+)/.exec(e?.text || "");
  return m ? { n: +m[1], k: +m[2], page: e.page } : null;
});
const until = async (f, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(120)) { const v = await f(); if (v) return v; } return null; };
const tap = async (p) => { if (PHONE) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y); };
// A word as printed on the page (the text layer), on screen.
const wordAt = (w) => page.evaluate((word) => {
  for (const sp of document.querySelectorAll("#viewer .textLayer span")) {
    const node = sp.firstChild;
    if (!node || node.nodeType !== 3) continue;
    const i = node.textContent.indexOf(word);
    if (i < 0) continue;
    const r = document.createRange(); r.setStart(node, i); r.setEnd(node, i + word.length);
    const b = r.getBoundingClientRect();
    if (b.width && b.top > 0 && b.bottom < innerHeight) return { x: b.left + b.width / 2, y: b.top + b.height / 2, page: +sp.closest(".page").dataset.pageNumber };
  }
  return null;
}, w);
const writeOn = (on) => page.evaluate((v) => { const b = document.getElementById("editSource"); if ((b.getAttribute("aria-pressed") === "true") !== v) b.click(); }, on);
// Open paragraph n in Write (a tap on its words). Returns the editor's height as opened.
const openPara = async (n) => {
  await writeOn(true);
  await page.waitForFunction(() => document.body.classList.contains("writeMode"));
  const at = await wordAt(`${n}x2`);
  if (!at) return null;
  await tap(at);
  try { await page.waitForSelector(".wrEd.wrOpen", { timeout: 5000 }); } catch { return null; }
  await wait(300);
  return page.evaluate(() => document.querySelector(".wrEd.wrOpen").getBoundingClientRect().height);
};
const closeUnchanged = async () => { await page.keyboard.press("Escape"); await page.waitForFunction(() => !document.querySelector(".wrEd")).catch(() => {}); };

// Where the words of sentence [n, k] are on screen now, as the reader sees them: in a Write editor that holds them
// (the typed words), else the printed words, moved down by `shift` when they lie below the paragraph `shiftBelow`.
// A sentence runs from "Paragraph n sentence k" to the next full stop.
const placeOf = (n, k, shiftBelow = 0, shift = 0) => page.evaluate(([n, k, shiftBelow, shift]) => {
  const want = `Paragraph${n}sentence${k}`;
  const find = (root) => {
    const map = [];
    let s = "";
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) for (let i = 0; i < t.textContent.length; i++) if (/\S/.test(t.textContent[i])) { s += t.textContent[i]; map.push([t, i]); }
    const a = s.indexOf(want);
    if (a < 0) return null;
    const b = s.indexOf(".", a);
    const r = document.createRange();
    r.setStart(...map[a]);
    r.setEnd(map[b][0], map[b][1] + 1);
    return [...r.getClientRects()].filter((x) => x.width > 2 && x.height > 2).map((x) => ({ x: x.left, y: x.top, w: x.width, h: x.height }));
  };
  for (const ed of document.querySelectorAll("#viewer .wrEd")) { const r = find(ed); if (r) return { where: "editor", rects: r }; }
  for (const tl of document.querySelectorAll("#viewer .textLayer")) {
    const r = find(tl);
    if (r) return { where: n > shiftBelow && shiftBelow ? "below an edit" : "print", rects: n > shiftBelow && shiftBelow ? r.map((x) => ({ ...x, y: x.y + shift })) : r };
  }
  return null;
}, [n, k, shiftBelow, shift]);

// The mark's tint where the words are: the share of pixels in the middle half of each line of the sentence whose red
// stands clear of their blue (the mark is yellow, orange in the dark look; print is grey, the round's new text blue).
let shot = 0;
async function markShown(label, n, k, shiftBelow = 0, shift = 0) {
  const place = await placeOf(n, k, shiftBelow, shift);
  if (!place) return { ok: false, info: "words not found on screen" };
  const png = PNG.sync.read(await page.screenshot());
  let tinted = 0, all = 0;
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const r of place.rects) {
    const x0 = Math.round((r.x + 1) * SCALE), x1 = Math.round((r.x + r.w - 1) * SCALE);
    const y0 = Math.round((r.y + r.h * 0.25) * SCALE), y1 = Math.round((r.y + r.h * 0.75) * SCALE);
    for (let y = Math.max(0, y0); y < Math.min(png.height, y1); y++) for (let x = Math.max(0, x0); x < Math.min(png.width, x1); x++) {
      const i = (y * png.width + x) * 4;
      all++;
      if (png.data[i] - png.data[i + 2] > 40) tinted++;
    }
    box.x0 = Math.min(box.x0, r.x); box.y0 = Math.min(box.y0, r.y); box.x1 = Math.max(box.x1, r.x + r.w); box.y1 = Math.max(box.y1, r.y + r.h);
  }
  // The crop: the sentence with some page around it.
  const pad = 24;
  const cx = Math.max(0, Math.round((box.x0 - pad) * SCALE)), cy = Math.max(0, Math.round((box.y0 - pad) * SCALE));
  const cw = Math.min(png.width - cx, Math.round((box.x1 - box.x0 + 2 * pad) * SCALE)), ch = Math.min(png.height - cy, Math.round((box.y1 - box.y0 + 2 * pad) * SCALE));
  const crop = new PNG({ width: cw, height: ch });
  PNG.bitblt(png, crop, cx, cy, cw, ch, 0, 0);
  const path = `${DIR}/crops/${String(++shot).padStart(2, "0")}-${label}.png`;
  writeFileSync(path, PNG.sync.write(crop));
  const share = all ? tinted / all : 0;
  return { ok: share > 0.5, info: `${place.where}, ${(share * 100).toFixed(0)}% tinted, ${path}` };
}
// Check the mark at the sentence being spoken, as long as `still(c)` holds for it (the voice moves on every 3 s: a
// check that straddles a sentence change is taken again).
async function checkMark(name, still, shiftBelow = 0, shift = 0) {
  for (let i = 0; i < 4; i++) {
    const c = await cur();
    if (!c || !still(c)) { await wait(200); continue; }
    await wait(250); // the mark of a sentence just started is drawn
    const r = await markShown(name.replace(/[^a-z0-9]+/gi, "-").slice(0, 60), c.n, c.k, shiftBelow, shift);
    const c2 = await cur();
    if (c2?.n !== c.n || c2?.k !== c.k) continue;
    return check(`${name} [spoken: ${c.n}.${c.k}]`, r.ok, r.info);
  }
  check(name, false, "the voice was never where this moment needs it");
}

const pages = await page.evaluate(() => window.PDFViewerApplication.pdfViewer.pagesCount);
check("fixture has two pages or more", pages >= 2, `${pages}`);
await page.waitForSelector('.page[data-page-number="1"] .textLayer span:not(.markedContent)', { state: "attached" });
const onPage1 = await page.evaluate(() => window.PDFViewerApplication.pdfViewer.getPageView(0).div.textContent);
const lastOnPage1 = Math.max(...[...onPage1.matchAll(/item (\d+)x3/g)].map((m) => +m[1]));
check("page 1 holds paragraphs 1 to 9 whole", lastOnPage1 >= 9, `${lastOnPage1}`);

// ---- reading from paragraph 2 ------------------------------------------------------------------------------------
await page.evaluate(async () => {
  const list = await window.pdfReader.sentences(1);
  window.pdfReader.read(1, list.findIndex((x) => /Paragraph 2 sentence 1/.test(x.text)));
});
check("▶ reading started", !!(await until(reading, 8000)));
check("M0 reading, no Write: the mark is on the spoken sentence", !!(await until(cur, 5000)));
await checkMark("M0 no Write", () => true);

// ---- M1: a paragraph open in Write, nothing changed ---------------------------------------------------------------
// (a) one below the spoken paragraph: the spoken sentence is above the editor.
let c = await until(async () => { const x = await cur(); return x && x.k <= 2 ? x : null; });
let P = c.n;
await openPara(P + 1);
await checkMark("M1 open below the spoken paragraph", (x) => x.n === P);
await closeUnchanged();
// (b) the spoken paragraph itself.
c = await until(async () => { const x = await cur(); return x && x.k <= 2 ? x : null; });
P = c.n;
await openPara(P);
await checkMark("M1 the spoken paragraph open", (x) => x.n === P);
await closeUnchanged();
// (c) one above the spoken paragraph: the spoken sentence is below the editor.
c = await until(async () => { const x = await cur(); return x && x.k <= 2 ? x : null; });
P = c.n;
await openPara(P - 1);
await checkMark("M1 open above the spoken paragraph", (x) => x.n === P);
await closeUnchanged();

// ---- M2: a change saved, the rebuilt PDF not in yet ---------------------------------------------------------------
// While the voice is in paragraph R, paragraph R+1 gets words enough for one more line; Write stays on, so the
// rebuilt PDF waits (writer.js ready(): 30 s with no edit).
c = await until(async () => { const x = await cur(); return x && x.k === 1 ? x : null; });
const R = c.n, E = R + 1;
const h0 = await openPara(E);
const typedOk = await page.evaluate((w) => {
  const el = document.querySelector(".wrEd.wrOpen");
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let t = walk.nextNode(); t; t = walk.nextNode()) {
    const i = t.textContent.indexOf(w);
    if (i < 0) continue;
    const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + w.length);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    return true;
  }
  return false;
}, `${E}x1`);
const TYPED = `${E}x1, now followed by a long run of invented words that makes this paragraph one printed line longer than before`;
await page.keyboard.type(TYPED);
const h1 = await page.evaluate(() => document.querySelector(".wrEd.wrOpen").getBoundingClientRect().height);
const done = await page.evaluate(() => { const b = document.querySelector(".wrDone"); const r = b?.getBoundingClientRect(); return r && { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
await tap(done);
const saved = await until(() => readFileSync(doc.md, "utf8").includes(TYPED), 8000);
await writeOn(true);
const n0 = await loads();
const D = h1 - h0;
check("M2 setup: the change is saved, one line longer, Write on again", typedOk && !!saved && D > 5, `${D.toFixed(1)} px longer`);
await until(async () => (await cur())?.n === E, 15000);
await checkMark("M2 inside the changed paragraph (typed words)", (x) => x.n === E);
await until(async () => (await cur())?.n === E + 1, 15000);
await checkMark("M2 below the changed paragraph (lines moved)", (x) => x.n === E + 1, E, D);
check("…before the rebuilt PDF came in", (await loads()) === n0);
// M4a: pause and resume while the change waits.
await page.evaluate(() => document.getElementById("readerPlay").click());
await wait(700);
check("M4 paused during M2", !(await reading()));
await page.evaluate(() => document.getElementById("readerPlay").click());
await until(reading, 5000);
await wait(600);
await checkMark("M4 resumed during M2", (x) => x.n >= E, E, D);
check("…still before the rebuilt PDF came in", (await loads()) === n0);

// ---- M3: the rebuilt PDF swapped in -------------------------------------------------------------------------------
await writeOn(false);
check("M3 Write off: the rebuilt PDF swapped in", !!(await until(async () => (await loads()) > n0, 40000)));
await wait(2500);
check("M3 still reading after the swap", await reading());
await checkMark("M3 after the swap", () => true);
// M4b: pause and resume after the swap.
await page.evaluate(() => document.getElementById("readerPlay").click());
await wait(700);
await page.evaluate(() => document.getElementById("readerPlay").click());
await until(reading, 5000);
await wait(600);
await checkMark("M4 resumed after the swap", () => true);
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
server.kill();
const failed = results.filter((x) => !x).length;
console.log(`${failed ? "FAIL" : "PASS"} ${results.length - failed}/${results.length} (${MODE}${DARK ? ", dark" : ""})${failed ? `: ${failedMoments.join("; ")}` : ""}`);
process.exit(failed ? 1 : 0);
