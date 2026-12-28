#!/usr/bin/env node
/**
 * mega2-shots: pictures of the Tinker UI chrome for the mega-chat v2 build (2026-12-05), with no real
 * gateway. It serves a built tinker-ui through the jev-chip mock gateway (e2e/jev-chip/mock-gateway.mjs,
 * one chat with a short history) and drives it with Playwright at 1600x1000.
 *
 *   node tinker-ui/scripts/mega2-shots.mjs --dist tinker-ui/dist --out <dir> [--lane rim] [--port 18997]
 *
 * Lane "rim" (the panel handles): writes rim-default, rim-side-closed, rim-timeline-closed,
 * rim-exec-open, rim-exec-closed, rim-hover and rim-phone-exec PNGs, and checks what a picture cannot
 * show: that each panel SLIDES (positions sampled every frame while it moves), that reduced motion jumps,
 * that Enter and Space press a handle, that the state survives a reload, that another page hides the
 * handles, and that the phone header's 🎯 still opens exec mode.
 *
 * Lane "left" (the left column and the one settings card): writes left-default, left-topbar (a crop),
 * left-settings, left-fortune, left-page and left-phone-drawer PNGs, and checks the column's order, the
 * cards' place beside the column, one card at a time, Escape and an outside click, the Voice and Fractal
 * switches against a stand-in of the gateway's mute endpoint (shown state = applied state, kept over a
 * reload), a page opened from its column button (2026-12-13), and "All settings…".
 *
 * Lane "phone" (the rim tabs on the phone, 2026-12-05, 412x900): writes phone-default, phone-left-open,
 * phone-right-open, phone-tickets-open, phone-exec-open, phone-swipe-{tickets,panels,nav,exec}, phone-dark-look(-right),
 * phone-linen-look(-right), phone-small (360x780) and phone-desktop (1600x1000) PNGs, and checks the header, each tab's
 * size, place and target, that each tab rides its panel's rim through the slide, the right drawer's slide with the
 * desktop side panel marked closed, Back, a swipe carrying the tab, another page, the keyboard, and reduced motion.
 * 2026-12-06: the area switch is on with three tickets, so the right edge has two tabs (Tickets above, Panels below);
 * an edge drag opens the panel of its half of the screen; a tap on a ticket or on "+" closes the tickets drawer.
 * Prints PASS/FAIL; exit 1 on a FAIL.
 * CHROME=<path> picks the browser; default Playwright's own, else /usr/bin/google-chrome.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i > -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DIST = resolve(arg("dist", join(here, "../dist")));
const OUT = resolve(arg("out", "/tmp/mega2-shots"));
const LANE = arg("lane", "rim");
const PORT = Number(arg("port", "18997"));
const BASE = `http://127.0.0.1:${PORT}/tinker/`;
const CHROME =
  process.env.CHROME ||
  (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
mkdirSync(OUT, { recursive: true });

const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(what);
};

// ── the mock gateway ──
const gw = spawn(
  process.execPath,
  [join(here, "../e2e/jev-chip/mock-gateway.mjs"), "--port", String(PORT), "--dist", DIST],
  { stdio: ["ignore", "inherit", "inherit"] },
);
const stopGateway = () => gw.kill("SIGTERM");
process.on("exit", stopGateway);
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(BASE)).ok) break;
  } catch {
    /* not up yet */
  }
  await new Promise((r) => setTimeout(r, 200));
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];

async function openPage(options = {}, before = async () => {}) {
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    ...options,
  });
  await before(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  // Attached, not visible: the phone shows no handle.
  await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
  // Let the socket connect and the history paint.
  await page.waitForTimeout(2500);
  return { ctx, page };
}

const shot = (page, name) => page.screenshot({ path: join(OUT, `${LANE}-${name}.png`) });
const settle = (page) => page.waitForTimeout(500);
const appHas = (page, cls) =>
  page.evaluate((c) => document.getElementById("app")?.classList.contains(c), cls);
const expanded = (page, id) => page.getAttribute(`#${id}`, "aria-expanded");

/** Runs `fn`; if the page stops answering, pauses it through CDP, prints the JS stack and throws. */
async function guarded(page, what, fn, ms = 10_000) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  try {
    return await Promise.race([fn(), late]);
  } catch (e) {
    if (e?.message !== "timeout") throw e;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Debugger.enable");
    const paused = new Promise((r) => cdp.once("Debugger.paused", r));
    await cdp.send("Debugger.pause");
    const ev = await Promise.race([paused, new Promise((r) => setTimeout(() => r(null), 4000))]);
    const at = (f) =>
      `${f.functionName || "(anon)"} ${f.url.split("/").pop()}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`;
    console.log(
      `STACK while ${what}:\n  ${ev ? ev.callFrames.slice(0, 15).map(at).join("\n  ") : "no pause: no JS running"}`,
    );
    if (ev?.callFrames[0]) {
      // The code around the paused spot, readable even in a minified bundle.
      const { lineNumber, columnNumber, scriptId } = ev.callFrames[0].location;
      const { scriptSource } = await cdp.send("Debugger.getScriptSource", { scriptId });
      const line = scriptSource.split("\n")[lineNumber] ?? "";
      console.log(`  near: ${line.slice(Math.max(0, columnNumber - 300), columnNumber + 300)}`);
    }
    // What the page asked the mock gateway: a storm of one method shows up here.
    const asked = await fetch(`http://127.0.0.1:${PORT}/__mock/frames`).then((r) => r.json());
    const top = Object.entries(asked.reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {}))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
    console.log(
      `  requests so far: ${asked.length}; most asked: ${top.map(([k, n]) => `${k}×${n}`).join(", ")}`,
    );
    throw new Error(`${what}: the page stopped answering for ${ms} ms`);
  } finally {
    clearTimeout(timer);
  }
}

/** Presses a handle inside the page and samples the panel and the handle on every frame for `ms`. */
const trajectory = (page, handleId, panelSel, ms = 400) =>
  guarded(page, `pressing #${handleId}`, () =>
    page.evaluate(
      async ([h, p, span]) => {
        const handle = document.getElementById(h);
        const out = [];
        const t0 = performance.now();
        handle.click();
        // Read after the press: the exec panel is only built when it first opens.
        const panel = document.querySelector(p);
        if (!panel) throw new Error(`no ${p} after pressing #${h}`);
        await new Promise((done) => {
          const tick = () => {
            const t = performance.now() - t0;
            const r = panel.getBoundingClientRect();
            const hr = handle.getBoundingClientRect();
            out.push({
              t: Math.round(t),
              x: Math.round(r.left),
              y: Math.round(r.top),
              w: Math.round(r.width),
              h: Math.round(r.height),
              hx: Math.round(hr.left),
              hy: Math.round(hr.top),
              vis: getComputedStyle(panel).visibility,
            });
            if (t < span) requestAnimationFrame(tick);
            else done();
          };
          requestAnimationFrame(tick);
        });
        return out;
      },
      [handleId, panelSel, ms],
    ),
  );

/** A slide: some frame sits strictly between the start and the end, the panel keeps its size, the end holds. */
function judgeSlide(name, samples, axis, size) {
  const first = samples[0];
  const last = samples.at(-1);
  const start = samples.find((s) => s.t >= 0);
  const mid = samples.filter((s) => s.t > 20 && s.t < 180);
  const lo = Math.min(start[axis], last[axis]);
  const hi = Math.max(start[axis], last[axis]);
  const between = mid.some((s) => s[axis] > lo + 5 && s[axis] < hi - 5);
  const sameSize = samples.every((s) => s[size] === first[size]);
  check(
    between,
    `${name}: moves through in-between positions`,
    mid.map((s) => `${s.t}ms:${s[axis]}`).join(" "),
  );
  check(
    sameSize,
    `${name}: keeps its ${size === "w" ? "width" : "height"} while it moves (slides, not squeezes)`,
    `${first[size]}px`,
  );
  return { first, last };
}

if (LANE === "rim") {
  const { ctx, page } = await openPage();
  const W = 1600;
  const H = 1000;

  // 1. default: side panel and timeline open, exec closed (its default).
  check((await expanded(page, "rim-side")) === "true", "side handle starts expanded");
  check((await expanded(page, "rim-timeline")) === "true", "timeline handle starts expanded");
  check((await expanded(page, "rim-exec")) === "false", "exec handle starts collapsed");
  check(
    (await page.$$eval(
      ".toolbox > #tb-exec, .toolbox > #tb-timeline, .toolbox > #tb-models",
      (n) => n.length,
    )) === 0,
    "the three top-bar buttons are gone",
  );
  const sideBox = await page.$eval("#rim-side", (e) => e.getBoundingClientRect().toJSON());
  const panelBox = await page.$eval(".right-panels", (e) => e.getBoundingClientRect().toJSON());
  check(
    Math.round(sideBox.right) === Math.round(panelBox.left) &&
      Math.round(sideBox.width) === 14 &&
      Math.round(sideBox.height) === 44,
    "side handle: 14x44, flush on the panel's left rim",
    `handle ${Math.round(sideBox.left)}..${Math.round(sideBox.right)}, panel left ${Math.round(panelBox.left)}`,
  );
  await shot(page, "default");

  // 2. side panel closes: it slides right and its handle stays at the window's right edge.
  const side = trajectory(page, "rim-side", ".right-panels");
  const sideRun = await side;
  const s = judgeSlide("side panel closing", sideRun, "x", "w");
  check(
    s.last.x >= W && s.last.hx === W - 14,
    "side panel ends off the window, handle at the right edge",
    `panel x ${s.last.x}, handle x ${s.last.hx}`,
  );
  check(s.last.vis === "hidden", "a closed side panel ends hidden (Tab skips it)");
  check(
    !!(await appHas(page, "right-collapsed")) && (await expanded(page, "rim-side")) === "false",
    "closing sets right-collapsed and aria-expanded=false",
  );
  await settle(page);
  await shot(page, "side-closed");

  // Persisted: a reload keeps it closed (ui-state flag topbar:models).
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#rim-side", { state: "attached" });
  await page.waitForTimeout(1500);
  check(
    !!(await appHas(page, "right-collapsed")) && (await expanded(page, "rim-side")) === "false",
    "the side panel stays closed after a reload",
  );
  const reopen = await trajectory(page, "rim-side", ".right-panels");
  const r = judgeSlide("side panel opening", reopen, "x", "w");
  check(
    r.last.x === W - 420 && r.first.vis === "visible",
    "side panel back at the right, visible from the first frame",
    `x ${r.last.x}`,
  );
  await settle(page);

  // 3. timeline closes: it slides down and its handle stays at the window's bottom edge.
  const tl = await trajectory(page, "rim-timeline", ".context-timeline");
  const t = judgeSlide("timeline closing", tl, "y", "h");
  check(
    t.last.y >= H && t.last.hy === H - 14,
    "timeline ends below the window, handle at the bottom edge",
    `y ${t.last.y}, handle y ${t.last.hy}`,
  );
  await settle(page);
  await shot(page, "timeline-closed");

  // Keyboard: Enter and Space press a handle (a native button).
  await page.focus("#rim-timeline");
  await page.keyboard.press("Enter");
  await settle(page);
  check(
    !(await appHas(page, "bottom-collapsed")),
    "Enter on the timeline handle opens the timeline",
  );
  await page.keyboard.press("Space");
  await settle(page);
  check(!!(await appHas(page, "bottom-collapsed")), "Space on the timeline handle closes it again");
  await page.keyboard.press("Enter");
  await settle(page);

  // 4. exec panel opens from its handle on the chat's left edge.
  const ex = await trajectory(page, "rim-exec", ".exec-panel");
  const e = judgeSlide("exec panel opening", ex, "x", "w");
  check(
    e.last.x === 48 && e.last.hx === 48 + 360 && e.last.vis === "visible",
    "exec panel open at the left column, handle on its right rim",
    `panel x ${e.last.x}, handle x ${e.last.hx}`,
  );
  check(
    !!(await appHas(page, "exec-mode")) && (await expanded(page, "rim-exec")) === "true",
    "opening sets exec-mode and aria-expanded=true",
  );
  await settle(page);
  await page.mouse.move(800, 500);
  await shot(page, "exec-open");

  // 5. exec panel closes: it slides back behind the left column.
  const ec = await trajectory(page, "rim-exec", ".exec-panel");
  const c = judgeSlide("exec panel closing", ec, "x", "w");
  check(
    c.last.x === 48 - 360 && c.last.hx === 48 && c.last.vis === "hidden",
    "exec panel ends behind the left column and hidden, handle at the chat's edge",
    `panel x ${c.last.x}, handle x ${c.last.hx}`,
  );
  await settle(page);
  await shot(page, "exec-closed");

  // Hover: the glow and the tooltip with the panel's name.
  await page.hover("#rim-side");
  await page.waitForTimeout(400);
  await shot(page, "hover");
  await page.mouse.move(800, 500);

  // Another page (Config) hides the handles with the chat's panels; Chat brings them back.
  // 2026-12-05 (lane left): Config opens from the settings card at the column's foot.
  await page.click("#nav-settings");
  await page.click('#settings-menu [role="menuitem"]:text-is("All settings…")');
  await page.waitForTimeout(300);
  check(
    (await page.$$eval(
      ".rim-handle",
      (n) => n.filter((h) => h.getBoundingClientRect().width > 0).length,
    )) === 0,
    "on another page the handles are hidden",
  );
  await page.click('.nav-btn[data-tab="chat"]');
  await page.waitForTimeout(300);
  check(
    (await page.$$eval(
      ".rim-handle",
      (n) => n.filter((h) => h.getBoundingClientRect().width > 0).length,
    )) === 3,
    "back on the chat the three handles show",
  );
  await ctx.close();

  // Reduced motion: no slide, the panel is at its end on the first frame.
  {
    const { ctx: rctx, page: rpage } = await openPage({ reducedMotion: "reduce" });
    const run = await trajectory(rpage, "rim-side", ".right-panels", 120);
    const firstAfter = run.find((x) => x.t > 0) ?? run[0];
    check(
      firstAfter.x >= W && firstAfter.vis === "hidden",
      "reduced motion: the side panel jumps closed, no slide",
      `first frame ${firstAfter.t}ms x ${firstAfter.x}`,
    );
    await trajectory(rpage, "rim-side", ".right-panels", 50);
    await rctx.close();
  }

  // Phone: none of the desktop handles, and its exec tab (2026-12-05: the 🎯 left the header) still
  // opens and closes exec mode. Lane "phone" checks the tabs in full.
  {
    const { ctx: pctx, page: ppage } = await openPage({ viewport: { width: 412, height: 900 } });
    check(
      await ppage.evaluate(() => document.body.classList.contains("phone")),
      "phone mode is on at 412px",
    );
    check(
      (await ppage.$$eval(
        "#app > .rim-handle",
        (n) => n.filter((h) => h.getBoundingClientRect().width > 0).length,
      )) === 0,
      "phone: no desktop handle shows",
    );
    await ppage.click("#phone-tab-exec");
    await ppage.waitForTimeout(500);
    const open = await ppage.evaluate(() => {
      const p = document.querySelector(".exec-panel");
      return {
        exec: document.getElementById("app").classList.contains("exec-mode"),
        lit: document.getElementById("phone-exec-btn").classList.contains("tb-active"),
        shown:
          !!p &&
          getComputedStyle(p).display === "flex" &&
          getComputedStyle(p).visibility === "visible",
      };
    });
    check(
      open.exec && open.lit && open.shown,
      "phone: the exec tab opens exec mode, lights the 🎯 alias, shows the panel",
      JSON.stringify(open),
    );
    await ppage.screenshot({ path: join(OUT, `${LANE}-phone-exec.png`) });
    await ppage.click("#phone-tab-exec");
    await ppage.waitForTimeout(500);
    check(!(await appHas(ppage, "exec-mode")), "phone: the exec tab again closes exec mode");
    await pctx.close();
  }
}

if (LANE === "left") {
  // A stand-in for the gateway's mute endpoint (the mock gateway has none): it holds `muted` like the house
  // plugin does and records every change the page asks for.
  let muted = true;
  const posts = [];
  const muteEndpoint = (ctx) =>
    ctx.route("**/tinker/api/jarvis-mute", async (route) => {
      const req = route.request();
      if (req.method() === "POST") {
        const body = JSON.parse(req.postData() ?? "{}");
        posts.push(body);
        muted = !!body.muted;
      }
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ muted }) });
    });
  const { ctx, page } = await openPage({}, muteEndpoint);
  const near = (a, b) => Math.abs(a - b) <= 1;
  const box = (sel) =>
    page.$eval(sel, (e) => {
      const r = e.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        w: r.width,
        h: r.height,
      };
    });
  const cardOpen = (id) => page.$$eval(`#${id}`, (n) => n.length === 1);
  const checked = (id) => page.getAttribute(`#${id}`, "aria-checked");

  // 1. The column: Chat, a line, the owner's pages, a line, the upstream pages (back since 2026-12-13); the fortune
  // and the ⚙ at its foot.
  const column = await page.evaluate(() => {
    const nav = document.querySelector("nav.sidebar");
    const shows = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return {
      items: [...nav.querySelectorAll(".nav-btn, .nav-sep")]
        .filter(shows)
        .map((el) => el.id || el.dataset.tab || el.className),
      hidden: [...nav.querySelectorAll("#nav-more .nav-btn")]
        .filter((el) => !shows(el))
        .map((el) => el.dataset.tab),
      bottom: nav.getBoundingClientRect().bottom,
    };
  });
  check(
    column.items.join(",") ===
      "chat,nav-sep,recipes,token-burner,nav-secrets,nav-sep," +
        "overview,channels,sessions,usage,cron,agents,skills,nodes,debug,logs,nav-fortune,nav-settings",
    "the column shows Chat, a line, the owner's pages, a line, the ten upstream pages (Config is the ⚙), 🥠 and ⚙",
    column.items.join(","),
  );
  check(
    column.hidden.join(",") === "config,users",
    "only Config (behind the ⚙) and Users (multi-user mode) stay hidden",
    column.hidden.join(","),
  );
  const gear = await box("#nav-settings");
  const cookie = await box("#nav-fortune");
  const nav = await box("nav.sidebar");
  check(
    nav.bottom - gear.bottom <= 8 && near(cookie.bottom + 2, gear.top),
    "the ⚙ sits at the bottom of the column, the 🥠 right above it",
    `column bottom ${nav.bottom}, ⚙ ${gear.top}..${gear.bottom}, 🥠 ${cookie.top}..${cookie.bottom}`,
  );
  // 2. The top bar: none of the four, and nothing else showing in the toolbox while nothing is read aloud.
  check(
    (await page.$$eval("#tb-voice, #tb-fractal, #tb-settings, #tb-fortune", (n) => n.length)) === 0,
    "the top bar has no 🔊, 🌿, ⚙ or 🥠",
  );
  check(
    (await page.$$eval(
      ".toolbox > *",
      (n) => n.filter((el) => el.getBoundingClientRect().width > 0).length,
    )) === 0,
    "the toolbox shows nothing while no voice reads",
  );
  check(
    !(await page.$("#gw-status")) && (await page.isVisible("#gw-lamp")),
    "the gateway status left the top bar for the lamp at the bottom-left corner",
  );
  await shot(page, "default");
  await page.screenshot({
    path: join(OUT, `${LANE}-topbar.png`),
    clip: { x: 0, y: 0, width: 1600, height: 110 },
  });

  // 3. The settings card: beside the column, bottom level with the ⚙, the switches as the page applies them.
  await page.click("#nav-settings");
  await settle(page);
  let card = await box("#settings-menu");
  check(
    near(card.left, nav.right + 8) && near(card.top, Math.max(8, gear.bottom - card.h)),
    "the card opens beside the column, aligned to the gear until it reaches the top margin",
    `card ${Math.round(card.left)},${Math.round(card.top)}..${Math.round(card.bottom)}; column right ${nav.right}; ⚙ bottom ${gear.bottom}`,
  );
  check(
    (await page.getAttribute("#nav-settings", "aria-expanded")) === "true",
    "the ⚙ says its card is open",
  );
  check(
    (await checked("settings-voice")) === "false" && (await checked("settings-fractal")) === "true",
    "the switches show what applies: the gateway says muted, the fractal flag is at its default (on)",
    `voice ${await checked("settings-voice")}, fractal ${await checked("settings-fractal")}`,
  );
  check(
    (await page.$$(".settings-pages, #settings-menu h6")).length === 0,
    "the card lists no pages: they stand in the column since 2026-12-13",
  );
  await page.click("#settings-voice");
  await page.waitForTimeout(300);
  check(
    (await checked("settings-voice")) === "true" && posts.at(-1)?.muted === false,
    "Voice on: the switch shows it and the gateway is told muted=false",
    JSON.stringify(posts),
  );
  await page.click("#settings-fractal");
  await settle(page);
  const flags = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("tinker.uiFlags") ?? "{}"),
  );
  check(
    (await checked("settings-fractal")) === "false" && flags["topbar:fractal"] === false,
    "Fractal off: the switch shows it and the ui-state flag topbar:fractal keeps it",
    JSON.stringify(flags),
  );
  await page.mouse.move(800, 500);
  await shot(page, "settings");
  await page.keyboard.press("Escape");
  check(!(await cardOpen("settings-menu")), "Escape closes the settings card");

  // Kept over a reload: the card shows what the gateway and the flag hold.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#nav-settings");
  await page.waitForTimeout(1500);
  await page.click("#nav-settings");
  await settle(page);
  check(
    (await checked("settings-voice")) === "true" && (await checked("settings-fractal")) === "false",
    "after a reload the card shows Voice on and Fractal off, as left",
  );
  await page.click("#settings-fractal");
  check(
    (await page.evaluate(() => localStorage.getItem("tinker.uiFlags") ?? "{}")).includes(
      "topbar:fractal",
    ) === false,
    "Fractal on again: back at its default, the flag entry is gone",
  );

  // 4. One card at a time; an outside click closes it.
  await page.click("#nav-fortune");
  await settle(page);
  check(
    !(await cardOpen("settings-menu")) && (await cardOpen("fortune-card")),
    "opening the fortune closes the settings card",
  );
  card = await box("#fortune-card");
  check(
    near(card.left, nav.right + 8) && near(card.bottom, cookie.bottom),
    "the fortune card opens right of the column, its bottom level with the 🥠",
    `card ${Math.round(card.left)},${Math.round(card.bottom)}; 🥠 bottom ${cookie.bottom}`,
  );
  check(
    (await page.$eval("#global-hint", (h) => getComputedStyle(h).visibility)) === "hidden",
    "no tooltip while a card is open (it would sit half under the card)",
  );
  await page.mouse.move(800, 500);
  await shot(page, "fortune");
  await page.mouse.click(800, 400);
  await settle(page);
  check(!(await cardOpen("fortune-card")), "a click elsewhere closes the fortune card");

  // 5. A page opens from its own column button; the ⚙ is lit only while Config shows.
  await page.click('.nav-btn[data-tab="logs"]');
  await page.waitForTimeout(800);
  const logs = await page.evaluate(() => ({
    alt: document.getElementById("alt-view").classList.contains("alt-active"),
    title: document.querySelector(".alt-view-header h2")?.textContent?.trim() ?? "",
    active: document.querySelector('.nav-btn[data-tab="logs"]').classList.contains("nav-active"),
    lit: getComputedStyle(document.getElementById("nav-settings")).boxShadow,
  }));
  check(
    logs.alt && logs.title.startsWith("Logs") && logs.active && !(await cardOpen("settings-menu")),
    "Logs from the column: the Logs page shows, no card open",
    JSON.stringify(logs),
  );
  check(!logs.lit.includes("inset"), "the ⚙ is not lit for a page with its own button", logs.lit);
  await page.mouse.move(800, 500);
  await shot(page, "page");
  await page.click("#nav-settings");
  await page.click('#settings-menu [role="menuitem"]:text-is("All settings…")');
  await page.waitForTimeout(500);
  check(
    (await page.$eval(".alt-view-header h2", (h) => h.textContent.trim())).startsWith("Config"),
    "All settings… opens the Config page",
  );
  check(
    (await page.$eval("#nav-settings", (el) => getComputedStyle(el).boxShadow)).includes("inset"),
    "while Config shows, the ⚙ is lit",
  );
  await page.click('.nav-btn[data-tab="chat"]');
  await page.waitForTimeout(300);
  check(await page.isVisible("#messages"), "Chat brings the chat back");
  await ctx.close();

  // 6. Phone: the ⚙ is at the foot of the left drawer, the 🥠 is not shown, and the ⚙ opens its card with
  // the drawer left open.
  {
    const { ctx: pctx, page: ppage } = await openPage(
      { viewport: { width: 411, height: 922 }, hasTouch: true },
      muteEndpoint,
    );
    check(
      await ppage.evaluate(() => document.body.classList.contains("phone")),
      "phone mode is on at 411px",
    );
    // The header's ☰ is hidden on the phone (a swipe opens the drawer); its click is the same path.
    await ppage.evaluate(() => document.getElementById("phone-menu-btn").click());
    await ppage.waitForTimeout(500);
    check(!(await ppage.isVisible("#nav-fortune")), "phone: no 🥠 in the drawer");
    await ppage.tap("#nav-settings");
    await ppage.waitForTimeout(400);
    check(
      await ppage.evaluate(() => document.body.classList.contains("phone-left-open")),
      "phone: the ⚙ leaves the drawer open",
    );
    const at = await ppage.evaluate(() => {
      const r = (sel) => document.querySelector(sel).getBoundingClientRect();
      const card = r("#settings-menu");
      const menu = document.getElementById("settings-menu");
      return {
        inside:
          card.left >= 0 && card.right <= innerWidth && card.top >= 0 && card.bottom <= innerHeight,
        width: card.width,
        drawer: r("nav.sidebar").width,
        viewport: innerWidth,
        overflow: menu.scrollWidth - menu.clientWidth,
      };
    });
    check(
      at.inside && at.width > at.drawer && at.width >= at.viewport - 16 && !at.overflow,
      "phone: Settings fits the screen and is wider than the drawer",
      JSON.stringify(at),
    );
    check(
      (await ppage.$eval("#global-hint", (h) => getComputedStyle(h).visibility)) === "hidden",
      "phone: no tooltip over the open card",
    );
    await ppage.screenshot({ path: join(OUT, `${LANE}-phone-drawer.png`) });
    await ppage.$eval("#settings-menu", (menu) => (menu.scrollTop = menu.scrollHeight));
    await ppage.tap("#settings-menu .settings-close");
    check(!(await ppage.$("#settings-menu")), "phone: one tap closes Settings from the last row");
    await pctx.close();
  }
}

if (LANE === "phone") {
  const PW = 412;
  const PH = 900;
  const TABS = ["phone-tab-nav", "phone-tab-panels", "phone-tab-exec", "phone-tab-tickets"];
  // 2026-12-06: the area switch on, three tickets in the area on screen (Work), served as the desk file (lane rail's way).
  const pk = (id) => `agent:main:tinker:${id}`;
  const PHONE_CHATS = [
    ["tab-main", "agent:main:tinker:jevchip1", "🏠 Main", "main"],
    ["tab-w1", pk("w1"), "📦 Supplier offer", "work"],
    ["tab-w2", pk("w2"), "📊 Price comparison", "work"],
    ["tab-w3", pk("w3"), "🗓️ Meeting notes", "work"],
  ];
  const phoneDesk = async (ctx, active = "tab-w3") => {
    const state = {
      collapsed: {},
      flags: {},
      choices: {
        "areas:book": JSON.stringify({
          v: 1,
          at: Date.now() - 60_000,
          on: true,
          areas: [
            { id: "main", name: "Main", icon: "🏠" },
            { id: "work", name: "Work", icon: "🏭" },
          ],
          tabs: Object.fromEntries(PHONE_CHATS.map(([id, , , area]) => [id, area])),
          chats: Object.fromEntries(PHONE_CHATS.map(([, key, , area]) => [key, area])),
        }),
        "tab:active": active,
      },
      tabs: PHONE_CHATS.map(([id, sessionKey, title]) => ({
        id,
        sessionKey,
        title,
        isAttached: true,
        titleLocked: true,
        titleKind: "auto",
      })),
    };
    await ctx.route("**/api/ui-state", async (route) => {
      const req = route.request();
      if (req.method() === "POST") {
        Object.assign(state, JSON.parse(req.postData() || "{}"));
        return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(state),
      });
    });
  };
  const near = (a, b, d = 1) => Math.abs(a - b) <= d;
  const rect = (page, sel) =>
    page.$eval(sel, (e) => {
      const r = e.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        w: r.width,
        h: r.height,
      };
    });
  const onBody = (page, cls) => page.evaluate((c) => document.body.classList.contains(c), cls);
  const shownTabs = (page) =>
    page.evaluate(
      (ids) =>
        ids.filter((id) => {
          const el = document.getElementById(id);
          return (
            !!el &&
            el.getBoundingClientRect().width > 0 &&
            getComputedStyle(el).visibility === "visible"
          );
        }),
      TABS,
    );
  /** What a thumb at (x, y) lands on: the id of the tab it presses, else the element's tag. */
  const hit = (page, x, y) =>
    page.evaluate(
      ([px, py]) => {
        const el = document.elementFromPoint(px, py);
        return el?.closest(".phone-rim-tab")?.id ?? el?.tagName ?? null;
      },
      [x, y],
    );
  const back = (page) => page.evaluate(() => window.__jarvisBack());
  /** Checks the tab sits flush on the drawer's rim at the end, and moved through between on the way. */
  function judgeRide(name, run, rimOf, tabEdge) {
    const last = run.at(-1);
    const rim = rimOf(last);
    check(
      near(tabEdge(last), rim),
      `${name}: the tab ends flush on the drawer's rim`,
      `tab ${tabEdge(last)}, rim ${rim}`,
    );
    const lo = Math.min(run[0].hx, last.hx);
    const hi = Math.max(run[0].hx, last.hx);
    const mid = run.filter((x) => x.t > 20 && x.t < 200);
    check(
      mid.some((x) => x.hx > lo + 5 && x.hx < hi - 5),
      `${name}: the tab moves with the drawer, not after it`,
      mid.map((x) => `${x.t}ms:${x.hx}`).join(" "),
    );
  }
  const phoneAt = (viewport, options = {}, before) => openPage({ viewport, ...options }, before);

  // 1. default: the header holds the dropdown; four tabs on the edges, in the middle third.
  const { ctx, page } = await phoneAt({ width: PW, height: PH }, {}, phoneDesk);
  check(await appHas(page, "tk-on"), "the area switch is on (the desk file's book)");
  check(await onBody(page, "phone"), "phone mode is on at 412px");
  const headerButtons = await page.$$eval("#phone-header button", (n) =>
    n.filter((b) => b.getBoundingClientRect().width > 0).map((b) => b.id),
  );
  check(
    !headerButtons.some((id) =>
      ["phone-menu-btn", "phone-more-btn", "phone-exec-btn"].includes(id),
    ),
    "the header no longer shows ☰, ⋯ or 🎯",
    headerButtons.join(","),
  );
  const chatBtn = await rect(page, "#phone-chat-btn");
  check(chatBtn.w >= PW - 20, "the chat dropdown takes the header's width", `${chatBtn.w}px`);
  check(
    (await shownTabs(page)).length === 4,
    "the four tabs show",
    (await shownTabs(page)).join(","),
  );
  check(
    (await page.$$eval(
      "#app > .rim-handle",
      (n) => n.filter((h) => h.getBoundingClientRect().width > 0).length,
    )) === 0,
    "none of the desktop handles shows",
  );
  const nav = await rect(page, "#phone-tab-nav");
  const panels = await rect(page, "#phone-tab-panels");
  const exec = await rect(page, "#phone-tab-exec");
  const tickets = await rect(page, "#phone-tab-tickets");
  check(
    near(nav.left, 0) && near(nav.w, 18) && near(nav.h, 56),
    "nav tab: 18x56 on the left edge",
    JSON.stringify(nav),
  );
  check(
    near(tickets.right, PW) &&
      near(tickets.w, 18) &&
      near(tickets.h, 56) &&
      near(tickets.top, nav.top),
    "tickets tab: 18x56 on the right edge, level with the nav tab",
    JSON.stringify(tickets),
  );
  check(
    near(panels.right, PW) &&
      near(panels.w, 18) &&
      near(panels.h, 56) &&
      near(panels.top, exec.top),
    "panels tab: 18x56 on the right edge, level with the exec tab",
    JSON.stringify(panels),
  );
  check(
    near(exec.left, 0) && near(exec.w, 18) && exec.top - nav.bottom >= 40,
    "exec tab: on the left edge below the nav tab, a thumb's gap between",
    `gap ${Math.round(exec.top - nav.bottom)}px`,
  );
  const header = await rect(page, "#phone-header");
  const composer = await rect(page, ".chat-input");
  for (const [id, r] of [
    ["nav", nav],
    ["panels", panels],
    ["exec", exec],
    ["tickets", tickets],
  ]) {
    const mid = (r.top + r.bottom) / 2;
    check(
      mid >= PH / 3 && mid <= (2 * PH) / 3 && r.top > header.bottom && r.bottom < composer.top,
      `${id} tab: in the middle third, clear of the header and the composer`,
      `centre ${Math.round(mid)}, header ${header.bottom}, composer ${composer.top}`,
    );
  }
  const navMid = (nav.top + nav.bottom) / 2;
  const execMid = (exec.top + exec.bottom) / 2;
  check(
    (await hit(page, 40, navMid)) === "phone-tab-nav" &&
      (await hit(page, PW - 40, navMid)) === "phone-tab-tickets" &&
      (await hit(page, PW - 40, execMid)) === "phone-tab-panels" &&
      (await hit(page, 40, execMid)) === "phone-tab-exec" &&
      (await hit(page, 40, nav.top - 3)) === "phone-tab-nav",
    "each tab's target is 44 px wide and taller than the tab",
  );
  const between = await hit(page, 40, (nav.bottom + exec.top) / 2);
  const beside = await hit(page, 50, navMid);
  const betweenRight = await hit(page, PW - 40, (tickets.bottom + panels.top) / 2);
  check(
    !["phone-tab-nav", "phone-tab-exec"].includes(between) &&
      beside !== "phone-tab-nav" &&
      !["phone-tab-tickets", "phone-tab-panels"].includes(betweenRight),
    "between the two tabs of each edge, and 50 px in, a thumb presses no tab",
    `between: ${between}, beside: ${beside}, between right: ${betweenRight}`,
  );
  check(
    (await page.$eval("#phone-tab-nav", (e) => getComputedStyle(e).backgroundImage)).includes(
      "wood-panel",
    ),
    "the tabs are the desktop handles' wood",
  );
  await shot(page, "default");

  // 2. the nav tab opens the left drawer and rides its rim.
  const leftRun = await trajectory(page, "phone-tab-nav", "nav.sidebar", 420);
  judgeSlide("left drawer opening", leftRun, "x", "w");
  judgeRide(
    "left drawer opening",
    leftRun,
    (s) => s.x + s.w,
    (s) => s.hx,
  );
  check(
    (await onBody(page, "phone-left-open")) && (await expanded(page, "phone-tab-nav")) === "true",
    "the nav tab opens the drawer and says so",
  );
  await settle(page);
  check(
    (await page.$eval("#phone-tab-panels", (e) => getComputedStyle(e).opacity)) === "0" &&
      (await page.$eval("#phone-tab-tickets", (e) => getComputedStyle(e).opacity)) === "0",
    "with the left drawer open the panels and tickets tabs do not show",
  );
  await shot(page, "left-open");
  const leftClose = await trajectory(page, "phone-tab-nav", "nav.sidebar", 420);
  check(
    !(await onBody(page, "phone-left-open")) && near(leftClose.at(-1).hx, 0),
    "the nav tab closes the drawer and comes back to the edge",
    `tab x ${leftClose.at(-1).hx}`,
  );
  await settle(page);

  // 3. the panels tab opens the right drawer and rides its rim.
  const rightRun = await trajectory(page, "phone-tab-panels", ".right-panels", 420);
  judgeSlide("right drawer opening", rightRun, "x", "w");
  judgeRide(
    "right drawer opening",
    rightRun,
    (s) => s.x,
    (s) => s.hx + 18,
  );
  await settle(page);
  const others = await page.evaluate(() =>
    ["phone-tab-nav", "phone-tab-exec", "phone-tab-tickets"].map(
      (id) => getComputedStyle(document.getElementById(id)).opacity,
    ),
  );
  check(
    others.every((o) => o === "0"),
    "with the right drawer open only its own tab shows",
    others.join(","),
  );
  const rightTop = await page.evaluate(() => ({
    models: document.getElementById("models-panel")?.getBoundingClientRect().top ?? null,
    railInside: !!document.querySelector(".right-panels #tickets-rail"),
  }));
  check(
    rightTop.models !== null && rightTop.models < PH && !rightTop.railInside,
    "the panels drawer starts with Projects and Models; the tickets are not in it",
    JSON.stringify(rightTop),
  );
  await shot(page, "right-open");
  await trajectory(page, "phone-tab-panels", ".right-panels", 420);
  await settle(page);

  // 3b. the tickets tab opens the tickets drawer at full height and rides its rim.
  const ticketsRun = await trajectory(page, "phone-tab-tickets", "#tickets-rail", 420);
  judgeSlide("tickets drawer opening", ticketsRun, "x", "w");
  judgeRide(
    "tickets drawer opening",
    ticketsRun,
    (s) => s.x,
    (s) => s.hx + 18,
  );
  await settle(page);
  const tk = await page.evaluate((ph) => {
    const rail = document.getElementById("tickets-rail").getBoundingClientRect();
    const head = document.querySelector("#tickets-rail .tk-head-slot").getBoundingClientRect();
    const cards = [...document.querySelectorAll("#tickets-rail [data-tk-tab]")].filter((c) => {
      const r = c.getBoundingClientRect();
      return r.height > 0 && r.top >= 0 && r.bottom <= ph;
    }).length;
    const rp = document.querySelector(".right-panels").getBoundingClientRect();
    return {
      open: document.body.classList.contains("phone-tickets-open"),
      top: Math.round(rail.top),
      h: Math.round(rail.height),
      left: Math.round(rail.left),
      headH: Math.round(head.height),
      cards,
      panelsLeft: Math.round(rp.left),
      others: ["phone-tab-nav", "phone-tab-exec", "phone-tab-panels"].map(
        (id) => getComputedStyle(document.getElementById(id)).opacity,
      ),
    };
  }, PH);
  check(
    tk.open && near(tk.top, 0) && near(tk.h, PH) && tk.left < PW,
    "the tickets tab opens the tickets drawer at full height",
    JSON.stringify(tk),
  );
  check(
    tk.headH > 0 && tk.cards >= 3,
    "the tickets drawer shows its head and the area's cards",
    `head ${tk.headH}px, ${tk.cards} cards`,
  );
  check(
    tk.others.every((o) => o === "0") && tk.panelsLeft >= PW - 1,
    "with the tickets drawer open only its own tab shows, and the panels drawer is not on screen",
    `${tk.others.join(",")}, panels at x ${tk.panelsLeft}`,
  );
  await shot(page, "tickets-open");
  check((await back(page)) === true, "Back closes the tickets drawer");
  await settle(page);

  // 4. the right drawer keeps its slide while the desktop side panel is marked closed (it lost it before).
  await page.evaluate(() => document.getElementById("app").classList.add("right-collapsed"));
  const collapsedRun = await trajectory(page, "phone-tab-panels", ".right-panels", 420);
  judgeSlide("right drawer opening with the side panel marked closed", collapsedRun, "x", "w");
  await settle(page);
  await back(page);
  await page.evaluate(() => document.getElementById("app").classList.remove("right-collapsed"));
  await settle(page);

  // 5. exec slides in from the left under the header; its tab ends on the right edge.
  const execRun = await trajectory(page, "phone-tab-exec", ".exec-panel", 400);
  judgeSlide("exec panel opening", execRun, "x", "w");
  const execEnd = execRun.at(-1);
  check(
    execEnd.x === 0 &&
      execEnd.w === PW &&
      execEnd.vis === "visible" &&
      near(execEnd.y, header.bottom),
    "exec panel: full width under the header",
    JSON.stringify(execEnd),
  );
  check(near(execEnd.hx, PW - 18), "the exec tab ends inside the right edge", `x ${execEnd.hx}`);
  check(
    (await appHas(page, "exec-mode")) && (await expanded(page, "phone-tab-exec")) === "true",
    "the exec tab sets exec mode, #rim-exec's own state",
  );
  const execOpenTab = await rect(page, "#phone-tab-exec");
  const execOpenMid = (execOpenTab.top + execOpenTab.bottom) / 2;
  check(
    (await hit(page, PW - 40, execOpenMid)) === "phone-tab-exec" &&
      (await hit(page, PW - 40, execMid)) === "phone-tab-panels" &&
      (await hit(page, PW - 40, navMid)) === "phone-tab-tickets" &&
      execOpenTab.top - panels.bottom >= 40 &&
      execOpenTab.bottom < composer.top,
    "with exec open, its tab, the panels tab and the tickets tab all answer on the right edge",
    `exec tab ${Math.round(execOpenTab.top)}-${Math.round(execOpenTab.bottom)}, composer ${composer.top}`,
  );
  await settle(page);
  await shot(page, "exec-open");
  check((await back(page)) === true, "Back closes exec mode");
  await settle(page);
  check(
    !(await appHas(page, "exec-mode")) &&
      near((await rect(page, "#phone-tab-exec")).left, 0) &&
      (await page.isVisible("#chat-textarea")),
    "after Back the chat is back and the exec tab at the left edge",
  );

  // 6. Back closes a drawer, and says nothing was open after.
  await page.click("#phone-tab-panels");
  await settle(page);
  check(
    (await back(page)) === true &&
      !(await onBody(page, "phone-right-open")) &&
      (await back(page)) === false,
    "Back closes the right drawer, then has nothing to close",
  );

  // 7. a swipe from the left edge carries the tab under the finger.
  const swipe = await page.evaluate(async () => {
    const send = (type, x) =>
      document.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 7,
          pointerType: "touch",
          clientX: x,
          clientY: 300,
          bubbles: true,
        }),
      );
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    send("pointerdown", 4);
    await frame();
    send("pointermove", 30);
    await frame();
    send("pointermove", 120);
    await frame();
    const tab = document.getElementById("phone-tab-nav").getBoundingClientRect();
    const drawer = document.querySelector("nav.sidebar").getBoundingClientRect();
    const during = { tab: Math.round(tab.left), rim: Math.round(drawer.right) };
    send("pointermove", 200);
    await frame();
    send("pointerup", 200);
    return { during, open: document.body.classList.contains("phone-left-open") };
  });
  check(
    swipe.during.tab > 0 &&
      Math.abs(swipe.during.tab - Math.max(0, swipe.during.rim)) <= 1 &&
      swipe.open,
    "a swipe still opens the drawer, the tab on its rim under the finger",
    JSON.stringify(swipe),
  );
  await settle(page);
  await back(page);
  await settle(page);

  // 8. on another page the tabs stay; the exec tab brings the chat back with exec mode on.
  await page.click("#phone-tab-nav");
  await settle(page);
  await page.click('.nav-btn[data-tab="recipes"]');
  await page.waitForTimeout(400);
  check(
    (await shownTabs(page)).length === 4 && !(await onBody(page, "phone-left-open")),
    "on another page the four tabs stay",
    (await shownTabs(page)).join(","),
  );
  await page.click("#phone-tab-exec");
  await settle(page);
  check(
    (await appHas(page, "exec-mode")) &&
      (await page.evaluate(() => !document.querySelector(".alt-view.alt-active"))),
    "from another page the exec tab opens exec mode on the chat",
  );
  await page.click("#phone-tab-exec");
  await settle(page);

  // 9. the keyboard: the focused composer alone keeps the tabs; a shorter screen with it hides them.
  await page.focus("#chat-textarea");
  await page.waitForTimeout(100);
  check((await shownTabs(page)).length === 4, "the composer focused, no keyboard: the tabs stay");
  await page.setViewportSize({ width: PW, height: 520 });
  await page.waitForTimeout(300);
  check(
    (await onBody(page, "phone-keyboard")) && (await shownTabs(page)).length === 0,
    "keyboard up: the tabs hide",
  );
  await page.evaluate(() => document.activeElement.blur());
  await page.setViewportSize({ width: PW, height: PH });
  await page.waitForTimeout(300);
  check((await shownTabs(page)).length === 4, "keyboard down: the tabs are back");
  await ctx.close();

  // At 411 CSS pixels, keep the same caret through both reflows with the keyboard up.
  {
    const { ctx: c, page: p } = await phoneAt(
      { width: 411, height: 922 },
      { hasTouch: true, isMobile: true },
      (context) => phoneDesk(context, "tab-main"),
    );
    await p.focus("#chat-textarea");
    await p.setViewportSize({ width: 411, height: 520 });
    await settle(p);
    const result = await p.$eval("#chat-textarea", (ta) => {
      const buttons = ["rec-btn", "queue-btn", "action-btn"].map((id) =>
        document.getElementById(id),
      );
      const narrow = ta.clientWidth;
      const changes = [];
      let column = false;
      let stable = true;
      const text = "Keep the doors clear for the next delivery. ".repeat(5);
      const edit = (length) => {
        ta.value = text.slice(0, length);
        ta.dispatchEvent(new Event("input"));
        const [mic, queue, send] = buttons.map((b) => b.getBoundingClientRect());
        const stacked = mic.top < queue.top && queue.top < send.top;
        stable &&= [mic, queue, send].every((r) => r.height === 44);
        stable &&=
          document.activeElement === ta &&
          ta.selectionStart === length &&
          ta.selectionEnd === length;
        stable &&= !stacked || (mic.right === send.right && ta.clientWidth > narrow);
        if (column !== stacked) changes.push(length);
        column = stacked;
      };
      for (let n = 1; n <= text.length; n++) edit(n);
      const up = changes.length;
      for (let n = text.length - 1; n >= 0; n--) edit(n);
      return { stable, up, changes, column };
    });
    check(
      result.stable &&
        result.up === 1 &&
        result.changes.length === 2 &&
        result.changes[1] > 0 &&
        result.changes[1] < result.changes[0] - 1 &&
        !result.column &&
        (await onBody(p, "phone-keyboard")),
      "composer: fixed touch targets, one switch each way with a lower return threshold",
      JSON.stringify(result),
    );
    await c.close();
  }

  // 9b. touch: an edge drag opens the panel of its half of the screen; taps inside the tickets drawer.
  {
    const { ctx: tctx, page: tpage } = await phoneAt(
      { width: PW, height: PH },
      { hasTouch: true },
      phoneDesk,
    );
    const drag = (stage, x0, y, xs) =>
      tpage.evaluate(
        async ([st, sx, sy, moves]) => {
          const send = (type, x) =>
            document.dispatchEvent(
              new PointerEvent(type, {
                pointerId: 9,
                pointerType: "touch",
                clientX: x,
                clientY: sy,
                bubbles: true,
              }),
            );
          const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
          if (st === "down") {
            send("pointerdown", sx);
            await frame();
            for (const x of moves) {
              send("pointermove", x);
              await frame();
            }
          } else {
            send("pointerup", moves.at(-1));
            await frame();
          }
        },
        [stage, x0, y, xs],
      );
    const state = () =>
      tpage.evaluate(() => ({
        tickets: document.body.classList.contains("phone-tickets-open"),
        panels: document.body.classList.contains("phone-right-open"),
        nav: document.body.classList.contains("phone-left-open"),
        exec: document.getElementById("app").classList.contains("exec-mode"),
      }));
    for (const [name, x0, frac, xs, want] of [
      ["tickets", PW - 4, 0.25, [PW - 30, PW - 120, PW - 250], "tickets"],
      ["panels", PW - 4, 0.75, [PW - 30, PW - 120, PW - 250], "panels"],
      ["nav", 4, 0.25, [30, 120, 200], "nav"],
      ["exec", 4, 0.75, [30, 120, 250], "exec"],
    ]) {
      const y = Math.round(PH * frac);
      await drag("down", x0, y, xs);
      await shot(tpage, `swipe-${name}`);
      await drag("up", x0, y, xs);
      await settle(tpage);
      const st = await state();
      const others = Object.entries(st).filter(([k, v]) => k !== want && v);
      check(
        st[want] && others.length === 0,
        `a ${x0 < PW / 2 ? "left" : "right"}-edge drag at ${frac * 100} % of the height opens ${want}`,
        JSON.stringify(st),
      );
      await back(tpage);
      await settle(tpage);
    }
    // Every open chat is a row of the phone's dropdown (with the area tabs on, the bar shows areas, not chats).
    const tabCount = async () => {
      await tpage.click("#phone-chat-btn");
      await settle(tpage);
      const n = await tpage.$$eval("#phone-sheet [data-phone-tab]", (rows) => rows.length);
      await back(tpage);
      await settle(tpage);
      return n;
    };
    const openTickets = async () => {
      await tpage.tap("#phone-tab-tickets");
      await settle(tpage);
    };
    // "+": one tap, one new chat, shown (the drawer gets out of the way)
    const before = await tabCount();
    await openTickets();
    await tpage.tap("#tickets-rail [data-tk-new]");
    await tpage.waitForTimeout(800);
    const afterAdd = await tabCount();
    check(
      !(await onBody(tpage, "phone-tickets-open")) && afterAdd === before + 1,
      "a tap on + closes the tickets drawer and adds exactly one tab",
      `${before} → ${afterAdd} tabs`,
    );
    // a card: the drawer closes and that chat is on screen
    await openTickets();
    await tpage.tap('#tickets-rail [data-tk-tab="tab-w1"] .tk-title');
    await settle(tpage);
    const title = await tpage.$eval("#phone-chat-btn .phone-chat-title", (e) => e.textContent);
    check(
      !(await onBody(tpage, "phone-tickets-open")) && /Supplier offer/.test(title ?? ""),
      "a tap on a card closes the tickets drawer and shows that chat",
      `header: ${title}`,
    );
    // a card's Rename: the drawer stays open, the field is on the card
    await openTickets();
    await tpage.tap('#tickets-rail [data-tk-tab="tab-w2"] [data-tk-rename]');
    await settle(tpage);
    check(
      (await onBody(tpage, "phone-tickets-open")) &&
        (await tpage.$("#tickets-rail .tk-rename")) !== null,
      "a tap on a card's Rename leaves the tickets drawer open",
    );
    await tpage.keyboard.press("Escape");
    await back(tpage);
    await tctx.close();
  }

  // 10. reduced motion: the drawer and its tab jump.
  {
    const { ctx: rctx, page: rpage } = await phoneAt(
      { width: PW, height: PH },
      { reducedMotion: "reduce" },
    );
    const run = await trajectory(rpage, "phone-tab-nav", "nav.sidebar", 120);
    const first = run.find((x) => x.t > 0) ?? run[0];
    check(
      near(first.hx, first.x + first.w) && first.x >= 0,
      "reduced motion: the drawer and its tab are open on the first frame",
      `first frame ${first.t}ms drawer ${first.x}+${first.w}, tab ${first.hx}`,
    );
    await rctx.close();
  }

  // 11. the looks: a dark one and a light one draw the tabs in the panels' frame colour.
  for (const [name, theme] of [
    ["dark-look", "night"],
    ["linen-look", "linen"],
  ]) {
    const { ctx: lctx, page: lpage } = await phoneAt({ width: PW, height: PH }, {}, (c) =>
      c.addInitScript(
        (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
        theme,
      ),
    );
    const look = await lpage.evaluate(() => {
      const s = getComputedStyle(document.getElementById("phone-tab-nav"));
      return {
        themed: document.body.classList.contains("look-themed"),
        bg: s.backgroundColor,
        img: s.backgroundImage,
        color: s.color,
      };
    });
    check(
      look.themed && look.img === "none",
      `${theme}: the tabs take the look's frame colour, not the wood`,
      JSON.stringify(look),
    );
    await shot(lpage, name);
    // the right drawer open, so a tab on a rim shows in the look too
    await lpage.click("#phone-tab-panels");
    await settle(lpage);
    await shot(lpage, `${name}-right`);
    await lctx.close();
  }

  // 12. a small phone: nothing overlaps.
  {
    const SW = 360;
    const SH = 780;
    const { ctx: sctx, page: spage } = await phoneAt({ width: SW, height: SH }, {}, phoneDesk);
    const n = await rect(spage, "#phone-tab-nav");
    const p2 = await rect(spage, "#phone-tab-panels");
    const e2 = await rect(spage, "#phone-tab-exec");
    const t2 = await rect(spage, "#phone-tab-tickets");
    const h2 = await rect(spage, "#phone-header");
    const c2 = await rect(spage, ".chat-input");
    check(
      (await shownTabs(spage)).length === 4 &&
        n.top > h2.bottom &&
        t2.top > h2.bottom &&
        e2.bottom < c2.top &&
        p2.bottom < c2.top &&
        e2.top - n.bottom >= 40 &&
        p2.top - t2.bottom >= 40 &&
        near(t2.right, SW) &&
        near(t2.top, n.top) &&
        near(p2.right, SW) &&
        near(p2.top, e2.top),
      "360x780: the four tabs clear of the header and composer, a thumb's gap apart",
      `header ${h2.bottom}, nav/tickets ${n.top}-${n.bottom}, exec/panels ${e2.top}-${e2.bottom}, composer ${c2.top}`,
    );
    await shot(spage, "small");
    await sctx.close();
  }

  // 13. the desktop is unchanged: its three handles, no phone tab.
  {
    const { ctx: dctx, page: dpage } = await openPage();
    check(
      (await dpage.$$eval(
        "#app > .rim-handle",
        (n) => n.filter((h) => h.getBoundingClientRect().width > 0).length,
      )) === 3 && (await shownTabs(dpage)).length === 0,
      "desktop: its three handles show, no phone tab",
    );
    await shot(dpage, "desktop");
    await dctx.close();
  }
}

// Lane "areas" (mega-chat phase 2, 2026-12-05): the area tabs, the chat head and the phone's grouped dropdown, with
// neutral example chats. The lane serves its own desk file (/api/ui-state, with tinker-prod-ui's newer-book rule) and
// rewrites the mock's sessions.list so chats can think and wait to be read. Writes areas-off, areas-default,
// areas-head, areas-menu, areas-move, areas-move-list, areas-night, areas-linen, areas-adopt-before/after, areas-phone,
// areas-narrow, areas-review-click and areas-empty-click PNGs, and checks the top bar, line two, the clicks, the menus,
// the switch, the adoption of a newer book written into the file, and reduced motion.
if (LANE === "areas") {
  const NOW = Date.now();
  const MAIN_KEY = "agent:main:tinker:jevchip1";
  const k = (id) => `agent:main:tinker:${id}`;
  // [tab id, session, title, area, state]: state "run:<model>" thinks, "new" has a result not read yet.
  const CHATS = [
    ["tab-main", MAIN_KEY, "🏠 Main", "main", ""],
    ["tab-inbox", k("inbox"), "📬 Inbox sorting", "main", ""],
    [
      "tab-w1",
      k("w1"),
      "🧾 Quarterly offer for the north warehouse, second revision with the new prices",
      "work",
      "",
    ],
    ["tab-w2", k("w2"), "📊 Supplier comparison", "work", ""],
    ["tab-w3", k("w3"), "🗓️ Meeting notes", "work", ""],
    ["tab-f1", k("f1"), "🎂 Birthday plan", "family", "new"],
    ["tab-f2", k("f2"), "🏖️ Summer trip", "family", "new"],
    ["tab-k1", k("k1"), "🧪 Test runner", "fork", "run:claude-opus-4-5"],
    ["tab-k2", k("k2"), "📝 Release notes", "fork", "new"],
    ["tab-k3", k("k3"), "🧰 Build fix", "fork", ""],
    ["tab-r1", k("r1"), "📚 Paper notes", "research", "run:gpt-5.4"],
    ["tab-r2", k("r2"), "🔭 Survey of methods", "research", ""],
    ["tab-h1", k("h1"), "🏃 Training plan", "health", ""],
  ];
  const AREAS = [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "work", name: "Work", icon: "🏭" },
    { id: "family", name: "Family", icon: "👪" },
    { id: "fork", name: "This fork", icon: "🍴" },
    { id: "research", name: "Research", icon: "🔬" },
    { id: "garden", name: "Garden", icon: "🌱" },
    { id: "health", name: "Health", icon: "🩺" },
  ];
  const bookOf = (over = {}) => ({
    v: 1,
    at: NOW - 60_000,
    on: true,
    areas: AREAS,
    tabs: Object.fromEntries(CHATS.map(([id, , , area]) => [id, area])),
    chats: Object.fromEntries(CHATS.map(([, key, , area]) => [key, area])),
    ...over,
  });
  const areaBookAt = (raw) => {
    try {
      const b = JSON.parse(raw);
      return b && b.v === 1 && typeof b.at === "number" ? b.at : -1;
    } catch {
      return -1;
    }
  };
  /** One page's desk file: the boot snapshot, then whatever the page posts (the newer area book stays). */
  function deskFile(book) {
    const state = {
      collapsed: {},
      flags: {},
      choices: {
        "areas:book": JSON.stringify(book),
        "areas:last:work": "tab-w1",
        "tab:active": "tab-w1",
        "tab:seen": JSON.stringify(
          Object.fromEntries(CHATS.map(([, key]) => [key, { s: NOW - 2 * 3600_000 }])),
        ),
      },
      tabs: CHATS.map(([id, sessionKey, title]) => ({
        id,
        sessionKey,
        title,
        isAttached: true,
        titleLocked: true,
        titleKind: "auto",
      })),
    };
    return {
      state,
      async attach(ctx) {
        await ctx.route("**/api/ui-state", async (route) => {
          const req = route.request();
          if (req.method() === "POST") {
            const posted = JSON.parse(req.postData() || "{}");
            const before = state.choices["areas:book"];
            Object.assign(state, posted);
            state.choices = { ...posted.choices };
            if (areaBookAt(before) > areaBookAt(state.choices["areas:book"])) {
              state.choices["areas:book"] = before;
            }
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: '{"ok":true}',
            });
          }
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(state),
          });
        });
      },
    };
  }
  const rowsNow = () =>
    CHATS.map(([, key, title, , st]) => ({
      key,
      sessionKey: key,
      label: title,
      title,
      kind: "direct",
      updatedAt: NOW - 60_000,
      model: st.startsWith("run:") ? st.slice(4) : "mock-model",
      ...(st.startsWith("run:")
        ? { run: { live: true }, modelProvider: st.includes("gpt") ? "openai" : "anthropic" }
        : {}),
      ...(st === "new" ? { endedAt: NOW - 30 * 60_000 } : { endedAt: NOW - 3 * 3600_000 }),
    }));
  /** The mock gateway, with sessions.list answered by the rows above and an agent name. */
  async function richSessions(ctx) {
    await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
      const server = ws.connectToServer();
      const methodOf = new Map();
      ws.onMessage((m) => {
        try {
          const f = JSON.parse(String(m));
          if (f.type === "req") methodOf.set(f.id, f.method);
        } catch {
          /* not JSON */
        }
        server.send(m);
      });
      server.onMessage((m) => {
        try {
          const f = JSON.parse(String(m));
          if (f.type === "res" && methodOf.get(f.id) === "sessions.list") {
            const sessions = rowsNow();
            ws.send(
              JSON.stringify({ ...f, ok: true, payload: { sessions, count: sessions.length } }),
            );
            return;
          }
          // The mock names no agent; a name lets the lane see the agent name keep its size.
          if (f.type === "res" && methodOf.get(f.id) === "agent.identity.get") {
            ws.send(
              JSON.stringify({ type: "res", id: f.id, ok: true, payload: { name: "Atlas" } }),
            );
            return;
          }
        } catch {
          /* not JSON */
        }
        ws.send(m);
      });
    });
  }
  async function areaPage(book, options = {}, extra = async () => {}) {
    const desk = deskFile(book);
    const opened = await openPage(options, async (ctx) => {
      await desk.attach(ctx);
      await richSessions(ctx);
      await extra(ctx);
    });
    await opened.page.waitForTimeout(1500);
    return { ...opened, desk };
  }
  const R = (page, sel) =>
    page.$eval(sel, (e) => {
      const r = e.getBoundingClientRect();
      return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
    });
  const overlap = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  const tabsInfo = (page) =>
    page.$$eval("#tab-bar-scroll .area-tab", (els) =>
      els.map((e) => ({
        id: e.dataset.areaId,
        cls: e.className,
        name: e.querySelector(".area-l1 .tab-title")?.textContent,
        line: e.querySelector(".area-l2")?.textContent,
        l2top: e.querySelector(".area-l2")?.getBoundingClientRect().top,
        w: e.getBoundingClientRect().width,
        h: e.getBoundingClientRect().height,
      })),
    );
  const headText = (page) =>
    page.$eval("#chat-head-path", (e) => e.textContent.replace(/\s+/g, ""));
  const topRow = (page) =>
    page.evaluate(
      () => getComputedStyle(document.getElementById("app")).gridTemplateRows.split(" ")[0],
    );
  const nameBox = (page) =>
    page.$eval("#agent-name-banner", (e) => {
      const t = document.getElementById("agent-name-text");
      return {
        hidden: e.hidden,
        t: Math.round(e.getBoundingClientRect().top),
        h: e.getBoundingClientRect().height,
        clipped: t
          ? t.scrollHeight > t.clientHeight + 1 || t.scrollWidth > t.clientWidth + 1
          : null,
        font: t ? getComputedStyle(t).fontSize : null,
      };
    });

  // 1. switched off: the page exactly as before, the book only waiting in the file.
  let offName;
  let offLogo;
  {
    const { ctx, page } = await areaPage(bookOf({ on: false }));
    const n = await page.$$eval("#tab-bar-scroll .area-tab", (e) => e.length);
    const chatTabs = await page.$$eval("#tab-bar-scroll [data-tab-id]", (e) => e.length);
    const onBody = await page.evaluate(() => document.body.classList.contains("areas-on"));
    const headHidden = await page.$eval("#chat-head", (e) => e.hidden);
    offName = await nameBox(page);
    offLogo = await R(page, "#new-session-btn");
    check(
      n === 0 &&
        chatTabs === CHATS.length &&
        !onBody &&
        headHidden &&
        (await topRow(page)) === "82px",
      "off: one tab per chat, no area tab, no chat head, the top bar 82px as before",
      `area tabs ${n}, chat tabs ${chatTabs}, row ${await topRow(page)}`,
    );
    await shot(page, "off");
    await ctx.close();
  }

  // 2. on: seven areas on two lines.
  const { ctx, page, desk } = await areaPage(bookOf());
  {
    const info = await tabsInfo(page);
    const by = Object.fromEntries(info.map((t) => [t.id, t]));
    check(info.length === 7, "on: seven area tabs, Main first", info.map((t) => t.id).join(","));
    check(
      info[0]?.id === "main" &&
        (await page.$$eval("#tab-bar-scroll [data-tab-id]", (e) => e.length)) === 0,
      "on: no chat tab is drawn",
    );
    check(
      by.work?.cls.includes("tab-active") &&
        info.filter((t) => t.cls.includes("tab-active")).length === 1,
      "the area of the chat on screen is the one active tab",
      by.work?.cls,
    );
    check(
      by.family?.line === "2 to review" && by.family.cls.includes("area-review"),
      "Family: 2 to review",
      by.family?.line,
    );
    check(
      by.research?.line === "1 thinking" && by.research.cls.includes("tab-thinking"),
      "Research: 1 thinking, with the sweep",
      by.research?.line,
    );
    check(
      by.fork?.line === "1 to review1 thinking" || by.fork?.line === "1 to review 1 thinking",
      "This fork: both, side by side",
      by.fork?.line,
    );
    check(by.garden?.line === "empty", "Garden: empty", by.garden?.line);
    check(
      by.work?.line === "4 chats" && by.main?.line === "2 chats" && by.health?.line === "1 chat",
      "quiet areas count their chats (Work's mega-chat, made as the page loads with Work on screen, is one, §5.8BI)",
      `${by.work?.line} | ${by.main?.line} | ${by.health?.line}`,
    );
    const tops = info.map((t) => Math.round(t.l2top));
    check(
      Math.max(...tops) - Math.min(...tops) <= 1,
      "line two sits on one line across the tabs",
      tops.join(","),
    );
    check(
      info.every((t) => t.h >= 44 && t.h <= 50) && info.every((t) => t.w >= 119),
      "each tab about 48px high and at least 120px wide",
      info.map((t) => `${Math.round(t.w)}x${Math.round(t.h)}`).join(" "),
    );
    check(
      (await topRow(page)) === "98px",
      "the top bar grew 16px for line two",
      await topRow(page),
    );
    const name = await nameBox(page);
    // Measured against the page with the switch off: the name's glyphs already overhang their box there.
    check(
      !offName.hidden &&
        !name.hidden &&
        name.clipped === offName.clipped &&
        name.font === offName.font &&
        name.t === offName.t &&
        Math.abs(name.h - offName.h) <= 1,
      "the agent name keeps its size and place",
      JSON.stringify({ on: name, off: offName }),
    );
    const logo = await R(page, "#new-session-btn");
    check(
      Math.abs(logo.w - offLogo.w) <= 1 && Math.abs(logo.h - offLogo.h) <= 1,
      "the logo is not scaled",
      `${logo.w}x${logo.h} vs ${offLogo.w}x${offLogo.h}`,
    );
    const bar = await R(page, "#tab-bar-scroll");
    const guard = await R(page, "#amy-dot-host").catch(() => null);
    check(
      !overlap(bar, logo),
      "the tabs do not run under the logo",
      `bar ${bar.l}-${bar.r}, logo ${logo.l}-${logo.r}`,
    );
    check(
      !guard || guard.w === 0 || !overlap(bar, guard),
      "the tabs do not cover the guard dot",
      JSON.stringify(guard),
    );
    const head = await R(page, "#chat-head");
    const tabBottom = (await R(page, "#tab-bar")).b;
    check(
      head.h >= 34 && head.t >= tabBottom - 2,
      "the chat head sits under the tab bar",
      `head ${head.t}+${head.h}, bar bottom ${tabBottom}`,
    );
    check(
      (await headText(page)).startsWith("‹Work🧾Quarterlyoffer"),
      "the head names the area (its way back to the mega-chat, §5.8BI), then the chat",
      await headText(page),
    );
    check(
      await page.$eval("#chat-head-mid", (e) => e.parentElement?.id === "chat-head"),
      "the head keeps a named empty slot for a helper strip",
    );
    check(
      (await page.getAttribute("#tab-add", "data-hint")) === "New chat in Work",
      "+ says where the chat will open",
      await page.getAttribute("#tab-add", "data-hint"),
    );
    const hint = await page.getAttribute('[data-area-id="fork"]', "data-hint");
    check(
      hint === "This fork: 3 chats. To review: Release notes. Thinking: Test runner.",
      "the hover names the chats",
      hint,
    );
    await shot(page, "default");
    await page.screenshot({
      path: join(OUT, "areas-head.png"),
      clip: { x: 0, y: 0, width: 1180, height: 150 },
    });
    const anim = await page.$eval(
      '[data-area-id="research"] .area-dot',
      (e) => getComputedStyle(e).animationName,
    );
    check(anim === "area-breathe", "the thinking dot breathes", anim);
  }

  // 3. "to review" opens a chat waiting in that area; an empty area opens a new chat in it; the area remembers its chat.
  {
    await page.click('[data-area-id="family"] [data-area-review]');
    await settle(page);
    check(
      /^‹Family(🎂Birthdayplan|🏖️Summertrip)/.test(await headText(page)),
      "a click on '2 to review' opens a chat with a result in Family",
      await headText(page),
    );
    await shot(page, "review-click");
    await page.click('[data-area-id="garden"]');
    await settle(page);
    const garden = (await tabsInfo(page)).find((t) => t.id === "garden");
    check(
      garden?.line === "1 chat" &&
        garden.cls.includes("tab-active") &&
        (await headText(page)).startsWith("🌱Gardenmega-chat"),
      "an empty area opens a new chat in it: its mega-chat (§5.8BI)",
      `${garden?.line} | ${await headText(page)}`,
    );
    check(
      (await page.getAttribute("#tab-add", "data-hint")) === "New chat in Garden",
      "+ follows the area on screen",
    );
    await shot(page, "empty-click");
    await page.click('[data-area-id="work"]');
    await settle(page);
    check(
      (await headText(page)).startsWith("🏭Workmega-chat"),
      "Work opens its mega-chat; the chat last used there no longer decides (§5.8BI)",
      await headText(page),
    );
  }

  // 4. the menus: the area's right-click menu; the chat menu with Move to area; Main's short menu.
  {
    const fork = await R(page, '[data-area-id="fork"]');
    await page.mouse.click(fork.l + 30, fork.t + 14, { button: "right" });
    await settle(page);
    const items = await page.$$eval(".exec-context-menu [data-area-action]", (b) =>
      b.map((x) => x.dataset.areaAction),
    );
    check(
      items.join(",") === "new-chat,rename,new-area,left,right,delete",
      "an area's menu: new chat, rename, new area, left, right, delete",
      items.join(","),
    );
    await shot(page, "menu");
    await page.keyboard.press("Escape");
    const main = await R(page, '[data-area-id="main"]');
    await page.mouse.click(main.l + 30, main.t + 14, { button: "right" });
    await settle(page);
    const mainItems = await page.$$eval(".exec-context-menu [data-area-action]", (b) =>
      b.map((x) => x.dataset.areaAction),
    );
    check(
      mainItems.join(",") === "new-chat,new-area",
      "Main's menu: only new chat and new area",
      mainItems.join(","),
    );
    await page.keyboard.press("Escape");

    // A ticket's menu (the mega-chat's has no Move to area, §5.8BI): the quarterly offer, opened from its card.
    await page.click('#tickets-rail [data-tk-tab="tab-w1"]');
    await settle(page);
    await page.click('#chat-head [data-head-act="menu"]');
    await settle(page);
    const chatItems = await page.$$eval(".exec-context-menu .exec-context-item", (b) =>
      b.map((x) => x.textContent.trim()),
    );
    check(
      chatItems.some((t) => t.startsWith("🗂️ Move to area")),
      "the chat menu offers Move to area",
      chatItems.join(" | "),
    );
    await shot(page, "move");
    await page.click('.exec-context-menu [data-tab-action="move-area"]');
    await settle(page);
    const list = await page.$$eval(".exec-context-menu .exec-context-item", (b) =>
      b.map((x) => `${x.disabled ? "x" : ""}${x.textContent.trim()}`),
    );
    check(
      list.length === 7 && list[1] === "x✓ 🏭 Work",
      "Move to area lists every area, its own marked and not pressable",
      list.join(" | "),
    );
    await shot(page, "move-list");
    await page.click('.exec-context-menu [data-move-area="health"]');
    await settle(page);
    const health = (await tabsInfo(page)).find((t) => t.id === "health");
    check(
      (await headText(page)).startsWith("‹Health🧾Quarterly") &&
        health?.line === "2 chats" &&
        health.cls.includes("tab-active"),
      "the chat moves to Health and stays on screen",
      `${await headText(page)} | ${health?.line}`,
    );
    // Back where it was, for the shots that follow.
    await page.click('#chat-head [data-head-act="menu"]');
    await page.click('.exec-context-menu [data-tab-action="move-area"]');
    await page.click('.exec-context-menu [data-move-area="work"]');
    await settle(page);
  }

  // 5. a newer book written into the file from outside is taken at the next re-read, with no reload.
  {
    await page.waitForTimeout(800); // the page's own mirror of the moves has landed
    await shot(page, "adopt-before");
    const now = JSON.parse(desk.state.choices["areas:book"]);
    const newer = {
      ...now,
      at: now.at + 60_000,
      areas: [
        ...now.areas.map((a) => (a.id === "fork" ? { ...a, name: "Workshop", icon: "🛠️" } : a)),
        { id: "travel", name: "Travel", icon: "✈️" },
      ],
      tabs: { ...now.tabs, "tab-h1": "travel" },
      chats: { ...now.chats, [k("h1")]: "travel" },
    };
    desk.state.choices["areas:book"] = JSON.stringify(newer);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(1500);
    const info = await tabsInfo(page);
    check(
      info.length === 8 &&
        info.find((t) => t.id === "fork")?.name === "Workshop" &&
        info.find((t) => t.id === "travel")?.line === "1 chat" &&
        info.find((t) => t.id === "health")?.line === "empty",
      "a newer book in the file is adopted at the next re-read, no reload",
      info.map((t) => `${t.name}:${t.line}`).join(" | "),
    );
    await shot(page, "adopt-after");
    // An older book written now is not taken.
    desk.state.choices["areas:book"] = JSON.stringify({
      ...newer,
      at: newer.at - 120_000,
      areas: AREAS,
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(1500);
    check((await tabsInfo(page)).length === 8, "an older book in the file is not taken");
  }

  // 6. the Area tabs switch of the settings card turns it off and on again.
  {
    await page.click("#nav-settings");
    await settle(page);
    const sw = await page.$("#settings-areas");
    check(
      !!sw && (await sw.getAttribute("aria-checked")) === "true",
      "the settings card has an Area tabs switch, on",
    );
    await sw?.click();
    await settle(page);
    const off = await page.$$eval("#tab-bar-scroll [data-tab-id]", (e) => e.length);
    check(
      off > 0 &&
        (await topRow(page)) === "82px" &&
        (await page.$eval("#chat-head", (e) => e.hidden)),
      "off from the card: chat tabs back, top bar 82px, no head",
      `${off} tabs, ${await topRow(page)}`,
    );
    await (await page.$("#settings-areas"))?.click();
    await settle(page);
    check(
      (await tabsInfo(page)).length === 8 && (await topRow(page)) === "98px",
      "on again: the areas are back",
    );
    await page.keyboard.press("Escape");
    await page.mouse.click(800, 600);
  }
  await ctx.close();

  // 7. two looks: the new parts take the frame colours as the tabs do.
  for (const [name, theme] of [
    ["night", "night"],
    ["linen", "linen"],
  ]) {
    const { ctx: lctx, page: lpage } = await areaPage(bookOf(), {}, (c) =>
      c.addInitScript(
        (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
        theme,
      ),
    );
    const look = await lpage.evaluate(() => ({
      themed: document.body.classList.contains("look-themed"),
      tab: getComputedStyle(document.querySelector(".area-tab:not(.tab-active)")).backgroundColor,
      quiet: getComputedStyle(document.querySelector(".area-pill--quiet")).color,
      muted: getComputedStyle(document.body).getPropertyValue("--muted").trim(),
    }));
    check(look.themed, `${name}: the look is on`, JSON.stringify(look));
    await shot(lpage, name);
    await lctx.close();
  }

  // 8. reduced motion: no breathing, no sweep.
  {
    const { ctx: rctx, page: rpage } = await areaPage(bookOf(), { reducedMotion: "reduce" });
    const m = await rpage.evaluate(() => ({
      dot: getComputedStyle(document.querySelector('[data-area-id="research"] .area-dot'))
        .animationName,
      tab: getComputedStyle(document.querySelector('[data-area-id="research"]')).animationName,
    }));
    check(
      m.dot === "none" && m.tab === "none",
      "reduced motion: no breathing, no sweep",
      JSON.stringify(m),
    );
    await rctx.close();
  }

  // 9. narrow window: tabs keep their width, the arrows scroll.
  {
    const { ctx: nctx, page: npage } = await areaPage(bookOf(), {
      viewport: { width: 1280, height: 800 },
    });
    const info = await tabsInfo(npage);
    const over = await npage.$eval("#tab-bar", (e) => e.classList.contains("has-overflow"));
    const before = await npage.$eval("#tab-bar-scroll", (e) => e.scrollLeft);
    await npage.click("#tab-nav-right");
    await npage.waitForTimeout(700);
    const after = await npage.$eval("#tab-bar-scroll", (e) => e.scrollLeft);
    check(
      info.every((t) => t.w >= 119) && over && after > before,
      "1280px: tabs stay readable and the arrows scroll",
      `widths ${info.map((t) => Math.round(t.w)).join(",")}, scroll ${before}→${after}`,
    );
    await npage.click("#tab-nav-left");
    await npage.waitForTimeout(700);
    await shot(npage, "narrow");
    await nctx.close();
  }

  // 10. the phone: the dropdown groups the chats under their areas; no chat head.
  {
    const { ctx: pctx, page: ppage } = await areaPage(bookOf(), {
      viewport: { width: 412, height: 900 },
    });
    await ppage.click("#phone-chat-btn");
    await settle(ppage);
    const heads = await ppage.$$eval("#phone-sheet .phone-sheet-area", (e) =>
      e.map((x) => x.textContent),
    );
    check(
      heads.join(",") === "🏠Main,🏭Work,👪Family,🍴This fork,🔬Research,🩺Health",
      "phone: the chats under their areas, in area order, Garden (empty) left out",
      heads.join(","),
    );
    // The chat on screen is a ticket (the quarterly offer): one line with the way back to Work (§5.8BI); a mega-chat
    // has no head on the phone, as before.
    const phoneHead = await ppage.$eval("#chat-head", (e) => ({
      shown: getComputedStyle(e).display !== "none",
      h: Math.round(e.getBoundingClientRect().height),
      back: e.querySelector(".chat-head-back")?.textContent.replace(/\s+/g, " ").trim() ?? null,
    }));
    check(
      phoneHead.shown && phoneHead.h === 40 && phoneHead.back === "‹ Work",
      "phone: a ticket's head is one 40 px line with ‹ Work (§5.8BI; before, no head)",
      JSON.stringify(phoneHead),
    );
    await shot(ppage, "phone");
    await pctx.close();
  }
}

// Lane "panel" (mega-chat phase 2, 2026-12-05): the Projects panel by area, the slave rows of a chained pair, the slave
// strip in the chat head, Watch, the chooser of the area's chats, and the phone. Neutral example chats; the lane serves
// its own desk file (with the newer-book rule) and answers sessions.list, the slave's chat.history and chat.abort
// itself. Writes panel-areas, panel-off, panel-pair, panel-menu, panel-strip-master, panel-strip-slave, panel-watch,
// panel-chooser, panel-night, panel-linen, panel-narrow, panel-phone and panel-phone-line PNGs.
if (LANE === "panel") {
  const NOW = Date.now();
  const MAIN_KEY = "agent:main:tinker:jevchip1";
  const k = (id) => `agent:main:tinker:${id}`;
  // [tab id (null: closed), session, title, area, state, minutes since its last change]
  const CHATS = [
    ["tab-main", MAIN_KEY, "🏠 Main", "main", "", 3],
    ["tab-inbox", k("inbox"), "📬 Inbox sorting", "main", "", 40],
    [
      "tab-w1",
      k("w1"),
      "🧾 Quarterly offer for the north warehouse, second revision with the new prices",
      "work",
      "",
      5,
    ],
    ["tab-w2", k("w2"), "📊 Supplier comparison", "work", "new", 30],
    ["tab-w3", k("w3"), "🗓️ Meeting notes", "work", "", 90],
    [null, k("w4"), "📦 Packaging specs", "work", "", 120],
    [null, k("w5"), "🧮 Cost model", "work", "", 1500],
    [null, k("w9"), "🔍 Price check", "work", "", 300],
    ["tab-f1", k("f1"), "🎂 Birthday plan", "family", "new", 25],
    ["tab-f2", k("f2"), "🏖️ Summer trip", "family", "", 200],
    ["tab-k1", k("k1"), "🧪 Test runner", "fork", "", 2],
    ["tab-k2", k("k2"), "📝 Release notes", "fork", "new", 15],
    ["tab-k3", k("k3"), "🧰 Build fix", "fork", "run:claude-opus-4-5", 1],
    [null, k("k4"), "🗂️ Old refactor", "fork", "", 4000],
    ["tab-r1", k("r1"), "📚 Paper notes", "research", "run:gpt-5.4", 4],
    ["tab-r2", k("r2"), "🔭 Survey of methods", "research", "", 60],
    ["tab-h1", k("h1"), "🏃 Training plan", "health", "", 700],
  ];
  const SYSTEM_ROWS = [
    { key: "agent:main:cron:1a2b3c4d-0000-4000-8000-000000000001", label: "Nightly backup" },
    { key: "agent:main:subagent:9f8e7d6c-0000-4000-8000-000000000002", label: "Docs sweep" },
    { key: "agent:main:heartbeat", label: "❤️ Heartbeat" },
  ];
  const AREAS = [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "work", name: "Work", icon: "🏭" },
    { id: "family", name: "Family", icon: "👪" },
    { id: "fork", name: "This fork", icon: "🍴" },
    { id: "research", name: "Research", icon: "🔬" },
    { id: "garden", name: "Garden", icon: "🌱" },
    { id: "health", name: "Health", icon: "🩺" },
  ];
  // Two pairs: Test runner drives Build fix (both open, Build fix thinking); the long offer drives Price check (closed).
  const CHAINS = [
    { master: "tab-k1", slave: "tab-k3", color: 1, masterKey: k("k1"), slaveKey: k("k3") },
    { master: "tab-w1", slave: "tab-w9-closed", color: 3, masterKey: k("w1"), slaveKey: k("w9") },
  ];
  const SLAVE_KEY = k("k3");
  const T = (s) => NOW - s * 1000;
  const SLAVE_HISTORY = [
    {
      role: "user",
      content: [{ type: "text", text: "Check the release checklist." }],
      timestamp: T(900),
      __openclaw: { seq: 1 },
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Checklist done, nothing missing." }],
      timestamp: T(880),
      model: "claude-opus-4-5",
      __openclaw: { seq: 2 },
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "⟦AGENT:Test runner⟧ The arm64 build fails at the link step. Find why and fix it.",
        },
      ],
      timestamp: T(200),
      __openclaw: { seq: 3 },
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading the failing job's log first." },
        {
          type: "tool_use",
          id: "tu1",
          name: "Bash",
          input: {
            command: "gh run view 4411 --log-failed | tail -40",
            description: "Read the failing job's log",
          },
        },
      ],
      timestamp: T(190),
      model: "claude-opus-4-5",
      __openclaw: { seq: 4 },
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu1", content: "ld: symbol not found: zstd_compress" },
      ],
      timestamp: T(185),
      __openclaw: { seq: 5 },
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "The arm64 image lacks the zstd library, so the linker cannot find it. Adding it to the build image.",
        },
        {
          type: "tool_use",
          id: "tu2",
          name: "Edit",
          input: {
            file_path: "ci/Dockerfile.arm64",
            old_string: "apk add build-base",
            new_string: "apk add build-base zstd-dev",
          },
        },
      ],
      timestamp: T(120),
      model: "claude-opus-4-5",
      __openclaw: { seq: 6 },
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu2", content: "The file was updated." }],
      timestamp: T(118),
      __openclaw: { seq: 7 },
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "tu3",
          name: "Bash",
          input: { command: "pnpm test:arm64", description: "Run the arm64 tests" },
        },
      ],
      timestamp: T(60),
      model: "claude-opus-4-5",
      __openclaw: { seq: 8 },
    },
  ];
  const openChats = CHATS.filter(([id]) => id);
  const bookOf = (over = {}) => ({
    v: 1,
    at: NOW - 60_000,
    on: true,
    areas: AREAS,
    tabs: Object.fromEntries(openChats.map(([id, , , area]) => [id, area])),
    chats: Object.fromEntries(CHATS.map(([, key, , area]) => [key, area])),
    ...over,
  });
  const bookAt = (raw) => {
    try {
      const b = JSON.parse(raw);
      return b && b.v === 1 && typeof b.at === "number" ? b.at : -1;
    } catch {
      return -1;
    }
  };
  function deskFile(book, active) {
    const state = {
      collapsed: {},
      flags: {},
      choices: {
        "areas:book": JSON.stringify(book),
        "areas:last:work": "tab-w1",
        "areas:last:family": "tab-f1",
        "tab:active": active,
        "loop:chains": JSON.stringify(CHAINS),
        "tab:seen": JSON.stringify(
          Object.fromEntries(CHATS.map(([, key]) => [key, { s: NOW - 2 * 3600_000 }])),
        ),
      },
      tabs: openChats.map(([id, sessionKey, title]) => ({
        id,
        sessionKey,
        title,
        isAttached: true,
        titleLocked: true,
        titleKind: "auto",
      })),
    };
    return {
      state,
      async attach(ctx) {
        await ctx.route("**/api/ui-state", async (route) => {
          const req = route.request();
          if (req.method() === "POST") {
            const posted = JSON.parse(req.postData() || "{}");
            const before = state.choices["areas:book"];
            Object.assign(state, posted);
            state.choices = { ...posted.choices };
            if (bookAt(before) > bookAt(state.choices["areas:book"])) {
              state.choices["areas:book"] = before;
            }
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: '{"ok":true}',
            });
          }
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(state),
          });
        });
      },
    };
  }
  const live = { slaveRunning: true };
  const asked = [];
  const rowsNow = () => [
    ...CHATS.map(([, key, title, , st, mins]) => {
      const run = st.startsWith("run:") && (key !== SLAVE_KEY || live.slaveRunning);
      return {
        key,
        sessionKey: key,
        label: title,
        title,
        kind: "direct",
        updatedAt: NOW - mins * 60_000,
        totalTokens: 1000 * (mins % 97) + 4200,
        model: st.startsWith("run:") ? st.slice(4) : "mock-model",
        ...(run
          ? { run: { live: true }, modelProvider: st.includes("gpt") ? "openai" : "anthropic" }
          : {}),
        ...(st === "new" ? { endedAt: NOW - 20 * 60_000 } : { endedAt: NOW - 3 * 3600_000 }),
      };
    }),
    ...SYSTEM_ROWS.map((r) => ({
      ...r,
      sessionKey: r.key,
      kind: "direct",
      updatedAt: NOW - 3600_000,
    })),
  ];
  async function gateway(ctx) {
    await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
      const server = ws.connectToServer();
      const methodOf = new Map();
      const paramsOf = new Map();
      ws.onMessage((m) => {
        try {
          const f = JSON.parse(String(m));
          if (f.type === "req") {
            methodOf.set(f.id, f.method);
            paramsOf.set(f.id, f.params);
            asked.push({ method: f.method, params: f.params });
            if (f.method === "chat.abort") {
              live.slaveRunning = false;
              ws.send(
                JSON.stringify({ type: "res", id: f.id, ok: true, payload: { aborted: true } }),
              );
              return;
            }
          }
        } catch {
          /* not JSON */
        }
        server.send(m);
      });
      server.onMessage((m) => {
        try {
          const f = JSON.parse(String(m));
          const method = f.type === "res" ? methodOf.get(f.id) : null;
          if (method === "sessions.list") {
            const sessions = rowsNow();
            ws.send(
              JSON.stringify({ ...f, ok: true, payload: { sessions, count: sessions.length } }),
            );
            return;
          }
          if (
            method === "chat.history" &&
            String(paramsOf.get(f.id)?.sessionKey ?? "").endsWith("tinker:k3")
          ) {
            const limit = Number(paramsOf.get(f.id)?.limit) || 200;
            ws.send(
              JSON.stringify({
                ...f,
                ok: true,
                payload: { sessionKey: SLAVE_KEY, messages: SLAVE_HISTORY.slice(-limit) },
              }),
            );
            return;
          }
          if (method === "agent.identity.get") {
            ws.send(
              JSON.stringify({ type: "res", id: f.id, ok: true, payload: { name: "Atlas" } }),
            );
            return;
          }
        } catch {
          /* not JSON */
        }
        ws.send(m);
      });
    });
  }
  async function panelPage(book, active = "tab-k1", options = {}, extra = async () => {}) {
    live.slaveRunning = true;
    const desk = deskFile(book, active);
    const opened = await openPage(options, async (ctx) => {
      await desk.attach(ctx);
      await gateway(ctx);
      await extra(ctx);
    });
    await opened.page.waitForTimeout(1500);
    return { ...opened, desk };
  }
  const heads = (page) =>
    page.$$eval("#sessions-list .proj-area-head", (els) =>
      els.map((e) => ({
        id: e.dataset.projAreaHead,
        folded: e.classList.contains("proj-folded"),
        active: e.classList.contains("proj-area-active"),
        line: e.querySelector(".proj-area-line")?.textContent,
      })),
    );
  const headTitle = (page) =>
    page.$eval("#sessions-header", (e) => ({
      text: e.textContent.replace(/\s+/g, " ").trim(),
      title: e.title,
    }));
  const stripText = (page) =>
    page.$eval("#chat-head-mid", (e) => e.textContent.replace(/\s+/g, " ").trim());
  const clickFold = async (page, id) => {
    await page.click(`[data-proj-area-head="${id}"] .proj-caret`);
    await page.waitForTimeout(250);
  };

  // 1. switched off: the panel as today, titled Projects.
  {
    const { ctx, page } = await panelPage(bookOf({ on: false }), "tab-w1");
    const h = await headTitle(page);
    const rows = await page.$$eval("#sessions-list .session-row", (e) => e.length);
    const areaHeads = await page.$$eval("#sessions-list .proj-area-head", (e) => e.length);
    const chainLinks = await page.$$eval("#sessions-list .session-chain-link", (e) => e.length);
    check(
      h.text.startsWith("▾ 📋 Projects") && h.title === "Collapse / expand projects",
      "off: the panel is titled Projects",
      JSON.stringify(h),
    );
    check(
      rows > 0 && areaHeads === 0 && chainLinks >= 1,
      "off: today's list (rows, the chain glyph between a pair), no area fold",
      `rows ${rows}, area heads ${areaHeads}, chain links ${chainLinks}`,
    );
    await shot(page, "off");
    await ctx.close();
  }

  // 2. on: the areas, the pairs, the strip, Watch, the chooser, the menus.
  const { ctx, page, desk } = await panelPage(bookOf(), "tab-k1");
  {
    const h = await heads(page);
    check(
      h.map((x) => x.id).join(",") === AREAS.map((a) => a.id).join(","),
      "on: one fold per area, in the book's order",
      h.map((x) => x.id).join(","),
    );
    const byId = Object.fromEntries(h.map((x) => [x.id, x]));
    check(
      byId.garden.folded && !byId.work.folded && !byId.fork.folded && !byId.main.folded,
      "first sight: areas with an open chat unfolded, Garden (none) folded",
      h.map((x) => `${x.id}:${x.folded ? "folded" : "open"}`).join(" "),
    );
    check(
      byId.fork.active && h.filter((x) => x.active).length === 1,
      "the area on screen is marked",
      JSON.stringify(byId.fork),
    );
    check(
      byId.family.line === "2 to review" || byId.family.line?.includes("to review"),
      "an area head carries the area tab's second line",
      `family "${byId.family.line}", research "${byId.research.line}", work "${byId.work.line}"`,
    );
    const count = await page.$eval("#sessions-count", (e) => e.textContent);
    check(
      // §5.8BI: the area on screen (This fork) gets its mega-chat on load, one chat more.
      count === `(${CHATS.length + 1})`,
      "the head counts the person's chats, open and closed (with the mega-chat made on load)",
      count,
    );
    check(
      (await page.$$eval("#sessions-list .session-chain-link", (e) => e.length)) === 0,
      "no chain glyph in area mode",
    );
    const pair = await page.$$eval("#sessions-list .proj-pair", (els) =>
      els.map((p) => ({
        color: p.style.getPropertyValue("--pair-color"),
        rows: [...p.querySelectorAll(".session-row")].map((r) => ({
          key: r.dataset.sessionKey,
          cls: r.className,
          tag: r.querySelector(".proj-slave-tag")?.textContent ?? "",
          note: r.querySelector(".proj-note")?.textContent ?? "",
          bar: getComputedStyle(r, "::before").backgroundColor,
          area: r.closest("[data-proj-area]")?.dataset.projArea,
        })),
      })),
    );
    const fork = pair.find((p) => p.rows[0]?.key === k("k1"));
    const work = pair.find((p) => p.rows[0]?.key === k("w1"));
    check(
      !!fork &&
        fork.rows.length === 2 &&
        fork.rows[1].key === SLAVE_KEY &&
        fork.rows[1].tag === "slave" &&
        fork.rows[0].cls.includes("proj-master") &&
        fork.rows[1].cls.includes("proj-slave") &&
        fork.rows[0].bar === fork.rows[1].bar &&
        fork.rows[0].bar === "rgb(212, 169, 74)",
      "a pair: the slave's row right under its master's, tagged, both edged in the brass of the pair",
      JSON.stringify(fork),
    );
    check(
      !!work &&
        work.rows[1]?.key === k("w9") &&
        work.rows[1].note === "(closed)" &&
        work.rows[0].area === "work",
      "a pair with its slave closed sits with the open master, the slave saying (closed)",
      JSON.stringify(work),
    );
    const closeBtns = await page.$$eval(
      "#sessions-list [data-proj-area] .session-row.session-open",
      (rows) => rows.map((r) => !!r.querySelector(".session-close-btn")),
    );
    check(
      closeBtns.length > 0 && closeBtns.every(Boolean),
      "every open chat's row has the ✕ (close), not the bin",
      `${closeBtns.length} rows`,
    );
    const sys = await page.$eval('[data-group="area-system"]', (e) =>
      e.textContent.replace(/\s+/g, " ").trim(),
    );
    check(
      sys.replace(/\s+/g, "") === "▸System3",
      "one System fold, folded, holding the other groups and the heartbeat",
      sys,
    );
    check(
      (await page.$$eval(
        "#sessions-list .proj-new-area, #sessions-list [data-proj-new-area]",
        (e) => e.length,
      )) === 1,
      "+ New area… after the last area",
    );

    // Two areas unfolded, Work's closed chats unfolded.
    for (const id of ["main", "family", "research", "health"]) {
      await clickFold(page, id);
    }
    await page.click('[data-group="area:work:closed"]');
    await page.waitForTimeout(300);
    const closedKeys = await page.$$eval(
      '[data-proj-area="work"] .proj-closed-body .session-row',
      (rows) => rows.map((r) => r.dataset.sessionKey),
    );
    check(
      closedKeys.join(",") === [k("w4"), k("w5")].join(","),
      "Work's closed chats: newest first, each with the bin",
      closedKeys.join(","),
    );
    const folded = (await heads(page)).filter((x) => !x.folded).map((x) => x.id);
    check(
      folded.join(",") === "work,fork",
      "two areas unfolded after four caret clicks",
      folded.join(","),
    );
    await shot(page, "areas");
    await page.locator("#sessions-panel").screenshot({ path: join(OUT, `${LANE}-pair.png`) });
  }

  // 3. the strip of a master whose slave thinks.
  {
    const t = await stripText(page);
    check(
      t.includes("slave") &&
        t.includes("Build fix") &&
        t.includes("thinking") &&
        t.includes("Watch") &&
        t.includes("Stop") &&
        t.includes("Open") &&
        t.includes("Release"),
      "the master's strip: slave, its title, thinking, Watch · Stop · Open · Release",
      t,
    );
    await page.waitForTimeout(800);
    const last = await page
      .$eval("#chat-head-mid .slave-last", (e) => e.textContent)
      .catch(() => null);
    check(
      last === "The arm64 image lacks the zstd library, so the linker cannot find it. Adding it…",
      "the strip's last line: the first 80 characters of the slave's latest reply",
      String(last),
    );
    const dot = await page
      .$eval("#chat-head-mid .slave-dot--think", (e) => getComputedStyle(e).animationName)
      .catch(() => "none");
    check(dot === "area-breathe", "the thinking dot breathes", dot);
    const titleWhole = await page.$eval(
      ".chat-head-chat .tab-title",
      (e) => e.scrollWidth <= e.clientWidth + 1,
    );
    check(titleWhole, "the chat's title is whole next to the strip");
    await page.screenshot({
      path: join(OUT, `${LANE}-strip-master.png`),
      clip: { x: 0, y: 0, width: 1600, height: 320 },
    });
  }

  // 4. Watch: the slave's present turn, read-only, live.
  {
    await page.click('[data-strip-act="watch"]');
    await page.waitForTimeout(1200);
    const w = await page.evaluate(() => {
      const el = document.getElementById("slave-watch");
      const area = document.querySelector(".chat-area");
      return el
        ? {
            hidden: el.hidden,
            h: el.getBoundingClientRect().height,
            areaH: area.getBoundingClientRect().height,
            tools: el.querySelectorAll(".tool-row").length,
            task: el.querySelector(".job-trail-prompt")?.textContent ?? "",
            live: !!el.querySelector(".job-trail-live"),
            inputs: el.querySelectorAll("textarea, input, [data-strip-act]").length,
            text: el.textContent.slice(0, 400),
          }
        : null;
    });
    check(
      !!w &&
        !w.hidden &&
        w.tools === 3 &&
        w.task.includes("arm64 build fails") &&
        !w.task.includes("release checklist") &&
        !w.task.includes("⟦"),
      "Watch shows the present turn only: its task (no sender mark) and its three tool rows",
      JSON.stringify(w),
    );
    check(!!w && w.live, "Watch shows what the slave does now (the live line)", String(w?.live));
    check(
      !!w && w.h <= w.areaH * 0.4 + 1,
      "Watch takes at most 40 % of the chat",
      `${w?.h} of ${w?.areaH}`,
    );
    check(
      !!w && w.inputs === 0,
      "nothing in Watch can act: no box, no strip button",
      String(w?.inputs),
    );
    const pressed = await page.$eval('[data-strip-act="watch"]', (e) =>
      e.getAttribute("aria-pressed"),
    );
    check(pressed === "true", "Watch is pressed while open", pressed);
    const seen = JSON.parse(desk.state.choices["tab:seen"] || "{}")[SLAVE_KEY];
    await shot(page, "watch");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    check(await page.$eval("#slave-watch", (e) => e.hidden), "Esc closes Watch");
    const seenAfter = JSON.parse(desk.state.choices["tab:seen"] || "{}")[SLAVE_KEY];
    check(
      JSON.stringify(seen) === JSON.stringify(seenAfter),
      "watching marks nothing as read in the slave",
      `${JSON.stringify(seen)} → ${JSON.stringify(seenAfter)}`,
    );
    await page.click('[data-strip-act="watch"]');
    await page.waitForTimeout(500);
    await page.click('[data-strip-act="watch"]');
    await page.waitForTimeout(300);
    check(await page.$eval("#slave-watch", (e) => e.hidden), "a second click on Watch closes it");
  }

  // 5. the chooser of the area's chats.
  {
    await page.click('[data-head-act="pick"]');
    await page.waitForTimeout(300);
    const items = await page.$$eval(".exec-context-menu .exec-context-item", (e) =>
      e.map((x) => x.textContent.replace(/\s+/g, " ").trim()),
    );
    check(
      items.some((x) => x.startsWith("✓") && x.includes("Test runner")) &&
        items.some((x) => x.includes("Release notes")) &&
        items.some((x) => x.startsWith("Closed · 1")) &&
        items.some((x) => x.includes("New chat here")),
      "▾ lists the area's open chats (this one ticked), Closed ▸ and New chat here",
      items.join(" | "),
    );
    await page.screenshot({
      path: join(OUT, `${LANE}-chooser.png`),
      clip: { x: 0, y: 0, width: 1600, height: 460 },
    });
    await page.click(".exec-context-menu [data-choose-closed]");
    await page.waitForTimeout(300);
    const sub = await page.$$eval(".exec-context-menu .exec-context-item", (e) =>
      e.map((x) => x.textContent.trim()),
    );
    check(
      sub.includes("All in Projects…") && sub.some((x) => x.includes("Old refactor")),
      "Closed ▸: the closed chats, then All in Projects…",
      sub.join(" | "),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
  }

  // 6. a row's menu: the chat's own, with Move to area.
  {
    await clickFold(page, "family");
    await page.click(`.session-row[data-session-key="${k("f2")}"]`, { button: "right" });
    await page.waitForTimeout(300);
    const items = await page.$$eval(".exec-context-menu .exec-context-item", (e) =>
      e.map((x) => x.textContent.trim()),
    );
    check(
      items.some((x) => x.includes("Move to area")) && items.some((x) => x.includes("Rename")),
      "right-click on a chat row: the chat's menu with Move to area",
      items.join(" | "),
    );
    await shot(page, "menu");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    await clickFold(page, "family");
  }

  // 7. the slave on screen: slave of · its master · Open master · Release.
  {
    await page.click('[data-strip-act="open"]');
    await page.waitForTimeout(800);
    const t = await stripText(page);
    const active = await page.evaluate(
      () => document.querySelector(".chat-head-chat .tab-title")?.textContent,
    );
    check(
      active === "Build fix" &&
        t.includes("slave of") &&
        t.includes("Test runner") &&
        t.includes("Open master") &&
        t.includes("Release"),
      "on the slave: slave of · Test runner · Open master · Release",
      `${active} | ${t}`,
    );
    await page.screenshot({
      path: join(OUT, `${LANE}-strip-slave.png`),
      clip: { x: 0, y: 0, width: 1600, height: 320 },
    });
    await page.click('[data-strip-act="open-master"]');
    await page.waitForTimeout(800);
  }

  // 8. Stop: the composer's abort for the slave's session, then "stopped".
  {
    await page.click('[data-strip-act="stop"]');
    await page.waitForTimeout(600);
    const aborts = asked.filter((a) => a.method === "chat.abort").map((a) => a.params?.sessionKey);
    check(
      aborts.length >= 1 && aborts.every((x) => String(x).endsWith("tinker:k3")),
      "Stop sends chat.abort for the slave's session, no question",
      aborts.join(","),
    );
    const t = await stripText(page);
    check(
      t.includes("stopped") && !t.includes("Stop"),
      "the strip then says stopped (no Stop button)",
      t,
    );
  }

  // 9. an area's name goes to the area; an open chat's ✕ closes it, never a delete.
  {
    await clickFold(page, "family");
    await page.click('[data-proj-go="family"]');
    await page.waitForTimeout(700);
    // §5.8BI: an area opens on its mega-chat, not on the chat last used there.
    const on = await page.evaluate(() => ({
      mega: !!document.querySelector(".chat-area.mv"),
      path: document.getElementById("chat-head-path")?.textContent.replace(/\s+/g, " ").trim(),
    }));
    check(
      on.mega && (on.path ?? "").replace(/\s+/g, "").startsWith("👪Familymega-chat"),
      "a click on an area's name goes to that area (its mega-chat)",
      JSON.stringify(on),
    );
    await page.hover(`.session-row[data-session-key="${k("f2")}"]`);
    await page.click(`.session-row[data-session-key="${k("f2")}"] .session-close-btn`);
    await page.waitForTimeout(1200);
    const tabs = await page.$$eval(
      ".phone-sheet [data-tab-id], #tab-bar-scroll [data-tab-id]",
      (e) => e.map((x) => x.dataset.tabId),
    );
    const deletes = asked.filter((a) => a.method === "sessions.delete").length;
    const row = await page.$eval(`[data-proj-area="family"]`, (e) => ({
      open: [...e.querySelectorAll(":scope > .session-row")].map((r) => r.dataset.sessionKey),
      closedHead: e.querySelector(".proj-closed-head")?.textContent.replace(/\s+/g, " ").trim(),
    }));
    check(
      !tabs.includes("tab-f2") &&
        !row.open.includes(k("f2")) &&
        deletes === 0 &&
        row.closedHead?.replace(/\s+/g, "") === "▸Closed1",
      "✕ closes the chat (its tab), it goes to Closed, nothing is deleted",
      `deletes ${deletes}, ${JSON.stringify(row)}`,
    );
  }

  // 10. Release: one confirm, then the pair is unlinked and the strip leaves.
  {
    await page.click('[data-proj-go="fork"]');
    await page.waitForTimeout(700);
    // §5.8BI: the area opens on its mega-chat, so the master (Test runner) is opened from its row.
    await page.click(`.session-row[data-session-key="${k("k1")}"]`);
    await page.waitForTimeout(700);
    await page.click('[data-strip-act="release"]');
    await page.waitForTimeout(300);
    const pop = await page
      .$eval(".exec-context-menu", (e) => e.textContent.replace(/\s+/g, " ").trim())
      .catch(() => "");
    check(
      pop.replace(/\s+/g, "") === "Releasethechain?ReleaseCancel",
      "Release asks once, on one line",
      pop,
    );
    await page.click('.exec-context-menu [data-release="yes"]');
    await page.waitForTimeout(700);
    const pairs = await page.$$eval("#sessions-list .proj-pair .session-row", (e) =>
      e.map((x) => x.dataset.sessionKey),
    );
    const t = await stripText(page);
    check(
      !pairs.includes(k("k1")) && !pairs.includes(k("k3")) && t === "",
      "after Release the pair is unlinked (two plain rows) and the strip is gone",
      `${pairs.join(",")} | "${t}"`,
    );
  }
  await ctx.close();

  // 11. the looks.
  for (const theme of ["night", "linen"]) {
    const { ctx: lctx, page: lpage } = await panelPage(bookOf(), "tab-k1", {}, (c) =>
      c.addInitScript(
        (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
        theme,
      ),
    );
    const themed = await lpage.evaluate(() => document.body.classList.contains("look-themed"));
    check(themed, `${theme}: the look is on`);
    await shot(lpage, theme);
    await lctx.close();
  }

  // 12. narrow: the strip gives way, the title stays whole.
  {
    const { ctx: nctx, page: npage } = await panelPage(bookOf(), "tab-k1", {
      viewport: { width: 1280, height: 800 },
    });
    await npage.waitForTimeout(800);
    const n = await npage.evaluate(() => {
      const head = document.getElementById("chat-head");
      const title = document.querySelector(".chat-head-chat .tab-title");
      const last = document.querySelector("#chat-head-mid .slave-last");
      const word = document.querySelector("#chat-head-mid .slave-btn-w");
      return {
        cls: head.className,
        w: head.clientWidth,
        titleWhole: title.scrollWidth <= title.clientWidth + 1,
        lastShown: !!last && getComputedStyle(last).display !== "none",
        wordsShown: !!word && getComputedStyle(word).display !== "none",
      };
    });
    check(
      n.titleWhole && n.cls.includes("chat-head--narrow") && !n.lastShown,
      "narrow chat: the strip drops its last line first, the title stays whole",
      JSON.stringify(n),
    );
    await shot(npage, "narrow");
    await nctx.close();
  }

  // 13. the phone: the right drawer holds the Projects panel; with a chain, one line at the top of the chat.
  {
    const { ctx: pctx, page: ppage } = await panelPage(bookOf(), "tab-k1", {
      viewport: { width: 412, height: 900 },
    });
    const line = await ppage.evaluate(() => {
      const head = document.getElementById("chat-head");
      const vis = (sel) => {
        const e = head.querySelector(sel);
        return !!e && getComputedStyle(e).display !== "none";
      };
      return {
        shown: getComputedStyle(head).display !== "none",
        h: head.getBoundingClientRect().height,
        text: document.getElementById("chat-head-mid").textContent.replace(/\s+/g, " ").trim(),
        watch: vis('[data-strip-act="watch"]'),
        open: vis('[data-strip-act="open"]'),
        stop: vis('[data-strip-act="stop"]'),
      };
    });
    check(
      line.shown && line.open && line.stop && !line.watch && line.text.includes("thinking"),
      "phone: one line with the slave's state, Open and Stop",
      JSON.stringify(line),
    );
    await shot(ppage, "phone-line");
    await ppage.click("#phone-tab-panels");
    await ppage.waitForTimeout(900);
    const head = await headTitle(ppage);
    check(
      head.text.includes("📋 Projects"),
      "phone: the drawer's panel is titled Projects",
      head.text,
    );
    await shot(ppage, "phone");
    await pctx.close();
  }
}

// Lane "rail" (the tickets rail, mega-chat phase 2, 2026-12-05): writes rail-desk (1920x1100), rail-hold,
// rail-open-chat, rail-empty, rail-many, rail-menu, rail-closed, rail-off, rail-night, rail-linen (1600x1000),
// rail-narrow (1280x800) and rail-phone (412x900) PNGs, and checks the groups and their order, the lines of each card,
// a hold in a slave, the clicks (a card goes to its chat with no new tab, Sleep closes the tab and keeps the chat,
// a chip wakes it, +n opens Projects), the reads (two at a time at most, none again on a plain redraw), the handle's
// badge, the rail's own scroll, the narrow screen and the phone drawer.
if (LANE === "rail") {
  const NOW = Date.now();
  const MAIN_KEY = "agent:main:tinker:jevchip1";
  const k = (id) => `agent:main:tinker:${id}`;
  const T = (s) => NOW - s * 1000;
  // [tab id (null: closed), session, title, area, state, minutes since its last change, model]
  // state: "" idle · "new" a result not seen · "run" a turn runs · "job" a long job runs
  const BASE_CHATS = [
    ["tab-main", MAIN_KEY, "🏠 Main", "main", "", 3, "claude-sonnet-4-6"],
    ["tab-hold", k("hold"), "📦 Supplier offer", "work", "", 4, "claude-opus-4-5"],
    ["tab-need", k("need"), "📊 Price comparison", "work", "new", 12, "claude-opus-4-5"],
    [
      "tab-run1",
      k("run1"),
      "🧾 Quarterly offer for the north warehouse, second revision with the new prices",
      "work",
      "run",
      1,
      "claude-opus-4-5",
    ],
    ["tab-run2", k("run2"), "🧮 Cost model", "work", "run", 2, "gpt-5.4"],
    ["tab-job", k("job"), "🎞️ Video pages", "work", "job", 41, "claude-sonnet-4-6"],
    ["tab-done", k("done"), "🗓️ Meeting notes", "work", "", 95, "claude-sonnet-4-6"],
    [null, k("pc"), "🔍 Price check", "work", "", 30],
    [null, k("z1"), "📦 Packaging specs", "work", "", 120],
    [null, k("z2"), "🧮 Old cost sheet", "work", "", 300],
    [null, k("z3"), "🚚 Freight quotes", "work", "", 700],
    [null, k("z4"), "🏷️ Label redesign", "work", "", 1500],
    [null, k("z5"), "📑 Contract review for the cardboard supplier", "work", "", 2500],
    [null, k("z6"), "🧯 Fire drill", "work", "", 4000],
    [null, k("z7"), "📞 Call list", "work", "", 6000],
    [null, k("z8"), "🗄️ Archive sorting", "work", "", 9000],
    ["tab-k1", k("k1"), "🧪 Test runner", "fork", "", 6, "claude-opus-4-5"],
    ["tab-k3", k("k3"), "🧰 Build fix", "fork", "run", 1, "claude-opus-4-5"],
    ["tab-k2", k("k2"), "📝 Release notes", "fork", "", 50, "claude-sonnet-4-6"],
    ["tab-f1", k("f1"), "🎂 Birthday plan", "family", "", 30, "claude-sonnet-4-6"],
  ];
  const MANY = Array.from({ length: 14 }, (_, i) => [
    `tab-m${i}`,
    k(`m${i}`),
    `📚 Reading list part ${i + 1}`,
    "research",
    i % 5 === 0 ? "run" : i % 4 === 1 ? "new" : "",
    5 + i * 7,
    i % 3 === 0 ? "gpt-5.4" : "claude-sonnet-4-6",
  ]);
  const AREAS = [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "work", name: "Work", icon: "🏭" },
    { id: "family", name: "Family", icon: "👪" },
    { id: "fork", name: "This fork", icon: "🍴" },
    { id: "research", name: "Research", icon: "🔬" },
    { id: "garden", name: "Garden", icon: "🌱" },
  ];
  // The quarterly offer drives Price check (closed); Test runner drives Build fix (both open).
  const CHAINS = [
    {
      master: "tab-run1",
      slave: "tab-pc-closed",
      color: 3,
      masterKey: k("run1"),
      slaveKey: k("pc"),
    },
    { master: "tab-k1", slave: "tab-k3", color: 1, masterKey: k("k1"), slaveKey: k("k3") },
  ];
  const user = (text, at) => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: T(at),
  });
  const said = (text, at, model = "claude-opus-4-5", tools = []) => ({
    role: "assistant",
    content: [...(text ? [{ type: "text", text }] : []), ...tools],
    timestamp: T(at),
    model,
  });
  const tool = (id, name, input) => ({ type: "tool_use", id, name, input });
  const HISTORY = {
    hold: [
      user("Answer the supplier about the new prices.", 600),
      said(
        "**Atlas:** I drafted the reply with the new prices and asked to send it.",
        300,
        "claude-opus-4-5",
        [
          tool("h1", "Bash", {
            command: "send-mail supplier.txt",
            description: "Send the reply to the supplier",
          }),
        ],
      ),
    ],
    need: [
      user("Compare the three price lists.", 1500),
      said(
        "**Atlas:** Supplier B is 8 % cheaper on pallets and the same on boxes; the table is below.\n\n| item | A | B |\n|---|---|---|",
        720,
      ),
    ],
    run1: [
      user("Redo the quarterly offer with the new prices, and check the freight terms.", 240),
      said("Reading the price list first.", 200, "claude-opus-4-5", [
        tool("r1", "Read", { file_path: "offers/north-q1.xlsx" }),
      ]),
    ],
    run2: [
      user("Rebuild the cost model with the new energy rate.", 300),
      said("", 100, "gpt-5.4", [
        tool("c1", "Bash", {
          command: "python3 model.py --rate 0.21",
          description: "Run the cost model",
        }),
      ]),
    ],
    job: [
      user("Turn the 301 videos into wiki pages.", 2600),
      said("**Atlas:** Started a long job for the videos; it writes one page per video.", 2500),
    ],
    done: [
      user("Write up today's meeting.", 6000),
      said(
        "**Atlas:** Notes written and sent to the team. Nothing open.\n\n- three decisions\n- two owners",
        5700,
        "claude-sonnet-4-6",
      ),
    ],
    k1: [
      user("Fix the arm64 build.", 500),
      said("I asked Build fix to find the link error; I wait for its answer.", 400),
    ],
    k3: [
      user("⟦AGENT:Test runner⟧ The arm64 build fails at the link step. Find why and fix it.", 200),
      said("The image lacks the zstd library.", 120, "claude-opus-4-5", [
        tool("b1", "Bash", { command: "pnpm test:arm64", description: "Run the arm64 tests" }),
      ]),
    ],
    k2: [
      user("Draft the release notes.", 3000),
      said("**Atlas:** Release notes drafted in docs/notes.md.", 2900, "claude-sonnet-4-6"),
    ],
    f1: [
      user("Plan the birthday.", 1800),
      said(
        "**Atlas:** Three places hold a table for twelve on Saturday.",
        1700,
        "claude-sonnet-4-6",
      ),
    ],
  };
  const historyOf = (key) => {
    const id = String(key).split(":").pop();
    if (HISTORY[id]) return HISTORY[id];
    if (/^m\d+$/.test(id)) {
      return [
        user(`Summarise chapter ${id.slice(1)} of the reading list.`, 900),
        said(
          `**Atlas:** Chapter ${id.slice(1)} argues that small teams ship faster.`,
          800,
          "claude-sonnet-4-6",
        ),
      ];
    }
    return null;
  };
  const PLANS = {
    run1: ["done", "done", "in_progress", "pending", "pending"],
    hold: ["done", "in_progress", "pending"],
  };
  const holdOn = (key, ask, id) => ({
    id,
    ts: NOW - 60_000,
    sessionKey: key,
    turnId: `turn-${id}`,
    kind: "hold",
    state: "open",
    title: "A send in your name",
    chips: [],
    ask,
  });
  const bookOf = (chats, over = {}) => ({
    v: 1,
    at: NOW - 60_000,
    on: true,
    areas: AREAS,
    tabs: Object.fromEntries(chats.filter(([id]) => id).map(([id, , , area]) => [id, area])),
    chats: Object.fromEntries(chats.map(([, key, , area]) => [key, area])),
    ...over,
  });
  function deskFile(chats, book, active, flags = {}) {
    const state = {
      collapsed: {},
      flags,
      choices: {
        "areas:book": JSON.stringify(book),
        "tab:active": active,
        "loop:chains": JSON.stringify(CHAINS),
        "tab:seen": JSON.stringify(
          Object.fromEntries(chats.map(([, key]) => [key, { s: NOW - 2 * 3600_000 }])),
        ),
      },
      tabs: chats
        .filter(([id]) => id)
        .map(([id, sessionKey, title]) => ({
          id,
          sessionKey,
          title,
          isAttached: true,
          titleLocked: true,
          titleKind: "auto",
        })),
    };
    return async (ctx) => {
      await ctx.route("**/api/ui-state", async (route) => {
        const req = route.request();
        if (req.method() === "POST") {
          const posted = JSON.parse(req.postData() || "{}");
          Object.assign(state, posted);
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: '{"ok":true}',
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(state),
        });
      });
      // One long job of the video chat, with a known total.
      await ctx.route("**/api/longjob/list**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jobs: [
              {
                id: "lj-videos",
                label: "videos to wiki pages",
                kind: "process",
                session: k("job"),
                status: "running",
                startedAt: NOW - 41 * 60_000,
                updatedAt: Date.now(),
                intervalMs: 5000,
                current: 212,
                total: 301,
                unit: "videos",
              },
            ],
          }),
        }),
      );
    };
  }
  const stats = { reads: [], inFlight: 0, maxInFlight: 0, plans: 0, deletes: 0 };
  function gateway(chats, clients) {
    const rowsNow = () =>
      chats.map(([, key, title, , st, mins, model]) => ({
        key,
        sessionKey: key,
        label: title,
        title,
        kind: "direct",
        updatedAt: NOW - mins * 60_000,
        totalTokens: 9_000 + ((mins * 7919) % 150_000),
        contextTokens: 200_000,
        ...(model ? { model } : {}),
        ...(st === "run"
          ? {
              run: { live: true },
              modelProvider: String(model).includes("gpt") ? "openai" : "anthropic",
            }
          : {}),
        endedAt: st === "new" ? NOW - 12 * 60_000 : NOW - 3 * 3600_000,
      }));
    return async (ctx) => {
      await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
        clients.push(ws);
        const server = ws.connectToServer();
        const answer = (id, payload) =>
          ws.send(JSON.stringify({ type: "res", id, ok: true, payload }));
        ws.onMessage((m) => {
          try {
            const f = JSON.parse(String(m));
            if (f.type === "req") {
              if (f.method === "sessions.list") {
                const sessions = rowsNow();
                return answer(f.id, { sessions, count: sessions.length });
              }
              if (f.method === "sessions.delete") {
                stats.deletes += 1;
              }
              if (f.method === "agent.identity.get") {
                return answer(f.id, { name: "Atlas" });
              }
              if (f.method === "prefrontal.plan.get") {
                stats.plans += 1;
                const id = String(f.params?.sessionKey ?? "")
                  .split(":")
                  .pop();
                const steps = PLANS[id];
                return answer(f.id, {
                  plan: steps
                    ? {
                        sessionKey: f.params.sessionKey,
                        runId: "run-1",
                        intent: "offer",
                        started: new Date(NOW - 600_000).toISOString(),
                        updated: new Date(NOW).toISOString(),
                        status: "in_progress",
                        currentStep: steps.indexOf("in_progress"),
                        steps: steps.map((status, i) => ({ title: `step ${i + 1}`, status })),
                      }
                    : null,
                });
              }
              if (f.method === "chat.history") {
                const rows = historyOf(f.params?.sessionKey);
                if (rows) {
                  const limit = Number(f.params?.limit) || 200;
                  if (limit === 40) {
                    stats.reads.push(String(f.params.sessionKey));
                    stats.inFlight += 1;
                    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
                  }
                  setTimeout(() => {
                    if (limit === 40) stats.inFlight -= 1;
                    answer(f.id, { sessionKey: f.params.sessionKey, messages: rows.slice(-limit) });
                  }, 250);
                  return;
                }
              }
            }
          } catch {
            /* not JSON */
          }
          server.send(m);
        });
        server.onMessage((m) => ws.send(m));
      });
    };
  }
  /** A page with these chats, this chat on screen, the guard holding `holds`. */
  async function railPage({
    chats = BASE_CHATS,
    book,
    active = "tab-done",
    holds = [],
    flags = {},
    options = {},
    theme = null,
  } = {}) {
    stats.reads = [];
    stats.inFlight = 0;
    stats.maxInFlight = 0;
    stats.plans = 0;
    stats.deletes = 0;
    const clients = [];
    const desk = deskFile(chats, book ?? bookOf(chats), active, flags);
    const gw = gateway(chats, clients);
    const opened = await openPage(options, async (ctx) => {
      await desk(ctx);
      await gw(ctx);
      if (theme) {
        await ctx.addInitScript(
          (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
          theme,
        );
      }
    });
    for (const iv of holds) {
      for (const ws of clients) {
        ws.send(JSON.stringify({ type: "event", event: "amygdala2.intervention", payload: iv }));
      }
    }
    await opened.page.waitForTimeout(2500);
    return opened;
  }
  // A card whose history read is still on its way shows "…"; a shot waits for the reads it started.
  const railReadsDone = (page) =>
    page
      .waitForFunction(() => !document.querySelector("#tickets-rail .tk-task--wait"), null, {
        timeout: 6000,
      })
      .then(
        () => true,
        () => false,
      );
  const railState = (page) =>
    page.evaluate(() => {
      const app = document.getElementById("app");
      const rail = document.getElementById("tickets-rail");
      const handle = document.getElementById("rim-tickets");
      const chat = document.querySelector(".chat-area");
      const r = rail?.getBoundingClientRect();
      const cards = [...document.querySelectorAll("#tickets-rail [data-tk-tab]")].map((c) => ({
        tab: c.dataset.tkTab,
        state: [...c.classList].find((x) => x.startsWith("tk-st-"))?.slice(6),
        sel: c.classList.contains("tk-sel"),
        title: c.querySelector(".tk-title")?.textContent.trim(),
        titleCut: (() => {
          const t = c.querySelector(".tk-title");
          return t ? t.scrollWidth > t.clientWidth + 1 : false;
        })(),
        task: c.querySelector(".tk-task")?.textContent.trim(),
        live: c.querySelector(".tk-live")?.textContent.trim() ?? null,
        chips: [...c.querySelectorAll(".tk-chip")].map((x) => x.textContent.trim()),
        segs: [...c.querySelectorAll(".tk-seg")].map((x) => x.className.replace(/.*tk-seg--/, "")),
        gauge: c.querySelector(".tk-ctx")?.dataset.hint ?? null,
        age: c.querySelector(".tk-age")?.textContent.trim() ?? null,
      }));
      const badge = handle?.querySelector(".tk-badge");
      return {
        on: app.classList.contains("tk-on"),
        open: app.classList.contains("tk-open"),
        over: app.classList.contains("tk-over"),
        railShown:
          !!rail &&
          getComputedStyle(rail).display !== "none" &&
          getComputedStyle(rail).visibility !== "hidden",
        handleShown: !!handle && getComputedStyle(handle).display !== "none",
        rail: r
          ? {
              x: Math.round(r.x),
              w: Math.round(r.width),
              top: Math.round(r.top),
              bottom: Math.round(r.bottom),
            }
          : null,
        chatW: Math.round(chat.getBoundingClientRect().width),
        chatTop: Math.round(chat.getBoundingClientRect().top),
        chatBottom: Math.round(chat.getBoundingClientRect().bottom),
        chatRight: Math.round(chat.getBoundingClientRect().right),
        head: (() => {
          const h = document.querySelector("#tickets-rail .tk-head");
          return h ? [...h.children].map((c) => c.textContent.trim()).join(" ") : null;
        })(),
        secs: [...document.querySelectorAll("#tickets-rail .tk-sec")].map((s) =>
          s.textContent.trim(),
        ),
        naps: [...document.querySelectorAll("#tickets-rail .tk-nap")].map((s) =>
          s.textContent.trim(),
        ),
        empty: document.querySelector("#tickets-rail .tk-empty")?.textContent ?? null,
        cards,
        badge:
          badge && !badge.hidden && getComputedStyle(badge).display !== "none"
            ? { n: badge.textContent, hold: badge.classList.contains("tk-badge--hold") }
            : null,
        tabs: document.querySelectorAll("#tab-bar-scroll .area-tab").length,
        active: (() => {
          try {
            return (
              JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["tab:active"] ?? null
            );
          } catch {
            return null;
          }
        })(),
        tabList: (() => {
          try {
            return JSON.parse(localStorage.getItem("tinker-tabs") || "[]").map((t) => t.id);
          } catch {
            return [];
          }
        })(),
      };
    });
  const card = (s, tab) => s.cards.find((c) => c.tab === tab);

  // 1. the desk at 1920x1100: one ticket of each state and two more working, in the approved place.
  {
    const { ctx, page } = await railPage({
      holds: [holdOn(k("hold"), "Send the reply to the supplier?", "iv-hold")],
      options: { viewport: { width: 1920, height: 1100 } },
    });
    const s = await railState(page);
    check(
      s.on && s.open && !s.over && s.railShown && s.handleShown,
      "desk: the rail is on, open, in its own column",
      JSON.stringify({ on: s.on, open: s.open, over: s.over }),
    );
    check(
      s.rail?.w === 352 &&
        Math.abs(s.rail.x - s.chatRight) <= 1 &&
        Math.abs(s.rail.top - s.chatTop) <= 1 &&
        Math.abs(s.rail.bottom - s.chatBottom) <= 1,
      "desk: 352 px between the chat and the right panel, with the chat's top and bottom",
      JSON.stringify({
        rail: s.rail,
        chatRight: s.chatRight,
        chatTop: s.chatTop,
        chatBottom: s.chatBottom,
      }),
    );
    check(
      JSON.stringify(s.secs) ===
        JSON.stringify(["Needs you", "Working", "Idle · close?", "Asleep · click to wake"]),
      "desk: the four groups in order",
      s.secs.join(" | "),
    );
    check(
      s.cards.map((c) => `${c.tab}:${c.state}`).join(",") ===
        "tab-hold:hold,tab-need:need,tab-run1:work,tab-run2:work,tab-job:work,tab-done:done",
      "desk: each chat in the group of the first rule that matches, holds before results, tab order",
      s.cards.map((c) => `${c.tab}:${c.state}`).join(","),
    );
    check(
      s.head === "🎫 Tickets · Work 6 open · 8 asleep +",
      "desk: the head names the area and counts",
      s.head,
    );
    const hold = card(s, "tab-hold");
    check(
      hold?.task === "Send the reply to the supplier?" && hold.chips.includes("✋ 1 held"),
      "hold: the held step's question and its chip",
      JSON.stringify(hold),
    );
    const need = card(s, "tab-need");
    check(
      need?.task ===
        "Supplier B is 8 % cheaper on pallets and the same on boxes; the table is below.",
      "need: the latest reply's first line, speaker mark and markdown off",
      need?.task,
    );
    const run1 = card(s, "tab-run1");
    check(
      run1?.task === "Redo the quarterly offer with the new prices, and check the freight terms." &&
        !!run1.live &&
        run1.live.length > 0 &&
        run1.chips[0]?.startsWith("Opus") &&
        run1.chips.includes("slave on") &&
        run1.segs.join(",") === "done,done,doing,todo,todo",
      "working: last prompt, the present step live, model chip, slave on, the plan's bar",
      JSON.stringify(run1),
    );
    const run2 = card(s, "tab-run2");
    check(
      run2?.chips[0]?.startsWith("GPT") && !!run2.live,
      "working: the GPT chat's chip and step",
      JSON.stringify(run2),
    );
    const job = card(s, "tab-job");
    check(
      job?.live === "videos to wiki pages" && job.segs.join(",") === "job,todo",
      "long job: its label live, one blue bar",
      JSON.stringify(job),
    );
    const done = card(s, "tab-done");
    check(
      done?.sel && done.task === "Notes written and sent to the team. Nothing open.",
      "idle: the chat on screen is marked; its reply's first line",
      JSON.stringify(done),
    );
    check(
      s.cards.every((c) => c.gauge?.startsWith("context ")),
      "every card has its context gauge (the rows give tokens and window)",
      s.cards.map((c) => c.gauge).join(","),
    );
    check(
      s.cards.every((c) => !c.titleCut || c.tab === "tab-run1"),
      "titles whole, the long one cut cleanly",
      s.cards.map((c) => `${c.tab}:${c.titleCut}`).join(","),
    );
    check(
      s.naps.at(-1)?.startsWith("+") && s.naps.length < 9,
      "asleep: chips in two rows, then +n",
      s.naps.join(" | "),
    );
    check(
      stats.maxInFlight <= 2 && stats.maxInFlight >= 1,
      "reads: two at a time at most",
      `max ${stats.maxInFlight}, reads ${stats.reads.length}`,
    );
    const before = stats.reads.length;
    await page.setViewportSize({ width: 1910, height: 1100 });
    await page.waitForTimeout(400);
    await page.setViewportSize({ width: 1920, height: 1100 });
    await page.waitForTimeout(600);
    check(
      stats.reads.length === before,
      "reads: a redraw reads nothing again",
      `${before} → ${stats.reads.length}`,
    );
    await shot(page, "desk");
    await ctx.close();
  }

  // 2. a hold in a slave: the master's card needs him, "In its slave: …"; the slave has no card.
  {
    const { ctx, page } = await railPage({
      active: "tab-k2",
      holds: [holdOn(k("k3"), "Push the fix to the shared branch?", "iv-slave")],
    });
    const s = await railState(page);
    const master = card(s, "tab-k1");
    check(
      !card(s, "tab-k3") &&
        master?.state === "hold" &&
        master.task === "In its slave: Push the fix to the shared branch?" &&
        master.chips.includes("slave on"),
      "slave hold: on the master's card, the slave has none",
      JSON.stringify(s.cards),
    );
    await shot(page, "hold");
    await ctx.close();
  }

  // 3. a chat on screen and its card marked; a click on another card puts that chat on screen, no new tab.
  {
    const { ctx, page } = await railPage({ active: "tab-run1" });
    let s = await railState(page);
    check(
      card(s, "tab-run1")?.sel && s.cards.filter((c) => c.sel).length === 1,
      "the chat on screen is marked, once",
      s.cards
        .filter((c) => c.sel)
        .map((c) => c.tab)
        .join(","),
    );
    await shot(page, "open-chat");
    const tabsBefore = s.tabList.length;
    await page.click('#tickets-rail [data-tk-tab="tab-run2"] .tk-title');
    await page.waitForTimeout(700);
    s = await railState(page);
    check(
      card(s, "tab-run2")?.sel && s.tabList.length === tabsBefore,
      "a click on a card opens its chat, no new tab",
      `${s.tabList.length} tabs, sel ${s.cards.find((c) => c.sel)?.tab}`,
    );
    await page.focus('#tickets-rail [data-tk-tab="tab-need"]');
    await page.keyboard.press("Enter");
    await page.waitForTimeout(700);
    s = await railState(page);
    check(
      card(s, "tab-need")?.sel,
      "Enter on a focused card opens its chat",
      s.cards.find((c) => c.sel)?.tab,
    );
    // Sleep on an idle card: the tab closes, the chat is kept and sleeps.
    await page.click('#tickets-rail [data-tk-sleep="tab-done"]');
    await page.waitForTimeout(900);
    s = await railState(page);
    check(
      !card(s, "tab-done") &&
        !s.tabList.includes("tab-done") &&
        stats.deletes === 0 &&
        s.head.includes("9 asleep"),
      "Sleep closes the tab, deletes nothing, the chat is asleep",
      `${s.head} · deletes ${stats.deletes}`,
    );
    // A click on the first asleep chip wakes it, in this area, on screen.
    const first = await page.$eval("#tickets-rail [data-tk-wake]", (e) => e.dataset.tkWake);
    await page.click("#tickets-rail [data-tk-wake]");
    await page.waitForTimeout(1200);
    s = await railState(page);
    const woke = s.cards.find((c) => c.sel);
    check(
      !!woke && s.head.startsWith("🎫 Tickets · Work") && s.head.includes("8 asleep"),
      "a chip wakes its chat in this area, on screen",
      `${first} → ${JSON.stringify(woke)} · ${s.head}`,
    );
    // +n opens Projects with this area's closed chats unfolded.
    await page.click("#tickets-rail [data-tk-more]");
    await page.waitForTimeout(800);
    const projects = await page.evaluate(() => ({
      side: !document.getElementById("app").classList.contains("right-collapsed"),
      closedOpen: !!document.querySelector('[data-proj-area="work"] .proj-closed-body'),
    }));
    check(
      projects.side && projects.closedOpen,
      "+n opens Projects at this area's closed chats",
      JSON.stringify(projects),
    );
    await ctx.close();
  }

  // 4. an empty area: its tab opens a new chat there, and the rail shows just that one.
  {
    const { ctx, page } = await railPage({ active: "tab-done" });
    await page.click('[data-area-id="garden"]').catch(() => {});
    await page.waitForTimeout(1200);
    const s = await railState(page);
    check(
      s.head?.startsWith("🎫 Tickets · Garden") && s.cards.length <= 1,
      "an empty area: its head and at most its new chat",
      JSON.stringify({ head: s.head, cards: s.cards.length, empty: s.empty }),
    );
    await shot(page, "empty");
    await ctx.close();
  }

  // 5. 14 open chats: the rail scrolls inside itself, the page does not.
  {
    const chats = [...BASE_CHATS, ...MANY];
    const { ctx, page } = await railPage({ chats, active: "tab-m0" });
    const sc = await page.evaluate(() => {
      const list = document.querySelector("#tickets-rail .tk-list");
      const before = { page: document.scrollingElement.scrollTop, list: list.scrollTop };
      list.scrollTop = list.scrollHeight;
      return {
        listScrolls: list.scrollHeight > list.clientHeight + 10,
        listMoved: list.scrollTop > 0,
        pageScroll: document.scrollingElement.scrollHeight - window.innerHeight,
        before,
        cards: list.querySelectorAll("[data-tk-tab]").length,
      };
    });
    check(
      sc.listScrolls && sc.listMoved && sc.pageScroll <= 0 && sc.cards === 14,
      "many: the list scrolls inside the rail, the page does not",
      JSON.stringify(sc),
    );
    await shot(page, "many");
    await ctx.close();
  }

  // 6. the right-click menu is the chat's own (it holds Move to area); 7. closed with its badge; 8. off.
  {
    const { ctx, page } = await railPage({
      holds: [holdOn(k("hold"), "Send the reply to the supplier?", "iv-hold")],
    });
    const box = await page.$('#tickets-rail [data-tk-tab="tab-need"]');
    const b = await box.boundingBox();
    await page.mouse.click(b.x + 60, b.y + 12, { button: "right" });
    await page.waitForTimeout(400);
    const menu = await page.evaluate(() =>
      [...document.querySelectorAll(".exec-context-menu")]
        .map((m) => m.textContent.replace(/\s+/g, " "))
        .join(" "),
    );
    check(
      menu.includes("Move to area") && menu.includes("Rename"),
      "right-click: the chat's own menu, with Move to area",
      menu.slice(0, 160),
    );
    await shot(page, "menu");
    await page.keyboard.press("Escape");
    await page.click("#rim-tickets");
    await page.waitForTimeout(600);
    const s = await railState(page);
    check(
      !s.open &&
        !s.railShown &&
        s.badge?.n === "2" &&
        s.badge.hold &&
        Math.abs(s.chatRight - (1600 - 420)) <= 2,
      "closed: the chat takes the room back, the handle's badge counts 2 and is pink",
      JSON.stringify({ open: s.open, badge: s.badge, chatRight: s.chatRight }),
    );
    await shot(page, "closed");
    await ctx.close();
    const again = await railPage({ flags: { "topbar:tickets": false } });
    const s2 = await railState(again.page);
    check(
      !s2.open && s2.handleShown,
      "the closed state is kept (the ui-state flag)",
      JSON.stringify({ open: s2.open }),
    );
    await again.ctx.close();
  }
  {
    const { ctx, page } = await railPage({
      book: bookOf(BASE_CHATS, { on: false }),
      active: "tab-done",
    });
    const s = await railState(page);
    check(
      !s.on && !s.railShown && !s.handleShown && Math.abs(s.chatRight - (1600 - 420)) <= 2,
      "off: no rail, no handle, the chat as wide as before",
      JSON.stringify({
        on: s.on,
        rail: s.railShown,
        handle: s.handleShown,
        chatRight: s.chatRight,
      }),
    );
    await shot(page, "off");
    await ctx.close();
  }

  // 9. the looks.
  for (const theme of ["night", "linen"]) {
    const { ctx, page } = await railPage({
      theme,
      holds: [holdOn(k("hold"), "Send the reply to the supplier?", "iv-hold")],
    });
    const themed = await page.evaluate(() => document.body.classList.contains("look-themed"));
    check(themed, `${theme}: the look is on`);
    await shot(page, theme);
    await ctx.close();
  }

  // 10. narrow: closed at the start, over the chat when opened, the chat keeps its width.
  {
    const { ctx, page } = await railPage({
      options: { viewport: { width: 1280, height: 800 } },
      holds: [holdOn(k("hold"), "Send the reply to the supplier?", "iv-hold")],
    });
    let s = await railState(page);
    const chatW = s.chatW;
    check(
      s.over && !s.open && s.badge?.n === "2",
      "narrow: starts closed, the handle carries the badge",
      JSON.stringify({ over: s.over, open: s.open, badge: s.badge }),
    );
    await page.click("#rim-tickets");
    await page.waitForTimeout(600);
    s = await railState(page);
    check(
      s.open && s.railShown && s.chatW === chatW && s.rail.x < s.chatRight,
      "narrow: opened over the chat, which keeps its width",
      JSON.stringify({ chatW, now: s.chatW, rail: s.rail }),
    );
    check(await railReadsDone(page), "narrow: every card has its line once the reads are back");
    await shot(page, "narrow");
    await ctx.close();
  }

  // 11. phone: the first block of the right drawer.
  {
    const { ctx, page } = await railPage({
      options: { viewport: { width: 412, height: 900 } },
      holds: [holdOn(k("hold"), "Send the reply to the supplier?", "iv-hold")],
    });
    await page.click("#phone-tab-panels");
    await page.waitForTimeout(1200);
    check(await railReadsDone(page), "phone: every card has its line once the reads are back");
    const p = await page.evaluate(() => {
      const drawer = document.querySelector(".right-panels");
      return {
        first: drawer?.firstElementChild?.id ?? null,
        cards: document.querySelectorAll("#tickets-rail [data-tk-tab]").length,
        handle: getComputedStyle(document.getElementById("rim-tickets")).display,
      };
    });
    check(
      p.first === "tickets-rail" && p.cards === 6 && p.handle === "none",
      "phone: the rail is the right drawer's first block",
      JSON.stringify(p),
    );
    await shot(page, "phone");
    await ctx.close();
  }
}

// Lane "ticket" (the opened ticket's head, mega-chat phase 2, 2026-12-05): writes ticket-open (1920x1100), ticket-plain,
// ticket-slave, ticket-folded, ticket-done, ticket-long, ticket-off, ticket-night, ticket-linen (1600x1000),
// ticket-narrow (1280x800, the rail open) and ticket-phone (412x900) PNGs, and checks the line of facts under the title,
// the bar's four controls and the act each one reuses (counted on the stubbed gateway: Compact sends the context
// panel's own request, Sleep closes and deletes nothing, Slave off asks its confirm, Gantt opens and closes the chart
// below the bar), the plan block (rows, count, the fold kept over a reload, the default fold, the scroll inside the
// block), a middle click on a rail card (closes its chat, pastes nothing) and on an asleep chip (does nothing).
if (LANE === "ticket") {
  const NOW = Date.now();
  const MAIN_KEY = "agent:main:tinker:jevchip1";
  const k = (id) => `agent:main:tinker:${id}`;
  const T = (s) => NOW - s * 1000;
  const NOV_30 = new Date(2026, 10, 30, 10, 0, 0).getTime();
  // [tab id (null: closed), session, title, area, state, minutes since its last change, model, extra row fields]
  // state: "" idle · "run" a turn runs
  const CHATS = [
    ["tab-main", MAIN_KEY, "🏠 Main", "main", "", 3, "claude-sonnet-4-6"],
    [
      "tab-offer",
      k("offer"),
      "🧾 Quarterly offer",
      "work",
      "run",
      1,
      "claude-opus-4-5",
      { startedAt: NOV_30, totalTokens: 122_000 },
    ],
    ["tab-check", k("check"), "🔍 Price check", "work", "run", 1, "claude-sonnet-4-6"],
    [
      "tab-notes",
      k("notes"),
      "🗓️ Meeting notes",
      "work",
      "",
      95,
      "claude-sonnet-4-6",
      { totalTokens: 26_000 },
    ],
    ["tab-long", k("long"), "📚 Migration checklist", "work", "", 20, "claude-opus-4-5"],
    ["tab-done", k("done"), "📦 Packaging specs", "work", "", 40, "claude-sonnet-4-6"],
    [null, k("z1"), "🚚 Freight quotes", "work", "", 700],
    [null, k("z2"), "🏷️ Label redesign", "work", "", 1500],
    ["tab-k1", k("k1"), "🧪 Test runner", "fork", "", 6, "claude-opus-4-5"],
    ["tab-k3", k("k3"), "🧰 Build fix", "fork", "run", 1, "claude-opus-4-5"],
    ["tab-f1", k("f1"), "🎂 Birthday plan", "family", "", 30, "claude-sonnet-4-6"],
  ];
  const AREAS = [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "work", name: "Work", icon: "🏭" },
    { id: "family", name: "Family", icon: "👪" },
    { id: "fork", name: "This fork", icon: "🍴" },
  ];
  // The quarterly offer drives Price check; Test runner drives Build fix.
  const CHAINS = [
    {
      master: "tab-offer",
      slave: "tab-check",
      color: 3,
      masterKey: k("offer"),
      slaveKey: k("check"),
    },
    { master: "tab-k1", slave: "tab-k3", color: 1, masterKey: k("k1"), slaveKey: k("k3") },
  ];
  const user = (text, at) => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: T(at),
  });
  const said = (text, at, model = "claude-opus-4-5") => ({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: T(at),
    model,
  });
  const HISTORY = {
    offer: [
      user("Redo the quarterly offer with the new prices, and check the freight terms.", 900),
      said(
        "**Atlas:** The new price list is read and the cost per pallet is rebuilt. I asked Price check to compare the three suppliers while I draft the offer.",
        700,
      ),
      user("Start with the north warehouse.", 400),
      said("**Atlas:** Drafting the north warehouse first; the two shops follow.", 300),
    ],
    check: [
      user("⟦AGENT:Quarterly offer⟧ Compare the three suppliers' pallet prices.", 600),
      said("Supplier B is 8 % cheaper on pallets.", 200, "claude-sonnet-4-6"),
    ],
    notes: [
      user("Write up today's meeting.", 6000),
      said(
        "**Atlas:** Notes written and sent to the team. Nothing open.\n\nThree decisions were taken and each has an owner.",
        5700,
        "claude-sonnet-4-6",
      ),
    ],
    long: [
      user("Walk the migration checklist with me.", 1500),
      said("**Atlas:** Twelve steps; I am on the eleventh.", 1200),
    ],
    done: [
      user("Finish the packaging specs.", 3000),
      said("**Atlas:** All four specs are written and filed.", 2400, "claude-sonnet-4-6"),
    ],
    k1: [
      user("Fix the arm64 build.", 500),
      said("I asked Build fix to find the link error; I wait for its answer.", 400),
    ],
    k3: [
      user("⟦AGENT:Test runner⟧ The arm64 build fails at the link step. Find why and fix it.", 200),
      said("The image lacks the zstd library; adding it to the base image.", 120),
    ],
  };
  const st = (status, title, note) => ({ status, title, ...(note ? { note } : {}) });
  const PLANS = {
    offer: {
      status: "in_progress",
      steps: [
        st("done", "Read the new price list", "three suppliers, prices valid from 1 December"),
        st("done", "Rebuild the cost per pallet"),
        st(
          "in_progress",
          "Draft the offer",
          "north warehouse first, then the two shops; the freight terms wait for the carrier's answer, which may take until Monday, and each shop's delivery window still has to be agreed with its manager before the offer can go out",
        ),
        st("pending", "Check the freight terms"),
        st("pending", "Send it for review", "to the sales lead"),
      ],
    },
    long: {
      status: "in_progress",
      steps: Array.from({ length: 12 }, (_, i) =>
        st(
          i < 10 ? "done" : i === 10 ? "in_progress" : "pending",
          `Checklist item ${i + 1}`,
          i === 10 ? "copying the archive, 3 of 5 folders" : "",
        ),
      ),
    },
    done: {
      status: "done",
      steps: [
        st("done", "Box sizes"),
        st("done", "Pallet pattern"),
        st("done", "Labels"),
        st("done", "File the specs"),
      ],
    },
  };
  const bookOf = (over = {}) => ({
    v: 1,
    at: NOW - 60_000,
    on: true,
    areas: AREAS,
    tabs: Object.fromEntries(CHATS.filter(([id]) => id).map(([id, , , area]) => [id, area])),
    chats: Object.fromEntries(CHATS.map(([, key, , area]) => [key, area])),
    ...over,
  });
  const asked = [];
  const count = (method) => asked.filter((a) => a.method === method).length;
  // Text of neighbouring elements meets with no space between them: compare without any.
  const flat = (t) => String(t ?? "").replace(/\s+/g, "");
  function stubs(book, active, flags) {
    const state = {
      collapsed: {},
      flags,
      choices: {
        "areas:book": JSON.stringify(book),
        "tab:active": active,
        "loop:chains": JSON.stringify(CHAINS),
        "tab:seen": JSON.stringify(
          Object.fromEntries(CHATS.map(([, key]) => [key, { s: NOW - 2 * 3600_000 }])),
        ),
      },
      tabs: CHATS.filter(([id]) => id).map(([id, sessionKey, title]) => ({
        id,
        sessionKey,
        title,
        isAttached: true,
        titleLocked: true,
        titleKind: "auto",
      })),
    };
    const rows = () =>
      CHATS.map(([, key, title, , run, mins, model, extra]) => ({
        key,
        sessionKey: key,
        label: title,
        title,
        kind: "direct",
        updatedAt: NOW - mins * 60_000,
        totalTokens: 9_000 + ((mins * 7919) % 150_000),
        contextTokens: 200_000,
        modelProvider: "anthropic",
        ...(model ? { model } : {}),
        ...(run === "run" ? { run: { live: true } } : {}),
        endedAt: NOW - 3 * 3600_000,
        ...extra,
      }));
    return async (ctx) => {
      await ctx.route("**/api/ui-state", async (route) => {
        const req = route.request();
        if (req.method() === "POST") {
          Object.assign(state, JSON.parse(req.postData() || "{}"));
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: '{"ok":true}',
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(state),
        });
      });
      // The quarterly offer has a chart (skill build-gantt's board list), the others none.
      await ctx.route("**/api/gantt/boards", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            boards: [{ session: k("offer"), plan: "/plans/offer.json", title: "Quarterly offer" }],
          }),
        }),
      );
      await ctx.route("**/api/gantt/view**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: '<body style="margin:0;background:#1a140e;color:#e8dcc8;font:14px system-ui;padding:16px">The chart of the quarterly offer (stand-in)</body>',
        }),
      );
      await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
        const server = ws.connectToServer();
        const answer = (id, payload) =>
          ws.send(JSON.stringify({ type: "res", id, ok: true, payload }));
        ws.onMessage((m) => {
          try {
            const f = JSON.parse(String(m));
            if (f.type === "req") {
              asked.push({ method: f.method, params: f.params ?? null });
              if (f.method === "sessions.list") {
                const sessions = rows();
                return answer(f.id, { sessions, count: sessions.length });
              }
              if (f.method === "agent.identity.get") {
                return answer(f.id, { name: "Atlas" });
              }
              if (f.method === "sessions.compact") {
                return answer(f.id, {
                  ok: true,
                  compacted: true,
                  tokensBefore: 26_000,
                  tokensAfter: 9_000,
                });
              }
              if (f.method === "sessions.delete") {
                return answer(f.id, { ok: true });
              }
              if (f.method === "prefrontal.plan.get") {
                const id = String(f.params?.sessionKey ?? "")
                  .split(":")
                  .pop();
                const p = PLANS[id];
                return answer(f.id, {
                  plan: p
                    ? {
                        sessionKey: f.params.sessionKey,
                        runId: `run-${id}`,
                        intent: id,
                        started: new Date(NOW - 3_600_000).toISOString(),
                        updated: new Date(NOW).toISOString(),
                        status: p.status,
                        currentStep: Math.max(
                          0,
                          p.steps.findIndex((s) => s.status === "in_progress"),
                        ),
                        steps: p.steps,
                      }
                    : null,
                });
              }
              if (f.method === "chat.history") {
                const id = String(f.params?.sessionKey ?? "")
                  .split(":")
                  .pop();
                const rowsOf = HISTORY[id];
                if (rowsOf) {
                  const limit = Number(f.params?.limit) || 200;
                  return answer(f.id, {
                    sessionKey: f.params.sessionKey,
                    messages: rowsOf.slice(-limit),
                  });
                }
              }
            }
          } catch {
            /* not JSON */
          }
          server.send(m);
        });
        server.onMessage((m) => ws.send(m));
      });
    };
  }
  async function ticketPage({
    active = "tab-offer",
    book = bookOf(),
    flags = {},
    options = {},
    theme = null,
  } = {}) {
    asked.length = 0;
    const opened = await openPage(options, async (ctx) => {
      await stubs(book, active, flags)(ctx);
      if (theme) {
        await ctx.addInitScript(
          (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
          theme,
        );
      }
    });
    await opened.page.waitForTimeout(1500);
    return opened;
  }
  const look = (page) =>
    page.evaluate(() => {
      const R = (e) => {
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          b: Math.round(r.bottom),
          r: Math.round(r.right),
        };
      };
      const shown = (e) => !!e && !e.hidden && getComputedStyle(e).display !== "none" && R(e).h > 0;
      const head = document.getElementById("chat-head");
      const sub = document.getElementById("chat-head-sub");
      const host = document.getElementById("ticket-head");
      const bar = host?.querySelector(".th-bar");
      const plan = host?.querySelector(".th-plan");
      const steps = plan?.querySelector(".th-steps");
      const sw = (act) => {
        const e = bar?.querySelector(`[data-th-act="${act}"]`);
        return e
          ? {
              on: e.getAttribute("aria-checked") === "true",
              disabled: e.getAttribute("aria-disabled") === "true",
              hint: e.dataset.hint ?? "",
              text: e.textContent.trim(),
              box: R(e),
            }
          : null;
      };
      const msgs = document.getElementById("messages");
      return {
        headShown: shown(head),
        head: R(head),
        title: document.getElementById("chat-head-path")?.textContent.replace(/\s+/g, " ").trim(),
        midOnHead: document.getElementById("chat-head-mid")?.parentElement?.id === "chat-head",
        btns: R(document.getElementById("chat-head-btns")),
        mid: R(document.getElementById("chat-head-mid")),
        path: R(document.getElementById("chat-head-path")),
        sub: shown(sub) ? sub.textContent : null,
        subBox: R(sub),
        host: shown(host),
        bar: shown(bar) ? R(bar) : null,
        slave: sw("slave"),
        gantt: sw("gantt"),
        compact: sw("compact"),
        sleep: sw("sleep"),
        slaveOf:
          bar?.querySelector(".th-slave-of")?.textContent.replace(/\s+/g, " ").trim() ?? null,
        plan: shown(plan)
          ? {
              box: R(plan),
              head: plan.querySelector(".th-plan-head")?.textContent.replace(/\s+/g, " ").trim(),
              expanded: plan.querySelector(".th-plan-head")?.getAttribute("aria-expanded"),
              rows: [...plan.querySelectorAll(".th-step")].map((li) => ({
                mark: [...li.classList].find((c) => c.startsWith("th-step--"))?.slice(9),
                title: li.querySelector(".th-step-title")?.textContent,
                note: li.querySelector(".th-step-note")?.textContent ?? null,
                hint: li.querySelector(".th-step-note")?.dataset.hint ?? null,
                titleCut: (() => {
                  const t = li.querySelector(".th-step-title");
                  return t ? t.scrollWidth > t.clientWidth + 1 : false;
                })(),
                noteCut: (() => {
                  const n = li.querySelector(".th-step-note");
                  return n ? n.scrollWidth > n.clientWidth + 1 : false;
                })(),
              })),
              list: steps
                ? {
                    h: Math.round(steps.clientHeight),
                    scrollH: steps.scrollHeight,
                    top: Math.round(steps.scrollTop),
                  }
                : null,
            }
          : null,
        messages: R(msgs),
        gv: (() => {
          const g = document.getElementById("gantt-view");
          return g && !g.hidden ? R(g) : null;
        })(),
        rail: (() => {
          const r = document.getElementById("tickets-rail");
          return r && getComputedStyle(r).visibility !== "hidden" ? R(r) : null;
        })(),
        tabList: (() => {
          try {
            return JSON.parse(localStorage.getItem("tinker-tabs") || "[]").map((t) => t.id);
          } catch {
            return [];
          }
        })(),
        chains: (() => {
          try {
            return JSON.parse(
              JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["loop:chains"] || "[]",
            ).length;
          } catch {
            return -1;
          }
        })(),
        // The model chip of the rail's card for the chat on screen: the line of facts uses the same nickname.
        chip: document.querySelector("#tickets-rail .tk-sel .tk-chip")?.textContent.trim() ?? null,
        menu:
          document.querySelector(".exec-context-menu")?.textContent.replace(/\s+/g, " ").trim() ??
          null,
        docScroll: document.scrollingElement.scrollHeight - window.innerHeight,
      };
    });

  // 1. the working chat with a slave and a five-step plan, at the approved picture's size.
  {
    const { ctx, page } = await ticketPage({
      options: { viewport: { width: 1920, height: 1100 } },
    });
    await page.waitForTimeout(800);
    const s = await look(page);
    check(
      s.headShown && flat(s.title).startsWith(flat("‹ Work 🧾 Quarterly offer")),
      "open: the head names the area (its way back, §5.8BI) and the chat",
      s.title,
    );
    check(
      !!s.chip && s.sub === `Work · open since 30 Nov · ${s.chip} · context 61 %`,
      "open: the line under the title gives area, opening day, the rail chip's model and context",
      `${s.sub} (chip ${s.chip})`,
    );
    check(
      s.head.h === 59 && s.subBox.y > s.path.y + s.path.h - 4 && s.subBox.b <= s.head.b,
      "open: the head grows by the one line, which sits under the title (46 px row in the ticket view, §5.8BI)",
      JSON.stringify({ head: s.head, path: s.path, sub: s.subBox }),
    );
    check(
      s.midOnHead && s.mid.y < s.subBox.y && s.btns.y < s.subBox.y && s.btns.r > s.mid.r,
      "open: the slave strip and 📊 ⋯ ✕ keep their row and their places",
      JSON.stringify({ mid: s.mid, btns: s.btns }),
    );
    check(
      !!s.bar && Math.abs(s.bar.y - s.head.b) <= 1 && s.bar.h === 38,
      "open: the bar is the row right under the head",
      JSON.stringify({ bar: s.bar, headBottom: s.head.b }),
    );
    check(
      !s.slave && !s.gantt && !s.sleep && s.compact?.text === "Compact",
      "open, rail on screen: the bar keeps Compact; Slave, Gantt and Sleep are on the card (§5.8BI)",
      JSON.stringify({ slave: s.slave, gantt: s.gantt, sleep: s.sleep, compact: s.compact?.text }),
    );
    check(
      flat(s.plan?.head) === flat("▾ Plan 2 of 5 done") &&
        s.plan.expanded === "true" &&
        s.plan.rows.map((r) => r.mark).join(",") === "done,done,doing,todo,todo",
      "open: the plan block, open while a step is in progress, one row per step with its mark",
      JSON.stringify(s.plan?.head) + " " + s.plan?.rows.map((r) => r.mark).join(","),
    );
    const doing = s.plan?.rows[2];
    check(
      doing?.title === "Draft the offer" &&
        doing.noteCut &&
        doing.hint === PLANS.offer.steps[2].note &&
        s.plan.rows[1].note === null,
      "open: a note in muted text cut to one line, the whole note as its hint; no note, no text",
      JSON.stringify(doing),
    );
    check(
      Math.abs(s.plan.box.y - (s.bar.b + 7)) <= 1 && s.messages.y >= s.plan.box.b,
      "open: the plan sits under the bar, the messages under the plan",
      JSON.stringify({ plan: s.plan.box, bar: s.bar, messages: s.messages }),
    );
    const planReads = asked
      .filter((a) => a.method === "prefrontal.plan.get")
      .map((a) => String(a.params?.sessionKey));
    check(
      planReads.filter((key) => key === k("offer")).length === 1 &&
        new Set(planReads).size === planReads.length,
      "open: the chat's plan is read once, and no chat's plan twice",
      planReads.map((key) => key.split(":").pop()).join(","),
    );
    const before = asked.length;
    const histBefore = count("chat.history");
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await page.waitForTimeout(400);
    check(
      count("chat.history") === histBefore,
      "open: a redraw reads no history",
      `${asked.length - before} requests after a redraw`,
    );
    await shot(page, "open");

    // The rail shut by its rim: Slave, Gantt and Sleep come back to the bar (lane root, §5.8BI).
    await page.click("#rim-tickets");
    await page.waitForTimeout(700);
    const shut = await look(page);
    check(
      shut.slave?.on &&
        !shut.slave.disabled &&
        shut.gantt &&
        !shut.gantt.on &&
        !shut.gantt.disabled,
      "open, rail shut: Slave is on for the master; Gantt is off and can open (the chat has a chart)",
      JSON.stringify({ slave: shut.slave, gantt: shut.gantt }),
    );
    check(
      shut.compact?.text === "Compact" &&
        shut.sleep?.text === "Sleep" &&
        shut.compact.box.x > shut.gantt.box.r,
      "open, rail shut: Compact and Sleep at the right",
      JSON.stringify({ compact: shut.compact?.box, sleep: shut.sleep?.box }),
    );

    // Gantt: on opens the chat's chart below the bar, off closes it; the switch stays in reach.
    await page.click('#ticket-head [data-th-act="gantt"]');
    await page.waitForTimeout(700);
    let g = await look(page);
    check(
      !!g.gv && g.gantt.on && Math.abs(g.gv.y - g.bar.b) <= 1,
      "Gantt on: the chart covers the chat from the bar's lower edge, the switch on",
      JSON.stringify({ gv: g.gv, bar: g.bar }),
    );
    const chartSrc = await page.$eval("#gantt-view iframe", (e) => e.getAttribute("src"));
    check(
      chartSrc === `/api/gantt/view?session=${encodeURIComponent(k("offer"))}`,
      "Gantt on: the chart is this chat's (openGanttView's frame)",
      chartSrc,
    );
    await page.click('#ticket-head [data-th-act="gantt"]');
    await page.waitForTimeout(600);
    g = await look(page);
    check(
      !g.gv && !g.gantt.on,
      "Gantt off: the chart closes, back to the chat",
      JSON.stringify(g.gantt),
    );

    // Slave off asks its one-line confirm; Cancel keeps the chain.
    const chains0 = (await look(page)).chains;
    await page.click('#ticket-head [data-th-act="slave"]');
    await page.waitForTimeout(400);
    const confirm = await page.evaluate(
      () => document.querySelector(".release-pop")?.textContent.replace(/\s+/g, " ").trim() ?? null,
    );
    check(
      flat(confirm) === flat("Release the chain? Release Cancel"),
      "Slave off: asks the slave strip's Release confirm first",
      String(confirm),
    );
    await page.click('.release-pop [data-release="no"]');
    await page.waitForTimeout(400);
    const after = await look(page);
    check(
      after.chains === chains0 && after.slave?.on,
      "Slave off, then Cancel: the chain stays, the switch stays on",
      JSON.stringify({ chains0, now: after.chains }),
    );
    await ctx.close();
  }

  // 2. a chat with no plan and no slave: the line and the bar only; Compact, Sleep, Slave on, the middle click.
  {
    const { ctx, page } = await ticketPage({ active: "tab-notes" });
    await page.waitForTimeout(800);
    // The bar's switches and Sleep show while the rail is off screen (lane root, §5.8BI).
    await page.click("#rim-tickets");
    await page.waitForTimeout(700);
    let s = await look(page);
    check(
      !!s.chip && s.sub === `Work · ${s.chip} · context 13 %` && !s.plan,
      "plain: the line leaves out the unknown opening day; no plan, no block",
      JSON.stringify({ sub: s.sub, plan: s.plan }),
    );
    check(
      !s.slave?.on &&
        s.gantt?.disabled &&
        s.gantt.hint === "No plan to chart yet" &&
        !s.compact?.disabled,
      "plain: Slave off, Gantt disabled with its hint, Compact available",
      JSON.stringify({ slave: s.slave, gantt: s.gantt, compact: s.compact?.disabled }),
    );
    await shot(page, "plain");
    // force: Playwright waits for an aria-disabled control to be enabled; the press itself is what is checked.
    await page.click('#ticket-head [data-th-act="gantt"]', { force: true });
    await page.waitForTimeout(400);
    check(!(await look(page)).gv, "plain: a press on the disabled Gantt opens nothing");

    // Compact: the same request as the context panel's COMPACT button.
    const c0 = asked.filter((a) => a.method === "sessions.compact").length;
    await page.click('#ticket-head [data-th-act="compact"]');
    await page.waitForTimeout(900);
    const fromBar = asked.filter((a) => a.method === "sessions.compact").slice(c0);
    const panelBtn = await page.evaluate(() => {
      const b = document.querySelector('#cache-panel [data-cache-act="compact"]');
      if (!b) return "no button";
      if (b.disabled) return `disabled: ${b.title}`;
      b.click();
      return "pressed";
    });
    await page.waitForTimeout(900);
    const fromPanel = asked
      .filter((a) => a.method === "sessions.compact")
      .slice(c0 + fromBar.length);
    check(
      fromBar.length === 1 &&
        fromPanel.length === 1 &&
        JSON.stringify(fromBar[0].params) === JSON.stringify(fromPanel[0].params) &&
        fromBar[0].params?.key === k("notes"),
      "Compact sends exactly the request the context panel's COMPACT sends",
      JSON.stringify({
        bar: fromBar.map((a) => a.params),
        panel: fromPanel.map((a) => a.params),
        panelBtn,
      }),
    );

    // Slave on: the chat menu's area picker, listing the area's other chats; nothing linked until one is picked.
    const chains0 = s.chains;
    await page.click('#ticket-head [data-th-act="slave"]');
    await page.waitForTimeout(400);
    s = await look(page);
    check(
      !!s.menu &&
        s.menu.startsWith("Set conversation slave") &&
        s.menu.includes("Quarterly offer") &&
        !s.menu.includes("Meeting notes") &&
        s.chains === chains0,
      "Slave on: the chat menu's picker of the area's other chats opens, nothing linked yet",
      String(s.menu).slice(0, 160),
    );
    await page.keyboard.press("Escape");
    await page.mouse.click(700, 600);
    await page.waitForTimeout(300);

    // A middle click on a rail card closes that chat; it pastes nothing; on an asleep chip it does nothing.
    await page.click("#rim-tickets");
    await page.waitForTimeout(700);
    const composer = () => page.$eval("#chat-textarea", (e) => e.value);
    await page.getByText("Notes written and sent").first().click({ clickCount: 3 });
    const picked = await page.evaluate(() => String(window.getSelection() ?? "").trim());
    await page.click("#chat-textarea", { button: "middle" });
    await page.waitForTimeout(300);
    const control = await composer();
    check(
      picked.length > 0 && control.includes(picked),
      "control: with text selected, a middle click in the composer pastes it (the paste is real here)",
      `selected "${picked.slice(0, 40)}", composer "${control.slice(0, 40)}"`,
    );
    await page.fill("#chat-textarea", "");
    await page.getByText("Notes written and sent").first().click({ clickCount: 3 });
    await page.focus("#chat-textarea");
    const tabs0 = (await look(page)).tabList;
    const deletes0 = count("sessions.delete");
    await page.click('#tickets-rail [data-tk-tab="tab-done"] .tk-title', { button: "middle" });
    await page.waitForTimeout(900);
    s = await look(page);
    check(
      !s.tabList.includes("tab-done") &&
        s.tabList.length === tabs0.length - 1 &&
        count("sessions.delete") === deletes0 &&
        (await composer()) === "",
      "a middle click on a card closes its chat, deletes nothing, pastes nothing",
      JSON.stringify({ tabs: s.tabList.length, was: tabs0.length, composer: await composer() }),
    );
    const chips = await page.$$eval("#tickets-rail [data-tk-wake]", (e) => e.length);
    await page.focus("#chat-textarea");
    await page.click("#tickets-rail [data-tk-wake]", { button: "middle" });
    await page.waitForTimeout(800);
    const s2 = await look(page);
    check(
      chips > 0 &&
        s2.tabList.length === s.tabList.length &&
        count("sessions.delete") === deletes0 &&
        (await composer()) === "",
      "a middle click on an asleep chip does nothing (no chat woken, nothing deleted, no paste)",
      JSON.stringify({ chips, tabs: s2.tabList.length }),
    );

    // Sleep closes the chat on screen and deletes nothing.
    await page.click("#rim-tickets");
    await page.waitForTimeout(700);
    await page.click('#ticket-head [data-th-act="sleep"]');
    await page.waitForTimeout(900);
    const s3 = await look(page);
    check(
      !s3.tabList.includes("tab-notes") &&
        s3.tabList.length === s2.tabList.length - 1 &&
        count("sessions.delete") === deletes0,
      "Sleep closes the chat on screen's tab and deletes nothing",
      JSON.stringify({ tabs: s3.tabList, deletes: count("sessions.delete") - deletes0 }),
    );
    await ctx.close();
  }

  // 3. the chat on screen is a slave: no Slave switch, a muted line naming its master.
  {
    const { ctx, page } = await ticketPage({ active: "tab-k3" });
    await page.waitForTimeout(600);
    const s = await look(page);
    check(
      !s.slave &&
        s.slaveOf === "slave of Test runner" &&
        /^This fork · \S.* · context \d+ %$/.test(String(s.sub)),
      "slave: no Slave switch, 'slave of' its master instead",
      JSON.stringify({ slaveOf: s.slaveOf, sub: s.sub }),
    );
    await shot(page, "slave");
    await ctx.close();
  }

  // 4. folded by the caret, and still folded after a reload.
  {
    const { ctx, page } = await ticketPage({ active: "tab-offer" });
    await page.waitForTimeout(800);
    await page.click("#ticket-head .th-plan-head");
    // Time for the ui-state mirror to reach the desk file before the reload.
    await page.waitForTimeout(1500);
    let s = await look(page);
    check(
      s.plan?.expanded === "false" &&
        s.plan.rows.length === 0 &&
        flat(s.plan.head) === flat("▸ Plan 2 of 5 done"),
      "folded: the caret folds the block to its head",
      JSON.stringify(s.plan),
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
    await page.waitForTimeout(3500);
    s = await look(page);
    check(
      s.plan?.expanded === "false" && s.plan.rows.length === 0,
      "folded: still folded after a reload (the ui-state choice)",
      JSON.stringify(s.plan?.head),
    );
    await shot(page, "folded");
    await page.click("#ticket-head .th-plan-head");
    await page.waitForTimeout(400);
    const stored = await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["ticket:plan-folds"] ?? null,
    );
    check(
      (await look(page)).plan?.expanded === "true" && stored === null,
      "unfolded again: open, and the choice that agrees with the default is dropped",
      String(stored),
    );
    await ctx.close();
  }

  // 5. every step done: folded by default.
  {
    const { ctx, page } = await ticketPage({ active: "tab-done" });
    await page.waitForTimeout(800);
    const s = await look(page);
    check(
      s.plan?.expanded === "false" && flat(s.plan.head) === flat("▸ Plan 4 of 4 done"),
      "done: every step done, the block is folded by default",
      JSON.stringify(s.plan?.head),
    );
    await shot(page, "done");
    await ctx.close();
  }

  // 6. twelve steps: the list scrolls inside the block, the messages keep a usable height.
  {
    const { ctx, page } = await ticketPage({ active: "tab-long" });
    await page.waitForTimeout(800);
    const s = await look(page);
    check(
      s.plan?.rows.length === 12 &&
        s.plan.list.scrollH > s.plan.list.h + 10 &&
        s.plan.list.h === 160 &&
        s.docScroll <= 0,
      "long: 12 rows, eight show, the list scrolls inside the block and the page does not",
      JSON.stringify(s.plan?.list),
    );
    check(
      s.plan.list.top > 0,
      "long: the list opens scrolled to the step in progress",
      `scrollTop ${s.plan.list.top}`,
    );
    check(
      s.messages.h >= 220,
      "long: the messages keep a usable height",
      `messages ${s.messages.h}px`,
    );
    await shot(page, "long");
    await ctx.close();
  }

  // 7. the area switch off: no line, no bar, no block.
  {
    const { ctx, page } = await ticketPage({ active: "tab-offer", book: bookOf({ on: false }) });
    await page.waitForTimeout(600);
    const s = await look(page);
    check(
      !s.headShown && !s.sub && !s.host && !s.bar && !s.plan,
      "off: no head, no line of facts, no bar, no plan block",
      JSON.stringify({ head: s.headShown, sub: s.sub, host: s.host }),
    );
    await shot(page, "off");
    await ctx.close();
  }

  // 8. the looks.
  for (const theme of ["night", "linen"]) {
    const { ctx, page } = await ticketPage({ theme, active: "tab-offer" });
    await page.waitForTimeout(800);
    const themed = await page.evaluate(() => document.body.classList.contains("look-themed"));
    const s = await look(page);
    check(themed && !!s.bar && !!s.plan, `${theme}: the look is on, bar and plan drawn`);
    await shot(page, theme);
    await ctx.close();
  }

  // 9. narrow, the rail open over the chat: the bar and the plan stop at the rail's edge.
  {
    const { ctx, page } = await ticketPage({
      active: "tab-offer",
      options: { viewport: { width: 1280, height: 800 } },
    });
    await page.click("#rim-tickets");
    await page.waitForTimeout(900);
    const s = await look(page);
    check(
      !!s.rail && !!s.compact && s.compact.box.r <= s.rail.x && s.plan.box.r <= s.rail.x,
      "narrow: with the rail over the chat, the bar (Compact; the rest is on the card) and the plan stay left of it",
      JSON.stringify({ rail: s.rail, compact: s.compact?.box, plan: s.plan?.box }),
    );
    check(
      s.plan.rows.every((r) => !r.titleCut) && s.plan.rows[2].noteCut,
      "narrow: the step titles stay whole, the long note gives way",
      JSON.stringify(s.plan.rows.map((r) => [r.title, r.titleCut, r.noteCut])),
    );
    await shot(page, "narrow");
    await ctx.close();
  }

  // 10. phone: no head row there, so no line and no bar; the plan stays, and the messages keep half the screen.
  {
    const { ctx, page } = await ticketPage({
      active: "tab-offer",
      options: { viewport: { width: 412, height: 900 } },
    });
    await page.waitForTimeout(800);
    const s = await look(page);
    check(
      !s.bar && !s.sub && !!s.plan && s.messages.h >= 450,
      "phone: the bar is left out, the plan stays, the messages keep at least half the screen",
      JSON.stringify({ bar: s.bar, plan: s.plan?.box, messages: s.messages }),
    );
    await shot(page, "phone");
    await ctx.close();
  }
}

// Lane "jobs" (job tickets, mega-chat phase 2, 2026-12-05; tinker-ui.md §5.8BH): writes jobs-working, jobs-done,
// jobs-two-chats, jobs-click, jobs-reload, jobs-removed, jobs-off, jobs-night (1600x1000) and jobs-phone (390x844)
// PNGs, and checks the job cards' groups and order, each kind's lines, chips and bar, the rows under the thinking dots
// still drawn, a child's step following a tool event of its own session, a long job's verdict read from its
// state.json once it leaves the list, the badge, the parent chip, a click (its chat on screen, its work open and in
// view, open only), Enter, a middle click, the memory over a reload (with the gateway's list already empty), ×,
// "clear", the area switch off, the phone drawer and the Night look.
if (LANE === "jobs") {
  const NOW = Date.now();
  const MAIN_KEY = "agent:main:tinker:jevchip1";
  const k = (id) => `agent:main:tinker:${id}`;
  const sub = (id) => `agent:main:subagent:${id}`;
  const MIN = 60_000;
  // [tab id (null: closed), session, title, area, minutes since its last change, model]
  const CHATS = [
    ["tab-main", MAIN_KEY, "🏠 Main", "main", 3, "claude-sonnet-4-6"],
    ["tab-solo", k("solo"), "📚 Supplier research", "research", 2, "claude-opus-4-5"],
    ["tab-a", k("a"), "🧾 Quarterly offer", "work", 4, "claude-opus-4-5"],
    ["tab-b", k("b"), "📝 Release notes", "work", 9, "claude-sonnet-4-6"],
    [null, k("z1"), "🚚 Freight quotes", "work", 700],
    ["tab-f1", k("f1"), "🎂 Birthday plan", "family", 30, "claude-sonnet-4-6"],
  ];
  const AREAS = [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "research", name: "Research", icon: "🔬" },
    { id: "work", name: "Work", icon: "🏭" },
    { id: "family", name: "Family", icon: "👪" },
  ];
  const user = (text, ago) => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: NOW - ago,
  });
  const said = (text, ago, model = "claude-opus-4-5") => ({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: NOW - ago,
    model,
  });
  const tool = (text, name, input, ago, model = "claude-opus-4-5") => ({
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "tool_use", id: `tu-${name}-${ago}`, name, input },
    ],
    timestamp: NOW - ago,
    model,
  });
  const HISTORY = {
    [k("solo")]: [
      user("Find the cheapest pallet supplier and write it up.", 30 * MIN),
      said(
        "**Atlas:** I set three helpers running: prices, the wiki pages and a chapter review.",
        25 * MIN,
      ),
    ],
    [k("a")]: [
      user("Redo the quarterly offer with the new prices.", 40 * MIN),
      said("**Atlas:** Helpers are checking the freight terms and the supplier sheet.", 30 * MIN),
    ],
    [k("b")]: [
      user("Write the release notes for the winter build.", 50 * MIN),
      said("**Atlas:** A helper collects the changelog; another drafts the summary.", 45 * MIN),
    ],
    [sub("c-run")]: [
      user(
        "Compare the prices of the three pallet suppliers and say which is cheapest per unit.",
        23 * MIN,
      ),
      tool(
        "Reading the three price lists.",
        "Read",
        { file_path: "/data/suppliers/b.csv" },
        2 * MIN,
      ),
    ],
    [sub("c-done1")]: [
      user("Check the freight terms of the new carrier.", 15 * MIN),
      tool(
        "Reading the carrier's terms.",
        "Read",
        { file_path: "/data/carrier/terms.pdf" },
        10 * MIN,
      ),
      said("Freight terms checked: the carrier keeps the March prices until June.", 3 * MIN),
    ],
    [sub("c-done2")]: [
      user("Collect the changelog since the autumn build.", 40 * MIN),
      said("The changelog has 14 entries, grouped by plugin.", 20 * MIN, "claude-sonnet-4-6"),
    ],
    [sub("c-fail")]: [
      user("Fetch the supplier's price sheet from the shared drive.", 12 * MIN),
      said("The supplier's sheet could not be opened: access denied.", 6 * MIN),
    ],
    [sub("c-run2")]: [
      user("Draft a five-line summary of the winter build.", 8 * MIN, "gpt-5.4"),
      tool("Drafting.", "Write", { file_path: "/notes/summary.md" }, 1 * MIN, "gpt-5.4"),
    ],
  };
  const child = (id, session, label, model, over = {}) => ({
    id,
    kind: "child",
    label,
    session,
    status: "running",
    model,
    startedAt: NOW - 23 * MIN - 20_000,
    childSessionKey: sub(id),
    ...over,
  });
  /** Every job of the pages below, in the census lists' shapes; each page copies what it needs. */
  const JOBS = {
    cRun: child("c-run", k("solo"), "Compare supplier prices", "claude-opus-4-5"),
    pages: {
      id: "lj-pages",
      label: "pages to the wiki",
      kind: "process",
      session: k("solo"),
      status: "running",
      startedAt: NOW - 41 * MIN,
      updatedAt: NOW,
      intervalMs: 5000,
      current: 120,
      total: 300,
      unit: "pages",
    },
    review: {
      id: "lj-review",
      label: "review the five chapters",
      kind: "agents",
      session: k("solo"),
      status: "running",
      startedAt: NOW - 12 * MIN,
      updatedAt: NOW,
      intervalMs: 5000,
      total: 5,
      agents: [
        { label: "ch1", model: "claude-opus-4-5", status: "done" },
        { label: "ch2", model: "gpt-5.4", status: "done" },
        { label: "ch3", model: "claude-opus-4-5", status: "running" },
        { label: "ch4", model: "gpt-5.4", status: "running" },
        { label: "ch5", model: "claude-opus-4-5", status: "running" },
      ],
    },
    done1: child("c-done1", k("a"), "Check the freight terms", "claude-opus-4-5", {
      status: "done",
      startedAt: NOW - 15 * MIN,
      endedAt: NOW - 3 * MIN,
    }),
    done2: child("c-done2", k("b"), "Collect the changelog", "claude-sonnet-4-6", {
      status: "done",
      startedAt: NOW - 40 * MIN,
      endedAt: NOW - 20 * MIN,
    }),
    fail: child("c-fail", k("a"), "Fetch the supplier sheet", "claude-opus-4-5", {
      status: "failed",
      startedAt: NOW - 12 * MIN,
      endedAt: NOW - 6 * MIN,
    }),
    run2: child("c-run2", k("b"), "Draft the summary", "gpt-5.4", { startedAt: NOW - 8 * MIN }),
    sync: {
      id: "lj-sync",
      label: "sync the docs mirror",
      kind: "process",
      session: k("b"),
      status: "running",
      startedAt: NOW - 5 * MIN,
      updatedAt: NOW,
      intervalMs: 5000,
      current: 3,
      unit: "folders",
    },
  };
  const bookOf = (over = {}) => ({
    v: 1,
    at: NOW - 60_000,
    on: true,
    areas: AREAS,
    tabs: Object.fromEntries(CHATS.filter(([id]) => id).map(([id, , , area]) => [id, area])),
    chats: Object.fromEntries(CHATS.map(([, key, , area]) => [key, area])),
    ...over,
  });
  const asked = [];
  /**
   * The stubbed gateway and page server of one browser context. `jobs` is live: a step edits its lists (a job that
   * ends, a list the gateway empties) and the next poll reads them.
   */
  function stubs(book, active, jobs, clients) {
    const state = {
      collapsed: {},
      flags: {},
      choices: {
        "areas:book": JSON.stringify(book),
        "tab:active": active,
        "tab:seen": JSON.stringify(Object.fromEntries(CHATS.map(([, key]) => [key, { s: NOW }]))),
      },
      tabs: CHATS.filter(([id]) => id).map(([id, sessionKey, title]) => ({
        id,
        sessionKey,
        title,
        isAttached: true,
        titleLocked: true,
        titleKind: "auto",
      })),
    };
    const rows = () =>
      CHATS.map(([, key, title, , mins, model]) => ({
        key,
        sessionKey: key,
        label: title,
        title,
        kind: "direct",
        updatedAt: NOW - mins * 60_000,
        totalTokens: 30_000,
        contextTokens: 200_000,
        modelProvider: "anthropic",
        ...(model ? { model } : {}),
        endedAt: NOW - 3 * 3600_000,
      }));
    const json = (route, body, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    return async (ctx) => {
      await ctx.route("**/api/ui-state", async (route) => {
        const req = route.request();
        if (req.method() === "POST") {
          Object.assign(state, JSON.parse(req.postData() || "{}"));
          return json(route, { ok: true });
        }
        return json(route, state);
      });
      // A running worker writes its state every few seconds: fresh, unless a step stalls it on purpose.
      await ctx.route("**/api/longjob/list**", (route) =>
        json(route, {
          jobs: jobs.longjobs.map((j) => (j.stalledSince ? j : { ...j, updatedAt: Date.now() })),
        }),
      );
      await ctx.route("**/api/longjob/*/state.json", (route) => {
        const id = route.request().url().split("/api/longjob/")[1].split("/")[0];
        asked.push({ method: "state.json", params: { id } });
        const st = jobs.finals[id];
        return st ? json(route, st) : json(route, { error: "no such job" }, 404);
      });
      await ctx.route("**/api/longjob/*/trail**", (route) => {
        const id = route.request().url().split("/api/longjob/")[1].split("/")[0];
        return json(route, {
          id,
          status: "running",
          agents: [],
          log: "120 / 300 pages written\n",
        });
      });
      await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
        clients?.push(ws);
        const server = ws.connectToServer();
        const answer = (id, payload) =>
          ws.send(JSON.stringify({ type: "res", id, ok: true, payload }));
        ws.onMessage((m) => {
          try {
            const f = JSON.parse(String(m));
            if (f.type === "req") {
              asked.push({ method: f.method, params: f.params ?? null });
              if (f.method === "sessions.list") {
                const sessions = rows();
                return answer(f.id, { sessions, count: sessions.length });
              }
              if (f.method === "agent.identity.get") {
                return answer(f.id, { name: "Atlas" });
              }
              if (f.method === "fork.subagents.children") {
                return answer(f.id, { jobs: jobs.children });
              }
              if (f.method === "ccBridge.backgroundTasks") {
                return answer(f.id, { jobs: jobs.background[f.params?.sessionKey] ?? [] });
              }
              if (f.method === "prefrontal.plan.get") {
                return answer(f.id, { plan: null });
              }
              if (f.method === "chat.history") {
                const rowsOf = HISTORY[f.params?.sessionKey];
                if (rowsOf) {
                  const limit = Number(f.params?.limit) || 200;
                  return answer(f.id, {
                    sessionKey: f.params.sessionKey,
                    messages: rowsOf.slice(-limit),
                  });
                }
              }
            }
          } catch {
            /* not JSON */
          }
          server.send(m);
        });
        server.onMessage((m) => ws.send(m));
      });
    };
  }
  const solo = () => ({
    longjobs: [JOBS.pages, JOBS.review],
    children: [JOBS.cRun],
    background: {},
    finals: {
      "lj-pages": { id: "lj-pages", status: "done", updatedAt: NOW },
      "lj-review": { id: "lj-review", status: "failed", updatedAt: NOW },
    },
  });
  const work = () => ({
    longjobs: [JOBS.sync],
    children: [JOBS.done1, JOBS.done2, JOBS.fail, JOBS.run2],
    background: {},
    finals: {},
  });
  /** A page with these chats and jobs, this chat on screen, once the first census poll has drawn a job card. */
  async function jobsPage({
    active = "tab-a",
    jobs = work(),
    book = bookOf(),
    options = {},
    theme = null,
    clients = [],
    waitCards = true,
  } = {}) {
    asked.length = 0;
    const opened = await openPage(options, async (ctx) => {
      await stubs(book, active, jobs, clients)(ctx);
      if (theme) {
        await ctx.addInitScript(
          (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
          theme,
        );
      }
    });
    if (waitCards) {
      await cardsDrawn(opened.page);
    }
    return { ...opened, jobs };
  }
  // The first census poll comes 4 s after load; a card's lines come with the reads it starts.
  const cardsDrawn = (page) =>
    page
      .waitForFunction(
        () =>
          document.querySelector("#tickets-rail [data-tk-job]") &&
          !document.querySelector("#tickets-rail .tk-task--wait"),
        null,
        { timeout: 12_000 },
      )
      .then(
        () => page.waitForTimeout(700).then(() => true),
        () => false,
      );
  const look = (page) =>
    page.evaluate(() => {
      const rail = document.getElementById("tickets-rail");
      const list = rail?.querySelector(".tk-list");
      const order = [...(list?.children ?? [])].flatMap((e) =>
        e.classList.contains("tk-sec")
          ? [`sec:${e.firstChild?.textContent?.trim() ?? ""}`]
          : e.dataset.tkTab
            ? [`chat:${e.dataset.tkTab}`]
            : e.dataset.tkJob
              ? [`job:${e.dataset.tkJob}`]
              : [],
      );
      const jobs = [...(rail?.querySelectorAll("[data-tk-job]") ?? [])].map((c) => ({
        id: c.dataset.tkJob,
        kind: c.dataset.tkJobKind,
        cls: c.className,
        label: c.getAttribute("aria-label"),
        title: c.querySelector(".tk-title")?.textContent.trim(),
        time: c.querySelector(".tk-age")?.textContent.trim() ?? null,
        task: c.querySelector(".tk-task")?.textContent.trim() ?? null,
        live: c.querySelector(".tk-live")?.textContent.trim() ?? null,
        chips: [...c.querySelectorAll(".tk-chip")].map((x) => x.textContent.trim()),
        segs: [...c.querySelectorAll(".tk-seg")].map((x) => x.className.replace(/.*tk-seg--/, "")),
        rm: !!c.querySelector("[data-tk-rm]"),
        stub: c.querySelector(".tk-ico")?.textContent,
        inset: Math.round(
          c.getBoundingClientRect().left - (list?.getBoundingClientRect().left ?? 0),
        ),
        stubBg: getComputedStyle(c.querySelector(".tk-stub")).backgroundColor,
        gauge: !!c.querySelector(".tk-ctx"),
        sleep: !!c.querySelector(".tk-sleep"),
      }));
      const badge = document.querySelector("#rim-tickets .tk-badge");
      const choices = (() => {
        try {
          return JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}");
        } catch {
          return {};
        }
      })();
      return {
        railShown:
          !!rail &&
          getComputedStyle(rail).display !== "none" &&
          getComputedStyle(rail).visibility !== "hidden",
        order,
        jobs,
        head: rail?.querySelector(".tk-count")?.textContent.trim() ?? null,
        clear: !!rail?.querySelector(".tk-sec--done [data-tk-clear]"),
        rows: [...document.querySelectorAll("#messages .job-run")].map((r) => r.dataset.jobId),
        badge:
          badge && !badge.hidden && getComputedStyle(badge).display !== "none"
            ? badge.textContent
            : null,
        active: choices["tab:active"] ?? null,
        stored: (() => {
          try {
            return JSON.parse(localStorage.getItem("tinker.jobTickets") || "null");
          } catch {
            return "broken";
          }
        })(),
      };
    });
  const job = (s, id) => s.jobs.find((j) => j.id === id);
  const trailInView = (page, id) =>
    page.evaluate((jid) => {
      const el = document.querySelector(`#messages [data-job-trail="${jid}"]`);
      const box = document.getElementById("messages")?.getBoundingClientRect();
      if (!el || !box) return { open: false, inView: false };
      const r = el.getBoundingClientRect();
      return {
        open: true,
        inView: r.top < box.bottom - 20 && r.bottom > box.top + 20,
        top: Math.round(r.top),
      };
    }, id);

  // 1. working: one chat, on screen, with a running child, a process job at 40 % and an agents job 2 of 5.
  {
    const clients = [];
    const { ctx, page, jobs } = await jobsPage({ active: "tab-solo", jobs: solo(), clients });
    let s = await look(page);
    check(
      JSON.stringify(s.order) ===
        JSON.stringify([
          "sec:Working",
          "chat:tab-solo",
          "job:lj-pages",
          "job:c-run",
          "job:lj-review",
        ]),
      "working: the chat's card, then its three jobs, oldest first, in Working",
      JSON.stringify(s.order),
    );
    const c = job(s, "c-run");
    const p = job(s, "lj-pages");
    const a = job(s, "lj-review");
    check(
      c?.stub === "↻" &&
        !!c.task?.startsWith("Compare the prices of the three pallet suppliers") &&
        !!c.live &&
        c.live !== "thinking" &&
        c.time === "23m" &&
        c.chips.length === 1 &&
        !c.rm &&
        c.label === "Compare supplier prices, working",
      "working: the child's card has its task, its present step, its model and 23m",
      JSON.stringify(c),
    );
    check(
      p?.live === "120 / 300 pages" &&
        JSON.stringify(p.segs) === JSON.stringify(["job", "todo"]) &&
        p.task === null &&
        p.time === "41m",
      "working: the process card says its progress and draws the job segment",
      JSON.stringify(p),
    );
    check(
      a?.live === "2/5 done" &&
        JSON.stringify(a.segs) === JSON.stringify(["done", "done", "todo", "todo", "todo"]) &&
        a.chips.length === 2,
      "working: the agents card says 2/5 done, one segment per agent, two model chips",
      JSON.stringify(a),
    );
    check(
      s.jobs.every((j) => j.inset >= 8 && !j.gauge && !j.sleep) &&
        s.jobs.every((j) => !j.chips.some((x) => x.startsWith("↳"))),
      "working: job cards are set in, with no gauge, no Sleep and no parent chip (their chat is on screen)",
      JSON.stringify(s.jobs.map((j) => [j.id, j.inset, j.chips])),
    );
    check(
      ["c-run", "lj-pages", "lj-review"].every((id) => s.rows.includes(id)),
      "working: the rows under the thinking dots are still drawn",
      JSON.stringify(s.rows),
    );
    check(s.head === "1 open · 0 asleep", "working: the head counts chats only", s.head);
    await shot(page, "working");
    // A tool call starting in the child's own session moves its step, as a chat card's step moves.
    const readsBefore = asked.filter((q) => q.method === "chat.history").length;
    const stepBefore = c?.live;
    for (const ws of clients) {
      ws.send(
        JSON.stringify({
          type: "event",
          event: "session.tool",
          payload: {
            runId: "run-child-1",
            seq: 1,
            stream: "tool",
            ts: Date.now(),
            sessionKey: sub("c-run"),
            data: {
              phase: "start",
              name: "exec",
              toolCallId: "tc-step-1",
              args: { command: "grep -c pallet /data/suppliers/c.csv" },
            },
          },
        }),
      );
    }
    await page.waitForTimeout(700);
    s = await look(page);
    check(
      !!job(s, "c-run")?.live?.includes("pallet") &&
        job(s, "c-run")?.live !== stepBefore &&
        asked.filter((q) => q.method === "chat.history").length === readsBefore,
      "a tool start in the child's session becomes its card's step, with no read",
      JSON.stringify({ before: stepBefore, after: job(s, "c-run")?.live }),
    );
    // The process job ends well and the agents job fails: they leave the list; their state files say how.
    jobs.longjobs = [];
    await page
      .waitForFunction(
        () =>
          document.querySelector('#tickets-rail [data-tk-job="lj-pages"].tk-jst-done') &&
          document.querySelector('#tickets-rail [data-tk-job="lj-review"].tk-jst-fail'),
        null,
        { timeout: 12_000 },
      )
      .catch(() => {});
    s = await look(page);
    check(
      JSON.stringify(s.order) ===
        JSON.stringify([
          "sec:Needs you",
          "job:lj-review",
          "sec:Working",
          "chat:tab-solo",
          "job:c-run",
          "sec:Done",
          "job:lj-pages",
        ]),
      "a long job that left the list: done goes to Done, failed to Needs you (verdict from its state file)",
      JSON.stringify(s.order),
    );
    check(
      asked.filter((q) => q.method === "state.json").length === 2 &&
        job(s, "lj-pages")?.time === "took 41m" &&
        job(s, "lj-review")?.stub === "✗" &&
        job(s, "lj-review")?.rm === true,
      "each ended long job's state file is read once; the cards say took, ✗ and carry ×",
      JSON.stringify({
        reads: asked.filter((q) => q.method === "state.json").map((q) => q.params.id),
        pages: job(s, "lj-pages"),
      }),
    );
    // Closed rail: the badge counts the failed job, green (no guard hold).
    await page.click("#rim-tickets");
    await page.waitForTimeout(500);
    const badge = await page.evaluate(() => {
      const b = document.querySelector("#rim-tickets .tk-badge");
      return b && !b.hidden
        ? { n: b.textContent, hold: b.classList.contains("tk-badge--hold") }
        : null;
    });
    check(
      badge?.n === "1" && badge.hold === false,
      "the closed rail's badge counts the failed job, not pink",
      JSON.stringify(badge),
    );
    await ctx.close();
  }

  // 2. done: two Done children with their replies, one failed child in Needs you, "clear" in the group's title.
  {
    const { ctx, page } = await jobsPage({ active: "tab-a" });
    const s = await look(page);
    check(
      JSON.stringify(s.order) ===
        JSON.stringify([
          "sec:Needs you",
          "job:c-fail",
          "sec:Working",
          "chat:tab-b",
          "job:c-run2",
          "job:lj-sync",
          "sec:Idle · close?",
          "chat:tab-a",
          "sec:Done",
          "job:c-done1",
          "job:c-done2",
          "sec:Asleep · click to wake",
        ]) && s.clear,
      "done: failed in Needs you, the other chat's jobs in Working, Done newest end first with clear",
      JSON.stringify(s.order),
    );
    const d1 = job(s, "c-done1");
    const d2 = job(s, "c-done2");
    const f = job(s, "c-fail");
    check(
      d1?.task === "Freight terms checked: the carrier keeps the March prices until June." &&
        d1.time === "took 12m" &&
        d1.stub === "✓" &&
        d1.rm &&
        d2?.task === "The changelog has 14 entries, grouped by plugin." &&
        f?.task === "The supplier's sheet could not be opened: access denied." &&
        f.stub === "✗" &&
        f.label === "Fetch the supplier sheet, failed",
      "done: the ended children's cards carry their replies, took, ✓ / ✗ and ×",
      JSON.stringify([d1, d2, f]),
    );
    check(
      s.stored?.ended?.length === 3 &&
        s.stored.ended.every((e) => !("task" in e) && !("text" in e) && !("reply" in e)),
      "done: the page keeps the three ended children in its own storage, without their text",
      JSON.stringify(s.stored?.ended?.map((e) => Object.keys(e))),
    );
    await shot(page, "done");
    await ctx.close();
  }

  // 3. two chats: the jobs of the chat not on screen carry the parent chip. The sync job has made no progress for 12
  // minutes: amber, with the row's stall words as its live line.
  {
    const { ctx, page } = await jobsPage({
      active: "tab-b",
      jobs: {
        ...work(),
        longjobs: [{ ...JOBS.sync, updatedAt: NOW, stalledSince: NOW - 12 * MIN }],
      },
    });
    const s = await look(page);
    const parentOf = (id) => job(s, id)?.chips.find((x) => x.startsWith("↳")) ?? null;
    check(
      parentOf("c-done1") === "↳ Quarterly offer" &&
        parentOf("c-fail") === "↳ Quarterly offer" &&
        parentOf("c-done2") === null &&
        parentOf("c-run2") === null &&
        parentOf("lj-sync") === null,
      "two chats: only the jobs of the chat not on screen carry ↳ and its title",
      JSON.stringify(s.jobs.map((j) => [j.id, j.chips])),
    );
    const stalled = job(s, "lj-sync");
    check(
      !!stalled?.cls.includes("tk-stall") &&
        /^no progress for 1[23]m$/.test(stalled.live ?? "") &&
        stalled.stubBg === "rgb(204, 119, 34)" &&
        s.order.indexOf("job:lj-sync") > s.order.indexOf("sec:Working") &&
        s.order.indexOf("job:lj-sync") < s.order.indexOf("sec:Idle · close?"),
      "stalled: the job stays in Working, amber, its live line the stall words in whole minutes",
      JSON.stringify(stalled),
    );
    await shot(page, "two-chats");
    await ctx.close();
  }

  // 4. click: a Done child of the other chat puts that chat on screen and opens the child's work there, in view.
  {
    const { ctx, page } = await jobsPage({ active: "tab-a" });
    await page.click('#tickets-rail [data-tk-job="c-done2"] .tk-title');
    await page.waitForTimeout(1800);
    let s = await look(page);
    let t = await trailInView(page, "c-done2");
    check(
      s.active === "tab-b" && t.open && t.inView,
      "click: the job's chat comes on screen and its work is open there, in view",
      JSON.stringify({ active: s.active, trail: t }),
    );
    await shot(page, "click");
    // A second click opens only: the work stays open.
    await page.click('#tickets-rail [data-tk-job="c-done2"] .tk-title');
    await page.waitForTimeout(700);
    t = await trailInView(page, "c-done2");
    check(t.open, "click: a second click leaves the work open", JSON.stringify(t));
    // Enter on a long job's card opens its work too.
    await page.focus('#tickets-rail [data-tk-job="lj-sync"]');
    await page.keyboard.press("Enter");
    await page.waitForTimeout(900);
    t = await trailInView(page, "lj-sync");
    check(
      t.open && t.inView,
      "Enter on a long job's card opens its work, in view",
      JSON.stringify(t),
    );
    // A middle click on a job card does nothing: no tab closes, nothing changes on screen.
    const tabsBefore = await page.evaluate(
      () => JSON.parse(localStorage.getItem("tinker-tabs") || "[]").length,
    );
    await page.click('#tickets-rail [data-tk-job="c-fail"] .tk-title', { button: "middle" });
    await page.waitForTimeout(600);
    s = await look(page);
    const tabsAfter = await page.evaluate(
      () => JSON.parse(localStorage.getItem("tinker-tabs") || "[]").length,
    );
    check(
      s.active === "tab-b" && tabsAfter === tabsBefore && !!job(s, "c-fail"),
      "a middle click on a job card does nothing",
      JSON.stringify({ active: s.active, tabsBefore, tabsAfter }),
    );
    await ctx.close();
  }

  // 5. reload: the gateway's list no longer names the ended children; their cards come back from the page's memory.
  {
    const { ctx, page, jobs } = await jobsPage({ active: "tab-a" });
    jobs.children = [JOBS.run2];
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
    await cardsDrawn(page);
    // The remembered cards are drawn before the first census poll; the running ones come with it.
    await page
      .waitForSelector('#tickets-rail [data-tk-job="c-run2"]', { timeout: 10_000 })
      .catch(() => {});
    await page.waitForTimeout(800);
    let s = await look(page);
    check(
      !!job(s, "c-run2") &&
        ["c-done1", "c-done2", "c-fail"].every((id) => !!job(s, id)) &&
        job(s, "c-done1")?.task?.startsWith("Freight terms checked") &&
        job(s, "c-fail")?.cls.includes("tk-jst-fail"),
      "reload: the Done and failed cards are still there, with their replies, after the list forgot them",
      JSON.stringify(s.order),
    );
    await shot(page, "reload");
    // Its work still opens: the child is found in the memory.
    await page.click('#tickets-rail [data-tk-job="c-done1"] .tk-title');
    await page.waitForTimeout(1500);
    const t = await trailInView(page, "c-done1");
    const text = await page.evaluate(
      () => document.querySelector('#messages [data-job-trail="c-done1"]')?.textContent ?? "",
    );
    check(
      t.open && t.inView && text.includes("Freight terms checked"),
      "reload: a remembered child's work still opens from its card",
      JSON.stringify({ t, text: text.slice(0, 120) }),
    );
    // "clear" removes every Done card of this area; the failed one stays.
    await page.click("#tickets-rail [data-tk-clear]");
    await page.waitForTimeout(600);
    s = await look(page);
    check(
      !job(s, "c-done1") &&
        !job(s, "c-done2") &&
        !!job(s, "c-fail") &&
        !s.order.includes("sec:Done"),
      "clear: the Done cards go, the failed one stays, the Done group is gone",
      JSON.stringify(s.order),
    );
    await ctx.close();
  }

  // 6. removed: × on one card; after a reload it stays gone although the 90 s list still names it.
  {
    const { ctx, page } = await jobsPage({ active: "tab-a" });
    await page.hover('#tickets-rail [data-tk-job="c-done1"]');
    await page.click('#tickets-rail [data-tk-rm="c-done1"]');
    await page.waitForTimeout(500);
    let s = await look(page);
    check(
      !job(s, "c-done1") && !!job(s, "c-done2") && s.active === "tab-a",
      "×: the card goes, its chat is not opened",
      JSON.stringify({ order: s.order, active: s.active }),
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
    await cardsDrawn(page);
    await page.waitForTimeout(4500); // one more census poll that still lists the child
    s = await look(page);
    check(
      !job(s, "c-done1") && !!job(s, "c-done2") && !!s.stored?.removed?.["c-done1"],
      "removed: after a reload, with the gateway still listing it, the card stays gone",
      JSON.stringify({ order: s.order, removed: s.stored?.removed }),
    );
    await shot(page, "removed");
    await ctx.close();
  }

  // 7. off: the area switch off: no rail, no job card, the rows under the dots as before, nothing read or stored.
  {
    const { ctx, page } = await jobsPage({
      active: "tab-solo",
      jobs: solo(),
      book: bookOf({ on: false }),
      waitCards: false,
    });
    await page.waitForTimeout(5500);
    const s = await look(page);
    check(
      !s.railShown &&
        s.jobs.length === 0 &&
        ["c-run", "lj-pages", "lj-review"].every((id) => s.rows.includes(id)) &&
        s.stored === null &&
        !asked.some((q) => q.params?.sessionKey === sub("c-run") && q.method === "chat.history"),
      "off: no rail and no card, the rows under the dots are drawn, no memory kept, no child read",
      JSON.stringify({ rail: s.railShown, jobs: s.jobs.length, rows: s.rows, stored: s.stored }),
    );
    await shot(page, "off");
    await ctx.close();
  }

  // 8. phone: the job cards in the right drawer, with the chats'.
  {
    const { ctx, page } = await jobsPage({
      active: "tab-a",
      options: { viewport: { width: 390, height: 844 } },
      waitCards: false,
    });
    await page.click("#phone-tab-panels");
    await cardsDrawn(page);
    const s = await look(page);
    const first = await page.evaluate(
      () => document.querySelector(".right-panels")?.firstElementChild?.id ?? null,
    );
    check(
      first === "tickets-rail" && s.jobs.length === 5 && s.order.includes("sec:Done"),
      "phone: the drawer's first block holds the job cards with the chats'",
      JSON.stringify({ first, order: s.order }),
    );
    await shot(page, "phone");
    await ctx.close();
  }

  // 9. the Night look.
  {
    const { ctx, page } = await jobsPage({ active: "tab-a", theme: "night" });
    const themed = await page.evaluate(() => document.body.classList.contains("look-themed"));
    const s = await look(page);
    check(
      themed && s.jobs.length === 5 && job(s, "c-fail")?.stubBg !== job(s, "c-done1")?.stubBg,
      "night: the look is on; failed and done stubs differ",
      JSON.stringify(s.jobs.map((j) => [j.id, j.stubBg])),
    );
    await shot(page, "night");
    await ctx.close();
  }
}

// Lane "root" (an area's root chat, its mega-chat, 2026-12-05; tinker-ui.md §5.8BI): writes root-mega, root-ticket,
// root-ticket-railshut (1920x1100), root-narrow-mega, root-narrow-ticket (1280x800, the rail shut over the chat),
// root-card, root-rename, root-slave, root-request, root-made, root-renamed (1600x1000), root-phone-mega,
// root-phone-ticket, root-phone-drawer (412x900), root-night-mega, root-night-ticket, root-off and root-thumbs (the two
// views of every look and of the phone at 320 px wide, side by side) PNGs, and checks the two views' heads, the
// composer's words, the state edge, the inset sheet, the slide in and out (none with reduced motion), the ways back (‹,
// the area tab, Escape), Close returning to the root, a reload keeping the ticket, the card's four controls and what each
// does, the root's ⋯ menu and Main's, renaming the area renaming its root, a root made for an area with none (once), a
// ticket filed by a `ticket` request while the mega view stays, the requests a page must drop, and the switch off.
if (LANE === "root") {
  const NOW = Date.now();
  const MAIN_KEY = "agent:main:tinker:jevchip1";
  const k = (id) => `agent:main:tinker:${id}`;
  // [tab id (null: closed), session, title, area, state ("run": a turn runs), minutes since its last change, model]
  const CHATS = [
    ["tab-main", MAIN_KEY, "🏠 Main", "main", "", 3, "claude-sonnet-4-6"],
    ["tab-wroot", k("wroot"), "🏭 Work", "work", "", 5, "claude-opus-4-5"],
    ["tab-offer", k("offer"), "🧾 Quarterly offer", "work", "run", 1, "claude-opus-4-5"],
    ["tab-check", k("check"), "🔍 Price check", "work", "run", 1, "claude-sonnet-4-6"],
    ["tab-notes", k("notes"), "🗓️ Meeting notes", "work", "", 95, "claude-sonnet-4-6"],
    ["tab-done", k("done"), "📦 Packaging specs", "work", "", 40, "claude-sonnet-4-6"],
    [null, k("z1"), "🚚 Freight quotes", "work", "", 700],
    ["tab-f1", k("f1"), "🎂 Birthday plan", "family", "", 30, "claude-sonnet-4-6"],
  ];
  // Sessions the gateway knows that no tab and no area holds yet: the engine's new ticket, and one it must not move.
  const LOOSE = [[k("label"), "🏷️ Label redesign", 2]];
  const AREAS = [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "work", name: "Work", icon: "🏭" },
    { id: "family", name: "Family", icon: "👪" },
  ];
  const CHAINS = [
    {
      master: "tab-offer",
      slave: "tab-check",
      color: 3,
      masterKey: k("offer"),
      slaveKey: k("check"),
    },
  ];
  const user = (text, min) => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: NOW - min * 60_000,
  });
  const said = (text, min) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: NOW - min * 60_000,
    model: "claude-opus-4-5",
  });
  const HISTORY = {
    wroot: [
      user("Get the quarterly offer out this week, and file the packaging specs.", 30),
      said(
        "**Atlas:** Two tickets are open for it: Quarterly offer (drafting, Price check compares the suppliers) and Packaging specs (done, waiting for your read).",
        28,
      ),
      user("Good. What else is waiting in Work?", 6),
      said("**Atlas:** Meeting notes has a result to review. Nothing is held.", 5),
    ],
    offer: [
      user("Redo the quarterly offer with the new prices.", 20),
      said(
        "**Atlas:** The price list is read and the cost per pallet rebuilt; drafting the north warehouse first.",
        2,
      ),
    ],
    notes: [
      user("Write up today's meeting.", 100),
      said("**Atlas:** Notes written. Three decisions, each with an owner.", 95),
    ],
    done: [
      user("Finish the packaging specs.", 60),
      said("**Atlas:** All four specs are written and filed.", 40),
    ],
  };
  const st = (status, title) => ({ status, title });
  const PLANS = {
    offer: {
      status: "in_progress",
      steps: [
        st("done", "Read the new price list"),
        st("done", "Rebuild the cost per pallet"),
        st("in_progress", "Draft the offer"),
        st("pending", "Send it for review"),
      ],
    },
  };
  const bookOf = (over = {}) => ({
    v: 1,
    at: NOW - 60_000,
    on: true,
    areas: AREAS,
    tabs: Object.fromEntries(CHATS.filter(([id]) => id).map(([id, , , area]) => [id, area])),
    chats: Object.fromEntries(CHATS.map(([, key, , area]) => [key, area])),
    roots: { work: k("wroot") },
    ...over,
  });
  const asked = [];
  const patches = () =>
    asked.filter((a) => a.method === "sessions.patch").map((a) => a.params?.cookiePhrase ?? null);
  const count = (method) => asked.filter((a) => a.method === method).length;
  const flat = (t) => String(t ?? "").replace(/\s+/g, "");
  // The engine's requests (GET /api/chain/requests) and the ids the page cleared (DELETE).
  let requests = [];
  const cleared = [];
  const logs = [];
  function stubs({ book, active, sameThread }) {
    const state = {
      collapsed: {},
      flags: {},
      choices: {
        "areas:book": JSON.stringify(book),
        "tab:active": active,
        "loop:chains": JSON.stringify(CHAINS),
        // The root and Price check are read; the other tickets have a result to review.
        "tab:seen": JSON.stringify(
          Object.fromEntries(
            CHATS.map(([id, key]) => [
              key,
              { s: id === "tab-wroot" || id === "tab-check" ? NOW : NOW - 2 * 3600_000 },
            ]),
          ),
        ),
      },
      tabs: CHATS.filter(([id]) => id).map(([id, sessionKey, title]) => ({
        id,
        sessionKey,
        title,
        isAttached: true,
        titleLocked: true,
        titleKind: id === "tab-wroot" ? "manual" : "auto",
      })),
    };
    const rows = () =>
      [...CHATS, ...LOOSE.map(([key, title, mins]) => [null, key, title, null, "", mins])].map(
        ([, key, title, , run, mins, model]) => {
          const row = {
            key,
            sessionKey: key,
            label: title,
            title,
            kind: "direct",
            updatedAt: NOW - mins * 60_000,
            totalTokens: 9_000 + ((mins * 7919) % 150_000),
            contextTokens: 200_000,
            modelProvider: "anthropic",
            endedAt: NOW - mins * 60_000,
          };
          if (model) {
            row.model = model;
          }
          if (run === "run") {
            row.run = { live: true };
          }
          return row;
        },
      );
    return async (ctx) => {
      ctx.on("console", (m) => logs.push(m.text()));
      await ctx.route("**/api/ui-state", async (route) => {
        const req = route.request();
        if (req.method() === "POST") {
          Object.assign(state, JSON.parse(req.postData() || "{}"));
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: '{"ok":true}',
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(state),
        });
      });
      await ctx.route("**/api/chain/requests**", (route) => {
        const req = route.request();
        if (req.method() === "DELETE") {
          const id = new URL(req.url()).searchParams.get("id");
          cleared.push(id);
          requests = requests.filter((r) => r.id !== id);
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: '{"ok":true}',
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ requests }),
        });
      });
      await ctx.route("**/api/gantt/boards", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            boards: [{ session: k("offer"), plan: "/plans/offer.json", title: "Quarterly offer" }],
          }),
        }),
      );
      await ctx.route("**/api/gantt/view**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: '<body style="margin:0;background:#1a140e;color:#e8dcc8;font:14px system-ui;padding:16px">The chart of the quarterly offer (stand-in)</body>',
        }),
      );
      await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
        const server = ws.connectToServer();
        const answer = (id, payload) =>
          ws.send(JSON.stringify({ type: "res", id, ok: true, payload }));
        ws.onMessage((m) => {
          try {
            const f = JSON.parse(String(m));
            if (f.type === "req") {
              asked.push({ method: f.method, params: f.params ?? null });
              if (f.method === "sessions.list") {
                const sessions = rows();
                return answer(f.id, { sessions, count: sessions.length });
              }
              if (f.method === "agent.identity.get") {
                return answer(f.id, { name: "Atlas" });
              }
              if (f.method === "sessions.patch" || f.method === "sessions.delete") {
                return answer(f.id, { ok: true });
              }
              if (f.method === "prefrontal.plan.get") {
                const id = String(f.params?.sessionKey ?? "")
                  .split(":")
                  .pop();
                const p = PLANS[id];
                return answer(f.id, {
                  plan: p
                    ? {
                        sessionKey: f.params.sessionKey,
                        runId: `run-${id}`,
                        intent: id,
                        started: new Date(NOW - 3_600_000).toISOString(),
                        updated: new Date(NOW).toISOString(),
                        status: p.status,
                        currentStep: Math.max(
                          0,
                          p.steps.findIndex((s) => s.status === "in_progress"),
                        ),
                        steps: p.steps,
                      }
                    : null,
                });
              }
              if (f.method === "chat.history") {
                const id = String(f.params?.sessionKey ?? "")
                  .split(":")
                  .pop();
                // sameThread: every chat shows the root's thread, so two pictures differ only by the view.
                const rowsOf = sameThread ? HISTORY.wroot : HISTORY[id];
                if (rowsOf) {
                  return answer(f.id, { sessionKey: f.params.sessionKey, messages: rowsOf });
                }
                return answer(f.id, { sessionKey: f.params.sessionKey, messages: [] });
              }
            }
          } catch {
            /* not JSON */
          }
          server.send(m);
        });
        server.onMessage((m) => ws.send(m));
      });
    };
  }
  async function rootPage({
    active = "tab-wroot",
    book = bookOf(),
    options = {},
    theme = null,
    sameThread = false,
  } = {}) {
    asked.length = 0;
    logs.length = 0;
    const opened = await openPage(
      { viewport: { width: 1920, height: 1100 }, ...options },
      async (ctx) => {
        await stubs({ book, active, sameThread })(ctx);
        if (theme) {
          await ctx.addInitScript(
            (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
            theme,
          );
        }
      },
    );
    await opened.page.waitForTimeout(1500);
    return opened;
  }
  const card = (id) => `#tickets-rail [data-tk-tab="${id}"]`;
  /** Opens a ticket the way he does: a click on its card. */
  async function openCard(page, id) {
    await page.click(card(id));
    await page.waitForTimeout(700);
  }
  const look = (page) =>
    page.evaluate(() => {
      const R = (e) => {
        if (!e) {
          return null;
        }
        const r = e.getBoundingClientRect();
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          r: Math.round(r.right),
          b: Math.round(r.bottom),
        };
      };
      const shown = (e) =>
        !!e &&
        !e.hidden &&
        getComputedStyle(e).display !== "none" &&
        e.getBoundingClientRect().height > 0;
      const col = document.querySelector(".chat-area");
      const head = document.getElementById("chat-head");
      const path = document.getElementById("chat-head-path");
      const btns = document.getElementById("chat-head-btns");
      const sub = document.getElementById("chat-head-sub");
      const bar = document.querySelector("#ticket-head .th-bar");
      const plan = document.querySelector("#ticket-head .th-plan");
      const after = col ? getComputedStyle(col, "::after") : null;
      const visActs = (root, attr) =>
        root
          ? [...root.querySelectorAll(`[${attr}]`)].filter(shown).map((e) => e.getAttribute(attr))
          : [];
      let choices = {};
      try {
        choices = JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}");
      } catch {
        /* none */
      }
      let book = null;
      try {
        book = JSON.parse(choices["areas:book"] || "null");
      } catch {
        /* none */
      }
      let tabsList = [];
      try {
        tabsList = JSON.parse(localStorage.getItem("tinker-tabs") || "[]");
      } catch {
        /* none */
      }
      let chains = -1;
      try {
        chains = JSON.parse(choices["loop:chains"] || "[]").length;
      } catch {
        /* none */
      }
      const rail = document.getElementById("tickets-rail");
      const railShown = !!rail && getComputedStyle(rail).visibility !== "hidden" && shown(rail);
      const ta = document.getElementById("chat-textarea");
      return {
        active: choices["tab:active"] ?? null,
        view: col?.classList.contains("mv")
          ? "mega"
          : col?.classList.contains("tv")
            ? "ticket"
            : null,
        tvSt: col?.dataset.tvSt ?? null,
        col: R(col),
        headShown: shown(head),
        head: R(head),
        path: path ? path.textContent.replace(/\s+/g, " ").trim() : null,
        hasSep: !!path?.querySelector(".chat-head-sep"),
        hasTitle: !!path?.querySelector(".chat-head-chat"),
        mega: shown(path?.querySelector(".chat-head-mega")),
        back: shown(path?.querySelector(".chat-head-back"))
          ? path.querySelector(".chat-head-back").textContent.replace(/\s+/g, " ").trim()
          : null,
        titleFont: path?.querySelector(".chat-head-chat")
          ? getComputedStyle(path.querySelector(".chat-head-chat")).fontSize
          : null,
        headActs: visActs(btns, "data-head-act"),
        sub: shown(sub) ? sub.textContent : null,
        barActs: shown(bar) ? visActs(bar, "data-th-act") : [],
        plan: shown(plan),
        headBg: head ? getComputedStyle(head).backgroundColor : null,
        edge: after ? { w: after.width, bg: after.backgroundColor, content: after.content } : null,
        messages: R(document.getElementById("messages")),
        composer: R(document.querySelector(".chat-input")),
        placeholder: ta?.placeholder ?? null,
        rail: railShown ? R(rail) : null,
        cards: rail
          ? [...rail.querySelectorAll(".tk-w:not(.tk-job)")].map((c) => c.dataset.tkTab)
          : [],
        selCard: rail?.querySelector(".tk-w.tk-sel")?.dataset.tkTab ?? null,
        book: book ? { roots: book.roots ?? null, chats: book.chats, tabs: book.tabs } : null,
        tabs: tabsList.map((t) => ({ id: t.id, key: t.sessionKey, title: t.title })),
        chains,
        menu: document.querySelector(".exec-context-menu")
          ? [...document.querySelectorAll(".exec-context-menu [data-tab-action]")].map(
              (e) => e.dataset.tabAction,
            )
          : null,
      };
    });
  /** The card's control row: shown or not, and each control's words and state. */
  const controls = async (page, id) =>
    !(await page.$(card(id)))
      ? null
      : page.$eval(card(id), (c) => {
          const row = c.querySelector(".tk-ctl");
          return {
            shown: !!row && getComputedStyle(row).display !== "none",
            items: row
              ? [...row.querySelectorAll(".tk-c")].map((b) => ({
                  text: b.textContent.trim(),
                  seen:
                    getComputedStyle(b).visibility !== "hidden" &&
                    b.getBoundingClientRect().width > 0,
                  on: b.getAttribute("aria-checked"),
                  disabled: b.getAttribute("aria-disabled") === "true",
                  hint: b.dataset.hint ?? "",
                }))
              : [],
          };
        });
  const railShot = async (page, name, extra = null) => {
    const r = await page.$eval("#tickets-rail", (e) => {
      const b = e.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: Math.min(b.height, 900) };
    });
    let [x0, y0, x1, y1] = [r.x, r.y, r.x + r.w, r.y + r.h];
    if (extra) {
      x0 = Math.min(x0, extra.x - 8);
      y0 = Math.min(y0, extra.y - 8);
      x1 = Math.max(x1, extra.x + extra.width + 8);
      y1 = Math.max(y1, extra.y + extra.height + 8);
    }
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    await page.screenshot({
      path: join(OUT, `${LANE}-${name}.png`),
      clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
    });
  };

  // 1. the mega view at 1920: the area, the label, ▾; no ›, no title, no ✕, no 📊, no facts, no bar, no plan; no card.
  {
    const { ctx, page } = await rootPage();
    await page.waitForTimeout(600);
    const s = await look(page);
    check(
      s.view === "mega" && s.active === "tab-wroot",
      "mega: the area's root is on screen in the mega view",
      `${s.view} ${s.active}`,
    );
    check(
      flat(s.path) === flat("🏭 Work mega-chat ▾") && s.mega && !s.hasSep && !s.hasTitle,
      "mega: the head says the area's icon and name, then mega-chat, then ▾ (no ›, no chat title)",
      s.path,
    );
    check(
      s.headActs.join(",") === "menu" && !s.sub && s.barActs.length === 0 && !s.plan,
      "mega: no ✕, no 📊, no facts line, no switch bar, no plan block; ⋯ stays",
      JSON.stringify({ acts: s.headActs, sub: s.sub, bar: s.barActs, plan: s.plan }),
    );
    check(
      s.placeholder === "Tell Atlas what you need in Work…",
      "mega: the composer asks what he needs in the area, with the page's agent name",
      s.placeholder,
    );
    check(
      !s.cards.includes("tab-wroot") &&
        s.cards.includes("tab-offer") &&
        s.cards.includes("tab-done"),
      "mega: the root has no card in the rail; its tickets do",
      s.cards.join(","),
    );
    check(
      !!s.messages && !!s.col && Math.abs(s.messages.x - s.col.x) <= 1,
      "mega: the thread runs the full width of the column, as before",
      JSON.stringify({ col: s.col, messages: s.messages }),
    );
    await shot(page, "mega");
    // The root's ⋯: Rename area… and Clone tab; nothing that would move, delete, chain or rename it by itself.
    await page.click('#chat-head-btns [data-head-act="menu"]');
    await page.waitForTimeout(300);
    const m = await look(page);
    check(
      m.menu?.join(",") === "rename-area,clone",
      "mega: the root's ⋯ holds Rename area… and Clone tab only",
      JSON.stringify(m.menu),
    );
    // Rename area… renames the area, and its root with it (stored on the server).
    await page.click('.exec-context-menu [data-tab-action="rename-area"]');
    await page.waitForTimeout(200);
    await page.keyboard.type("🏭 Workshop");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    const r = await look(page);
    const rootTab = r.tabs.find((t) => t.id === "tab-wroot");
    check(
      rootTab?.title === "🏭 Workshop" &&
        patches().includes("🏭 Workshop") &&
        flat(r.path) === flat("🏭 Workshop mega-chat ▾") &&
        r.placeholder === "Tell Atlas what you need in Workshop…",
      "mega: renaming the area renames its root, stored on the server; head and composer follow",
      JSON.stringify({ title: rootTab?.title, patches: patches(), path: r.path }),
    );
    await shot(page, "renamed");
    // Main's own chat: the mega look, but it keeps its menu (Clone, Set conversation slave…), never Move or Delete.
    await page.click('#tab-bar-scroll .area-tab[data-area-id="main"]');
    await page.waitForTimeout(500);
    await page.click('#chat-head-btns [data-head-act="menu"]');
    await page.waitForTimeout(300);
    const h = await look(page);
    check(
      h.active === "tab-main" &&
        h.view === "mega" &&
        h.menu?.join(",") === "clone,chain" &&
        h.placeholder === "Tell Atlas what you need in Main…",
      "main: the home chat is Main's root, in the mega look; its ⋯ keeps Clone and Set conversation slave…",
      JSON.stringify({ active: h.active, view: h.view, menu: h.menu, ph: h.placeholder }),
    );
    await page.keyboard.press("Escape");
    await ctx.close();
  }

  // 2. the ticket view at 1920, the rail open: the paper band, ‹ Work, the large title, facts, Compact, the plan; the
  // state's edge; the sheet inset; the head without the card's controls; the card pressed and its four controls.
  {
    const { ctx, page } = await rootPage();
    // The sheet comes from the rail's side: sample the thread's left edge on every frame after the click.
    const slide = await page.evaluate(async (sel) => {
      const out = [];
      const t0 = performance.now();
      document.querySelector(sel).click();
      const col = document.querySelector(".chat-area");
      const tvIn = col.classList.contains("tv-in");
      await new Promise((done) => {
        const tick = () => {
          const t = performance.now() - t0;
          out.push({
            t: Math.round(t),
            x: Math.round(document.getElementById("messages").getBoundingClientRect().x),
          });
          if (t < 800) {
            requestAnimationFrame(tick);
          } else {
            done();
          }
        };
        requestAnimationFrame(tick);
      });
      return { tvIn, out };
    }, card("tab-offer"));
    // The click draws the chat first (one long frame); the 150 ms slide runs from the first frame after it.
    const rest = slide.out.at(-1).x;
    const from = Math.max(...slide.out.map((f) => f.x));
    const lastFrom = slide.out.findLast((f) => f.x === from).t;
    const atRest = slide.out.find((f) => f.t > lastFrom && f.x === rest)?.t ?? Infinity;
    const between = slide.out.some((f) => f.x < from && f.x > rest);
    check(
      slide.tvIn && from >= rest + 20 && between && atRest - lastFrom <= 260,
      "ticket: the sheet slides in from the rail's side (36 px) and rests in about 150 ms",
      `${atRest - lastFrom} ms; ${slide.out.map((f) => `${f.t}:${f.x}`).join(" ")}`,
    );
    await page.waitForTimeout(500);
    const s = await look(page);
    check(
      s.view === "ticket" && s.active === "tab-offer",
      "ticket: a card's click opens its ticket in the ticket view",
      `${s.view} ${s.active}`,
    );
    check(
      s.back === "‹ Work" &&
        flat(s.path).startsWith(flat("‹ Work 🧾 Quarterly offer")) &&
        s.titleFont === "18px",
      "ticket: the head holds a ‹ Work button, then the ticket's icon and title, large",
      `${s.path} (${s.titleFont})`,
    );
    check(
      !!s.sub && s.sub.startsWith("Work") && s.barActs.join(",") === "compact" && s.plan,
      "ticket: the facts line, Compact and the plan stay in the head",
      JSON.stringify({ sub: s.sub, bar: s.barActs, plan: s.plan }),
    );
    check(
      s.headActs.join(",") === "menu",
      "ticket, rail open: the head carries no ✕, no 📊 (they are on the card); ⋯ stays",
      s.headActs.join(","),
    );
    check(
      s.headBg === "rgb(239, 229, 207)",
      "ticket: the head is the rail's cream paper",
      s.headBg,
    );
    const EDGE = {
      hold: "rgb(200, 69, 127)",
      work: "rgb(79, 143, 176)",
      done: "rgb(107, 142, 35)",
    };
    const cardSt = await page.$eval(card("tab-offer"), (c) =>
      [...c.classList].find((x) => x.startsWith("tk-st-"))?.slice(6),
    );
    check(
      s.edge?.w === "5px" && s.tvSt === cardSt && (!EDGE[s.tvSt] || s.edge.bg === EDGE[s.tvSt]),
      "ticket: the card's state colour runs down the column's left edge, 5 px wide",
      JSON.stringify({ edge: s.edge, view: s.tvSt, card: cardSt }),
    );
    check(
      s.messages.x >= s.col.x + 17 && s.messages.r <= s.col.r - 12 && s.composer.x >= s.col.x + 17,
      "ticket: the thread and the composer sit inset in the column, like a sheet on the desk",
      JSON.stringify({ col: s.col, messages: s.messages, composer: s.composer }),
    );
    check(
      s.placeholder === "Talk to this ticket directly…",
      "ticket: the composer says the ticket is talked to directly",
      s.placeholder,
    );
    const c = await controls(page, "tab-offer");
    check(
      s.selCard === "tab-offer" &&
        c?.shown &&
        c.items.map((i) => i.text).join(",") === "Close,Rename,Slave,Gantt" &&
        c.items.every((i) => i.seen) &&
        c.items[2].on === "true" &&
        c.items[3].on === "false" &&
        !c.items[3].disabled,
      "ticket: the open card is pressed and always shows Close, Rename, Slave (on: it drives a slave) and Gantt",
      JSON.stringify(c.items),
    );
    await shot(page, "ticket");
    // A double click on the title renames nothing while the rail carries Rename.
    const renameBox = () =>
      page.evaluate(() => {
        const a = document.activeElement;
        return a?.tagName === "INPUT" && !a.closest("#tickets-rail") ? a.value : null;
      });
    await page.dblclick("#chat-head-path .chat-head-chat");
    await page.waitForTimeout(250);
    const noBox = await renameBox();
    check(
      noBox === null,
      "ticket, rail open: a double click on the title opens no rename box",
      String(noBox),
    );
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // Gantt on the card: on opens the chart, off goes back to the chat.
    await page.click(`${card("tab-offer")} [data-tk-gantt]`);
    await page.waitForTimeout(600);
    const gOn = await page.evaluate(() => {
      const g = document.getElementById("gantt-view");
      return !!g && !g.hidden;
    });
    await page.click(`${card("tab-offer")} [data-tk-gantt]`);
    await page.waitForTimeout(500);
    const gOff = await page.evaluate(() => {
      const g = document.getElementById("gantt-view");
      return !g || g.hidden;
    });
    check(
      gOn && gOff,
      "card: Gantt on opens the ticket's chart, off goes back to its chat",
      JSON.stringify({ gOn, gOff }),
    );

    // The rail shut by its rim: the head takes back ✕ and 📊, and the bar the Slave and Gantt switches and Sleep.
    await page.click("#rim-tickets");
    await page.waitForTimeout(700);
    const shut = await look(page);
    check(
      !shut.rail &&
        shut.headActs.join(",") === "gantt,menu,close" &&
        shut.barActs.join(",") === "slave,gantt,compact,sleep",
      "ticket, rail shut: the head carries 📊 ⋯ ✕ and the bar Slave, Gantt, Compact and Sleep again",
      JSON.stringify({ rail: shut.rail, head: shut.headActs, bar: shut.barActs }),
    );
    await page.dblclick("#chat-head-path .chat-head-chat");
    await page.waitForTimeout(250);
    const box = await renameBox();
    check(
      box === "Quarterly offer",
      "ticket, rail shut: a double click on the title opens its rename box again",
      String(box),
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    await shot(page, "ticket-railshut");
    await page.click("#rim-tickets");
    await page.waitForTimeout(700);
    const back = await look(page);
    check(
      !!back.rail && back.headActs.join(",") === "menu" && back.barActs.join(",") === "compact",
      "ticket: the rail open again, the controls leave the head for the card",
      JSON.stringify({ head: back.headActs, bar: back.barActs }),
    );

    // The ways back: ‹ Work (the sheet leaves toward the rail first), Escape in an empty composer, the area's tab.
    const out = await page.evaluate(() => {
      document.querySelector("#chat-head-path .chat-head-back").click();
      return document.querySelector(".chat-area").classList.contains("tv-out");
    });
    await page.waitForTimeout(500);
    const b1 = await look(page);
    check(
      out && b1.view === "mega" && b1.active === "tab-wroot",
      "back: ‹ Work slides the sheet out, then the mega-chat is on screen",
      `${out} ${b1.view} ${b1.active}`,
    );
    await openCard(page, "tab-offer");
    await page.click("#chat-textarea");
    await page.keyboard.type("half a thought");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    const kept = await look(page);
    await page.fill("#chat-textarea", "");
    await page.click("#chat-textarea");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    const b2 = await look(page);
    check(
      kept.view === "ticket" && b2.view === "mega" && b2.active === "tab-wroot",
      "back: Escape leaves the ticket when the composer is empty, and not while it holds words",
      `${kept.view} → ${b2.view} ${b2.active}`,
    );
    await openCard(page, "tab-offer");
    await page.click('#tab-bar-scroll .area-tab[data-area-id="work"]');
    await page.waitForTimeout(600);
    const b3 = await look(page);
    check(
      b3.view === "mega" && b3.active === "tab-wroot",
      "back: the area's own tab brings its mega-chat back",
      `${b3.view} ${b3.active}`,
    );

    // Close on the open ticket's card: the chat is closed (nothing deleted), and the root comes back.
    await openCard(page, "tab-notes");
    await page.click(`${card("tab-notes")} [data-tk-sleep]`);
    await page.waitForTimeout(700);
    const closed = await look(page);
    check(
      closed.active === "tab-wroot" &&
        closed.view === "mega" &&
        !closed.tabs.some((t) => t.id === "tab-notes") &&
        count("sessions.delete") === 0,
      "close: Close on the open ticket's card closes it (nothing deleted) and returns to the mega-chat",
      JSON.stringify({
        active: closed.active,
        tabs: closed.tabs.map((t) => t.id),
        deleted: count("sessions.delete"),
      }),
    );

    // "to review" on the area's tab opens a ticket with a result to read (the root is read).
    const pill = await page.$('#tab-bar-scroll [data-area-review="work"]');
    if (pill) {
      const before = await page.evaluate(() => ({
        pill: document
          .querySelector('#tab-bar-scroll [data-area-review="work"]')
          ?.textContent.trim(),
        cards: [...document.querySelectorAll("#tickets-rail .tk-w:not(.tk-job)")].map(
          (c) => `${c.dataset.tkTab}:${[...c.classList].find((x) => x.startsWith("tk-st-"))}`,
        ),
      }));
      await page.click('#tab-bar-scroll [data-area-review="work"]');
      await page.waitForTimeout(600);
      const rv = await look(page);
      check(
        rv.view === "ticket" &&
          rv.active !== "tab-wroot" &&
          ["tab-offer", "tab-done"].includes(rv.active),
        "review: a click on 'to review' opens a ticket with an unread result",
        `${rv.view} ${rv.active} ${JSON.stringify(before)}`,
      );
    } else {
      check(false, "review: the Work tab shows its 'to review' pill");
    }

    // A reload keeps the chat on screen: a ticket stays a ticket.
    await openCard(page, "tab-offer");
    await page.waitForTimeout(800);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
    await page.waitForTimeout(3000);
    const re = await look(page);
    check(
      re.view === "ticket" && re.active === "tab-offer",
      "reload: the ticket on screen stays on screen",
      `${re.view} ${re.active}`,
    );
    await ctx.close();
  }

  // 3. reduced motion: no slide in, no slide out.
  {
    const { ctx, page } = await rootPage({ options: { reducedMotion: "reduce" } });
    const inCls = await page.evaluate((sel) => {
      document.querySelector(sel).click();
      return document.querySelector(".chat-area").classList.contains("tv-in");
    }, card("tab-offer"));
    await page.waitForTimeout(300);
    const outNow = await page.evaluate(() => {
      document.querySelector("#chat-head-path .chat-head-back").click();
      return document.querySelector(".chat-area").classList.contains("mv");
    });
    check(
      !inCls && outNow,
      "reduced motion: the ticket opens and leaves with no slide",
      JSON.stringify({ inCls, outNow }),
    );
    await ctx.close();
  }

  // 4. the card's four controls: hover, rename in place, the slave picker at the card.
  {
    const { ctx, page } = await rootPage({ options: { viewport: { width: 1600, height: 1000 } } });
    await page.mouse.move(5, 500);
    await page.waitForTimeout(200);
    const idle = await controls(page, "tab-notes");
    check(
      !!idle && !idle.shown,
      "card: a card that is not open and not idle hides its controls until hover or focus",
      JSON.stringify(idle),
    );
    await page.hover(card("tab-done"));
    await page.waitForTimeout(250);
    const c = await controls(page, "tab-done");
    check(
      c?.shown &&
        c.items.map((i) => i.text).join(",") === "Close,Rename,Slave,Gantt" &&
        c.items.every((i) => i.seen) &&
        c.items[2].on === "false" &&
        c.items[3].disabled &&
        c.items[3].hint === "No plan to chart yet",
      "card: on hover, Close, Rename, Slave (off) and Gantt (unavailable: no plan to chart yet)",
      JSON.stringify(c.items),
    );
    await railShot(page, "card");
    // Rename in place: Enter saves, locked and stored on the server like the head's rename.
    await page.click(`${card("tab-done")} [data-tk-rename]`);
    await page.waitForTimeout(200);
    await page.keyboard.type("Packaging specs v2");
    const field = await page.$eval(`${card("tab-done")} .tk-rename`, (e) => ({
      focused: document.activeElement === e,
      value: e.value,
    }));
    check(
      field.focused && field.value === "Packaging specs v2",
      "rename: the card's title becomes a field, focused",
      JSON.stringify(field),
    );
    await railShot(page, "rename");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    let s = await look(page);
    const done = s.tabs.find((t) => t.id === "tab-done");
    const renamed = done?.title ?? "";
    check(
      renamed.endsWith(" Packaging specs v2") && patches()[0] === "📦 Packaging specs v2",
      "rename: Enter saves the words and stores the name on the server (the icon then fits the words, as the head's rename does)",
      JSON.stringify({ title: renamed, patches: patches() }),
    );
    await page.hover(card("tab-done"));
    await page.click(`${card("tab-done")} [data-tk-rename]`);
    await page.waitForTimeout(200);
    await page.keyboard.type("something else");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    s = await look(page);
    check(
      s.tabs.find((t) => t.id === "tab-done")?.title === renamed && s.view === "mega",
      "rename: Escape leaves the name as it was (and the mega-chat stays on screen)",
      s.tabs.find((t) => t.id === "tab-done")?.title,
    );
    // Slave off → the "Set conversation slave…" picker at the card: the area's other tickets, never the root.
    await page.hover(card("tab-done"));
    await page.click(`${card("tab-done")} [data-tk-slave]`);
    await page.waitForTimeout(300);
    const pick = await page.evaluate(() => {
      const m = document.querySelector(".exec-context-menu");
      if (!m) {
        return null;
      }
      const r = m.getBoundingClientRect();
      return {
        ids: [...m.querySelectorAll("[data-slave-tab]")].map((e) => e.dataset.slaveTab),
        box: { x: r.x, y: r.y, width: r.width, height: r.height },
      };
    });
    const btn = await page.$eval(`${card("tab-done")} [data-tk-slave]`, (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, b: r.bottom };
    });
    check(
      !!pick &&
        !pick.ids.includes("tab-wroot") &&
        !pick.ids.includes("tab-done") &&
        pick.ids.includes("tab-notes") &&
        Math.abs(pick.box.y - (btn.b + 4)) <= 2,
      "slave: the picker opens at the card, lists the area's other tickets, never the root",
      JSON.stringify({ pick, btn }),
    );
    await railShot(page, "slave", pick?.box ?? null);
    await page.click('.exec-context-menu [data-slave-tab="tab-notes"]');
    await page.waitForTimeout(500);
    s = await look(page);
    const sw = await controls(page, "tab-done");
    check(
      s.chains === 2 && sw?.items[2]?.on === "true",
      "slave: picking a ticket links the chain; the card's Slave switch is on",
      JSON.stringify({ chains: s.chains, slave: sw?.items[2] }),
    );
    await ctx.close();
  }

  // 5. touch (no hover): every chat card shows its controls.
  {
    const { ctx, page } = await rootPage({
      options: { viewport: { width: 1600, height: 1000 }, hasTouch: true, isMobile: true },
    });
    const noHover = await page.evaluate(() => matchMedia("(hover: none)").matches);
    const all = [];
    for (const id of ["tab-offer", "tab-check", "tab-done"]) {
      const c = await controls(page, id);
      if (c) {
        all.push(c.shown && c.items.every((i) => i.seen));
      }
    }
    check(
      noHover && all.length > 0 && all.every(Boolean),
      "touch: with no hover, every chat card shows its controls",
      JSON.stringify({ noHover, all }),
    );
    await ctx.close();
  }

  // 6. a ticket filed by the engine: it opens in its area, the mega-chat stays on screen; bad requests are dropped.
  {
    const { ctx, page } = await rootPage({ options: { viewport: { width: 1600, height: 1000 } } });
    cleared.length = 0;
    requests = [
      {
        id: "a1b2c3d4e5f6",
        op: "ticket",
        masterKey: k("wroot"),
        slaveKey: k("label"),
        title: "🏷️ Label redesign",
        at: new Date().toISOString(),
      },
      {
        id: "b1b2c3d4e5f6",
        op: "ticket",
        masterKey: k("nobody"),
        slaveKey: k("ghost"),
        at: new Date().toISOString(),
      },
      {
        id: "c1b2c3d4e5f6",
        op: "ticket",
        masterKey: k("wroot"),
        slaveKey: k("f1"),
        at: new Date().toISOString(),
      },
      {
        id: "d1b2c3d4e5f6",
        op: "ticket",
        masterKey: k("wroot"),
        slaveKey: k("done"),
        title: "Not this name",
        at: new Date().toISOString(),
      },
    ];
    await page
      .waitForFunction(
        () => document.querySelector("#tickets-rail")?.textContent.includes("Label redesign"),
        null,
        { timeout: 12_000 },
      )
      .catch(() => {});
    await page.waitForTimeout(1200);
    const s = await look(page);
    const label = s.tabs.find((t) => t.key === k("label"));
    check(
      s.view === "mega" && s.active === "tab-wroot",
      "request: the mega-chat stays on screen while the engine's ticket opens",
      `${s.view} ${s.active}`,
    );
    check(
      !!label &&
        label.title === "🏷️ Label redesign" &&
        s.book?.chats?.[k("label")] === "work" &&
        s.cards.includes(label.id),
      "request: the new ticket opens as a tab of Work, its title set, its card in the rail",
      JSON.stringify({ label, filed: s.book?.chats?.[k("label")] }),
    );
    check(
      !s.tabs.some((t) => t.key === k("ghost")) &&
        s.book?.chats?.[k("f1")] === "family" &&
        s.tabs.find((t) => t.id === "tab-done")?.title === "📦 Packaging specs" &&
        s.chains === 1,
      "request: an unknown root, a chat of another area and a ticket already open are left as they are; no chain drawn",
      JSON.stringify({
        f1: s.book?.chats?.[k("f1")],
        done: s.tabs.find((t) => t.id === "tab-done")?.title,
        chains: s.chains,
      }),
    );
    const dropped = logs.filter((l) => l.startsWith("[chain-requests] ticket dropped")).length;
    check(
      ["a1b2c3d4e5f6", "b1b2c3d4e5f6", "c1b2c3d4e5f6", "d1b2c3d4e5f6"].every((id) =>
        cleared.includes(id),
      ) && dropped === 2,
      "request: every request is cleared; the two that cannot apply log one line each",
      JSON.stringify({ cleared, dropped }),
    );
    await shot(page, "request");
    // An area with no root yet: its tab makes one, titled with the area's name and stored on the server; once.
    await page.click('#tab-bar-scroll .area-tab[data-area-id="family"]');
    await page.waitForTimeout(800);
    const f = await look(page);
    const tail = (key) =>
      String(key ?? "")
        .split(":")
        .pop();
    const fr = f.tabs.find(
      (t) => !!f.book?.roots?.family && tail(t.key) === tail(f.book.roots.family),
    );
    check(
      f.view === "mega" &&
        !!fr &&
        fr.title === "👪 Family" &&
        f.active === fr.id &&
        patches().includes("👪 Family") &&
        flat(f.path) === flat("👪 Family mega-chat ▾"),
      "made: Family had no root; its tab makes one, titled 👪 Family, stored, on screen",
      JSON.stringify({
        root: f.book?.roots?.family,
        tab: fr,
        active: f.active,
        patches: patches(),
      }),
    );
    await shot(page, "made");
    const n = f.tabs.length;
    await page.click('#tab-bar-scroll .area-tab[data-area-id="work"]');
    await page.waitForTimeout(500);
    await page.click('#tab-bar-scroll .area-tab[data-area-id="family"]');
    await page.waitForTimeout(600);
    const f2 = await look(page);
    check(
      f2.tabs.length === n && f2.active === fr?.id,
      "made: a second visit makes no second root",
      `${n} → ${f2.tabs.length}`,
    );
    await ctx.close();
  }

  // 7. narrow (1280): the rail starts shut over the chat, so a ticket's head carries the controls.
  {
    const { ctx, page } = await rootPage({ options: { viewport: { width: 1280, height: 800 } } });
    const m = await look(page);
    check(
      m.view === "mega" && m.headActs.join(",") === "menu",
      "narrow: the mega view, as at 1920",
      `${m.view} ${m.headActs}`,
    );
    await shot(page, "narrow-mega");
    await ctx.close();
  }
  {
    const { ctx, page } = await rootPage({
      active: "tab-offer",
      options: { viewport: { width: 1280, height: 800 } },
    });
    await page.waitForTimeout(400);
    const t = await look(page);
    check(
      t.view === "ticket" &&
        !t.rail &&
        t.headActs.join(",") === "gantt,menu,close" &&
        t.barActs.join(",") === "slave,gantt,compact,sleep",
      "narrow: the rail shut, the ticket's head and bar carry ✕ 📊 Slave Gantt Sleep",
      JSON.stringify({ rail: t.rail, head: t.headActs, bar: t.barActs }),
    );
    await shot(page, "narrow-ticket");
    await page.click("#rim-tickets");
    await page.waitForTimeout(800);
    const o = await look(page);
    check(
      !!o.rail && o.headActs.join(",") === "menu" && o.barActs.join(",") === "compact",
      "narrow: the rail opened over the chat, the controls move to the card",
      JSON.stringify({ head: o.headActs, bar: o.barActs }),
    );
    await ctx.close();
  }

  // 8. phone: the mega view keeps the phone's headless chat; a ticket shows one line with ‹ Work; the drawer's cards.
  let phoneMegaPng;
  let phoneTicketPng;
  {
    const { ctx, page } = await rootPage({ options: { viewport: { width: 412, height: 900 } } });
    const m = await look(page);
    check(
      m.view === "mega" && !m.headShown && m.placeholder === "Tell Atlas what you need in Work…",
      "phone: the mega view, no head row, the area's words in the composer",
      JSON.stringify({ view: m.view, head: m.headShown, ph: m.placeholder }),
    );
    phoneMegaPng = await page.screenshot({ path: join(OUT, `${LANE}-phone-mega.png`) });
    await ctx.close();
  }
  {
    const { ctx, page } = await rootPage({
      active: "tab-offer",
      options: { viewport: { width: 412, height: 900 } },
    });
    await page.waitForTimeout(400);
    const t = await look(page);
    check(
      t.view === "ticket" &&
        t.headShown &&
        t.back === "‹ Work" &&
        t.head.h === 40 &&
        !t.sub &&
        t.headActs.length === 0,
      "phone: a ticket shows one 40 px line, ‹ Work then the title (the slave strip on it when chained)",
      JSON.stringify({ head: t.head, back: t.back, path: t.path, acts: t.headActs }),
    );
    const strip = await page.evaluate(() => {
      const mid = document.getElementById("chat-head-mid");
      return !!mid && getComputedStyle(mid).display !== "none" && mid.textContent.trim().length > 0;
    });
    check(
      strip,
      "phone: the chained ticket keeps the slave strip on its line, as the phone did before",
      String(strip),
    );
    phoneTicketPng = await page.screenshot({ path: join(OUT, `${LANE}-phone-ticket.png`) });
    await page.click("#phone-tab-panels");
    await page.waitForTimeout(900);
    const sel = await controls(page, "tab-offer");
    check(
      !!sel?.shown &&
        sel.items.every((i) => i.seen) &&
        sel.items.map((i) => i.text).join(",") === "Close,Rename,Slave,Gantt",
      "phone: in the drawer, the open ticket's card carries its four controls",
      JSON.stringify(sel),
    );
    await shot(page, "phone-drawer");
    await ctx.close();
  }
  // 8b. phone (2026-12-05, the chat menu folds an area's chats under its mega-chat): the chat
  // menu folds Work's tickets under its mega-chat row, and unfolds them.
  {
    const { ctx, page } = await rootPage({
      options: { viewport: { width: 412, height: 900 }, hasTouch: true },
    });
    await page.click("#phone-chat-btn");
    await page.waitForTimeout(500);
    const rowsOf = () =>
      page.$$eval("#phone-sheet .phone-sheet-list > *", (els) =>
        els.map((e) =>
          e.classList.contains("phone-sheet-area")
            ? `#${e.dataset.phoneArea}`
            : (e.dataset.phoneTab ?? "tools"),
        ),
      );
    const open = await rowsOf();
    const workOpen = open.slice(
      open.indexOf("#work") + 1,
      open.findIndex((x, i) => i > open.indexOf("#work") && x.startsWith("#")),
    );
    const fold = '#phone-sheet [data-phone-tab="tab-wroot"] [data-phone-fold="work"]';
    check(
      workOpen[0] === "tab-wroot" && workOpen.length > 1 && (await page.$(fold)) !== null,
      "phone menu: Work's mega-chat row comes first and carries the fold ▾",
      workOpen.join(","),
    );
    await page.screenshot({ path: join(OUT, `${LANE}-phone-menu-open.png`) });
    await page.tap(fold);
    await page.waitForTimeout(300);
    const shut = await rowsOf();
    const workShut = shut.slice(
      shut.indexOf("#work") + 1,
      shut.findIndex((x, i) => i > shut.indexOf("#work") && x.startsWith("#")),
    );
    const count = await page
      .$eval(`${fold} .phone-fold-count`, (e) => e.textContent)
      .catch(() => null);
    const sheetOpen = await page.evaluate(() =>
      document.body.classList.contains("phone-sheet-open"),
    );
    check(
      workShut.join(",") === "tab-wroot" && count === String(workOpen.length - 1) && sheetOpen,
      "phone menu: folded, Work shows only its mega-chat with ▸ N, the menu stays open",
      JSON.stringify({ rows: workShut, count, sheetOpen }),
    );
    check(
      shut.length === open.length - (workOpen.length - 1),
      "phone menu: the other areas keep every chat",
      `${open.length} → ${shut.length}`,
    );
    await page.screenshot({ path: join(OUT, `${LANE}-phone-menu-folded.png`) });
    await page.tap(fold);
    await page.waitForTimeout(300);
    check(
      (await rowsOf()).join(",") === open.join(","),
      "phone menu: ▸ unfolds the same rows in the same order",
      "",
    );
    await ctx.close();
  }

  // 9. one other look: Night, both views.
  {
    const { ctx, page } = await rootPage({
      theme: "night",
      options: { viewport: { width: 1600, height: 1000 } },
    });
    const themed = await page.evaluate(() => document.body.classList.contains("look-themed"));
    await shot(page, "night-mega");
    await openCard(page, "tab-offer");
    const t = await look(page);
    check(
      themed && t.view === "ticket" && t.headBg !== "rgb(239, 229, 207)",
      "night: the ticket view takes the look's own surfaces, not the cream",
      t.headBg,
    );
    await shot(page, "night-ticket");
    await ctx.close();
  }

  // 10. the switch off: the page as before (no view classes, the old placeholder, no card controls).
  {
    const { ctx, page } = await rootPage({ active: "tab-offer", book: bookOf({ on: false }) });
    const s = await look(page);
    const ctl = await page.$$eval(
      ".tk-ctl",
      (e) => e.filter((x) => x.getClientRects().length > 0).length,
    );
    check(
      s.view === null && !s.headShown && s.placeholder === "Message..." && ctl === 0,
      "off: no mega or ticket view, no head, the composer says Message..., no card controls",
      JSON.stringify({ view: s.view, head: s.headShown, ph: s.placeholder, ctl }),
    );
    await shot(page, "off");
    await ctx.close();
  }

  // 11. at a glance: each look's two views (and the phone's) shrunk to 320 px wide must differ. Both chats show the same
  // thread here, and the ticket has no plan, so what differs is the view alone (the phone pair is the real one).
  {
    const LOOKS = ["original", "linen", "sage", "mist", "night", "ink"];
    const pairs = [];
    for (const theme of LOOKS) {
      const { ctx, page } = await rootPage({
        theme,
        sameThread: true,
        options: { viewport: { width: 1600, height: 1000 } },
      });
      const mega = await page.screenshot();
      // A ticket with no plan and no slave: what differs is the view's own chrome, not a plan block.
      await openCard(page, "tab-done");
      await page.mouse.move(5, 990);
      await page.waitForTimeout(300);
      const ticket = await page.screenshot();
      pairs.push({ name: theme, mega, ticket });
      await ctx.close();
    }
    pairs.push({ name: "phone", mega: phoneMegaPng, ticket: phoneTicketPng });
    const ctx = await browser.newContext({
      viewport: { width: 760, height: 600 },
      deviceScaleFactor: 1,
    });
    const page = await ctx.newPage();
    await page.setContent("<!doctype html><html><body></body></html>");
    const res = await page.evaluate(
      async (list) => {
        const load = (b64) =>
          new Promise((ok, no) => {
            const i = new Image();
            i.addEventListener("load", () => ok(i));
            i.addEventListener("error", no);
            i.src = `data:image/png;base64,${b64}`;
          });
        const px = (img) => {
          const c = document.createElement("canvas");
          c.width = 320;
          c.height = Math.round((img.height * 320) / img.width);
          const g = c.getContext("2d");
          g.drawImage(img, 0, 0, c.width, c.height);
          return { c, d: g.getImageData(0, 0, c.width, c.height).data };
        };
        document.body.innerHTML = "";
        document.body.style.cssText =
          "margin:0;padding:10px;background:#222;color:#eee;font:12px system-ui";
        const out = [];
        for (const p of list) {
          const a = px(await load(p.mega));
          const b = px(await load(p.ticket));
          let sum = 0;
          for (let i = 0; i < a.d.length; i += 4) {
            sum +=
              Math.abs(a.d[i] - b.d[i]) +
              Math.abs(a.d[i + 1] - b.d[i + 1]) +
              Math.abs(a.d[i + 2] - b.d[i + 2]);
          }
          const diff = sum / (a.d.length / 4) / 3;
          out.push({ name: p.name, diff: Math.round(diff * 10) / 10 });
          const row = document.createElement("div");
          row.style.cssText = "display:flex;gap:10px;align-items:flex-start;margin-bottom:10px";
          const label = document.createElement("div");
          label.style.width = "60px";
          label.textContent = `${p.name} (${out.at(-1).diff})`;
          row.append(label, a.c, b.c);
          document.body.append(row);
        }
        return out;
      },
      pairs.map((p) => ({
        name: p.name,
        mega: p.mega.toString("base64"),
        ticket: p.ticket.toString("base64"),
      })),
    );
    for (const r of res) {
      check(
        r.diff >= 6,
        `glance: ${r.name}: the two views differ at 320 px (mean difference per channel)`,
        String(r.diff),
      );
    }
    await page.screenshot({ path: join(OUT, `${LANE}-thumbs.png`), fullPage: true });
    await ctx.close();
  }
}

check(pageErrors.length === 0, "no page errors", pageErrors.slice(0, 3).join(" | "));
await browser.close();
stopGateway();
console.log(failures.length ? `\n${failures.length} FAIL` : "\nall PASS");
process.exit(failures.length ? 1 : 0);
