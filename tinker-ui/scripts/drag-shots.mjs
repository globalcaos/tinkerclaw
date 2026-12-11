#!/usr/bin/env node
/**
 * drag-shots: pictures of dragging in area mode (2026-12-05, mega-chat phase 2, tinker-ui.md §5.8BD/§5.8BE), with no
 * real gateway. It serves a built tinker-ui through the same stand-in as mega2-shots.mjs (e2e/jev-chip/mock-gateway.mjs),
 * puts a Playwright WebSocket route between the page and it to answer sessions.list with neutral example chats (the
 * Projects panel lane's set), and serves its own desk file (/api/ui-state, with tinker-prod-ui's newer-book rule), so
 * what the page saves can be read back. Every drag is driven with real mouse input (down, moves past the 4 px threshold,
 * up) at 1600x1000.
 *
 *   node tinker-ui/scripts/drag-shots.mjs --dist tinker-ui/dist --out <dir> [--port 18993]
 *
 * Writes drag-area-mid, drag-area-after, drag-area-main, drag-row-mid, drag-row-after, drag-pair, drag-row-to-area,
 * drag-click, drag-folds, drag-middle and drag-off PNGs, and checks what a picture cannot show: the order saved in the
 * desk file and in the tab list, Esc, Main staying put, a click after a drag, the closed rows, touch. Prints PASS/FAIL;
 * exit 1 on a FAIL. CHROME=<path> picks the browser; default /usr/bin/google-chrome when present.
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
const OUT = resolve(arg("out", "/tmp/drag-shots"));
const PORT = Number(arg("port", "18993"));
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

// ── the chats (the Projects panel lane's neutral set) ──
const NOW = Date.now();
const MAIN_KEY = "agent:main:tinker:jevchip1";
const k = (id) => `agent:main:tinker:${id}`;
// [tab id (null: closed), session, title, area, state, minutes since its last change]
const CHATS = [
  ["tab-main", MAIN_KEY, "🏠 Main", "main", "", 3],
  ["tab-inbox", k("inbox"), "📬 Inbox sorting", "main", "", 40],
  ["tab-w1", k("w1"), "🧾 Quarterly offer, second revision", "work", "", 5],
  ["tab-w2", k("w2"), "📊 Supplier comparison", "work", "", 30],
  ["tab-w3", k("w3"), "🗓️ Meeting notes", "work", "", 90],
  [null, k("w4"), "📦 Packaging specs", "work", "", 120],
  [null, k("w5"), "🧮 Cost model", "work", "", 1500],
  [null, k("w9"), "🔍 Price check", "work", "", 300],
  ["tab-f1", k("f1"), "🎂 Birthday plan", "family", "new", 25],
  ["tab-f2", k("f2"), "🏖️ Summer trip", "family", "", 200],
  ["tab-k1", k("k1"), "🧪 Test runner", "fork", "", 2],
  ["tab-k3", k("k3"), "🧰 Build fix", "fork", "", 1],
  ["tab-k2", k("k2"), "📝 Release notes", "fork", "", 15],
  [null, k("k4"), "🗂️ Old refactor", "fork", "", 4000],
  ["tab-r1", k("r1"), "📚 Paper notes", "research", "", 4],
  ["tab-r2", k("r2"), "🔭 Survey of methods", "research", "", 60],
  ["tab-h1", k("h1"), "🏃 Training plan", "health", "", 700],
];
const SYSTEM_ROWS = [
  { key: "agent:main:cron:1a2b3c4d-0000-4000-8000-000000000001", label: "Nightly backup" },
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
// Two pairs: Test runner drives Build fix (both open, side by side in the tab list, as a link leaves them); the offer
// drives Price check (closed).
const CHAINS = [
  { master: "tab-k1", slave: "tab-k3", color: 1, masterKey: k("k1"), slaveKey: k("k3") },
  { master: "tab-w1", slave: "tab-w9-closed", color: 3, masterKey: k("w1"), slaveKey: k("w9") },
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

/** The desk file: what the page posts is kept (an older area book never replaces a newer one) and served back. */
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
    book: () => JSON.parse(state.choices["areas:book"]),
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

const asked = [];
const rowsNow = () => [
  ...CHATS.map(([, key, title, , st, mins]) => ({
    key,
    sessionKey: key,
    label: title,
    title,
    kind: "direct",
    updatedAt: NOW - mins * 60_000,
    totalTokens: 1000 * (mins % 97) + 4200,
    model: "mock-model",
    ...(st === "new" ? { endedAt: NOW - 20 * 60_000 } : { endedAt: NOW - 3 * 3600_000 }),
  })),
  ...SYSTEM_ROWS.map((r) => ({
    ...r,
    sessionKey: r.key,
    kind: "direct",
    updatedAt: NOW - 3600_000,
  })),
];

/** Between the page and the stand-in: sessions.list gets the chats above; every request is noted in `asked`. */
async function gateway(ctx) {
  await ctx.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${PORT}`), (ws) => {
    const server = ws.connectToServer();
    const methodOf = new Map();
    ws.onMessage((m) => {
      try {
        const f = JSON.parse(String(m));
        if (f.type === "req") {
          methodOf.set(f.id, f.method);
          asked.push({ method: f.method, params: f.params });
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
        if (method === "agent.identity.get") {
          ws.send(JSON.stringify({ type: "res", id: f.id, ok: true, payload: { name: "Atlas" } }));
          return;
        }
      } catch {
        /* not JSON */
      }
      ws.send(m);
    });
  });
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];

async function dragPage(book, active = "tab-k1") {
  const desk = deskFile(book, active);
  const ctx = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
  });
  await desk.attach(ctx);
  await gateway(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
  await page.waitForTimeout(4000);
  return { ctx, page, desk };
}

const shot = (page, name) => page.screenshot({ path: join(OUT, `drag-${name}.png`) });
const wait = (page, ms = 300) => page.waitForTimeout(ms);
const box = async (page, sel) => {
  const b = await page.locator(sel).first().boundingBox();
  if (!b) {
    throw new Error(`no box for ${sel}`);
  }
  return b;
};
const at = (b, fx = 0.5, fy = 0.5) => ({ x: b.x + b.width * fx, y: b.y + b.height * fy });
/** A real mouse drag: down, a move past the 4 px threshold, the way to `to`; up unless `hold`. */
async function drag(page, from, to, { hold = false } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 7, from.y + 3, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await wait(page, 150);
  if (!hold) {
    await page.mouse.up();
    await wait(page, 400);
  }
}
const barAreas = (page) =>
  page.$$eval("#tab-bar-scroll [data-area-id]", (els) => els.map((e) => e.dataset.areaId));
const panelHeads = (page) =>
  page.$$eval("#sessions-list [data-proj-area-head]", (els) =>
    els.map((e) => e.dataset.projAreaHead),
  );
const areaLine2 = (page, id) =>
  page.$eval(`#tab-bar-scroll [data-area-id="${id}"] .area-l2`, (e) =>
    e.textContent.replace(/\s+/g, " ").trim(),
  );
/** The open units of an area's list, each as its rows' session keys. */
// The area's mega-chat (§5.8BI) always heads its list and never moves, so the units here are the area's tickets.
const openUnits = (page, area) =>
  page.$$eval(
    `#sessions-list [data-proj-area="${area}"] > .session-row:not(.proj-root), #sessions-list [data-proj-area="${area}"] > .proj-pair`,
    (els) =>
      els.map((u) =>
        (u.matches(".session-row") ? [u] : [...u.querySelectorAll(".session-row")]).map(
          (r) => r.dataset.sessionKey,
        ),
      ),
  );
const savedTabIds = (page) =>
  page.evaluate(() =>
    (JSON.parse(localStorage.getItem("tinker-tabs") || "[]") || []).map((t) => t.id),
  );
const rowSel = (area, id) =>
  `#sessions-list [data-proj-area="${area}"] .session-row[data-session-key="${k(id)}"]`;
const short = (keys) => keys.map((u) => u.map((x) => x.split(":").pop()).join("+")).join(",");
const activeArea = (page) =>
  page.$eval("#tab-bar-scroll .area-tab.tab-active", (e) => e.dataset.areaId).catch(() => null);

// 1. An area tab: dragged, held in the air, dropped; Esc; Main stays first; a click after a drag still opens.
{
  const { ctx, page, desk } = await dragPage(bookOf());
  check(
    (await barAreas(page)).join(",") === AREAS.map((a) => a.id).join(","),
    "area mode: one tab per area, in the book's order",
    (await barAreas(page)).join(","),
  );

  // Esc puts a dragged area back.
  await drag(
    page,
    at(await box(page, '[data-area-id="garden"]')),
    at(await box(page, '[data-area-id="work"]'), 0.2),
    {
      hold: true,
    },
  );
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await wait(page, 400);
  check(
    (await barAreas(page)).join(",") === AREAS.map((a) => a.id).join(",") &&
      (await page.$$eval(".tab-drag-ghost, .tab-drop-indicator", (e) => e.length)) === 0,
    "Esc during an area tab's drag: nothing moves, no ghost or marker left",
    (await barAreas(page)).join(","),
  );

  // Garden to the leading half of Family: in the air.
  await drag(
    page,
    at(await box(page, '[data-area-id="garden"]')),
    at(await box(page, '[data-area-id="family"]'), 0.2),
    { hold: true },
  );
  const mid = await page.evaluate(() => {
    const ind = document.querySelector("#tab-bar-scroll .tab-drop-indicator");
    const ghost = document.querySelector(".tab-drag-ghost");
    return {
      before: ind?.nextElementSibling?.dataset.areaId ?? null,
      ghost: ghost ? getComputedStyle(ghost).opacity : null,
      ghostArea: ghost?.dataset.areaId ?? null,
      lifted: document
        .querySelector('#tab-bar-scroll [data-area-id="garden"]')
        ?.classList.contains("tab-dragging"),
    };
  });
  check(
    mid.before === "family" && mid.ghost === "0.9" && mid.ghostArea === "garden" && mid.lifted,
    "in the air: Garden's ghost under the pointer, its tab dimmed, the marker before Family",
    JSON.stringify(mid),
  );
  await shot(page, "area-mid");
  await page.mouse.up();
  await wait(page, 1500);
  const order = "main,work,garden,family,fork,research,health";
  check(
    (await barAreas(page)).join(",") === order,
    "dropped: the new order in the tab bar",
    (await barAreas(page)).join(","),
  );
  check(
    (await panelHeads(page)).join(",") === order,
    "and in the Projects panel",
    (await panelHeads(page)).join(","),
  );
  const saved = desk.book();
  check(
    saved.areas.map((a) => a.id).join(",") === order && saved.at > NOW - 60_000,
    "and in the area book the desk file holds, with a newer `at`",
    `${saved.areas.map((a) => a.id).join(",")} at+${saved.at - (NOW - 60_000)}`,
  );
  check(
    (await page.$$eval(".tab-drag-ghost, .tab-drop-indicator", (e) => e.length)) === 0 &&
      (await activeArea(page)) === "fork",
    "the drop opened no area (the area on screen is still This fork), no ghost left",
    String(await activeArea(page)),
  );
  await shot(page, "area-after");

  // A plain click right after a drag opens the area (the drag's mark does not swallow it).
  await page.click('[data-area-id="family"]');
  await wait(page, 600);
  check(
    (await activeArea(page)) === "family",
    "a click after a drag still opens the area",
    String(await activeArea(page)),
  );

  // Main does not lift.
  await drag(
    page,
    at(await box(page, '[data-area-id="main"]')),
    at(await box(page, '[data-area-id="fork"]'), 0.8),
    {
      hold: true,
    },
  );
  const mainLift = await page.$$eval(
    ".tab-drag-ghost, .tab-drop-indicator, .tab-dragging",
    (e) => e.length,
  );
  await page.mouse.up();
  await wait(page, 500);
  check(
    mainLift === 0 && (await barAreas(page))[0] === "main",
    "Main's tab does not lift",
    `ghost/marker ${mainLift}`,
  );

  // Research onto Main's leading half: lands right after Main.
  await drag(
    page,
    at(await box(page, '[data-area-id="research"]')),
    at(await box(page, '[data-area-id="main"]'), 0.15),
    { hold: true },
  );
  const before = await page.$eval("#tab-bar-scroll .tab-drop-indicator", (e) => ({
    prev: e.previousElementSibling?.dataset.areaId ?? null,
    next: e.nextElementSibling?.dataset.areaId ?? null,
  }));
  check(
    before.prev === "main" && before.next === "work",
    "over Main's leading half the marker sits after Main",
    JSON.stringify(before),
  );
  await shot(page, "area-main");
  await page.mouse.up();
  await wait(page, 1200);
  check(
    (await barAreas(page)).join(",") === "main,research,work,garden,family,fork,health" &&
      desk.book().areas[0].id === "main",
    "a drop before Main lands after it; Main stays first, also in the saved book",
    (await barAreas(page)).join(","),
  );
  await ctx.close();
}

// 2. The Projects panel's rows: in an area, a pair, to another area (head, tab), a closed row, a click, Esc, touch.
{
  const { ctx, page, desk } = await dragPage(bookOf(), "tab-k1");
  const work0 = await openUnits(page, "work");
  check(
    short(work0) === "w1+w9,w2,w3",
    "Work's open list before: the offer's pair, Supplier comparison, Meeting notes",
    short(work0),
  );
  const tabs0 = await savedTabIds(page);

  // Esc puts a held row back.
  await drag(
    page,
    at(await box(page, rowSel("work", "w3"))),
    at(await box(page, rowSel("work", "w2")), 0.5, 0.2),
    {
      hold: true,
    },
  );
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await wait(page, 400);
  check(
    short(await openUnits(page, "work")) === "w1+w9,w2,w3" &&
      (await page.$$eval(".proj-drag-ghost, .proj-drop-line", (e) => e.length)) === 0,
    "Esc during a row's drag: nothing moves, no ghost or line left",
  );

  // Meeting notes above Supplier comparison: in the air.
  await drag(
    page,
    at(await box(page, rowSel("work", "w3"))),
    at(await box(page, rowSel("work", "w2")), 0.5, 0.25),
    {
      hold: true,
    },
  );
  const rowMid = await page.evaluate(() => {
    const line = document.querySelector(".proj-drop-line");
    const ghost = document.querySelector(".proj-drag-ghost");
    const w2 = document.querySelector('#sessions-list [data-session-key="agent:main:tinker:w2"]');
    return {
      line: line && !line.hidden ? Math.round(line.getBoundingClientRect().top) : null,
      w2top: Math.round(w2.getBoundingClientRect().top),
      ghost: ghost ? getComputedStyle(ghost).opacity : null,
      ghostKey: ghost?.querySelector(".session-row")?.dataset.sessionKey ?? null,
      dimmed: document
        .querySelector('#sessions-list [data-session-key="agent:main:tinker:w3"]')
        .classList.contains("proj-dragging"),
    };
  });
  check(
    rowMid.line !== null &&
      Math.abs(rowMid.line + 1 - rowMid.w2top) <= 2 &&
      rowMid.ghost === "0.9" &&
      rowMid.ghostKey === k("w3") &&
      rowMid.dimmed,
    "in the air: the row's ghost, the row dimmed, the line on Supplier comparison's top edge",
    JSON.stringify(rowMid),
  );
  await shot(page, "row-mid");
  await page.mouse.up();
  await wait(page, 1200);
  const work1 = await openUnits(page, "work");
  check(
    short(work1) === "w1+w9,w3,w2",
    "dropped: Meeting notes now before Supplier comparison in the panel",
    short(work1),
  );
  const tabs1 = await savedTabIds(page);
  check(
    tabs1.indexOf("tab-w3") === tabs1.indexOf("tab-w2") - 1 &&
      tabs1.filter((id) => id !== "tab-w3").join(",") ===
        tabs0.filter((id) => id !== "tab-w3").join(","),
    "the tab list follows: only Meeting notes moved, to right before Supplier comparison",
    tabs1.join(","),
  );
  await wait(page, 800);
  const deskTabs = (desk.state.tabs || []).map((t) => t.id);
  check(
    deskTabs.join(",") === tabs1.join(","),
    "the desk file holds the same tab order",
    deskTabs.join(","),
  );
  check(
    !(await activeArea(page)) || (await activeArea(page)) === "fork",
    "the drop opened no chat (This fork still on screen)",
  );

  // The chooser of the Work area lists the new order.
  await page.click('#tab-bar-scroll [data-area-id="work"]');
  await wait(page, 800);
  await page.click('[data-head-act="pick"]');
  await wait(page, 400);
  const chooser = await page.$$eval(".exec-context-menu .chooser-item", (e) =>
    e.map((x) => x.textContent.replace(/\s+/g, " ").trim()),
  );
  const ci = (s) => chooser.findIndex((x) => x.includes(s));
  check(
    ci("mega-chat") === 0 &&
      ci("Quarterly offer") === 1 &&
      ci("Meeting notes") === 2 &&
      ci("Supplier comparison") === 3,
    "the chat head's ▾ lists Work's mega-chat, then Work's chats in the new order",
    chooser.join(" | "),
  );
  await shot(page, "row-after");
  await page.keyboard.press("Escape");
  await wait(page, 300);

  // The pair: Test runner (master) with Build fix (slave) taken by the master's row, to the other end of This fork.
  const fork0 = await openUnits(page, "fork");
  const pairFirst = fork0[0]?.length === 2;
  const k2 = await box(page, rowSel("fork", "k2"));
  await drag(
    page,
    at(await box(page, rowSel("fork", "k1"))),
    at(k2, 0.5, pairFirst ? 0.85 : 0.15),
    { hold: true },
  );
  const pairMid = await page.evaluate(() => {
    const ghost = document.querySelector(".proj-drag-ghost");
    return {
      ghostRows: ghost
        ? [...ghost.querySelectorAll(".session-row")].map((r) =>
            r.dataset.sessionKey.split(":").pop(),
          )
        : [],
      dimmed: !!document.querySelector("#sessions-list .proj-pair.proj-dragging"),
    };
  });
  check(
    pairMid.ghostRows.join(",") === "k1,k3" && pairMid.dimmed,
    "the master's row lifts the pair: the ghost holds both rows, the pair's box dimmed",
    JSON.stringify(pairMid),
  );
  await shot(page, "pair");
  await page.mouse.up();
  await wait(page, 1200);
  const fork1 = await openUnits(page, "fork");
  const tabs2 = await savedTabIds(page);
  check(
    (await page.evaluate(() => String(window.getSelection() ?? ""))) === "",
    "the drag selected no text (nothing for a middle-click paste)",
  );
  check(
    short(fork1) === (pairFirst ? "k2,k1+k3" : "k1+k3,k2"),
    "dropped: the pair moved past Release notes, master and slave together",
    `${short(fork0)} → ${short(fork1)}`,
  );
  check(
    tabs2.indexOf("tab-k3") === tabs2.indexOf("tab-k1") + 1 &&
      (pairFirst
        ? tabs2.indexOf("tab-k2") < tabs2.indexOf("tab-k1")
        : tabs2.indexOf("tab-k1") < tabs2.indexOf("tab-k2")),
    "and in the tab list: the slave right behind its master, both past Release notes",
    tabs2.join(","),
  );

  // The slave's row alone does not lift.
  await drag(
    page,
    at(await box(page, rowSel("fork", "k3"))),
    at(await box(page, rowSel("fork", "k2")), 0.5, 0.2),
    {
      hold: true,
    },
  );
  const slaveLift = await page.$$eval(".proj-drag-ghost", (e) => e.length);
  await page.mouse.up();
  await wait(page, 600);
  check(slaveLift === 0, "the slave's row alone does not lift", `ghosts ${slaveLift}`);

  // Summer trip onto Research's head: listed there, and Research's tab counts it.
  const research0 = await areaLine2(page, "research");
  await drag(
    page,
    at(await box(page, rowSel("family", "f2"))),
    at(await box(page, '[data-proj-area-head="research"] .proj-area-name')),
    {
      hold: true,
    },
  );
  const marked = await page.evaluate(() => ({
    head: document
      .querySelector('[data-proj-area-head="research"]')
      ?.classList.contains("proj-drop-area"),
    tab: document
      .querySelector('#tab-bar-scroll [data-area-id="research"]')
      ?.classList.contains("proj-drop-area"),
    line: !!document.querySelector(".proj-drop-line:not([hidden])"),
  }));
  check(
    marked.head && marked.tab && !marked.line,
    "over another area's head: that head and its area tab are marked, no line",
    JSON.stringify(marked),
  );
  await page.mouse.up();
  await wait(page, 1200);
  const research1 = await openUnits(page, "research");
  check(
    short(research1).includes("f2"),
    "dropped on Research's head: Summer trip is listed under Research",
    short(research1),
  );
  check(
    research0 === "2 chats" && (await areaLine2(page, "research")) === "3 chats",
    "Research's area tab counts it on its second line",
    `${research0} → ${await areaLine2(page, "research")}`,
  );
  check(
    desk.book().tabs["tab-f2"] === "research" && desk.book().chats[k("f2")] === "research",
    "the saved book files it in Research",
  );
  await shot(page, "row-to-area");

  // Inbox sorting onto Garden's AREA TAB in the tab bar.
  await drag(
    page,
    at(await box(page, rowSel("main", "inbox"))),
    at(await box(page, '#tab-bar-scroll [data-area-id="garden"]')),
  );
  await wait(page, 600);
  check(
    desk.book().tabs["tab-inbox"] === "garden" && (await areaLine2(page, "garden")) === "1 chat",
    "a row dropped on an area tab in the tab bar moves the chat there",
    `book ${desk.book().tabs["tab-inbox"]}, garden "${await areaLine2(page, "garden")}"`,
  );

  // A closed row (Cost model, Work) onto Family's head; dropped inside a list it does nothing.
  await page.click('[data-group="area:work:closed"]');
  await wait(page, 400);
  const w5 =
    '#sessions-list [data-proj-area="work"] .proj-closed-body .session-row[data-session-key="agent:main:tinker:w5"]';
  await drag(page, at(await box(page, w5)), at(await box(page, rowSel("work", "w2")), 0.5, 0.3));
  check(
    desk.book().chats[k("w5")] === "work",
    "a closed row dropped inside a list stays where it was",
  );
  await drag(
    page,
    at(await box(page, w5)),
    at(await box(page, '[data-proj-area-head="family"] .proj-area-name')),
  );
  await wait(page, 600);
  await page.click('[data-group="area:family:closed"]').catch(() => {});
  await wait(page, 400);
  const familyClosed = await page.$$eval(
    '#sessions-list [data-proj-area="family"] .proj-closed-body .session-row',
    (e) => e.map((r) => r.dataset.sessionKey.split(":").pop()),
  );
  check(
    desk.book().chats[k("w5")] === "family" && familyClosed.includes("w5"),
    "a closed row dropped on another area's head moves there (Family's Closed lists it)",
    familyClosed.join(","),
  );

  // Touch never lifts a row (the phone's drawer keeps its scroll).
  const touchLift = await page.evaluate(() => {
    const row = document.querySelector('#sessions-list [data-session-key="agent:main:tinker:w2"]');
    const r = row.getBoundingClientRect();
    const o = {
      bubbles: true,
      pointerId: 77,
      pointerType: "touch",
      isPrimary: true,
      button: 0,
      buttons: 1,
    };
    row.dispatchEvent(
      new PointerEvent("pointerdown", { ...o, clientX: r.left + 20, clientY: r.top + 5 }),
    );
    row.dispatchEvent(
      new PointerEvent("pointermove", { ...o, clientX: r.left + 20, clientY: r.top + 60 }),
    );
    const n = document.querySelectorAll(".proj-drag-ghost").length;
    row.dispatchEvent(
      new PointerEvent("pointerup", {
        ...o,
        buttons: 0,
        clientX: r.left + 20,
        clientY: r.top + 60,
      }),
    );
    return n;
  });
  check(touchLift === 0, "a touch press does not lift a row", `ghosts ${touchLift}`);
  await ctx.close();
}

// 3. A press and release under 4 px opens the chat and moves nothing (a row, then an area tab).
{
  const { ctx, page } = await dragPage(bookOf(), "tab-k1");
  const tabs0 = await savedTabIds(page);
  const units0 = short(await openUnits(page, "work"));
  const p = at(await box(page, rowSel("work", "w2")), 0.4);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move(p.x + 2, p.y + 1, { steps: 2 });
  await page.mouse.up();
  await wait(page, 1200);
  const chatOn = await page
    .$eval("#chat-head-path .chat-head-chat", (e) => e.textContent.trim())
    .catch(() => "");
  check(
    chatOn.includes("Supplier comparison"),
    "a press and release under 4 px on a row opens its chat",
    chatOn,
  );
  check(
    (await savedTabIds(page)).join(",") === tabs0.join(",") &&
      short(await openUnits(page, "work")) === units0,
    "and moves nothing",
  );
  await shot(page, "click");
  const q = at(await box(page, '#tab-bar-scroll [data-area-id="research"]'), 0.4);
  await page.mouse.move(q.x, q.y);
  await page.mouse.down();
  await page.mouse.move(q.x + 2, q.y + 1, { steps: 2 });
  await page.mouse.up();
  await wait(page, 800);
  check(
    (await activeArea(page)) === "research" &&
      (await barAreas(page)).join(",") === AREAS.map((a) => a.id).join(","),
    "the same on an area tab: it opens, nothing moves",
    String(await activeArea(page)),
  );
  await ctx.close();
}

// 4. Middle click: an open row closes its chat (as its ✕), an area tab and a closed row do nothing; none of them
// pastes selected text into the composer (Linux's middle-click paste).
{
  const { ctx, page } = await dragPage(bookOf(), "tab-k1");
  const deletes0 = asked.filter((a) => a.method === "sessions.delete").length;
  const tabs0 = await savedTabIds(page);
  const composer = () => page.$eval("#chat-textarea", (e) => e.value);
  // In the thread: the slave strip's hidden last line says the same words (lane root found this failing on its base).
  await page.locator("#messages").getByText("Any time.").first().click({ clickCount: 3 });
  const picked = await page.evaluate(() => String(window.getSelection() ?? "").trim());
  await page.click("#chat-textarea", { button: "middle" });
  await wait(page, 300);
  const control = await composer();
  check(
    picked.length > 0 && control.includes(picked),
    "control: with text selected, a middle click in the composer pastes it (the paste is real here)",
    `selected "${picked}", composer "${control}"`,
  );
  await page.fill("#chat-textarea", "");
  await page.focus("#chat-textarea");
  await page.click(rowSel("work", "w3"), { button: "middle" });
  await wait(page, 1200);
  check(
    (await composer()) === "",
    "the middle click on the row pasted nothing into the composer",
    JSON.stringify(await composer()),
  );
  const tabs1 = await savedTabIds(page);
  check(
    !tabs1.includes("tab-w3") &&
      tabs1.length === tabs0.length - 1 &&
      !short(await openUnits(page, "work")).includes("w3"),
    "a middle click on Meeting notes' row closes its chat (it leaves the open list)",
    short(await openUnits(page, "work")),
  );
  await page.focus("#chat-textarea");
  await page.click('#tab-bar-scroll [data-area-id="family"]', { button: "middle" });
  await wait(page, 800);
  check(
    (await savedTabIds(page)).length === tabs1.length &&
      (await activeArea(page)) === "fork" &&
      (await composer()) === "",
    "a middle click on an area tab does nothing (no close, no switch, no paste)",
    JSON.stringify(await composer()),
  );
  await page.click('[data-group="area:work:closed"]');
  await wait(page, 400);
  const closedRow =
    '#sessions-list [data-proj-area="work"] .proj-closed-body .session-row[data-session-key="agent:main:tinker:w4"]';
  await page.focus("#chat-textarea");
  await page.click(closedRow, { button: "middle" });
  await wait(page, 800);
  check(
    (await savedTabIds(page)).length === tabs1.length &&
      asked.filter((a) => a.method === "sessions.delete").length === deletes0 &&
      (await page.$$eval(closedRow, (e) => e.length)) === 1 &&
      (await composer()) === "",
    "a middle click on a closed row does nothing (no tab opened, nothing deleted, no paste)",
    JSON.stringify(await composer()),
  );
  await shot(page, "middle");
  await ctx.close();
}

// 5. Folds survive a reload.
{
  const { ctx, page, desk } = await dragPage(bookOf(), "tab-k1");
  const heads = () =>
    page.$$eval("#sessions-list .proj-area-head", (els) =>
      Object.fromEntries(
        els.map((e) => [e.dataset.projAreaHead, e.classList.contains("proj-folded")]),
      ),
    );
  const h0 = await heads();
  check(
    !h0.main && !h0.fork && !h0.work && h0.garden,
    "first sight: areas with an open chat unfolded, Garden folded",
    JSON.stringify(h0),
  );
  for (const id of ["main", "fork"]) {
    await page.click(`[data-proj-area-head="${id}"] .proj-caret`);
    await wait(page, 300);
  }
  await page.click('[data-group="area:work:closed"]');
  await wait(page, 1200);
  const kept = desk.state.choices["projects:folds"];
  check(
    kept === '{"area:fork":true,"area:main":true,"area:work:closed":false}',
    "the folds chosen are kept in one desk-file choice",
    String(kept),
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#rim-side", { state: "attached", timeout: 20_000 });
  await wait(page, 4000);
  const h1 = await heads();
  const workClosedOpen = await page.$$eval(
    '#sessions-list [data-proj-area="work"] .proj-closed-body',
    (e) => e.length,
  );
  check(
    h1.main && h1.fork && !h1.work && !h1.family && h1.garden && workClosedOpen === 1,
    "after a reload: Main and This fork still folded, Work's Closed still open, the rest at their default",
    `${JSON.stringify(h1)} workClosedOpen ${workClosedOpen}`,
  );
  await shot(page, "folds");
  await ctx.close();
}

// 6. Switch off: a chat tab drags as before.
{
  const { ctx, page } = await dragPage(bookOf({ on: false }), "tab-k1");
  const chatTabs = await page.$$eval("#tab-bar-scroll [data-tab-id]", (e) =>
    e.map((x) => x.dataset.tabId),
  );
  check(
    chatTabs.length >= openChats.length &&
      (await page.$$eval("#tab-bar-scroll [data-area-id]", (e) => e.length)) === 0,
    "switch off: one tab per chat, no area tab",
    chatTabs.join(","),
  );
  await drag(
    page,
    at(await box(page, '#tab-bar-scroll [data-tab-id="tab-w3"]')),
    at(await box(page, '#tab-bar-scroll [data-tab-id="tab-inbox"]'), 0.2),
    { hold: true },
  );
  const offMid = await page.evaluate(() => ({
    before:
      document.querySelector("#tab-bar-scroll .tab-drop-indicator")?.nextElementSibling?.dataset
        .tabId ?? null,
    ghost: document.querySelector(".tab-drag-ghost")?.dataset.tabId ?? null,
  }));
  check(
    offMid.before === "tab-inbox" && offMid.ghost === "tab-w3",
    "in the air: the chat tab's ghost, the marker before Inbox",
    JSON.stringify(offMid),
  );
  await shot(page, "off");
  await page.mouse.up();
  await wait(page, 1000);
  const after = await page.$$eval("#tab-bar-scroll [data-tab-id]", (e) =>
    e.map((x) => x.dataset.tabId),
  );
  check(
    after.indexOf("tab-w3") === after.indexOf("tab-inbox") - 1,
    "dropped: Meeting notes' tab before Inbox, as before",
    after.join(","),
  );
  check(
    (await savedTabIds(page)).indexOf("tab-w3") ===
      (await savedTabIds(page)).indexOf("tab-inbox") - 1,
    "and saved",
  );
  await ctx.close();
}

check(pageErrors.length === 0, "no page errors", pageErrors.slice(0, 3).join(" | "));
await browser.close();
console.log(failures.length ? `\n${failures.length} FAIL` : "\nall PASS");
process.exit(failures.length ? 1 : 0);
