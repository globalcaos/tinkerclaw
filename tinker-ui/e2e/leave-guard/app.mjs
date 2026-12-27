// The leave guard inside the Jarvis phone app (bug app-link-stopped-as-leave, 2026-12-20).
// The app's WebView has one window: window.open() and a target=_blank link load in the Tinker page itself. A browser
// on a computer does not, so this page imitates it the way the owner's phone reported it: window.open() becomes a
// script navigation of the page (userInitiated false), a tapped _blank link a navigation by a person (true).
// The real modules run: leave-guard.ts, own-page.ts, bring-up.ts, phone/pdf-reader.ts. Phone size, real taps.
//   A1 the by-the-way Open shows Zen Mail over the chat; the page, the draft and the socket-holding document stay
//   A2 Back (closePdfReader, what window.__jarvisBack calls) returns to the chat with the draft as it was
//   A3 a redacted line opens the Zen Mail home; A4 Discuss and Dismiss
//   A5 the other links of the class: chat link, linked picture under /tinker/, bare link, file preview, a link opened from inside Zen Mail
//   A6 a script that nobody asked for, and a form, are still stopped and reported
//   B  the same page in a phone browser (tabs exist): tap and "open in new tab" give a new tab, the chat stays
// node tinker-ui/e2e/leave-guard/app.mjs [outdir]   (PW_CHROMIUM=<browser>)
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
const require = createRequire(new URL("../../package.json", import.meta.url));
const esbuild = require("esbuild");
const { chromium } = createRequire(new URL("../../../package.json", import.meta.url))("playwright");
const src = (f) => JSON.stringify(new URL(`../../src/${f}`, import.meta.url).pathname);
const out = process.argv[2];

const bundle = (
  await esbuild.build({
    stdin: {
      contents: `export * from ${src("leave-guard.ts")}; export * from ${src("bring-up.ts")};
        export * from ${src("phone/pdf-reader.ts")}; export * from ${src("own-page.ts")};`,
      resolveDir: new URL(".", import.meta.url).pathname,
    },
    bundle: true,
    format: "iife",
    globalName: "T",
    write: false,
  })
).outputFiles[0].text;
const css = ["bring-up.css", "styles/phone.css"]
  .map((f) => fs.readFileSync(new URL(`../../src/${f}`, import.meta.url), "utf8"))
  .join("\n");

const APP = `<!doctype html><meta name="viewport" content="width=device-width"><title>chat</title><style>${css}</style>
<body class="phone"><div id="messages">the chat
<p><a id="chatlink" href="/zen/?card=work:aa11" target="_blank" rel="noopener noreferrer">chat link</a></p>
<p><a id="picture" href="/tinker/diagrams/x.html" target="_blank" rel="noopener noreferrer">picture</a></p>
<p><a id="bare" href="/biz/">bare link</a></p>
<p><button id="file">file</button> <button id="script">script</button></p>
<form action="/zen/"><button id="form">form</button></form></div>
<div id="bring-up" class="bring-up-host" hidden></div><textarea id="ta"></textarea>
<script>${bundle}</script><script>
  window.__log = { reports: [], notices: [], posts: [] };
  window.__born = Math.random();
  if (/JarvisApp/.test(navigator.userAgent)) {
    window.open = (u) => { if (u) location.href = u; return window; };
    addEventListener("click", (e) => { const a = e.target.closest?.("a[target=_blank]"); if (a) a.target = "_self"; });
  }
  T.installLeaveGuard({
    win: window, doc: document, appBase: "/tinker/", sessionKey: () => null, askOnLeave: () => false,
    openHere: (u) => T.showPageOver(u),
    report: async (r) => { __log.reports.push(r); return "/tmp/r.json"; },
    notify: (text, url) => __log.notices.push({ text, url }), askFix: async () => {},
  });
  window.__offer = (sourceId) => {
    const bu = T.createBringUp({
      host: () => document.getElementById("bring-up"), chat: () => ({ sessionKey: "k", area: "orbis" }), busy: () => false,
      presence: { fresh: () => true, typing: () => false, onChange: () => () => {} }, headers: () => ({}),
      open: {
        zen: (id) => void window.open("/zen/?card=" + encodeURIComponent(id), "_blank", "noopener"),
        zenHome: () => void window.open("/zen/", "_blank", "noopener"), task() {}, decision() {},
      },
      draft: () => document.getElementById("ta").value, setDraft: (t) => { document.getElementById("ta").value = t; },
      fetch: async (u, o) => { const b = JSON.parse(o.body); __log.posts.push(b.op); return new Response(JSON.stringify(b.op === "offer"
        ? { item: { token: "t-1", line: "one mail needs you.", source: "zen", sourceId, area: "orbis" } } : { ok: true })); },
      onScreen: () => true, touch: () => true,
    });
    bu.onAnswerEnded("k");
  };
  document.getElementById("file").onclick = () => {
    const tab = T.claimTab ? T.claimTab() : window.open("", "_blank");
    setTimeout(() => { const u = URL.createObjectURL(new Blob(["<h1>a file</h1>"], { type: "text/html" }));
      if (T.showInTab) T.showInTab(tab, u); else tab.location.href = u; }, 300);
  };
  document.getElementById("script").onclick = () => setTimeout(() => { location.href = "/zen/?unasked"; }, 50);
</script>`;
const server = http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(
      req.url === "/tinker/"
        ? APP
        : `<title>${req.url}</title><h1>page ${req.url}</h1><a id="in" href="/pdf/x" target="_blank">inner</a>`,
    );
  })
  .listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const HOME = `http://127.0.0.1:${server.address().port}/tinker/`;

let failed = false;
const check = (ok, what, got) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}   [${got}]`);
  if (!ok) failed = true;
};
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
const base = { viewport: { width: 412, height: 874 }, hasTouch: true, isMobile: true };
const UA =
  "Mozilla/5.0 (Linux; Android 17; wv) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile Safari/537.36";

async function open(app) {
  const ctx = await browser.newContext({ ...base, userAgent: app ? `${UA} JarvisApp/2026` : UA });
  const page = await ctx.newPage();
  await page.goto(HOME);
  await page.fill("#ta", "my unsent draft");
  const born = await page.evaluate(() => window.__born);
  const look = async () => ({
    stayed: page.url() === HOME && (await page.evaluate(() => window.__born)) === born,
    draft: await page.inputValue("#ta").catch(() => null),
    layers: await page.evaluate(() =>
      [...document.querySelectorAll("#pdf-reader-layer iframe")].map((f) =>
        f.src.replace(location.origin, ""),
      ),
    ),
    reports: await page.evaluate(() => window.__log?.reports.length),
  });
  const back = () => page.evaluate(() => T.closePdfReader(document));
  return { ctx, page, look, back };
}
const offer = async (page, id) => {
  await page.evaluate((i) => window.__offer(i), id);
  await page.waitForSelector("[data-bring-up=open]", { timeout: 8000 });
};
const S = (o) => JSON.stringify(o);

{
  const { ctx, page, look, back } = await open(true);
  await offer(page, "work:c063cfec45df0d06");
  await page.tap("[data-bring-up=open]");
  await page.waitForTimeout(500);
  let l = await look();
  check(
    l.stayed &&
      l.reports === 0 &&
      l.layers.length === 1 &&
      l.layers[0] === "/zen/?card=work%3Ac063cfec45df0d06",
    "A1 app: the by-the-way Open shows the Zen Mail card over the chat",
    S(l),
  );
  const shown = await page
    .frames()[1]
    ?.locator("h1")
    .isVisible()
    .catch(() => false);
  check(shown === true, "A1b the Zen Mail page is painted in the layer", shown);
  if (out) await page.screenshot({ path: `${out}/app-zen.png` });
  await back();
  l = await look();
  check(
    l.stayed && !l.layers.length && l.draft === "my unsent draft",
    "A2 app: Back returns to the same chat, draft kept",
    S(l),
  );
  await page.tap("[data-bring-up=discuss]");
  const d = await page.inputValue("#ta");
  check(
    d.startsWith("my unsent draft") && d.includes("one mail needs you."),
    "A4a Discuss adds to the draft",
    S(d),
  );
  await page.tap("[data-bring-up=dismiss]");
  await page.waitForTimeout(200);
  const posts = await page.evaluate(() => window.__log.posts);
  check(
    S(posts) === S(["offer", "glimpse", "ack"]) &&
      (await page.locator("[data-bring-up=undo]").isVisible()),
    "A4b Dismiss is recorded, with Undo",
    S(posts),
  );
  await offer(page, "");
  await page.tap("[data-bring-up=open]");
  await page.waitForTimeout(300);
  l = await look();
  check(
    l.stayed && l.layers[0] === "/zen/",
    "A3 app: a redacted line opens the Zen Mail home",
    S(l),
  );
  if (l.layers.length) {
    await page
      .frames()[1]
      .locator("#in")
      .evaluate(() => {
        // what the app does with window.open() from a framed page after a tap there
        window.focus();
        window.parent.location.href = "/pdf/x";
      });
    await page.waitForTimeout(300);
    l = await look();
    check(
      l.stayed && l.layers.length === 2 && l.layers[1] === "/pdf/x",
      "A5e app: a page opened from inside Zen Mail lies over it",
      S(l),
    );
    await back();
    l = await look();
    check(l.layers.length === 1 && l.layers[0] === "/zen/", "A5f Back returns to Zen Mail", S(l));
    await back();
  }
  for (const [id, want] of [
    ["chatlink", "/zen/?card=work:aa11"],
    ["picture", "/tinker/diagrams/x.html"],
    ["bare", "/biz/"],
    ["file", "blob:"],
  ]) {
    await page.tap(`#${id}`).catch(() => {});
    await page.waitForTimeout(700);
    l = await look();
    check(l.stayed && l.layers[0]?.startsWith(want), `A5 app: ${id} opens over the chat`, S(l));
    if (!l.stayed) {
      await page.goto(HOME);
      continue;
    }
    await back();
  }
  const before = (await look()).reports;
  await page.tap("#script");
  await page.waitForTimeout(400);
  l = await look();
  check(
    l.stayed && !l.layers.length && l.reports === before + 1,
    "A6a app: a script nobody asked for is still stopped and reported",
    S(l),
  );
  await page.tap("#form");
  await page.waitForTimeout(400);
  l = await look();
  check(
    l.stayed && !l.layers.length && l.reports === before + 2,
    "A6b app: a form is still stopped",
    S(l),
  );
  await ctx.close();
}
{
  const { ctx, page, look } = await open(false);
  await offer(page, "work:c063cfec45df0d06");
  const [tab] = await Promise.all([
    ctx.waitForEvent("page", { timeout: 4000 }).catch(() => null),
    page.tap("[data-bring-up=open]"),
  ]);
  let l = await look();
  check(
    l.stayed && !l.layers.length && l.reports === 0 && !!tab && tab.url().includes("/zen/?card="),
    "B1 phone browser: Open gives one new tab, the chat stays",
    `${S(l)} tab ${tab?.url()} pages ${ctx.pages().length}`,
  );
  await tab?.close();
  const el = await page.evaluate(() => {
    const e = document.querySelector("[data-bring-up=open]");
    return { tag: e.tagName, href: e.getAttribute("href"), target: e.getAttribute("target") };
  });
  check(
    el.tag === "A" && el.href?.startsWith("/zen/?card=") && el.target === "_blank",
    "B2 phone browser: Open is a real link, so a long press offers a new tab",
    S(el),
  );
  const [tab2] = await Promise.all([
    ctx.waitForEvent("page", { timeout: 4000 }).catch(() => null),
    page.click("[data-bring-up=open]", { modifiers: ["Control"] }).catch(() => {}),
  ]);
  await page.waitForTimeout(300);
  l = await look();
  check(
    l.stayed && !!tab2 && ctx.pages().length === 2,
    "B3 opened in a background tab, once",
    `${S(l)} pages ${ctx.pages().length}`,
  );
  await ctx.close();
}
await browser.close();
server.close();
console.log(failed ? "FAILED" : "PASS");
process.exit(failed ? 1 : 0);
