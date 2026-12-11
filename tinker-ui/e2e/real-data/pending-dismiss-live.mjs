// Pending decisions, live (2026-12-06, need dismiss, contract C8): a real Dismiss on the mega-chat's panel, through
// real-proxy.mjs --scratch <key> --desk <dir>. It writes a scratch desk (one area "Scratch" whose root is a made-up key
// and whose one ticket is --key) and files two decisions for the ticket with the store's own addItem: D1 (two options,
// one recommended) and D2 (two options). Then, on a phone page (412x915, touch) and a desktop page (1600x1000):
//   1 the desk and two decisions      both filed, both open in the store
//   2 both pages show the panel        2 cards, each ending Discuss then Dismiss; a draft on the phone; the ticket's
//                                      chat rows read through the proxy (chat.history) before any tap
//   3 Dismiss D1 on the phone          gone on the phone at once and on the desktop without a reload, the count 2 → 1,
//                                      the draft kept, one POST /api/pending/dismiss and no answer POST from the
//                                      pages, no chat.send forwarded or refused (GET /__proxy/writes; the pages'
//                                      socket frames counted too)
//   4 the store and a reload           D1 dismissed with dismissed.at; after a reload of both pages the card stays
//                                      gone, the foot line reads "dismissed: 1" and, opened, shows D1 and Put back
//   5 nothing reached the ticket       the ticket's chat has the same rows as in step 2, read 5 s or more after the tap
//   6 need add refused, then accepted  the REAL scripts/openclaw-ticket.mjs main() as the ticket: no reason → exit 1
//                                      and the store file byte for byte the same; --again → exit 0, the card back on
//                                      both pages with "Back: <the reason>", no foot line
//   7 the sweep says it                D2 dismissed by a click on the desktop; the REAL sweep as the root prints the
//                                      section with exactly D2; a second sweep prints none
//   8 Put back                         the foot line opened on the phone, Put back on D2: the card back on both
//                                      pages, the store has it open with its first `at` and no `dismissed`
// One PASS|FAIL line per step, a JSON summary, exit 1 on a FAIL. Pictures: dismiss-live-{3,4,6}-{phone,desktop}.png
// (4 with the foot line open), dismiss-live-fail-{phone,desktop}.png on a FAIL.
//
// The ticket tool runs in this process (main(), as tinker-ui/scripts/pending-shots.mjs runs it) with these stand-ins
// injected, so it never reaches the gateway: `gw` (sessions.list → no sessions, so the sweep reads no ticket's chat;
// sessions.preview → none; chat.history → no rows; anything else throws), `armWake` (no wake), `disarmWake` and
// `sleep` (do nothing), `out`/`err` (collect the lines). Its env: TC_SESSION_KEY = the caller, TINKER_UI_STATE = the
// scratch desk file, OPENCLAW_STATE_DIR = <desk>/tool-state. The clock is the real one (`now: Date.now`).
//
// Not here: a guard's card. A real held step cannot be made safely on the live gateway; the browser proof
// (pending-shots.mjs, the-guard-card) covers it against a stand-in.
//
// node pending-dismiss-live.mjs --url http://127.0.0.1:18996 --key agent:main:tinker:scratch-<id> --desk <dir> --out <dir>
//      [--chrome /usr/bin/google-chrome] [--connect ws://127.0.0.1:<port>/<path>] [--wait <s>]
// Run it on the proxy's machine (both read and write the --desk directory). It does not delete the chat and writes
// nothing outside --desk and --out. --connect: as in pending-tap-live.mjs (a browser another machine serves; the
// pages then resolve --url on THAT machine). --wait is accepted for the same command line and not used: nothing here
// waits for an agent.
import crypto from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const WebSocket = createRequire(new URL("../../../package.json", import.meta.url))("ws");
const store = await import("../../../scripts/pending-decisions.mjs");
const a = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((r, x, i, all) => (x.startsWith("--") ? [...r, [x.slice(2), all[i + 1]]] : r), []),
);
if (!/^agent:main:tinker:scratch-[a-z0-9]{6,}$/.test(String(a.key))) {
  console.error(
    `--key must be agent:main:tinker:scratch-<6+ of a-z0-9>, got ${JSON.stringify(a.key)}`,
  );
  process.exit(2);
}
if (!a.url || !a.out || !a.desk || String(a.desk).startsWith("--")) {
  console.error("--url, --desk and --out are required");
  process.exit(2);
}
// The same refusal as the proxy's: the owner's desk can never be the one written.
const owner = join(os.homedir(), ".openclaw");
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const underOwner = (dir) =>
  [owner, real(owner)].some((root) => {
    const rel = relative(root, dir);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
const DESK = resolve(a.desk);
if (underOwner(DESK) || underOwner(real(DESK))) {
  console.error(
    `--desk must be a scratch directory outside ~/.openclaw, got ${JSON.stringify(a.desk)}`,
  );
  process.exit(2);
}
mkdirSync(DESK, { recursive: true });
mkdirSync(a.out, { recursive: true });
const KEY = a.key;
const ROOT = `agent:main:tinker:scratch-root-${crypto.randomBytes(5).toString("hex")}`;
const MAIN = `agent:main:tinker:scratch-main-${crypto.randomBytes(5).toString("hex")}`;
const DESK_FILE = join(DESK, "tinker-ui-state.json");
const PDIR = store.pendingDirFor(DESK_FILE);
const AREA_FILE = join(PDIR, "scratch.json");
const DRAFT = "half a draft";
const WHY_AGAIN = "This is a test: the question is back to check the reason line.";
const TAB_ROOT = "tab-scratch-root";
const TAB_MAIN = "tab-scratch-main";
const TAB_TICKET = `tab-${KEY.split(":").pop()}`;
const D1_OPTIONS = [
  "*Blue => I pick blue. This is a test: answer with the one word ok.",
  "Green => I pick green. This is a test: answer with the one word ok.",
];
const D2_OPTIONS = ["Keep it", "Drop it"];
const D1_TITLE = "scratch test one: which colour";
const D2_TITLE = "scratch test two: keep or drop";
const SWEEP_HEAD =
  "He dismissed on the panel since your last sweep (seen, not answered: do not file again; go on with your default where the work allows):";

// The desk: area mode on, one area "Scratch", its root a made-up key, its one ticket --key (as pending-tap-live.mjs).
const book = {
  v: 1,
  at: Date.now(),
  on: true,
  areas: [
    { id: "main", name: "Main", icon: "🏠" },
    { id: "scratch", name: "Scratch", icon: "🧪" },
  ],
  tabs: { [TAB_MAIN]: "main", [TAB_ROOT]: "scratch", [TAB_TICKET]: "scratch" },
  chats: { [MAIN]: "main", [ROOT]: "scratch", [KEY]: "scratch" },
  roots: { scratch: ROOT },
};
const tabOf = (id, sessionKey, title) => ({
  id,
  sessionKey,
  title,
  isAttached: true,
  titleLocked: true,
  titleKind: "manual",
});
writeFileSync(
  DESK_FILE,
  JSON.stringify({
    collapsed: {},
    flags: { "topbar:fractal": false },
    choices: { "areas:book": JSON.stringify(book), "tab:active": TAB_ROOT },
    tabs: [
      tabOf(TAB_MAIN, MAIN, "🏠 Main"),
      tabOf(TAB_ROOT, ROOT, "🧪 Scratch"),
      tabOf(TAB_TICKET, KEY, "🧪 Scratch ticket"),
    ],
  }),
);
const file = (title, lines) => {
  const opts = lines.map((l) => store.parseOptionLine(l));
  const rec = opts.findIndex((o) => o.recommended);
  return store.addItem(
    PDIR,
    {
      area: "scratch",
      ticket: KEY,
      by: ROOT,
      title,
      why: "A test of Dismiss on the pending panel. Nothing depends on the answer.",
      options: opts.map(({ label, text }) => ({ label, text })),
      recommended: rec < 0 ? null : rec,
      before: null,
    },
    Date.now(),
  );
};
const storeItem = (id) => store.readArea(PDIR, "scratch").items.find((i) => i.id === id) ?? null;

// ── the ticket tool: the REAL main(), with the stand-ins named in the header ──
let ticketTool = null;
let ticketWhy = "";
try {
  ticketTool = await import("../../../scripts/openclaw-ticket.mjs");
} catch (e) {
  ticketWhy = String(e?.message ?? e).split("\n")[0];
}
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
      OPENCLAW_STATE_DIR: join(DESK, "tool-state"),
    },
    gw: {
      call: async (method) => {
        if (method === "sessions.list") return { sessions: [] };
        if (method === "sessions.preview") return { previews: [] };
        if (method === "chat.history") return { messages: [] };
        throw new Error(`the stand-in gateway has no ${method}`);
      },
    },
    armWake: async () => ({ ok: false, why: "no wake in the live dismiss driver" }),
    disarmWake: () => {},
    sleep: async () => {},
    now: () => Date.now(),
    out: (line) => out.push(String(line)),
    err: (line) => err.push(String(line)),
  });
  const shown = args.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ");
  console.log(`  $ openclaw-ticket.mjs ${shown}   (as ${caller.split(":").pop()}, exit ${code})`);
  for (const l of [...out, ...err.map((x) => `ERR ${x}`)]) console.log(`    ${l}`);
  summary.tool.push({ as: caller, args: shown, code, out, err });
  return { code, out, err };
}
/** The sweep's section on what he dismissed: its head and its "- " lines, or []. */
function sweepSectionOf(lines) {
  const i = lines.findIndex((l) => l.startsWith("He dismissed on the panel since your last sweep"));
  if (i < 0) return [];
  const sec = [lines[i]];
  for (const l of lines.slice(i + 1)) {
    if (!l.startsWith("- ")) break;
    sec.push(l);
  }
  return sec;
}

/** The ticket's chat through the proxy: one chat.history (read-only, forwarded) on a socket of its own. */
async function ticketChat() {
  const ws = new WebSocket(String(a.url).replace(/^http/, "ws"));
  const waiting = new Map();
  let n = 0;
  ws.on("message", (raw) => {
    let f;
    try {
      f = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (f.type === "res") waiting.get(f.id)?.(f);
  });
  try {
    await new Promise((ok, no) => {
      ws.once("open", ok);
      ws.once("error", no);
    });
    const req = (method, params) =>
      new Promise((ok) => {
        const id = `dl${++n}`;
        waiting.set(id, ok);
        ws.send(JSON.stringify({ type: "req", id, method, params }));
        setTimeout(() => ok({ ok: false, error: { message: "no answer in 30 s" } }), 30000);
      });
    await req("connect", {});
    const r = await req("chat.history", { sessionKey: KEY, limit: 200 });
    return r.ok
      ? { ok: true, rows: Array.isArray(r.payload?.messages) ? r.payload.messages.length : 0 }
      : { ok: false, rows: null, why: String(r.error?.message ?? "no reason") };
  } catch (e) {
    return { ok: false, rows: null, why: `harness: no socket (${e?.message ?? e})` };
  } finally {
    ws.close();
  }
}

/** Everything the steps read, in one pass over the page. Runs in the page. */
function look() {
  const norm = (s) =>
    String(s ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const p = document.getElementById("pending-panel");
  const col = document.querySelector(".chat-area");
  const shown =
    !!p &&
    !p.hidden &&
    getComputedStyle(p).display !== "none" &&
    p.getBoundingClientRect().height > 0;
  const footBtn = shown ? p.querySelector(".pd-foot .pd-dismissed") : null;
  return {
    view: col?.classList.contains("mv") ? "mega" : col?.classList.contains("tv") ? "ticket" : null,
    panel: shown,
    // Only cards on screen: a panel whose last card went is hidden with the old cards still inside it.
    items: shown
      ? [...p.querySelectorAll(".pd-item")].map((it) => {
          const btns = [...it.querySelectorAll("button")];
          return {
            id: it.dataset.pendingId ?? null,
            title: norm(it.querySelector(".pd-item-title")?.textContent),
            opts: it.querySelectorAll(".pd-opt").length,
            again: norm(it.querySelector(".pd-again")?.textContent) || null,
            // The card's last two buttons, as "discuss" / "dismiss" / their class.
            lastTwo: btns
              .slice(-2)
              .map((b) =>
                b.classList.contains("pd-discuss") && b.hasAttribute("data-pending-discuss")
                  ? "discuss"
                  : b.classList.contains("pd-dismiss") && b.hasAttribute("data-pending-dismiss")
                    ? "dismiss"
                    : b.className,
              ),
          };
        })
      : [],
    count: shown ? norm(p.querySelector(".pd-count")?.textContent) || null : null,
    foot: footBtn
      ? {
          text: norm(footBtn.textContent),
          expanded: footBtn.getAttribute("aria-expanded"),
          lines: [...p.querySelectorAll(".pd-dismissed-list .pd-dismissed-item")].map((l) => ({
            id: l.getAttribute("data-pending-restore"),
            title: norm(l.querySelector(".pd-dismissed-title")?.textContent),
            from: norm(l.querySelector(".pd-dismissed-from")?.textContent),
            put: norm(l.querySelector(".pd-dismissed-put")?.textContent),
          })),
        }
      : null,
    sent: norm(document.querySelector(".pd-sent")?.textContent) || null,
    composer: document.getElementById("chat-textarea")?.value ?? null,
  };
}

const browser = a.connect
  ? await chromium.connect(String(a.connect))
  : await chromium.launch({ executablePath: a.chrome ?? "/usr/bin/google-chrome" });
const summary = {
  key: KEY,
  root: ROOT,
  d1: null,
  d2: null,
  ms: {},
  chat: { before: null, after: null, afterTapMs: null },
  posts: [],
  frames: [],
  writes: [],
  tool: [],
  sweeps: [],
  notes: [],
  errors: [],
};
let failed = false;
const writes = async () => (await fetch(`${a.url}/__proxy/writes`)).json();
// Every POST the pages made to the store's answer and dismiss routes, and every chat.send frame on their sockets.
const posts = [];
const frames = [];
try {
  const open = async (name, options) => {
    const ctx = await browser.newContext(options);
    await ctx.addInitScript(() => {
      localStorage.setItem("tinker.uiFlags", JSON.stringify({ "topbar:fractal": false }));
    });
    const page = await ctx.newPage();
    page.on("console", (m) => {
      if (m.text().startsWith("[pending]") && summary.notes.length < 10)
        summary.notes.push(`${name}: ${m.type()} ${m.text().slice(0, 160)}`);
    });
    page.on(
      "pageerror",
      (e) =>
        summary.errors.length < 5 && summary.errors.push(`${name}: ${String(e).slice(0, 200)}`),
    );
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (r.method() === "POST" && /^\/api\/pending\/(answer|dismiss)$/.test(path)) {
        posts.push({ page: name, path, body: r.postData() ?? "" });
      }
    });
    page.on("websocket", (ws) =>
      ws.on("framesent", (f) => {
        try {
          const m = JSON.parse(String(f.payload));
          if (m?.method === "chat.send") {
            frames.push({ page: name, key: m.params?.sessionKey ?? null });
          }
        } catch {
          /* not a JSON frame */
        }
      }),
    );
    return page;
  };
  const phone = await open("phone", {
    viewport: { width: 412, height: 915 },
    hasTouch: true,
    isMobile: true,
  });
  const desk = await open("desktop", { viewport: { width: 1600, height: 1000 } });
  const read = (page) => page.evaluate(look);
  const until = async (page, ms, ok) => {
    const end = Date.now() + ms;
    let s = await read(page);
    while (!ok(s) && Date.now() < end) {
      await page.waitForTimeout(300);
      s = await read(page);
    }
    return s;
  };
  /** Waits for `ok` on the page; resolves with the last look and how long it took from `from`. */
  const timed = async (page, ms, ok, from) => {
    const s = await until(page, ms, ok);
    return { s, ms: Date.now() - from };
  };
  const shot = (page, name) => page.screenshot({ path: join(a.out, name) });
  const shots = async (n) => {
    await shot(phone, `dismiss-live-${n}-phone.png`);
    await shot(desk, `dismiss-live-${n}-desktop.png`);
  };
  const step = async (name, run) => {
    if (failed) return;
    const { ok, saw } = await run();
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${saw}`);
    if (!ok) {
      failed = true;
      await shot(phone, "dismiss-live-fail-phone.png").catch(() => {});
      await shot(desk, "dismiss-live-fail-desktop.png").catch(() => {});
    }
  };
  const sel = {
    card: (id) => `#pending-panel .pd-item[data-pending-id="${id}"]`,
    dismiss: (id) => `#pending-panel .pd-item[data-pending-id="${id}"] .pd-dismiss`,
    foot: "#pending-panel .pd-foot .pd-dismissed",
    restore: (id) => `#pending-panel [data-pending-restore="${id}"]`,
  };
  const has = (id) => (x) => x.items.some((i) => i.id === id);
  const gone = (id) => (x) => !x.items.some((i) => i.id === id);
  const postsSince = (n, page, path) =>
    posts.slice(n).filter((p) => (!page || p.page === page) && (!path || p.path === path));
  const t0 = Date.now();
  let d1 = null;
  let d2 = null;
  let tapAt = null;

  await step("1 the desk and two decisions", async () => {
    const r1 = file(D1_TITLE, D1_OPTIONS);
    const r2 = file(D2_TITLE, D2_OPTIONS);
    d1 = r1.ok ? r1.item : null;
    d2 = r2.ok ? r2.item : null;
    summary.d1 = d1 && { id: d1.id, title: d1.title, at: d1.at };
    summary.d2 = d2 && { id: d2.id, title: d2.title, at: d2.at };
    const s1 = d1 && storeItem(d1.id);
    const s2 = d2 && storeItem(d2.id);
    return {
      ok:
        !!d1 &&
        !!d2 &&
        s1?.state === "open" &&
        s2?.state === "open" &&
        d1.options.length === 2 &&
        d1.recommended === 0 &&
        d2.options.length === 2,
      saw:
        d1 && d2
          ? `area scratch, root ${ROOT}, ticket ${KEY}; D1 ${d1.id} (${d1.options.map((o, i) => `${o.label}${i === d1.recommended ? "*" : ""}`).join(" / ")}) ${s1?.state}; D2 ${d2.id} (${d2.options.map((o) => o.label).join(" / ")}) ${s2?.state}`
          : `addItem refused: ${r1.ok ? "" : r1.why} ${r2.ok ? "" : r2.why}`,
    };
  });

  await step(
    "2 both pages show the panel, a draft on the phone, the ticket's chat read",
    async () => {
      for (const page of [phone, desk]) {
        await page.goto(`${a.url}/tinker/`);
        await page.locator("#chat-textarea").waitFor({ timeout: 60000 });
      }
      const ok2 = (x) =>
        x.view === "mega" &&
        x.panel &&
        x.items.length === 2 &&
        has(d1.id)(x) &&
        has(d2.id)(x) &&
        x.count === "2" &&
        x.items.every((i) => i.lastTwo.join() === "discuss,dismiss");
      const [p, d] = [await until(phone, 30000, ok2), await until(desk, 30000, ok2)];
      await phone.locator("#chat-textarea").fill(DRAFT);
      summary.chat.before = await ticketChat();
      const c = summary.chat.before;
      const fmt = (x) =>
        `view ${x.view}, ${x.items.length} card(s), count ${x.count}, last two buttons ${x.items.map((i) => i.lastTwo.join("+")).join(" | ")}`;
      return {
        ok: ok2(p) && ok2(d) && (c.ok || !c.why.startsWith("harness:")),
        saw: `phone: ${fmt(p)}; desktop: ${fmt(d)}; the ticket's chat through the proxy: ${c.ok ? `${c.rows} rows` : `no rows (${c.why})`}`,
      };
    },
  );

  await step("3 tap Dismiss on D1 on the phone", async () => {
    const n0 = posts.length;
    const f0 = frames.length;
    const w0 = (await writes()).length;
    tapAt = Date.now();
    summary.ms.tappedAt = tapAt - t0;
    await phone.tap(sel.dismiss(d1.id));
    const [pt, dt] = await Promise.all([
      timed(phone, 1000, gone(d1.id), tapAt),
      timed(desk, 3000, gone(d1.id), tapAt),
    ]);
    // Past 3 s: how long the desktop took after all, so a failure says how late it was.
    const late = gone(d1.id)(dt.s) ? null : await timed(desk, 5000, gone(d1.id), tapAt);
    await phone.waitForTimeout(2000);
    const [p, d] = [await read(phone), await read(desk)];
    const w = (await writes()).slice(w0);
    summary.writes = w.map(({ method, key, outcome, root }) => ({ method, key, outcome, root }));
    const dis = postsSince(n0, null, "/api/pending/dismiss");
    const ans = postsSince(n0, null, "/api/pending/answer");
    const fr = frames.slice(f0);
    summary.posts = posts.slice(n0).map(({ page, path, body }) => ({ page, path, body }));
    summary.frames = fr;
    await shots(3);
    const body = (() => {
      try {
        return JSON.parse(dis[0]?.body ?? "");
      } catch {
        return null;
      }
    })();
    return {
      ok:
        gone(d1.id)(pt.s) &&
        gone(d1.id)(dt.s) &&
        gone(d1.id)(p) &&
        gone(d1.id)(d) &&
        has(d2.id)(p) &&
        has(d2.id)(d) &&
        p.count === "1" &&
        d.count === "1" &&
        p.composer === DRAFT &&
        dis.length === 1 &&
        dis[0].page === "phone" &&
        body?.area === "scratch" &&
        body?.id === d1.id &&
        body?.dismissed === true &&
        ans.length === 0 &&
        w.length === 0 &&
        fr.length === 0,
      saw: `gone on phone=${gone(d1.id)(pt.s)} (${pt.ms} ms) desktop=${gone(d1.id)(dt.s)} (${dt.ms} ms${late ? `; ${gone(d1.id)(late.s) ? `gone after ${late.ms} ms` : `still there after ${late.ms} ms`}` : ""}); count phone ${p.count} desktop ${d.count}; composer ${JSON.stringify(p.composer)}; POSTs from the pages: dismiss ${dis.length} ${dis.map((x) => `${x.page} ${x.body}`).join(" ")}, answer ${ans.length}; the proxy's writes since the step began (GET /__proxy/writes): ${JSON.stringify(summary.writes)}; chat.send frames on the pages' sockets: ${fr.length}; sent line ${JSON.stringify(p.sent)}`,
    };
  });

  await step(
    "4 the store says dismissed; after a reload the card stays gone, the foot line holds it",
    async () => {
      let it = null;
      for (let i = 0; i < 20 && it?.state !== "dismissed"; i++) {
        it = storeItem(d1.id);
        if (it?.state !== "dismissed") await phone.waitForTimeout(250);
      }
      const inStore =
        it?.state === "dismissed" &&
        typeof it.dismissed?.at === "string" &&
        Number.isFinite(Date.parse(it.dismissed.at));
      console.log(
        `  store entry: ${JSON.stringify(it && { id: it.id, state: it.state, at: it.at, dismissed: it.dismissed })}`,
      );
      for (const page of [phone, desk]) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator("#chat-textarea").waitFor({ timeout: 60000 });
      }
      const after = (x) =>
        x.view === "mega" &&
        gone(d1.id)(x) &&
        has(d2.id)(x) &&
        x.foot?.text === "dismissed: 1" &&
        x.foot.expanded === "false";
      const [p, d] = [await until(phone, 30000, after), await until(desk, 30000, after)];
      await phone.tap(sel.foot);
      await desk.click(sel.foot);
      const opened = (x) => x.foot?.expanded === "true" && x.foot.lines.length === 1;
      const [po, dOpen] = [await until(phone, 3000, opened), await until(desk, 3000, opened)];
      const lineOk = (x) =>
        opened(x) &&
        x.foot.lines[0].id === d1.id &&
        x.foot.lines[0].title === d1.title &&
        x.foot.lines[0].put === "Put back";
      // The open list is in the panel's own scroll box: bring it into view for the picture.
      await phone.evaluate(() =>
        document
          .querySelector("#pending-panel .pd-dismissed-list")
          ?.scrollIntoView({ block: "end" }),
      );
      await phone.waitForTimeout(300);
      await shots(4);
      const fmt = (x) =>
        `cards ${x.items.map((i) => i.id).join(",")}, foot ${JSON.stringify(x.foot && { text: x.foot.text, expanded: x.foot.expanded })}`;
      const fmtOpen = (x) => JSON.stringify(x.foot?.lines ?? null);
      return {
        ok: inStore && after(p) && after(d) && lineOk(po) && lineOk(dOpen),
        saw: `store: ${it?.state}, dismissed ${JSON.stringify(it?.dismissed)}; after the reload phone: ${fmt(p)}; desktop: ${fmt(d)}; opened, phone: ${fmtOpen(po)}; desktop: ${fmtOpen(dOpen)}`,
      };
    },
  );

  await step("5 nothing reached the ticket", async () => {
    const wait = tapAt + 5000 - Date.now();
    if (wait > 0) await phone.waitForTimeout(wait);
    summary.chat.afterTapMs = Date.now() - tapAt;
    summary.chat.after = await ticketChat();
    const [b, c] = [summary.chat.before, summary.chat.after];
    const same = b.ok === c.ok && b.rows === c.rows && (b.ok || b.why === c.why);
    const show = (x) => (x.ok ? `${x.rows} rows` : `no rows (${x.why})`);
    return {
      ok: same && (c.ok || !c.why.startsWith("harness:")),
      saw: `the ticket's chat through the proxy, ${summary.chat.afterTapMs} ms after the tap: ${show(c)}; before any tap: ${show(b)}`,
    };
  });

  await step("6 need add is refused without a reason, then accepted with --again", async () => {
    const add = [
      "need",
      "add",
      "--title",
      d1.title,
      "--why",
      "A test of Dismiss on the pending panel. Nothing depends on the answer.",
      "--option",
      D1_OPTIONS[0],
      "--option",
      D1_OPTIONS[1],
    ];
    const before = readFileSync(AREA_FILE);
    const r1 = await runTool(KEY, add);
    const same = readFileSync(AREA_FILE).equals(before);
    const said = r1.err.join(" ");
    const words =
      /dismissed this question on the panel/.test(said) &&
      /seen, not answered/.test(said) &&
      /--again/.test(said);
    await desk.waitForTimeout(2000);
    const [p1, d1s] = [await read(phone), await read(desk)];
    const r2 = await runTool(KEY, [...add, "--again", WHY_AGAIN]);
    const it = storeItem(d1.id);
    const t = Date.now();
    // The tool wrote the file from this process: the proxy's watch (150 ms) or its 5 s check pushes the event.
    const back = (x) =>
      has(d1.id)(x) && x.items.find((i) => i.id === d1.id)?.again === `Back: ${WHY_AGAIN}`;
    const [pb, db] = await Promise.all([timed(phone, 7000, back, t), timed(desk, 7000, back, t)]);
    await desk.waitForTimeout(400);
    const [p, d] = [await read(phone), await read(desk)];
    await shots(6);
    return {
      ok:
        r1.code === 1 &&
        same &&
        words &&
        gone(d1.id)(p1) &&
        gone(d1.id)(d1s) &&
        r2.code === 0 &&
        /filed again/.test(r2.out.join(" ")) &&
        it?.state === "open" &&
        it.again === WHY_AGAIN &&
        back(pb.s) &&
        back(db.s) &&
        back(p) &&
        back(d) &&
        p.foot === null &&
        d.foot === null,
      saw: `no reason: exit ${r1.code}, store file ${same ? "byte for byte the same" : "CHANGED"}, the refusal's words ${words ? "there" : "missing"}, card on phone=${!gone(d1.id)(p1)} desktop=${!gone(d1.id)(d1s)}; --again: exit ${r2.code}, store ${JSON.stringify(it && { id: it.id, state: it.state, again: it.again })}; back on phone ${back(pb.s)} (${pb.ms} ms) desktop ${back(db.s)} (${db.ms} ms) with ${JSON.stringify(p.items.find((i) => i.id === d1.id)?.again ?? null)}; foot line phone ${p.foot?.text ?? "none"} desktop ${d.foot?.text ?? "none"}`,
    };
  });

  await step("7 D2 dismissed on the desktop, the sweep says it once", async () => {
    await desk.waitForTimeout(700); // past the panel's tap guard
    const n0 = posts.length;
    const t = Date.now();
    await desk.click(sel.dismiss(d2.id));
    const [dt, pt] = await Promise.all([
      timed(desk, 3000, gone(d2.id), t),
      timed(phone, 3000, gone(d2.id), t),
    ]);
    let it = null;
    for (let i = 0; i < 20 && it?.state !== "dismissed"; i++) {
      it = storeItem(d2.id);
      if (it?.state !== "dismissed") await desk.waitForTimeout(250);
    }
    const dis = postsSince(n0, "desktop", "/api/pending/dismiss");
    const sw1 = await runTool(ROOT, ["sweep"]);
    const sec = sweepSectionOf(sw1.out);
    const sw2 = await runTool(ROOT, ["sweep"]);
    const sec2 = sweepSectionOf(sw2.out);
    summary.sweeps = [sec, sec2];
    return {
      ok:
        gone(d2.id)(dt.s) &&
        gone(d2.id)(pt.s) &&
        it?.state === "dismissed" &&
        dis.length === 1 &&
        sw1.code === 0 &&
        sec.length === 2 &&
        sec[0] === SWEEP_HEAD &&
        sec[1].includes(d2.title) &&
        !sec.some((l) => l.includes(d1.title)) &&
        sw2.code === 0 &&
        sec2.length === 0,
      saw: `gone on desktop=${gone(d2.id)(dt.s)} (${dt.ms} ms) phone=${gone(d2.id)(pt.s)} (${pt.ms} ms), store ${it?.state}, desktop dismiss POSTs ${dis.length}; first sweep exit ${sw1.code}, section ${JSON.stringify(sec)}; second sweep exit ${sw2.code}, section ${JSON.stringify(sec2)}`,
    };
  });

  await step("8 Put back on the phone", async () => {
    await phone.waitForTimeout(700); // past the panel's tap guard
    await phone.tap(sel.foot);
    const opened = (x) => x.foot?.expanded === "true" && x.foot.lines.some((l) => l.id === d2.id);
    const o = await until(phone, 3000, opened);
    const line = o.foot?.lines.find((l) => l.id === d2.id);
    const n0 = posts.length;
    const t = Date.now();
    await phone.tap(sel.restore(d2.id));
    const [pt, dt] = await Promise.all([
      timed(phone, 3000, has(d2.id), t),
      timed(desk, 3000, has(d2.id), t),
    ]);
    await phone.waitForTimeout(500);
    const [p, d] = [await read(phone), await read(desk)];
    let it = null;
    for (let i = 0; i < 20 && it?.state !== "open"; i++) {
      it = storeItem(d2.id);
      if (it?.state !== "open") await phone.waitForTimeout(250);
    }
    const put = postsSince(n0, null, "/api/pending/dismiss");
    const body = (() => {
      try {
        return JSON.parse(put[0]?.body ?? "");
      } catch {
        return null;
      }
    })();
    return {
      ok:
        opened(o) &&
        line?.put === "Put back" &&
        has(d2.id)(pt.s) &&
        has(d2.id)(dt.s) &&
        has(d1.id)(p) &&
        has(d1.id)(d) &&
        p.foot === null &&
        d.foot === null &&
        it?.state === "open" &&
        it.at === d2.at &&
        !("dismissed" in it) &&
        put.length === 1 &&
        put[0].page === "phone" &&
        body?.id === d2.id &&
        body?.dismissed === false,
      saw: `the foot line opened: ${JSON.stringify(line ?? null)}; back on phone=${has(d2.id)(pt.s)} (${pt.ms} ms) desktop=${has(d2.id)(dt.s)} (${dt.ms} ms); cards phone ${p.items.map((i) => i.id).join(",")} desktop ${d.items.map((i) => i.id).join(",")}; foot phone ${p.foot?.text ?? "none"} desktop ${d.foot?.text ?? "none"}; store ${JSON.stringify(it && { state: it.state, at: it.at, first: d2.at, dismissed: it.dismissed })}; Put back POSTs ${put.map((x) => `${x.page} ${x.body}`).join(" ")}`,
    };
  });
  summary.ms.total = Date.now() - t0;
} catch (e) {
  failed = true;
  console.log(`FAIL crashed: ${String(e?.message ?? e).split("\n")[0]}`);
} finally {
  summary.ok = !failed;
  console.log(JSON.stringify(summary));
  await browser.close();
}
process.exit(failed ? 1 : 0);
