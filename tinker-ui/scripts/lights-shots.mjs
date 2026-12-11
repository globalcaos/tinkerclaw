#!/usr/bin/env node
/**
 * lights-shots: pictures of the two lights at the window's bottom-left corner (the gateway lamp and Jev's ring,
 * 2026-12-05, src/status-lights.ts), with no real gateway. It serves a built tinker-ui through the same stand-in as
 * mega2-shots.mjs (e2e/jev-chip/mock-gateway.mjs) and puts a Playwright WebSocket route between the page and it, which
 * lets this script take the gateway down and bring it back, send `jev.status` events the stand-in cannot (the
 * `fallback` field), and answer `amygdala2.status` so the guard's dot shows in the top bar.
 *
 *   node tinker-ui/scripts/lights-shots.mjs --dist tinker-ui/dist --out <dir> [--port 18996]
 *
 * Writes lights-default, lights-state-* (one 3x crop per state), lights-corner-3x, lights-hover-gateway,
 * lights-hover-jev, lights-timeline-closed, lights-exec-open, lights-night, lights-linen, lights-phone-drawer,
 * lights-phone-tap and lights-topbar PNGs, and checks what a picture cannot show: that nothing covers a light and a
 * light covers no control, the hover sentences, the try count, down after the fast re-dial minute, reduced motion.
 * Prints PASS/FAIL; exit 1 on a FAIL. CHROME=<path> picks the browser; default /usr/bin/google-chrome when present.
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
const OUT = resolve(arg("out", "/tmp/lights-shots"));
const PORT = Number(arg("port", "18996"));
const BASE = `http://127.0.0.1:${PORT}/tinker/`;
const CHROME =
  process.env.CHROME ||
  (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
mkdirSync(OUT, { recursive: true });

const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
  if (!ok) {
    failures.push(what);
  }
};

// ── the stand-in gateway (mega2-shots' own) ──
const gw = spawn(
  process.execPath,
  [join(here, "../e2e/jev-chip/mock-gateway.mjs"), "--port", String(PORT), "--dist", DIST],
  { stdio: ["ignore", "inherit", "inherit"] },
);
process.on("exit", () => gw.kill("SIGTERM"));
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(BASE)).ok) {
      break;
    }
  } catch {
    /* not up yet */
  }
  await new Promise((r) => setTimeout(r, 200));
}
const setJev = (body) =>
  fetch(`http://127.0.0.1:${PORT}/__mock/jev`, { method: "POST", body: JSON.stringify(body) });

const AMY_STATUS = {
  ts: Date.now(),
  state: "working",
  line: "Working · 3 checks · 0 held · 0 asked · €0.001 today",
  mode: "enforce",
  floorActive: true,
  seams: { prompt: { lastTs: 1 }, pre: { lastTs: 1 }, post: { lastTs: 1 }, stop: { lastTs: null } },
  rules: { n: 47, version: 12 },
  judge: { lastMs: 280, errors: 0 },
  spendEurToday: 0.001,
  checksToday: 3,
  heldToday: 0,
  askedToday: 0,
  waitingForYou: 0,
  notesDropped: 0,
};

/** The route between a page and the stand-in: `down` refuses every dial, `event` speaks to every open page. */
function gatewayLine() {
  const line = { down: false, sockets: new Set() };
  line.install = (ctx) =>
    ctx.routeWebSocket(/^ws:\/\/127\.0\.0\.1:\d+\/?$/, (ws) => {
      if (line.down) {
        ws.close();
        return;
      }
      line.sockets.add(ws);
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        let f;
        try {
          f = JSON.parse(String(m));
        } catch {
          server.send(m);
          return;
        }
        if (
          f?.type === "req" &&
          (f.method === "amygdala2.status" || f.method === "amygdala2.feed")
        ) {
          const payload = f.method === "amygdala2.status" ? AMY_STATUS : { status: AMY_STATUS };
          ws.send(JSON.stringify({ type: "res", id: f.id, ok: true, payload }));
          return;
        }
        server.send(m);
      });
      server.onMessage((m) => ws.send(m));
      ws.onClose(() => line.sockets.delete(ws));
    });
  line.cut = () => {
    line.down = true;
    for (const ws of line.sockets) {
      ws.close();
    }
    line.sockets.clear();
  };
  line.restore = () => {
    line.down = false;
  };
  line.event = (event, payload) => {
    for (const ws of line.sockets) {
      ws.send(JSON.stringify({ type: "event", event, payload }));
    }
  };
  return line;
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];

async function openPage(options = {}, before = async () => {}) {
  const line = gatewayLine();
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    ...options,
  });
  await line.install(ctx);
  await before(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#gw-lamp", { state: "attached", timeout: 20_000 });
  await page.waitForSelector('#gw-lamp[data-gw-state="connected"]', {
    state: "attached",
    timeout: 20_000,
  });
  await page.waitForTimeout(2000);
  return { ctx, page, line };
}

const shot = (page, name, clip) =>
  page.screenshot({ path: join(OUT, `lights-${name}.png`), ...(clip ? { clip } : {}) });
const settle = (page, ms = 500) => page.waitForTimeout(ms);

/** Where the lights are, and whether each light is the top thing at its own centre. */
const lightsAt = (page) =>
  page.evaluate(() => {
    const box = (el) => {
      if (!el) {
        return null;
      }
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height };
    };
    const host = document.getElementById("status-lights");
    const lamp = document.getElementById("gw-lamp");
    const ring = document.querySelector("#status-lights .jev-ring");
    const ringSvg = ring?.querySelector("svg");
    const onTop = (el) => {
      if (!el) {
        return null;
      }
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && (hit === el || el.contains(hit));
    };
    return {
      host: box(host),
      lamp: box(lamp),
      ring: box(ringSvg),
      lampOnTop: onTop(lamp),
      ringOnTop: ring ? onTop(ring) : null,
      lampState: lamp?.dataset.gwState,
      lampHint: lamp?.dataset.hint,
      ringClass: ring?.className ?? null,
      ringHint: ring?.dataset.hint ?? null,
      innerH: innerHeight,
    };
  });

/** Every visible control whose box meets the lights' box (the lights must cover none). */
const coveredBy = (page) =>
  page.evaluate(() => {
    const host = document.getElementById("status-lights").getBoundingClientRect();
    // What shows of a box: clipped by every scrolling or clipping ancestor's inner box.
    const shown = (el) => {
      let { left, top, right, bottom } = el.getBoundingClientRect();
      for (let a = el.parentElement; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.overflowX === "visible" && cs.overflowY === "visible") {
          continue;
        }
        const ar = a.getBoundingClientRect();
        const l = ar.left + a.clientLeft;
        const t = ar.top + a.clientTop;
        left = Math.max(left, l);
        top = Math.max(top, t);
        right = Math.min(right, l + a.clientWidth);
        bottom = Math.min(bottom, t + a.clientHeight);
      }
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    };
    const meets = (r) =>
      r.width > 0 &&
      r.height > 0 &&
      r.left < host.right &&
      r.right > host.left &&
      r.top < host.bottom &&
      r.bottom > host.top;
    const sel =
      "button, a, input, select, textarea, [role=button], .rim-handle, .nav-btn, .ct-col, .ct-bar, .ct-ts, .ct-legend-anchor, .ct-empty";
    return [...document.querySelectorAll(sel)]
      .filter((el) => !el.closest("#status-lights"))
      .filter((el) => getComputedStyle(el).visibility !== "hidden" && meets(shown(el)))
      .map((el) => el.id || el.className || el.tagName);
  });

const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;
const mid = (b) => b.y + b.h / 2;

// ── 1. default: connected, Jev on, the timeline open ──
await setJev({ state: "armed", keySource: "file" });
const { ctx, page } = await openPage();
await page.waitForSelector("#status-lights .jev-ring--on", { state: "attached", timeout: 10_000 });
await settle(page);
await shot(page, "default");
let at = await lightsAt(page);
check(at.lampState === "connected", "the lamp is green: connected", at.lampHint);
check(
  /^Gateway: connected since \d\d:\d\d$/.test(at.lampHint),
  "its hover says since when",
  at.lampHint,
);
check(/jev-ring--on/.test(at.ringClass ?? ""), "the Jev ring is on", at.ringClass);
check(
  near(at.lamp.x, 10) && near(at.innerH - at.lamp.b, 8),
  "the lamp sits 10 px from the left edge and 8 px from the bottom",
  JSON.stringify(at.lamp),
);
check(
  near(at.lamp.w, 18) && near(at.ring.w, 8),
  "lamp 18 px (14 + bezel), ring 8 px",
  `${at.lamp.w}/${at.ring.w}`,
);
check(
  at.ring.x > at.lamp.r && near(mid(at.ring), mid(at.lamp), 0.6),
  "the ring is right of the lamp, on its middle line",
  `lamp mid ${mid(at.lamp)}, ring mid ${mid(at.ring)}`,
);
check(at.host.r <= 48, "both stay inside the 48 px left column", `${at.host.r}`);
check(at.lampOnTop && at.ringOnTop, "nothing covers either light (timeline open)");
let covered = await coveredBy(page);
check(covered.length === 0, "the lights cover no control (timeline open)", covered.join(","));
const strip = await page.evaluate(() => {
  const t = document.querySelector(".context-timeline");
  return {
    contentLeft: t.getBoundingClientRect().left + t.clientLeft,
    bg: getComputedStyle(t).backgroundImage,
  };
});
check(
  strip.contentLeft >= 48,
  "the timeline's content starts right of the left column",
  String(strip.contentLeft),
);
// The stand-in has no model calls, so the strip says "No LLM calls yet". Bars drawn with the strip's own classes show
// where real ones would sit: the first one, and one scrolled to the far left, must stay clear of the lights.
const saved = await page.evaluate(() => {
  const t = document.querySelector(".context-timeline");
  const before = t.innerHTML;
  const group = (n) =>
    `<div class="ct-group">${Array.from({ length: n }, (_, i) => `<div class="ct-col"><div class="ct-bar-area"><div class="ct-bar" style="height:${40 + i * 15}px;background:#c19a6b"></div></div><div class="ct-ts">10:0${i}</div></div>`).join("")}</div>`;
  t.innerHTML = Array.from({ length: 14 }, () => group(3)).join("");
  return before;
});
await settle(page, 200);
covered = await coveredBy(page);
check(covered.length === 0, "with bars in the strip, the lights cover none", covered.join(","));
await shot(page, "timeline-bars", { x: 0, y: 1000 - 240, width: 520, height: 240 });
await page.evaluate(() => {
  document.querySelector(".context-timeline").scrollLeft = 300;
});
await settle(page, 200);
covered = await coveredBy(page);
check(covered.length === 0, "scrolled, no bar slides under the lights", covered.join(","));
await shot(page, "timeline-bars-scrolled", { x: 0, y: 1000 - 240, width: 520, height: 240 });
await page.evaluate((html) => {
  const t = document.querySelector(".context-timeline");
  t.innerHTML = html;
  t.scrollLeft = 0;
}, saved);
const words = await page.evaluate(() =>
  document.getElementById("status-lights").textContent.trim(),
);
check(words === "", "no words on screen", JSON.stringify(words));

// the 3x corner and each state, in their own 3x context
const { ctx: zctx, page: zpage, line: zline } = await openPage({ deviceScaleFactor: 3 });
const corner = { x: 0, y: 1000 - 44, width: 64, height: 44 };
const stateShot = (name) => shot(zpage, `state-${name}`, corner);
await zpage.waitForSelector("#status-lights .jev-ring--on", { state: "attached" });
await settle(zpage);
await shot(zpage, "corner-3x", { x: 0, y: 1000 - 90, width: 200, height: 90 });
await stateShot("connected-jev-on");

const jevStates = [
  ["jev-checking", { state: "unverified", keySource: "file" }, /jev-ring--checking/],
  ["jev-paused", { state: "armed", keySource: "file", breakerOpen: true }, /jev-ring--paused/],
  ["jev-off", { state: "dormant" }, /jev-ring--off/],
  ["jev-refused", { state: "rejected", keySource: "file" }, /jev-ring--refused/],
];
for (const [name, body, cls] of jevStates) {
  await setJev(body);
  await settle(zpage, 700);
  const s = await lightsAt(zpage);
  check(cls.test(s.ringClass ?? ""), `${name}: the ring's class`, s.ringClass);
  await stateShot(name);
}
// The stand-in judge: an event the stand-in gateway cannot send yet, so the route sends it.
const since = Date.now() - 4 * 60_000;
zline.event("jev.status", {
  state: "armed",
  on: true,
  breakerOpen: true,
  keySource: "file",
  reason: "ok",
  since,
  lastProbe: null,
  enables: ["safety checks"],
  tokenFile: "/home/demo/.openclaw/jev/token",
  line: "Jev: on — paused for a moment after errors",
  fallback: { active: true, judge: "Sonnet", since },
});
await settle(zpage, 700);
at = await lightsAt(zpage);
check(
  /jev-ring--fallback/.test(at.ringClass ?? ""),
  "fallback: the ring's lower half is filled",
  at.ringClass,
);
check(
  /^Jev is not answering\. Sonnet judges in its place since \d\d:\d\d\./.test(at.ringHint ?? ""),
  "fallback: the hover names the stand-in and since when",
  at.ringHint?.split("\n")[0],
);
const fillColor = await zpage.evaluate(
  () => getComputedStyle(document.querySelector(".jev-ring-fill")).fill,
);
check(fillColor === "rgb(217, 119, 87)", "fallback: filled in #D97757", fillColor);
await stateShot("jev-fallback");

// The gateway goes down: reconnecting (amber, pulsing, the try), then down past the minute (red, no glow).
zline.cut();
await settle(zpage, 2500);
at = await lightsAt(zpage);
check(at.lampState === "reconnecting", "a dropped gateway: reconnecting", at.lampHint);
const tryN = Number(/try (\d+)$/.exec(at.lampHint ?? "")?.[1] ?? 0);
check(tryN >= 2, "its hover counts the tries", at.lampHint);
const pulse = await zpage.evaluate(() => ({
  face: getComputedStyle(document.getElementById("gw-lamp"), "::before").animationName,
  dur: getComputedStyle(document.getElementById("gw-lamp"), "::before").animationDuration,
}));
check(
  pulse.face === "gw-lamp-pulse" && pulse.dur === "1.2s",
  "reconnecting pulses every 1.2 s",
  JSON.stringify(pulse),
);
await stateShot("reconnecting");
await zpage.waitForTimeout(61_000);
at = await lightsAt(zpage);
check(at.lampState === "down", "past the fast re-dial minute: down", at.lampHint);
check(
  /^Gateway: no connection since \d\d:\d\d\nTrying again every 2 s\.$/.test(at.lampHint ?? ""),
  "down: since when, and that it keeps trying",
  JSON.stringify(at.lampHint),
);
const downLook = await zpage.evaluate(() => {
  const s = getComputedStyle(document.getElementById("gw-lamp"));
  return { anim: s.animationName, shadow: s.boxShadow };
});
check(
  downLook.anim === "none" && downLook.shadow.startsWith("rgba(0, 0, 0, 0) 0px 0px 7px 2px"),
  "down: steady, no glow",
  JSON.stringify(downLook),
);
await stateShot("down");
zline.restore();
await zpage.waitForSelector('#gw-lamp[data-gw-state="connected"]', {
  state: "attached",
  timeout: 10_000,
});
check(true, "the gateway back: green again");
await zctx.close();

// ── 2. hover ──
await setJev({ state: "armed", keySource: "file" });
await settle(page, 700);
await page.hover("#gw-lamp");
await settle(page, 400);
const hint = () =>
  page.evaluate(() => {
    const h = document.getElementById("global-hint");
    const r = h.getBoundingClientRect();
    return {
      text: h.textContent,
      opacity: getComputedStyle(h).opacity,
      x: r.left,
      b: r.bottom,
      w: r.width,
    };
  });
let h = await hint();
check(
  h.opacity === "1" && h.text.startsWith("Gateway: connected since"),
  "hovering the lamp shows its sentence",
  h.text,
);
await shot(page, "hover-gateway");
await shot(page, "hover-gateway-zoom", { x: 0, y: 1000 - 120, width: 360, height: 120 });
await page.hover("#status-lights .jev-ring");
await settle(page, 400);
h = await hint();
check(h.opacity === "1" && h.text === "Jev: on", "hovering the ring shows Jev's line", h.text);
await shot(page, "hover-jev");
await setJev({ state: "dormant" });
await settle(page, 700);
await page.mouse.move(800, 500);
await page.hover("#status-lights .jev-ring");
await settle(page, 400);
h = await hint();
check(
  h.text.split("\n").length >= 2 && h.text.includes("/home/demo/.openclaw/jev/token"),
  "the ring's tooltip holds several lines (the token help too)",
  JSON.stringify(h.text),
);
await shot(page, "hover-jev-off-zoom", { x: 0, y: 1000 - 160, width: 360, height: 160 });
await page.mouse.move(800, 500);
await setJev({ state: "armed", keySource: "file" });
await settle(page, 700);

// ── 3. the top bar: the guard's dot alone ──
const top = await page.evaluate(() => {
  const c = document.querySelector(".topbar-controls").getBoundingClientRect();
  return {
    gwStatus: !!document.getElementById("gw-status"),
    gwLabel: !!document.getElementById("gw-label"),
    chip: !!document.querySelector("#amy-dot-host .jev-chip, #amy-dot-host .jev-ring"),
    dot: !!document.querySelector("#amy-dot-host .amy-dot"),
    text: document.querySelector(".topbar").textContent,
    clip: (() => {
      const t = document.querySelector(".topbar").getBoundingClientRect();
      return { x: Math.max(0, c.right - 480), y: t.top, width: 480 + 8, height: t.height };
    })(),
  };
});
check(!top.gwStatus && !top.gwLabel, "the top bar has no gateway status any more");
check(!top.chip, "the top bar has no Jev chip any more");
check(top.dot, "the guard's dot stays in the top bar");
check(
  !/Connected|Connecting|Disconnected/.test(top.text),
  "no 'Connected' in the top bar",
  top.text.slice(0, 80),
);
await shot(page, "topbar", top.clip);

// ── 4. the timeline closed: the corner is the column's foot ──
await page.click("#rim-timeline");
await settle(page, 600);
await shot(page, "timeline-closed");
at = await lightsAt(page);
const foot = await page.evaluate(() => {
  const s = document.getElementById("nav-settings")?.getBoundingClientRect();
  return s ? { b: s.bottom, t: s.top } : null;
});
check(
  !!foot && foot.b <= at.host.y,
  "the settings button ends above the lights",
  JSON.stringify({ foot, lights: at.host }),
);
check(at.lampOnTop && at.ringOnTop, "nothing covers either light (timeline closed)");
covered = await coveredBy(page);
check(covered.length === 0, "the lights cover no control (timeline closed)", covered.join(","));

// ── 5. exec open (timeline closed, then open again) ──
await page.click("#rim-exec");
await settle(page, 700);
await shot(page, "exec-open");
at = await lightsAt(page);
check(at.lampOnTop && at.ringOnTop, "nothing covers either light (exec open)");
covered = await coveredBy(page);
check(covered.length === 0, "the lights cover no control (exec open)", covered.join(","));
await page.click("#rim-timeline");
await settle(page, 600);
await shot(page, "exec-open-timeline-open");
at = await lightsAt(page);
check(at.lampOnTop && at.ringOnTop, "nothing covers either light (exec and timeline open)");
covered = await coveredBy(page);
check(
  covered.length === 0,
  "the lights cover no control (exec and timeline open)",
  covered.join(","),
);
await page.click("#rim-exec");
await settle(page, 400);
await ctx.close();

// ── 6. reduced motion: no pulse ──
{
  const { ctx: rctx, page: rpage, line: rline } = await openPage({ reducedMotion: "reduce" });
  rline.cut();
  await settle(rpage, 1500);
  const r = await rpage.evaluate(() => ({
    state: document.getElementById("gw-lamp").dataset.gwState,
    face: getComputedStyle(document.getElementById("gw-lamp"), "::before").animationName,
    glow: getComputedStyle(document.getElementById("gw-lamp")).animationName,
  }));
  check(
    r.state === "reconnecting" && r.face === "none" && r.glow === "none",
    "reduced motion: no pulse",
    JSON.stringify(r),
  );
  await rctx.close();
}

// ── 7. the looks: the bezel takes the frame colour, the lit colours stay ──
for (const theme of ["night", "linen"]) {
  const { ctx: lctx, page: lpage } = await openPage({}, (c) =>
    c.addInitScript(
      (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
      theme,
    ),
  );
  await lpage.waitForSelector("#status-lights .jev-ring", { state: "attached", timeout: 10_000 });
  await settle(lpage);
  const look = await lpage.evaluate(() => {
    const lamp = document.getElementById("gw-lamp");
    const s = getComputedStyle(lamp);
    return {
      themed: document.body.classList.contains("look-themed"),
      bezel: s.borderTopColor,
      accent2: getComputedStyle(document.documentElement).getPropertyValue("--accent2").trim(),
      lit: s.getPropertyValue("--lamp-lit").trim(),
    };
  });
  check(
    look.themed && look.lit === "#55d466",
    `${theme}: the lamp stays green`,
    JSON.stringify(look),
  );
  await shot(lpage, theme);
  console.log(`  ${theme} bezel ${look.bezel} (accent2 ${look.accent2})`);
  await lctx.close();
}
// the 3x corner of each look, in a 3x context
for (const theme of ["night", "linen"]) {
  const { ctx: lctx, page: lpage } = await openPage({ deviceScaleFactor: 3 }, (c) =>
    c.addInitScript(
      (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
      theme,
    ),
  );
  await lpage.waitForSelector("#status-lights .jev-ring", { state: "attached", timeout: 10_000 });
  await settle(lpage);
  await shot(lpage, `${theme}-corner-3x`, { x: 0, y: 1000 - 60, width: 120, height: 60 });
  await lctx.close();
}

// ── 8. the phone: the lights at the left drawer's foot, a tap says the sentence ──
{
  const { ctx: pctx, page: ppage } = await openPage({
    viewport: { width: 412, height: 900 },
    hasTouch: true,
  });
  check(
    await ppage.evaluate(() => document.body.classList.contains("phone")),
    "phone mode at 412 px",
  );
  await ppage.waitForSelector("#status-lights .jev-ring", { state: "attached", timeout: 10_000 });
  await ppage.tap("#phone-tab-nav");
  await settle(ppage, 600);
  const p = await ppage.evaluate(() => {
    const lights = document.getElementById("status-lights");
    const r = lights.getBoundingClientRect();
    const tabs = [...document.querySelectorAll(".phone-rim-tab")]
      .filter((t) => !t.hidden)
      .map((t) => t.getBoundingClientRect());
    return {
      inDrawer: !!lights.closest("nav.sidebar .phone-drawer-tools"),
      last: lights.parentElement?.lastElementChild === lights,
      onScreen: r.width > 0 && r.left >= 0 && r.bottom <= innerHeight,
      clearOfTabs: tabs.every(
        (t) => !(t.left < r.right && t.right > r.left && t.top < r.bottom && t.bottom > r.top),
      ),
      chip: !!document.querySelector(".jev-chip"),
    };
  });
  check(p.inDrawer && p.last, "the lights sit at the drawer's foot, last", JSON.stringify(p));
  check(p.onScreen && p.clearOfTabs, "on screen, clear of the edge tabs", JSON.stringify(p));
  await shot(ppage, "phone-drawer");
  const drawerWidth = await ppage.evaluate(
    () => document.querySelector("nav.sidebar").getBoundingClientRect().width,
  );
  await ppage.tap("#gw-lamp");
  await settle(ppage, 300);
  const said = await ppage.evaluate(() => {
    const s = document.getElementById("status-say");
    return { hidden: s.hidden, text: s.textContent };
  });
  check(
    !said.hidden && said.text.startsWith("Gateway: connected"),
    "a tap on the lamp says its sentence",
    said.text,
  );
  const widths = await ppage.evaluate(() => {
    const h = getComputedStyle(document.getElementById("global-hint"));
    return {
      drawer: document.querySelector("nav.sidebar").getBoundingClientRect().width,
      hint: { visibility: h.visibility, opacity: h.opacity },
    };
  });
  check(
    widths.drawer <= drawerWidth + 0.5,
    "the sentence does not widen the drawer",
    `${drawerWidth} → ${widths.drawer}`,
  );
  check(
    widths.hint.visibility === "hidden" || widths.hint.opacity === "0",
    "no page tooltip on top of the sentence (a real tap)",
    JSON.stringify(widths.hint),
  );
  await shot(ppage, "phone-tap");
  await ppage.waitForTimeout(3200);
  check(
    await ppage.evaluate(() => document.getElementById("status-say").hidden),
    "and the sentence goes after about 3 s",
  );
  await pctx.close();
}

check(pageErrors.length === 0, "no page errors", pageErrors.slice(0, 3).join(" | "));
await browser.close();
console.log(failures.length ? `\n${failures.length} FAILED` : "\nALL PASS");
process.exit(failures.length ? 1 : 0);
