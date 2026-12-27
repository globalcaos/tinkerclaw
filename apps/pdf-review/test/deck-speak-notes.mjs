// Browser contracts for the trusted deck shell, opaque shim and disposable HTTP server.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { launch, ROOT, testServer } from "./contract-lib.mjs";

const srv = testServer("deck-speak-notes", 18934);
const where = "/papers/open/jarvistest/harbor-" + process.pid;
const path = where + "/Beacon #3 & tide.html";
const url = srv.base + "/viewer/web/deck.html?file=" + encodeURIComponent(encodeURI(path).replace("#", "%23"));
const errors = [];
let passed = 0,
  browser;

function check(ok, label) {
  assert.ok(ok, label);
  console.log("PASS", label);
  passed++;
}

async function shot(page, name) {
  if (!process.env.DECK_ARTIFACTS) return;
  // Let Chrome paint an opened overlay before capturing it. An immediate
  // screenshot can leave the frame underneath receiving the next tap.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: process.env.DECK_ARTIFACTS + "/" + name + ".png" });
}

async function open(page) {
  page.setDefaultTimeout(45000);
  page.on("pageerror", (e) => errors.push(e.message));
  if (process.env.DEBUG) page.on("console", (m) => console.log(m.type(), m.text().slice(0, 250)));
  await page.route("**/api/voices", (r) =>
    r.fulfill({
      json: {
        default: "kokoro:cedar",
        voices: ["kokoro:cedar", "kokoro:river"],
      },
    }),
  );
  await page.goto(url);
  await page.waitForFunction(
    () => window.deckView?.count === 3 && document.querySelector("#readerVoice")?.options.length,
  );
  return page.mainFrame().childFrames()[0];
}

async function marked(frame, expected) {
  await frame.waitForFunction((text) => {
    const ranges = CSS.highlights.get("deck-speech");
    if (text === null) return !ranges;
    const r = ranges && [...ranges][0];
    return r?.toString() === text && r.getBoundingClientRect().width > 0;
  }, expected);
}

async function speech() {
  const page = await browser.newPage();
  // Stub the media clock, not the reading loop. The server echoes the request as a
  // blob so we can inspect actual playback order independently of prefetch.
  await page.route("**/api/tts", (r) => r.fulfill({ json: r.request().postDataJSON() }));
  await page.addInitScript(() => {
    window.Audio = class {
      constructor() {
        window.audio = this;
        this.log = [];
        this.paused = true;
      }
      set src(url) {
        this.url = url;
        this.ended = false;
        this.currentTime = 0;
      }
      get src() {
        return this.url;
      }
      async play() {
        this.paused = false;
        this.log.push({ ...(await (await fetch(this.src)).json()), time: this.currentTime, speed: this.playbackRate });
      }
      pause() {
        this.paused = true;
      }
      finish() {
        if (this.paused) throw new Error("Cannot finish paused audio");
        this.ended = this.paused = true;
        this.onended();
      }
      removeAttribute() {
        this.url = "";
      }
      load() {}
    };
  });
  const frame = await open(page);
  const click = (id) => page.locator("#" + id).click();
  const next = () => page.evaluate(() => audio.finish());
  const play = async (count, text, index) => {
    await page.waitForFunction((n) => audio.log.length === n, count);
    await marked(frame, text);
    await page.waitForFunction((i) => deckView.index === i, index);
    assert.equal(await page.evaluate(() => audio.log.at(-1).text), text);
  };
  await click("readerSettings");
  await page.selectOption("#readerSpeed", "1.6");
  await page.selectOption("#readerVoice", "kokoro:river");
  await page.click("#readerSettingsDialog .recentClose");
  await click("readerPlay");
  await play(1, "Harbor lights", 0);
  check(
    await page.evaluate(() => audio.log[0].speed === 1.6 && audio.log[0].voice === "kokoro:river"),
    "settings choose the PDF reader's speed and voice",
  );
  await next();
  await play(2, "Look up.", 0);
  await shot(page, "speaking");
  await page.evaluate(() => {
    audio.currentTime = 0.12;
  });
  await click("readerPlay");
  await marked(frame, "Look up.");
  check(
    await page.evaluate(() => audio.paused && document.querySelector("#readerPlay").textContent.includes("Read")),
    "pause retains the sentence highlight",
  );
  await click("readerPlay");
  await play(3, "Look up.", 0);
  check(await page.evaluate(() => audio.log.at(-1).time === 0.12 && !audio.paused), "resume keeps the clip and offset");
  const remaining = [
    ["Count the wings.", 0],
    ["Beacon hill", 1],
    ["Follow the north shore.", 1],
    ["At the pier", 2],
    ["Café by the lagoon.", 2],
    ["Another café.", 2],
    ["Cafés close early.", 2],
  ];
  for (const [i, [text, index]] of remaining.entries()) {
    await next();
    await play(4 + i, text, index);
  }
  check(true, "nine sentences play in order with moving visible ranges and two slide advances");
  await next();
  await marked(frame, null);
  check(
    await page.evaluate(
      () => deckView.index === 2 && audio.paused && !document.querySelector("#readerPlay").classList.contains("on"),
    ),
    "the last sentence clears speech and leaves the last slide in view",
  );
  await click("previous");
  await page.waitForFunction(() => deckView.index === 1);
  await click("readerPlay");
  await play(11, "Beacon hill", 1);
  await next();
  await play(12, "Follow the north shore.", 1);
  await click("readerStop");
  await marked(frame, null);
  check(await page.evaluate(() => audio.paused && !audio.src), "Stop releases the current clip and highlight");
  await click("readerPlay");
  await play(13, "Beacon hill", 1);
  check(true, "Read after Stop starts at the beginning of the current slide");
  await click("readerSettings");
  await page.selectOption("#readerSpeed", "1.25");
  check(await page.evaluate(() => audio.playbackRate === 1.25), "changing speed updates a playing clip");
  await page.selectOption("#readerVoice", "kokoro:cedar");
  await play(14, "Beacon hill", 1);
  check(
    await page.evaluate(() => audio.log.at(-1).voice === "kokoro:cedar"),
    "changing voices restarts the current sentence in the new voice",
  );
  await page.click("#readerSettingsDialog .recentClose");
  await click("readerStop");
  await click("readerNext");
  await marked(frame, "Follow the north shore.");
  await click("readerPrev");
  await marked(frame, "Beacon hill");
  const stored = page.waitForResponse(
    (r) =>
      r.url().includes("/api/bookmark?") &&
      r.request().method() === "PUT" &&
      r.request().postDataJSON().idx === 1 &&
      r.ok(),
  );
  await click("readerNext");
  await stored;
  check(await page.evaluate(() => audio.paused), "paragraph buttons move the highlight while paused");
  await page.reload();
  await page.locator("#readerResume").waitFor();
  await click("readerResume");
  await page.waitForFunction(() => audio.log.at(-1)?.text === "Follow the north shore." && deckView.index === 1);
  check(true, "Resume restores the saved slide and sentence after reload");
  await click("readerStop");
  await click("previous");
  await page.waitForFunction(() => deckView.index === 0);
  const reopened = page.mainFrame().childFrames()[0];
  const chooseWord = () =>
    reopened.evaluate(() => {
      const node = document.querySelector("section.on p").firstChild;
      const i = node.data.indexOf("wings");
      getSelection().setBaseAndExtent(node, i, node, i + 5);
    });
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText(t) {
          window.copied = t;
        },
      },
    }),
  );
  await chooseWord();
  await click("selCopy");
  check(await page.evaluate(() => window.copied === "wings"), "Copy takes just the selected word");
  for (const id of ["selRead", "readerPlay"]) {
    await chooseWord();
    await page.waitForSelector("#selRead");
    const count = await page.evaluate(() => audio.log.length);
    await click(id);
    await page.waitForFunction((n) => audio.log.length > n, count);
    await marked(reopened, "Count the wings.");
    check(
      await page.evaluate(() => audio.log.at(-1)?.text === "Count the wings."),
      id + " starts with the selected sentence",
    );
    await click("readerStop");
  }
  await page.close();
}

async function phone() {
  const page = await browser.newPage({ viewport: { width: 411, height: 922 }, isMobile: true, hasTouch: true });
  await page.addInitScript(() => {
    window.calls = [];
    let list,
      dead = true;
    const report = (state) => {
      const row = list.items[0];
      const detail = {
        ev: "reader",
        state,
        doc: list.doc,
        q: list.q,
        page: row[4],
        idx: row[5],
        active: true,
        playing: state === "at",
        message: state === "error" ? "phone voice failed" : "",
      };
      setTimeout(() => dispatchEvent(new CustomEvent("jarvis-native", { detail })), 10);
    };
    window.JarvisNative = {
      speak() {},
      stopSpeaking() {},
      voices() {},
      readQueue(body) {
        list = JSON.parse(body);
        calls.push(list.items[0][0]);
        report(dead ? "error" : "at");
      },
      readAppend() {},
      readCtl(cmd) {
        if (cmd === "state") return;
        calls.push(cmd);
        if (cmd === "stop") {
          dead = false;
          report("stopped");
        }
        if (cmd === "pause") report("paused");
        if (cmd === "resume") report("at");
      },
    };
  });
  const frame = await open(page);
  await page.click("#next");
  await page.waitForFunction(() => deckView.index === 1);
  await page.click("#readerPlay");
  await page.waitForFunction(() => calls.length >= 3 && document.querySelector("#readerPlay").classList.contains("on"));
  await marked(frame, "Beacon hill");
  check(
    await page.evaluate(
      () =>
        calls.join("|") === "Beacon hill|stop|Beacon hill" &&
        document.querySelector(".rdNote")?.textContent.includes("phone voice failed"),
    ),
    "the phone heals once from the failed sentence via the shared stop and requeue path",
  );
  await page.click("#readerPlay");
  await page.click("#readerPlay");
  await page.click("#readerStop");
  await marked(frame, null);
  check(
    await page.evaluate(() => calls.slice(-3).join("|") === "pause|resume|stop"),
    "phone pause, resume and stop control the same queue",
  );
  await page.close();
}

const api = (route) => srv.base + "/api/" + route + "?path=" + encodeURIComponent(path);
async function request(route, data) {
  const response = await fetch(api(route), data ? { method: "POST", body: JSON.stringify(data) } : {});
  assert.ok(response.ok, route + " " + response.status);
  return response.json();
}

// Exercise the real deck redo route. Its only longjob executable lives in a
// disposable home and records the arguments and notes at the instant of dispatch.
async function startServer() {
  const bin = srv.dir + "/.claude/skills/longjob/scripts";
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    bin + "/longjob.mjs",
    `
    import { readFileSync, readdirSync, writeFileSync } from "node:fs";
    const dir = process.env.PDF_REVIEW_STATE + "/deck-comments/";
    const sidecar = readdirSync(dir).find((name) => name.endsWith(".json"));
    const notes = JSON.parse(readFileSync(dir + sidecar));
    writeFileSync(process.env.HOME + "/job.json", JSON.stringify({ args: process.argv.slice(2), notes }));
  `,
  );
  const original = process.env.HOME;
  process.env.HOME = srv.dir;
  try {
    await srv.start();
  } finally {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  }
}

async function select(page, frame, text) {
  await frame.evaluate((word) => {
    const p = document.querySelector("section.on p");
    const tree = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    while (tree.nextNode()) {
      const node = tree.currentNode;
      const at = node.data.indexOf(word);
      if (at < 0) continue;
      getSelection().setBaseAndExtent(node, at, node, at + word.length);
      return;
    }
    throw new Error("Missing fixture text " + word);
  }, text);
  await page.click("#selComment");
  await page.waitForSelector("#commentManagerDialog[open]");
}

async function comments() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const traffic = [],
    redo = [];
  page.on("response", (r) => {
    if (r.url().includes("/api/deck-comments?")) traffic.push(r.request().method() + " " + r.status());
    if (r.url().includes("/api/redo?"))
      redo.push([r.request().method(), new URL(r.url()).searchParams.get("path"), r.status()]);
  });
  const card = "#commentManagerDialog";
  const input = "#commentManagerTextInput";
  const item = page.locator("#editorCommentsSidebarList li[data-uid]");
  const close = () => page.locator(card).waitFor({ state: "hidden" });
  const save = async (text) => {
    await page.fill(input, text);
    await page.click("#commentManagerSaveButton");
    await close();
  };
  await request("origin", { session: "agent:main:lighthouse" });
  let frame = await open(page);
  await page.waitForSelector("#redoDocument");
  await page.click("#next");
  await page.waitForFunction(() => deckView.index === 1);
  const word = await frame.locator("section.on em").boundingBox();
  await page.mouse.move(word.x + 1, word.y + word.height / 2);
  await page.mouse.down();
  await page.mouse.move(word.x + word.width - 1, word.y + word.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForSelector("#selComment");
  await shot(page, "selection");
  await page.click("#selComment");
  await page.waitForSelector("#commentManagerDialog[open]");
  check(
    (await page.isDisabled("#commentManagerSaveButton")) && (await page.isDisabled("#commentManagerApplyButton")),
    "empty selection comment cannot be saved or applied",
  );
  await page.click("#commentManagerCancelButton");
  await close();
  check((await request("deck-comments")).rev === 0, "Cancel leaves no comment");
  await select(page, frame, "north");
  await save("Label the headland.");
  await frame.waitForFunction(() => [...(CSS.highlights.get("deck-pins") || [])][0]?.toString() === "north");
  let store = await request("deck-comments");
  const original = store.comments[0];
  check(
    store.rev === 1 &&
      original.index === 1 &&
      original.quote === "north" &&
      original.before.endsWith("the ") &&
      original.after.startsWith(" shore") &&
      original.note === "Label the headland." &&
      !redo.length,
    "Done saves the exact zero-based anchor, paints its pin and sends no job",
  );
  await page.reload();
  await page.waitForFunction(() => deckView.count === 3 && deckView.index === 0);
  frame = page.mainFrame().childFrames()[0];
  await frame.waitForFunction(() => CSS.highlights.get("deck-pins")?.size === 1);
  await page.click("#editorCommentButton");
  await item.first().waitFor();
  const shown = await item.first().innerText();
  check(
    ["Slide 2", "north", original.note].every((v) => shown.includes(v)),
    "reload restores slide, quote and note in the sidebar",
  );
  await item.locator(".deckCommentJump").click();
  await page.waitForFunction(() => deckView.index === 1);
  check(
    await frame.evaluate(() => [...CSS.highlights.get("deck-pins")][0].getBoundingClientRect().width > 0),
    "sidebar jump shows the pinned words",
  );
  await shot(page, "comments");
  await item.locator(".commentPopupEdit").click();
  assert.equal(await page.inputValue(input), original.note);
  // A second reviewer writes between opening the editor and committing the patch.
  await request("deck-comments", {
    op: "add",
    rev: 1,
    comment: {
      index: 0,
      quote: "wings",
      note: "Count the birds.",
      before: "the ",
      after: ".",
    },
  });
  const offset = traffic.length;
  await save("Mark <b>north</b> on the chart.");
  store = await request("deck-comments");
  assert.deepEqual(traffic.slice(offset), ["POST 409", "GET 200", "POST 200"]);
  check(
    store.rev === 3 &&
      store.comments.length === 2 &&
      store.comments[0].id === original.id &&
      store.comments[0].note.includes("<b>north</b>") &&
      store.comments[1].note === "Count the birds." &&
      (await item.last().locator(".sidebarCommentText b").count()) === 0,
    "stale edit re-reads, retries once by id and preserves concurrent notes as plain text",
  );
  await item.last().locator(".commentPopupDelete").click();
  await page.waitForFunction(() => document.getElementById("editorCommentsSidebarCount").textContent === "1");
  await frame.waitForFunction(() => [...(CSS.highlights.get("deck-pins") || [])].map(String).join() === "wings");
  store = await request("deck-comments");
  check(
    store.rev === 4 && store.comments.length === 1 && store.comments[0].quote === "wings",
    "Delete removes only the chosen note and pin",
  );
  await page.click("#editorCommentsSidebarCloseButton");
  await select(page, frame, "shore");
  await page.fill(input, "Name the beach.");
  await page.route("**/api/deck-comments?*", (r) => r.fulfill({ status: 500, json: { error: "Write unavailable" } }), {
    times: 1,
  });
  await page.click("#commentManagerApplyButton");
  await page.waitForSelector(".deckCommentError:not(:empty)");
  check(
    !redo.length && (await page.inputValue(input)) === "Name the beach.",
    "failed save retains the draft and blocks Apply",
  );
  await page.click("#commentManagerApplyButton");
  await close();
  await page.waitForSelector('#redoDocument.applying[data-count="1"]');
  await page.waitForFunction(() => document.getElementById("redoDocument").title.includes("being prepared"));
  const job = JSON.parse(readFileSync(srv.dir + "/job.json"));
  assert.deepEqual(redo, [["POST", path, 200]]);
  check(
    job.args.includes("agent:main:lighthouse") &&
      job.args.some((arg) => arg.includes("deck-apply-prep.sh")) &&
      job.notes.rev === 5 &&
      job.notes.comments.at(-1).note === "Name the beach." &&
      (await page.textContent(".deckCommentNote")).includes("Sent to «lighthouse»"),
    "dialog Apply saves first, then the real redo route dispatches deck prep to its registered chat",
  );
  await page.click("#editorCommentButton");
  await shot(page, "applying");
  check(
    (await item.locator("a.applyWith").count()) === 2 &&
      (await item.first().locator("a.applyWith").getAttribute("href")) === "/tinker/?tab=agent%3Amain%3Alighthouse",
    "pending notes link to the applying chat",
  );
  await page.click("#editorCommentsSidebarCloseButton");
  await page.click("#redoDocument");
  await page.waitForSelector('#redoDocument[data-count="2"]');
  check(redo.length === 2 && redo[1][1] === path, "toolbar Apply sends the same deck and counts the second round");
  await page.route("**/api/redo?*", (r) => r.fulfill({ status: 503, json: { error: "Wake unavailable" } }), {
    times: 1,
  });
  await page.click("#redoDocument");
  await page.waitForSelector('#redoDocument[data-state="warn"]');
  check(
    (await page.textContent("#redoDocument")).includes("Not woken") &&
      (await page.getAttribute("#redoDocument", "data-count")) === "2",
    "failed wake warns without inventing a pending round",
  );
  await page.click("#redoDocument");
  await page.waitForSelector('#redoDocument[data-count="3"]:not([data-state="warn"])');
  check(redo.at(-1)[2] === 200, "a successful retry clears the warning");
  // The actual polling loop should refresh an open sidebar, even if another tab
  // has added a comment since the last press.
  await page.click("#editorCommentButton");
  await request("deck-comments", { op: "add", rev: 5, comment: { index: 0, quote: "Look", note: "Keep this open." } });
  const html = ROOT + path.slice(1);
  writeFileSync(html, readFileSync(html, "utf8") + "\n<!-- New edition -->");
  await page.waitForSelector("#redoDocument:not(.applying)");
  await page.waitForFunction(() => document.querySelectorAll("li.deckApplied").length === 2);
  await frame.waitForFunction(() => [...(CSS.highlights.get("deck-pins") || [])].map(String).join() === "Look");
  const history = page.locator("li.deckApplied");
  check(
    (await page.textContent("#editorCommentsSidebarCount")) === "1" &&
      (await item.first().textContent()).includes("Keep this open.") &&
      (await item.first().locator(".commentPopupEdit").count()) === 1 &&
      (await history.last().textContent()).includes("Applied") &&
      (await history.locator(".deckCommentActions, a.applyWith").count()) === 0,
    "the sidebar keeps applied notes read-only and counts and pins only the later note",
  );
  await page.waitForSelector("#deckLatest");
  check(await page.isVisible("#deckLatest"), "a new HTML version is offered without interrupting the open slide");
  await shot(page, "applied");
  await page.click("#editorCommentsSidebarCloseButton");
  await page.evaluate(() => deckView.go(1));
  await page.waitForFunction(() => deckView.index === 1);
  await Promise.all([page.waitForEvent("load"), page.click("#deckLatest")]);
  await page.waitForFunction(() => window.deckView?.index === 1);
  check(await page.isHidden("#deckLatest"), "opening a new version keeps the current slide");
  await page.setInputFiles("#fileInput", ROOT + "test/decks/single.html");
  await page.waitForFunction(() => deckView.count === 1 && document.title === "Field notebook");
  check(
    (await page.isDisabled("#editorCommentButton")) &&
      !(await page.isVisible("#redoDocument")) &&
      !(await item.count()),
    "local previews retire the previous file's notes and Apply destination",
  );
  await page.close();
}

async function phoneComments() {
  const page = await browser.newPage({ viewport: { width: 411, height: 922 }, hasTouch: true, isMobile: true });
  const frame = await open(page);
  await select(page, frame, "wings");
  check(
    (await page.evaluate(() => {
      const box = document.querySelector("#commentManagerDialog").getBoundingClientRect();
      return (
        box.left >= 0 &&
        box.right <= innerWidth &&
        box.top >= 0 &&
        box.bottom <= innerHeight &&
        window.__pdfDictate("Check the count")
      );
    })) && (await page.inputValue("#commentManagerTextInput")) === "Check the count",
    "phone box fits and accepts the shared dictation hook",
  );
  await shot(page, "phone-comment");
  await page.click("#commentManagerSaveButton");
  await page.locator("#commentManagerDialog").waitFor({ state: "hidden" });
  await page.click("#editorCommentButton");
  await shot(page, "phone-list");
  await page.locator(".deckCommentJump").filter({ hasText: "Name the beach." }).tap();
  await page.waitForFunction(() => deckView.index === 1);
  check(!(await page.isVisible("#editorCommentsSidebar")), "phone sidebar jump gives the slide the full frame");
  await page.close();
}

async function markTools() {
  const page = await browser.newPage({ viewport: { width: 411, height: 922 }, hasTouch: true });
  const frame = await open(page);
  await page.waitForSelector('#saveState[data-state="ok"]', { state: "attached" });
  await page.click("#next");
  await page.waitForFunction(() => deckView.index === 1);
  const word = frame.locator("section.on em");
  const count = (await request("deck-comments")).comments.length;
  await page.tap("#tapComment");
  await word.tap();
  await page.waitForSelector("#commentManagerDialog[open]");
  await page.click("#commentManagerCancelButton");
  check((await request("deck-comments")).comments.length === count, "a tap opens a comment and Cancel leaves no mark");
  await word.dblclick();
  await page.waitForSelector("#selComment");
  await page.waitForTimeout(420);
  check(
    !(await page.isVisible("#commentManagerDialog")) &&
      (await frame.evaluate(() => getSelection().toString().trim() === "north")),
    "double click stays a selection in Comment mode",
  );
  await page.click("#selClear");
  await page.tap("#selectTool");
  await word.tap();
  await page.waitForSelector("#selHighlight");
  check(
    (await page.getAttribute("#tapComment", "aria-pressed")) === "false",
    "Select and tap-to-comment are exclusive",
  );
  await page.tap("#editorHighlightButton");
  await page.waitForSelector("#editUndo:enabled");
  const marked = await request("deck-comments");
  check(
    marked.comments.length === count + 1 &&
      marked.comments.at(-1).quote === "north" &&
      marked.comments.at(-1).note === "",
    "toolbar Highlight saves just the word",
  );
  await page.tap("#editUndo");
  await page.waitForSelector("#editRedo:enabled");
  check((await request("deck-comments")).comments.length === count, "Undo removes just the highlight");
  await page.tap("#editRedo");
  await page.waitForSelector("#editUndo:enabled");
  const again = await request("deck-comments");
  check(again.comments.at(-1).id === marked.comments.at(-1).id, "Redo restores the same highlight");
  const changed = await request("deck-comments", {
    rev: again.rev,
    op: "add",
    comment: { index: 1, quote: "shore", note: "A second reader" },
  });
  await page.tap("#editUndo");
  await page.waitForSelector(".deckCommentNote");
  check(
    (await request("deck-comments")).rev === changed.rev && (await page.isDisabled("#editUndo")),
    "stale Undo never overwrites another reader",
  );
  await page.close();
}

async function manyPins() {
  const page = await browser.newPage();
  const comments = Array.from({ length: 26 }, (_, i) => ({
    id: String(i),
    index: 0,
    quote: i === 0 ? "Look" : i === 25 ? "wings" : "x".repeat(7000),
    before: "",
    after: "",
    note: "A private note",
  }));
  await page.route("**/api/deck-comments?*", (r) => r.fulfill({ json: { comments, rev: 1 } }));
  const frame = await open(page);
  await frame.waitForFunction(() => CSS.highlights.get("deck-pins")?.size === 2);
  check(
    await frame.evaluate(() => [...CSS.highlights.get("deck-pins")].map(String).join() === "Look,wings"),
    "both ends of a pin list over 128 KiB paint in bounded batches",
  );
  await page.close();
}

try {
  mkdirSync(ROOT + where.slice(1), { recursive: true });
  cpSync(ROOT + "test/decks/slide-shell.html", ROOT + path.slice(1));
  await startServer();
  browser = await launch();
  await speech();
  await phone();
  await comments();
  await phoneComments();
  await markTools();
  await manyPins();
  check(!errors.length, "no uncaught page errors " + JSON.stringify(errors));
  console.log("PASS total", passed);
} finally {
  await browser?.close();
  await srv.stop();
  rmSync(ROOT + where.slice(1), { recursive: true, force: true });
}
