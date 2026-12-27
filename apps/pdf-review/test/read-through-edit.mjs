// Read-aloud goes on through an edit, an approval, Approve all and the rebuilt PDF's swap (2026-11-20). Need: an
// edit or an approval made while it reads never stops the voice or sends it back to an earlier place, and the
// voice reads the new words. A real browser on a throwaway document with its own .md, against a server this test
// starts itself (its own port, state and open folder). The speech engine is a stand-in: /api/tts answers 0.8 s of
// silence, and with NATIVE=1 a stand-in for the phone app's reader (window.JarvisNative, modelled on
// JarvisReader.kt: a new list starts speaking its first row at once, cutting the sentence in flight) does the
// reading instead of the page.
//   node test/read-through-edit.mjs            desktop, the page's own voice
//   PHONE=1 node test/read-through-edit.mjs    phone layout (411x922, touch), the page's own voice
//   NATIVE=1 node test/read-through-edit.mjs   phone layout, the app reads (readQueue)
// (Pi: PW_CHROMIUM=/usr/bin/chromium; exit 0 = PASS)
// Checks, while it reads: a ✏️ Write save of a paragraph ahead (Write stays on, so the rebuilt PDF waits: the new
// words must be read from the page's own edit), then the swap; a ✓ Approve and its swap; ✓ Approve all and its
// swap. No sentence is cut, every sentence is started once and in order (none skipped, none again). Then paused: an
// edit and its swap leave it paused on the same sentence, and ▶ Read goes on from there.
import { createRequire } from "node:module";
import { mkdirSync, rmSync, openSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fixtureDoc } from "./fixture.mjs";
const require = createRequire(new globalThis.URL("../../../package.json", import.meta.url));
const { chromium } = require("playwright");
const ROOT = new URL("..", import.meta.url).pathname;
const NATIVE = !!process.env.NATIVE;
const PHONE = !!process.env.PHONE || NATIVE;
const MODE = NATIVE ? "native" : PHONE ? "phone" : "desktop";
const DIR = `/tmp/jarvis/pdf-native-edit/read-through-${MODE}`;
const PORT = process.env.RT_TEST_PORT || { desktop: 18871, phone: 18872, native: 18873 }[MODE];
const NAME = `read-through-${MODE}`;
const CLIP_MS = 800;
const PARAS = 34;

rmSync(`${DIR}/state`, { recursive: true, force: true });
mkdirSync(`${DIR}/state`, { recursive: true });
// Every sentence names its paragraph and its place, so what is read can be put in reading order.
const para = (n) => [1, 2, 3].map((k) => `Paragraph ${n} sentence ${k} tells the listener something plain about reading, item ${n}x${k}.`).join(" ");
const nw = (s) => `<div class="nw" markdown="1">\n\n${s}\n\n</div>`;
const BLUE = new Set([5, 7, 11, 19]);
const doc = fixtureDoc(DIR, NAME, Array.from({ length: PARAS }, (_, i) => (BLUE.has(i + 1) ? nw(para(i + 1)) : para(i + 1))));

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

// 0.8 s of silence, 8 kHz mono: the stand-in for Piper.
function wav(ms) {
  const rate = 8000, n = Math.round((rate * ms) / 1000), b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined, args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext(PHONE ? { viewport: { width: 411, height: 922 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true } : { viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error" && !/favicon|ERR_|404/.test(m.text())) errors.push(`${m.text()} [${phase}]`); });
let phase = "start"; // which step a page error came in
// What was spoken, as the listener hears it. `starts`: each sentence as it begins; `cuts`: a sentence stopped before
// its end by anything but the test's own Pause; `tts`: the words sent to the voice.
await page.addInitScript(({ NATIVE, CLIP_MS, WAV }) => {
  window.__rt = { starts: [], cuts: [], userPause: false, tts: [] };
  // The speech engine: /api/tts answers the silence here, in the page (the viewer's service worker would take a
  // request routed from outside to the real server).
  const bytes = Uint8Array.from(atob(WAV), (c) => c.charCodeAt(0));
  const fetch0 = window.fetch;
  window.fetch = function (url, opts) {
    // Provide the silent engine's menu entry even on a host without installed voices.
    if (String(url).endsWith("/api/voices")) {
      return Promise.resolve(Response.json({ default: "kokoro:test", voices: ["kokoro:test"] }));
    }
    if (String(url).endsWith("/api/tts")) {
      window.__rt.tts.push(JSON.parse(opts?.body || "{}").text || "");
      return Promise.resolve(new Response(bytes, { status: 200, headers: { "Content-Type": "audio/wav" } }));
    }
    return fetch0.apply(this, arguments);
  };
  const P = HTMLMediaElement.prototype;
  const pause0 = P.pause;
  P.pause = function () {
    if (!this.paused && !this.ended && this.currentTime > 0.05 && this.currentTime < this.duration - 0.05 && !window.__rt.userPause) window.__rt.cuts.push({ t: Date.now(), at: this.currentTime, how: "pause" });
    return pause0.call(this);
  };
  const desc = Object.getOwnPropertyDescriptor(P, "src");
  Object.defineProperty(P, "src", { ...desc, set(v) {
    if (!this.paused && !this.ended && this.currentTime > 0.05 && this.currentTime < this.duration - 0.05) window.__rt.cuts.push({ t: Date.now(), at: this.currentTime, how: "src" });
    return desc.set.call(this, v);
  } });
  if (!NATIVE) return;
  // The phone app's reader (JarvisReader.kt), cut down: load() replaces the list and speaks row 0 at once
  // (QUEUE_FLUSH), append() adds rows, ctl pause/resume/stop/state; a {ev:"reader"} event at each sentence.
  const A = { q: "", doc: "", items: [], at: 0, playing: false, more: false, gen: 0, t0: 0, timer: 0, loads: 0 };
  window.__app = A;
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
    A.t0 = Date.now();
    window.__rt.starts.push({ t: A.t0, text: it[0] });
    const gen = A.gen;
    A.timer = setTimeout(() => { if (gen !== A.gen || !A.playing) return; A.at++; speak(); }, CLIP_MS + (it[2] === "para" ? 300 : 0));
    fire("at");
  };
  // A new list, a pause or a stop while a sentence is under way cuts it (the first 50 ms are not heard).
  const cutIfSpeaking = (how) => { if (A.playing && A.items[A.at] && Date.now() - A.t0 > 50 && Date.now() - A.t0 < CLIP_MS - 50 && !window.__rt.userPause) window.__rt.cuts.push({ t: Date.now(), how }); };
  const parse = (j) => JSON.parse(j);
  window.JarvisNative = {
    speak: () => {}, stopSpeaking: () => {}, voices: () => {},
    readQueue(j) {
      const o = parse(j);
      cutIfSpeaking("readQueue");
      // A sentence started under 50 ms ago is not heard: the new list's row 0 is the listener's start.
      if (A.playing && A.items[A.at] && Date.now() - A.t0 <= 50) window.__rt.starts.pop();
      A.loads++; A.q = o.q; A.doc = o.doc; A.items = [...o.items]; A.more = !!o.more; A.at = 0; A.gen++; A.playing = A.items.length > 0 || A.more; speak();
    },
    readAppend(j) { const o = parse(j); if (o.q !== A.q) return; A.items.push(...o.items); A.more = !!o.more; if (A.playing && !A.items[A.at + 1] && Date.now() - A.t0 > CLIP_MS) speak(); },
    readCtl(cmd) {
      if (cmd === "pause" && A.playing) { cutIfSpeaking("pause"); A.playing = false; A.gen++; clearTimeout(A.timer); fire("paused"); }
      else if (cmd === "resume" && !A.playing && A.items.length) { A.playing = true; A.gen++; speak(); }
      else if (cmd === "stop") { cutIfSpeaking("stop"); A.playing = false; A.gen++; clearTimeout(A.timer); A.items = []; fire("stopped"); }
      else if (cmd === "state") fire("state");
    },
  };
  localStorage.setItem("reader.voice", "phone");
  localStorage.setItem("reader.phoneVoice", "1");
  localStorage.setItem("reader.kokoro", "1");
}, { NATIVE, CLIP_MS, WAV: wav(CLIP_MS).toString("base64") });

await page.goto(`${BASE}/viewer/web/viewer.html?file=${encodeURIComponent(doc.served)}`);
await page.waitForFunction(() => window.PDFViewerApplication?.pdfViewer?.pagesCount > 0 && window.pdfReader && window.__pdfApprove && window.__pdfWriter && document.querySelector("#readerVoice option"), null, { timeout: 60000 });
await page.waitForSelector("#editSource:not([hidden])", { state: "attached", timeout: 15000 });
await page.evaluate(() => {
  window.__loads = 0;
  window.__swapAt = [];
  window.PDFViewerApplication.eventBus.on("documentloaded", () => { window.__loads++; window.__swapAt.push(Date.now()); });
});
const pages = await page.evaluate(() => window.PDFViewerApplication.pdfViewer.pagesCount);
check("fixture has three pages or more", pages >= 3, `${pages}`);
for (let i = 0; i < 40 && (await page.evaluate(() => window.__pdfApprove.items().length)) < BLUE.size; i++) await wait(250);
check("the four blue paragraphs have their buttons", (await page.evaluate(() => window.__pdfApprove.items().length)) === BLUE.size);

// The key of a sentence in reading order: paragraph * 10 + sentence; the title is 0.
const keyOf = (text) => { const m = /Paragraph (\d+) sentence (\d+)/.exec(text || ""); return m ? +m[1] * 10 + +m[2] : 0; };
const order = [];
for (let n = 1; n <= PARAS; n++) for (let k = 1; k <= 3; k++) order.push(n * 10 + k);
// What sentence each start was: the page's own voice plays blob URLs, so its starts are matched to the reader's place.
const startKeys = async () => {
  const s = await page.evaluate(() => window.__rt.starts);
  if (NATIVE) return s.map((x) => ({ t: x.t, key: keyOf(x.text), text: x.text }));
  // A start is the first play of a clip (each sentence is its own blob); "playing" fires again when the same clip goes
  // on after a stall or a pause, and may fire late, with the clip already under way, when the page is busy.
  const seen = new Set();
  return s.filter((x) => !seen.has(x.src) && seen.add(x.src)).map((x) => ({ t: x.t, key: x.key ?? null }));
};
if (!NATIVE) {
  // The page's voice: at each start, the sentence the reader is on (its text from the page's list).
  await page.evaluate(() => {
    const audio = window.pdfReader.audio;
    audio.addEventListener("playing", async () => {
      const rec = { t: Date.now(), at: audio.currentTime, src: audio.currentSrc };
      window.__rt.starts.push(rec);
      const cur = window.pdfReader.cur();
      if (!cur) return;
      const list = await window.pdfReader.sentences(cur.page);
      rec.text = list[cur.idx]?.text || "";
      const m = /Paragraph (\d+) sentence (\d+)/.exec(rec.text);
      rec.key = m ? +m[1] * 10 + +m[2] : 0;
    });
  });
}
const loads = () => page.evaluate(() => window.__loads);
const cuts = () => page.evaluate(() => window.__rt.cuts.length);
const swapAfter = async (n0, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if ((await loads()) > n0) return true; return false; };
const reading = () => page.evaluate(() => document.getElementById("readerPlay").classList.contains("on"));
const tap = async (p) => { if (PHONE) await page.touchscreen.tap(p.x, p.y); else await page.mouse.click(p.x, p.y); };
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
// Show the page that holds `word` (the reader stops following while he looks elsewhere), scrolled to it.
const showWord = async (word) => {
  for (let p = 1; p <= pages; p++) {
    await page.evaluate((n) => { window.PDFViewerApplication.page = n; }, p);
    await wait(500);
    const has = await page.evaluate(([n, w]) => window.PDFViewerApplication.pdfViewer.getPageView(n - 1)?.div?.textContent.includes(w), [p, word]);
    if (!has) continue;
    await page.evaluate(([n, w]) => {
      for (const sp of window.PDFViewerApplication.pdfViewer.getPageView(n - 1).div.querySelectorAll(".textLayer span")) if (sp.textContent.includes(w)) { sp.scrollIntoView({ block: "center" }); return; }
    }, [p, word]);
    await wait(500);
    return wordAt(word);
  }
  return null;
};
const writeOn = (on) => page.evaluate((v) => { const b = document.getElementById("editSource"); if ((b.getAttribute("aria-pressed") === "true") !== v) b.click(); }, on);
// One Write save: Write on, tap the word, replace it, ✓ Done. keepOn: Write on again afterwards, so the rebuilt PDF
// waits (writer.js ready(): 30 s with no edit); else Write off, so the swap comes as soon as the Pi has built it.
const writeEdit = async (word, typed, keepOn = false) => {
  await writeOn(true);
  await page.waitForFunction(() => document.body.classList.contains("writeMode"));
  await wait(1200);
  const at = await showWord(word);
  if (!at) return "word not found";
  await tap(at);
  try { await page.waitForSelector(".wrEd.wrOpen", { timeout: 5000 }); } catch { return "no editor"; }
  await page.evaluate((w) => {
    const el = document.querySelector(".wrEd.wrOpen");
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const i = n.textContent.indexOf(w);
      if (i < 0) continue;
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + w.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      return;
    }
  }, word);
  await page.keyboard.type(typed);
  const done = await page.evaluate(() => { const b = document.querySelector(".wrDone"); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  if (!done) return "no Done";
  await tap(done);
  await page.waitForFunction(() => !document.querySelector(".wrEd.wrOpen"));
  for (let i = 0; i < 40 && !readFileSync(doc.md, "utf8").includes(typed); i++) await wait(100);
  if (!readFileSync(doc.md, "utf8").includes(typed)) return "not saved";
  await writeOn(keepOn);
  return "";
};
const clickApprove = (sel) => page.evaluate((s) => { const b = document.querySelector(s); if (!b) return false; b.click(); return true; }, sel);

// ---- 1. reading: start at paragraph 2 ----------------------------------------------------------------------------
await page.evaluate(async () => {
  const list = await window.pdfReader.sentences(1);
  const idx = list.findIndex((x) => /Paragraph 2 sentence 1/.test(x.text));
  window.pdfReader.read(1, idx);
});
for (let i = 0; i < 40 && !(await reading()); i++) await wait(100);
check("▶ reading started", await reading());
await wait(2500);

phase = "write";
// a. ✏️ Write: a paragraph ahead of the voice gets new words; Write stays on, so the rebuilt PDF waits.
let n0 = await loads();
const wrote = await writeEdit("8x2", "8x2 freshly edited", true);
check("a Write save while it reads", wrote === "", wrote);
let reached = false;
for (const end = Date.now() + 40000; Date.now() < end && !reached; await wait(200)) reached = (await startKeys()).some((s) => s.key >= 83);
check("the voice reached the sentence after the edited one", reached);
check("…before the rebuilt PDF came in (the new words came from the page's edit)", (await loads()) === n0, `${(await loads()) - n0} swap(s)`);
await writeOn(false);
const tWrite = Date.now();
check("Write off: the rebuilt PDF swapped in", await swapAfter(n0), `${((Date.now() - tWrite) / 1000).toFixed(1)} s`);
await wait(2500);
check("still reading after the Write swap", await reading());

phase = "approve";
// b. ✓ Approve on one blue paragraph, then the swap (once no approval came for 8 s).
n0 = await loads();
const pressed = await page.evaluate(() => { const it = window.__pdfApprove.items().find((x) => /Paragraph 11 /.test(x.old)); window.PDFViewerApplication.page = it.page; return it.index; });
await wait(700);
check("✓ Approve pressed while it reads", await clickApprove(`.apBtn:not(.apAll)[data-index="${pressed}"]`));
check("the rebuilt PDF swapped in after the approval", await swapAfter(n0));
await wait(2000);
check("still reading after the Approve swap", await reading());

phase = "approve all";
// c. ✓ Approve all, then the swap.
n0 = await loads();
await page.evaluate(() => { window.PDFViewerApplication.page = 1; });
await wait(700);
check("✓ Approve all pressed while it reads", await clickApprove(".apBtn.apAll"));
check("the rebuilt PDF swapped in after Approve all", await swapAfter(n0));
await wait(2500);
check("still reading after the Approve all swap", await reading());

const cutsWhileReading = await cuts();
const seq = await startKeys();
check("no sentence was cut by an edit, an approval or a swap", cutsWhileReading === 0, `${cutsWhileReading} cut`);
const keys = seq.map((s) => s.key).filter((k) => k != null);
const from = order.indexOf(keys[0]);
const expect = order.slice(from, from + keys.length);
const firstOff = keys.findIndex((k, i) => k !== expect[i]);
check("every sentence was started once, in order: none again, none skipped", from >= 0 && firstOff < 0,
  firstOff < 0 ? `${keys.length} sentences, ${keys[0]} to ${keys.at(-1)}` : `at #${firstOff}: heard ${keys.slice(Math.max(0, firstOff - 2), firstOff + 3).join(",")}, expected ${expect.slice(Math.max(0, firstOff - 2), firstOff + 3).join(",")}`);
const gaps = seq.slice(1).map((s, i) => s.t - seq[i].t);
const longest = Math.max(0, ...gaps);
// The silences a swap fell in (from half a second before a sentence started to the next start): the claim is that a
// swap never silences the voice. The longest silence overall is said too; under load opening the editor can stall it.
const swapAt = await page.evaluate(() => window.__swapAt);
const swapGaps = gaps.filter((g, i) => swapAt.some((t) => t >= seq[i].t - 500 && t <= seq[i + 1].t));
const gi = gaps.indexOf(longest);
check("no swap made the voice go quiet for more than 2.5 s", swapGaps.length > 0 && Math.max(...swapGaps) < 2500,
  `${swapGaps.length} silences with a swap in them, longest ${(Math.max(0, ...swapGaps) / 1000).toFixed(1)} s; longest overall ${(longest / 1000).toFixed(1)} s after ${seq[gi]?.key}`);
const heard = NATIVE ? seq.map((s) => s.text) : await page.evaluate(() => window.__rt.tts);
const p8 = heard.filter((t) => /Paragraph 8 sentence 2/.test(t));
check("the edited sentence is read with the new words", p8.length > 0 && p8.every((t) => t.includes("freshly edited")), JSON.stringify(p8.map((t) => t.slice(-40))));

phase = "pause";
// ---- 2. paused: an edit and its swap leave it paused on the same sentence ------------------------------------------
await page.evaluate(() => { window.__rt.userPause = true; document.getElementById("readerPlay").click(); });
await wait(600);
check("⏸ pauses", !(await reading()));
// Where the reader holds its place once paused (the sentence paused in, or the next one when the pause fell between two).
const curKeyNow = () => page.evaluate(async () => { const c = window.pdfReader.cur(); if (!c) return null; const l = await window.pdfReader.sentences(c.page); const m = /Paragraph (\d+) sentence (\d+)/.exec(l[c.idx]?.text || ""); return m ? +m[1] * 10 + +m[2] : 0; });
const pausedAt = await curKeyNow();
const startsPaused = (await startKeys()).length;
n0 = await loads();
const wrote2 = await writeEdit("33x1", "33x1 also edited");
check("a Write save while paused", wrote2 === "", wrote2);
check("the rebuilt PDF swapped in while paused", await swapAfter(n0));
await wait(2500);
check("still paused after the swap: nothing started", !(await reading()) && (await startKeys()).length === startsPaused);
const curKey = await curKeyNow();
check("paused on the same sentence", curKey === pausedAt, `paused at ${pausedAt}, now ${curKey}`);
await page.evaluate(() => { window.__rt.userPause = false; document.getElementById("readerPlay").click(); });
await wait(CLIP_MS * 3);
const after = (await startKeys()).slice(startsPaused).map((s) => s.key).filter((k) => k != null);
const goOn = order.slice(order.indexOf(pausedAt), order.indexOf(pausedAt) + 3);
check("▶ Read goes on from there", after.length >= 1 && (after[0] === pausedAt || after[0] === goOn[1]) && after.every((k, i) => i === 0 || order.indexOf(k) === order.indexOf(after[i - 1]) + 1), `paused at ${pausedAt}, then ${after.join(",")}`);
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
server.kill();
const failed = results.filter((x) => !x).length;
console.log(`${failed ? "FAIL" : "PASS"} ${results.length - failed}/${results.length} (${MODE})`);
process.exit(failed ? 1 : 0);
