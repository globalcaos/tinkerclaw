#!/usr/bin/env node
/**
 * phone-menu-shots: the phone's top menu (the chat sheet under the header title) against the desktop's area bar,
 * in a real browser with no real gateway (2026-12-24, ticket "phone menu": the menu listed only some mega-chats and a
 * tap on a listed one did not switch).
 *
 * It serves a built tinker-ui through the jev-chip stand-in (e2e/jev-chip/mock-gateway.mjs, unchanged) behind a small
 * front server, as zen-shots.mjs does. The desk is made up and shaped like a real one: Main and eight areas, some with
 * their mega-chat open as a tab, one with only a ticket open, two with nothing open at all.
 *
 *   node tinker-ui/scripts/phone-menu-shots.mjs --dist <built tinker-ui> --out <dir> [--port 18990]
 *
 * Checks: the desktop's area bar order; the phone sheet lists the same areas in the same order; a tap on each area's
 * row opens that area's mega-chat (title, sheet closed); a ticket row opens the ticket; the draft stays with its chat
 * across a switch; a prompt typed on the phone goes out as chat.send to the chat on screen; Tasks and Gantt open and
 * Back closes each one. One `PASS|FAIL <step>: <what>` line per check; exit 1 on any FAIL. Nothing here touches a real chat.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { feedFor } from "./area-gantt-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i > -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DIST = resolve(arg("dist", join(here, "../dist")));
const OUT = resolve(arg("out", "/tmp/phone-menu-shots"));
const PORT = Number(arg("port", "18986"));
const MOCK_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}/tinker/`;
const CHROME =
  process.env.CHROME ||
  (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
mkdirSync(OUT, { recursive: true });
const RUN_DIR = mkdtempSync(join(tmpdir(), "phone-menu-"));
const DESK_FILE = join(RUN_DIR, "desk", "tinker-ui-state.json");
mkdirSync(dirname(DESK_FILE), { recursive: true });

// ── results ──
let current = null;
const failures = [];
const check = (ok, what, detail = "") => {
  console.log(
    `${ok ? "PASS" : "FAIL"} ${current ? `${current}: ` : ""}${what}${detail ? `  (${detail})` : ""}`,
  );
  if (!ok) {
    failures.push(`${current}: ${what}`);
  }
  return ok;
};
async function step(name, fn) {
  current = name;
  console.log(`\n── ${name} ──`);
  try {
    await fn();
  } catch (e) {
    check(false, "the step threw", String(e?.message ?? e).split("\n")[0]);
  }
  current = null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the install's Zen preset: the values of keep/mia-ui-absorb-1222/zen-preset.json ──

const CONFIG = { token: "mock" };
const PROJECTS = [];
const FIGURE = { on: false, looks: {} };

// ── the desk: Main and eight areas ──
const NOW = Date.now();
const k = (id) => `agent:main:tinker:${id}`;
const MAIN_KEY = "agent:main:tinker:jevchip1"; // the stand-in's own chat
// [id, name, icon, root open?, open tickets]
const AREA_SPEC = [
  ["quotes", "Quotes", "🧾", true, 0],
  ["family", "Family", "👪", false, 0], // nothing open, like his Family
  ["shop", "The Shop", "💼", true, 2],
  ["stones", "The Stones", "👻", true, 1],
  ["claws", "Claws", "🦞", true, 0],
  ["it", "IT desk", "🔬", false, 1], // a ticket open, its mega-chat closed
  ["proj", "Projects", "🏗️", false, 0], // nothing open
  ["mgmt", "Mgmt", "📊", true, 0],
];
const AREAS = [{ id: "main", name: "Main", icon: "🏠" }].concat(
  AREA_SPEC.map(([id, name, icon]) => ({ id, name, icon })),
);
const ROOTS = Object.fromEntries(AREA_SPEC.map(([id]) => [id, k(`${id}root`)]));
const CHATS = [["tab-main", MAIN_KEY, "🏠 Main", "main"]];
const KNOWN = [...CHATS];
for (const [id, name, icon, open, tickets] of AREA_SPEC) {
  const root = [`tab-${id}root`, ROOTS[id], `${icon} ${name}`, id];
  if (open) CHATS.push(root);
  else KNOWN.push(root);
  for (let i = 1; i <= tickets; i++) {
    CHATS.push([`tab-${id}t${i}`, k(`${id}t${i}`), `📝 ticket ${i} of ${name}`, id]);
  }
}
const BOOK = {
  v: 1,
  at: NOW - 60_000,
  on: true,
  areas: AREAS,
  tabs: Object.fromEntries(CHATS.map(([id, , , area]) => [id, area])),
  chats: Object.fromEntries([...CHATS, ...KNOWN].map(([, key, , area]) => [key, area])),
  roots: ROOTS,
};
const DESK0 = JSON.stringify({
  collapsed: {},
  flags: { "topbar:fractal": false },
  choices: {
    "areas:book": JSON.stringify(BOOK),
    "tab:active": "tab-quotesroot",
    "tab:seen": JSON.stringify(
      Object.fromEntries([...CHATS, ...KNOWN].map(([, key]) => [key, { s: NOW + 60_000 }])),
    ),
  },
  tabs: CHATS.map(([id, sessionKey, title]) => ({
    id,
    sessionKey,
    title,
    isAttached: true,
    titleLocked: true,
    titleKind: id.endsWith("root") ? "manual" : "auto",
  })),
});
let desk = JSON.parse(DESK0);
const resetDesk = () => {
  desk = JSON.parse(DESK0);
  writeFileSync(DESK_FILE, JSON.stringify(desk));
};
resetDesk();

let rowN = 0;
const row = (role, text, minutesAgo) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: NOW - minutesAgo * 60_000,
  __openclaw: { id: `r-${++rowN}` },
  ...(role === "assistant" ? { model: "claude-opus-4-5" } : {}),
});
const HIST = new Map(
  [...CHATS, ...KNOWN]
    .filter(([, key]) => key !== MAIN_KEY)
    .map(([, key, title]) => [
      key,
      [row("user", `How is ${title}?`, 30), row("assistant", `**Atlas:** ${title} is quiet.`, 29)],
    ]),
);
const sends = [];

const MODELS = {
  primary: "claude-code/claude-opus-5",
  fallbacks: [],
  models: {
    "claude-code/claude-opus-5": { alias: "Opus 5", rank: 1 },
    "claude-code/claude-sonnet-5-5": { alias: "Sonnet 5.5", rank: 2 },
    "claude-code/claude-haiku-4-5": { alias: "Haiku 4.5", rank: 3 },
    "xai/grok-4.7": { alias: "Grok 4.7", rank: 4 },
    "openai-codex/gpt-6.3": { alias: "GPT 6.3", rank: 5 },
  },
  authProfiles: {},
  authOrder: {},
};

// ── the front server: desk, projects, figure, config; the rest goes to the stand-in ──
const figurePosts = [];
const json = (res, status, body) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const readBody = async (req) => {
  let body = "";
  for await (const c of req) {
    body += c;
  }
  return body;
};
const front = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const path = url.pathname;
  if (path === "/api/gantt/area/shop") return json(res, 200, feedFor("orbis", Date.now()));
  if (path === "/api/page-load") {
    const report = JSON.parse(await readBody(req));
    if (report.cause === "phone-menu") console.log("  menu report:", report.detail);
    res.writeHead(204).end();
    return;
  }
  if (path === "/api/ui-state") {
    if (req.method === "POST") {
      const posted = JSON.parse((await readBody(req)) || "{}");
      desk = { ...desk, ...posted, choices: { ...posted.choices } };
      writeFileSync(DESK_FILE, JSON.stringify(desk));
      return json(res, 200, { ok: true });
    }
    return json(res, 200, desk);
  }
  if (path === "/tinker/api/projects" && req.method === "GET") {
    return json(res, 200, { projects: PROJECTS });
  }
  if (path === "/tinker/api/butler") {
    if (req.method === "POST") {
      figurePosts.push({ at: Date.now(), body: await readBody(req) });
      return json(res, 200, { ok: true, ...FIGURE });
    }
    return json(res, 200, FIGURE);
  }
  if (path.startsWith("/tinker/api/") || path.startsWith("/api/")) {
    if (path === "/api/ui-events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write("retry: 3000\n\n");
      req.on("close", () => res.end());
      return;
    }
    if (path === "/api/chain/requests") {
      return json(res, 200, { requests: [] });
    }
    if (path === "/api/longjob/list") {
      return json(res, 200, { jobs: [] });
    }
    // An address of the real gateway the stand-in does not have: a JSON "not here", never the page's HTML.
    return json(res, 404, { error: "not in the stand-in" });
  }
  const up = httpRequest(
    { host: "127.0.0.1", port: MOCK_PORT, path: req.url, method: req.method, headers: req.headers },
    (r) => {
      const isPage = (r.headers["content-type"] ?? "").startsWith("text/html");
      if (!isPage) {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
        return;
      }
      // The page: the stand-in's config, with the look and the projects of this install.
      let html = "";
      r.setEncoding("utf8");
      r.on("data", (c) => (html += c));
      r.on("end", () => {
        const swapped = html.replace(
          'window.__TINKER_CONFIG={token:"mock"};',
          `window.__TINKER_CONFIG=${JSON.stringify(CONFIG)};`,
        );
        res.writeHead(r.statusCode ?? 200, { "content-type": "text/html" }).end(swapped);
      });
    },
  );
  up.on("error", () => res.writeHead(502).end());
  req.pipe(up);
});
front.on("upgrade", (req, socket, head) => {
  const up = net.connect(MOCK_PORT, "127.0.0.1", () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    up.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head?.length) {
      up.write(head);
    }
    socket.pipe(up).pipe(socket);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
});
const mock = spawn(
  process.execPath,
  [join(here, "../e2e/jev-chip/mock-gateway.mjs"), "--port", String(MOCK_PORT), "--dist", DIST],
  { stdio: ["ignore", "ignore", "inherit"] },
);
let browser = null;
process.on("exit", () => {
  mock.kill("SIGTERM");
  rmSync(RUN_DIR, { recursive: true, force: true });
});
await new Promise((r) => front.listen(PORT, "127.0.0.1", r));
let served = false;
for (let i = 0; i < 75 && !served; i++) {
  try {
    const r = await fetch(BASE);
    served = r.ok;
  } catch {
    /* not up yet */
  }
  if (!served) {
    await sleep(200);
  }
}
current = "setup";
check(served, "the page is served", BASE);
check(existsSync(join(DIST, "index.html")), "a built tinker-ui", DIST);

const sessionRows = () =>
  CHATS.map(([, key, title], i) => ({
    key,
    sessionKey: key,
    label: title,
    title,
    kind: "direct",
    updatedAt: NOW - (i + 1) * 60_000,
    totalTokens: 12_000 + i * 3_000,
    contextTokens: 200_000,
    model: "claude-opus-5",
    modelProvider: "claude-code",
    endedAt: NOW - (i + 1) * 60_000,
  }));
async function installGateway(ctx) {
  await ctx.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${PORT}(?:[/?].*)?$`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      let f;
      try {
        f = JSON.parse(String(m));
      } catch {
        server.send(m);
        return;
      }
      if (f?.type !== "req") {
        server.send(m);
        return;
      }
      const reply = (payload) =>
        ws.send(JSON.stringify({ type: "res", id: f.id, ok: true, payload }));
      const p = f.params ?? {};
      switch (f.method) {
        case "sessions.list": {
          const sessions = sessionRows();
          return reply({ sessions, count: sessions.length });
        }
        case "chat.send": {
          sends.push(p);
          return reply({ runId: p.idempotencyKey ?? `run-${sends.length}`, status: "started" });
        }
        case "agent.identity.get":
          return reply({ name: "Atlas" });
        case "config.models":
          return reply(MODELS);
        case "models.list":
          return reply({
            models: Object.keys(MODELS.models).map((id) => ({
              id: id.split("/")[1],
              provider: id.split("/")[0],
              name: MODELS.models[id].alias,
            })),
          });
        case "chat.history": {
          const key = String(p.sessionKey ?? "");
          if (key === MAIN_KEY) {
            break; // the stand-in's own chat
          }
          const paged = p.beforeSeq !== undefined || p.afterSeq !== undefined;
          return reply({ sessionKey: key, messages: paged ? [] : (HIST.get(key) ?? []) });
        }
        default:
          break;
      }
      server.send(m);
    });
    server.onMessage((m) => ws.send(m));
  });
}

browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
};

async function openPage(options, name) {
  resetDesk();
  const ctx = await browser.newContext({ ...options });
  await installGateway(ctx);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => pageErrors.push(`${name}: ${String(e).split("\n")[0]}`));
  page.on("console", (m) => {
    const t = m.text();
    if (/^\[(view|areas|phone|tabs)\]/.test(t))
      console.log(`  console ${name}: ${t.slice(0, 160)}`);
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
  await page.waitForSelector("#nav-settings", { state: "attached", timeout: 15_000 });
  await page
    .waitForSelector("#messages .msg", { state: "attached", timeout: 15_000 })
    .catch(() => {});
  await page.waitForTimeout(2500);
  return { ctx, page };
}
const settle = (page, ms = 900) => page.waitForTimeout(ms);
const shot = (page, name) => page.screenshot({ path: join(OUT, `${name}.png`) });

// ── what the phone shows ──
const sheetOpen = (page) =>
  page.evaluate(() => document.body.classList.contains("phone-sheet-open"));
const phoneTitle = (page) =>
  page.evaluate(() => document.querySelector(".phone-chat-title")?.textContent?.trim() ?? "");
async function openSheet(page) {
  if (!(await sheetOpen(page))) {
    await page.tap("#phone-chat-btn");
    await settle(page, 600);
  }
}
/** The areas the open sheet lists, in its order (a header row or a plain heading each). */
const sheetAreas = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".phone-sheet-list [data-phone-area]")].map(
      (el) => el.dataset.phoneArea,
    ),
  );
/** A finger on the row's name, clear of its ⋯ and fold buttons. */
async function tapRow(page, sel) {
  const row = page.locator(sel).first();
  await row.scrollIntoViewIfNeeded();
  const box = await row.boundingBox();
  if (!box) throw new Error(`no row ${sel}`);
  await page.touchscreen.tap(box.x + Math.min(90, box.width / 3), box.y + box.height / 2);
}
const nameOf = (id) => AREAS.find((a) => a.id === id)?.name ?? id;

let desktopOrder = [];
await step("desktop", async () => {
  const { ctx, page } = await openPage(DESKTOP, "desktop");
  try {
    desktopOrder = await page.evaluate(() =>
      [...document.querySelectorAll("#tab-bar-scroll [data-area-id]")].map(
        (el) => el.dataset.areaId,
      ),
    );
    check(
      desktopOrder.length === AREAS.length,
      "the desktop area bar shows every area of the book",
      desktopOrder.join(","),
    );
    await shot(page, "desktop");
  } finally {
    await ctx.close();
  }
});

await step("phone-list", async () => {
  const { ctx, page } = await openPage(PHONE, "phone-list");
  try {
    await openSheet(page);
    check(await sheetOpen(page), "the sheet opens from the header title");
    const listed = await sheetAreas(page);
    await shot(page, "phone-sheet");
    check(
      listed.join(",") === desktopOrder.join(","),
      "the phone sheet lists every area of the desktop bar, in its order",
      `phone ${listed.join(",")} | desktop ${desktopOrder.join(",")}`,
    );
  } finally {
    await ctx.close();
  }
});

await step("phone-switch", async () => {
  const { ctx, page } = await openPage(PHONE, "phone-switch");
  try {
    // The test desk starts on Quotes. Start with Main so every tap has to change the chat.
    for (const id of desktopOrder) {
      const previous = await phoneTitle(page);
      await openSheet(page);
      const sel = `.phone-sheet-list [data-phone-area="${id}"]`;
      if ((await page.locator(sel).count()) === 0) {
        check(false, `${id}: a row to tap`, "not in the sheet");
        continue;
      }
      await tapRow(page, sel);
      await settle(page, 1500);
      const title = await phoneTitle(page);
      const closed = !(await sheetOpen(page));
      check(
        title !== previous && title.includes(nameOf(id)) && closed,
        `${id}: a tap on its row opens its mega-chat`,
        `title "${title}", sheet ${closed ? "closed" : "still open"}`,
      );
    }
    await shot(page, "phone-after-switches");
  } finally {
    await ctx.close();
  }
});

await step("phone-ticket-draft-send", async () => {
  const { ctx, page } = await openPage(PHONE, "phone-ticket");
  try {
    await openSheet(page);
    await tapRow(page, `.phone-sheet-list [data-phone-tab="tab-shopt1"]`);
    await settle(page, 1500);
    check(
      (await phoneTitle(page)).includes("ticket 1 of The Shop"),
      "a ticket row opens the ticket",
      await phoneTitle(page),
    );
    // The draft stays with its chat across a switch.
    await page.tap("#chat-textarea");
    await page.fill("#chat-textarea", "half a draft");
    await openSheet(page);
    await tapRow(page, `.phone-sheet-list [data-phone-area="claws"]`);
    await settle(page, 1500);
    const other = await page.inputValue("#chat-textarea");
    await openSheet(page);
    await tapRow(page, `.phone-sheet-list [data-phone-tab="tab-shopt1"]`);
    await settle(page, 1500);
    const back = await page.inputValue("#chat-textarea");
    check(
      other !== "half a draft" && back === "half a draft",
      "the draft stays with its chat when switching away and back",
      `other "${other}", back "${back}"`,
    );
    // A prompt typed on the phone goes to the chat on screen.
    await page.fill("#chat-textarea", "a phone prompt");
    // Enter adds a newline on a touch keyboard. Tap the same Send control as the user.
    await page.tap("#action-btn");
    await settle(page, 1500);
    const sent = sends[0];
    check(
      sends.length === 1 && sent.message === "a phone prompt" && sent.sessionKey === k("shopt1"),
      "the prompt goes out as chat.send to the ticket on screen",
      `${sends.length} send(s) to ${sent?.sessionKey ?? "no ticket"}`,
    );
  } finally {
    await ctx.close();
  }
});

await step("phone-tasks-back", async () => {
  const { ctx, page } = await openPage(PHONE, "phone-tasks");
  try {
    await openSheet(page);
    await tapRow(page, `.phone-sheet-list [data-phone-area="shop"]`);
    await settle(page, 1500);
    const shown = await page.locator("#phone-tasks").isVisible();
    check(shown, "Tasks shows in the header of a mega-chat");
    if (shown) {
      await page.tap("#phone-tasks");
      await settle(page, 1000);
      const open = await page.evaluate(
        () => document.getElementById("phone-tasks-pane")?.hidden === false,
      );
      check(open, "Tasks opens its pane");
      await page.goBack().catch(() => {});
      await settle(page, 1000);
      const closed = await page.evaluate(
        () => document.getElementById("phone-tasks-pane")?.hidden !== false,
      );
      check(closed, "Back closes the Tasks pane");
      check(
        (await phoneTitle(page)).includes("The Shop"),
        "Back leaves the same mega-chat on screen",
        await phoneTitle(page),
      );
    }
    await page.tap("#phone-gantt");
    const bars = page.locator("#phone-area-chart .ag-task");
    await bars.first().waitFor({ state: "visible" });
    check((await bars.count()) > 10, "Gantt draws the test desk's tasks");
    await page.goBack();
    await page.locator("#phone-area-chart").waitFor({ state: "hidden" });
    check((await phoneTitle(page)).includes("The Shop"), "Back from Gantt returns to The Shop");
  } finally {
    await ctx.close();
  }
});

current = "end";
check(pageErrors.length === 0, "no page errors", pageErrors.slice(0, 4).join(" | "));
await browser.close();
front.close();
console.log(
  failures.length ? `\n${failures.length} FAILED:\n  ${failures.join("\n  ")}` : "\nALL PASS",
);
process.exit(failures.length ? 1 : 0);
