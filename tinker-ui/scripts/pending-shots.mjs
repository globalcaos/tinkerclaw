#!/usr/bin/env node
/**
 * pending-shots: proof of the pending-decisions panel (a tray at the top of an area's mega-chat listing every
 * decision that waits for the owner, each option a button whose tap goes to the TICKET's chat, 2026-12-06), in a
 * real browser with no real gateway.
 *
 * It serves a built tinker-ui through the jev-chip stand-in (e2e/jev-chip/mock-gateway.mjs, unchanged) behind a
 * small front server of its own. The front server answers the desk file (/api/ui-state, a temp file), and
 * /api/pending, /api/pending/answer and the `pending` event of /api/ui-events through the REAL store module
 * (scripts/pending-decisions.mjs `createPendingApi`, /api/pending/dismiss included) on that desk's directory; everything else, the socket included,
 * goes through to the stand-in. A Playwright WebSocket route between each page and the stand-in answers the chats
 * (sessions.list, chat.history), takes `chat.send` (recorded, acked, its user row written to that chat's transcript)
 * and plays the guard's hold (`amygdala2.intervention`). Items are filed with the module's own `addItem`, and from a
 * child process where the ticket tool would write.
 *
 *   node tinker-ui/scripts/pending-shots.mjs [--port 18993] [--out /var/tmp/pending-shots] [--dist tinker-ui/dist]
 *
 * Steps: panel-desktop, panel-folded-desktop, panel-phone, ticket-view-has-no-panel, tap-goes-to-the-ticket,
 * discuss-keeps-the-draft, discuss-reply-closes-the-card, tool-write-reaches-the-page,
 * command-shaped-options-are-not-buttons, guard-item, fold-count-agrees, looks, last-item-leaves; round 4 (Dismiss on a
 * card, contract C8, 2026-12-06): r4-setup, the-button, dismiss-closes-everywhere, quick-second-tap,
 * undo-after-dismiss, cannot-file-again (the REAL ticket tool's `need add`, refused then `--again`),
 * the-sweep-says-it (the REAL sweep), the-guard-card, only-the-undo, looks-dismiss, guard-kinds. Round 5 (needs undo,
 * 2026-12-08): the foot line and its count are gone, so every step that read them checks instead that no dismissed
 * count or list is drawn; one Undo row takes back the last Dismiss or accepted answer; a Discuss reply closes a card
 * only on the gateway's ack. One `PASS|FAIL <step>: <what>` line per check; exit 1 on any FAIL.
 * Pictures: pending-desktop-open, -desktop-item, -desktop-folded, -phone-open, -phone-folded, -phone-tapped,
 * -phone-discuss, -discuss-undone, -command, -guard, -night, -linen, -undo-row, -gone; round 4: -desktop-dismiss,
 * -phone-dismiss, -guard-dismiss, -desktop-undo, -phone-undo, -desktop-again, -guard-ticket-chat, -phone-only-undo,
 * -phone-only-undo-back, -night-dismiss, -linen-dismiss, -refusal, -phone-refusal (PNG, in --out).
 * Scratch (the desk file and the store) lives under /var/tmp/pending-shots-scratch/ and is removed at the end.
 * Fractal reflection is switched off in the desk's flags: its turn (agent:main:fractal:…) is not the tap's send.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright");

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i > -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const DIST = resolve(arg("dist", join(here, "../dist")));
const OUT = resolve(arg("out", "/var/tmp/pending-shots"));
const PORT = Number(arg("port", "18993"));
const MOCK_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}/tinker/`;
const SCRATCH_ROOT = "/var/tmp/pending-shots-scratch";
mkdirSync(OUT, { recursive: true });
mkdirSync(SCRATCH_ROOT, { recursive: true });
const RUN_DIR = mkdtempSync(join(SCRATCH_ROOT, "run-"));
const DESK_FILE = join(RUN_DIR, "desk", "tinker-ui-state.json");
mkdirSync(dirname(DESK_FILE), { recursive: true });

// ── results ──
const steps = [{ name: "setup", checks: [] }];
let current = null;
const check = (ok, what, detail = "") => {
  const line = `${ok ? "PASS" : "FAIL"} ${current ? `${current.name}: ` : ""}${what}${detail ? `  (${detail})` : ""}`;
  console.log(line);
  (current ?? steps[0]).checks.push({ ok, line });
  return ok;
};
async function step(name, fn) {
  current = { name, checks: [] };
  steps.push(current);
  console.log(`\n── ${name} ──`);
  try {
    await fn();
  } catch (e) {
    check(false, "the step threw", String(e?.message ?? e).split("\n")[0]);
  }
  current = null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Polls `fn` until it returns a truthy value or `ms` pass; returns the last value and the time it took. */
async function until(fn, ms, every = 100) {
  const t0 = Date.now();
  let v = await fn();
  while (!v && Date.now() - t0 < ms) {
    await sleep(every);
    v = await fn();
  }
  return { v, ms: Date.now() - t0 };
}

// ── the store module (the store lane's code, never a copy) ──
const STORE_MODULE = resolve(here, "../../scripts/pending-decisions.mjs");
if (!existsSync(STORE_MODULE)) {
  console.log(
    "FAIL setup: scripts/pending-decisions.mjs is not in this checkout (the store lane's module)",
  );
  process.exit(1);
}
const store = await import(pathToFileURL(STORE_MODULE).href);
const PDIR = store.pendingDirFor(DESK_FILE);
mkdirSync(PDIR, { recursive: true });
/** The store module, run in a child process: the way the ticket tool writes, outside this server. */
function fromOutside(fn, args) {
  const code = `const m = await import(${JSON.stringify(pathToFileURL(STORE_MODULE).href)});
const r = m[${JSON.stringify(fn)}](...${JSON.stringify(args)});
console.log(JSON.stringify(r));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
  });
  return JSON.parse(out.trim().split("\n").pop());
}
const areaFile = (area) => join(PDIR, `${area}.json`);
const readAreaFile = (area) => {
  try {
    return JSON.parse(readFileSync(areaFile(area), "utf8"));
  } catch {
    return null;
  }
};

// ── the desk: Main and two areas, each with a root (its mega-chat) and three tickets ──
const NOW = Date.now();
const k = (id) => `agent:main:tinker:${id}`;
const MAIN_KEY = "agent:main:tinker:jevchip1"; // the stand-in's own chat
// [tab id, session key, title, area]
const CHATS = [
  ["tab-main", MAIN_KEY, "🏠 Main", "main"],
  ["tab-a1root", k("a1root"), "🧭 Area one", "area-one"],
  ["tab-a1parts", k("a1parts"), "🔩 the parts list", "area-one"],
  ["tab-a1price", k("a1price"), "🏷️ the price table", "area-one"],
  ["tab-a1summer", k("a1summer"), "☀️ the summer plan", "area-one"],
  ["tab-a2root", k("a2root"), "🧺 Area two", "area-two"],
  ["tab-a2shelf", k("a2shelf"), "📚 the shelf labels", "area-two"],
  ["tab-a2tools", k("a2tools"), "🧰 the tool list", "area-two"],
  ["tab-a2paint", k("a2paint"), "🎨 the paint samples", "area-two"],
];
const AREAS = [
  { id: "main", name: "Main", icon: "🏠" },
  { id: "area-one", name: "Area one", icon: "🧭" },
  { id: "area-two", name: "Area two", icon: "🧺" },
];
const ROOT1 = k("a1root");
const ROOT2 = k("a2root");
const book = {
  v: 1,
  at: NOW - 60_000,
  on: true,
  areas: AREAS,
  tabs: Object.fromEntries(CHATS.map(([id, , , area]) => [id, area])),
  chats: Object.fromEntries(CHATS.map(([, key, , area]) => [key, area])),
  roots: { "area-one": ROOT1, "area-two": ROOT2 },
};
const areaBookAt = (raw) => {
  try {
    return Number(JSON.parse(raw)?.at) || 0;
  } catch {
    return 0;
  }
};
let desk = {
  collapsed: {},
  // Fractal reflection off, as in the live drivers: it sends its own turn into a side session when the tap's run ends,
  // which the chat.send count would otherwise read as a second send of the tap.
  flags: { "topbar:fractal": false },
  choices: {
    "areas:book": JSON.stringify(book),
    "tab:active": "tab-a1root",
    "tab:seen": JSON.stringify(
      Object.fromEntries(CHATS.map(([, key]) => [key, { s: NOW - 60_000 }])),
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
};
writeFileSync(DESK_FILE, JSON.stringify(desk));

// ── the transcripts ──
let rowN = 0;
const row = (role, text, minutesAgo, extra = {}) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: NOW - minutesAgo * 60_000,
  __openclaw: { id: `r-${++rowN}` },
  ...(role === "assistant" ? { model: "claude-opus-4-5" } : {}),
  ...extra,
});
const HIST = new Map([
  [
    ROOT1,
    [
      row("user", "What waits in Area one today?", 50),
      row(
        "assistant",
        "**Atlas:** Three questions wait for you in the panel, and one step is held. The parts list needs a supplier before tonight.",
        49,
      ),
      row("user", "And the price table?", 30),
      row(
        "assistant",
        "**Atlas:** It is drafted. It only needs the rounding rule, and the labels need a size.",
        29,
      ),
      row("user", "Good. Keep the summer plan going.", 12),
      row(
        "assistant",
        "**Atlas:** It is going. It asked to send the plan to the shared calendar, and the guard holds that step for you.",
        11,
      ),
    ],
  ],
  [
    k("a1parts"),
    [
      row("user", "Finish the parts list.", 70),
      row("assistant", "**Atlas:** Two suppliers can deliver the bolts.", 60),
    ],
  ],
  [
    k("a1price"),
    [
      row("user", "Redo the price table.", 80),
      row("assistant", "**Atlas:** Drafted; the rounding is open.", 40),
    ],
  ],
  [
    k("a1summer"),
    [
      row("user", "Plan the summer.", 90),
      row("assistant", "**Atlas:** The plan is ready to share.", 15),
    ],
  ],
  [
    ROOT2,
    [
      row("user", "How is Area two?", 40),
      row("assistant", "**Atlas:** Quiet. Nothing waits for you.", 39),
    ],
  ],
]);

// ── the store: three items for Area one ──
const local = (d) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
const beforeAt = (() => {
  const d = new Date(NOW);
  d.setHours(22, 30, 0, 0);
  return d.getTime() - NOW > 60 * 60_000 ? d : new Date(NOW + 61 * 60_000);
})();
const ITEM_INPUTS = [
  {
    area: "area-one",
    ticket: k("a1parts"),
    by: k("a1parts"),
    title: "which supplier for the bolts",
    why: "The near supplier can deliver the bolts tomorrow at a higher price. The cheaper one needs one more week. The parts list stays open until the bolts are ordered.",
    options: [
      { label: "Order now", text: "Order the bolts now from the near supplier." },
      {
        label: "Wait for the cheaper supplier",
        text: "Wait one more week for the cheaper supplier, then order the bolts and close the parts list.",
      },
    ],
    recommended: 0,
    before: beforeAt.toISOString(),
    filedAgo: 10,
  },
  {
    area: "area-one",
    ticket: k("a1price"),
    by: k("a1price"),
    title: "the rounding of the prices",
    why: "The new price table has prices with odd cents. Rounding makes the labels easier to read but moves the totals a little. Pick one rule for every line.",
    options: [
      { label: "Round up", text: "Round up" },
      { label: "Round down", text: "Round down" },
      { label: "Round to the nearest", text: "Round to the nearest" },
      { label: "Keep the cents", text: "Keep the cents" },
    ],
    recommended: null,
    before: null,
    filedAgo: 30,
  },
  {
    area: "area-one",
    ticket: k("a1price"),
    by: k("a1price"),
    title: "the size of the price labels",
    why: "The labels can be printed small, two to a shelf, or large, one to a shelf. Large ones read better from the aisle.",
    options: [
      { label: "Small labels", text: "Small labels" },
      { label: "Large labels", text: "Large labels" },
    ],
    recommended: null,
    before: null,
    filedAgo: 20,
  },
];
const ITEMS = [];
for (const { filedAgo, ...input } of ITEM_INPUTS) {
  const r = store.addItem(PDIR, input, NOW - filedAgo * 60_000);
  check(r.ok === true, `setup: addItem files "${input.title}"`, r.ok ? r.item.id : r.why);
  ITEMS.push(r.ok ? r.item : { ...input, id: null });
}
const [I1, I2, I3] = ITEMS;
const LONG = I1.options[1];

// ── the guard: one open hold on a ticket of Area one ──
const HOLD = {
  id: "iv-summer",
  ts: NOW - 60_000,
  sessionKey: k("a1summer"),
  turnId: "turn-iv-summer",
  kind: "hold",
  state: "open",
  title: "A send in your name",
  chips: [],
  ask: "Send the summer plan to the shared calendar?",
  sentence: "The summer plan goes to a calendar other people read.",
  grant: "JEV-4F7K2M",
};
const openHolds = new Map([[HOLD.id, HOLD]]);
// Round 4: the stand-in answers amygdala2.status and amygdala2.feed (the guard is on), so a ticket's own chat draws
// its held step's card as the live page does. Off for the earlier steps, which ran without it.
let amyOn = false;
const amyStatus = () => ({
  ts: Date.now(),
  state: "working",
  line: "",
  mode: "enforce",
  floorActive: false,
  seams: {
    prompt: { lastTs: null },
    pre: { lastTs: null },
    post: { lastTs: null },
    stop: { lastTs: null },
  },
  rules: { n: 0, version: 1 },
  judge: { lastMs: null, errors: 0 },
  spendEurToday: 0,
  checksToday: 0,
  heldToday: openHolds.size,
  askedToday: 0,
  waitingForYou: openHolds.size,
  notesDropped: 0,
});

// ── the front server: desk, store and stream; the rest goes to the stand-in ──
const apiLog = [];
const api = store.createPendingApi({
  deskFileForSeat: () => DESK_FILE,
  seatOf: () => null,
  log: (line) => apiLog.push(String(line)),
});
const servedBundle = () =>
  readFileSync(join(DIST, "index.html"), "utf8").match(/assets\/index-[A-Za-z0-9_-]+\.js/)?.[0] ??
  null;
const streams = new Set();
const json = (res, status, body) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const pendingCalls = []; // every request the pages make to /api/pending*: { m, p, at }
const front = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/pending")) {
    pendingCalls.push({ m: req.method, p: url.pathname, at: Date.now() });
  }
  if (
    url.pathname === "/api/pending" ||
    url.pathname === "/api/pending/answer" ||
    url.pathname === "/api/pending/dismiss"
  ) {
    if (await api.handle(req, res, url)) {
      return;
    }
  }
  if (url.pathname === "/api/ui-state") {
    if (req.method === "POST") {
      let body = "";
      for await (const c of req) {
        body += c;
      }
      const posted = JSON.parse(body || "{}");
      const before = desk.choices["areas:book"];
      desk = { ...desk, ...posted, choices: { ...posted.choices } };
      if (areaBookAt(before) > areaBookAt(desk.choices["areas:book"])) {
        desk.choices["areas:book"] = before;
      }
      writeFileSync(DESK_FILE, JSON.stringify(desk));
      return json(res, 200, { ok: true });
    }
    return json(res, 200, desk);
  }
  if (url.pathname === "/api/ui-build") {
    return json(res, 200, { bundle: servedBundle(), lastPush: null });
  }
  if (url.pathname === "/api/ui-events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(
      `retry: 3000\nevent: ui-build\ndata: ${JSON.stringify({ bundle: servedBundle(), cause: null })}\n\n`,
    );
    const page = { res, seat: null, have: url.searchParams.get("have") ?? "" };
    streams.add(page);
    req.on("close", () => streams.delete(page));
    api.pageOpened(page);
    return;
  }
  if (url.pathname === "/api/chain/requests") {
    return json(res, 200, { requests: [] });
  }
  if (url.pathname === "/api/longjob/list") {
    return json(res, 200, { jobs: [] });
  }
  const up = httpRequest(
    {
      host: "127.0.0.1",
      port: MOCK_PORT,
      path: req.url,
      method: req.method,
      headers: req.headers,
    },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => res.writeHead(502).end());
  req.pipe(up);
});
// The page's socket: a raw pipe to the stand-in (the Playwright route below sits in front of it).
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
let cleaned = false;
async function cleanup() {
  if (cleaned) {
    return;
  }
  cleaned = true;
  await browser?.close().catch(() => {});
  for (const s of streams) {
    s.res.end();
  }
  api.close();
  front.close();
  mock.kill("SIGTERM");
  rmSync(RUN_DIR, { recursive: true, force: true });
}
process.on("exit", () => {
  if (!cleaned) {
    mock.kill("SIGTERM");
    rmSync(RUN_DIR, { recursive: true, force: true });
  }
});
await new Promise((r) => front.listen(PORT, "127.0.0.1", r));
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(BASE)).ok) {
      break;
    }
  } catch {
    /* not up yet */
  }
  await sleep(200);
}

// ── the chats, between each page and the stand-in ──
const asked = []; // every request frame: { page, method, params }
const sends = []; // every chat.send: { page, ...params }
const refused = []; // every chat.send the stand-in refused: { page, ...params }
let refuseSends = 0; // needs undo: the next n chat.send frames are refused, as a gateway that is gone refuses them
const postBodies = []; // needs undo: every POST to /api/pending*, its body: { page, p, body }
const sockets = new Set();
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
    model: "claude-opus-4-5",
    modelProvider: "anthropic",
    endedAt: NOW - (i + 1) * 60_000,
  }));
const event = (ws, name, payload) =>
  ws.send(JSON.stringify({ type: "event", event: name, payload }));
const broadcast = (name, payload) => {
  for (const ws of sockets) {
    event(ws, name, payload);
  }
};
async function installGateway(ctx, pageName) {
  await ctx.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${PORT}(?:[/?].*)?$`), (ws) => {
    sockets.add(ws);
    const server = ws.connectToServer();
    // The guard's open holds, as the gateway pushes them; a page that (re)connects gets them again.
    setTimeout(() => {
      for (const iv of openHolds.values()) {
        event(ws, "amygdala2.intervention", iv);
      }
    }, 2500);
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
      asked.push({ page: pageName, method: f.method, params: f.params ?? null });
      const reply = (payload) =>
        ws.send(JSON.stringify({ type: "res", id: f.id, ok: true, payload }));
      const p = f.params ?? {};
      switch (f.method) {
        case "sessions.list": {
          const sessions = sessionRows();
          return reply({ sessions, count: sessions.length });
        }
        case "agent.identity.get":
          return reply({ name: "Atlas" });
        case "sessions.patch":
        case "sessions.delete":
        case "amygdala2.answer":
          return reply({ ok: true });
        case "prefrontal.plan.get":
          return reply({ plan: null });
        case "amygdala2.status":
          if (amyOn) {
            return reply(amyStatus());
          }
          break;
        case "amygdala2.feed":
          if (amyOn) {
            return reply({
              decisionEvents: [],
              interventions: [...openHolds.values()],
              changes: [],
              questions: [],
              status: amyStatus(),
              spend: { eur: 0, eur30: 0, calls: 0 },
              counts: { checks: 0, held: openHolds.size, asked: 0 },
              precedents: 0,
            });
          }
          break;
        case "chat.history": {
          const key = String(p.sessionKey ?? "");
          if (key === MAIN_KEY) {
            break; // the stand-in's own chat
          }
          const paged = p.beforeSeq !== undefined || p.afterSeq !== undefined;
          return reply({ sessionKey: key, messages: paged ? [] : (HIST.get(key) ?? []) });
        }
        case "chat.send": {
          if (refuseSends > 0) {
            refuseSends -= 1;
            refused.push({ page: pageName, ...p });
            ws.send(
              JSON.stringify({
                type: "res",
                id: f.id,
                ok: false,
                error: { code: "UNAVAILABLE", message: "the stand-in refused this send" },
              }),
            );
            return;
          }
          sends.push({ page: pageName, ...p });
          const key = String(p.sessionKey ?? "");
          if (!HIST.has(key)) {
            HIST.set(key, []);
          }
          HIST.get(key).push({
            role: "user",
            content: [{ type: "text", text: String(p.message ?? "") }],
            timestamp: Date.now(),
            idempotencyKey: p.idempotencyKey,
            __openclaw: { id: `sent-${sends.length}` },
          });
          reply({ runId: p.idempotencyKey, status: "started" });
          // The ticket's agent answers, the way a run ends.
          setTimeout(() => {
            const final = {
              role: "assistant",
              content: [{ type: "text", text: "Noted." }],
              timestamp: Date.now(),
              __openclaw: { id: `reply-${sends.length}` },
            };
            HIST.get(key).push(final);
            broadcast("chat", {
              runId: p.idempotencyKey,
              sessionKey: key,
              state: "final",
              message: final,
            });
          }, 600);
          return;
        }
        default:
          break;
      }
      server.send(m);
    });
    server.onMessage((m) => ws.send(m));
    ws.onClose(() => sockets.delete(ws));
  });
}

browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome",
  args: ["--no-sandbox"],
});
const pageErrors = [];
const warnings = [];
const DESKTOP = { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 };
const PHONE = {
  viewport: { width: 412, height: 915 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
};

/** Runs `fn`; if the page stops answering, pauses it through CDP and prints the JS stack (mega2-shots). */
async function guarded(page, what, fn, ms = 30_000) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  try {
    return await Promise.race([fn(), late]);
  } catch (e) {
    if (e?.message !== "timeout") {
      throw e;
    }
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Debugger.enable");
    const paused = new Promise((r) => cdp.once("Debugger.paused", r));
    await cdp.send("Debugger.pause");
    const ev = await Promise.race([paused, sleep(4000).then(() => null)]);
    const at = (f) =>
      `${f.functionName || "(anon)"} ${f.url.split("/").pop()}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`;
    console.log(
      `STACK while ${what}:\n  ${ev ? ev.callFrames.slice(0, 15).map(at).join("\n  ") : "no pause: no JS running"}`,
    );
    await cdp.send("Debugger.resume").catch(() => {});
    throw new Error(`${what}: the page stopped answering for ${ms} ms`);
  } finally {
    clearTimeout(timer);
  }
}

async function openPage(name, options, theme = null) {
  const ctx = await browser.newContext({ ...options });
  await installGateway(ctx, name);
  if (theme) {
    await ctx.addInitScript(
      (t) => localStorage.setItem("tinker.look", JSON.stringify({ theme: t })),
      theme,
    );
  }
  const page = await ctx.newPage();
  // A missing element fails its step in seconds, not in Playwright's 30.
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => pageErrors.push(`${name}: ${String(e).split("\n")[0]}`));
  // needs undo: what each POST to /api/pending* carried (the front server hands the body to the store unread).
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname.startsWith("/api/pending")) {
      let body = null;
      try {
        body = JSON.parse(r.postData() ?? "null");
      } catch {
        body = r.postData();
      }
      postBodies.push({ page: name, p: new URL(r.url()).pathname, body });
    }
  });
  page.on("console", (m) => {
    if (m.text().startsWith("[pending]")) {
      warnings.push(`${name}: ${m.type()} ${m.text()}`);
    }
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await waitForPanel(page, `${name}: the first paint`);
  return { ctx, page };
}
/** The mega view is up and the guard's hold has had time to arrive. */
async function waitForPanel(page, what) {
  await guarded(page, what, () =>
    page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 }),
  );
  await page
    .waitForSelector("#pending-panel .pd-item", { state: "attached", timeout: 8_000 })
    .catch(() => {});
  await page.waitForTimeout(3200);
}

/** Everything the steps read about the panel and its neighbours, in one pass. Runs in the page. */
const readPanel = (page) =>
  page.evaluate(() => {
    const R = (e) => {
      if (!e) {
        return null;
      }
      const r = e.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom };
    };
    const shown = (e) =>
      !!e &&
      !e.hidden &&
      getComputedStyle(e).display !== "none" &&
      getComputedStyle(e).visibility !== "hidden" &&
      e.getBoundingClientRect().height > 0;
    const ownText = (b) =>
      [...b.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent)
        .join("")
        .trim();
    const norm = (s) =>
      String(s ?? "")
        .replace(/\s+/g, " ")
        .trim();
    const p = document.getElementById("pending-panel");
    const col = document.querySelector(".chat-area");
    const msgs = document.getElementById("messages");
    const mr = msgs?.getBoundingClientRect();
    const head = document.getElementById("chat-head");
    const items = p
      ? [...p.querySelectorAll(".pd-item")].map((it) => ({
          id: it.dataset.pendingId ?? null,
          cls: it.className,
          guard: it.classList.contains("pd-item--guard"),
          late: it.classList.contains("pd-item--late"),
          title: norm(it.querySelector(".pd-item-title")?.textContent) || null,
          ticket: it.querySelector(".pd-ticket")?.getAttribute("data-pending-open") ?? null,
          ticketText: norm(it.querySelector(".pd-ticket")?.textContent) || null,
          before: norm(it.querySelector(".pd-before")?.textContent) || null,
          why: norm(it.querySelector(".pd-why")?.textContent) || null,
          opts: [...it.querySelectorAll(".pd-opt")].map((b) => ({
            i: b.getAttribute("data-pending-option"),
            label: ownText(b),
            send: b.querySelector(".choice-send")
              ? norm(b.querySelector(".choice-send").textContent)
              : null,
            rec: b.classList.contains("choice-btn--rec"),
            choiceBtn: b.classList.contains("choice-btn"),
            tag: b.tagName,
            disabled: !!b.disabled,
            box: R(b),
            overflow: b.scrollWidth > b.clientWidth + 1,
          })),
          acts: [...it.querySelectorAll(".pd-acts button")]
            .filter(
              (b) =>
                !b.hasAttribute("data-pending-option") && !b.hasAttribute("data-pending-discuss"),
            )
            .map((b) => ({
              cls: b.className,
              allow: b.hasAttribute("data-pending-allow"),
              text: norm(b.textContent),
              box: R(b),
            })),
          buttons: it.querySelectorAll("button").length,
          discuss: R(it.querySelector(".pd-discuss")),
          // Round 4 (dismiss): the card's last button, the Dismiss button and how many lines its words take.
          again: norm(it.querySelector(".pd-again")?.textContent) || null,
          last: (() => {
            const l = [...it.querySelectorAll("button")].at(-1);
            return l
              ? {
                  cls: l.className,
                  text: norm(l.textContent),
                  attr: l.hasAttribute("data-pending-dismiss"),
                  title: l.getAttribute("title"),
                  prev: l.previousElementSibling?.className ?? null,
                }
              : null;
          })(),
          dismiss: (() => {
            const d = it.querySelector(".pd-dismiss");
            if (!d) {
              return null;
            }
            const rg = document.createRange();
            rg.selectNodeContents(d);
            const tops = new Set([...rg.getClientRects()].map((x) => Math.round(x.top)));
            return { ...R(d), over: d.scrollWidth > d.clientWidth + 1, lines: tops.size };
          })(),
          box: R(it),
          text: norm(it.textContent),
        }))
      : [];
    const list = p?.querySelector(".pd-list");
    const visibleMsgs = msgs
      ? [...msgs.querySelectorAll(".msg")].filter((m) => {
          const r = m.getBoundingClientRect();
          return Math.min(r.bottom, mr.bottom) - Math.max(r.top, mr.top) >= 16;
        }).length
      : 0;
    const se = document.scrollingElement;
    const sent = document.querySelector(".pd-sent");
    // needs undo (2026-12-08): the one Undo row, and anything that would draw a dismissed count or list.
    const undoRow = p?.querySelector(".pd-undo-row");
    const undoBtn = undoRow?.querySelector(".pd-undo");
    const undo = undoRow
      ? {
          shown: shown(undoRow),
          text: norm(undoRow.querySelector(".pd-undo-what")?.textContent),
          box: R(undoRow),
          btn: R(undoBtn),
          btnShown: shown(undoBtn),
          btnText: norm(undoBtn?.textContent),
          attr: !!undoBtn?.hasAttribute("data-pending-undo"),
        }
      : null;
    const pageText = document.body.innerText;
    const tally = pageText.match(/.{0,30}(\bdismissed\s*[:(]?\s*\d+|\bput back\b).{0,30}/i);
    const dismissedDrawn = {
      nodes: document.querySelectorAll(
        ".pd-foot, .pd-dismissed, .pd-dismissed-list, .pd-dismissed-item, [data-pending-restore], .pd--foot, .pd--quiet",
      ).length,
      text: tally ? tally[0] : null,
    };
    return {
      exists: !!p,
      shown: shown(p),
      undo,
      dismissedDrawn,
      hiddenAttr: p ? p.hidden : null,
      cls: p?.className ?? null,
      area: p?.dataset.area ?? null,
      box: R(p),
      offsetH: p ? p.offsetHeight : null,
      headBox: R(p?.querySelector(".pd-head")),
      expanded: p?.querySelector(".pd-head")?.getAttribute("aria-expanded") ?? null,
      count: norm(p?.querySelector(".pd-count")?.textContent) || null,
      countShown: shown(p?.querySelector(".pd-count")),
      next: norm(p?.querySelector(".pd-next")?.textContent) || null,
      nextShown: shown(p?.querySelector(".pd-next")),
      sent: norm(sent?.textContent) || null,
      sentShown: shown(sent),
      headShown: shown(p?.querySelector(".pd-head")),
      list: R(list),
      listScroll: list
        ? {
            top: list.scrollTop,
            sh: list.scrollHeight,
            ch: list.clientHeight,
            sw: list.scrollWidth,
            cw: list.clientWidth,
          }
        : null,
      items,
      chatHead: shown(head) ? R(head) : null,
      phoneHead: shown(document.getElementById("phone-header"))
        ? R(document.getElementById("phone-header"))
        : null,
      active: (() => {
        try {
          return JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["tab:active"] ?? null;
        } catch {
          return null;
        }
      })(),
      ticketHead: [...document.querySelectorAll("#ticket-head > *")].filter(shown).map(R),
      messages: R(msgs),
      visibleMsgs,
      userBubbles: msgs
        ? [...msgs.querySelectorAll(".msg.user")].map((m) => norm(m.textContent))
        : [],
      col: R(col),
      view: col?.classList.contains("mv")
        ? "mega"
        : col?.classList.contains("tv")
          ? "ticket"
          : null,
      composer: document.getElementById("chat-textarea")?.value ?? null,
      doc: { sw: se.scrollWidth, cw: se.clientWidth },
      vw: innerWidth,
      vh: innerHeight,
    };
  });
const overlap = (a, b) =>
  !!a && !!b && a.x < b.r - 0.5 && a.r > b.x + 0.5 && a.y < b.b - 0.5 && a.b > b.y + 0.5;
const ids = (s) => s.items.map((i) => (i.guard ? `guard:${i.title}` : i.id)).join(", ");
const sendsSince = (n) => sends.slice(n);
const redact = (params) =>
  JSON.stringify(params, (key, v) =>
    key && /token|secret|password|auth/i.test(key) && typeof v === "string" ? "…" : v,
  );
const itemSel = (id) => `#pending-panel .pd-item[data-pending-id="${id}"]`;
const storeItem = (id) => readAreaFile("area-one")?.items?.find((i) => i.id === id) ?? null;
const hasCard = (page, id) => page.evaluate((s) => !!document.querySelector(s), itemSel(id));
const cardGoneWithin = (page, id, ms) => until(async () => !(await hasCard(page, id)), ms, 30);
const cardBackWithin = (page, id, ms) => until(() => hasCard(page, id), ms, 30);
/** Puts a ticket on screen the way left to him in a butler area: the chat head's ▾ chooser (desktop). */
async function openTicket(page, tabId) {
  await page.click('[data-head-act="pick"]');
  await page.waitForTimeout(300);
  await page.click(`[data-choose-tab="${tabId}"]`);
  await page.waitForTimeout(900);
}
/** A ticket's name as the rail knows it: its tab title without the icon. */
const ticketName = (key) => (CHATS.find((c) => c[1] === key)?.[2] ?? "").replace(/^\S+\s+/, "");
/** The Discuss draft of a store item (needs undo, 2026-12-08: pending-panel.ts pendingDiscussDraft), in an empty composer. */
const draftOf = (item, ticket) =>
  item
    ? [
        `Regarding "${item.title}" from the ticket ${ticketName(ticket)}:`,
        ...(item.why ? [`Question: ${item.why}`] : []),
        "Options:",
        ...item.options.map((o) =>
          o.label === o.text ? `- ${o.label}` : `- ${o.label}: ${o.text}`,
        ),
        "My answer: ",
      ].join("\n")
    : null;

/** The checks panel-desktop and panel-phone share: what is drawn, in what order, and what it does not cover. */
function checkDrawn(s, where) {
  const drawn = check(
    s.shown && s.cls?.split(/\s+/).includes("pd") && s.area === "area-one",
    `${where}: #pending-panel.pd[data-area=area-one] is drawn in the mega view`,
    `shown=${s.shown} class=${s.cls} area=${s.area} view=${s.view}`,
  );
  if (!drawn) {
    return false;
  }
  const kept = s.items.filter((i) => !i.guard);
  const guard = s.items.filter((i) => i.guard);
  check(
    kept.length === 3 && guard.length === 1 && s.items.at(-1)?.guard === true,
    `${where}: 3 store items, then the guard item after them`,
    ids(s),
  );
  check(s.count === "4", `${where}: the count says 4`, JSON.stringify(s.count));
  check(
    s.items[0]?.id === I1.id && !!s.items[0]?.before,
    `${where}: the item with a closing time comes first`,
    `${s.items[0]?.id} ${JSON.stringify(s.items[0]?.before)}`,
  );
  check(
    kept.map((i) => i.id).join() === [I1.id, I2.id, I3.id].join(),
    `${where}: the store's order is kept (closing time first, then oldest first)`,
    kept.map((i) => i.id).join(", "),
  );
  const first = s.items[0];
  check(
    first?.title === I1.title && first?.why === I1.why && first?.ticket === I1.ticket,
    `${where}: item 1 shows its title, its explanation and its ticket`,
    JSON.stringify({ title: first?.title, ticket: first?.ticket, ticketText: first?.ticketText }),
  );
  check(
    !!first?.ticketText && /the parts list/.test(first.ticketText),
    `${where}: .pd-ticket names the ticket as the rail knows it`,
    JSON.stringify(first?.ticketText),
  );
  const hh = beforeAt.getHours();
  const mm = String(beforeAt.getMinutes()).padStart(2, "0");
  const time = new RegExp(`\\b0?${hh}:${mm}\\b`);
  check(
    !!first?.before && /^before\b/.test(first.before) && time.test(first.before),
    `${where}: .pd-before reads "before ${local(beforeAt)}" (today)`,
    JSON.stringify(first?.before),
  );
  check(
    !!s.next && time.test(s.next),
    `${where}: the head's .pd-next names the soonest closing time`,
    JSON.stringify(s.next),
  );
  const opts = first?.opts ?? [];
  check(
    opts.length === 2 &&
      opts.every((o, i) => o.choiceBtn && o.tag === "BUTTON" && o.i === String(i)),
    `${where}: item 1's options are button.choice-btn.pd-opt[data-pending-option]`,
    opts.map((o) => `${o.tag}/${o.choiceBtn}/${o.i}`).join(" "),
  );
  check(
    opts[0]?.rec === true && opts[1]?.rec === false,
    `${where}: the recommended option carries choice-btn--rec, the other not`,
    opts.map((o) => `${o.label}:${o.rec}`).join(" "),
  );
  check(
    opts[1]?.label === LONG.label && opts[1]?.send === LONG.text,
    `${where}: the long option shows its label and, under it, .choice-send with the text it sends`,
    JSON.stringify({ label: opts[1]?.label, send: opts[1]?.send }),
  );
  const plain = s.items.find((i) => i.id === I2.id);
  check(
    plain?.opts.length === 4 && plain.opts.every((o) => o.send === null && !o.rec),
    `${where}: item 2's four plain options have no .choice-send line and none is recommended`,
    plain ? plain.opts.map((o) => `${o.label}:${o.send}`).join(" ") : "missing",
  );
  check(
    s.items.length > 0 && s.items.every((i) => !!i.discuss),
    `${where}: every item has a Discuss button`,
    s.items.map((i) => !!i.discuss).join(","),
  );
  check(
    s.items.some((i) => i.opts.length > 0) &&
      s.items.every((i) => i.opts.every((o) => !o.overflow)),
    `${where}: no option's text overflows its button`,
  );
  // The desktop's chat head, or the phone's own header where the phone draws no chat head.
  const head = s.chatHead ?? s.phoneHead;
  check(
    s.box?.h > 0 &&
      !!head &&
      !overlap(s.box, head) &&
      s.box.y >= head.b - 0.5 &&
      s.ticketHead.every((h) => !overlap(s.box, h)),
    `${where}: the panel sits under the ${s.chatHead ? "chat head" : "phone header"} and does not cover it`,
    `panel ${Math.round(s.box?.y)}-${Math.round(s.box?.b)}, head ${head ? `${Math.round(head.y)}-${Math.round(head.b)}` : "none shown"}`,
  );
  check(
    s.box?.h > 0 && !overlap(s.box, s.messages) && s.box.b <= s.messages.y + 0.5,
    `${where}: the panel sits above the feed and does not cover it`,
    `panel bottom ${Math.round(s.box?.b)}, feed ${Math.round(s.messages?.y)}-${Math.round(s.messages?.b)}`,
  );
  check(
    s.visibleMsgs >= 1 && s.messages.h >= 120,
    `${where}: the feed is still visible under the panel`,
    `${s.visibleMsgs} bubbles visible in a ${Math.round(s.messages?.h)} px feed`,
  );
  return true;
}

// ── panel-desktop ──
let A = null; // the desktop page, kept open as the "second page" of the tap step
await step("panel-desktop", async () => {
  A = await openPage("desktop", DESKTOP);
  const s = await readPanel(A.page);
  if (!checkDrawn(s, "desktop")) {
    return;
  }
  check(
    s.box.h <= 0.45 * s.col.h + 1,
    "desktop: the panel takes at most 45 % of the chat column",
    `${Math.round(s.box.h)} of ${Math.round(s.col.h)} px`,
  );
  await A.page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "pending-desktop-open.png") });
  await A.page.locator(itemSel(I1.id)).screenshot({ path: join(OUT, "pending-desktop-item.png") });
});

// ── panel-folded-desktop ──
await step("panel-folded-desktop", async () => {
  const { page } = A;
  await page.click("#pending-panel .pd-head");
  await page.waitForTimeout(500);
  let s = await readPanel(page);
  check(
    s.cls?.split(/\s+/).includes("pd--folded") && s.expanded === "false",
    "a click on the head folds it: pd--folded, aria-expanded=false",
    `${s.cls} ${s.expanded}`,
  );
  check(s.box.h < 48, "folded, the panel is one line, under 48 px", `${Math.round(s.box.h)} px`);
  check(
    s.countShown && s.count === "4" && s.nextShown,
    "folded, the count and the soonest closing time stay visible",
    JSON.stringify({ count: s.count, next: s.next }),
  );
  await page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "pending-desktop-folded.png") });
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForPanel(page, "the reload");
  s = await readPanel(page);
  check(
    s.cls?.split(/\s+/).includes("pd--folded") && s.box.h < 48,
    "after a reload it is still folded (kept choice)",
    `${s.cls} ${Math.round(s.box?.h)} px`,
  );
  await page.click("#pending-panel .pd-head");
  await page.waitForTimeout(500);
  s = await readPanel(page);
  check(
    !s.cls?.split(/\s+/).includes("pd--folded") && s.expanded === "true" && s.items.length === 4,
    "a second click unfolds it",
    `${s.cls} ${s.expanded} ${s.items.length} items`,
  );
});

// ── panel-phone ──
let P = null; // the phone page
await step("panel-phone", async () => {
  P = await openPage("phone", PHONE);
  const s = await readPanel(P.page);
  check(
    await P.page.evaluate(() => document.body.classList.contains("phone")),
    "phone mode at 412 px",
  );
  if (!checkDrawn(s, "phone")) {
    return;
  }
  const all = s.items.flatMap((i) => [
    ...i.opts.map((o) => [`${i.title?.slice(0, 12)}/${o.label}`, o.box.h]),
    [`${i.title?.slice(0, 12)}/Discuss`, i.discuss?.h ?? 0],
  ]);
  const small = all.filter(([, h]) => h < 40);
  check(
    small.length === 0,
    "every option button and Discuss is at least 40 px high",
    small.length
      ? small.map(([n, h]) => `${n}:${Math.round(h)}`).join(", ")
      : `${all.length} buttons, lowest ${Math.round(Math.min(...all.map(([, h]) => h)))} px`,
  );
  check(
    s.doc.sw <= s.doc.cw && (!s.listScroll || s.listScroll.sw <= s.listScroll.cw),
    "no sideways scroll (the page, the panel's list)",
    `doc ${s.doc.sw}/${s.doc.cw}, list ${s.listScroll?.sw}/${s.listScroll?.cw}`,
  );
  const f = s.items[0]?.box;
  check(
    !!f &&
      f.y >= 0 &&
      f.b <= s.vh &&
      s.listScroll?.top === 0 &&
      (!s.list || (f.y >= s.list.y - 0.5 && f.b <= s.list.b + 0.5)),
    "the first item is fully on screen without scrolling",
    f
      ? `item ${Math.round(f.y)}-${Math.round(f.b)}, list ${Math.round(s.list?.y)}-${Math.round(s.list?.b)}, screen ${s.vh}`
      : "missing",
  );
  check(
    s.box.h <= s.vh / 2 + 1,
    "the panel takes at most half the screen",
    `${Math.round(s.box.h)} of ${s.vh} px`,
  );
  const long = s.items[0]?.opts[1];
  const short = s.items[0]?.opts[0];
  console.log(
    `  the long option: ${long ? `${Math.round(long.box.h)} px high, ${Math.round(long.box.w)} px wide` : "missing"}; the short one ${short ? Math.round(short.box.h) : "?"} px`,
  );
  await P.page.screenshot({ path: join(OUT, "pending-phone-open.png") });
  await P.page.tap("#pending-panel .pd-head");
  await P.page.waitForTimeout(500);
  const fs1 = await readPanel(P.page);
  check(
    fs1.cls?.split(/\s+/).includes("pd--folded") &&
      fs1.box.h < 48 &&
      fs1.countShown &&
      fs1.nextShown,
    "phone: a tap on the head folds it to one line with the count and the time",
    `${Math.round(fs1.box.h)} px, ${JSON.stringify({ count: fs1.count, next: fs1.next })}`,
  );
  await P.page.screenshot({ path: join(OUT, "pending-phone-folded.png") });
  await P.page.tap("#pending-panel .pd-head");
  await P.page.waitForTimeout(500);
  const fs2 = await readPanel(P.page);
  check(!fs2.cls?.split(/\s+/).includes("pd--folded"), "phone: a second tap unfolds it", fs2.cls);
});

// ── ticket-view-has-no-panel ──
let noPanelFeedTop = null; // where the feed starts in a mega view with no panel (Area two), for last-item-leaves
await step("ticket-view-has-no-panel", async () => {
  const { page } = A;
  // Since develop's mega-chat-only rail (2026-12-07), a rail card whose ticket has a card on the panel goes to that
  // card (data-tk-card, showPanelCard), not into the ticket. The way into a ticket from the mega-chat is the card's
  // ticket chip opens the ticket's answer over the mega-chat (openAnswerPeek). The way to put a ticket itself on screen
  // is the chat head's ▾ chooser (data-head-act="pick", data-choose-tab: switchToTab).
  const railCard = await page.evaluate(
    () =>
      document.querySelector('#tickets-rail [data-tk-tab="tab-a1parts"]')?.dataset.tkCard ?? null,
  );
  await page.evaluate(() =>
    document.querySelector('#tickets-rail [data-tk-tab="tab-a1parts"]')?.click(),
  );
  await page.waitForTimeout(900);
  let s = await readPanel(page);
  check(
    !!railCard && s.view === "mega" && s.active === "tab-a1root" && s.shown,
    "the parts list's rail card points at its panel card: a click keeps the mega-chat and its panel (develop 12-07)",
    `data-tk-card=${railCard} active=${s.active} view=${s.view} shown=${s.shown}`,
  );
  await openTicket(page, "tab-a1parts");
  s = await readPanel(page);
  check(
    s.view === "ticket" && s.active === "tab-a1parts" && !s.shown && s.offsetH === 0,
    "a ticket of Area one on screen: the panel is hidden and takes no height",
    `active=${s.active} view=${s.view} shown=${s.shown} height=${s.offsetH}`,
  );
  await page.evaluate(() => document.querySelector("#chat-head-path .chat-head-back")?.click());
  await page.waitForTimeout(900);
  s = await readPanel(page);
  check(
    s.view === "mega" && s.shown && s.items.length === 4,
    "back to the root: the panel is shown again",
    `view=${s.view} shown=${s.shown} items=${s.items.length}`,
  );
  await page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-two"]')?.click(),
  );
  await page.waitForTimeout(1200);
  s = await readPanel(page);
  noPanelFeedTop = s.messages?.y ?? null;
  check(
    s.view === "mega" && s.active === "tab-a2root" && !s.shown && s.offsetH === 0,
    "Area two's root (its own store is empty): the panel is hidden",
    `active=${s.active} view=${s.view} shown=${s.shown} height=${s.offsetH}`,
  );
  await page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')?.click(),
  );
  await page.waitForTimeout(1200);
  s = await readPanel(page);
  check(
    s.view === "mega" && s.active === "tab-a1root" && s.shown && s.area === "area-one",
    "Area one's root again: shown",
    `active=${s.active} view=${s.view} shown=${s.shown} area=${s.area}`,
  );
});

// ── tap-goes-to-the-ticket ──
await step("tap-goes-to-the-ticket", async () => {
  const { page } = P;
  await page.tap("#chat-textarea");
  await page.keyboard.type("half a draft");
  await page.waitForTimeout(300);
  check(
    (await page.inputValue("#chat-textarea")) === "half a draft",
    "the phone's composer holds the draft before the tap",
  );
  const n0 = sends.length;
  const before = await readPanel(page);
  const sel = `${itemSel(I1.id)} .pd-opt[data-pending-option="1"]`;
  const box = await page.locator(sel).boundingBox({ timeout: 3000 });
  await page.tap(sel);
  const gone = await until(
    () => page.evaluate((s) => !document.querySelector(s), itemSel(I1.id)),
    300,
    20,
  );
  check(
    gone.v === true,
    "the item is gone on this page at once",
    `${gone.ms} ms after the tap returned`,
  );
  // Where the button was: a second tap at the same spot, as a quick double tap would land.
  const there = await page.evaluate(
    ({ x, y }) => {
      const e = document.elementFromPoint(x, y);
      return e
        ? `${e.tagName.toLowerCase()}.${[...e.classList].join(".")} "${(e.textContent ?? "").trim().slice(0, 40)}"`
        : "nothing";
    },
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  const other = await until(
    () => A.page.evaluate((s) => !document.querySelector(s), itemSel(I1.id)),
    3000,
    50,
  );
  check(
    other.v === true,
    "the item is gone on the second page within 3 s (the event)",
    `${other.ms} ms`,
  );
  await page.waitForTimeout(1500);
  const sent = sendsSince(n0);
  for (const x of sent) {
    console.log(`  chat.send params: ${redact(x)}`);
  }
  check(
    sent.length === 1,
    "exactly ONE chat.send, the tap at the same spot again sent nothing",
    `${sent.length} sends; the second tap landed on ${there}`,
  );
  const p = sent[0] ?? {};
  check(
    p.sessionKey === I1.ticket,
    "its sessionKey is the item's ticket, not the root",
    JSON.stringify(p.sessionKey),
  );
  check(p.message === LONG.text, "its message is the option's text", JSON.stringify(p.message));
  check(
    p.idempotencyKey === `pending-${I1.id}-1`,
    "its idempotencyKey is derived from the item (pending-<id>-<option>)",
    JSON.stringify(p.idempotencyKey),
  );
  check(
    !sends.some((x) => x.sessionKey === ROOT1),
    "no chat.send for the root's key",
    sends.map((x) => x.sessionKey).join(", "),
  );
  const after = await readPanel(page);
  check(
    after.userBubbles.length === before.userBubbles.length &&
      !after.userBubbles.some((b) => b.includes(LONG.text)),
    "no new bubble in the mega-chat's feed",
    `${before.userBubbles.length} → ${after.userBubbles.length} user bubbles`,
  );
  const sa = await readPanel(A.page);
  check(
    after.count === "3" && sa.count === "3",
    "the count says 3 on both pages",
    `phone ${after.count}, desktop ${sa.count}`,
  );
  check(
    after.sentShown &&
      /the parts list/.test(after.sent ?? "") &&
      (after.sent ?? "").includes(LONG.text),
    ".pd-sent names the ticket and the text",
    JSON.stringify(after.sent),
  );
  check(
    after.composer === "half a draft",
    "the composer still holds the draft",
    JSON.stringify(after.composer),
  );
  const file = readAreaFile("area-one");
  const it = file?.items?.find((i) => i.id === I1.id);
  check(
    it?.state === "answered" && it.answer?.option === 1 && it.answer?.text === LONG.text,
    "the store file marks the item answered with that option",
    JSON.stringify({ state: it?.state, answer: it?.answer }),
  );
  console.log(`  store log: ${apiLog.filter((l) => l.includes("answered")).join(" | ")}`);
  await page.screenshot({ path: join(OUT, "pending-phone-tapped.png") });
  // Long enough for anything the tap's run sets off after its end (the stand-in ends it at 600 ms).
  await page.waitForTimeout(3000);
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForPanel(page, "the phone reload");
  const r = await readPanel(page);
  const extra = sendsSince(n0).slice(1);
  check(
    sendsSince(n0).length === 1 && !r.items.some((i) => i.id === I1.id) && r.count === "3",
    "after a reload: still exactly one chat.send, the item stays gone",
    `${sendsSince(n0).length} sends, count ${r.count}, composer ${JSON.stringify(r.composer)}` +
      (extra.length ? `; the extra: ${extra.map(redact).join(" | ")}` : ""),
  );
});

// ── discuss-keeps-the-draft ──
await step("discuss-keeps-the-draft", async () => {
  const { page } = P;
  if ((await page.inputValue("#chat-textarea")) !== "half a draft") {
    console.log(
      `  (the reload left the composer at ${JSON.stringify(await page.inputValue("#chat-textarea"))}; typed the draft again)`,
    );
    await page.fill("#chat-textarea", "half a draft");
  }
  const n0 = sends.length;
  const s0 = await readPanel(page);
  const target = s0.items.find((i) => !i.guard);
  // needs undo (2026-12-08): the draft names the card: title and ticket, the question, every option, "My answer: ".
  const sentence = draftOf(storeItem(target?.id), target?.ticket);
  await page.tap(`${itemSel(target.id)} .pd-discuss`);
  await page.waitForTimeout(500);
  const c = await page.evaluate(() => {
    const ta = document.getElementById("chat-textarea");
    return {
      value: ta.value,
      focused: document.activeElement === ta,
      start: ta.selectionStart,
      end: ta.selectionEnd,
    };
  });
  check(
    c.value === `half a draft\n\n${sentence}`,
    "the composer holds the draft, an empty line, then the sentence",
    JSON.stringify(c.value),
  );
  check(
    c.focused && c.start === c.value.length && c.end === c.value.length,
    "the composer has the focus, the caret at the end",
    `focused=${c.focused} caret=${c.start}-${c.end} of ${c.value.length}`,
  );
  const s1 = await readPanel(page);
  check(sendsSince(n0).length === 0, "Discuss sent nothing", String(sendsSince(n0).length));
  check(
    s1.items.some((i) => i.id === target.id) && s1.count === s0.count,
    "the item is still in the panel",
    `count ${s0.count} → ${s1.count}`,
  );
  await page.screenshot({ path: join(OUT, "pending-phone-discuss.png") });
  await page.fill("#chat-textarea", "");
  await page.tap(`${itemSel(target.id)} .pd-discuss`);
  await page.waitForTimeout(500);
  const alone = await page.inputValue("#chat-textarea");
  check(
    alone === sentence,
    "with an empty composer the sentence stands alone",
    JSON.stringify(alone),
  );
  await page.fill("#chat-textarea", "");
  await page.evaluate(() => document.activeElement?.blur());
});

// ── discuss-reply-closes-the-card (needs undo) ──
// A Discuss draft closes its store card only when HIS composer prompt into the mega-chat, still holding the draft's
// first line, is taken by the gateway. A refused send, or a prompt without that line, closes nothing.
await step("discuss-reply-closes-the-card", async () => {
  const pg = A.page;
  await onAreaOne(pg);
  const filed = store.addItem(
    PDIR,
    {
      area: "area-one",
      ticket: k("a1price"),
      by: k("a1price"),
      title: "the paper of the price labels",
      why: "Matt paper hides the shine of the lamps. Gloss paper is cheaper.",
      options: [
        { label: "Matt", text: "Print the labels on matt paper." },
        { label: "Gloss", text: "Print the labels on gloss paper." },
      ],
      recommended: 0,
      before: null,
    },
    Date.now(),
  );
  check(filed.ok === true, "addItem files a card to discuss", filed.ok ? filed.item.id : filed.why);
  const id = filed.item.id;
  const [c1, c2] = await Promise.all([
    cardBackWithin(pg, id, 3000),
    cardBackWithin(P.page, id, 3000),
  ]);
  check(c1.v && c2.v, "it shows on both pages", `desktop ${c1.ms} ms, phone ${c2.ms} ms`);
  const want = draftOf(storeItem(id), k("a1price"));
  const discuss = async () => {
    await pg.fill("#chat-textarea", "");
    await pg.waitForTimeout(700); // past the tap guard
    await pg.click(`${itemSel(id)} .pd-discuss`);
    await pg.waitForTimeout(400);
    return pg.inputValue("#chat-textarea");
  };
  const answersSince = (n) => postBodies.slice(n).filter((b) => b.p === "/api/pending/answer");
  // 1. The gateway refuses the send: the card stays.
  const d = await discuss();
  check(d === want, "Discuss writes the draft that names the card", JSON.stringify(d));
  const b0 = postBodies.length;
  const r0 = refused.length;
  await pg.type("#chat-textarea", "Matt, the lamps shine too much.");
  refuseSends = 1;
  await pg.click("#action-btn");
  await pg.waitForTimeout(2500);
  refuseSends = 0;
  check(
    refused.length - r0 === 1 && refused.at(-1).sessionKey === ROOT1,
    "a refused send: the stand-in refused one chat.send into the mega-chat",
    `${refused.length - r0} refused`,
  );
  check(
    (await hasCard(pg, id)) && (await hasCard(P.page, id)) && storeItem(id)?.state === "open",
    "a refused send does not close the card (both pages, the store)",
    storeItem(id)?.state,
  );
  check(answersSince(b0).length === 0, "and posts no answer", JSON.stringify(answersSince(b0)));
  // 2. He deletes the draft and sends something else (a cancelled Discuss): the card stays.
  await pg.fill("#chat-textarea", "Something else first: is the shop open on Sunday?");
  const n1 = sends.length;
  const b1 = postBodies.length;
  await pg.click("#action-btn");
  await until(() => sends.length > n1, 3000);
  await pg.waitForTimeout(1500);
  check(
    sendsSince(n1).some((x) => x.sessionKey === ROOT1 && !x.message.includes("Regarding")),
    "a prompt without the draft's line went to the mega-chat",
    sendsSince(n1)
      .map((x) => JSON.stringify(x.message))
      .join(" | "),
  );
  check(
    (await hasCard(pg, id)) && (await hasCard(P.page, id)) && storeItem(id)?.state === "open",
    "a cancelled Discuss (the draft's line not sent) does not close the card",
    storeItem(id)?.state,
  );
  check(answersSince(b1).length === 0, "and posts no answer", JSON.stringify(answersSince(b1)));
  // 3. The outbox retries the refused reply with its original key.
  const n2 = sends.length;
  const b2 = postBodies.length;
  const [g1, g2] = await Promise.all([
    cardGoneWithin(pg, id, 45000),
    cardGoneWithin(P.page, id, 45000),
  ]);
  const mine = sendsSince(n2).filter((x) => x.sessionKey === ROOT1);
  check(
    mine.length === 1 && mine[0].message.startsWith(want.split("\n")[0]),
    "one chat.send into the mega-chat with the draft's first line",
    mine.map((x) => JSON.stringify(x.message.slice(0, 80))).join(" | "),
  );
  check(
    sendsSince(n2).every((x) => x.sessionKey !== k("a1price")),
    "nothing went to the ticket",
  );
  check(
    g1.v && g2.v,
    "the acknowledged automatic retry closes the card on both pages",
    `desktop ${g1.ms} ms, phone ${g2.ms} ms`,
  );
  const f = storeItem(id);
  check(
    f?.state === "answered" && f.answer?.discuss === true && f.answer.option === undefined,
    "the store: answered by Discuss, no option",
    JSON.stringify({ state: f?.state, answer: f?.answer }),
  );
  check(
    answersSince(b2).length === 1 &&
      answersSince(b2)[0].body?.discuss === true &&
      answersSince(b2)[0].body?.id === id,
    "one POST /api/pending/answer { area, id, discuss: true }",
    JSON.stringify(answersSince(b2).map((b) => b.body)),
  );
  // The answer can be taken back: Undo reopens the card and sends nothing.
  await pg.waitForTimeout(700);
  const s = await readPanel(pg);
  check(
    !!s.undo?.shown && s.undo.text === `Answered "${f?.title}" in the chat. Undo reopens the card.`,
    "the Undo row names the answer",
    JSON.stringify(s.undo?.text),
  );
  const n3 = sends.length;
  await pg.click("#pending-panel .pd-undo");
  const [u1, u2] = await Promise.all([
    cardBackWithin(pg, id, 3000),
    cardBackWithin(P.page, id, 3000),
  ]);
  check(
    u1.v && u2.v,
    "Undo brings the card back on both pages",
    `desktop ${u1.ms} ms, phone ${u2.ms} ms`,
  );
  check(
    storeItem(id)?.state === "open" && storeItem(id)?.round === 1 && sendsSince(n3).length === 0,
    "the store: open again, round 1; no chat.send",
    JSON.stringify({
      state: storeItem(id)?.state,
      round: storeItem(id)?.round,
      sends: sendsSince(n3).length,
    }),
  );
  await pg.screenshot({ path: join(OUT, "pending-discuss-undone.png") });
  store.dropItem(PDIR, "area-one", id, "pending-shots", "the discuss check is over", Date.now());
  await Promise.all([cardGoneWithin(pg, id, 3000), cardGoneWithin(P.page, id, 3000)]);
  await pg.fill("#chat-textarea", "");
});

// ── tool-write-reaches-the-page ──
await step("tool-write-reaches-the-page", async () => {
  const input = {
    area: "area-one",
    ticket: k("a1parts"),
    by: k("a1parts"),
    title: "the delivery day",
    why: "The bolts can come on Monday or on Thursday. Thursday is free of charge.",
    options: [
      { label: "Monday", text: "Monday" },
      { label: "Thursday", text: "Thursday" },
    ],
    recommended: 1,
    before: null,
  };
  const r = fromOutside("addItem", [PDIR, input, Date.now()]);
  check(r.ok === true, "addItem in a child process files a fourth item", r.ok ? r.item.id : r.why);
  const id = r.item?.id;
  const on = (page) =>
    until(() => page.evaluate((s) => !!document.querySelector(s), itemSel(id)), 3000, 50);
  const [a, p] = await Promise.all([on(A.page), on(P.page)]);
  check(a.v && p.v, "both pages show it within 3 s", `desktop ${a.ms} ms, phone ${p.ms} ms`);
  const d = fromOutside("dropItem", [PDIR, "area-one", id, k("a1parts"), "test", Date.now()]);
  check(d.ok === true, "dropItem in a child process", d.ok ? d.item.state : d.why);
  const off = (page) =>
    until(() => page.evaluate((s) => !document.querySelector(s), itemSel(id)), 3000, 50);
  const [a2, p2] = await Promise.all([off(A.page), off(P.page)]);
  check(
    a.v && p.v && a2.v && p2.v,
    "both pages lose it within 3 s",
    `desktop ${a2.ms} ms, phone ${p2.ms} ms`,
  );
});

// ── command-shaped-options-are-not-buttons ──
await step("command-shaped-options-are-not-buttons", async () => {
  const base = {
    area: "area-two",
    ticket: k("a2shelf"),
    by: k("a2shelf"),
    title: "the shelf order",
    why: "Two orders are possible.",
    recommended: null,
    before: null,
  };
  for (const text of ["allow JEV-AB12CD", "/clear"]) {
    const r = store.addItem(
      PDIR,
      {
        ...base,
        options: [
          { label: "Do it", text },
          { label: "Keep", text: "Keep the old order" },
        ],
      },
      Date.now(),
    );
    check(
      r.ok === false,
      `addItem refuses an option ${JSON.stringify(text)}`,
      r.ok ? "filed" : r.why,
    );
  }
  const at = new Date().toISOString();
  const forged = (id, title, text) => ({
    id,
    area: "area-two",
    ticket: k("a2shelf"),
    title,
    why: "Written by hand, past the store's check.",
    options: [
      { label: "Do it", text },
      { label: "Keep", text: "Keep the old order" },
    ],
    recommended: 0,
    before: null,
    by: k("a2shelf"),
    at,
    state: "open",
  });
  writeFileSync(
    areaFile("area-two"),
    JSON.stringify({
      v: 1,
      items: [
        forged("n-forged0allow", "the shelf order", "allow JEV-AB12CD"),
        forged("n-forged00clear", "the old list", "/clear"),
        {
          ...forged("n-forgedblocked", "no available option", "/clear"),
          options: [
            { label: "Clear", text: "/clear" },
            { label: "Grant", text: "allow JEV-AB12CD" },
          ],
        },
      ],
    }),
  );
  const { page } = A;
  await page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-two"]')?.click(),
  );
  // Area one may hold two store items too: wait for Area two's panel, not just for a count.
  const seen = await until(async () => {
    const x = await readPanel(page);
    return x.shown && x.area === "area-two" && x.items.filter((i) => !i.guard).length === 2;
  }, 4000);
  const s = await readPanel(page);
  check(
    seen.v && s.shown && s.area === "area-two",
    "the hand-written file reaches Area two's panel",
    `${s.items.length} items after ${seen.ms} ms, area ${s.area}`,
  );
  check(
    s.items.length === 2 &&
      s.items.every((i) => i.opts.length === 1 && i.text.includes("Keep the old order")),
    "only the safe option is shown on each mixed card; the fully blocked card does not count",
    ids(s),
  );
  await page.locator("#pending-panel").screenshot({ path: join(OUT, "pending-command.png") });
  // A forced tap: a forged option button put into the item, clicked.
  const n0 = sends.length;
  const w0 = warnings.length;
  for (const id of ["n-forged0allow", "n-forged00clear"]) {
    await page.evaluate((sel) => {
      const acts = document.querySelector(`${sel} .pd-acts`) ?? document.querySelector(sel);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "choice-btn pd-opt pd-forged";
      b.setAttribute("data-pending-option", "0");
      b.textContent = "Do it";
      acts?.prepend(b);
    }, itemSel(id));
    await page.click(`${itemSel(id)} .pd-forged`, { force: true }).catch(() => {});
  }
  await page.waitForTimeout(1200);
  check(
    sendsSince(n0).length === 0,
    "a forced tap on either sends nothing",
    sendsSince(n0)
      .map((x) => redact(x))
      .join(" | ") || "0 sends",
  );
  console.log(`  page warnings: ${warnings.slice(w0).join(" | ") || "none"}`);
  check(
    (readAreaFile("area-two")?.items ?? []).every((i) => i.state === "open"),
    "nothing in the store was answered",
  );
  writeFileSync(areaFile("area-two"), JSON.stringify({ v: 1, items: [] }));
  const hid = await until(async () => !(await readPanel(page)).shown, 4000);
  check(hid.v, "emptied again: Area two's panel hides", `${hid.ms} ms`);
  await page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')?.click(),
  );
  await page.waitForTimeout(1200);
});

// ── guard-item ──
await step("guard-item", async () => {
  const { page } = A;
  const s = await readPanel(page);
  const g = s.items.find((i) => i.guard);
  check(
    !!g && s.items.at(-1) === g,
    "the guard's hold is an item pd-item--guard, after the store's items",
    ids(s),
  );
  if (!g) {
    return;
  }
  check(
    /the summer plan/.test(g.title ?? "") && g.why === HOLD.ask,
    "its title is the ticket's, its explanation the guard's question",
    JSON.stringify({ title: g.title, why: g.why }),
  );
  check(g.ticket === HOLD.sessionKey, ".pd-ticket opens the held ticket", JSON.stringify(g.ticket));
  check(!!g.discuss, "Discuss is offered on it too");
  console.log(
    `  its own acts: ${JSON.stringify(g.acts.map((a) => `${a.cls} "${a.text}"`))}; option buttons ${g.opts.length}`,
  );
  await page
    .locator(`#pending-panel .pd-item--guard`)
    .screenshot({ path: join(OUT, "pending-guard.png") });
  const allow = g.acts.find((a) => a.allow);
  check(
    !!allow && allow.text === "Allow",
    "the guard's own act is there (Allow, [data-pending-allow])",
    g.acts.map((a) => a.text).join(", ") || "no act",
  );
  if (!allow) {
    return;
  }
  const n0 = sends.length;
  const q0 = asked.length;
  await page.click("#pending-panel .pd-item--guard [data-pending-allow]");
  await page.waitForTimeout(1500);
  const sent = sendsSince(n0);
  const rpc = asked.slice(q0).filter((a) => a.method.startsWith("amygdala2."));
  for (const x of sent) {
    console.log(`  chat.send params: ${redact(x)}`);
  }
  for (const x of rpc) {
    console.log(`  ${x.method} ${redact(x.params)}`);
  }
  check(
    sent.length === 1 &&
      sent[0].sessionKey === HOLD.sessionKey &&
      sent[0].message === `allow ${HOLD.grant}`,
    "Allow sends the guard's own words (allow <its code>) to the held ticket, once",
    sent.map((x) => `${x.sessionKey} ${JSON.stringify(x.message)}`).join(" | ") ||
      `no chat.send; rpc: ${rpc.map((x) => x.method).join(",") || "none"}`,
  );
  check(!sent.some((x) => x.sessionKey === ROOT1), "nothing went to the root");
});

// ── fold-count-agrees ──
await step("fold-count-agrees", async () => {
  const { page } = P;
  const panel = await readPanel(page);
  await page.tap("#phone-chat-btn");
  await page.waitForTimeout(600);
  const fold = '#phone-sheet [data-phone-tab="tab-a1root"] [data-phone-fold="area-one"]';
  await page.tap(fold);
  await page.waitForTimeout(500);
  const sum = await page.evaluate(() => {
    const el = document.querySelector('#phone-sheet [data-phone-sum="area-one"]');
    const n = (cls) => Number(el?.querySelector(`.${cls} b`)?.textContent ?? 0);
    return el
      ? {
          text: el.textContent.replace(/\s+/g, " ").trim(),
          blocked: n("phone-sum-blocked"),
          waiting: n("phone-sum-waiting"),
        }
      : null;
  });
  check(!!sum, "folded, Area one shows its summary line", JSON.stringify(sum));
  check(
    !!sum && sum.blocked + sum.waiting === Number(panel.count),
    "the summary's waiting and blocked numbers add up to the panel's count",
    `${sum?.waiting} waiting + ${sum?.blocked} blocked vs count ${panel.count} (${ids(panel)}); "${sum?.text}"`,
  );
  await page.tap(fold);
  await page.waitForTimeout(300);
  await page.tap("#phone-chat-btn");
  await page.waitForTimeout(400);
});

// ── looks ──
await step("looks", async () => {
  for (const theme of ["night", "linen"]) {
    const { ctx, page } = await openPage(theme, DESKTOP, theme);
    const s = await readPanel(page);
    const themed = await page.evaluate(() => document.body.classList.contains("look-themed"));
    check(
      s.shown && s.items.length >= 1 && themed,
      `${theme}: the panel is drawn in the look`,
      `${s.items.length} items, look-themed=${themed}`,
    );
    const colors = await page.evaluate(() => {
      const p = document.getElementById("pending-panel");
      const it = p?.querySelector(".pd-item");
      const c = (e, prop) => (e ? getComputedStyle(e)[prop] : null);
      return {
        panel: c(p, "backgroundColor"),
        item: c(it, "backgroundColor"),
        title: c(it?.querySelector(".pd-item-title"), "color"),
        why: c(it?.querySelector(".pd-why"), "color"),
      };
    });
    console.log(`  ${theme}: ${JSON.stringify(colors)}`);
    await page
      .locator(".chat-area")
      .first()
      .screenshot({ path: join(OUT, `pending-${theme}.png`) });
    await ctx.close();
  }
});

// ── last-item-leaves ──
await step("last-item-leaves", async () => {
  const { page } = A;
  const n0 = sends.length;
  for (let round = 0; round < 10; round++) {
    const s = await readPanel(page);
    const it = s.items.find((i) => !i.guard && i.opts.length > 0);
    if (!it) {
      break;
    }
    await page.click(`${itemSel(it.id)} .pd-opt[data-pending-option="0"]`);
    await page.waitForTimeout(900);
  }
  const answered = sendsSince(n0);
  check(
    answered.length >= 1 && answered.every((x) => x.sessionKey !== ROOT1),
    "every store item answered by a tap, none to the root",
    answered
      .map((x) => `${x.sessionKey.split(":").pop()} ${JSON.stringify(x.message)}`)
      .join(" | "),
  );
  check(
    (store.openItems(PDIR)["area-one"] ?? []).length === 0,
    "the store holds no open item for Area one",
    JSON.stringify((store.openItems(PDIR)["area-one"] ?? []).map((i) => i.id)),
  );
  openHolds.delete(HOLD.id);
  broadcast("amygdala2.intervention", { ...HOLD, state: "released" });
  // The last tap's sent line may hold the place for a few seconds.
  await page.waitForTimeout(7500);
  // needs undo (2026-12-08): the desktop answered last, so its Undo row is on show for UNDO_MS (2 minutes) and keeps
  // the section in its note shape: the row alone (no empty head), small, lying over the top of the feed. The phone
  // made no act: hidden, no height.
  const lastId = answered.at(-1)?.idempotencyKey?.match(/^pending-(.+)-\d+$/)?.[1] ?? null;
  const lastItem = lastId ? storeItem(lastId) : null;
  let s = await readPanel(page);
  check(
    s.shown &&
      s.cls.split(/\s+/).includes("pd--note") &&
      s.items.length === 0 &&
      !s.headShown &&
      !!s.undo?.shown &&
      s.undo.btnShown &&
      s.undo.attr &&
      s.box.h <= 44,
    "desktop: the Undo row alone is on show (note shape, no head, no cards), at most 44 px high",
    `class=${s.cls} head=${s.headShown} items=${s.items.length} undo=${s.undo?.shown} height=${Math.round(s.box?.h)}`,
  );
  check(
    !!lastItem &&
      s.undo?.text ===
        `Answered "${lastItem.title}". Undo reopens the card; the message already sent stays in the ticket.`,
    "desktop: it names the answer and says the sent message stays in the ticket",
    JSON.stringify(s.undo?.text),
  );
  check(
    s.exists && noPanelFeedTop !== null && Math.abs((s.messages?.y ?? -1) - noPanelFeedTop) <= 1,
    "desktop: the feed starts where it starts in a mega view with no panel (the row lies over it)",
    `${Math.round(s.messages?.y)} vs ${Math.round(noPanelFeedTop)} px`,
  );
  await page.screenshot({ path: join(OUT, "pending-undo-row.png") });
  const ph = await readPanel(P.page);
  check(
    !ph.shown && ph.offsetH === 0,
    "phone: the panel is hidden and takes no height",
    `shown=${ph.shown} hidden=${ph.hiddenAttr} height=${ph.offsetH} items=${ph.items.length}`,
  );
  // Undo the accepted answer: the card comes back on both pages, nothing is sent or unsent.
  const n1 = sends.length;
  const b1 = postBodies.length;
  const h1 = HIST.get(lastItem?.ticket)?.length ?? 0;
  await page.click("#pending-panel .pd-undo");
  const [u1, u2] = await Promise.all([
    cardBackWithin(page, lastId, 3000),
    cardBackWithin(P.page, lastId, 3000),
  ]);
  check(
    u1.v && u2.v,
    "Undo of the answer: the card is back on both pages",
    `desktop ${u1.ms} ms, phone ${u2.ms} ms`,
  );
  const back = storeItem(lastId);
  check(
    back?.state === "open" && back.round === 1 && !back.answer,
    "the store: open again, round 1, no answer",
    JSON.stringify({ state: back?.state, round: back?.round, answer: back?.answer ?? null }),
  );
  const undoPosts = postBodies.slice(b1).filter((x) => x.p === "/api/pending/answer");
  check(
    undoPosts.length === 1 &&
      undoPosts[0].body?.undo === true &&
      undoPosts[0].body?.id === lastId &&
      undoPosts[0].body?.at === lastItem?.answer?.at,
    "one POST /api/pending/answer { area, id, undo: true, at: the answer's own time }",
    JSON.stringify(undoPosts.map((x) => x.body)),
  );
  check(
    sendsSince(n1).length === 0 && (HIST.get(lastItem?.ticket)?.length ?? 0) === h1,
    "no chat.send, and the ticket keeps the message it got",
    `${sendsSince(n1).length} sends, ${h1} → ${HIST.get(lastItem?.ticket)?.length ?? 0} rows`,
  );
  // A new tap is a new prompt: its idempotency key carries the round.
  await page.waitForTimeout(800);
  await page.click(`${itemSel(lastId)} .pd-opt[data-pending-option="0"]`);
  await until(() => sends.length > n1, 3000);
  await page.waitForTimeout(800);
  const again = sendsSince(n1);
  check(
    again.length === 1 && again[0].idempotencyKey === `pending-${lastId}-0-r1`,
    "the next tap sends once, with a new key (pending-<id>-<option>-r1)",
    again.map((x) => x.idempotencyKey).join(", "),
  );
  check(
    storeItem(lastId)?.state === "answered",
    "and the store records it",
    storeItem(lastId)?.state,
  );
  // The Undo row goes when its two minutes end; the panel is then hidden with no height.
  const gone = await until(async () => !(await readPanel(page)).shown, 130_000, 1000);
  s = await readPanel(page);
  check(
    gone.v && !s.shown && s.offsetH === 0,
    "desktop: when the Undo's two minutes end, the panel is hidden and takes no height",
    `after ${Math.round(gone.ms / 1000)} s: shown=${s.shown} height=${s.offsetH}`,
  );
  check(
    s.exists && noPanelFeedTop !== null && Math.abs((s.messages?.y ?? -1) - noPanelFeedTop) <= 1,
    "desktop: the feed starts where it starts in a mega view with no panel",
    `${Math.round(s.messages?.y)} vs ${Math.round(noPanelFeedTop)} px`,
  );
  await page.screenshot({ path: join(OUT, "pending-gone.png") });
});

// ══ round 4: Dismiss on the panel's cards (contract C8: the button, the tap, Undo (round 5; the foot line is gone), the guard's card,
// the ticket tool's refusal and --again, the sweep's section) ══
// Fresh cards after last-item-leaves: four store items for Area one and a second held step on the summer plan.

// ── the ticket tool: the REAL scripts/openclaw-ticket.mjs main(), as report-shots.mjs runs it; the gateway, the wake
// and the clock are stand-ins, injected as extensions/tinkerclaw-megachat/cli/openclaw-ticket.test.mjs injects them ──
const TICKET_MODULE = resolve(here, "../../scripts/openclaw-ticket.mjs");
let ticketTool = null;
let ticketWhy = "";
try {
  ticketTool = await import(pathToFileURL(TICKET_MODULE).href);
} catch (e) {
  ticketWhy = String(e?.message ?? e).split("\n")[0];
}
const toolWords = []; // what the tool printed, for the report: { args, code, out, err }
/** Runs the ticket tool as `caller` (a ticket or an area's root) on this desk file, and so on this store. */
async function runTool(caller, args) {
  if (!ticketTool) {
    throw new Error(`the ticket tool did not load: ${ticketWhy}`);
  }
  const out = [];
  const err = [];
  const code = await ticketTool.main(args, {
    env: {
      TC_SESSION_KEY: caller,
      TINKER_UI_STATE: DESK_FILE,
      OPENCLAW_STATE_DIR: join(RUN_DIR, "tool-state"),
    },
    gw: {
      call: async (method, params) => {
        if (method === "chat.history") {
          const key = ticketTool.canon(String(params?.sessionKey ?? ""));
          const rows = [...(HIST.get(key) ?? [])];
          return { sessionKey: key, messages: rows.slice(-(Number(params?.limit) || 200)) };
        }
        if (method === "sessions.list") {
          return { sessions: sessionRows() };
        }
        if (method === "sessions.preview") {
          return { previews: [] };
        }
        throw new Error(`the stand-in gateway has no ${method}`);
      },
    },
    armWake: async () => ({ ok: false, why: "no wake in the shots" }),
    disarmWake: () => {},
    sleep: async () => {},
    now: () => Date.now(),
    out: (line) => out.push(String(line)),
    err: (line) => err.push(String(line)),
  });
  const shown = args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
  console.log(`  $ openclaw-ticket.mjs ${shown}   (as ${caller.split(":").pop()}, exit ${code})`);
  for (const l of [...out, ...err.map((x) => `ERR ${x}`)]) {
    console.log(`    ${l}`);
  }
  toolWords.push({ args: shown, code, out, err });
  return { code, out, err };
}
const SWEEP_HEAD = "He dismissed on the panel since your last sweep";
/** The sweep's section on what he dismissed: its head and its "- " lines, or []. */
function sweepSectionOf(lines) {
  const i = lines.findIndex((l) => l.startsWith(SWEEP_HEAD));
  if (i < 0) {
    return [];
  }
  const sec = [lines[i]];
  for (const l of lines.slice(i + 1)) {
    if (!l.startsWith("- ")) {
      break;
    }
    sec.push(l);
  }
  return sec;
}
const sweepPrinted = []; // the sections as printed, for the report

const R4_INPUTS = [
  {
    area: "area-one",
    ticket: k("a1parts"),
    by: k("a1parts"),
    title: "the delivery day for the bolts",
    why: "The bolts can come on Monday or on Thursday. Thursday is free of charge.",
    options: [
      { label: "Monday", text: "Monday" },
      { label: "Thursday", text: "Thursday" },
    ],
    recommended: 1,
    before: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    filedAgo: 45,
  },
  {
    area: "area-one",
    ticket: k("a1price"),
    by: k("a1price"),
    title: "the order in which the new price labels go on the shelves of the front aisle",
    why: "The labels can follow the prices or the names. By price, the cheap goods sit together.",
    options: [
      { label: "By price", text: "Put the labels in price order." },
      { label: "By name", text: "Put the labels in name order." },
    ],
    recommended: 0,
    before: null,
    filedAgo: 40,
  },
  {
    area: "area-one",
    ticket: k("a1price"),
    by: k("a1price"),
    title: "the colour of the price labels",
    why: "White labels are cheaper. Yellow ones are easier to see.",
    options: [
      { label: "White", text: "White" },
      { label: "Yellow", text: "Yellow" },
    ],
    recommended: null,
    before: null,
    filedAgo: 30,
  },
  {
    area: "area-one",
    ticket: k("a1summer"),
    by: k("a1summer"),
    title: "the week of the summer trip",
    why: "Two weeks are free for everyone. The first one is cheaper.",
    options: [
      { label: "First week of July", text: "The first week of July" },
      { label: "Last week of July", text: "The last week of July" },
    ],
    recommended: null,
    before: null,
    filedAgo: 20,
  },
];
const R = []; // R[0] has a closing time; R[1] is the one dismissed, put back and filed again; R[2] the sweep's
const HOLD2 = {
  ...HOLD,
  id: "iv-summer-2",
  ts: Date.now() - 30_000,
  turnId: "turn-iv-summer-2",
  grant: "JEV-7Q2W9P",
};
const r4Sel = {
  card: (id) => itemSel(id),
  dismiss: (id) => `${itemSel(id)} .pd-dismiss`,
  guard: `guard:${HOLD2.id}`,
};
const callsSince = (n, path, method = "POST") =>
  pendingCalls.slice(n).filter((c) => c.p === path && c.m === method);
/** The phone's fold summary of Area one: blocked + waiting, read from the chats sheet and closed again. */
async function foldSum(page) {
  await page.tap("#phone-chat-btn");
  await page.waitForTimeout(600);
  const fold = '#phone-sheet [data-phone-tab="tab-a1root"] [data-phone-fold="area-one"]';
  await page.tap(fold);
  await page.waitForTimeout(500);
  const sum = await page.evaluate(() => {
    const el = document.querySelector('#phone-sheet [data-phone-sum="area-one"]');
    const n = (cls) => Number(el?.querySelector(`.${cls} b`)?.textContent ?? 0);
    return el
      ? {
          text: el.textContent.replace(/\s+/g, " ").trim(),
          blocked: n("phone-sum-blocked"),
          waiting: n("phone-sum-waiting"),
        }
      : null;
  });
  await page.tap(fold);
  await page.waitForTimeout(300);
  await page.tap("#phone-chat-btn");
  await page.waitForTimeout(400);
  return sum;
}
const areaTabLine = (page) =>
  page.evaluate(
    () =>
      document
        .querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')
        ?.textContent.replace(/\s+/g, " ")
        .trim() ?? null,
  );
/** Both pages back on Area one's mega view, the panel unfolded. */
async function onAreaOne(page) {
  const s = await readPanel(page);
  if (s.view !== "mega" || s.area !== "area-one") {
    await page.evaluate(() =>
      document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')?.click(),
    );
    await page.waitForTimeout(1200);
  }
}

// ── r4-setup ──
await step("r4-setup", async () => {
  const t = Date.now();
  for (const { filedAgo, ...input } of R4_INPUTS) {
    const r = store.addItem(PDIR, input, t - filedAgo * 60_000);
    check(r.ok === true, `addItem files "${input.title}"`, r.ok ? r.item.id : r.why);
    R.push(r.ok ? r.item : { ...input, id: null });
  }
  openHolds.set(HOLD2.id, HOLD2);
  amyOn = true;
  broadcast("amygdala2.intervention", HOLD2);
  // A reload of each page, so both start from the same first paint with the five cards.
  for (const pg of [A.page, P.page]) {
    await pg.reload({ waitUntil: "domcontentloaded" });
    await waitForPanel(pg, "the round-4 reload");
    await onAreaOne(pg);
  }
  const want = [...R.map((x) => x.id), r4Sel.guard].join(", ");
  for (const [name, pg] of [
    ["desktop", A.page],
    ["phone", P.page],
  ]) {
    const s = await readPanel(pg);
    check(
      s.shown && s.items.map((i) => (i.guard ? `guard:${HOLD2.id}` : i.id)).join(", ") === want,
      `${name}: the panel shows the four new cards and the held step, in the store's order`,
      ids(s),
    );
  }
});

// ── the-button ──
await step("the-button", async () => {
  for (const [name, pg] of [
    ["desktop", A.page],
    ["phone", P.page],
  ]) {
    const s = await readPanel(pg);
    const bad = s.items.filter(
      (i) =>
        !(
          i.last?.attr &&
          i.last.cls === "pd-dismiss" &&
          i.last.text === "Dismiss" &&
          i.last.prev === "pd-discuss" &&
          i.last.title === "Close this card. Nothing is sent to the ticket. Undo puts it back."
        ),
    );
    check(
      s.items.length === 5 && bad.length === 0,
      `${name}: on every card the last button is Dismiss (button.pd-dismiss[data-pending-dismiss], its title), right after Discuss`,
      bad.length
        ? bad.map((i) => `${i.id ?? i.title}: ${JSON.stringify(i.last)}`).join(" | ")
        : `${s.items.length} cards`,
    );
    const late = s.items.find((i) => i.id === R[0].id);
    check(
      !!late?.before && !!late.dismiss,
      `${name}: the card with a closing time has it too`,
      JSON.stringify({ before: late?.before, dismiss: !!late?.dismiss }),
    );
    const g = s.items.find((i) => i.guard);
    check(
      !!g?.dismiss && g.acts.some((a) => a.allow) && g.last?.cls === "pd-dismiss",
      `${name}: the guard's Allow card has it, after Allow and Discuss (the page lane built it there)`,
      g ? g.acts.map((a) => a.text).join(", ") : "no guard card",
    );
    const sizes = s.items.map((i) => ({
      who: i.id ?? "guard",
      d: i.dismiss,
      q: i.discuss,
      card: i.box,
    }));
    const wrong = sizes.filter(
      ({ d, q, card }) =>
        !d ||
        d.over ||
        d.lines !== 1 ||
        Math.abs(d.h - q.h) > 1 ||
        d.x < card.x - 0.5 ||
        d.r > card.r + 0.5 ||
        d.r > s.vw ||
        (name === "phone" && d.h < 40),
    );
    check(
      wrong.length === 0,
      `${name}: Dismiss is ${name === "phone" ? "at least 40 px high, " : ""}as high as Discuss, one line, not clipped, inside its card`,
      wrong.length
        ? wrong.map((w) => `${w.who}: ${JSON.stringify(w.d)} discuss h ${w.q?.h}`).join(" | ")
        : `Dismiss ${Math.round(sizes[0].d.w)}x${Math.round(sizes[0].d.h)} px, Discuss ${Math.round(sizes[0].q.w)}x${Math.round(sizes[0].q.h)} px`,
    );
    // A Dismiss that wraps away from Discuss's row must not land under an answer (an option, or Allow): a slip of
    // the finger from the answer would close the card. On Discuss's row (or wrapped with it) it is as designed.
    const under = s.items.filter((i) => {
      const d = i.dismiss;
      const q = i.discuss;
      if (!d || !q || Math.abs(d.y - q.y) <= 1) {
        return false;
      }
      const answers = [
        ...i.opts.map((o) => o.box),
        ...i.acts.filter((a) => a.allow).map((a) => a.box),
      ];
      return answers.some((o) => o.x < d.r - 0.5 && o.r > d.x + 0.5) || !(q.x < d.r && q.r > d.x);
    });
    check(
      under.length === 0,
      `${name}: a Dismiss that wraps off Discuss's row sits under Discuss, not under an option or Allow`,
      under.length
        ? under
            .map(
              (i) =>
                `${i.id ?? "guard"}: Dismiss at x ${Math.round(i.dismiss.x)}-${Math.round(i.dismiss.r)} y ${Math.round(i.dismiss.y)}, Discuss at x ${Math.round(i.discuss.x)} y ${Math.round(i.discuss.y)}`,
            )
            .join(" | ")
        : "none",
    );
    const row = s.items.filter((i) => Math.abs(i.dismiss.y - i.discuss.y) > 1);
    console.log(
      `  ${name}: Dismiss sits on Discuss's row on ${s.items.length - row.length} of ${s.items.length} cards${row.length ? ` (on its own row: ${row.map((i) => i.id ?? "guard").join(", ")})` : ""}`,
    );
    check(
      s.doc.sw <= s.doc.cw && (!s.listScroll || s.listScroll.sw <= s.listScroll.cw),
      `${name}: no sideways scroll with the button`,
      `doc ${s.doc.sw}/${s.doc.cw}, list ${s.listScroll?.sw}/${s.listScroll?.cw}`,
    );
  }
  await A.page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "pending-desktop-dismiss.png") });
  await P.page.screenshot({ path: join(OUT, "pending-phone-dismiss.png") });
  await A.page
    .locator("#pending-panel .pd-item--guard")
    .screenshot({ path: join(OUT, "pending-guard-dismiss.png") });
});

// ── dismiss-closes-everywhere (and the quick second tap) ──
let quick = null; // what the 50 ms tap saw, for its own step
await step("dismiss-closes-everywhere", async () => {
  const tap = P.page; // page A of the brief: the phone, by touch
  const other = A.page; // page B: the desktop
  const it = R[1];
  const sum0 = await foldSum(tap);
  const tab0 = await areaTabLine(other);
  await tap.tap("#chat-textarea");
  await tap.keyboard.type("half a draft");
  await tap.evaluate(() => document.activeElement?.blur());
  await tap.waitForTimeout(300);
  const s0 = await readPanel(tap);
  const o0 = await readPanel(other);
  const n0 = sends.length;
  const q0 = asked.length;
  const c0 = pendingCalls.length;
  const h0 = HIST.get(it.ticket)?.length ?? 0;
  const next = R[2];
  await tap.tap(r4Sel.dismiss(it.id));
  const t0 = Date.now();
  // At once: the card is gone and the next card's first option has moved up into its place.
  const at = await tap.evaluate(
    ({ card, opt }) => {
      const o = document.querySelector(opt);
      const r = o?.getBoundingClientRect();
      const x = r ? r.left + r.width / 2 : 0;
      const y = r ? r.top + r.height / 2 : 0;
      const e = r ? document.elementFromPoint(x, y) : null;
      return {
        gone: !document.querySelector(card),
        x,
        y,
        hit: e
          ? `${e.tagName.toLowerCase()}.${[...e.classList].join(".")} "${(e.textContent ?? "").trim().slice(0, 30)}"`
          : "nothing",
        isOpt: !!e && !!o && (e === o || o.contains(e)),
      };
    },
    {
      card: itemSel(it.id),
      opt: `${itemSel(next.id)} .pd-opt[data-pending-option="0"]`,
    },
  );
  const read = Date.now() - t0;
  await sleep(Math.max(0, 50 - (Date.now() - t0)));
  const t1 = Date.now() - t0;
  await tap.touchscreen.tap(at.x, at.y);
  quick = { ...at, after: t1, read };
  check(
    at.gone,
    "page A (phone): the card is gone at once",
    `read ${read} ms after the tap returned`,
  );
  const b = await cardGoneWithin(other, it.id, 3000);
  check(b.v === true, "page B (desktop): gone within 3 s, no reload", `${b.ms} ms`);
  await tap.waitForTimeout(1500);
  const s1 = await readPanel(tap);
  const o1 = await readPanel(other);
  check(
    Number(s0.count) - Number(s1.count) === 1 && Number(o0.count) - Number(o1.count) === 1,
    "the panel's count dropped by one on both pages",
    `phone ${s0.count} → ${s1.count}, desktop ${o0.count} → ${o1.count}`,
  );
  check(
    s1.composer === "half a draft",
    "the composer's text is unchanged",
    JSON.stringify(s1.composer),
  );
  const file = storeItem(it.id);
  const dAt = Date.parse(file?.dismissed?.at ?? "");
  check(
    file?.state === "dismissed" && Math.abs(dAt - t0) < 10_000,
    "the store's file on disk: the item is there, state dismissed, with the time",
    JSON.stringify({ state: file?.state, dismissed: file?.dismissed }),
  );
  const sent = sendsSince(n0);
  const frames = asked.slice(q0).filter((a) => a.method === "chat.send");
  check(
    sent.length === 0 && frames.length === 0,
    "0 chat.send left the page",
    `${sent.length} sends, ${frames.length} frames`,
  );
  check(
    callsSince(c0, "/api/pending/answer").length === 0,
    "0 POST to /api/pending/answer",
    String(callsSince(c0, "/api/pending/answer").length),
  );
  const posts = callsSince(c0, "/api/pending/dismiss");
  check(posts.length === 1, "exactly one POST to /api/pending/dismiss", String(posts.length));
  check(
    (HIST.get(it.ticket)?.length ?? 0) === h0,
    "the ticket's transcript has no new row",
    `${h0} → ${HIST.get(it.ticket)?.length ?? 0} rows`,
  );
  console.log(`  store log: ${apiLog.filter((l) => l.includes(`id=${it.id}`)).join(" | ")}`);
  const sum1 = await foldSum(tap);
  check(
    !!sum0 &&
      !!sum1 &&
      sum0.blocked + sum0.waiting - (sum1.blocked + sum1.waiting) === 1 &&
      sum1.blocked + sum1.waiting === Number(s1.count),
    "the phone's fold summary dropped by one and still adds up to the panel's count",
    `"${sum0?.text}" → "${sum1?.text}", count ${s1.count}`,
  );
  const tab1 = await areaTabLine(other);
  // The area tab's second line counts chats (to review, thinking, or how many): no number from the panel
  // (area-tabs.ts areaLine; the page lane's report says so). What holds: the dismissal does not change it.
  check(
    tab1 === tab0,
    "the area tab carries no panel number: its line did not change",
    `"${tab0}" → "${tab1}"`,
  );
  await tap.reload({ waitUntil: "domcontentloaded" });
  await waitForPanel(tap, "the phone reload after Dismiss");
  const s2 = await readPanel(tap);
  check(
    !s2.items.some((i) => i.id === it.id) && s2.count === s1.count,
    "reload page A: still gone",
    `count ${s2.count}, ${ids(s2)}`,
  );
});

// ── quick-second-tap ──
await step("quick-second-tap", async () => {
  if (!quick) {
    check(false, "the Dismiss step did not reach its tap");
    return;
  }
  console.log(
    `  the second tap: ${quick.after} ms after the Dismiss tap returned, at (${Math.round(quick.x)}, ${Math.round(quick.y)}), on ${quick.hit}`,
  );
  check(
    quick.isOpt && quick.after <= 80,
    "the second tap landed on the next card's first option, about 50 ms after Dismiss",
    `${quick.hit}, ${quick.after} ms`,
  );
  const items = readAreaFile("area-one")?.items ?? [];
  const next = items.find((i) => i.id === R[2].id);
  check(
    next?.state === "open" && !next.answer,
    "nothing was answered: the next card is still open in the store",
    JSON.stringify({ state: next?.state, answer: next?.answer ?? null }),
  );
  const dismissed = items.filter((i) => i.state === "dismissed").map((i) => i.id);
  check(
    dismissed.length === 1 && dismissed[0] === R[1].id,
    "nothing else was dismissed",
    dismissed.join(", "),
  );
  const s = await readPanel(P.page);
  check(
    s.items.some((i) => i.id === R[2].id),
    "the next card is still on the page",
    ids(s),
  );
});

// ── undo-after-dismiss (needs undo, 2026-12-08: the foot line and its count are gone; one Undo takes back the last
// Dismiss, on the page that made it) ──
/** No dismissed count and no dismissed list anywhere on the page (the classes of the old foot line, its words). */
function checkNoTally(name, s) {
  check(
    s.dismissedDrawn.nodes === 0 && s.dismissedDrawn.text === null,
    `${name}: no dismissed count and no dismissed list drawn anywhere`,
    JSON.stringify(s.dismissedDrawn),
  );
}
await step("undo-after-dismiss", async () => {
  const it = R[1];
  // dismiss-closes-everywhere left it dismissed (and reloaded the phone, which ends that page's Undo).
  for (const [name, pg] of [
    ["desktop", A.page],
    ["phone", P.page],
  ]) {
    checkNoTally(`${name}, with a card dismissed in the store`, await readPanel(pg));
  }
  const put = store.restoreItem(PDIR, "area-one", it.id, Date.now());
  check(
    put.ok === true,
    "the card put back in the store for the Undo checks",
    put.ok ? it.id : put.why,
  );
  const [p1, p2] = await Promise.all([
    cardBackWithin(A.page, it.id, 3000),
    cardBackWithin(P.page, it.id, 3000),
  ]);
  check(p1.v && p2.v, "it shows on both pages", `desktop ${p1.ms} ms, phone ${p2.ms} ms`);
  const at0 = storeItem(it.id)?.at;
  for (const [name, pg, other, how] of [
    ["desktop", A.page, P.page, "click"],
    ["phone", P.page, A.page, "tap"],
  ]) {
    await pg.waitForTimeout(700); // past the tap guard
    const n0 = sends.length;
    const b0 = postBodies.length;
    const h0 = HIST.get(it.ticket)?.length ?? 0;
    await pg[how](r4Sel.dismiss(it.id));
    const g = await cardGoneWithin(other, it.id, 3000);
    const dismissedAt = storeItem(it.id)?.dismissed?.at;
    check(
      g.v && !(await hasCard(pg, it.id)) && storeItem(it.id)?.state === "dismissed",
      `${name}: Dismiss: gone on both pages, dismissed in the store`,
      `${g.ms} ms, ${storeItem(it.id)?.state}`,
    );
    await pg.waitForTimeout(400);
    const s = await readPanel(pg);
    const o = await readPanel(other);
    check(
      !!s.undo?.shown && s.undo.text === `Dismissed "${it.title}".` && s.undo.btnText === "Undo",
      `${name}: the Undo row says what it takes back`,
      JSON.stringify(s.undo && { text: s.undo.text, btn: s.undo.btnText }),
    );
    check(
      !!s.undo &&
        !!s.headBox &&
        !!s.list &&
        s.undo.box.y >= s.headBox.b - 0.5 &&
        s.undo.box.b <= s.list.y + 0.5 &&
        s.undo.box.r <= s.vw &&
        s.doc.sw <= s.doc.cw &&
        (name !== "phone" || s.undo.btn.h >= 40),
      `${name}: it sits under the head and above the cards${name === "phone" ? ", its button at least 40 px high" : ""}, no sideways scroll`,
      s.undo
        ? `head ${Math.round(s.headBox?.b)}, row ${Math.round(s.undo.box.y)}-${Math.round(s.undo.box.b)}, list ${Math.round(s.list?.y)}, button ${Math.round(s.undo.btn.w)}x${Math.round(s.undo.btn.h)} px`
        : "no row",
    );
    check(
      !o.undo,
      `${name}: the other page shows no Undo (the act was not made there)`,
      JSON.stringify(o.undo?.text),
    );
    checkNoTally(name, s);
    checkNoTally(`${name}, the other page`, o);
    if (name === "desktop") {
      await pg
        .locator(".chat-area")
        .first()
        .screenshot({ path: join(OUT, "pending-desktop-undo.png") });
    } else {
      await pg.screenshot({ path: join(OUT, "pending-phone-undo.png") });
    }
    // A click in the panel within 600 ms of a card leaving does nothing (tapSettled): wait it out.
    await pg.waitForTimeout(700);
    await pg[how]("#pending-panel .pd-undo");
    const [a, b] = await Promise.all([
      cardBackWithin(pg, it.id, 3000),
      cardBackWithin(other, it.id, 3000),
    ]);
    check(a.v && b.v, `${name}: Undo brings the card back on both pages`, `${a.ms} ms, ${b.ms} ms`);
    const f = storeItem(it.id);
    check(
      f?.state === "open" && f.at === at0 && !("dismissed" in f),
      `${name}: the store: open again with its first time`,
      JSON.stringify({ state: f?.state, at: f?.at, first: at0, dismissed: f?.dismissed }),
    );
    const posts = postBodies.slice(b0);
    const undo = posts.filter((x) => x.p === "/api/pending/dismiss" && x.body?.dismissed === false);
    check(
      undo.length === 1 && undo[0].body.id === it.id && undo[0].body.at === dismissedAt,
      `${name}: one POST /api/pending/dismiss { dismissed: false, at: the dismissal's time }`,
      JSON.stringify(posts.map((x) => [x.p, x.body])),
    );
    check(
      sendsSince(n0).length === 0 &&
        posts.every((x) => x.p !== "/api/pending/answer") &&
        (HIST.get(it.ticket)?.length ?? 0) === h0,
      `${name}: no chat.send, no answer, nothing new in the ticket's chat`,
      `${sendsSince(n0).length} sends, ${h0} → ${HIST.get(it.ticket)?.length ?? 0} rows`,
    );
    await pg.waitForTimeout(300);
    check(!(await readPanel(pg)).undo, `${name}: the Undo row is gone after use`);
  }
});

// ── cannot-file-again ──
await step("cannot-file-again", async () => {
  const it = R[1];
  await A.page.waitForTimeout(700); // past the tap guard of the Put back
  await A.page.click(r4Sel.dismiss(it.id));
  const [a, p] = await Promise.all([
    cardGoneWithin(A.page, it.id, 3000),
    cardGoneWithin(P.page, it.id, 3000),
  ]);
  check(
    a.v && p.v && storeItem(it.id)?.state === "dismissed",
    "dismissed again by a click on the desktop: gone on both pages, dismissed in the store",
    `desktop ${a.ms} ms, phone ${p.ms} ms, ${storeItem(it.id)?.state}`,
  );
  const before = JSON.stringify(readAreaFile("area-one"));
  const add = [
    "need",
    "add",
    "--title",
    it.title,
    "--why",
    "The labels go up next week; the order is still open.",
    "--option",
    "*By price => Put the labels in price order.",
    "--option",
    "By name => Put the labels in name order.",
  ];
  const r1 = await runTool(it.ticket, add);
  check(
    r1.code === 1,
    "need add with the same title and no reason: exit code 1",
    `exit ${r1.code}`,
  );
  check(
    JSON.stringify(readAreaFile("area-one")) === before,
    "nothing filed: the store's file is unchanged",
  );
  check(
    /dismissed this question on the panel/.test(r1.err.join(" ")) &&
      /seen, not answered/.test(r1.err.join(" ")) &&
      /--again/.test(r1.err.join(" ")),
    "the tool says he dismissed it, that dismissed is seen not answered, and how to file it again",
  );
  await A.page.waitForTimeout(2000);
  const [h1, h2] = [await hasCard(A.page, it.id), await hasCard(P.page, it.id)];
  check(!h1 && !h2, "no card on either page", `desktop ${h1}, phone ${h2}`);
  const why = "The shelves are refilled on Monday, so the labels must be printed this week.";
  const r2 = await runTool(it.ticket, [...add, "--again", why]);
  const file = storeItem(it.id);
  check(
    r2.code === 0 &&
      /filed again/.test(r2.out.join(" ")) &&
      file?.state === "open" &&
      file.again === why,
    "with --again: accepted, the same id open again with the reason",
    `exit ${r2.code}, ${JSON.stringify({ state: file?.state, again: file?.again })}`,
  );
  const [b1, b2] = await Promise.all([
    cardBackWithin(A.page, it.id, 3000),
    cardBackWithin(P.page, it.id, 3000),
  ]);
  check(b1.v && b2.v, "the card is back on both pages", `desktop ${b1.ms} ms, phone ${b2.ms} ms`);
  await A.page.waitForTimeout(400);
  for (const [name, pg] of [
    ["desktop", A.page],
    ["phone", P.page],
  ]) {
    const s = await readPanel(pg);
    const c = s.items.find((i) => i.id === it.id);
    check(
      c?.again === `Back: ${why}`,
      `${name}: the card shows "Back: <the reason>"`,
      JSON.stringify(c?.again),
    );
    checkNoTally(name, s);
  }
  await A.page.locator(itemSel(it.id)).screenshot({ path: join(OUT, "pending-desktop-again.png") });
});

// ── the-sweep-says-it ──
await step("the-sweep-says-it", async () => {
  const it = R[2];
  await P.page.tap(r4Sel.dismiss(it.id));
  const g = await cardGoneWithin(A.page, it.id, 3000);
  check(
    g.v && storeItem(it.id)?.state === "dismissed",
    "one more card dismissed (phone): gone on the desktop, dismissed in the store",
    `${g.ms} ms`,
  );
  const sw1 = await runTool(ROOT1, ["sweep"]);
  const sec = sweepSectionOf(sw1.out);
  sweepPrinted.push(sec);
  check(sw1.code === 0, "the real sweep ran as the area's root", `exit ${sw1.code}`);
  // The store's real rule (openclaw-ticket.mjs dismissedCardLines): every item still dismissed, the oldest dismissal
  // first. A card put back by Undo, or filed again with --again, is open, so it is not listed.
  const still = (readAreaFile("area-one")?.items ?? [])
    .filter((i) => i.state === "dismissed")
    .toSorted((a, b) => Date.parse(a.dismissed.at) - Date.parse(b.dismissed.at));
  check(
    still.length === 1 && still[0].id === it.id,
    "the store holds this card alone as dismissed (R[1] was put back by Undo, then filed again)",
    still.map((i) => i.id).join(", "),
  );
  check(
    sec.length === still.length + 1 &&
      sec[0].startsWith(
        "He dismissed on the panel since your last sweep (seen, not answered: do not file again; go on with your default where the work allows):",
      ) &&
      still.every(
        (i, j) => sec[j + 1].includes(i.title) && sec[j + 1].includes(ticketName(i.ticket)),
      ),
    "its output holds the section with the store's dismissed cards, each with its ticket",
    JSON.stringify(sec),
  );
  const sw2 = await runTool(ROOT1, ["sweep"]);
  check(
    sweepSectionOf(sw2.out).length === 0 && !sw2.out.some((l) => l.includes(it.title)),
    "a second sweep right after does not repeat it",
    JSON.stringify(sweepSectionOf(sw2.out)),
  );
  const ls = await runTool(ROOT1, ["need", "list", "--all"]);
  const line = ls.out.find((l) => l.startsWith(it.id));
  check(
    ls.code === 0 && !!line && /\| dismissed /.test(line),
    "need list --all shows the item as dismissed",
    JSON.stringify(line),
  );
});

// ── the-guard-card ──
await step("the-guard-card", async () => {
  const id = r4Sel.guard;
  const pg = A.page;
  const railMark = () =>
    pg.evaluate(() => {
      const r = document.querySelector('#tickets-rail [data-tk-tab="tab-a1summer"]');
      return r ? `${r.className} | ${r.textContent.replace(/\s+/g, " ").trim()}` : null;
    });
  const rail0 = await railMark();
  // Since develop's mega-chat-only rail (2026-12-07) the summer plan's rail card goes to its card on the panel and a
  // card's ticket chip opens the ticket's answer over the mega-chat; the ticket's own chat is reached through the chat
  // head's ▾ chooser.
  const ownCard = async () => {
    await openTicket(pg, "tab-a1summer");
    const r = await until(
      () =>
        pg.evaluate(
          (iv) => !!document.querySelector(`.chat-area [data-iv="${iv}"][data-amy-act="answer"]`),
          HOLD2.id,
        ),
      4000,
    );
    return r;
  };
  const back = async () => {
    await pg.evaluate(() => document.querySelector("#chat-head-path .chat-head-back")?.click());
    await pg.waitForTimeout(900);
    await onAreaOne(pg);
  };
  // The control: before the hide, the ticket's own chat draws the held step's card.
  const own0 = await ownCard();
  check(
    own0.v,
    "before: the ticket's own chat shows the held step's card (Allow / No)",
    `${own0.ms} ms`,
  );
  await back();
  const n0 = sends.length;
  const q0 = asked.length;
  await pg.click(`${itemSel(id)} .pd-dismiss`);
  const atOnce = await cardGoneWithin(pg, id, 300);
  check(atOnce.v, "Dismiss on the Allow card: gone on the desktop at once", `${atOnce.ms} ms`);
  const there = await cardGoneWithin(P.page, id, 3000);
  check(there.v, "gone on the phone within 3 s", `${there.ms} ms`);
  const hidden = (() => {
    try {
      return JSON.parse(readFileSync(join(PDIR, "_hidden.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  const h = hidden?.hidden?.["area-one"]?.[HOLD2.id];
  check(
    !!h && h.ticket === HOLD2.sessionKey,
    "_hidden.json holds the guard id with its ticket",
    JSON.stringify(h ?? hidden),
  );
  // The row is set when the route answers 200, a moment after the file is written.
  const uHide = await until(
    async () => (await readPanel(pg)).undo?.text === `Dismissed "${HOLD2.ask}".`,
    3000,
  );
  const sHide = await readPanel(pg);
  check(
    uHide.v && !!sHide.undo?.shown,
    "desktop: the Undo row names the hidden card by the guard's question",
    `${JSON.stringify(sHide.undo?.text)} after ${uHide.ms} ms`,
  );
  checkNoTally("desktop", sHide);
  checkNoTally("phone", await readPanel(P.page));
  const qR = asked.length;
  await pg.reload({ waitUntil: "domcontentloaded" });
  await waitForPanel(pg, "the desktop reload after hiding the guard card");
  check(!(await hasCard(pg, id)), "after a reload (the hold pushed again): still gone");
  // Every frame the page sent to the gateway from the tap to the reload: none at all of the guard's, no chat.send.
  // After the reload the page reads the guard's state again (status, feed, allowReviews, effects): reads, not answers;
  // what could answer a held step (answer, approve, rewind, undo, guardVote, consult, effectRevert) or send stays 0.
  const toReload = asked
    .slice(q0, qR)
    .filter((a) => a.method === "chat.send" || a.method.startsWith("amygdala2."));
  const ANSWERS = /^amygdala2\.(answer|approve|rewind|undo|guardVote|consult|effectRevert|nope)$/;
  const answers = asked.slice(q0).filter((a) => a.method === "chat.send" || ANSWERS.test(a.method));
  console.log(
    `  every frame since the tap: ${[...new Set(asked.slice(q0).map((a) => a.method))].join(", ") || "none"}`,
  );
  check(
    sendsSince(n0).length === 0 && toReload.length === 0,
    "from the tap to the reload the stand-in got no guard frame at all and no chat.send",
    `${sendsSince(n0).length} sends; ${toReload.map((f) => f.method).join(", ") || "no frames"}`,
  );
  check(
    answers.length === 0,
    "and with the reload: no allow, no refusal, no answer of any kind",
    answers.map((f) => f.method).join(", ") || "none",
  );
  check(
    openHolds.get(HOLD2.id)?.state === "open",
    "the held step is still open in the stand-in's list",
  );
  // The rail of a butler area reads the panel's list (develop 2026-12-07): the hidden card leaves its count, and the
  // ticket's own held mark stays, because the step is still held.
  const rail1 = await railMark();
  check(
    /✋\s*1 held/.test(rail0 ?? "") && /✋\s*1 held/.test(rail1 ?? ""),
    "the ticket's row in the rail keeps its held mark (✋ 1 held)",
    `"${rail0}" → "${rail1}"`,
  );
  check(
    /2 on the panel/.test(rail0 ?? "") &&
      /on the panel/.test(rail1 ?? "") &&
      !/2 on the panel/.test(rail1 ?? ""),
    "its panel count follows the panel: 2 on the panel → on the panel (the hidden card is not on it)",
    `"${rail0}" → "${rail1}"`,
  );
  // The ticket's own chat still shows the held step's card.
  const own = await ownCard();
  check(own.v, "the ticket's own chat still shows its card (Allow / No)", `${own.ms} ms`);
  await pg.screenshot({ path: join(OUT, "pending-guard-ticket-chat.png") });
  await back();
  console.log(
    `  after the reload the desktop's Undo row: ${JSON.stringify((await readPanel(pg)).undo?.text ?? null)} (it lives in the page)`,
  );
  const sw = await runTool(ROOT1, ["sweep"]);
  const sec = sweepSectionOf(sw.out);
  sweepPrinted.push(sec);
  check(
    sec.length === 2 &&
      sec[1].includes(HOLD2.ask) &&
      sec[1].endsWith("| guard card hidden: nothing was released or refused"),
    "the sweep lists the hidden card: guard card hidden: nothing was released or refused",
    JSON.stringify(sec),
  );
  // Undo, from the desktop. The reload ended that page's Undo, so the card is shown again through the store and hidden
  // once more; then Undo shows it, and nothing reaches the guard or the ticket.
  const shown1 = store.showGuard(PDIR, "area-one", HOLD2.id, Date.now());
  check(
    shown1.ok === true,
    "showGuard puts the card back for the Undo check",
    JSON.stringify(shown1),
  );
  const [r1, r2] = await Promise.all([
    cardBackWithin(pg, id, 3000),
    cardBackWithin(P.page, id, 3000),
  ]);
  check(r1.v && r2.v, "it is on both pages again", `desktop ${r1.ms} ms, phone ${r2.ms} ms`);
  await pg.waitForTimeout(700);
  await pg.click(`${itemSel(id)} .pd-dismiss`);
  const h2 = await cardGoneWithin(P.page, id, 3000);
  check(h2.v, "hidden again from the desktop: gone on the phone", `${h2.ms} ms`);
  await pg.waitForTimeout(700); // the tap guard
  const q1 = asked.length;
  const n2 = sends.length;
  const b1 = postBodies.length;
  await pg.click("#pending-panel .pd-undo");
  const [a, p] = await Promise.all([
    cardBackWithin(pg, id, 3000),
    cardBackWithin(P.page, id, 3000),
  ]);
  check(
    a.v && p.v,
    "Undo shows the Allow card again on both pages",
    `desktop ${a.ms} ms, phone ${p.ms} ms`,
  );
  const shows = postBodies.slice(b1);
  check(
    shows.length === 1 &&
      shows[0].p === "/api/pending/dismiss" &&
      shows[0].body?.guard === HOLD2.id &&
      shows[0].body?.dismissed === false,
    "one POST /api/pending/dismiss { guard, dismissed: false }",
    JSON.stringify(shows.map((x) => [x.p, x.body])),
  );
  check(
    sendsSince(n2).length === 0 &&
      asked.slice(q1).filter((f) => f.method === "chat.send" || ANSWERS.test(f.method)).length ===
        0 &&
      openHolds.get(HOLD2.id)?.state === "open",
    "Undo sent nothing and answered nothing: the step is still held",
    `${sendsSince(n2).length} sends`,
  );
  check(
    !readFileSync(join(PDIR, "_hidden.json"), "utf8").includes(HOLD2.id),
    "_hidden.json no longer holds the guard id",
  );
  await pg.waitForTimeout(800);
  const n1 = sends.length;
  await pg.click(`${itemSel(id)} [data-pending-allow]`);
  await pg.waitForTimeout(1500);
  const sent = sendsSince(n1);
  check(
    sent.length === 1 &&
      sent[0].sessionKey === HOLD2.sessionKey &&
      sent[0].message === `allow ${HOLD2.grant}`,
    "its Allow still works: one chat.send of allow <its code> to the held ticket",
    sent.map((x) => `${x.sessionKey} ${JSON.stringify(x.message)}`).join(" | ") || "no chat.send",
  );
  // The step ends, the way the gateway ends it after the allow.
  openHolds.delete(HOLD2.id);
  broadcast("amygdala2.intervention", { ...HOLD2, state: "released" });
  await pg.waitForTimeout(1500);
});

// ── only-the-undo (needs undo: the foot line is gone; after the last Dismiss the Undo row alone stays, two minutes) ──
await step("only-the-undo", async () => {
  const pg = P.page;
  await onAreaOne(pg);
  await onAreaOne(A.page);
  let s = await readPanel(pg);
  const open = s.items.filter((i) => !i.guard).map((i) => i.id);
  console.log(`  open cards to dismiss: ${open.join(", ")}`);
  for (const [i, id] of open.entries()) {
    if (i === open.length - 1) {
      // Watch the feed's top from just before the last tap until things settle.
      await pg.evaluate(() => {
        const m = document.getElementById("messages");
        window.__feedTops = [];
        const t0 = performance.now();
        const tick = () => {
          window.__feedTops.push([
            Math.round(performance.now() - t0),
            Math.round(m.getBoundingClientRect().top * 10) / 10,
          ]);
          if (performance.now() - t0 < 5000) {
            requestAnimationFrame(tick);
          }
        };
        requestAnimationFrame(tick);
      });
    }
    await pg.tap(r4Sel.dismiss(id));
    await pg.waitForTimeout(i === open.length - 1 ? 5200 : 900);
  }
  const tops = await pg.evaluate(() => window.__feedTops ?? []);
  const moves = [];
  for (let j = 1; j < tops.length; j++) {
    if (Math.abs(tops[j][1] - tops[j - 1][1]) > 0.5) {
      moves.push(`${tops[j][0]} ms: ${tops[j - 1][1]} → ${tops[j][1]}`);
    }
  }
  check(
    moves.length === 1,
    "the feed moved once (its top, sampled every frame for 5 s from the last tap)",
    moves.join("; ") || "it did not move",
  );
  s = await readPanel(pg);
  const last = storeItem(open.at(-1));
  check(
    s.shown &&
      s.cls.split(/\s+/).includes("pd--note") &&
      !s.headShown &&
      s.items.length === 0 &&
      !!s.undo?.shown &&
      s.undo.text === `Dismissed "${last?.title}".` &&
      s.undo.btn.h >= 40 &&
      s.box.h <= 56,
    "phone: the section shows the Undo row alone (no head, no cards), its button 40 px, the section at most 56 px",
    `class=${s.cls} head=${s.headShown} items=${s.items.length} undo=${JSON.stringify(s.undo?.text)} button ${Math.round(s.undo?.btn.h)} px, section ${Math.round(s.box?.h)} px`,
  );
  check(
    !overlap(s.undo?.box, s.messages) || s.visibleMsgs >= 1,
    "the feed below is readable",
    `row ${Math.round(s.undo?.box.y)}-${Math.round(s.undo?.box.b)}, feed ${Math.round(s.messages?.y)}-${Math.round(s.messages?.b)}, ${s.visibleMsgs} bubbles`,
  );
  checkNoTally("phone", s);
  const d = await readPanel(A.page);
  check(
    !d.shown && d.offsetH === 0 && !d.undo,
    "desktop (no act there): hidden, no height, no Undo",
    `shown=${d.shown} height=${d.offsetH} undo=${JSON.stringify(d.undo?.text)}`,
  );
  checkNoTally("desktop", d);
  console.log(
    `  phone: the section is ${Math.round(s.box?.h)} px high, the Undo row ${Math.round(s.undo?.box.h)} px`,
  );
  await pg.screenshot({ path: join(OUT, "pending-phone-only-undo.png") });
  // Undo: the last card dismissed comes back on both pages; nothing is sent.
  const n0 = sends.length;
  await pg.tap("#pending-panel .pd-undo");
  const [a, b] = await Promise.all([
    cardBackWithin(pg, last?.id, 3000),
    cardBackWithin(A.page, last?.id, 3000),
  ]);
  check(
    a.v && b.v && storeItem(last?.id)?.state === "open" && sendsSince(n0).length === 0,
    "Undo brings the last card back on both pages, open in the store, no chat.send",
    `phone ${a.ms} ms, desktop ${b.ms} ms, ${storeItem(last?.id)?.state}, ${sendsSince(n0).length} sends`,
  );
  await pg.waitForTimeout(500);
  await pg.screenshot({ path: join(OUT, "pending-phone-only-undo-back.png") });
});

// ── looks-dismiss ──
await step("looks-dismiss", async () => {
  const open0 = (store.openItems(PDIR)["area-one"] ?? []).map((i) => i.id);
  check(
    open0.length >= 1,
    "a card is open for the looks (only-the-undo put the last one back)",
    open0.join(", "),
  );
  for (const theme of ["night", "linen"]) {
    const { ctx, page } = await openPage(`${theme}-4`, DESKTOP, theme);
    const s = await readPanel(page);
    check(
      s.items.length >= 1 && s.items.every((i) => !!i.dismiss),
      `${theme}: the cards have Dismiss`,
      `${s.items.length} cards`,
    );
    checkNoTally(theme, s);
    const colors = await page.evaluate(() => {
      const c = (sel, prop) => {
        const e = document.querySelector(sel);
        return e ? getComputedStyle(e)[prop] : null;
      };
      return {
        dismiss: [
          c("#pending-panel .pd-dismiss", "color"),
          c("#pending-panel .pd-dismiss", "backgroundColor"),
        ],
        discuss: [
          c("#pending-panel .pd-discuss", "color"),
          c("#pending-panel .pd-discuss", "backgroundColor"),
        ],
      };
    });
    console.log(`  ${theme}: ${JSON.stringify(colors)}`);
    check(
      colors.dismiss[0] === colors.discuss[0] && colors.dismiss[1] === colors.discuss[1],
      `${theme}: Dismiss has Discuss's colours`,
      `${colors.dismiss.join(" / ")} vs ${colors.discuss.join(" / ")}`,
    );
    // The Undo row in this look: dismiss a card here, look, put it back.
    const id = s.items.find((i) => !i.guard)?.id;
    await page.click(r4Sel.dismiss(id));
    await page.waitForTimeout(500);
    const u = await readPanel(page);
    const ink = await page.evaluate(() => {
      const e = document.querySelector("#pending-panel .pd-undo");
      return e ? getComputedStyle(e).color : null;
    });
    check(!!u.undo?.shown && !!ink, `${theme}: the Undo row shows, in the look's ink`, `${ink}`);
    await page
      .locator(".chat-area")
      .first()
      .screenshot({ path: join(OUT, `pending-${theme}-dismiss.png`) });
    await page.waitForTimeout(700);
    await page.click("#pending-panel .pd-undo");
    const back = await cardBackWithin(page, id, 3000);
    check(back.v, `${theme}: Undo puts the card back`, `${back.ms} ms`);
    await ctx.close();
  }
});

// ── guard-kinds: a refusal and an automatic send-back are notices, not cards (2026-12-10) ──
await step("guard-kinds", async () => {
  const REFUSAL = {
    ...HOLD,
    id: "iv-parts-refusal",
    sessionKey: k("a1parts"),
    turnId: "turn-iv-parts-refusal",
    kind: "refusal",
    title: "This looks like a refusal",
    ask: "",
    sentence: "The parts list tried to delete the old supplier file; the guard refused it.",
    grant: undefined,
  };
  const SENDBACK = {
    ...HOLD,
    id: "iv-price-sendback",
    sessionKey: k("a1price"),
    turnId: "turn-iv-price-sendback",
    kind: "send-back",
    title: "Sent back: the answer skipped a step",
    ask: "",
    sentence: "The reply was sent back to the price table to finish the rounding.",
    grant: undefined,
  };
  for (const iv of [REFUSAL, SENDBACK]) {
    openHolds.set(iv.id, iv);
    broadcast("amygdala2.intervention", iv);
  }
  await A.page.waitForTimeout(1500);
  for (const [name, pg] of [
    ["desktop", A.page],
    ["phone", P.page],
  ]) {
    const s = await readPanel(pg);
    check(
      !(await hasCard(pg, `guard:${REFUSAL.id}`)) &&
        !s.items.some((i) => i.text.includes("This looks like a refusal")),
      `${name}: the refusal shows no card`,
      ids(s),
    );
    check(
      !(await hasCard(pg, `guard:${SENDBACK.id}`)) &&
        !s.items.some((i) => i.text.includes("Sent back")),
      `${name}: the send-back shows no card`,
      ids(s),
    );
  }
  await A.page.locator("#pending-panel").screenshot({ path: join(OUT, "pending-refusal.png") });
  await P.page.screenshot({ path: join(OUT, "pending-phone-refusal.png") });
  for (const iv of [REFUSAL, SENDBACK]) {
    openHolds.delete(iv.id);
    broadcast("amygdala2.intervention", { ...iv, state: "released" });
  }
});
console.log(
  `\nthe sweep's sections:\n${sweepPrinted.map((s) => s.join("\n")).join("\n--\n") || "(none)"}`,
);
console.log(
  `\nthe refusal, as need add printed it:\n${toolWords.find((t) => t.code === 1)?.err.join("\n") ?? "(none)"}`,
);

// ── the end ──
console.log(`\nserver log: ${apiLog.join(" | ") || "none"}`);
if (pageErrors.length) {
  console.log(
    `page errors (${pageErrors.length}):\n  ${[...new Set(pageErrors)].slice(0, 10).join("\n  ")}`,
  );
}
await cleanup();
const all = steps.flatMap((s) => s.checks);
const failed = all.filter((c) => !c.ok);
console.log("\n── summary ──");
for (const s of steps) {
  const bad = s.checks.filter((c) => !c.ok).length;
  console.log(`${bad ? "FAIL" : "PASS"} ${s.name} (${s.checks.length - bad}/${s.checks.length})`);
}
console.log(
  failed.length ? `\n${failed.length} FAILED of ${all.length}` : `\nALL ${all.length} PASS`,
);
process.exit(failed.length ? 1 : 0);
