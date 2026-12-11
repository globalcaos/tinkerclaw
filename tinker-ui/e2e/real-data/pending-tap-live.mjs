// Pending decisions, live (2026-12-06): one real tap on the mega-chat's panel, through
// real-proxy.mjs --scratch <key> --desk <dir>. It writes a scratch desk (one area "Scratch" whose root is a made-up key
// and whose one ticket is --key), files one decision for the ticket with the store's own addItem, opens the mega view
// on a phone-sized and a desktop page, keeps a draft on the phone, taps Green there, and checks: the item leaves both
// pages, the proxy forwarded ONE chat.send for --key and none for the root, the mega-chat's feed got no bubble, the
// ticket shows the Green text and then the agent's answer. Then a second decision, and Discuss keeps the draft.
// One PASS|FAIL line per step, a JSON summary, exit 1 on a FAIL.
// node pending-tap-live.mjs --url http://127.0.0.1:18996 --key agent:main:tinker:scratch-<id> --desk <dir> --out <dir>
//      [--chrome /usr/bin/google-chrome] [--connect ws://127.0.0.1:<port>/<path>] [--wait 240]
// Run it on the proxy's machine (both read and write the --desk directory). It does not delete the chat.
// --connect: use a browser another machine serves (Playwright's launchServer, same version, through a tunnel) when the
// proxy's machine must not run a browser. The pages then resolve --url on THAT machine: tunnel the proxy's port to it.
import crypto from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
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
const WAIT_MS = Number(a.wait ?? 240) * 1000;
const KEY = a.key;
const ROOT = `agent:main:tinker:scratch-root-${crypto.randomBytes(5).toString("hex")}`;
const MAIN = `agent:main:tinker:scratch-main-${crypto.randomBytes(5).toString("hex")}`;
const DESK_FILE = join(DESK, "tinker-ui-state.json");
const PDIR = store.pendingDirFor(DESK_FILE);
const GREEN = "I pick green. This is a test: answer with the one word ok.";
const DRAFT = "draft kept";
const TAB_ROOT = "tab-scratch-root";
const TAB_MAIN = "tab-scratch-main";
const TAB_TICKET = `tab-${KEY.split(":").pop()}`;

// 1. The desk: area mode on, one area "Scratch", its root a made-up key, its one ticket --key.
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
const file = (title, lines) =>
  store.addItem(
    PDIR,
    {
      area: "scratch",
      ticket: KEY,
      by: ROOT,
      title,
      why: "A test of the pending panel. Nothing depends on the answer.",
      options: lines
        .map((l) => store.parseOptionLine(l))
        .map(({ label, text }) => ({ label, text })),
      recommended: null,
      before: null,
    },
    Date.now(),
  );

/** Everything the steps read, in one pass over the page. Runs in the page. */
function look({ tap }) {
  const norm = (s) =>
    String(s ?? "")
      .replace(/\s+/g, " ")
      .trim();
  // A bubble's own text, without the page's chrome: state badge, retry actions, Fractal link, elapsed time.
  const own = (b) => {
    const c = b.cloneNode(true);
    for (const x of c.querySelectorAll(
      ".prompt-badge, .prompt-actions, .user-prompt-link, .msg-elapsed",
    ))
      x.remove();
    return norm(c.textContent);
  };
  const p = document.getElementById("pending-panel");
  const col = document.querySelector(".chat-area");
  const users = [...document.querySelectorAll("#messages .msg.user")];
  const said = users.filter((b) => tap && own(b) === norm(tap));
  const after = said.at(-1);
  const answer = after
    ? [
        ...document.querySelectorAll(
          "#messages .msg.assistant:not(.msg-thinking):not(.job-trail-text)",
        ),
      ]
        .filter((m) => after.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING)
        .map(own)
        .find(Boolean)
    : undefined;
  const shown =
    !!p &&
    !p.hidden &&
    getComputedStyle(p).display !== "none" &&
    p.getBoundingClientRect().height > 0;
  return {
    view: col?.classList.contains("mv") ? "mega" : col?.classList.contains("tv") ? "ticket" : null,
    panel: shown,
    // Only cards on screen: a panel whose last card went is hidden with the old cards still inside it.
    items: shown
      ? [...p.querySelectorAll(".pd-item")].map((it) => ({
          id: it.dataset.pendingId ?? null,
          title: norm(it.querySelector(".pd-item-title")?.textContent),
          opts: [...it.querySelectorAll(".pd-opt")].length,
        }))
      : [],
    count: shown ? norm(p.querySelector(".pd-count")?.textContent) || null : null,
    sent: norm(document.querySelector(".pd-sent")?.textContent) || null,
    users: users.length,
    said: said.length,
    answer: answer ?? null,
    composer: document.getElementById("chat-textarea")?.value ?? null,
  };
}

const browser = a.connect
  ? await chromium.connect(String(a.connect))
  : await chromium.launch({ executablePath: a.chrome ?? "/usr/bin/google-chrome" });
const summary = {
  key: KEY,
  root: ROOT,
  tapped: null,
  ms: {},
  answer: null,
  answered: null,
  writes: [],
  notes: [],
  errors: [],
};
let failed = false;
const writes = async () => (await fetch(`${a.url}/__proxy/writes`)).json();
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
    return page;
  };
  const phone = await open("phone", {
    viewport: { width: 412, height: 915 },
    hasTouch: true,
    isMobile: true,
  });
  const desk = await open("desktop", { viewport: { width: 1600, height: 1000 } });
  const ctxArg = { tap: null };
  const read = (page) => page.evaluate(look, ctxArg);
  const until = async (page, ms, ok) => {
    const end = Date.now() + ms;
    let s = await read(page);
    while (!ok(s) && Date.now() < end) {
      await page.waitForTimeout(300);
      s = await read(page);
    }
    return s;
  };
  const shot = (page, name) => page.screenshot({ path: join(a.out, name) });
  const step = async (name, run) => {
    if (failed) return;
    const { ok, saw } = await run();
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${saw}`);
    if (!ok) {
      failed = true;
      await shot(phone, "pending-live-fail-phone.png").catch(() => {});
      await shot(desk, "pending-live-fail-desktop.png").catch(() => {});
    }
  };
  const t0 = Date.now();
  let item = null;

  await step("1 the scratch desk and one decision", async () => {
    const r = file("the scratch question", [
      "Blue => I pick blue. This is a test: answer with the one word ok.",
      `Green => ${GREEN}`,
    ]);
    item = r.ok ? r.item : null;
    return {
      ok: r.ok === true && item.options[1].text === GREEN,
      saw: r.ok
        ? `area scratch, root ${ROOT}, ticket ${KEY}, item ${item.id} with ${item.options.map((o) => o.label).join(" / ")}`
        : `addItem refused: ${r.why}`,
    };
  });

  await step("2 both pages show the panel, a draft on the phone", async () => {
    for (const page of [phone, desk]) {
      await page.goto(`${a.url}/tinker/`);
      await page.locator("#chat-textarea").waitFor({ timeout: 60000 });
    }
    const ok1 = (x) =>
      x.view === "mega" && x.panel && x.items.length === 1 && x.items[0].id === item.id;
    const [p, d] = [await until(phone, 30000, ok1), await until(desk, 30000, ok1)];
    await phone.locator("#chat-textarea").fill(DRAFT);
    await shot(phone, "pending-live-1-phone.png");
    await shot(desk, "pending-live-1-desktop.png");
    return {
      ok: ok1(p) && ok1(d),
      saw: `phone: view ${p.view}, ${p.items.length} item(s), count ${p.count}; desktop: view ${d.view}, ${d.items.length} item(s), count ${d.count}`,
    };
  });

  let feedBefore = 0;
  await step("3 tap Green on the phone", async () => {
    feedBefore = (await read(phone)).users;
    const w0 = (await writes()).length;
    summary.tapped = GREEN;
    summary.ms.tappedAt = Date.now() - t0;
    await phone.tap(
      `#pending-panel .pd-item[data-pending-id="${item.id}"] .pd-opt[data-pending-option="1"]`,
    );
    const gone = (x) => !x.items.some((i) => i.id === item.id);
    const tap = Date.now();
    const timed = async (page) => {
      const s = await until(page, 3000, gone);
      return { s, ms: Date.now() - tap };
    };
    const [pt, dt] = await Promise.all([timed(phone), timed(desk)]);
    const [p, d] = [pt.s, dt.s];
    // Past 3 s: how long the other page took after all, so a failure says how late it was.
    const late = gone(d)
      ? null
      : await timed(desk).then(async (x) => (gone(x.s) ? x : timed(desk)));
    await phone.waitForTimeout(2000);
    const w = (await writes()).slice(w0);
    summary.writes = w.map(({ method, key, outcome, root }) => ({ method, key, outcome, root }));
    const fwd = w.filter((x) => x.outcome === "forwarded" && x.key === KEY);
    const toRoot = w.filter((x) => x.key === ROOT);
    const p2 = await read(phone);
    await shot(phone, "pending-live-2-tapped.png");
    return {
      ok:
        gone(p) &&
        gone(d) &&
        fwd.length === 1 &&
        w.length === 1 &&
        toRoot.length === 0 &&
        p2.users === feedBefore &&
        p2.composer === DRAFT,
      saw: `gone on phone=${gone(p)} (${pt.ms} ms) desktop=${gone(d)} (${dt.ms} ms${late ? `; ${gone(late.s) ? `gone after ${late.ms} ms` : `still there after ${late.ms} ms`}` : ""}); proxy writes ${JSON.stringify(summary.writes)}; mega feed bubbles ${feedBefore} → ${p2.users}; sent line ${JSON.stringify(p2.sent)}; composer ${JSON.stringify(p2.composer)}`,
    };
  });

  await step("4 the store marks it answered", async () => {
    let it = null;
    for (let i = 0; i < 20 && it?.state !== "answered"; i++) {
      it = JSON.parse(readFileSync(join(PDIR, "scratch.json"), "utf8")).items.find(
        (x) => x.id === item.id,
      );
      if (it?.state !== "answered") await phone.waitForTimeout(250);
    }
    summary.answered = it
      ? { id: it.id, title: it.title, state: it.state, answer: it.answer }
      : null;
    console.log(`  store entry: ${JSON.stringify(summary.answered)}`);
    return {
      ok: it?.state === "answered" && it.answer?.option === 1 && it.answer?.text === GREEN,
      saw: `state ${it?.state}, answer ${JSON.stringify(it?.answer)}`,
    };
  });

  await step("5 the ticket shows his Green bubble, then the agent's answer", async () => {
    ctxArg.tap = GREEN;
    await desk.evaluate(
      (id) => document.querySelector(`#tickets-rail [data-tk-tab="${id}"]`)?.click(),
      TAB_TICKET,
    );
    let s = await until(desk, 20000, (x) => x.view === "ticket" && x.said === 1);
    const bubble = s.said === 1;
    s = await until(desk, WAIT_MS, (x) => !!x.answer);
    for (let last = null; s.answer && s.answer !== last; ) {
      last = s.answer;
      await desk.waitForTimeout(2000);
      s = await read(desk);
    }
    summary.ms.answer = Date.now() - t0 - summary.ms.tappedAt;
    summary.answer = s.answer?.slice(0, 80) ?? null;
    console.log(`  the agent's answer: ${JSON.stringify(summary.answer)}`);
    await shot(desk, "pending-live-3-ticket.png");
    return {
      ok: s.view === "ticket" && bubble && s.said === 1 && !!s.answer,
      saw: `view ${s.view}, bubbles with exactly the Green text ${s.said}, answer after ${summary.ms.answer} ms`,
    };
  });

  await step("6 a second decision, Discuss keeps the draft", async () => {
    ctxArg.tap = null;
    await desk.evaluate(() => document.querySelector("#chat-head-path .chat-head-back")?.click());
    const r = file("the second scratch question", ["Keep it", "Drop it"]);
    if (!r.ok) return { ok: false, saw: `addItem refused: ${r.why}` };
    const has = (x) => x.view === "mega" && x.items.some((i) => i.id === r.item.id);
    const [p, d] = [await until(phone, 5000, has), await until(desk, 5000, has)];
    const w0 = (await writes()).length;
    await phone.tap(`#pending-panel .pd-item[data-pending-id="${r.item.id}"] .pd-discuss`);
    await phone.waitForTimeout(800);
    const s = await read(phone);
    const want = `${DRAFT}\n\nRegarding the task about the second scratch question, I would like to discuss it further: `;
    const w = (await writes()).slice(w0);
    await shot(phone, "pending-live-4-discuss.png");
    store.dropItem(PDIR, "scratch", r.item.id, ROOT, "end of the live test", Date.now());
    return {
      ok: has(p) && has(d) && s.composer === want && w.length === 0,
      saw: `shown on phone=${has(p)} desktop=${has(d)}; composer ${JSON.stringify(s.composer)}; writes after Discuss ${w.length}`,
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
