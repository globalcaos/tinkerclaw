// ▶ when the phone's reading service fails (2026-12-11, need: the PDF viewer's play button works again).
// Inside the Jarvis app the reader hands the reading list to the app's service (JarvisNative.readQueue) and follows its
// events. The service keeps the speech engine that failed, so when the phone's speech service had died under it every
// ▶ ended the same way (the button back at ▶ Read, nothing said) until the app restarted. The page now stops the service
// after an error (its stop command makes a new engine) and starts the list again from the same sentence, once per press.
// A stand-in for the service, in three kinds of day:
//   H1 a dead engine that stop repairs: ONE press ends up reading (readQueue, stop, readQueue), the error is told in a
//      note and in the client log, ⏸ Pause shows, and the next press pauses
//   H2 an engine that never recovers: one press makes two tries and no more (no loop), the button is back at ▶ Read,
//      and the next press tries again
//   H3 a healthy engine: one press, one readQueue, no stop
//   H4 the client log names the way each press went (reader-press), how it started and what the service reported
// MODE is ignored: this is always the phone. node test/reader-heal.mjs  (own server on its own port; exit 0 = PASS)
import { testServer, makeDoc, launch, check as checkLib, until, wait, failed } from "./contract-lib.mjs";
import { readFileSync } from "node:fs";

const srv = testServer("heal", 18871);
await srv.start();
const doc = makeDoc(srv, "heal");
const browser = await launch();
const errors = [];
const check = (what, ok, detail = "") => checkLib(Boolean(ok), what, detail);

// A stand-in for JarvisReader.kt: a list, a place, a speech engine that may be dead (kind: "dead" = stop repairs it,
// "stubborn" = never, "healthy"), and the events it reports.
const STAND_IN = (kind) => () => {
  const A = (window.__app = { kind: window.__kind || "healthy", dead: false, calls: [], q: null, doc: null, items: [], at: 0, playing: false });
  A.dead = A.kind !== "healthy";
  const emit = (state, extra = {}) => {
    const it = A.items[Math.min(A.at, A.items.length - 1)];
    window.dispatchEvent(new CustomEvent("jarvis-native", { detail: { ev: "reader", state, q: A.q, doc: A.doc, page: it?.[4], idx: it?.[5], active: Boolean(it), playing: A.playing, rate: "1", ...extra } }));
  };
  const say = () => {
    if (A.dead) { A.playing = false; setTimeout(() => emit("error", { message: "the phone's speech engine refused the sentence" }), 15); return; }
    A.playing = true;
    setTimeout(() => emit("at"), 15);
  };
  window.JarvisNative = {
    speak() {}, stopSpeaking() {}, voices() {},
    readQueue(json) { const o = JSON.parse(json); A.calls.push("readQueue"); A.q = o.q; A.doc = o.doc; A.items = o.items; A.at = 0; say(); },
    readAppend(json) { A.calls.push("readAppend"); A.items.push(...JSON.parse(json).items); },
    readCtl(cmd) {
      A.calls.push(`readCtl:${cmd}`);
      if (cmd === "stop") { if (A.kind === "dead") A.dead = false; A.items = []; A.playing = false; setTimeout(() => emit("stopped"), 10); }
      if (cmd === "resume") say();
      if (cmd === "pause") { A.playing = false; setTimeout(() => emit("paused"), 10); }
      if (cmd === "state") emit("state");
    },
  };
};

async function run(kind) {
  const ctx = await browser.newContext({ viewport: { width: 411, height: 922 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  await ctx.addInitScript((k) => { window.__kind = k; localStorage.setItem("reader.voice", "phone:en-gb-x-gbd-local"); }, kind);
  await ctx.addInitScript(STAND_IN(kind));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${kind}: ${e.message}`));
  await page.goto(doc.url);
  await page.waitForFunction(() => window.pdfReader && window.PDFViewerApplication?.pdfViewer?.pagesCount > 0 && document.querySelector(".textLayer span") && document.getElementById("readerPlay"), null, { timeout: 60000 });
  await wait(2500);
  const calls = () => page.evaluate(() => window.__app.calls.filter((c) => c !== "readCtl:state" && c !== "readAppend").join(" ")); // state: the page asks at load
  const text = () => page.textContent("#readerPlay");
  return { ctx, page, calls, text };
}
const clientLog = () => readFileSync(srv.log, "utf8").split("\n").filter((l) => l.includes("CLIENT"));
const logged = (ev) => clientLog().filter((l) => l.includes(`"event": "${ev}"`));

// ---- H1: a dead engine that stop repairs
{
  const { ctx, page, calls, text } = await run("dead");
  await page.click("#readerPlay");
  // The button shows ⏸ at the press, before the service's error comes back: wait for the second list, not the label.
  await until(async () => /Pause/.test(await text()) && (await calls()).startsWith("readQueue readCtl:stop readQueue"), 8000);
  check("H1 one press ends up reading", /Pause/.test(await text()), await text());
  check("...by stopping the service and handing the list over again", (await calls()).startsWith("readQueue readCtl:stop readQueue"), await calls());
  const note1 = await page.evaluate(() => document.querySelector(".rdNote")?.textContent || "");
  check("...and the error was told in a note", /speech engine/.test(note1), note1);
  await page.click("#readerPlay");
  await until(async () => /Read/.test(await text()), 5000);
  check("H1 the next press pauses", /Read/.test(await text()) && (await calls()).endsWith("readCtl:pause"), await calls());
  await ctx.close();
}
// ---- H2: an engine that never recovers
{
  const { ctx, page, calls, text } = await run("stubborn");
  await page.click("#readerPlay");
  await wait(4000);
  const c1 = await calls();
  check("H2 one press makes two tries and no more", c1 === "readQueue readCtl:stop readQueue", c1);
  check("...the button is back at ▶ Read", /Read/.test(await text()), await text());
  const note = await page.evaluate(() => document.querySelector(".rdNote")?.textContent || "");
  check("...and the note says why", /speech engine/.test(note), note);
  await page.click("#readerPlay");
  await wait(4000);
  const c2 = await calls();
  check("...and the next press tries again (resume, stop, a new list), and stops there", c2 === "readQueue readCtl:stop readQueue readCtl:resume readCtl:stop readQueue", c2);
  await ctx.close();
}
// ---- H3: a healthy engine
{
  const { ctx, page, calls, text } = await run("healthy");
  await page.click("#readerPlay");
  await until(async () => /Pause/.test(await text()), 8000);
  await wait(1200);
  const c = await calls();
  check("H3 healthy: one press, one list, no stop", c === "readQueue" && /Pause/.test(await text()), `${c} / ${await text()}`);
  await ctx.close();
}
// ---- H4: the client log
await until(() => logged("reader-heal").length >= 2 && logged("reader-error").length >= 2, 15000);
check("H4 reader-press names the way the press went", logged("reader-press").some((l) => /"path": "from-(place|saved|page)"/.test(l)) && logged("reader-press").some((l) => /"path": "pause"/.test(l)), logged("reader-press").map((l) => l.match(/"path": "[a-z-]+"/)?.[0]).join(" "));
check("...reader-start says it went through the app", logged("reader-start").some((l) => /"via": "app"/.test(l)));
check("...reader-app tells what the service reported, once per change", logged("reader-app").some((l) => /"state": "error"/.test(l)) && logged("reader-app").some((l) => /"state": "at"/.test(l)), logged("reader-app").length + " lines");
check("...reader-error and reader-heal are there", logged("reader-error").length >= 2 && logged("reader-heal").length >= 2, `${logged("reader-error").length} errors, ${logged("reader-heal").length} heals`);
check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
await srv.stop();
console.log(failed() ? `FAIL: ${failed()}` : "PASS");
process.exit(failed() ? 1 : 0);
