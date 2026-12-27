// PW_CHROMIUM=/usr/bin/google-chrome node test/deck-view.mjs
// Test only invented documents, a loopback server and a disposable papers directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { chromium, PY, ROOT, testServer } from "./contract-lib.mjs";

const srv = testServer("deck-view", 18932);
const where = "/papers/open/jarvistest/decks-" + process.pid;
const dir = ROOT + where.slice(1);
const base = srv.base;
const url = (file, route = "/viewer/web/viewer.html") => base + route + "?file=" + encodeURIComponent(where + "/" + file);
const framed = (file) => base + where.replace("/papers/", "/deck-frame/") + "/" + file;
const api = (path) => fetch(base + path).then((r) => r.json());
const hist = ROOT + "state/history.json";
const old = existsSync(hist) ? readFileSync(hist) : null;
const errors = [];
let passed = 0, browser, linked;
function check(value, label) {
  assert.ok(value, label);
  passed++;
  console.log("PASS", label);
}
function monitor(p) {
  p.setDefaultTimeout(45000);
  p.on("pageerror", (e) => errors.push(e.message));
  if (process.env.DEBUG) p.on("console", (m) => console.log(m.type(), m.text().slice(0, 360)));
}
async function slide(p, n) {
  await p.waitForFunction((n) => window.deckView?.index === n - 1 &&
    document.querySelector("#pageNumber").value === String(n), n);
}
const click = (p, id) => p.locator("#" + id).click();
async function menu(p, id) {
  await click(p, "secondaryToolbarToggleButton");
  await click(p, id);
}
async function deck(p, file, count, route) {
  await p.goto(url(file, route));
  await p.waitForFunction((n) => window.deckView?.count === n, count);
  return p.frames().find((frame) => frame.url().includes("/deck-frame/"));
}
async function routes() {
  const r = await fetch(framed("friday.html"));
  const text = await r.text();
  const csp = r.headers.get("content-security-policy");
  const nonce = text.match(/<head>\s*<script nonce="([^"]+)">/)?.[1];
  check(r.ok && nonce && csp.includes("'nonce-" + nonce + "'") &&
    ["sandbox allow-scripts;", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'",
      "worker-src 'none'"].every((v) => csp.includes(v)) && r.headers.get("x-content-type-options") === "nosniff" &&
    r.headers.get("referrer-policy") === "no-referrer", "shim first, nonce and security headers");
  const again = await fetch(framed("friday.html"));
  check(!again.headers.get("content-security-policy").includes(nonce), "fresh CSP nonce");
  const css = await fetch(framed("assets/theme.css"));
  check(css.ok && css.headers.get("content-type").startsWith("text/css") &&
    css.headers.get("content-security-policy").includes("sandbox allow-scripts"), "own nested folder asset");
  const raw = await fetch(base + where + "/friday.html");
  check(raw.headers.get("content-disposition") === "attachment" &&
    await raw.text() === readFileSync(dir + "/friday.html", "utf8"), "raw HTML is the unmodified attachment");
  for (const name of ["assets/escape.css", "assets%2f..%2f..%2foutside.css", "missing.html"]) {
    check((await fetch(framed(name))).status === 404, "404 for " + name);
  }
  for (const path of ["/deck.html", "/viewer/web/deck.html"]) {
    const shell = await fetch(url("friday.html", path)).then((r) => r.text());
    check(shell.includes('id="toolbarContainer"') && shell.includes("deck.js") && shell.includes("deck.css") &&
      shell.includes("deck-speak.js") && shell.includes("deck-comments.js") &&
      !/viewer\.mjs|pdf\.mjs|autoreload\.js|reader\.js|tools\.js|phone\.js/.test(shell), path + " uses only the deck shell");
  }
}
async function assetCors() {
  const page = await browser.newPage();
  monitor(page);
  cpSync(ROOT + "viewer/web/standard_fonts/LiberationSans-Regular.ttf", dir + "/assets/local.ttf");
  writeFileSync(dir + "/assets/module.js", 'document.body.dataset.loaded = "module";');
  writeFileSync(dir + "/assets/cors.css", 'body { --loaded: yes }');
  writeFileSync(dir + "/cors.html", `<!doctype html><head>
    <link crossorigin="anonymous" rel="stylesheet" href="assets/cors.css">
    <script type="module" src="assets/module.js"></script>
    </head><body>Local resources</body>`);
  const frame = await deck(page, "cors.html", 1);
  check(await frame.evaluate(async () => {
    const face = await new FontFace("Local", 'url("assets/local.ttf")').load();
    return self.origin === "null" && face.status === "loaded" && document.body.dataset.loaded === "module" &&
      getComputedStyle(document.body).getPropertyValue("--loaded").trim() === "yes";
  }), "opaque deck loads a local font, module and CORS stylesheet");

  const unreadable = (f, url) => f.evaluate(async (url) => {
    if (self.origin !== "null") return false;
    try {
      await (await fetch(url)).text();
      return false;
    } catch (error) {
      return error instanceof TypeError;
    }
  }, url);
  const asset = framed("assets/module.js");
  check(await unreadable(frame, asset), "deck fetch cannot read its module as text");

  // Give a different opaque frame no connect-src restriction. Its GET must
  // actually reach the server, so CSP or a broken URL cannot mask a CORS leak.
  await page.goto(base + "/api/history");
  await page.setContent('<iframe sandbox="allow-scripts" srcdoc="<body>Visitor</body>"></iframe>');
  const visitor = page.mainFrame().childFrames()[0];
  const start = readFileSync(srv.log, "utf8").length;
  const blocked = await unreadable(visitor, asset + "?visitor");
  const log = readFileSync(srv.log, "utf8").slice(start);
  check(blocked && /GET .*assets\/module\.js\?visitor HTTP\/[^"]+" 200/.test(log),
    "unrelated opaque frame gets no readable fetch body despite a successful GET");
  await page.close();
}

async function isolated() {
  const p = await browser.newPage();
  monitor(p);
  // Keep the isolation log empty by answering only the trusted shell's normal
  // startup reads here. Any API request from the deck itself reaches the log.
  await p.route("**/api/**", (route) => {
    const req = route.request();
    if (req.frame() !== p.mainFrame() || req.method() !== "GET") return route.continue();
    switch (new URL(req.url()).pathname) {
      case "/api/watch": return route.fulfill({ json: { sig: "fixture" } });
      case "/api/bookmark": return route.fulfill({ json: {} });
      case "/api/prefs": return route.fulfill({ json: {} });
      case "/api/voices": return route.fulfill({ json: { default: "", voices: [] } });
      case "/api/deck-comments": return route.fulfill({ json: { rev: 0, comments: [] } });
      case "/api/origin": return route.fulfill({ status: 404 });
      default: return route.continue();
    }
  });
  const start = readFileSync(srv.log, "utf8").length;
  const popups = [];
  p.on("popup", (w) => popups.push(w));
  const f = await deck(p, "isolation.html", 1, "/deck.html");
  await f.waitForFunction(() => document.getElementById("results").textContent.trim().split("\n").length === 8);
  const report = await f.textContent("#results");
  for (const name of ["fetch", "xhr", "cookies", "parent", "top", "popup", "form", "image"]) {
    check(report.includes(name + " blocked"), "frame reported " + name + " blocked");
  }
  check(!popups.length && p.url() === url("isolation.html", "/deck.html") &&
    (await p.getAttribute("#deckFrame", "sandbox")) === "allow-scripts", "no popup or top navigation");
  const log = readFileSync(srv.log, "utf8").slice(start);
  check(!/ (?:\/pdf)?\/api\//.test(log) && log.includes("GET /deck-frame/"), "server log contains zero API calls during isolation");
  await p.close();
}

async function exercise(kind, mobile) {
  const viewport = mobile ? { width: 411, height: 922 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile });
  const p = await ctx.newPage();
  monitor(p);
  const adapter = { "slide-shell": "friday", static: "sections" }[kind] || kind;
  const name = kind + (mobile ? " phone" : " desktop");
  const count = kind === "single" ? 1 : 3;
  const fixture = kind + (kind === "reveal" ? ".htm" : ".html");
  let f;
  try {
    f = await deck(p, fixture, count);
    await slide(p, 1);
    check(p.url().includes("/viewer/web/deck.html") && (await p.getAttribute("#deckFrame", "data-kind")) === adapter &&
      await p.textContent("#numPages") === "of " + count &&
      await p.evaluate(() => !window.PDFViewerApplication && window.deckView.container.contains(window.deckView.frame)),
    name + " redirect, kind and count");
    const boxes = () => p.evaluate(() => {
      const t = document.querySelector("#toolbarContainer").getBoundingClientRect();
      const f = document.querySelector("#deckFrame").getBoundingClientRect();
      return f.width > 200 && f.height > 200 && t.height > 0 &&
        (t.bottom <= f.top || t.top >= f.bottom || t.left >= f.right || t.right <= f.left);
    });
    check(await boxes(), name + " toolbar has its own track");
    if (kind === "friday") {
      if (process.env.DECK_ARTIFACTS) await p.screenshot({path: process.env.DECK_ARTIFACTS + (mobile ? "/phone.png" : "/desk.png")});
      check(await f.evaluate(() => {
        const s = document.getElementById("stage");
        const r = s.getBoundingClientRect();
        return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 &&
          Math.abs(r.width / r.height - 16 / 9) < .02 && getComputedStyle(s).getPropertyValue("--theme-loaded").trim() === "yes";
      }), name + " stage fits, local CSS loads");
      await click(p, "next");
      await p.waitForFunction(() => deckView.step === 1);
      check(await f.locator(".frag.on").count() === 1 && await p.inputValue("#pageNumber") === "1", name + " fragment before slide");
    }
    if (kind === "slide-shell" || kind === "static") {
      check(await f.evaluate(() => {
        const r = document.querySelector("section").getBoundingClientRect();
        return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 &&
          Math.abs(r.width / r.height - 16 / 9) < .02 && Math.abs(r.width - Math.min(innerWidth, innerHeight * 16 / 9)) < 2;
      }), name + " fixed slide fills the frame without clipping");
    }
    await click(p, "next");
    await slide(p, Math.min(2, count));
    const active = { "slide-shell": "section:nth-child(2).on", friday: ".s:nth-child(2).on", reveal: "section:nth-child(2).present", sections: "section:nth-child(2).arrived" }[kind];
    if (kind === "static") {
      check(await f.evaluate(() => scrollY > 0 && Math.abs(document.querySelectorAll("section")[1].getBoundingClientRect().top) < 2),
        name + " next scrolls to the second page");
    } else if (active) await f.waitForSelector(active);
    else { await f.locator("h1").click(); await f.waitForSelector("body.lit"); }
    if (kind !== "static") check(true, name + " next preserves authored animation class");
    await click(p, "previous");
    await slide(p, 1);
    if (kind === "static") check(await f.evaluate(() => scrollY === 0), name + " previous scrolls back");
    if (kind === "slide-shell") {
      await p.evaluate(() => deckView.frame.focus());
      await p.keyboard.press("ArrowDown");
      await slide(p, 2);
      check(await f.locator("section.slide.on").count() === 1, name + " follows authored down arrow");
    }
    await p.fill("#pageNumber", String(count));
    await p.press("#pageNumber", "Enter");
    await slide(p, count);
    await menu(p, "firstPage");
    await slide(p, 1);
    await menu(p, "lastPage");
    await slide(p, count);
    check(true, name + " previous, number, first and last");
    await p.evaluate(() => deckView.frame.focus());
    await p.keyboard.press("ArrowLeft");
    await slide(p, Math.max(1, count - 1));
    await p.keyboard.press("ArrowRight");
    await slide(p, count);
    check(true, name + " follows frame keys");
    const zoom = () => f.evaluate(() => Number(getComputedStyle(document.querySelector("[data-deck-stage]") || document.body).zoom));
    const original = await zoom();
    await click(p, "zoomInButton");
    await f.waitForFunction((k) => Number(getComputedStyle(document.querySelector("[data-deck-stage]") || document.body).zoom) > k, original);
    await click(p, "zoomOutButton");
    await f.waitForFunction((k) => Math.abs(Number(getComputedStyle(document.querySelector("[data-deck-stage]") || document.body).zoom) - k) < .02, original);
    await p.selectOption("#scaleSelect", "1.5");
    await f.waitForFunction(() => Number(getComputedStyle(document.querySelector("[data-deck-stage]") || document.body).zoom) === 1.5);
    await p.selectOption("#scaleSelect", "page-fit");
    await f.waitForFunction((k) => Math.abs(Number(getComputedStyle(document.querySelector("[data-deck-stage]") || document.body).zoom) - k) < .02, original);
    check(true, name + " zoom in, out, select and fit");
    await click(p, "viewsManagerToggleButton");
    if (kind === "friday") {
      for (const id of ["outlinesViewMenu", "thumbnailsViewMenu"]) {
        await click(p, "viewsManagerSelectorButton");
        await click(p, id);
      }
    }
    await p.locator(".deckSlide").first().click();
    await slide(p, 1);
    check(await p.locator(".deckSlide").count() === count, name + " sidebar list and jump");
    if (!mobile) await click(p, "viewsManagerToggleButton");
    if (kind === "reveal" || kind === "friday") {
      await f.locator("h1").first().click();
      await slide(p, 2);
      check(true, name + " follows deck click");
    }
    await click(p, "viewFindButton");
    await p.fill("#findInput", "cafe");
    await p.waitForFunction(() => document.getElementById("findResultsCount").textContent === "1 of 3");
    await slide(p, count);
    await f.waitForFunction(() => CSS.highlights.get("deck-hit")?.size === 1);
    if (kind === "single") await f.waitForFunction(() => scrollY > 0);
    await click(p, "findNextButton");
    await p.waitForFunction(() => document.getElementById("findResultsCount").textContent === "2 of 3");
    await click(p, "findPreviousButton");
    await p.waitForFunction(() => document.getElementById("findResultsCount").textContent === "1 of 3");
    await p.locator('label[for="findEntireWord"]').click();
    await p.waitForFunction(() => document.getElementById("findResultsCount").textContent === "1 of 2");
    await p.locator('label[for="findHighlightAll"]').click();
    await f.waitForFunction(() => CSS.highlights.get("deck-find")?.size === 2);
    await p.locator('label[for="findMatchCase"]').click();
    await p.waitForFunction(() => document.getElementById("findResultsCount").textContent === "1 of 1");
    await p.locator('label[for="findMatchDiacritics"]').click();
    await p.waitForFunction(() => document.getElementById("findMsg").textContent === "No matches");
    await p.keyboard.press("Escape");
    check(true, name + " find moves, paints, cycles and respects all four options");
    const text = await p.evaluate(() => new Promise((resolve) => {
      const off = deckView.on("text", (m) => { off(); resolve(m.sentences); });
      deckView.send({ t: "text", index: 0 });
    }));
    check(text[0].head && text[1].text === "Look up." && text[2].text === "Count the wings.", name + " sentence index");
    await p.evaluate((id) => {
      deckView.go(0);
      deckView.send({ t: "mark", id });
      deckView.send({ t: "pins", pins: [{ id: "p", index: 0, quote: "wings", before: "the ", after: "." }] });
    }, text[1].id);
    await slide(p, 1);
    await f.waitForFunction(() => CSS.highlights.get("deck-speech")?.size === 1 && CSS.highlights.get("deck-pins")?.size === 1);
    check(await f.evaluate(() => [...CSS.highlights.get("deck-speech")][0].toString() === "Look up."), name + " speech and pin ranges");
    await p.evaluate(() => { window.sel = null; deckView.on("sel", (m) => { window.sel = m; }); });
    await f.evaluate(() => {
      const text = document.querySelector("p").firstChild;
      getSelection().setBaseAndExtent(text, 0, text, 4);
    });
    await p.waitForFunction(() => window.sel?.quote === "Look" && window.sel.rect.width > 0);
    check(true, name + " selection with frame coordinates");
    if (mobile) {
      await click(p, "viewMode");
      check(await p.getAttribute("#viewMode", "data-mode") === "scroll", name + " phone mode");
      await p.setViewportSize({ width: 922, height: 411 });
      await p.waitForSelector("body.tbWide");
      check(await boxes(), name + " landscape rail does not overlap");
      check(await p.evaluate(() => {
        const f = deckView.frame.getBoundingClientRect();
        const scale = document.getElementById("scaleSelect").getBoundingClientRect();
        return f.width > 650 && scale.left >= f.right && scale.right <= innerWidth;
      }), name + " landscape controls stay inside the rail");
      if (kind === "friday" && process.env.DECK_ARTIFACTS) await p.screenshot({path: process.env.DECK_ARTIFACTS + "/landscape.png"});
    }
    if (!mobile && kind === "friday") await extras(p, f, fixture);
  } catch (e) {
    console.error(name, p.url(), errors, await p.evaluate(() => [document.getElementById("deckNotice")?.textContent,
      window.deckView?.count, window.deckView?.index, window.deckView?.step, document.getElementById("findbar")?.innerText]));
    if (process.env.DECK_ARTIFACTS) await p.screenshot({path: process.env.DECK_ARTIFACTS + "/failure.png"});
    throw e;
  } finally { await ctx.close(); }
}

async function channel(p) {
  const events = await p.evaluate(async () => {
    const { connect } = await import("./deck-channel.js");
    const mock = new EventTarget();
    let port;
    mock.contentWindow = { postMessage(_m, _origin, [received]) { port = received; } };
    const { api } = connect(mock, document.createElement("div"));
    const messages = [];
    for (const t of ["hello", "at", "text", "sel"]) api.on(t, (m) => messages.push(m.t));
    const hello = { t: "hello", v: 1, kind: "single", count: 1, index: 0, title: "", slides: [{ title: "Test" }], fixed: null };
    mock.dispatchEvent(new Event("load"));
    port.postMessage(hello);
    mock.dispatchEvent(new Event("load")); // queued hello from the retired generation
    const at = { t: "at", index: 0, step: 0, steps: 0 };
    port.postMessage(at);
    port.postMessage({ ...hello, v: 2 });
    port.postMessage({ ...hello, count: 100, slides: new Array(100) });
    port.postMessage(hello);
    port.postMessage({ ...hello, title: "duplicate" });
    port.postMessage({ ...at, index: 1 });
    port.postMessage({ ...at, step: -1 });
    port.postMessage({ ...at, url: "/unexpected" });
    port.postMessage({ t: "sel", index: 0, quote: "", before: "", after: "", rect: { x: Infinity, y: 1, width: 3, height: 2 } });
    port.postMessage({ t: "text", index: 0, sentences: Array(50).fill({ id: "s", text: "z".repeat(4096), head: false }) });
    const done = new Promise((resolve) => api.on("at", resolve));
    port.postMessage(at);
    await done;
    port.close();
    return messages.join();
  });
  check(events === "hello,at", "port rejects stale, duplicate, malformed and oversized messages");
}

async function mounted() {
  const p = await browser.newPage({ viewport: { width: 411, height: 922 }, isMobile: true, hasTouch: true });
  monitor(p);
  const local = "/papers/" + process.pid + " Winter #2.HTM";
  cpSync(dir + "/single.html", ROOT + local.slice(1));
  try {
    await p.route(base + "/pdf/**", async (r) => {
      const response = await r.fetch({ url: r.request().url().replace(base + "/pdf/", base + "/") });
      await r.fulfill({ response });
    });
    const href = "/pdf/viewer/web/viewer.html?file=" + encodeURIComponent("/pdf" + local);
    await p.route(base + "/reader-host", (r) => r.fulfill({ contentType: "text/html", body:
      '<meta name="viewport" content="width=device-width, initial-scale=1"><body class="pdf-reader-open">' +
      '<div id="pdf-reader-layer"><iframe class="pdf-reader-frame" width="390" height="860" src="' + href + '"></iframe></div>' }));
    await p.goto(base + "/reader-host");
    const host = p.frameLocator(".pdf-reader-frame");
    await host.locator('#deckFrame[data-kind="single"]').waitFor();
    check(await host.locator("#numPages").textContent() === "of 1", "mounted phone link preserves spaces, hash and .HTM");
    await host.locator("#recentFiles").click();
    await host.locator(".recentName").filter({ hasText: "Winter #2.HTM" }).waitFor();
    check(true, "opened deck directly under papers appears in Recent");
    await host.locator("#recentDialog .recentClose").click();
    await host.locator("#closeReader").click();
    check(!await p.locator("#pdf-reader-layer").count(), "phone close removes the reader layer");
  } finally {
    await p.close();
    rmSync(ROOT + local.slice(1), { force: true });
  }
}

async function offline() {
  const p = await browser.newPage();
  monitor(p);
  await p.goto(base + "/api/history");
  await p.evaluate(() => localStorage.setItem("pdfreview.offline", "1"));
  await deck(p, "single.html", 1);
  await p.waitForFunction(() => navigator.serviceWorker.controller && document.getElementById("syncState").textContent === "Online");
  await p.context().setOffline(true);
  await p.reload();
  await p.waitForFunction(() => window.deckView?.count === 1 && document.getElementById("syncState").textContent === "Offline");
  const frame = p.mainFrame().childFrames()[0];
  if (process.env.DEBUG) console.log("Offline frame", frame.url(), await p.locator("#deckFrame").evaluate((el) => el.hasAttribute("srcdoc")));
  check(await frame.evaluate(() => window.origin === "null" && document.title === "Field notebook"),
    "self-contained HTML reopens offline in the opaque sandbox");
  await p.close();
}

async function extras(p, f, fixture) {
  await channel(p);
  await p.evaluate(() => deckView.frame.focus());
  await p.keyboard.press("Control+f");
  await p.waitForFunction(() => document.activeElement.id === "findInput");
  await p.keyboard.press("Escape");
  check(true, "Ctrl+F reaches the toolbar from the frame");
  await menu(p, "documentProperties");
  check(await p.textContent("#titleField") === "Bird observatory" && await p.textContent("#pageCountField") === "3", "document properties");
  await click(p, "documentPropertiesClose");
  check(await p.evaluate(() => ["editorInkButton", "editorStampButton", "editorFreeTextButton",
    "editorSignatureButton", "imageAltTextSettings", "spreadNone", "scrollHorizontal", "scrollWrapped", "pageRotateCw"].every((id) => {
      const b = document.getElementById(id);
      return b.disabled && b.title;
    })), "inapplicable tools have explanations");
  await menu(p, "scrollVertical");
  check(await p.inputValue("#scaleSelect") === "page-width", "scroll mode fits slide width");
  await menu(p, "scrollPage");
  check(await p.inputValue("#scaleSelect") === "page-fit", "page mode restores fit");
  await p.selectOption("#scaleSelect", "1.5");
  await menu(p, "cursorHandTool");
  await f.waitForFunction(() => getComputedStyle(document.body).cursor === "grab");
  const box = await p.locator("#deckFrame").boundingBox();
  await p.mouse.move(box.x + 450, box.y + 250);
  await p.mouse.down();
  await p.mouse.move(box.x + 280, box.y + 190, { steps: 6 });
  await p.mouse.up();
  await f.waitForFunction(() => scrollX > 120 && scrollY > 40);
  await menu(p, "cursorSelectTool");
  await f.waitForFunction(() => getComputedStyle(document.body).cursor !== "grab");
  await p.selectOption("#scaleSelect", "page-fit");
  check(true, "Hand pans an enlarged slide, Text selection releases the pointer");
  const download = p.waitForEvent("download");
  await click(p, "downloadButton");
  check(readFileSync(await (await download).path()).equals(readFileSync(dir + "/" + fixture)), "original download bytes");
  await menu(p, "presentationMode");
  await p.waitForFunction(() => document.fullscreenElement === deckView.frame);
  await p.evaluate(() => document.exitFullscreen());
  check(true, "fullscreen frame");
  await p.context().addInitScript(() => {
    addEventListener("beforeprint", () => { document.documentElement.dataset.printed = "yes"; });
  });
  const printPage = p.context().waitForEvent("page");
  await click(p, "printButton");
  const copy = await printPage;
  await copy.waitForFunction(() => document.documentElement.dataset.printed === "yes");
  check(copy.url() === framed(fixture) + "?print=1" &&
    await copy.evaluate(() => !window.opener && window.origin === "null"), "print copy stays opaque and prints itself");
  check(await copy.evaluate(() => document.documentElement.inert && !document.querySelector("script") &&
    document.querySelectorAll("section.s").length === 3 && typeof pages === "undefined"),
    "print keeps slide markup without running authored scripts");
  await copy.close();
  // Chrome's print preview owns the tab after beforeprint. Use the same document
  // without auto-print to check browser pagination independently.
  const layout = await p.context().newPage();
  await layout.goto(framed(fixture));
  const pdf = await layout.pdf();
  const pages = execFileSync(PY, ["-c", "import pymupdf,sys; print(len(pymupdf.open(stream=sys.stdin.buffer.read(), filetype='pdf')))"], {input:pdf});
  check(Number(pages) === 3, "print rule produces three pages");
  writeFileSync(dir + "/standalone.html", '<!doctype html><meta http-equiv="refresh" content="0;url=/ignored">' +
    '<body onload="this.remove()"><p>Paper copy</p><script>document.body.remove()</script></body>');
  await layout.goto(framed("standalone.html"));
  check(await layout.evaluate(() => document.body.textContent === "Paper copy" && !document.querySelector("meta[http-equiv]") &&
    document.documentElement.inert), "standalone deck ignores scripts, event handlers and automatic redirects");
  await layout.close();
  const calls = [];
  await p.route("**/api/{edit,reveal}?*", (r) => { calls.push(r.request().url()); return r.fulfill({ json: { ok: true } }); });
  await click(p, "showInFolder");
  await click(p, "editSource");
  await p.waitForTimeout(100);
  check(calls.length === 2 && calls.every((s) => new URL(s).searchParams.get("path") === where + "/" + fixture), "desktop requests name the served deck");
  const editorError = "Install gnome-text-editor or gedit on the desktop.";
  await p.route("**/api/edit?*", (r) => r.fulfill({ status: 500, json: { error: editorError } }));
  await click(p, "editSource");
  await p.waitForSelector("#deckNotice:not([hidden])");
  check(await p.textContent("#deckNotice") === editorError, "Edit source shows the desktop editor error");
  await click(p, "recentFiles");
  await p.waitForSelector("#recentDialog .recentTabs .recentTab");
  await p.locator('[data-tab="notes"]').click();
  await p.waitForSelector(".recentRow");
  check((await p.textContent(".recentList")).includes("Survey"), "book tabs include HTML");
  await click(p, "recentDialog .recentClose");
  const next = await p.evaluate(() => [deckView.send({ t: "go", index: 10 }), deckView.send({ t: "go", index: 1, url: "/bad" })]);
  check(next.every((v) => !v), "channel rejects out-of-range and extra fields");
  await f.evaluate(() => parent.postMessage({ t: "at", index: 2, step: 0, steps: 0 }, "*"));
  await p.waitForTimeout(80);
  check(await p.inputValue("#pageNumber") === "1", "unsolicited window messages ignored");
  const newPdf = p.context().waitForEvent("page");
  await menu(p, "secondaryOpenFile");
  await p.setInputFiles("#fileInput", dir + "/smoke.pdf");
  const pdfPage = await newPdf;
  await pdfPage.waitForFunction(() => window.PDFViewerApplication?.pagesCount === 6);
  check(true, "file picker opens a local PDF");
  await pdfPage.close();
  await menu(p, "secondaryOpenFile");
  await p.setInputFiles("#fileInput", dir + "/single.html");
  await p.waitForFunction(() => deckView.count === 1 && document.title === "Field notebook");
  const preview = p.frames().find((frame) => frame.url() === "about:srcdoc");
  await preview.locator("h1").click();
  check(await preview.locator("body.lit").count() === 1 && await preview.evaluate(() => window.origin === "null"),
    "local HTML preview replaces the connection and runs in an opaque frame");
}
async function pdf() {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  monitor(p);
  await p.goto(url("smoke.pdf"));
  await p.waitForFunction(() => window.PDFViewerApplication?.pagesCount === 6 && document.querySelector(".textLayer span"));
  await click(p, "next");
  await p.waitForFunction(() => PDFViewerApplication.page === 2);
  await click(p, "previous");
  await p.waitForFunction(() => PDFViewerApplication.page === 1);
  check(p.url().includes("/viewer/web/viewer.html") && !(await p.locator("#deckFrame").count()), "PDF opens with functional PDF.js toolbar");
  await p.close();
}

try {
  cpSync(ROOT + "test/decks", dir, { recursive: true });
  writeFileSync(srv.dir + "/outside.css", "body{}");
  symlinkSync(srv.dir + "/outside.css", dir + "/assets/escape.css");
  mkdirSync(srv.dir + "/book");
  cpSync(dir + "/single.html", srv.dir + "/book/Survey.htm");
  cpSync(dir + "/assets/theme.css", srv.dir + "/book/local.css");
  process.env.PDF_REVIEW_BOOKS = srv.dir + "/book";
  execFileSync(PY, ["-I", ROOT + "test/make-sample-paper.py", dir + "/smoke.pdf"]);
  await srv.start();
  await routes();
  const opened = await fetch(base + "/api/open", { method: "POST", body: JSON.stringify({ path: srv.dir + "/book/Survey.htm" }) }).then((r) => r.json());
  assert.ok(opened.path, opened.error);
  linked = ROOT + opened.path.slice(1);
  await fetch(base + "/api/opened?path=" + encodeURIComponent(opened.path), { method: "POST" });
  check((await api("/api/history")).files.some((x) => x.path === opened.path) &&
    (await api("/api/books")).files.some((x) => x.path === opened.path), "open, record and list linked HTML");
  check((await fetch(base + dirname(opened.path).replace("/papers/", "/deck-frame/") + "/local.css")).ok, "linked deck asset from real folder");
  browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined, timeout: 0 });
  await assetCors();
  await isolated();
  for (const mobile of [false, true]) {
    for (const kind of ["friday", "slide-shell", "static", "reveal", "sections", "single"]) await exercise(kind, mobile);
  }
  await mounted();
  await offline();
  await pdf();
  check(!errors.length, "no uncaught page errors " + JSON.stringify(errors));
  console.log("PASS total", passed);
} finally {
  await browser?.close();
  await srv.stop();
  if (old) writeFileSync(hist, old);
  else rmSync(hist, { force: true });
  if (linked) rmSync(linked, { force: true });
  rmSync(dir, { recursive: true, force: true });
}
