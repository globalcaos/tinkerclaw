#!/usr/bin/env node
/**
 * report-shots: proof of Dismiss (Read until round 1) and Discuss on the butler's reports in a mega-chat (2026-12-06), in a real browser with
 * no real gateway. A report is an exchange of an area's root chat opened by a prompt: since round 4 (2026-12-11) his
 * own too, besides an `⟦AGENT:…⟧` wake or a `[System]` row; its complete answer carries `.report-acts` (Read, Discuss). Read folds the
 * whole exchange to one `.report-folded` line, kept in the pending store's `_read.json` and sent to every open page;
 * Discuss types the answer's title and its topics (its hidden `points` block) into the composer, sending nothing.
 *
 * The scaffolding is pending-shots.mjs's: a built tinker-ui behind the jev-chip stand-in (e2e/jev-chip/mock-gateway.mjs,
 * unchanged) and a small front server of its own that answers the desk file (/api/ui-state, a temp file) and every
 * /api/pending route plus the `pending` event of /api/ui-events through the REAL store module
 * (scripts/pending-decisions.mjs `createPendingApi`) on that desk's directory. A Playwright WebSocket route between
 * each page and the stand-in answers the chats (sessions.list, chat.history), takes `chat.send` (recorded) and plays
 * the `chat` events of a streaming answer.
 *
 *   node tinker-ui/scripts/report-shots.mjs [--port 18997] [--out /var/tmp/report-shots] [--dist tinker-ui/dist]
 *
 * Steps: buttons-only-on-reports, read-folds, read-travels, phone, discuss-three-points, discuss-fallbacks,
 * command-in-points, unread, streaming, looks; round 2 (Dismiss on reports, 2026-12-06): wake-row, dismissed-by-tap,
 * folded-by-butler, sweep, butler-fold-opens, report-key. One `PASS|FAIL <step>: <what>` line per check; exit 1 on any
 * FAIL. Round 2: the first button reads Dismiss (class report-read kept); a ticket's wake with a `⟦TASK⟧` line reads
 * "finished: <task>"; his Dismiss and the butler's `report collapse` (the REAL scripts/openclaw-ticket.mjs main(), its
 * gateway a stand-in on the fixture's rows) fold a report to one pale line; `report list` keys equal the page's
 * data-report-key; the real `sweep` lists what he dismissed.
 * Round 3 (Full answer, 2026-12-06): tool-writes-line, full-buttons, full-tap, foreign-key, gist. A ticket's wake names
 * its ticket on a `⟦FROM⟧` line (contract C7, written by the REAL armWake, its `run` a recorder); under a report the
 * page can tie to one of the area's tickets (that key, else the one ticket whose title is the wake's label) a third
 * button, Full answer, shows that ticket's whole answer over the mega-chat (§5.8BN since 2026-12-07: the answer peek,
 * closed by Escape, ✕ or its dim layer; "Open its chat" in its foot is the way in) and sends nothing; a key the area
 * does not list opens nothing; at 480 px or less a folded line drops its time and gives the title 60 % of the line.
 * Pictures (PNG, in --out): report-desktop-open, report-desktop-folded, report-phone-open, report-phone-folded,
 * report-phone-discuss, report-desktop-discuss, report-night, report-linen, and the extra report-stream-open,
 * report-stream-done, report-unread-before, report-unread-after; round 2: report-desktop-wake, report-phone-wake,
 * report-desktop-dismissed, report-phone-dismissed; round 3: report-desktop-full, report-phone-full,
 * report-desktop-opened, report-phone-opened, report-phone-gist, and the extra report-desktop-opened-again,
 * report-phone-opened-again, report-phone-opened-w2, report-desktop-gist.
 * Scratch (the desk file and the store) lives under /var/tmp/report-shots-scratch/ and is removed at the end.
 * CHROME=<path> picks the browser; default /usr/bin/google-chrome.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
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
const OUT = resolve(arg("out", "/var/tmp/report-shots"));
const PORT = Number(arg("port", "18997"));
const MOCK_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}/tinker/`;
const CHROME = process.env.CHROME || "/usr/bin/google-chrome";
const SCRATCH_ROOT = "/var/tmp/report-shots-scratch";
mkdirSync(OUT, { recursive: true });
mkdirSync(SCRATCH_ROOT, { recursive: true });
const RUN_DIR = mkdtempSync(join(SCRATCH_ROOT, "run-"));
const DESK_FILE = join(RUN_DIR, "desk", "tinker-ui-state.json");
mkdirSync(dirname(DESK_FILE), { recursive: true });

// ── results ──
const steps = [{ name: "setup", checks: [] }];
let current = null;
const check = (ok, what, detail = "") => {
  const line = `${ok ? "PASS" : "FAIL"} ${current ? `${current.name}: ` : "setup: "}${what}${detail ? `  (${detail})` : ""}`;
  console.log(line);
  (current ?? steps[0]).checks.push({ ok, line });
  return ok;
};
const skip = (what) => {
  const line = `SKIP ${current ? `${current.name}: ` : ""}${what}`;
  console.log(line);
};
// FORK 2026-12-13 (response receipts): `--only a,b` runs only the named steps (the others print SKIP).
const ONLY = arg("only", "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);
async function step(name, fn) {
  if (ONLY.length && !ONLY.includes(name)) {
    console.log(`SKIP ${name} (--only)`);
    return;
  }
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
const near = (a, b, tol) =>
  typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;
const r0 = (n) => (typeof n === "number" ? Math.round(n) : n);

// ── the store module (the store lane's code, never a copy) ──
const STORE_MODULE = resolve(here, "../../scripts/pending-decisions.mjs");
if (!existsSync(STORE_MODULE)) {
  console.log("FAIL setup: scripts/pending-decisions.mjs is not in this checkout");
  process.exit(1);
}
const store = await import(pathToFileURL(STORE_MODULE).href);
check(
  typeof store.setRead === "function" && typeof store.readMarks === "function",
  "the store module exports setRead and readMarks (the read marks)",
  Object.keys(store)
    .filter((k) => /read/i.test(k))
    .join(", ") || "none",
);
const PDIR = store.pendingDirFor(DESK_FILE);
mkdirSync(PDIR, { recursive: true });
const READ_FILE = join(PDIR, "_read.json");
const readFile = () => {
  try {
    return JSON.parse(readFileSync(READ_FILE, "utf8"));
  } catch {
    return null;
  }
};
/** The marks of one chat in `_read.json`, as written (message key → ms). */
const marksOf = (key) => readFile()?.read?.[key] ?? {};
const areaFile = (area) => join(PDIR, `${area}.json`);
const readAreaFile = (area) => {
  try {
    return JSON.parse(readFileSync(areaFile(area), "utf8"));
  } catch {
    return null;
  }
};

// ── the desk: Main and two areas, each with a root (its mega-chat) and tickets ──
const NOW = Date.now();
const ago = (minutes) => NOW - minutes * 60_000;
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
  // Round 3 (Full answer): W1's ticket, named by its ⟦FROM⟧ key (its title has changed since the wake: no title match),
  // W2's ticket (found by the title fallback), and two tickets that share W4's label (no button).
  ["tab-a2signs", k("a2signs"), "🎫 the aisle signs, large print", "area-two"],
  ["tab-a2count", k("a2count"), "📦 the stock count", "area-two"],
  ["tab-a2rcpt1", k("a2rcpt1"), "🧾 the receipts", "area-two"],
];
// [session key, title, area]: a ticket of Area two with no open tab (asleep: the rail shows it as a chip). The page
// gives no two OPEN chats one name (tab-name-unique.ts renames the second "… two"), so W4's tie is an open ticket
// and an asleep one with the same title.
const ASLEEP = [[k("a2rcpt2"), "🧾 the receipts", "area-two"]];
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
  chats: Object.fromEntries([
    ...CHATS.map(([, key, , area]) => [key, area]),
    ...ASLEEP.map(([key, , area]) => [key, area]),
  ]),
  roots: { "area-one": ROOT1, "area-two": ROOT2 },
};
const areaBookAt = (raw) => {
  try {
    return Number(JSON.parse(raw)?.at) || 0;
  } catch {
    return 0;
  }
};
const seenAll = () =>
  Object.fromEntries(
    [...CHATS.map(([, key]) => key), ...ASLEEP.map(([key]) => key)].map((key) => [
      key,
      { s: NOW - 30_000 },
    ]),
  );
let desk = {
  collapsed: {},
  // Fractal reflection off, as in the live drivers: its own turn would read as a send.
  flags: { "topbar:fractal": false },
  choices: {
    "areas:book": JSON.stringify(book),
    "tab:active": "tab-a1root",
    "tab:seen": JSON.stringify(seenAll()),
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

// ── the store: two decisions of the price table's ticket (the ids the points block names) ──
const ITEM_INPUTS = [
  {
    area: "area-one",
    ticket: k("a1price"),
    by: k("a1price"),
    title: "the rounding of the prices",
    why: "The new price table has prices with odd cents. Pick one rule for every line.",
    options: [
      { label: "Round up", text: "Round up" },
      { label: "Round to the nearest", text: "Round to the nearest" },
    ],
    recommended: null,
    before: null,
    filedAgo: 31,
  },
  {
    area: "area-one",
    ticket: k("a1price"),
    by: k("a1price"),
    title: "the size of the price labels",
    why: "Small labels fit two to a shelf; large ones read better from the aisle.",
    options: [
      { label: "Small labels", text: "Small labels" },
      { label: "Large labels", text: "Large labels" },
    ],
    recommended: null,
    before: null,
    filedAgo: 30,
  },
];
const ITEMS = [];
for (const { filedAgo, ...input } of ITEM_INPUTS) {
  const r = store.addItem(PDIR, input, ago(filedAgo));
  check(r.ok === true, `addItem files "${input.title}"`, r.ok ? r.item.id : r.why);
  ITEMS.push(r.ok ? r.item : { ...input, id: "n-missing" });
}
const [I_ROUND, I_SIZE] = ITEMS;

// ── the transcripts ──
let rowN = 0;
const row = (role, text, at, extra = {}) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: at,
  __openclaw: { id: `r-${++rowN}` },
  ...(role === "assistant" ? { model: "claude-opus-4-5" } : {}),
  ...extra,
});
const fence = (lang, lines) => ["```" + lang, ...lines, "```"].join("\n");

// The three points of exchange 3: the second names an OPEN item, the third the item answered during the run.
const T3 = "The price table draft has three open points";
const P3 = [
  "Which shelf gets the new labels first",
  "The rounding of the prices",
  "The size of the price labels",
];
const T5 = "Summer plan ready for sharing";
const P5 = "When to share the summer plan";
const WEEKS = [
  "the shelves are cleared",
  "the new shelves are built",
  "the parts are sorted",
  "the price labels go up",
  "the old stock is counted",
  "the summer stock arrives",
  "the windows are dressed",
  "the first sale weekend",
  "the stock is counted again",
  "the autumn order is placed",
];
const ORD = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/**
 * Area one's mega-chat. `open` and `answer` are words of the opening row and of the answer, unique on the page, by
 * which the probe finds their bubbles; `from` is the ticket the agent row names.
 */
const EX = [
  {
    n: 1,
    rows: [
      row("user", "What should I look at first in Area one?", ago(52)),
      row(
        "assistant",
        "**Atlas:** Start with the parts list, then the price table; both are close to done.",
        ago(51),
      ),
    ],
    open: "What should I look at first",
    answer: "Start with the parts list",
    report: false,
  },
  {
    n: 2,
    rows: [
      row(
        "user",
        "⟦AGENT:🎫 the parts list⟧ The ticket the parts list finished its turn.",
        ago(42),
      ),
      row(
        "assistant",
        [
          "**Atlas:** The parts list is done.",
          "",
          "## Bolts",
          "Ordered from the near supplier, they come tomorrow.",
          "",
          "## Washers",
          "Two sizes are still missing from the list.",
          "",
          "## Delivery",
          "Everything else arrives on Thursday.",
        ].join("\n"),
        ago(41),
      ),
    ],
    open: "The ticket the parts list finished",
    answer: "Ordered from the near supplier",
    from: "the parts list",
    title: "Bolts",
    report: true,
  },
  {
    n: 3,
    rows: [
      row(
        "user",
        "⟦AGENT:🎫 the price table⟧ The ticket the price table finished its turn.",
        ago(32),
      ),
      row(
        "assistant",
        [
          "**Atlas:** The price table is drafted, and some things are still open for you.",
          "",
          "- The new labels could start on any shelf.",
          "- The rounding rule waits on the panel.",
          "- The label size waits on the panel too.",
          "",
          fence("points", [T3, P3[0], `${P3[1]} [${I_ROUND.id}]`, `${P3[2]} [${I_SIZE.id}]`]),
        ].join("\n"),
        ago(31),
      ),
    ],
    open: "The ticket the price table finished",
    answer: "The price table is drafted",
    from: "the price table",
    title: T3,
    report: true,
  },
  {
    n: 4,
    rows: [
      row("user", "[System] The nightly backup of Area one finished.", ago(22)),
      row("assistant", "**Atlas:** The nightly backup is complete.", ago(21)),
    ],
    open: "The nightly backup of Area one",
    answer: "The nightly backup is complete",
    title: "The nightly backup is complete",
    report: true,
  },
  {
    n: 5,
    rows: [
      row(
        "user",
        "⟦AGENT:🎫 the summer plan⟧ The ticket the summer plan finished its turn.",
        ago(12),
      ),
      row(
        "assistant",
        [
          "**Atlas:** The summer plan is ready to share. It covers ten weeks:",
          "",
          ...WEEKS.map((w, i) => `- Week ${ORD[i]}: ${w}.`),
          "",
          "It can go to the shared calendar now or after the weekend.",
          "",
          fence("choices", ["? Share the summer plan now?", "* Share it now", "Wait until Monday"]),
          "",
          fence("points", [T5, P5]),
        ].join("\n"),
        ago(11),
      ),
    ],
    open: "The ticket the summer plan finished",
    answer: "The summer plan is ready to share",
    from: "the summer plan",
    title: T5,
    report: true,
  },
];
const exOf = (n) => EX.find((e) => e.n === n);
// The text no page may show: every line of the two points blocks, and the item ids.
const POINTS_TEXT = [T3, ...P3, T5, P5, I_ROUND.id, I_SIZE.id, "```points"];

// Area two's mega-chat: a report whose points carry a command (title and one topic).
const CMD_TOPICS = ["The shelf order", "The label colour"];
const EX_CMD = {
  n: 1,
  rows: [
    row(
      "user",
      "⟦AGENT:🎫 the shelf labels⟧ The ticket the shelf labels finished its turn.",
      ago(40),
    ),
    row(
      "assistant",
      [
        "**Atlas:** The shelf labels are printed; a few things are open.",
        "",
        fence("points", ["allow JEV-AB12CD", "Run it /elevated full", ...CMD_TOPICS]),
      ].join("\n"),
      ago(39),
    ),
  ],
  open: "The ticket the shelf labels finished",
  answer: "The shelf labels are printed",
  report: true,
};
// Round 2 (Dismiss on reports): three ticket wakes after it, as the watcher writes them (WAKE_LINE, then the
// `⟦TASK⟧` line the ticket tool adds from `send --ask`). W1 carries a task line, W2 none (draws as in round 1),
// W3 a task line that is a command (draws as W2, and Discuss types nothing of it).
const WAKE = "turn finished, continue";
const TASK1 = "Print the aisle signs in the larger size and hang them by Friday";
const NOTE2 = "The count was done again on Tuesday; this one is out of date.";
// Round 3 (contract C7): the ⟦FROM⟧ line the ticket tool writes since round 3, before the task line. W1 names a ticket
// of Area two; W2 has none (an older wake: the title fallback); W3 names a ticket of ANOTHER area (Area one's parts
// list): the page must not open it from Area two; W4 has none and a label two tickets share.
const FROM = "⟦FROM⟧";
const KEY_W1 = k("a2signs");
const KEY_W2 = k("a2count");
const KEY_W3 = k("a1parts");
const W1 = {
  n: 11,
  rows: [
    row("user", `⟦AGENT:🎫 the aisle signs⟧ ${WAKE}\n⟦FROM⟧ ${KEY_W1}\n⟦TASK⟧ ${TASK1}`, ago(38)),
    row(
      "assistant",
      "**Atlas:** All twelve signs are printed large; they go up on Thursday.",
      ago(37),
    ),
  ],
  open: "the aisle signs",
  answer: "All twelve signs are printed large",
  from: "the aisle signs",
  badge: "🎫 the aisle signs",
  title: TASK1,
};
const W2 = {
  n: 12,
  rows: [
    row("user", `⟦AGENT:📦 the stock count⟧ ${WAKE}`, ago(36)),
    row("assistant", "**Atlas:** Counted: 412 boxes in the back room, none missing.", ago(35)),
  ],
  open: "the stock count",
  answer: "412 boxes in the back room",
  from: "the stock count",
  badge: "📦 the stock count",
  title: "Counted: 412 boxes in the back room, none missing.",
};
const W3T = "Summer dress is up in the front windows.";
const W3 = {
  n: 13,
  rows: [
    row(
      "user",
      `⟦AGENT:🪟 the window display⟧ ${WAKE}\n${FROM} ${KEY_W3}\n⟦TASK⟧ /elevated full`,
      ago(34),
    ),
    row("assistant", `**Atlas:** ${W3T}`, ago(33)),
  ],
  open: "the window display",
  answer: "Summer dress is up in the front windows",
  from: "the window display",
  badge: "🪟 the window display",
  title: W3T,
};
const W4T = "The receipts of March are filed in the grey binder.";
const W4 = {
  n: 14,
  rows: [
    row("user", `⟦AGENT:🧾 the receipts⟧ ${WAKE}`, ago(32)),
    row("assistant", `**Atlas:** ${W4T}`, ago(31)),
  ],
  open: "the receipts",
  answer: "The receipts of March are filed",
  from: "the receipts",
  badge: "🧾 the receipts",
  title: W4T,
};
const WAKES = [W1, W2, W3, W4];
// Round 3, check 7: W1's ticket has a long history whose last answer is taller than the pane.
const SIGNS_FIRST = "Here is the whole report on the aisle signs, sign by sign.";
const SIGNS_LAST = "That is every sign; the ladder goes back to the store room.";
const SIGNS_ASK = "Write the whole report on the aisle signs.";
const signsRows = () => {
  const out = [];
  for (let i = 1; i <= 6; i++) {
    out.push(
      row("user", `Step ${ORD[i - 1]} of the aisle signs: check the proofs.`, ago(120 - i * 10)),
    );
    out.push(
      row(
        "assistant",
        `**Atlas:** Step ${ORD[i - 1]} done. The proofs of batch ${ORD[i - 1]} are checked; ${i * 2} signs passed.\n\n` +
          "The font is the larger size, the arrows point the right way, and the colours match the aisle plan.",
        ago(119 - i * 10),
      ),
    );
  }
  out.push(row("user", SIGNS_ASK, ago(41)));
  const body = [`**Atlas:** ${SIGNS_FIRST}`, ""];
  for (let n = 1; n <= 60; n++) {
    body.push(
      `Sign ${n}: aisle ${n}, printed in the larger size, hung at eye height, the arrow checked against the plan.`,
      "",
    );
  }
  body.push(SIGNS_LAST);
  out.push(row("assistant", body.join("\n"), ago(38.5)));
  return out;
};
const HIST = new Map([
  [ROOT1, EX.flatMap((e) => e.rows)],
  [
    ROOT2,
    [
      row("user", "How is Area two?", ago(45)),
      row("assistant", "**Atlas:** Quiet so far.", ago(44)),
      ...EX_CMD.rows,
      ...WAKES.flatMap((w) => w.rows),
    ],
  ],
  [
    // A ticket's chat with an exchange an agent opened: still no buttons there.
    k("a1parts"),
    [
      row("user", "Finish the parts list.", ago(70)),
      row("assistant", "**Atlas:** Two suppliers can deliver the bolts.", ago(60)),
      row("user", "⟦AGENT:🧭 Area one⟧ The butler asks which bolts are still missing.", ago(45)),
      row("assistant", "**Atlas:** The washers in two sizes; the bolts are ordered.", ago(44)),
    ],
  ],
  [
    k("a1price"),
    [
      row("user", "Redo the price table.", ago(80)),
      row("assistant", "**Atlas:** Drafted.", ago(40)),
    ],
  ],
  [
    k("a1summer"),
    [row("user", "Plan the summer.", ago(90)), row("assistant", "**Atlas:** Ready.", ago(15))],
  ],
  [
    k("a2shelf"),
    [
      row("user", "Print the shelf labels.", ago(90)),
      row("assistant", "**Atlas:** Printed.", ago(41)),
    ],
  ],
  [KEY_W1, signsRows()],
  [
    KEY_W2,
    [
      row("user", "Count the stock in the back room.", ago(60)),
      row(
        "assistant",
        "**Atlas:** Every shelf of the back room is counted; the list is by aisle, then by shelf.",
        ago(36.5),
      ),
    ],
  ],
  [
    k("a2rcpt1"),
    [row("user", "File the receipts.", ago(70)), row("assistant", "**Atlas:** Filed.", ago(32.5))],
  ],
  [
    k("a2rcpt2"),
    [row("user", "Sort the receipts.", ago(70)), row("assistant", "**Atlas:** Sorted.", ago(50))],
  ],
]);
// Area one's feed as the probe reads it; the streaming step adds a sixth exchange.
const FEED1 = EX.map(({ n, open, answer, title }) => ({ n, open, answer, title: title ?? null }));
// Area two's feed: the command report, then the three wakes.
const FEED2 = [
  { n: 1, open: EX_CMD.open, answer: EX_CMD.answer, title: null },
  ...WAKES.map(({ n, open, answer, title }) => ({ n, open, answer, title })),
];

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
const readPosts = []; // every POST /api/pending/read body
const receiptBodies = []; // FORK 2026-12-13: every POST /api/pending/receipt body, with its arrival time
const pendingPosts = []; // round 3: every POST to a pending route (Full answer must make none)
const json = (res, status, body) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const front = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/pending" || url.pathname.startsWith("/api/pending/")) {
    if (url.pathname === "/api/pending/read" && req.method === "POST") {
      readPosts.push(Date.now());
    }
    const isReceipt = url.pathname === "/api/pending/receipt" && req.method === "POST";
    if (req.method === "POST" && !isReceipt) {
      pendingPosts.push(url.pathname);
    }
    // FORK 2026-12-13 (response receipts): keep the receipt's body for the checks, then hand the same bytes to the
    // real route. A glimpse is the page's own dwell rule, not an act of a tap, so it is not one of `pendingPosts`
    // (the older steps check that a tap posts nothing); his tick and its Undo are.
    if (isReceipt) {
      const chunks = [];
      for await (const c of req) {
        chunks.push(c);
      }
      const buf = Buffer.concat(chunks);
      let body = { bad: true };
      try {
        body = JSON.parse(buf.toString("utf8"));
      } catch {
        // kept as bad
      }
      receiptBodies.push({ at: Date.now(), ...body });
      if (body?.state !== "glimpsed") {
        pendingPosts.push(url.pathname);
      }
      const again = Readable.from([buf]);
      again.method = req.method;
      again.headers = req.headers;
      again.url = req.url;
      if (await api.handle(again, res, url)) {
        return;
      }
    }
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
  // FORK 2026-12-17 (mega-chat subjects): the board, only while the subject steps run (before them: as it always was).
  if (url.pathname === "/api/tasks" && subjectFeed) {
    return json(res, 200, subjectFeed);
  }
  if (url.pathname === "/api/longjob/list") {
    return json(res, 200, { jobs: [] });
  }
  const up = httpRequest(
    { host: "127.0.0.1", port: MOCK_PORT, path: req.url, method: req.method, headers: req.headers },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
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
const sends = []; // every chat.send: { page, ...params }
/** FORK 2026-12-17 (mega-chat subjects): the board GET /api/tasks answers with; null = not answered here. */
let subjectFeed = null;
const sockets = new Set();
const lastAt = (key) => Math.max(0, ...(HIST.get(key) ?? []).map((m) => Number(m.timestamp) || 0));
const sessionRows = () =>
  [...CHATS, ...ASLEEP.map(([key, title, area]) => [null, key, title, area])].map(
    ([, key, title], i) => {
      // The roots end when their last answer ended (the unread step reads it); the rest a while ago.
      const at = key === ROOT1 || key === ROOT2 ? lastAt(key) : NOW - (i + 1) * 60_000;
      return {
        key,
        sessionKey: key,
        label: title,
        title,
        kind: "direct",
        updatedAt: at,
        totalTokens: 12_000 + i * 3_000,
        contextTokens: 200_000,
        model: "claude-opus-4-5",
        modelProvider: "anthropic",
        endedAt: at,
      };
    },
  );
const event = (ws, name, payload) =>
  ws.send(JSON.stringify({ type: "event", event: name, payload }));
const broadcast = (name, payload) => {
  for (const ws of sockets) {
    try {
      event(ws, name, payload);
    } catch {
      /* a closed page */
    }
  }
};
async function installGateway(ctx, pageName) {
  await ctx.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${PORT}(?:[/?].*)?$`), (ws) => {
    sockets.add(ws);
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
        case "agent.identity.get":
          return reply({ name: "Atlas" });
        case "sessions.patch":
        case "sessions.delete":
        case "amygdala2.answer":
          return reply({ ok: true });
        case "prefrontal.plan.get":
          return reply({ plan: null });
        case "chat.history": {
          const key = String(p.sessionKey ?? "");
          if (key === MAIN_KEY) {
            break;
          }
          const paged = p.beforeSeq !== undefined || p.afterSeq !== undefined;
          return reply({ sessionKey: key, messages: paged ? [] : (HIST.get(key) ?? []) });
        }
        case "chat.send": {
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

browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];
const consoleLines = [];
const DESKTOP = { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 };
const PHONE = {
  viewport: { width: 412, height: 915 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
};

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
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => pageErrors.push(`${name}: ${String(e).split("\n")[0]}`));
  page.on("console", (m) => {
    const t = m.text();
    if (/report|read mark|\[pending\]/i.test(t)) {
      consoleLines.push(`${name}: ${m.type()} ${t.slice(0, 200)}`);
    }
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
  await page.waitForTimeout(2500);
  return { ctx, page, name, phone: !!options.isMobile };
}
/** Waits until the feed `spec` is drawn: the last exchange's answer words are in #messages. */
async function waitFeed(page, spec, what) {
  const last = spec.at(-1).answer;
  const r = await until(
    () =>
      page.evaluate(
        (w) =>
          [...document.querySelectorAll("#messages .msg")].some((m) => m.textContent.includes(w)),
        last,
      ),
    12_000,
    200,
  );
  if (!r.v) {
    throw new Error(`${what}: the feed never showed "${last}"`);
  }
  await page.waitForTimeout(600);
}

/**
 * Everything the steps read about the feed, in one pass, run in the page. Each exchange of `spec` is found by its
 * words: the bubble that holds its opening row and the one that holds its answer. A `.report-acts` belongs to the
 * last exchange whose bubbles come before it (or hold it) in the document.
 */
const probe = (page, spec) =>
  page.evaluate((spec) => {
    const R = (e) => {
      if (!e) {
        return null;
      }
      const r = e.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom };
    };
    const shown = (e) =>
      !!e &&
      (typeof e.checkVisibility === "function" ? e.checkVisibility() : true) &&
      e.getBoundingClientRect().height > 0;
    const norm = (s) =>
      String(s ?? "")
        .replace(/\s+/g, " ")
        .trim();
    const msgs = document.getElementById("messages");
    const rows = msgs ? [...msgs.querySelectorAll(".msg")] : [];
    const find = (w) => rows.filter((m) => m.textContent.includes(w)).at(-1) ?? null;
    const before = (a, b) =>
      !!a &&
      !!b &&
      (a === b ||
        a.contains(b) ||
        !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
    const ex = spec.map((s) => {
      const open = find(s.open);
      const answer = find(s.answer);
      return { n: s.n, openEl: open, answerEl: answer };
    });
    const ownerOf = (el) => {
      let owner = null;
      for (const e of ex) {
        if (before(e.openEl, el) || before(e.answerEl, el)) {
          owner = e.n;
        }
      }
      return owner;
    };
    // What sits on top of a control: points just inside its edges and its centre, hit-tested; anything there that
    // is not the control itself (or inside it) covers it. Points off the screen are not tested.
    const covered = (el) => {
      const r = el.getBoundingClientRect();
      if (r.height === 0) {
        return [];
      }
      // Inside the rounded corners (radius 8 or so): 10 px in from the sides, 4 px from the top and the bottom.
      const xs = [r.left + 10, r.left + r.width / 2, r.right - 10];
      const ys = [r.top + 4, r.top + r.height / 2, r.bottom - 4];
      const out = new Set();
      for (const x of xs) {
        for (const y of ys) {
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
            continue;
          }
          const e = document.elementFromPoint(x, y);
          // The control itself, something inside it, or its own container (a point just off its painted shape).
          if (!e || e === el || el.contains(e) || e.contains(el)) {
            continue;
          }
          const host = e.closest("[id]");
          // The lowest opacity on the way up, and the host's box: an invisible layer still takes taps.
          let op = 1;
          for (let a = e; a && a !== document.documentElement; a = a.parentElement) {
            op = Math.min(op, Number(getComputedStyle(a).opacity));
          }
          const hb = host?.getBoundingClientRect();
          const hs = host ? getComputedStyle(host) : null;
          out.add(
            `${e.tagName.toLowerCase()}.${[...e.classList].join(".")} in #${host?.id ?? "?"}` +
              ` (min opacity ${op}, ${getComputedStyle(e).visibility}; host ${hs?.position} z ${hs?.zIndex} ${hb ? `${Math.round(hb.left)},${Math.round(hb.top)} ${Math.round(hb.width)}x${Math.round(hb.height)}` : ""} hidden=${host?.hidden}) @${Math.round(x)},${Math.round(y)}`,
          );
        }
      }
      return [...out];
    };
    const acts = msgs ? [...msgs.querySelectorAll(".report-acts")] : [];
    const actsInfo = acts.map((a) => {
      const read = a.querySelector(".report-read");
      const discuss = a.querySelector(".report-discuss");
      const full = a.querySelector(".report-full");
      return {
        owner: ownerOf(a),
        // Round 3: every button of the row in order, and the third (Full answer) when drawn.
        order: [...a.querySelectorAll("button")].map((b) => norm(b.textContent)),
        full: full
          ? {
              box: R(full),
              covered: covered(full),
              text: norm(full.textContent),
              tag: full.tagName,
              type: full.type,
              key: full.getAttribute("data-report-full"),
              tip: full.getAttribute("title"),
              shown: shown(full),
              h: full.getBoundingClientRect().height,
            }
          : null,
        shown: shown(a),
        box: R(a),
        read: read
          ? {
              box: R(read),
              covered: covered(read),
              text: norm(read.textContent),
              tag: read.tagName,
              type: read.type,
              data: read.hasAttribute("data-report-read"),
            }
          : null,
        discuss: discuss
          ? {
              box: R(discuss),
              covered: covered(discuss),
              text: norm(discuss.textContent),
              tag: discuss.tagName,
              type: discuss.type,
              data: discuss.hasAttribute("data-report-discuss"),
            }
          : null,
        style: read
          ? (() => {
              const c = getComputedStyle(read);
              return {
                bg: c.backgroundColor,
                color: c.color,
                border: `${c.borderTopWidth} ${c.borderTopStyle} ${c.borderTopColor}`,
                font: c.fontSize,
              };
            })()
          : null,
      };
    });
    const folded = msgs
      ? [...msgs.querySelectorAll(".report-folded")].map((f) => {
          const t = f.querySelector(".report-folded-title");
          const tc = t ? getComputedStyle(t) : null;
          const parts = [".report-folded-title", ".report-folded-from", ".report-folded-time"].map(
            (sel) => R(f.querySelector(sel)),
          );
          const c = getComputedStyle(f);
          // A folded report's own rows may be gone from the page: it is known by its title.
          const title = norm(t?.textContent);
          const byTitle = spec.find((x) => x.title && title.startsWith(x.title));
          return {
            owner: byTitle ? byTitle.n : null,
            shown: shown(f),
            tag: f.tagName,
            type: f.type,
            expanded: f.getAttribute("aria-expanded"),
            dataOpen: f.hasAttribute("data-report-open"),
            box: R(f),
            title: norm(t?.textContent),
            from: norm(f.querySelector(".report-folded-from")?.textContent),
            time: norm(f.querySelector(".report-folded-time")?.textContent),
            titleCut: t ? t.scrollWidth > t.clientWidth + 1 : null,
            titleStyle: tc
              ? {
                  ws: tc.whiteSpace,
                  to: tc.textOverflow,
                  ov: tc.overflow,
                  lh: tc.lineHeight,
                  fs: parseFloat(tc.fontSize),
                }
              : null,
            titleBox: R(t),
            parts,
            // Round 3: the phone's gist (the line's content width, the ticket's name cut or not, the time shown or not).
            contentW: f.clientWidth - parseFloat(c.paddingLeft) - parseFloat(c.paddingRight),
            fromCut: (() => {
              const e = f.querySelector(".report-folded-from");
              return e ? e.scrollWidth > e.clientWidth + 1 : null;
            })(),
            fromTo: (() => {
              const e = f.querySelector(".report-folded-from");
              return e ? getComputedStyle(e).textOverflow : null;
            })(),
            timeShown: shown(f.querySelector(".report-folded-time")),
            cursor: c.cursor,
            // Round 2: pale, the butler's reason word and note, the report's key.
            op: Number(c.opacity),
            why: f.querySelector(".report-folded-why")
              ? norm(f.querySelector(".report-folded-why").textContent)
              : null,
            tip: f.getAttribute("title"),
            key: f.closest(".report-fold")?.getAttribute("data-report-key") ?? null,
            covered: covered(f),
            style: {
              bg: c.backgroundColor,
              color: c.color,
              border: `${c.borderTopWidth} ${c.borderTopStyle} ${c.borderTopColor}`,
            },
            text: norm(f.textContent),
          };
        })
      : [];
    // The scroller of the feed: #messages or the first ancestor that scrolls.
    let sc = msgs;
    while (sc && sc !== document.body) {
      const oy = getComputedStyle(sc).overflowY;
      if ((oy === "auto" || oy === "scroll") && sc.scrollHeight > sc.clientHeight + 1) {
        break;
      }
      sc = sc.parentElement;
    }
    if (!sc || sc === document.body) {
      sc = msgs;
    }
    const col = document.querySelector(".chat-area");
    const ta = document.getElementById("chat-textarea");
    const se = document.scrollingElement;
    const pres = msgs
      ? [...msgs.querySelectorAll("pre, code")]
          .filter((e) => /points/.test(e.className) || /^points\b/.test(e.textContent.trim()))
          .map((e) => `${e.tagName}.${e.className}`)
      : [];
    return {
      view: col?.classList.contains("mv")
        ? "mega"
        : col?.classList.contains("tv")
          ? "ticket"
          : null,
      active: (() => {
        try {
          return JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["tab:active"] ?? null;
        } catch {
          return null;
        }
      })(),
      ex: ex.map((e) => ({
        n: e.n,
        // Round 2: the opening row's badge and words, and the fold (its key) that holds each bubble, if any.
        badge: norm(e.openEl?.querySelector(".msg-agent-badge")?.textContent),
        openText: norm(e.openEl?.textContent),
        openFold: e.openEl?.closest(".report-fold")?.getAttribute("data-report-key") ?? null,
        answerFold: e.answerEl?.closest(".report-fold")?.getAttribute("data-report-key") ?? null,
        openShown: shown(e.openEl),
        answerShown: shown(e.answerEl),
        open: R(e.openEl),
        answer: R(e.answerEl),
        acts: actsInfo.filter((a) => a.owner === e.n),
        folded: folded.filter((f) => f.owner === e.n),
      })),
      acts: actsInfo,
      // Every report's key as the page writes it (an open report's .report-end, a folded one's .report-fold), in order.
      reportKeys: msgs
        ? [...msgs.querySelectorAll("[data-report-key]")]
            .filter((e) => !e.parentElement?.closest(".report-body"))
            .map((e) => ({
              key: e.getAttribute("data-report-key"),
              folded: e.classList.contains("report-fold"),
            }))
        : [],
      folded,
      foldedShown: folded.filter((f) => f.shown),
      colText: col ? col.innerText : "",
      pres,
      choices: msgs
        ? [...msgs.querySelectorAll(".choices")].map((c) => ({
            owner: ownerOf(c),
            cls: c.className,
            btns: [...c.querySelectorAll(".choice-btn")].map((b) => ({
              label: norm(b.childNodes[0]?.textContent ?? b.textContent),
              disabled: b.disabled,
            })),
          }))
        : [],
      scroller: sc
        ? {
            id: sc.id || sc.className,
            top: sc.scrollTop,
            sh: sc.scrollHeight,
            ch: sc.clientHeight,
            box: R(sc),
            sw: sc.scrollWidth,
            cw: sc.clientWidth,
          }
        : null,
      composer: ta
        ? {
            value: ta.value,
            focused: document.activeElement === ta,
            start: ta.selectionStart,
            end: ta.selectionEnd,
          }
        : null,
      doc: { sw: se.scrollWidth, cw: se.clientWidth },
      vw: innerWidth,
      vh: innerHeight,
    };
  }, spec);
/** The whole page as text (what shows, and every text node) and as markup (attributes too). */
const pageText = (page) =>
  page.evaluate(() => ({
    inner: document.body.innerText,
    text: document.body.textContent,
    html: document.documentElement.outerHTML,
  }));
/** The one exchange of a probe. */
const exIn = (s, n) => s.ex.find((e) => e.n === n);
/** Scrolls the feed so exchange `n`'s `part` (open | answer) top sits `offset` px under the scroller's top. */
async function scrollTo(page, spec, n, part, offset) {
  const s = await probe(page, spec);
  const e = exIn(s, n);
  const box = e?.[part];
  if (!box || !s.scroller) {
    return false;
  }
  const by = box.y - s.scroller.box.y - offset;
  await scrollBy(page, by);
  return true;
}
/** Taps (phone) or clicks (desktop) the centre of a box, after checking what is under it. */
async function hit(P, box, what) {
  const x = box.x + box.w / 2;
  const y = box.y + box.h / 2;
  const under = await P.page.evaluate(
    ({ x, y }) => {
      const e = document.elementFromPoint(x, y);
      return e ? `${e.tagName.toLowerCase()}.${[...e.classList].join(".")}` : "nothing";
    },
    { x, y },
  );
  if (P.phone) {
    await P.page.touchscreen.tap(x, y);
  } else {
    await P.page.mouse.click(x, y);
  }
  return under;
}
/** Scrolls the feed by `d` px, as a reader's wheel would. */
async function scrollBy(page, d) {
  await page.evaluate((d) => {
    const msgs = document.getElementById("messages");
    let sc = msgs;
    while (sc && sc !== document.body) {
      const oy = getComputedStyle(sc).overflowY;
      if ((oy === "auto" || oy === "scroll") && sc.scrollHeight > sc.clientHeight + 1) {
        break;
      }
      sc = sc.parentElement;
    }
    (sc && sc !== document.body ? sc : msgs).scrollTop += d;
  }, d);
  await page.waitForTimeout(400);
}
/** Brings exchange `n`'s `.report-acts` on screen (only if it is not) and taps its Read or Discuss button. */
async function tapAct(P, spec, n, which) {
  let s = await probe(P.page, spec);
  let a = exIn(s, n)?.acts.find((x) => x.shown);
  if (!a?.[which]) {
    throw new Error(`exchange ${n} has no ${which} button on ${P.name}`);
  }
  const pane = s.scroller.box;
  const off = (b) => b.y < pane.y + 4 || b.b > pane.b - 4;
  if (off(a[which].box)) {
    // The button 120 px over the pane's bottom.
    await scrollBy(P.page, a[which].box.b - (pane.b - 120));
    s = await probe(P.page, spec);
    a = exIn(s, n)?.acts.find((x) => x.shown);
  }
  const under = await hit(P, a[which].box, `${which} of ${n}`);
  const want = { read: "report-read", discuss: "report-discuss", full: "report-full" }[which];
  if (!under.split(".").includes(want)) {
    check(
      false,
      `the tap on ${which} of exchange ${n} (${P.name}) lands on its button`,
      `it landed on ${under}`,
    );
  }
  return { under, box: a[which].box };
}
/** Taps the folded line of exchange `n` (found by its owner, else by its title). */
async function tapFolded(P, spec, n) {
  const s = await probe(P.page, spec);
  const f =
    exIn(s, n)?.folded.find((x) => x.shown) ??
    s.foldedShown.find((x) =>
      x.title.includes(spec.find((e) => e.n === n)?.title ?? exOf(n)?.title ?? "\u0000"),
    );
  if (!f) {
    throw new Error(`exchange ${n} has no folded line on ${P.name}`);
  }
  if (f.box.y < s.scroller.box.y || f.box.b > s.scroller.box.b) {
    await P.page.evaluate(
      (t) => {
        [...document.querySelectorAll("#messages .report-folded")]
          .find((e) => e.textContent.includes(t))
          ?.scrollIntoView({ block: "center" });
      },
      f.title.slice(0, 20),
    );
    await P.page.waitForTimeout(400);
    return tapFolded(P, spec, n);
  }
  return hit(P, f.box, `folded ${n}`);
}
/** Is exchange `n` folded on this page: one shown folded line for it, its bubbles not shown. */
const isFolded = (s, n) => {
  const e = exIn(s, n);
  return !!e && e.folded.some((f) => f.shown) && !e.openShown && !e.answerShown;
};
const isOpen = (s, n) => {
  const e = exIn(s, n);
  return !!e && !e.folded.some((f) => f.shown) && e.answerShown;
};
async function ensurePanel(P, open) {
  const st = await P.page.evaluate(() => {
    const p = document.getElementById("pending-panel");
    return p && !p.hidden && p.getBoundingClientRect().height > 0 ? p.className : null;
  });
  if (st === null) {
    return;
  }
  const folded = st.split(/\s+/).includes("pd--folded");
  if (folded === open) {
    if (P.phone) {
      await P.page.tap("#pending-panel .pd-head");
    } else {
      await P.page.click("#pending-panel .pd-head");
    }
    await P.page.waitForTimeout(500);
  }
}
const composerOf = (page) =>
  page.evaluate(() => {
    const ta = document.getElementById("chat-textarea");
    return {
      value: ta.value,
      focused: document.activeElement === ta,
      start: ta.selectionStart,
      end: ta.selectionEnd,
    };
  });
async function clearComposer(P) {
  await P.page.fill("#chat-textarea", "");
  await P.page.evaluate(() => document.activeElement?.blur());
  await P.page.waitForTimeout(200);
}
const lead = (title) => `Regarding ${title}, I would like to discuss it further:`;
const numbered = (title, topics) =>
  [lead(title), ...topics.map((t, i) => `${i + 1}. ${t}: `)].join("\n");
const oneLine = (title) => `${lead(title)} `;
const caretAfterFirst = (value, topics) => {
  const at = value.indexOf(`\n1. ${topics[0]}: `);
  return at < 0 ? -1 : at + `\n1. ${topics[0]}: `.length;
};

/**
 * What lies on top of a control, without the phone's edge tabs' tap strips (.phone-rim-tab, a 44 px wide ::after
 * into the chat at 42 % and 58 % of the height): the owner's own handles, deliberate touch targets the whole feed
 * scrolls under, accepted as they are (page lane's answer, 2026-12-06). They are printed as known, never hidden.
 * Anything else that takes the hit (a painted control, or an invisible layer that still takes taps) counts.
 */
const KNOWN_COVER = /phone-rim-tab/;
const coverOf = (list, what) => {
  const known = list.filter((x) => KNOWN_COVER.test(x));
  if (known.length) {
    console.log(`  known (edge tab strip) over ${what}: ${known.join(" | ")}`);
  }
  return list.filter((x) => !KNOWN_COVER.test(x));
};

/** The checks buttons-only-on-reports and phone share. */
function checkReports(s, where) {
  for (const e of EX) {
    const x = exIn(s, e.n);
    const shownActs = x?.acts.filter((a) => a.shown) ?? [];
    // 2026-12-11 (round 4): every answered exchange gets the buttons, an answer to his own prompt too.
    if (e.report || e.answer) {
      const a = shownActs[0];
      check(
        shownActs.length === 1 &&
          a.read?.text === "Dismiss" &&
          a.discuss?.text === "Discuss" &&
          a.read.tag === "BUTTON" &&
          a.read.type === "button" &&
          a.read.data &&
          a.discuss.tag === "BUTTON" &&
          a.discuss.type === "button" &&
          a.discuss.data,
        `${where}: exchange ${e.n} shows one .report-acts with Dismiss and Discuss (the label of round 2)`,
        shownActs.length
          ? `${shownActs.length} acts; read ${JSON.stringify(a.read?.text)} discuss ${JSON.stringify(a.discuss?.text)}`
          : `none (answer shown=${x?.answerShown})`,
      );
      // At the answer's end: under its bubble's top, not above the answer.
      check(
        !!a && !!x.answer && a.box.y >= x.answer.y,
        `${where}: exchange ${e.n}'s buttons sit under its answer`,
        a && x.answer
          ? `answer ${r0(x.answer.y)}-${r0(x.answer.b)}, acts ${r0(a.box.y)}-${r0(a.box.b)}`
          : "missing",
      );
    } else {
      check(
        (x?.acts.length ?? 0) === 0,
        `${where}: exchange ${e.n} (no answer yet) shows no .report-acts`,
        `${x?.acts.length ?? "?"} acts`,
      );
    }
  }
  // Nothing on top of a button that is on screen (the feed's pane).
  const pane = s.scroller.box;
  const onScreen = (b) => b.y >= pane.y && b.b <= pane.b;
  const hidden = s.acts
    .filter((a) => a.shown)
    .flatMap((a) =>
      [
        ["Dismiss", a.read],
        ["Discuss", a.discuss],
      ]
        .map(([n, b]) => [n, b, b ? coverOf(b.covered, `${a.owner}/${n}`) : []])
        .filter(([, b, c]) => b && onScreen(b.box) && c.length > 0)
        .map(([n, , c]) => `${a.owner}/${n} under ${c.join(" ")}`),
    );
  check(
    hidden.length === 0,
    `${where}: nothing but the edge tabs' strips covers a Dismiss or Discuss button on screen`,
    hidden.join(" | ") ||
      `${s.acts.filter((a) => a.shown && onScreen(a.read.box)).length} acts on screen, clear`,
  );
  const visible = POINTS_TEXT.filter((t) => s.colText.includes(t));
  check(
    visible.length === 0 && s.pres.length === 0,
    `${where}: no points block text is visible anywhere in the chat column`,
    visible.length || s.pres.length
      ? `seen: ${JSON.stringify(visible)} ${s.pres.join(" ")}`
      : "none of its 8 strings",
  );
  const ch = s.choices.filter((c) => c.owner === 5);
  check(
    ch.length === 1 &&
      ch[0].cls.split(/\s+/).includes("choices--live") &&
      ch[0].btns.length === 2 &&
      ch[0].btns.every((b) => !b.disabled),
    `${where}: exchange 5's choices block is drawn and live`,
    JSON.stringify(ch),
  );
  check(
    s.folded.length === 0,
    `${where}: nothing is folded yet`,
    `${s.folded.length} folded lines`,
  );
}

/** The checks read-folds and phone share: the fold of exchange 3 and how the feed moved. */
function checkFold(before, after, where, phone) {
  const e3 = exIn(after, 3);
  const f = e3?.folded.filter((x) => x.shown) ?? [];
  check(
    f.length === 1 && after.foldedShown.length === 1,
    `${where}: exchange 3 is one .report-folded line, the only one`,
    `${f.length} for it, ${after.foldedShown.length} shown in all`,
  );
  check(
    !e3?.openShown && !e3?.answerShown && e3.acts.every((a) => !a.shown),
    `${where}: its agent row, its answer and its buttons are gone from view`,
    `open=${e3?.openShown} answer=${e3?.answerShown}`,
  );
  const F = f[0];
  if (!F) {
    return null;
  }
  check(
    F.tag === "BUTTON" && F.type === "button" && F.dataOpen && F.expanded === "false",
    `${where}: the folded line is button[type=button][data-report-open][aria-expanded=false]`,
    `${F.tag} ${F.type} open=${F.dataOpen} expanded=${F.expanded}`,
  );
  check(
    F.box.h <= 40.5,
    `${where}: the folded line is 40 px high or less`,
    `${r0(F.box.h * 10) / 10} px`,
  );
  check(F.title === T3, `${where}: its title is the points block's title`, JSON.stringify(F.title));
  check(
    /the price table/.test(F.from),
    `${where}: it names where it came from (the price table)`,
    JSON.stringify(F.from),
  );
  // Round 3 changed this on the phone: at 480 px or less the time is not shown (the gist gets the room).
  if (phone) {
    check(
      !F.timeShown,
      `${where}: at 412 px it shows no time (round 3)`,
      `time shown=${F.timeShown} ${JSON.stringify(F.time)}`,
    );
  } else {
    check(/\b\d{1,2}[:.]\d{2}\b/.test(F.time), `${where}: it shows a time`, JSON.stringify(F.time));
  }
  check(
    coverOf(F.covered, "the folded line").length === 0,
    `${where}: nothing but the edge tabs' strips covers the folded line`,
    F.covered.filter((x) => !KNOWN_COVER.test(x)).join(" ") ||
      "clear (the edge tabs' strips exempt)",
  );
  const [pt, pf, pm] = F.parts;
  const inside = (p) =>
    !!p &&
    p.x >= F.box.x - 0.5 &&
    p.r <= F.box.r + 0.5 &&
    p.y >= F.box.y - 0.5 &&
    p.b <= F.box.b + 0.5;
  const apart = (a, b) =>
    !!a && !!b && (a.r <= b.x + 0.5 || b.r <= a.x + 0.5 || a.b <= b.y + 0.5 || b.b <= a.y + 0.5);
  const parts = phone ? [pt, pf] : [pt, pf, pm];
  check(
    parts.every(inside) && apart(pt, pf) && (phone || (apart(pt, pm) && apart(pf, pm))),
    `${where}: title, from${phone ? "" : " and time"} sit inside the line without overlapping`,
    [pt, pf, pm].map((p) => (p ? `${r0(p.x)}-${r0(p.r)}` : "none")).join(" | "),
  );
  check(
    F.titleStyle?.ws === "nowrap" &&
      F.titleStyle?.to === "ellipsis" &&
      F.titleBox.h <= F.titleStyle.fs * 1.6 + 1,
    `${where}: the title is one line, cut with an ellipsis if it is too long`,
    `${JSON.stringify(F.titleStyle)} h=${r0(F.titleBox?.h)} cut=${F.titleCut}`,
  );
  if (phone) {
    // Round 1 asserted the long title was cut here; with the time gone (round 3) it may now fit. What holds now:
    // the title has at least 60 % of the line.
    check(
      pt.w / F.contentW >= 0.595,
      `${where}: at 412 px the title has at least 60 % of the line (round 3; round 1 asserted a cut)`,
      `title ${r0(pt.w)} of ${r0(F.contentW)} px, cut=${F.titleCut}`,
    );
  }
  // The feed did not jump (the brief: "the next exchange's top moved up by the folded height only, the viewport's
  // anchor stayed"): what follows the report stays where he was looking, moved up by no more than the folded line's
  // height, the folded line right above it and on screen. What sat above the report may shift: it was off his eye.
  const b2 = exIn(before, 2)?.answer;
  const a2 = exIn(after, 2)?.answer;
  const b3 = exIn(before, 3)?.open;
  const b4 = exIn(before, 4)?.open;
  const a4 = exIn(after, 4)?.open;
  const pane = after.scroller.box;
  const up = b4 && a4 ? b4.y - a4.y : null;
  check(
    up !== null && up >= -2 && up <= F.box.h + 2,
    `${where}: the feed did not jump: exchange 4 moved up by the folded line's height or less`,
    `ex4 ${r0(b4?.y)} → ${r0(a4?.y)} (up ${r0(up)}, the line is ${r0(F.box.h)} px); exchange 3 was ${r0(b4?.y - b3?.y)} px; ex2 ${r0(b2?.y)} → ${r0(a2?.y)}; scrollTop ${r0(before.scroller.top)} → ${r0(after.scroller.top)}`,
  );
  check(
    !!a4 &&
      a4.y >= F.box.b - 0.5 &&
      a4.y - F.box.b <= 40 &&
      F.box.y >= pane.y - 0.5 &&
      F.box.b <= pane.b + 0.5,
    `${where}: the folded line sits on screen, right above exchange 4`,
    `line ${r0(F.box.y)}-${r0(F.box.b)}, pane ${r0(pane.y)}-${r0(pane.b)}, gap under it ${r0(a4?.y - F.box.b)} px`,
  );
  return F;
}

/** Area one's mega-chat on screen (a page may open on another area when an earlier step failed half way). */
async function toArea1(X) {
  const on = await X.page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["tab:active"] ?? null;
    } catch {
      return null;
    }
  });
  if (on !== "tab-a1root") {
    await X.page.evaluate(() =>
      document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')?.click(),
    );
    await X.page.waitForTimeout(1200);
  }
  await waitFeed(X.page, FEED1, `${X.name}: Area one`);
}
/** The scene before a fold: exchange 3's Read button on screen without a scroll at the tap. */
async function readyToFold(P) {
  let s = await probe(P.page, FEED1);
  const rb = exIn(s, 3).acts.find((a) => a.shown)?.read?.box;
  if (rb && rb.b > s.scroller.box.b - 8) {
    await scrollBy(P.page, rb.b - (s.scroller.box.b - 40));
    s = await probe(P.page, FEED1);
  }
  return s;
}

// ══ the steps ══
let A = null; // the first desktop page
let B = null; // the second desktop context
let P = null; // the phone
const keys = {}; // exchange n → its message key, learned from _read.json
let secondSaw = null;

// ── buttons-only-on-reports ──
await step("buttons-only-on-reports", async () => {
  A = await openPage("desktop", DESKTOP);
  await waitFeed(A.page, FEED1, "desktop");
  await ensurePanel(A, false);
  const s = await probe(A.page, FEED1);
  check(
    s.view === "mega" && s.active === "tab-a1root",
    "Area one's mega-chat is on screen",
    `view=${s.view} active=${s.active}`,
  );
  checkReports(s, "desktop");
  await scrollTo(A.page, FEED1, 2, "open", 10);
  await A.page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "report-desktop-open.png") });
  // A ticket's chat: no buttons, though one of its exchanges was opened by an agent.
  await A.page.evaluate(() =>
    document.querySelector('#tickets-rail [data-tk-tab="tab-a1parts"]')?.click(),
  );
  const t = await until(async () => {
    const x = await probe(A.page, [
      { n: 1, open: "The butler asks which bolts", answer: "The washers in two sizes" },
    ]);
    return x.view === "ticket" && x.ex[0].answerShown ? x : null;
  }, 6000);
  const tv =
    t.v ??
    (await probe(A.page, [
      { n: 1, open: "The butler asks which bolts", answer: "The washers in two sizes" },
    ]));
  check(
    tv.view === "ticket" && tv.ex[0].answerShown && tv.acts.length === 0,
    "a ticket's chat on screen (with an agent-opened exchange): no .report-acts anywhere",
    `view=${tv.view} active=${tv.active} answer shown=${tv.ex[0].answerShown} acts=${tv.acts.length}`,
  );
  await A.page.evaluate(() => document.querySelector("#chat-head-path .chat-head-back")?.click());
  await waitFeed(A.page, FEED1, "back to the root");
  const back = await probe(A.page, FEED1);
  check(
    back.view === "mega" && back.acts.filter((a) => a.shown).length === 5,
    "back in the mega-chat: the five answers (four reports and his own prompt's, round 4) have their buttons again",
    `view=${back.view} acts=${back.acts.length}`,
  );
});

// ── read-folds ──
await step("read-folds", async () => {
  // The second page is open BEFORE the tap: the fold must reach it by the event.
  B = await openPage("second", DESKTOP);
  await waitFeed(B.page, FEED1, "second");
  await ensurePanel(A, false);
  // Reading mode: exchange 3 near the pane's top, the rest under it.
  await scrollTo(A.page, FEED1, 3, "open", 60);
  const before = await readyToFold(A);
  const room = before.scroller.sh - before.scroller.top - before.scroller.ch;
  const e3h = exIn(before, 4).open.y - exIn(before, 3).open.y;
  check(
    room >= e3h,
    "(the scene) the feed has more below the pane than exchange 3 is tall, so a fold need not move the scroll",
    `room ${r0(room)} px, exchange 3 ${r0(e3h)} px, scrollTop ${r0(before.scroller.top)}`,
  );
  const n0 = readPosts.length;
  const under = await hit(A, exIn(before, 3).acts.find((a) => a.shown).read.box, "read 3");
  console.log(`  the tap landed on ${under}`);
  // The second page, polled from the tap.
  const seen = until(async () => isFolded(await probe(B.page, FEED1), 3), 3000, 50);
  await A.page.waitForTimeout(700);
  const after = await probe(A.page, FEED1);
  secondSaw = await seen;
  checkFold(before, after, "desktop", false);
  check(
    readPosts.length - n0 === 1,
    "one POST /api/pending/read for the tap",
    `${readPosts.length - n0}`,
  );
  await A.page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "report-desktop-folded.png") });
});

// ── read-travels ──
await step("read-travels", async () => {
  check(
    secondSaw?.v === true,
    "a second browser context on the same mega view shows exchange 3 folded within 3 s",
    `${secondSaw?.ms} ms after the tap`,
  );
  const m = marksOf(ROOT1);
  const f = readFile();
  check(
    Object.keys(m).length === 1 && Object.keys(f?.read ?? {}).length === 1 && f?.v === 1,
    "_read.json holds one mark, for the root's key",
    JSON.stringify(f),
  );
  keys[3] = Object.keys(m)[0];
  check(
    /^[A-Za-z0-9:._-]{1,96}$/.test(keys[3] ?? ""),
    "the message key has the contract's shape",
    JSON.stringify(keys[3]),
  );
  await A.page.reload({ waitUntil: "domcontentloaded" });
  await A.page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
  await waitFeed(
    A.page,
    FEED1.filter((e) => e.n !== 3),
    "the reload",
  );
  const r = await until(async () => isFolded(await probe(A.page, FEED1), 3), 5000);
  const s = await probe(A.page, FEED1);
  check(
    r.v === true && s.foldedShown.length === 1 && s.foldedShown[0].title === T3,
    "the first page, reloaded: exchange 3 is still folded",
    `${s.foldedShown.map((x) => x.title).join(" | ") || "nothing folded"}`,
  );
  // Open it again from the SECOND page.
  const under = await tapFolded(B, FEED1, 3);
  const t0 = Date.now();
  console.log(`  the tap on the second page landed on ${under}`);
  const [onB, onA] = await Promise.all([
    until(async () => isOpen(await probe(B.page, FEED1), 3), 3000, 50),
    until(async () => isOpen(await probe(A.page, FEED1), 3), 3000, 50),
  ]);
  check(onB.v === true, "a tap on the folded line opens it on the second page", `${onB.ms} ms`);
  check(onA.v === true, "and on the first page, within 3 s", `${Date.now() - t0} ms`);
  const sb = await probe(B.page, FEED1);
  check(
    exIn(sb, 3).acts.some((a) => a.shown) && sb.folded.length === 0,
    "opened: its buttons are back and no folded line is left",
    `acts ${exIn(sb, 3).acts.length}, folded ${sb.folded.length}`,
  );
  const gone = await until(() => Object.keys(marksOf(ROOT1)).length === 0, 3000);
  check(gone.v === true, "the mark is removed from _read.json", JSON.stringify(readFile()));
  await B.ctx.close();
  B = null;
});

// ── phone ──
await step("phone", async () => {
  P = await openPage("phone", PHONE);
  await waitFeed(P.page, FEED1, "phone");
  check(
    await P.page.evaluate(() => document.body.classList.contains("phone")),
    "phone mode at 412 px",
  );
  await ensurePanel(P, false);
  const s = await probe(P.page, FEED1);
  checkReports(s, "phone");
  const small = s.acts
    .filter((a) => a.shown)
    .flatMap((a) => [
      [`${a.owner}/Dismiss`, a.read?.box.h ?? 0],
      [`${a.owner}/Discuss`, a.discuss?.box.h ?? 0],
    ]);
  check(
    small.length === 10 && small.every(([, h]) => h >= 40), // five answers since round 4
    "both buttons of every report are at least 40 px high",
    small.map(([n, h]) => `${n}:${r0(h)}`).join(" "),
  );
  const clash = s.acts.filter(
    (a) =>
      a.shown &&
      (a.read.box.x < -0.5 ||
        a.discuss.box.r > s.vw + 0.5 ||
        !(
          a.read.box.r <= a.discuss.box.x + 0.5 ||
          a.discuss.box.r <= a.read.box.x + 0.5 ||
          a.read.box.b <= a.discuss.box.y + 0.5
        )),
  );
  check(
    clash.length === 0,
    "Dismiss and Discuss on screen, side by side, not overlapping",
    clash.map((a) => a.owner).join(",") || "all clear",
  );
  check(
    s.doc.sw <= s.doc.cw && s.scroller.sw <= s.scroller.cw,
    "no sideways scroll (the page, the feed)",
    `doc ${s.doc.sw}/${s.doc.cw}, feed ${s.scroller.sw}/${s.scroller.cw}`,
  );
  await scrollTo(P.page, FEED1, 3, "open", 30);
  await P.page.screenshot({ path: join(OUT, "report-phone-open.png") });
  {
    const at = await probe(P.page, FEED1);
    const pane = at.scroller.box;
    const hidden = at.acts
      .filter((a) => a.shown && a.read.box.y >= pane.y && a.read.box.b <= pane.b)
      .flatMap((a) =>
        [
          ["Dismiss", a.read],
          ["Discuss", a.discuss],
        ]
          .map(([n, b]) => [n, coverOf(b.covered, `${a.owner}/${n}`)])
          .filter(([, c]) => c.length > 0)
          .map(([n, c]) => `${a.owner}/${n} under ${c.join(" ")}`),
      );
    check(
      hidden.length === 0,
      "in the picture's scene (exchange 3 at the top): nothing but the edge tabs' strips covers a Dismiss or Discuss button",
      hidden.join(" | ") || "clear",
    );
  }
  await scrollTo(P.page, FEED1, 3, "open", 60);
  const before2 = await readyToFold(P);
  const room = before2.scroller.sh - before2.scroller.top - before2.scroller.ch;
  const e3h = exIn(before2, 4).open.y - exIn(before2, 3).open.y;
  check(
    room >= e3h,
    "(the scene) more feed below the pane than exchange 3 is tall",
    `room ${r0(room)}, exchange 3 ${r0(e3h)}`,
  );
  const under = await hit(P, exIn(before2, 3).acts[0].read.box, "read 3");
  console.log(`  the tap landed on ${under}`);
  await P.page.waitForTimeout(700);
  const after = await probe(P.page, FEED1);
  checkFold(before2, after, "phone", true);
  check(
    after.doc.sw <= after.doc.cw && after.scroller.sw <= after.scroller.cw,
    "folded: still no sideways scroll",
    `doc ${after.doc.sw}/${after.doc.cw}`,
  );
  await P.page.screenshot({ path: join(OUT, "report-phone-folded.png") });
  keys.phone3 = Object.keys(marksOf(ROOT1))[0] ?? null;
  check(
    keys.phone3 === keys[3],
    "the phone's mark for exchange 3 has the same key as the desktop's",
    `${keys.phone3} vs ${keys[3]}`,
  );
  await tapFolded(P, FEED1, 3);
  const op = await until(async () => isOpen(await probe(P.page, FEED1), 3), 3000);
  check(
    op.v === true && Object.keys(marksOf(ROOT1)).length === 0,
    "a tap on the folded line opens it again, the mark removed",
    `${op.ms} ms`,
  );
});

// ── discuss-three-points ──
await step("discuss-three-points", async () => {
  await clearComposer(P);
  await P.page.tap("#chat-textarea");
  await P.page.keyboard.type("half a draft");
  await P.page.waitForTimeout(300);
  check(
    (await P.page.inputValue("#chat-textarea")) === "half a draft",
    "the phone's composer holds the draft",
  );
  // The third topic's item, answered through the panel first.
  await ensurePanel(P, true);
  await P.page.evaluate(
    (id) =>
      document
        .querySelector(`#pending-panel .pd-item[data-pending-id="${id}"]`)
        ?.scrollIntoView({ block: "center" }),
    I_SIZE.id,
  );
  await P.page.tap(
    `#pending-panel .pd-item[data-pending-id="${I_SIZE.id}"] .pd-opt[data-pending-option="1"]`,
  );
  const settled = await until(
    () => readAreaFile("area-one")?.items?.find((i) => i.id === I_SIZE.id)?.state === "answered",
    3000,
  );
  check(
    settled.v === true,
    "the third topic's item is answered through the panel (the store says answered)",
    `${settled.ms} ms`,
  );
  await until(
    () =>
      P.page.evaluate(
        (id) => !document.querySelector(`#pending-panel .pd-item[data-pending-id="${id}"]`),
        I_SIZE.id,
      ),
    3000,
  );
  await P.page.waitForTimeout(800);
  await ensurePanel(P, false);
  if ((await P.page.inputValue("#chat-textarea")) !== "half a draft") {
    console.log(
      `  (the panel's tap left the composer at ${JSON.stringify(await P.page.inputValue("#chat-textarea"))}; typed the draft again)`,
    );
    await P.page.fill("#chat-textarea", "half a draft");
  }
  await P.page.evaluate(() => document.activeElement?.blur());
  const n0 = sends.length;
  await tapAct(P, FEED1, 3, "discuss");
  await P.page.waitForTimeout(600);
  const c = await composerOf(P.page);
  const want = `half a draft\n\n${numbered(T3, [P3[0], P3[1]])}`;
  check(
    c.value === want,
    "the composer holds the draft, an empty line, the lead line, then the two topics still open",
    JSON.stringify(c.value),
  );
  check(!c.value.includes(P3[2]), "the settled topic is absent");
  const caret = caretAfterFirst(c.value, [P3[0]]);
  check(
    c.start === caret && c.end === caret,
    "the caret sits after the first topic's colon and space",
    `caret ${c.start}-${c.end}, want ${caret}`,
  );
  check(c.focused, "the composer has the focus");
  await P.page.waitForTimeout(800);
  check(sends.length === n0, "NO chat.send happened", `${sends.length - n0} sends`);
  // All items open again (the answered one put back in the store), then a fresh reload.
  const file = readAreaFile("area-one");
  const items = (file?.items ?? []).map((i) => {
    if (i.id !== I_SIZE.id) {
      return i;
    }
    const { answer, ...rest } = i;
    void answer;
    return { ...rest, state: "open" };
  });
  writeFileSync(areaFile("area-one"), JSON.stringify({ ...file, items }));
  for (const X of [P, A]) {
    await X.page.reload({ waitUntil: "domcontentloaded" });
    await X.page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
    await waitFeed(X.page, FEED1, `${X.name} reload`);
    const open = await until(
      () =>
        X.page.evaluate(
          (id) => !!document.querySelector(`#pending-panel .pd-item[data-pending-id="${id}"]`),
          I_SIZE.id,
        ),
      4000,
    );
    check(
      open.v === true,
      `${X.name}: after the reload the third topic's item is open again in the panel`,
      `${open.ms} ms`,
    );
    await ensurePanel(X, false);
    await clearComposer(X);
    const m0 = sends.length;
    await tapAct(X, FEED1, 3, "discuss");
    await X.page.waitForTimeout(600);
    const v = await composerOf(X.page);
    const all = numbered(T3, P3);
    check(
      v.value === all,
      `${X.name}: with all items open, Discuss types the lead line and all three topics`,
      JSON.stringify(v.value),
    );
    const cr = caretAfterFirst(v.value, P3);
    check(
      v.focused && v.start === cr && v.end === cr,
      `${X.name}: the focus, the caret after the first topic`,
      `focused=${v.focused} caret ${v.start}-${v.end}, want ${cr}`,
    );
    check(sends.length === m0, `${X.name}: nothing sent`, `${sends.length - m0}`);
    await X.page.waitForTimeout(300);
    if (X.phone) {
      await X.page.screenshot({ path: join(OUT, "report-phone-discuss.png") });
    } else {
      await X.page
        .locator(".chat-area")
        .first()
        .screenshot({ path: join(OUT, "report-desktop-discuss.png") });
    }
    await clearComposer(X);
  }
});

// ── discuss-fallbacks ──
await step("discuss-fallbacks", async () => {
  const cases = [
    {
      n: 2,
      want: numbered("Bolts", ["Bolts", "Washers", "Delivery"]),
      caret: "first",
      topics: ["Bolts"],
      what: "exchange 2 (headings): one numbered line per heading",
    },
    {
      n: 4,
      want: null,
      caret: "end",
      what: "exchange 4 (no headings, no block): the one-line form",
    },
    {
      n: 5,
      want: oneLine(T5),
      caret: "end",
      what: "exchange 5 (a block with one topic): the one-line form",
    },
  ];
  for (const cs of cases) {
    await clearComposer(A);
    const n0 = sends.length;
    await tapAct(A, FEED1, cs.n, "discuss");
    await A.page.waitForTimeout(500);
    const c = await composerOf(A.page);
    if (cs.want) {
      check(c.value === cs.want, cs.what, JSON.stringify(c.value));
    } else {
      const m = /^Regarding (.+), I would like to discuss it further: $/.exec(c.value);
      check(
        !!m &&
          !m[1].includes("\n") &&
          m[1].startsWith("The nightly backup is complete") &&
          !/Atlas|\*\*/.test(m[1]),
        `${cs.what}, titled by its first line without the speaker mark`,
        JSON.stringify(c.value),
      );
    }
    const caret = cs.caret === "end" ? c.value.length : caretAfterFirst(c.value, cs.topics);
    check(
      c.focused && c.start === caret && c.end === caret,
      `exchange ${cs.n}: the focus, the caret ${cs.caret === "end" ? "at the end" : "after the first topic"}`,
      `focused=${c.focused} caret ${c.start}-${c.end}, want ${caret}`,
    );
    check(sends.length === n0, `exchange ${cs.n}: nothing sent`, `${sends.length - n0}`);
  }
  await clearComposer(A);
});

// ── command-in-points ──
await step("command-in-points", async () => {
  await A.page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-two"]')?.click(),
  );
  await waitFeed(A.page, FEED2, "Area two");
  await A.page.waitForTimeout(600);
  const s = await probe(A.page, FEED2);
  check(
    s.view === "mega" && s.active === "tab-a2root" && exIn(s, 1).acts.some((a) => a.shown),
    "Area two's mega-chat: its report has the buttons",
    `view=${s.view} active=${s.active}`,
  );
  check(!/JEV-AB12CD|\/elevated/.test(s.colText), "its points block shows nothing on the page");
  await clearComposer(A);
  const n0 = sends.length;
  await tapAct(A, FEED2, 1, "discuss");
  await A.page.waitForTimeout(500);
  const c = await composerOf(A.page);
  check(
    c.value === numbered("this answer", CMD_TOPICS),
    'Discuss types neither command: the title is "this answer", the command topic is absent',
    JSON.stringify(c.value),
  );
  check(!/JEV-AB12CD|\/elevated|allow /i.test(c.value), "the composer holds no command text");
  check(sends.length === n0, "nothing sent", `${sends.length - n0}`);
  await clearComposer(A);
  await A.page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')?.click(),
  );
  await waitFeed(A.page, FEED1, "Area one again");
});

// ── unread ──
// What a Read mark does to the counts is the page lane's to say (its .lane-report.md); the asserts below follow it.
await step("unread", async () => {
  // Learn the keys of exchanges 4 and 5 the way the page makes them: a Read tap each, then open again.
  for (const n of [4, 5]) {
    const had = new Set(Object.keys(marksOf(ROOT1)));
    await tapAct(A, FEED1, n, "read");
    const got = await until(() => Object.keys(marksOf(ROOT1)).find((x) => !had.has(x)), 3000);
    keys[n] = got.v ?? null;
    check(!!keys[n], `exchange ${n}'s key learned from its Read tap`, JSON.stringify(keys[n]));
    await A.page.waitForTimeout(500);
    await tapFolded(A, FEED1, n);
    await until(() => Object.keys(marksOf(ROOT1)).length === 0, 3000);
  }
  // Close every page: the desk below is the one the next pages load.
  for (const X of [A, P]) {
    await X?.ctx.close();
  }
  A = null;
  P = null;
  await sleep(500);
  // Area two on screen; the root of Area one last seen between exchanges 3 and 4: two reports (4, 5) unread.
  const seen = { ...seenAll(), [ROOT1]: { s: ago(25) } };
  desk = {
    ...desk,
    choices: { ...desk.choices, "tab:active": "tab-a2root", "tab:seen": JSON.stringify(seen) },
  };
  writeFileSync(DESK_FILE, JSON.stringify(desk));
  let D = null;
  let Q = null;
  try {
    await unreadScene((d, q) => {
      D = d;
      Q = q;
    });
  } finally {
    for (const n of [4, 5]) {
      if (keys[n]) {
        store.setRead(PDIR, ROOT1, keys[n], false, Date.now());
      }
    }
    await D?.ctx.close();
    await Q?.ctx.close();
    desk = {
      ...desk,
      choices: {
        ...desk.choices,
        "tab:active": "tab-a1root",
        "tab:seen": JSON.stringify(seenAll()),
      },
    };
    writeFileSync(DESK_FILE, JSON.stringify(desk));
  }
});
async function unreadScene(keep) {
  const D = await openPage("unread-desktop", DESKTOP);
  const Q = await openPage("unread-phone", PHONE);
  keep(D, Q);
  await waitFeed(D.page, FEED2, "unread desktop");
  const areaTab = (page) =>
    page.evaluate(() => {
      const t = document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]');
      const pill = t?.querySelector(".area-pill--review");
      return t
        ? {
            review: pill ? Number(pill.querySelector(".area-n")?.textContent ?? NaN) : 0,
            line: t.querySelector(".area-l2")?.textContent.trim(),
          }
        : null;
    });
  const phoneSum = async (page) => {
    const open = await page.evaluate(
      () =>
        !!document.querySelector("#phone-sheet [data-phone-sum='area-one']") ||
        document.querySelector("#phone-sheet")?.getBoundingClientRect().height > 0,
    );
    if (!open) {
      await page.tap("#phone-chat-btn");
      await page.waitForTimeout(600);
    }
    if (
      !(await page.evaluate(
        () => !!document.querySelector('#phone-sheet [data-phone-sum="area-one"]'),
      ))
    ) {
      await page.tap('#phone-sheet [data-phone-fold="area-one"]').catch(() => {});
      await page.waitForTimeout(500);
    }
    return page.evaluate(() => {
      const el = document.querySelector('#phone-sheet [data-phone-sum="area-one"]');
      const root = document.querySelector('#phone-sheet [data-phone-tab="tab-a1root"]');
      return {
        text: el?.textContent.replace(/\s+/g, " ").trim() ?? null,
        fresh: Number(el?.querySelector(".phone-sum-new b")?.textContent ?? 0),
        rootUnread:
          !!root &&
          (root.classList.contains("phone-unread") || !!root.querySelector(".phone-unread-dot")),
      };
    });
  };
  const d0 = await areaTab(D.page);
  const q0 = await phoneSum(Q.page);
  console.log(`  before: area tab ${JSON.stringify(d0)}; phone ${JSON.stringify(q0)}`);
  check(
    d0?.review === 1,
    "(the scene) Area one's tab counts its root as unread: two reports since he last looked",
    JSON.stringify(d0),
  );
  check(
    q0.rootUnread === true,
    "(the scene) the phone's sheet marks Area one's root unread",
    JSON.stringify(q0),
  );
  await D.page
    .locator("#tab-bar-scroll")
    .first()
    .screenshot({ path: join(OUT, "report-unread-before.png") });
  // Exchange 4 marked Read (from outside the pages, as another device would): one report still unread.
  const r4 = store.setRead(PDIR, ROOT1, keys[4], true, Date.now());
  check(r4?.ok === true, "setRead marks exchange 4", JSON.stringify(r4));
  await sleep(2500);
  const d1 = await areaTab(D.page);
  const q1 = await phoneSum(Q.page);
  check(
    d1?.review === 1 && q1.rootUnread === true,
    "one of the two reports read: Area one still counts as unread",
    `${JSON.stringify(d1)} ${JSON.stringify(q1)}`,
  );
  // Exchange 5 too: every report after the stamp is read.
  const r5 = store.setRead(PDIR, ROOT1, keys[5], true, Date.now());
  check(r5?.ok === true, "setRead marks exchange 5", JSON.stringify(r5));
  const live = await until(async () => (await areaTab(D.page))?.review === 0, 4000);
  const d2 = await areaTab(D.page);
  check(
    live.v === true,
    "every report since he last looked is read: Area one's tab no longer counts it, live",
    `${JSON.stringify(d2)} after ${live.ms} ms`,
  );
  const q2 = await until(async () => {
    const x = await phoneSum(Q.page);
    return x.rootUnread ? null : x;
  }, 4000);
  check(
    !!q2.v,
    "and the phone's sheet no longer marks the root unread",
    JSON.stringify(q2.v ?? (await phoneSum(Q.page))),
  );
  console.log(`  after: area tab ${JSON.stringify(d2)}; phone ${JSON.stringify(q2.v)}`);
  // The folded area's summary line under the root counts its TICKETS (new = unread tickets): the root's marks leave it.
  const q3 = await phoneSum(Q.page);
  check(
    q3.fresh === q0.fresh && q3.text === q0.text,
    "the phone's fold summary (the tickets' counts) is the same as before the marks",
    `${JSON.stringify(q0.text)} → ${JSON.stringify(q3.text)}`,
  );
  await D.page
    .locator("#tab-bar-scroll")
    .first()
    .screenshot({ path: join(OUT, "report-unread-after.png") });
  await D.page.reload({ waitUntil: "domcontentloaded" });
  await D.page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
  await D.page.waitForTimeout(3000);
  check(
    (await areaTab(D.page))?.review === 0,
    "after a reload: still not counted",
    JSON.stringify(await areaTab(D.page)),
  );
}

// ── streaming ──
await step("streaming", async () => {
  const S = await openPage("stream", DESKTOP);
  await toArea1(S);
  await ensurePanel(S, false);
  const OPEN6 = "The ticket the price table woke again";
  HIST.get(ROOT1).push(row("user", `⟦AGENT:🎫 the price table⟧ ${OPEN6}.`, Date.now() - 3000));
  await S.page.reload({ waitUntil: "domcontentloaded" });
  await S.page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
  const FEED6 = [...FEED1, { n: 6, open: OPEN6, answer: "The labels are printed and checked" }];
  await until(
    () =>
      S.page.evaluate(
        (w) =>
          [...document.querySelectorAll("#messages .msg")].some((m) => m.textContent.includes(w)),
        OPEN6,
      ),
    10_000,
  );
  await S.page.waitForTimeout(800);
  const RUN = "stream-run-6";
  const head =
    "**Atlas:** The labels are printed and checked; two things are left.\n\n- Where to hang them.\n- When.\n\n";
  const openFence = `${head}\`\`\`points\nLabels printed and checked\nWhere to hang the first`;
  const closedFence = `${head}\`\`\`points\nLabels printed and checked\nWhere to hang the first labels\nWhen to hang them\n\`\`\``;
  const delta = (text) =>
    broadcast("chat", {
      runId: RUN,
      sessionKey: ROOT1,
      state: "delta",
      message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() },
    });
  delta(head);
  await S.page.waitForTimeout(600);
  delta(openFence);
  await S.page.waitForTimeout(1200);
  const s1 = await probe(S.page, FEED6);
  const e6 = exIn(s1, 6);
  check(e6.answerShown, "the streaming answer is drawn", `answer shown=${e6.answerShown}`);
  check(e6.acts.length === 0, "while it streams: no .report-acts on it", `${e6.acts.length}`);
  check(
    !/Labels printed and checked|Where to hang the first/.test(s1.colText) && s1.pres.length === 0,
    "an open points fence shows nothing while it streams",
    s1.pres.join(" ") ||
      (s1.colText.match(/Labels printed[^\n]*|Where to hang the first[^\n]*/)?.[0] ?? "nothing"),
  );
  await scrollBy(S.page, 100_000);
  await S.page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "report-stream-open.png") });
  delta(closedFence);
  await S.page.waitForTimeout(800);
  const s2 = await probe(S.page, FEED6);
  check(
    exIn(s2, 6).acts.length === 0,
    "the fence closed but the run not ended: still no buttons",
    `${exIn(s2, 6).acts.length}`,
  );
  const final = {
    role: "assistant",
    content: [{ type: "text", text: closedFence }],
    timestamp: Date.now(),
    __openclaw: { id: "stream-final-6" },
  };
  HIST.get(ROOT1).push(final);
  broadcast("chat", { runId: RUN, sessionKey: ROOT1, state: "final", message: final });
  const done = await until(
    async () => exIn(await probe(S.page, FEED6), 6).acts.some((a) => a.shown),
    5000,
  );
  check(done.v === true, "when it completes, its buttons appear", `${done.ms} ms`);
  const s3 = await probe(S.page, FEED6);
  check(
    !/Labels printed and checked|Where to hang the first|When to hang them/.test(s3.colText),
    "the closed points block shows nothing either",
  );
  await scrollBy(S.page, 100_000);
  await S.page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "report-stream-done.png") });
  await S.ctx.close();
  // Back to five exchanges for the looks.
  HIST.set(
    ROOT1,
    EX.flatMap((e) => e.rows),
  );
});

// ── looks ──
await step("looks", async () => {
  for (const theme of ["night", "linen"]) {
    const L = await openPage(theme, DESKTOP, theme);
    await toArea1(L);
    await ensurePanel(L, false);
    const themed = await L.page.evaluate(() => document.body.classList.contains("look-themed"));
    check(themed, `${theme}: the look is on`, `look-themed=${themed}`);
    await tapAct(L, FEED1, 2, "read");
    await until(async () => isFolded(await probe(L.page, FEED1), 2), 3000);
    await scrollTo(L.page, FEED1, 1, "answer", 20);
    const s = await probe(L.page, FEED1);
    check(
      isFolded(s, 2) && exIn(s, 3).acts.some((a) => a.shown),
      `${theme}: one report folded (exchange 2), the next open with its buttons`,
      `folded: ${s.foldedShown.map((f) => f.title).join(", ")}`,
    );
    console.log(
      `  ${theme}: buttons ${JSON.stringify(exIn(s, 3).acts[0]?.style)}; folded ${JSON.stringify(s.foldedShown[0]?.style)}`,
    );
    await L.page
      .locator(".chat-area")
      .first()
      .screenshot({ path: join(OUT, `report-${theme}.png`) });
    await tapFolded(L, FEED1, 2);
    await until(() => Object.keys(marksOf(ROOT1)).length === 0, 3000);
    await L.ctx.close();
  }
  // The default look (wood and cream) is in report-desktop-open / -folded.
});

// ══ round 2: Dismiss on reports (the label, the wake's task line, his Dismiss, the butler's fold, the key, the sweep) ══
// Area two's mega-chat holds the command report and the three wakes W1 (a task line), W2 (none), W3 (a command as
// its task line). Two pages stay open on it from here to the end: a desktop (1600 x 1000) and a phone (412 px).
let D2 = null;
let Q2 = null;
let sweepSection = [];
const whereOf = (X) => (X.phone ? "phone" : "desktop");
const W = (s, w) => exIn(s, w.n);
/** The words of an opening row after its badge. */
const rowWords = (e) => (e?.openText ?? "").replace(e?.badge ?? "", "").trim();
/** The pointer off every line (a hover makes a folded line opaque), and the opacity transition done. */
async function moveAway(X) {
  await X.page.mouse.move(1, 1).catch(() => {});
  await X.page.waitForTimeout(400);
}
async function shot(X, name) {
  if (X.phone) {
    await X.page.screenshot({ path: join(OUT, `report-phone-${name}.png`) });
  } else {
    await X.page
      .locator(".chat-area")
      .first()
      .screenshot({ path: join(OUT, `report-desktop-${name}.png`) });
  }
}
async function toArea2(X) {
  const on = await X.page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["tab:active"] ?? null;
    } catch {
      return null;
    }
  });
  if (on !== "tab-a2root") {
    await X.page.evaluate(() =>
      document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-two"]')?.click(),
    );
    await X.page.waitForTimeout(1200);
  }
  await waitFeed(X.page, FEED2, `${X.name}: Area two`);
}
async function reloadPage(X, spec) {
  await X.page.reload({ waitUntil: "domcontentloaded" });
  await X.page.waitForSelector("#chat-textarea", { state: "attached", timeout: 25_000 });
  await waitFeed(X.page, spec, `${X.name} reload`);
  await ensurePanel(X, false);
}
/** Scrolls the feed so the folded line titled `title` sits `offset` px under the pane's top. */
async function scrollFoldTo(X, title, offset) {
  const s = await probe(X.page, FEED2);
  const F = s.foldedShown.find((f) => f.title === title);
  if (!F) {
    return false;
  }
  await scrollBy(X.page, F.box.y - s.scroller.box.y - offset);
  return true;
}
/**
 * The checks of a folded wake on one page: one pale line (the pointer away), its title, the ticket, the blue row and
 * the answer inside the fold; a butler's fold shows its reason word and its note as the tooltip, his own neither.
 */
async function checkWakeFold(X, w, label, want) {
  await moveAway(X);
  const s = await probe(X.page, FEED2);
  const e = W(s, w);
  const F = e?.folded.find((f) => f.shown) ?? null;
  const where = `${whereOf(X)}: ${label}`;
  check(
    !!F && !e.openShown && !e.answerShown && e.acts.every((a) => !a.shown),
    `${where} is one folded line; its blue row, answer and buttons are out of view`,
    `line=${!!F} blue row shown=${e?.openShown} answer shown=${e?.answerShown}`,
  );
  if (!F) {
    return null;
  }
  check(F.op < 0.7, `${where}: pale (computed opacity below 0.7)`, `opacity ${F.op}`);
  check(
    F.title === want.title,
    `${where}: the line's title is ${want.what}`,
    JSON.stringify(F.title),
  );
  check(F.from.includes(w.from), `${where}: it names the ticket`, JSON.stringify(F.from));
  check(
    !!F.key && e.openFold === F.key && e.answerFold === F.key,
    `${where}: the blue row and the answer are both inside the fold`,
    `fold ${F.key}; blue row in ${e.openFold}; answer in ${e.answerFold}`,
  );
  check(F.box.h <= 40.5, `${where}: one line, 40 px high or less`, `${r0(F.box.h)} px`);
  if (want.why) {
    check(
      F.why === want.why,
      `${where}: the word "${want.why}" on the line`,
      JSON.stringify(F.why),
    );
    check(F.tip === want.note, `${where}: the note is the line's tooltip`, JSON.stringify(F.tip));
  } else {
    check(
      F.why === null && !F.tip,
      `${where}: no reason word and no tooltip (his own dismissal)`,
      `why=${JSON.stringify(F.why)} tip=${JSON.stringify(F.tip)}`,
    );
  }
  return F;
}

// ── the butler's command: the REAL scripts/openclaw-ticket.mjs main(); the gateway, the wake and the clock are
// stand-ins, injected as extensions/tinkerclaw-megachat/cli/openclaw-ticket.test.mjs injects them ──
const TICKET_MODULE = resolve(here, "../../scripts/openclaw-ticket.mjs");
let ticket = null;
let ticketWhy = "";
try {
  ticket = await import(pathToFileURL(TICKET_MODULE).href);
} catch (e) {
  ticketWhy = String(e?.message ?? e).split("\n")[0];
}
const toolCalls = [];
/**
 * Runs the ticket tool as the butler of `caller` (an area's root), on the harness's desk file and so on its store.
 * The stand-in gateway answers chat.history with the fixture's rows, plus his prompt that started the butler's own
 * running turn (the tool is called from that turn: its last exchange is in flight), and sessions.list with the rows
 * the pages get.
 */
async function runTool(caller, args) {
  const out = [];
  const err = [];
  const deps = {
    env: {
      TC_SESSION_KEY: caller,
      TINKER_UI_STATE: DESK_FILE,
      OPENCLAW_STATE_DIR: join(RUN_DIR, "tool-state"),
    },
    gw: {
      call: async (method, params) => {
        toolCalls.push(method);
        if (method === "chat.history") {
          const key = ticket.canon(String(params?.sessionKey ?? ""));
          const rows = [...(HIST.get(key) ?? [])];
          if (key === ticket.canon(caller)) {
            rows.push({
              role: "user",
              content: [{ type: "text", text: "Tidy this chat: fold what is out of date." }],
              timestamp: Date.now(),
              __openclaw: { id: "butler-turn" },
            });
          }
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
  };
  const code = await ticket.main(args, deps);
  console.log(`  $ openclaw-ticket.mjs ${args.join(" ")}   (exit ${code})`);
  for (const l of [...out, ...err.map((x) => `ERR ${x}`)]) {
    console.log(`    ${l}`);
  }
  return { code, out, err };
}
const reportsJson = (r) => {
  try {
    return JSON.parse(r.out.join("\n")).reports ?? null;
  } catch {
    return null;
  }
};
const markInfo = (session, key) => store.readMarkInfo(PDIR)?.[session]?.[key] ?? null;

// ── wake-row: the label, the wake's blue row, and a command as the task line ──
await step("wake-row", async () => {
  check(
    typeof ticket?.main === "function" && typeof store.readMarkInfo === "function",
    "the ticket tool exports main, the store readMarkInfo",
    ticketWhy ||
      Object.keys(ticket ?? {})
        .filter((x) => /^(main|canon)$/.test(x))
        .join(", "),
  );
  desk = {
    ...desk,
    choices: {
      ...desk.choices,
      "tab:active": "tab-a2root",
      "tab:seen": JSON.stringify(seenAll()),
    },
  };
  writeFileSync(DESK_FILE, JSON.stringify(desk));
  D2 = await openPage("area2-desktop", DESKTOP);
  Q2 = await openPage("area2-phone", PHONE);
  for (const X of [D2, Q2]) {
    const where = whereOf(X);
    await toArea2(X);
    await ensurePanel(X, false);
    const s = await probe(X.page, FEED2);
    check(
      s.view === "mega" && s.active === "tab-a2root",
      `${where}: Area two's mega-chat is on screen`,
      `view=${s.view} active=${s.active}`,
    );
    // 1. the label: every report's first button Dismiss, its second Discuss.
    const labels = FEED2.map((e) => {
      const a = exIn(s, e.n)?.acts.filter((x) => x.shown) ?? [];
      return {
        n: e.n,
        ok:
          a.length === 1 &&
          a[0].read?.text === "Dismiss" &&
          a[0].discuss?.text === "Discuss" &&
          a[0].read.data &&
          a[0].discuss.data &&
          (a[0].read.box.x < a[0].discuss.box.x || a[0].read.box.y < a[0].discuss.box.y),
        txt: a.map((x) => `${x.read?.text}|${x.discuss?.text}`).join(","),
      };
    });
    check(
      labels.every((l) => l.ok),
      `${where}: the ${FEED2.length} reports of Area two: the first button reads Dismiss, the second Discuss`,
      labels.map((l) => `${l.n}:${l.txt || "none"}`).join(" "),
    );
    // 2. the wake row with a task line.
    const w1 = W(s, W1);
    check(
      w1.openShown && w1.badge === W1.badge,
      `${where}: the wake with a task line: its blue row's badge names the ticket`,
      JSON.stringify(w1.badge),
    );
    check(
      rowWords(w1) === `finished: ${TASK1}`,
      `${where}: its words are "finished: <task line>"`,
      JSON.stringify(rowWords(w1)),
    );
    check(
      !w1.openText.includes(WAKE) && !w1.openText.includes("⟦"),
      `${where}: that row shows neither "turn finished, continue" nor a ⟦ mark`,
      JSON.stringify(w1.openText),
    );
    const pt = await pageText(X.page);
    const at = pt.html.indexOf("⟦TASK⟧");
    check(
      !pt.text.includes("⟦TASK⟧") && !pt.inner.includes("⟦TASK⟧"),
      `${where}: the text ⟦TASK⟧ is nowhere on the page`,
      `${pt.text.split("⟦TASK⟧").length - 1} in the text`,
    );
    check(
      at < 0,
      `${where}: nor anywhere in its markup (attributes, tooltips)`,
      at < 0 ? "none" : JSON.stringify(pt.html.slice(Math.max(0, at - 160), at + 60)),
    );
    // A wake without the line: as in round 1.
    const w2 = W(s, W2);
    check(
      w2.openShown && w2.badge === W2.badge && rowWords(w2) === WAKE,
      `${where}: a wake without the line draws as in round 1 (badge, then "turn finished, continue")`,
      JSON.stringify(w2.openText),
    );
    // 7. a command as the task line: drawn as a wake without one.
    const w3 = W(s, W3);
    check(
      w3.openShown && w3.badge === W3.badge && rowWords(w3) === WAKE,
      `${where}: a wake whose task line is /elevated full draws as a wake without one`,
      JSON.stringify(w3.openText),
    );
    check(
      !pt.inner.includes("/elevated full") && !w3.openText.includes("elevated"),
      `${where}: "/elevated full" shows nowhere`,
      pt.inner.includes("/elevated full") ? "seen in the page's text" : "none",
    );
    await scrollTo(X.page, FEED2, W1.n, "open", 20);
    await shot(X, "wake");
    // Discuss: W1 (a task line, no points block) types the task line as its title; W3 types nothing of its command.
    for (const [w, want, what] of [
      [W1, oneLine(TASK1), "the wake with a task line: Discuss types the task line as its title"],
      [W3, oneLine(W3T), "the wake with /elevated full: Discuss types nothing of it"],
    ]) {
      await clearComposer(X);
      const n0 = sends.length;
      await tapAct(X, FEED2, w.n, "discuss");
      await X.page.waitForTimeout(500);
      const c = await composerOf(X.page);
      check(
        c.value === want && !/elevated|⟦/.test(c.value),
        `${where}: ${what}`,
        JSON.stringify(c.value),
      );
      await X.page.waitForTimeout(300);
      check(sends.length === n0, `${where}: Discuss sent nothing`, `${sends.length - n0}`);
      await clearComposer(X);
    }
  }
});

// ── dismissed-by-tap ──
let keyW1 = null;
await step("dismissed-by-tap", async () => {
  const s0 = await probe(D2.page, FEED2);
  const q0 = await probe(Q2.page, FEED2);
  check(
    isOpen(s0, W1.n) && isOpen(q0, W1.n),
    "(the scene) the wake with a task line is open on both pages",
  );
  const n0 = readPosts.length;
  await tapAct(D2, FEED2, W1.n, "read");
  const onQ = until(async () => isFolded(await probe(Q2.page, FEED2), W1.n), 3000, 50);
  const onD = await until(async () => isFolded(await probe(D2.page, FEED2), W1.n), 3000, 50);
  const q = await onQ;
  check(onD.v === true, "desktop: a tap on Dismiss folds it", `${onD.ms} ms`);
  check(
    q.v === true,
    "phone (the second page, no reload): it shows folded within 3 s",
    `${q.ms} ms after the tap`,
  );
  check(
    readPosts.length - n0 === 1,
    "one POST /api/pending/read for the tap",
    `${readPosts.length - n0}`,
  );
  for (const X of [D2, Q2]) {
    const F = await checkWakeFold(X, W1, "the dismissed wake", {
      title: TASK1,
      what: "the task line",
    });
    keyW1 = keyW1 ?? F?.key ?? null;
  }
  const m = markInfo(ROOT2, keyW1);
  check(
    m?.by === "owner" && m?.task === TASK1 && /the aisle signs/.test(m?.title ?? ""),
    "the store's mark is his, with the ticket as its title and the task line as its task",
    JSON.stringify(m),
  );
  // Under the pointer: full again (desktop).
  {
    const s = await probe(D2.page, FEED2);
    const F = W(s, W1).folded.find((f) => f.shown);
    if (F) {
      await D2.page.mouse.move(F.box.x + F.box.w / 2, F.box.y + F.box.h / 2);
      await D2.page.waitForTimeout(400);
      const h = W(await probe(D2.page, FEED2), W1).folded.find((f) => f.shown);
      check(h?.op === 1, "desktop: under the pointer the line is full again", `opacity ${h?.op}`);
      await moveAway(D2);
    }
  }
  for (const X of [D2, Q2]) {
    await reloadPage(X, FEED2);
    const r = await until(async () => isFolded(await probe(X.page, FEED2), W1.n), 5000);
    check(r.v === true, `${whereOf(X)}: after a reload it is still folded`, `${r.ms} ms`);
    await checkWakeFold(X, W1, "reloaded, the dismissed wake", {
      title: TASK1,
      what: "the task line",
    });
  }
  // A tap on the phone's folded line opens it on both.
  await tapFolded(Q2, FEED2, W1.n);
  const t0 = Date.now();
  const [oq, od] = await Promise.all([
    until(async () => isOpen(await probe(Q2.page, FEED2), W1.n), 3000, 50),
    until(async () => isOpen(await probe(D2.page, FEED2), W1.n), 3000, 50),
  ]);
  check(oq.v === true, "a tap on the folded line opens it on the phone", `${oq.ms} ms`);
  check(od.v === true, "and on the desktop, within 3 s", `${Date.now() - t0} ms`);
  const gone = await until(() => !markInfo(ROOT2, keyW1), 3000);
  check(
    gone.v === true,
    "its mark is gone from the store",
    JSON.stringify(store.readMarkInfo(PDIR)),
  );
  // Dismissed again, from the phone this time: the desktop folds it (the sweep and the pictures read this one).
  await tapAct(Q2, FEED2, W1.n, "read");
  const again = await until(async () => isFolded(await probe(D2.page, FEED2), W1.n), 3000, 50);
  check(
    again.v === true && markInfo(ROOT2, keyW1)?.by === "owner",
    "dismissed again from the phone: the desktop folds it, the mark is back",
    `${again.ms} ms; ${JSON.stringify(markInfo(ROOT2, keyW1))}`,
  );
  await checkWakeFold(Q2, W1, "dismissed from the phone, the wake", {
    title: TASK1,
    what: "the task line",
  });
});

// ── folded-by-butler ──
let keyW2 = null;
await step("folded-by-butler", async () => {
  const list = await runTool(ROOT2, ["report", "list", "--json"]);
  const reps = reportsJson(list) ?? [];
  // Round 3 (C7): `from` is now the ⟦FROM⟧ key; who opened the report moved to `label`.
  const r2 = reps.find((r) => String(r.label).includes(W2.from));
  check(
    list.code === 0 && !!r2?.key,
    "report list --json (as Area two's butler) names the wake without a task line",
    r2 ? `${r2.key} ${r2.label} · ${r2.title}` : `exit ${list.code} ${list.err.join(" ")}`,
  );
  keyW2 = r2?.key ?? null;
  if (!keyW2) {
    return;
  }
  const col = await runTool(ROOT2, [
    "report",
    "collapse",
    keyW2,
    "--why",
    "obsolete",
    "--note",
    NOTE2,
  ]);
  const t0 = Date.now();
  check(
    col.code === 0,
    "report collapse <key> --why obsolete --note … exits 0",
    col.out.concat(col.err).join(" "),
  );
  const m = markInfo(ROOT2, keyW2);
  check(
    m?.by === "butler" && m?.why === "obsolete" && m?.note === NOTE2,
    "the store's mark is the butler's, obsolete, with the note",
    JSON.stringify(m),
  );
  const [fd, fq] = await Promise.all([
    until(async () => isFolded(await probe(D2.page, FEED2), W2.n), 3000, 50),
    until(async () => isFolded(await probe(Q2.page, FEED2), W2.n), 3000, 50),
  ]);
  check(
    fd.v === true,
    "desktop: the open page folds it without a reload",
    `${fd.ms} ms after the command`,
  );
  check(fq.v === true, "phone: the open page folds it without a reload", `${Date.now() - t0} ms`);
  const want = { title: W2.title, what: "the answer's title", why: "obsolete", note: NOTE2 };
  for (const X of [D2, Q2]) {
    await checkWakeFold(X, W2, "the wake the butler folded", want);
  }
  for (const X of [D2, Q2]) {
    await reloadPage(X, FEED2);
    const r = await until(async () => {
      const s = await probe(X.page, FEED2);
      return isFolded(s, W2.n) && isFolded(s, W1.n);
    }, 5000);
    check(r.v === true, `${whereOf(X)}: after a reload both wakes are still folded`, `${r.ms} ms`);
    await checkWakeFold(X, W2, "reloaded, the wake the butler folded", want);
  }
  // The pictures: both folded lines in view, the open wake W3 under them.
  for (const X of [D2, Q2]) {
    await scrollFoldTo(X, TASK1, X.phone ? 60 : 40);
    await moveAway(X);
    const s = await probe(X.page, FEED2);
    const pane = s.scroller.box;
    const inPane = (b) => !!b && b.y >= pane.y - 0.5 && b.b <= pane.b + 0.5;
    const f1 = W(s, W1).folded.find((f) => f.shown);
    const f2 = W(s, W2).folded.find((f) => f.shown);
    const a3 = W(s, W3).acts.find((a) => a.shown);
    check(
      inPane(f1?.box) && inPane(f2?.box) && inPane(W(s, W3).open) && inPane(a3?.box),
      `${whereOf(X)}: (the picture) both folded lines and the open wake with its buttons are on screen`,
      `W1 ${r0(f1?.box.y)} W2 ${r0(f2?.box.y)} W3 ${r0(W(s, W3).open?.y)}-${r0(a3?.box.b)}, pane ${r0(pane.y)}-${r0(pane.b)}`,
    );
    console.log(
      `  ${whereOf(X)}: opacity W1 ${f1?.op} W2 ${f2?.op}; W3 open; styles ${JSON.stringify(f2?.style)}`,
    );
    await shot(X, "dismissed");
  }
});

// ── sweep ──
await step("sweep", async () => {
  const sw = await runTool(ROOT2, ["sweep"]);
  const head = "He dismissed since your last sweep";
  const i = sw.out.findIndex((l) => l.startsWith(head));
  sweepSection = [];
  if (i >= 0) {
    sweepSection.push(sw.out[i]);
    for (const l of sw.out.slice(i + 1)) {
      if (!l.startsWith("  ")) {
        break;
      }
      sweepSection.push(l);
    }
  }
  check(
    sw.code === 0 && i >= 0,
    `the real sweep prints the section "${head}"`,
    `exit ${sw.code}; ${i >= 0 ? `line ${i + 1} of ${sw.out.length}` : "absent"}`,
  );
  const lines = sweepSection.slice(1);
  check(
    lines.some((l) => l.includes("the aisle signs") && l.includes(TASK1)),
    "it holds the dismissed wake with its ticket's name and its task line",
    JSON.stringify(lines),
  );
  check(
    !lines.some((l) => l.includes(W2.from) || l.includes("412 boxes")),
    "and not the wake the butler folded (that one is not his dismissal)",
    `${lines.length} line(s)`,
  );
});

// ── butler-fold-opens ──
await step("butler-fold-opens", async () => {
  if (!keyW2) {
    check(false, "the butler's fold exists", "no key");
    return;
  }
  await tapFolded(D2, FEED2, W2.n);
  const t0 = Date.now();
  const [od, oq] = await Promise.all([
    until(async () => isOpen(await probe(D2.page, FEED2), W2.n), 3000, 50),
    until(async () => isOpen(await probe(Q2.page, FEED2), W2.n), 3000, 50),
  ]);
  check(od.v === true, "a tap on the butler's folded line opens it on the desktop", `${od.ms} ms`);
  check(oq.v === true, "and on the phone, within 3 s", `${Date.now() - t0} ms`);
  const gone = await until(() => !markInfo(ROOT2, keyW2), 3000);
  check(
    gone.v === true,
    "the butler's mark is gone from the store",
    JSON.stringify(markInfo(ROOT2, keyW2)),
  );
  const l = await runTool(ROOT2, ["report", "list", "--all"]);
  const line = l.out.find((x) => x.startsWith(keyW2)) ?? "";
  check(/—\s+open$/.test(line), "report list --all shows it open again", JSON.stringify(line));
});

// ── report-key ──
await step("report-key", async () => {
  for (const [root, area, spec, n] of [
    // round 4 (2026-12-11): his own prompts' answers have keys too ("How is Area two?", exchange 1 of Area one)
    [ROOT2, "Area two", FEED2, FEED2.length + 1],
    [ROOT1, "Area one", FEED1, 5],
  ]) {
    if (root === ROOT1) {
      await toArea1(D2);
    } else {
      await toArea2(D2);
    }
    const s = await probe(D2.page, spec);
    const page = s.reportKeys.map((x) => x.key);
    const t = await runTool(root, ["report", "list", "--all", "--json"]);
    const tool = (reportsJson(t) ?? []).map((r) => r.key);
    check(
      page.length === n,
      `${area}: the page writes data-report-key on its ${n} reports`,
      s.reportKeys.map((x) => `${x.key}${x.folded ? " (folded)" : ""}`).join(" "),
    );
    check(
      t.code === 0 && tool.length === page.length && tool.every((x, i) => x === page[i]),
      `${area}: report list --all gives the same key for every report, in the same order`,
      `tool ${JSON.stringify(tool)} page ${JSON.stringify(page)}`,
    );
  }
  for (const X of [D2, Q2]) {
    await X?.ctx.close();
  }
  D2 = null;
  Q2 = null;
});
// ══ round 3 (Full answer, 2026-12-06): the wake names its ticket (⟦FROM⟧, contract C7); a third button under a
// ticket's report puts the ticket's own chat on screen; the phone's folded line gives the gist room ══
let D3 = null;
let Q3 = null;
const TASK = "⟦TASK⟧";
const FULL_TIP = "Show the whole answer here, over the mega-chat"; // §5.8BN (2026-12-07)
// The ticket each report of the two mega-chats must name (null: two buttons only). Area one's ticket wakes and
// Area two's command report have no ⟦FROM⟧ line: their label is the title of exactly one ticket of their area.
const WANT_FULL2 = { 1: k("a2shelf"), 11: KEY_W1, 12: KEY_W2, 13: null, 14: null };
const WANT_FULL1 = { 2: k("a1parts"), 3: k("a1price"), 4: null, 5: k("a1summer") };
const DRAFT = "a note for later";

/** The chat on screen as a person sees it: the view, the active tab, the head, the rail's card, the feed's rows. */
const chatView = (page, opts) =>
  page.evaluate(
    ({ tabId, has, hasNot, first, last }) => {
      const shown = (e) =>
        !!e &&
        (typeof e.checkVisibility === "function" ? e.checkVisibility() : true) &&
        e.getBoundingClientRect().height > 0;
      const msgs = document.getElementById("messages");
      let sc = msgs;
      while (sc && sc !== document.body) {
        const oy = getComputedStyle(sc).overflowY;
        if ((oy === "auto" || oy === "scroll") && sc.scrollHeight > sc.clientHeight + 1) {
          break;
        }
        sc = sc.parentElement;
      }
      if (!sc || sc === document.body) {
        sc = msgs;
      }
      const pr = sc.getBoundingClientRect();
      const rectOf = (phrase) => {
        if (!phrase || !msgs) {
          return null;
        }
        const w = document.createTreeWalker(msgs, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          const i = n.data.indexOf(phrase);
          if (i >= 0 && shown(n.parentElement)) {
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + phrase.length);
            const b = r.getBoundingClientRect();
            return { y: b.top, b: b.bottom };
          }
        }
        return null;
      };
      const rowAt = (y) => {
        for (const d of [0, 20, 40, 80, 120]) {
          const e = document.elementFromPoint(pr.left + pr.width / 2, y + d);
          const m = e?.closest(".msg");
          if (m) {
            return m.textContent.replace(/\s+/g, " ").trim().slice(0, 70);
          }
        }
        return null;
      };
      const feed = msgs ? msgs.textContent : "";
      const head = document.getElementById("chat-head");
      const path = document.getElementById("chat-head-path");
      const card = document.querySelector(`#tickets-rail [data-tk-tab="${tabId}"]`);
      const col = document.querySelector(".chat-area");
      const ta = document.getElementById("chat-textarea");
      let active = null;
      try {
        active = JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["tab:active"] ?? null;
      } catch {}
      return {
        view: col?.classList.contains("mv")
          ? "mega"
          : col?.classList.contains("tv")
            ? "ticket"
            : null,
        active,
        head: { shown: shown(head), text: (path?.innerText ?? "").replace(/\s+/g, " ").trim() },
        card: card
          ? {
              shown: shown(card),
              sel: card.classList.contains("tk-sel"),
              current: card.getAttribute("aria-current"),
            }
          : null,
        has: has.map((w) => feed.includes(w)),
        hasNot: hasNot.map((w) => feed.includes(w)),
        acts: msgs ? msgs.querySelectorAll(".report-acts").length : -1,
        pane: { y: pr.top, b: pr.bottom, h: pr.height },
        top: sc.scrollTop,
        sh: sc.scrollHeight,
        ch: sc.clientHeight,
        first: rectOf(first),
        last: rectOf(last),
        rowTop: rowAt(pr.top + 12),
        composer: ta ? ta.value : null,
        placeholder: ta ? ta.placeholder : null,
        draftKey: localStorage.getItem(`tinker-draft:${tabId}`),
      };
    },
    {
      tabId: opts.tabId,
      has: opts.has ?? [],
      hasNot: opts.hasNot ?? [],
      first: opts.first ?? null,
      last: opts.last ?? null,
    },
  );
/** Back to the mega-chat as a person would: the head's "‹ Area two", else the area's tab. Returns the way taken. */
async function goBack(X) {
  const pick = async (sel) =>
    X.page.evaluate((sel) => {
      const e = [...document.querySelectorAll(sel)].find(
        (x) =>
          (typeof x.checkVisibility === "function" ? x.checkVisibility() : true) &&
          x.getBoundingClientRect().height > 0,
      );
      if (!e) {
        return null;
      }
      const r = e.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, b: r.bottom, r: r.right };
    }, sel);
  let way = null;
  const back = await pick("#chat-head-path .chat-head-back");
  if (back) {
    await hit(X, back, "back");
    way = "the head's ‹ Area two";
  } else {
    const tab = await pick('#tab-bar-scroll .area-tab[data-area-id="area-two"]');
    if (tab) {
      await hit(X, tab, "area tab");
      way = "the Area two tab";
    }
  }
  await waitFeed(X.page, FEED2, `${X.name}: back to Area two`);
  await ensurePanel(X, false);
  return way;
}
/** What must not move when Full answer is tapped (or a forged key is): sends, pending POSTs, marks, the book, tabs. */
const sideState = () => ({
  sends: sends.length,
  posts: pendingPosts.length,
  marks: JSON.stringify(store.readMarkInfo(PDIR) ?? {}),
  book: desk.choices["areas:book"],
  tabs: (desk.tabs ?? []).length,
});
const sideSame = (a, b) =>
  a.sends === b.sends &&
  a.posts === b.posts &&
  a.marks === b.marks &&
  JSON.stringify(JSON.parse(a.book).chats) === JSON.stringify(JSON.parse(b.book).chats) &&
  a.tabs === b.tabs;
const sideDiff = (a, b) =>
  `chat.send +${b.sends - a.sends}, pending POSTs +${b.posts - a.posts} ${JSON.stringify(pendingPosts.slice(a.posts))}, marks ${a.marks === b.marks ? "same" : "CHANGED"}, book's chats ${JSON.stringify(JSON.parse(a.book).chats) === JSON.stringify(JSON.parse(b.book).chats) ? "same" : "CHANGED"}, tabs ${a.tabs} → ${b.tabs}`;
/** The buttons of every report of one mega-chat against `want` (n → ticket key, or null for two buttons). */
function checkFull(s, spec, want, where) {
  const got = spec.map((e) => {
    const a = exIn(s, e.n)?.acts.filter((x) => x.shown) ?? [];
    const w = want[e.n];
    const A = a[0];
    const ok =
      a.length === 1 &&
      (w
        ? JSON.stringify(A.order) === JSON.stringify(["Dismiss", "Discuss", "Full answer"]) &&
          A.full?.key === w &&
          A.full.tag === "BUTTON" &&
          A.full.type === "button" &&
          A.full.tip === FULL_TIP &&
          A.full.shown
        : JSON.stringify(A.order) === JSON.stringify(["Dismiss", "Discuss"]) && !A.full);
    return {
      n: e.n,
      ok,
      txt: `${e.n}:${A ? A.order.join("|") : "none"}${A?.full ? `→${A.full.key.split(":").at(-1)}` : ""}`,
    };
  });
  check(
    got.every((g) => g.ok),
    `${where}: each report has Dismiss, Discuss and, only for a ticket the page can name, Full answer with that ticket's key`,
    got.map((g) => `${g.ok ? "" : "BAD "}${g.txt}`).join(" "),
  );
  return got;
}

// ── tool-writes-line (check 6): the REAL armWake, its `run` a recorder; report list --json gives `from` ──
await step("tool-writes-line", async () => {
  check(
    typeof ticket?.armWake === "function",
    "the ticket tool exports armWake",
    ticketWhy || "yes",
  );
  if (typeof ticket?.armWake !== "function") {
    return;
  }
  const calls = [];
  const warns = [];
  const r = await ticket.armWake(
    {
      ticketKey: "tinker:a2signs",
      rootKey: ROOT2,
      label: "🎫 the aisle signs",
      task: TASK1,
      env: {},
    },
    {
      run: (cmd, args) => {
        calls.push({ cmd, args: [...args] });
        // No unit is started: systemd-run "fails", so armWake returns at once.
        return cmd === "systemd-run"
          ? { status: 1, stderr: "the shots record this call; no unit is started" }
          : { status: 0 };
      },
      sleep: async () => {},
      warn: (line) => warns.push(String(line)),
    },
  );
  const sd = calls.find((c) => c.cmd === "systemd-run");
  const i = sd ? sd.args.indexOf("--message") : -1;
  const msg = i >= 0 ? sd.args[i + 1] : null;
  console.log(
    `  armWake's calls: ${calls.map((c) => `${c.cmd} ${c.args.length} args`).join(", ")}; message ${JSON.stringify(msg)}`,
  );
  check(
    calls.map((c) => c.cmd).join(",") === "systemctl,systemd-run" &&
      r?.ok === false &&
      /systemd-run failed/.test(r?.why ?? ""),
    "armWake ran only through the injected run (systemctl stop, systemd-run), and no unit started",
    `${calls.map((c) => c.cmd).join(",")}; ${JSON.stringify(r)}`,
  );
  const lines = msg?.split("\n") ?? [];
  check(
    lines.length === 3 &&
      lines[0] === WAKE &&
      lines[1] === `${FROM} ${KEY_W1}` &&
      lines[2] === `${TASK} ${TASK1}`,
    "its --message is the wake line, the ⟦FROM⟧ line with the canonical key (from the short key tinker:a2signs), the task line",
    JSON.stringify(lines),
  );
  check(warns.length === 0, "no warning for a good key", JSON.stringify(warns));
  check(
    W1.rows[0].content[0].text === `⟦AGENT:🎫 the aisle signs⟧ ${msg}`,
    "the fixture's W1 row is what the watcher posts from that message (⟦AGENT:label⟧ and a space before it)",
    JSON.stringify(W1.rows[0].content[0].text),
  );
  const t = await runTool(ROOT2, ["report", "list", "--all", "--json"]);
  const reps = reportsJson(t) ?? [];
  const by = (w) => reps.find((x) => String(x.label ?? "").includes(w.from));
  for (const [w, want, what] of [
    [W1, KEY_W1, "W1 (⟦FROM⟧ of Area two's ticket): from is its key"],
    [W2, null, "W2 (no ⟦FROM⟧ line): from is null"],
    [
      W3,
      KEY_W3,
      "W3 (⟦FROM⟧ of another area's ticket): the tool reads the key as written (the page decides)",
    ],
    [W4, null, "W4 (no ⟦FROM⟧ line): from is null"],
  ]) {
    const x = by(w);
    check(
      t.code === 0 && !!x && x.from === want,
      `report list --all --json, ${what}`,
      x
        ? `from ${JSON.stringify(x.from)} label ${JSON.stringify(x.label)} key ${x.key}`
        : `not found (exit ${t.code})`,
    );
  }
});

// ── full-buttons (checks 1 and 2): the rows hide the line, the third button where the page can name the ticket ──
await step("full-buttons", async () => {
  // W1 open again (round 2 left it dismissed): Full answer is drawn only under an open report.
  if (keyW1) {
    store.setRead(PDIR, ROOT2, keyW1, false, Date.now());
  }
  desk = {
    ...desk,
    choices: { ...desk.choices, "tab:active": "tab-a2root", "tab:seen": JSON.stringify(seenAll()) },
  };
  writeFileSync(DESK_FILE, JSON.stringify(desk));
  D3 = await openPage("full-desktop", DESKTOP);
  Q3 = await openPage("full-phone", PHONE);
  for (const X of [D3, Q3]) {
    const where = whereOf(X);
    await toArea2(X);
    await ensurePanel(X, false);
    const s = await probe(X.page, FEED2);
    check(
      s.view === "mega" && s.active === "tab-a2root" && FEED2.every((e) => isOpen(s, e.n)),
      `${where}: Area two's mega-chat, every report open`,
      `view=${s.view} active=${s.active} folded=${s.foldedShown.length}`,
    );
    // 1. the rows.
    const rows = [
      [W1, `finished: ${TASK1}`],
      [W2, WAKE],
      [W3, WAKE],
      [W4, WAKE],
    ].map(([w, words]) => {
      const e = W(s, w);
      return {
        w,
        ok: e?.openShown && e.badge === w.badge && rowWords(e) === words,
        got: `${w.n}: ${JSON.stringify(e?.openText)}`,
      };
    });
    check(
      rows.every((r) => r.ok),
      `${where}: the wake rows read as in round 2 (W1 "finished: <task>", W2 W3 W4 "turn finished, continue")`,
      rows.map((r) => `${r.ok ? "" : "BAD "}${r.got}`).join(" | "),
    );
    const pt = await pageText(X.page);
    const nFrom = (t) => t.split(FROM).length - 1;
    check(
      nFrom(pt.text) === 0 && nFrom(pt.inner) === 0 && nFrom(pt.html) === 0,
      `${where}: ⟦FROM⟧ is nowhere: 0 in the text, 0 in innerText, 0 in the whole outerHTML`,
      `${nFrom(pt.text)} / ${nFrom(pt.inner)} / ${nFrom(pt.html)}${nFrom(pt.html) ? ` ${JSON.stringify(pt.html.slice(Math.max(0, pt.html.indexOf(FROM) - 160), pt.html.indexOf(FROM) + 60))}` : ""}`,
    );
    check(
      !pt.html.includes(TASK),
      `${where}: nor ⟦TASK⟧ (round 2)`,
      `${pt.html.split(TASK).length - 1} in the markup`,
    );
    const keyish = /agent:[A-Za-z0-9:._-]+|\btinker:a[12][a-z0-9]+\b/g;
    const vis = [...new Set(pt.inner.match(keyish) ?? [])];
    check(
      vis.length === 0,
      `${where}: no session key in any visible text`,
      vis.join(" ") || "none",
    );
    // Where the keys sit in the markup: inside the feed only data-report-full; the foreign key nowhere in the feed.
    const attrs = await X.page.evaluate(() => {
      const out = [];
      for (const e of document.querySelectorAll("*")) {
        for (const a of e.attributes) {
          if (/agent:/.test(a.value)) {
            out.push({
              inFeed: !!e.closest("#messages"),
              name: a.name,
              value: a.value,
              tag: e.tagName.toLowerCase(),
              cls: e.className,
            });
          }
        }
      }
      return out;
    });
    const feedAttrs = attrs.filter((a) => a.inFeed);
    check(
      feedAttrs.every((a) => a.name === "data-report-full" && a.cls === "report-full"),
      `${where}: in the feed a session key sits only in a Full answer's data-report-full`,
      feedAttrs.map((a) => `${a.tag}.${a.cls}[${a.name}=${a.value.split(":").at(-1)}]`).join(" ") ||
        "none",
    );
    check(
      !feedAttrs.some((a) => a.value.includes("a1parts")) &&
        !pt.html.includes(`data-report-full="${KEY_W3}"`),
      `${where}: W3's foreign key is in no button`,
      feedAttrs.filter((a) => a.value.includes("a1parts")).length ? "seen" : "none",
    );
    const outside = [...new Set(attrs.filter((a) => !a.inFeed).map((a) => `${a.tag}[${a.name}]`))];
    console.log(
      `  ${where}: attributes holding a session key outside the feed (the page's own, not from a row): ${outside.join(" ") || "none"}`,
    );
    // 2. the buttons. (What the page holds as Area two's tickets, printed: the rail's cards and the desk's tabs.)
    const rail = await X.page.evaluate(() =>
      [
        ...document.querySelectorAll("#tickets-rail [data-tk-tab], #tickets-rail [data-tk-wake]"),
      ].map(
        (e) =>
          `${e.getAttribute("data-tk-tab") ?? `asleep:${e.getAttribute("data-tk-wake")}`}=${JSON.stringify(e.getAttribute("aria-label") ?? e.textContent.trim())}`,
      ),
    );
    console.log(`  ${where}: the rail's cards: ${rail.join(" ") || "none in the DOM"}`);
    console.log(
      `  ${where}: the desk's tabs: ${(desk.tabs ?? []).map((t) => `${t.id}=${JSON.stringify(t.title)}${t.sessionKey ? "" : " (no key)"}`).join(" ")}`,
    );
    checkFull(s, FEED2, WANT_FULL2, `${where}: Area two`);
    const a1 = exIn(s, W1.n)?.acts.find((a) => a.shown);
    if (a1?.full) {
      const same =
        Math.abs(a1.full.h - a1.read.box.h) <= 1 &&
        a1.full.h >= 40 &&
        Math.abs(a1.full.box.y - a1.read.box.y) <= 1;
      check(
        same,
        `${where}: Full answer is as high as Dismiss (40 px or more), on the same row`,
        `heights ${r0(a1.read.box.h)}/${r0(a1.discuss.box.h)}/${r0(a1.full.h)}; tops ${r0(a1.read.box.y)}/${r0(a1.discuss.box.y)}/${r0(a1.full.box.y)}; x ${r0(a1.read.box.x)}-${r0(a1.full.box.r)} of ${s.vw}`,
      );
      check(
        a1.read.box.x < a1.discuss.box.x &&
          a1.discuss.box.x < a1.full.box.x &&
          a1.full.box.r <= s.vw,
        `${where}: left to right Dismiss, Discuss, Full answer, inside the page`,
        `x ${r0(a1.read.box.x)} < ${r0(a1.discuss.box.x)} < ${r0(a1.full.box.x)}, right edge ${r0(a1.full.box.r)}`,
      );
    }
    check(s.doc.sw <= s.doc.cw, `${where}: no sideways scroll`, `${s.doc.sw} / ${s.doc.cw}`);
    // The picture: W1's three buttons and W3's two on screen.
    // Desktop: W1 from its blue row; the phone (a taller row) from its answer.
    await scrollTo(X.page, FEED2, W1.n, X.phone ? "answer" : "open", X.phone ? 12 : 8);
    const p = await probe(X.page, FEED2);
    const pane = p.scroller.box;
    const inPane = (b) => !!b && b.y >= pane.y - 0.5 && b.b <= pane.b + 0.5;
    const f1 = exIn(p, W1.n)?.acts.find((a) => a.shown);
    const f3 = exIn(p, W3.n)?.acts.find((a) => a.shown);
    const fullCover = f1?.full ? coverOf(f1.full.covered, "W1/Full answer") : ["no button"];
    check(
      inPane(f1?.full?.box) && inPane(f3?.box) && fullCover.length === 0,
      `${where}: (the picture) W1's three buttons and W3's two on screen, nothing covering Full answer`,
      `W1 acts ${r0(f1?.box.y)}-${r0(f1?.box.b)}, W3 acts ${r0(f3?.box.y)}-${r0(f3?.box.b)}, pane ${r0(pane.y)}-${r0(pane.b)}; ${fullCover.join(" ") || "clear"}`,
    );
    await shot(X, "full");
    // Area one: its ticket wakes have the button (title fallback), its [System] report two buttons.
    await toArea1(X);
    await ensurePanel(X, false);
    checkFull(
      await probe(X.page, FEED1),
      FEED1.filter((e) => e.n !== 1),
      WANT_FULL1,
      `${where}: Area one`,
    );
    await toArea2(X);
  }
});

// ── full-tap (checks 3 and 7, rewritten 2026-12-11 for §5.8BN): Full answer shows the ticket's whole answer over the
// mega-chat (#answer-peek, openAnswerPeek) and never switches chat; W1 by its key, W2 by its title; nothing sent; the
// peek closes by Escape, ✕ and its dim layer; "Open its chat" in its foot is the way into the ticket. ──
/** The answer peek as the page draws it (answer-peek.ts peekHtml). */
const peekOf = (page) =>
  page.evaluate(() => {
    const el = document.getElementById("answer-peek");
    const dlg = el?.querySelector(".peek");
    const r = dlg?.getBoundingClientRect();
    const box = (sel) => {
      const e = el?.querySelector(sel);
      const b = e?.getBoundingClientRect();
      return b && b.height > 0
        ? { x: b.left, y: b.top, w: b.width, h: b.height, b: b.bottom, r: b.right }
        : null;
    };
    return {
      shown: !!el && !el.hidden && !!r && r.height > 0,
      state: /peek--(\w+)/.exec(dlg?.className ?? "")?.[1] ?? null,
      title: el?.querySelector(".peek-title")?.textContent.trim() ?? "",
      body: el?.querySelector(".peek-body")?.textContent ?? "",
      focusIn: !!el && el.contains(document.activeElement),
      dlg: r ? { x: r.left, y: r.top, b: r.bottom, r: r.right } : null,
      x: box(".peek-x"),
      open: box(".peek-open"),
      vw: innerWidth,
      vh: innerHeight,
    };
  });
const peekReady = async (X) =>
  until(async () => {
    const p = await peekOf(X.page);
    return p.shown && p.state === "ready" ? p : null;
  }, 6000);
const peekGone = async (X) => until(async () => ((await peekOf(X.page)).shown ? null : true), 3000);
/** A point on the dim layer outside the dialog, or null when the dialog fills the screen. */
const dimPoint = (p) => {
  const d = p.dlg;
  for (const [x, y] of [
    [8, 8],
    [p.vw - 8, 8],
    [8, p.vh - 8],
    [p.vw - 8, p.vh - 8],
  ]) {
    if (!d || x < d.x || x > d.r || y < d.y || y > d.b) {
      return { x: x - 1, y: y - 1, w: 2, h: 2 };
    }
  }
  return null;
};
await step("full-tap", async () => {
  for (const X of [D3, Q3]) {
    const where = whereOf(X);
    await toArea2(X);
    await X.page.evaluate(() => {
      window.__fullTaps = [];
      document.addEventListener(
        "click",
        (e) => {
          const b = e.target?.closest?.("button[data-report-full]");
          if (b) {
            window.__fullTaps.push(b.getAttribute("data-report-full"));
          }
        },
        true,
      );
    });
    await X.page.fill("#chat-textarea", DRAFT);
    await X.page.evaluate(() => document.activeElement?.blur());
    const before = await probe(X.page, FEED2);
    const side0 = sideState();
    const asBefore = async (what) => {
      const back = await probe(X.page, FEED2);
      const sameKeys = JSON.stringify(back.reportKeys) === JSON.stringify(before.reportKeys);
      const acts = (s) =>
        JSON.stringify(
          s.acts.filter((a) => a.shown).map((a) => [a.owner, a.order, a.full?.key ?? null]),
        );
      const comp = await composerOf(X.page);
      check(
        back.view === "mega" &&
          back.active === "tab-a2root" &&
          sameKeys &&
          acts(back) === acts(before) &&
          back.foldedShown.length === 0 &&
          comp.value === DRAFT,
        `${where}: ${what}: the mega-chat is as it was (same keys, same buttons, none folded, his words in the composer)`,
        `view=${back.view} active=${back.active} keys same=${sameKeys} buttons same=${acts(back) === acts(before)} folded=${back.foldedShown.length} composer=${JSON.stringify(comp.value)}`,
      );
    };

    // W1, named by its ⟦FROM⟧ key.
    await tapAct(X, FEED2, W1.n, "full");
    const r1 = await peekReady(X);
    const p1 = r1.v ?? (await peekOf(X.page));
    const taps = await X.page.evaluate(() => window.__fullTaps.slice());
    check(
      taps.length === 1 && taps[0] === KEY_W1,
      `${where}: the tap reached W1's Full answer, carrying its ticket's key`,
      JSON.stringify(taps),
    );
    check(
      r1.v !== null,
      `${where}: a tap on W1's Full answer opens the answer peek over the mega-chat`,
      `${r1.v ? r1.ms : "never"} ms; shown=${p1.shown} state=${p1.state}`,
    );
    check(
      p1.title.includes("the aisle signs, large print"),
      `${where}: the peek names the ticket`,
      JSON.stringify(p1.title),
    );
    check(
      p1.body.includes(SIGNS_FIRST) &&
        p1.body.includes(SIGNS_LAST) &&
        !p1.body.includes(SIGNS_ASK) &&
        !p1.body.includes("Step one of the aisle signs") &&
        !p1.body.includes("Quiet so far."),
      `${where}: the peek holds the ticket's whole last answer, not its prompts or the mega-chat's rows`,
      `first=${p1.body.includes(SIGNS_FIRST)} last=${p1.body.includes(SIGNS_LAST)} ask=${p1.body.includes(SIGNS_ASK)} older=${p1.body.includes("Step one of the aisle signs")}`,
    );
    const under = await probe(X.page, FEED2);
    check(
      under.view === "mega" && under.active === "tab-a2root",
      `${where}: Full answer never switches chat: the mega-chat stays on screen under the peek`,
      `view=${under.view} active=${under.active}`,
    );
    await X.page.waitForTimeout(400);
    const side1 = sideState();
    check(
      sideSame(side0, side1),
      `${where}: nothing sent, nothing filed, nothing marked`,
      sideDiff(side0, side1),
    );
    await shot(X, "opened");
    // Escape closes it; focus does not stay in the gone dialog.
    await X.page.keyboard.press("Escape");
    const g1 = await peekGone(X);
    const f1 = await peekOf(X.page);
    check(
      g1.v !== null && !f1.focusIn,
      `${where}: Escape closes the peek, and focus leaves it`,
      `${g1.v ? g1.ms : "never"} ms; focus in peek=${f1.focusIn}`,
    );
    await asBefore("after Escape");

    // W1 again, closed by ✕.
    await tapAct(X, FEED2, W1.n, "full");
    const r2 = await peekReady(X);
    await shot(X, "opened-again");
    const x2 = (r2.v ?? (await peekOf(X.page))).x;
    if (x2) {
      await hit(X, x2, "peek ✕");
    }
    const g2 = await peekGone(X);
    check(
      r2.v !== null && !!x2 && g2.v !== null,
      `${where}: opened again, the peek closes by its ✕`,
      `open=${r2.v !== null} ✕=${!!x2} closed=${g2.v !== null}`,
    );

    // W2: the title fallback, closed by the dim layer.
    const side2 = sideState();
    await tapAct(X, FEED2, W2.n, "full");
    const r3 = await peekReady(X);
    const p3 = r3.v ?? (await peekOf(X.page));
    const taps2 = await X.page.evaluate(() => window.__fullTaps.slice());
    check(
      r3.v !== null && taps2.at(-1) === KEY_W2 && p3.title.includes("the stock count"),
      `${where}: a tap on W2's Full answer (no ⟦FROM⟧ line, its label one ticket's title) shows that ticket's answer`,
      `${r3.v ? r3.ms : "never"} ms; key ${taps2.at(-1)}; title ${JSON.stringify(p3.title)}`,
    );
    check(
      p3.body.includes("Every shelf of the back room is counted") &&
        !p3.body.includes("Count the stock in the back room.") &&
        !p3.body.includes("Counted: 412 boxes in the back room"),
      `${where}: its peek holds the ticket's own answer, not its prompt or the butler's report`,
      JSON.stringify(p3.body.trim().slice(0, 90)),
    );
    await X.page.waitForTimeout(400);
    const side3 = sideState();
    check(
      sideSame(side2, side3),
      `${where}: nothing sent, nothing filed, nothing marked (W2)`,
      sideDiff(side2, side3),
    );
    if (X.phone) {
      await shot(X, "opened-w2");
    }
    const dim = dimPoint(p3);
    if (dim) {
      await hit(X, dim, "peek dim layer");
    } else if (p3.x) {
      await hit(X, p3.x, "peek ✕ (the dialog fills the screen)");
    }
    const g3 = await peekGone(X);
    check(
      g3.v !== null,
      `${where}: the peek closes by ${dim ? "a tap on its dim layer" : "its ✕ (no dim layer is free on this screen)"}`,
      `${g3.v ? g3.ms : "never"} ms`,
    );
    await asBefore("after W2's peek");

    // "Open its chat" in the peek's foot is his way into the ticket.
    await tapAct(X, FEED2, W1.n, "full");
    const r4 = await peekReady(X);
    const o = (r4.v ?? (await peekOf(X.page))).open;
    if (o) {
      await hit(X, o, "peek Open its chat");
    }
    const signs = {
      tabId: "tab-a2signs",
      has: [SIGNS_ASK, "Step one of the aisle signs"],
      hasNot: ["All twelve signs are printed large", "Quiet so far."],
    };
    const r5 = await until(async () => {
      const v = await chatView(X.page, signs);
      return v.view === "ticket" && v.active === "tab-a2signs" && v.has.every(Boolean) ? v : null;
    }, 6000);
    const v5 = r5.v ?? (await chatView(X.page, signs));
    check(
      !!o && r5.v !== null && !v5.hasNot.some(Boolean) && !(await peekOf(X.page)).shown,
      `${where}: "Open its chat" closes the peek and puts the ticket's own chat on screen`,
      `button=${!!o} ${r5.v ? r5.ms : "never"} ms; view=${v5.view} active=${v5.active}`,
    );
    const way = await goBack(X);
    await asBefore(`back (${way ?? "no way found"})`);
    await clearComposer(X);
  }
});

// ── foreign-key (check 4): a key the page does not list for the area, written into a button by script ──
await step("foreign-key", async () => {
  for (const X of [D3, Q3]) {
    const where = whereOf(X);
    await toArea2(X);
    for (const [what, forge] of [
      [
        "a Full answer added under W3 with W3's own ⟦FROM⟧ key (Area one's ticket)",
        (key, w3, w1) => {
          const find = (w) =>
            [...document.querySelectorAll("#messages .msg")]
              .filter((m) => m.textContent.includes(w))
              .at(-1);
          const ans = find(w3);
          const end = [...document.querySelectorAll("#messages .report-end")].find(
            (e) => ans.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING,
          );
          const proto = document.querySelector("#messages .report-full");
          const b = proto.cloneNode(true);
          b.setAttribute("data-report-full", key);
          end.querySelector(".report-acts").appendChild(b);
          return end.getAttribute("data-report-key");
        },
        W3,
      ],
      [
        "W1's own Full answer with its attribute changed to that key",
        (key, w3, w1) => {
          const ans = [...document.querySelectorAll("#messages .msg")]
            .filter((m) => m.textContent.includes(w1))
            .at(-1);
          const end = [...document.querySelectorAll("#messages .report-end")].find(
            (e) => ans.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING,
          );
          end.querySelector(".report-full").setAttribute("data-report-full", key);
          return end.getAttribute("data-report-key");
        },
        W1,
      ],
    ]) {
      await X.page.evaluate(() => {
        window.__fullTaps = [];
      });
      const side0 = sideState();
      const book0 = await X.page.evaluate(() => {
        try {
          return (
            JSON.parse(
              JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["areas:book"] ?? "{}",
            ).chats ?? null
          );
        } catch {
          return null;
        }
      });
      // Bring the target's buttons on screen first (a scroll may repaint), then forge, then tap at once.
      await scrollTo(X.page, FEED2, what.startsWith("W1") ? W1.n : W3.n, "answer", 40);
      const repKey = await X.page.evaluate(
        `(${forge.toString()})(${JSON.stringify(KEY_W3)}, ${JSON.stringify(W3.answer)}, ${JSON.stringify(W1.answer)})`,
      );
      const n = what.startsWith("W1") ? W1.n : W3.n;
      const s = await probe(X.page, FEED2);
      const a = exIn(s, n)?.acts.find((x) => x.shown);
      check(
        a?.full?.key === KEY_W3,
        `${where}: (the scene) ${what}`,
        `report ${repKey}; button key ${a?.full?.key}`,
      );
      if (!a?.full) {
        continue;
      }
      await hit(X, a.full.box, "forged");
      await X.page.waitForTimeout(1500);
      const taps = await X.page.evaluate(() => window.__fullTaps.slice());
      const v = await chatView(X.page, {
        tabId: "tab-a1parts",
        hasNot: ["Two suppliers can deliver the bolts"],
      });
      const book1 = await X.page.evaluate(() => {
        try {
          return (
            JSON.parse(
              JSON.parse(localStorage.getItem("tinker.uiChoices") || "{}")["areas:book"] ?? "{}",
            ).chats ?? null
          );
        } catch {
          return null;
        }
      });
      check(
        taps.length === 1 && taps[0] === KEY_W3,
        `${where}: the tap reached the forged button`,
        JSON.stringify(taps),
      );
      const pk = await peekOf(X.page);
      check(
        v.view === "mega" && v.active === "tab-a2root" && !v.hasNot[0] && !pk.shown,
        `${where}: nothing opens: no answer peek, the page stays on Area two's mega-chat`,
        `view=${v.view} active=${v.active} parts list rows=${v.hasNot[0]} peek=${pk.shown}`,
      );
      const side1 = sideState();
      check(
        sideSame(side0, side1) &&
          JSON.stringify(book0) === JSON.stringify(book1) &&
          book1?.[KEY_W3] === "area-one",
        `${where}: nothing is filed (the parts list still belongs to Area one), sent or marked`,
        `${sideDiff(side0, side1)}; page book ${JSON.stringify(book0) === JSON.stringify(book1) ? "same" : "CHANGED"}, ${KEY_W3.split(":").at(-1)} → ${book1?.[KEY_W3]}`,
      );
    }
    // The forged markup goes away with a reload.
    await reloadPage(X, FEED2);
  }
});

// ── gist (check 5): W1 dismissed by tap, W2 folded by the butler; the phone's lines give the title the room ──
await step("gist", async () => {
  const n0 = readPosts.length;
  await tapAct(D3, FEED2, W1.n, "read");
  const [d1, q1] = await Promise.all([
    until(async () => isFolded(await probe(D3.page, FEED2), W1.n), 3000, 50),
    until(async () => isFolded(await probe(Q3.page, FEED2), W1.n), 3000, 50),
  ]);
  check(
    d1.v === true && q1.v === true && readPosts.length - n0 === 1,
    "W1 dismissed by a tap: folded on both pages",
    `${d1.ms} / ${q1.ms} ms, ${readPosts.length - n0} POST`,
  );
  const list = await runTool(ROOT2, ["report", "list", "--json"]);
  const k2 = (reportsJson(list) ?? []).find((r) => String(r.label).includes(W2.from))?.key ?? null;
  const col = k2
    ? await runTool(ROOT2, ["report", "collapse", k2, "--why", "obsolete", "--note", NOTE2])
    : { code: -1, out: [], err: ["no key"] };
  const [d2, q2] = await Promise.all([
    until(async () => isFolded(await probe(D3.page, FEED2), W2.n), 3000, 50),
    until(async () => isFolded(await probe(Q3.page, FEED2), W2.n), 3000, 50),
  ]);
  check(
    col.code === 0 && d2.v === true && q2.v === true,
    "W2 folded by the butler's report collapse --why obsolete --note: folded on both pages",
    `exit ${col.code}; ${d2.ms} / ${q2.ms} ms`,
  );
  for (const X of [D3, Q3]) {
    const where = whereOf(X);
    await moveAway(X);
    const s = await probe(X.page, FEED2);
    // 2. a folded report has no buttons; the open ones keep theirs.
    const fullShown = s.acts.filter((a) => a.shown && a.full).map((a) => a.owner);
    check(
      [W1, W2].every((w) => W(s, w).acts.every((a) => !a.shown)) &&
        JSON.stringify(fullShown) === "[1]",
      `${where}: the folded reports show no buttons; Full answer shows only under the open command report`,
      `Full answer under ${JSON.stringify(fullShown)}`,
    );
    for (const [w, label, want] of [
      [W1, "his dismissed wake", { title: TASK1, what: "the task line" }],
      [
        W2,
        "the butler's fold",
        { title: W2.title, what: "the answer's title", why: "obsolete", note: NOTE2 },
      ],
    ]) {
      const F = await checkWakeFold(X, w, label, want);
      if (!F) {
        continue;
      }
      const [pt, pf, pm] = F.parts;
      if (X.phone) {
        const share = pt.w / F.contentW;
        check(
          share >= 0.6 - 0.005,
          `${where}: ${label}: the title has at least 60 % of the line's width`,
          `title ${r0(pt.w)} px of ${r0(F.contentW)} (content box) = ${Math.round(share * 100)} %; of the whole line ${r0(F.box.w)} px = ${Math.round((pt.w / F.box.w) * 100)} %; title ${JSON.stringify(F.title)} cut=${F.titleCut}`,
        );
        check(
          !F.timeShown && pm.w === 0,
          `${where}: ${label}: no time shown`,
          `time shown=${F.timeShown} w=${r0(pm.w)} text ${JSON.stringify(F.time)}`,
        );
        check(
          !!pf && pf.w >= 24 && F.from.includes(w.from) && (!F.fromCut || F.fromTo === "ellipsis"),
          `${where}: ${label}: it still names the ticket (cut with an ellipsis if it must)`,
          `from ${JSON.stringify(F.from)} ${r0(pf?.w)} px, cut=${F.fromCut} (${F.fromTo})`,
        );
        const why = F.why ? "the word sits between" : "";
        console.log(
          `  phone: ${label}: title ${r0(pt.x)}-${r0(pt.r)}, from ${r0(pf.x)}-${r0(pf.r)}, line ${r0(F.box.x)}-${r0(F.box.r)} ${why}`,
        );
      } else {
        check(
          F.timeShown &&
            /\b\d{1,2}[:.]\d{2}\b/.test(F.time) &&
            pt.w > 0 &&
            pf.w > 0 &&
            pm.w > 0 &&
            !F.titleCut,
          `${where}: ${label}: at 1600 px the line is as in round 2 (title whole, ticket, time)`,
          `title ${r0(pt.w)} from ${r0(pf.w)} time ${r0(pm.w)} ${JSON.stringify(F.time)}`,
        );
      }
    }
    await scrollFoldTo(X, TASK1, X.phone ? 60 : 40);
    await moveAway(X);
    if (X.phone) {
      await shot(X, "gist");
    } else {
      await shot(X, "gist");
    }
  }
  for (const X of [D3, Q3]) {
    await X?.ctx.close();
  }
  D3 = null;
  Q3 = null;
});
console.log(`\nthe sweep's section:\n${sweepSection.join("\n") || "(none)"}`);
console.log(`the ticket tool's gateway calls: ${JSON.stringify(toolCalls)}`);

// ══ FORK 2026-12-13 (response receipts): unseen → glimpsed after the dwell, the Read tick on every device, Dismiss ══
// reads and folds, a butler's fold is "not read by you", a new answer is unread again, an offline tick sends once.
const RECEIPTS_FILE = join(PDIR, "_receipts.json");
/** A row's words as the page reads them (report-acts.ts rowText): its text blocks joined by newlines. */
const rowWordsOf = (r) =>
  (Array.isArray(r?.content) ? r.content : [])
    .filter((b) => b?.type === "text")
    .map((b) => String(b.text ?? ""))
    .join("\n");
/** A clean slate for the receipt steps: no receipt, no fold (throwaway data in the run's scratch). */
async function resetReceipts() {
  rmSync(RECEIPTS_FILE, { force: true });
  rmSync(READ_FILE, { force: true });
  await sleep(700);
}
const receiptsOnDisk = () => {
  try {
    return JSON.parse(readFileSync(RECEIPTS_FILE, "utf8"));
  } catch {
    return null;
  }
};
/** Every report node of the feed (not a copy in a folded body): its key, folded or not, hint, tick, box. */
const reportNodes = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#messages [data-report-key]")]
      .filter((n) => !n.closest(".report-body"))
      .map((n) => {
        const r = n.getBoundingClientRect();
        const tick = n.querySelector("input[data-report-tick]");
        const tb = tick?.closest("label")?.getBoundingClientRect();
        const read = n.querySelector(".report-read")?.getBoundingClientRect();
        const line = n.querySelector(".report-folded")?.getBoundingClientRect();
        const hints = n.querySelectorAll(".report-receipt");
        return {
          key: n.dataset.reportKey,
          folded: n.classList.contains("report-fold"),
          hints: hints.length,
          hint: hints[0]?.getAttribute("data-receipt") ?? null,
          hintText: hints[0]?.textContent ?? null,
          ticked: tick ? tick.checked : null,
          err: n.querySelector(".report-err")?.textContent ?? null,
          box: { y: r.top, b: r.bottom },
          tick: tb ? { x: tb.left, y: tb.top, w: tb.width, h: tb.height } : null,
          read: read ? { x: read.left, y: read.top, w: read.width, h: read.height } : null,
          line: line ? { x: line.left, y: line.top, w: line.width, h: line.height } : null,
          acts: (() => {
            const a = n.querySelector(".report-acts");
            if (!a) {
              return null;
            }
            const kids = [...a.children].map((c) => c.getBoundingClientRect());
            const mid = (k) => (k.top + k.bottom) / 2;
            const first = kids[0];
            const rows = kids.every((k) => mid(k) > first.top && mid(k) < first.bottom) ? 1 : 2;
            return { rows };
          })(),
        };
      }),
  );
const nodeOf = async (X, key) => (await reportNodes(X.page)).find((x) => x.key === key) ?? null;
const bodiesSince = (t0) => receiptBodies.filter((b) => b.at >= t0);
/** His receipt on `key` in the store, whichever form of the root's session key the page wrote. */
const diskReceipt = (key) =>
  Object.values(receiptsOnDisk()?.receipts ?? {}).find((byKey) => byKey?.[key])?.[key] ?? null;
async function freshMega(name, spec) {
  const X = await openPage(name, spec);
  await toArea1(X);
  await X.page.bringToFront();
  return X;
}
/** The first open report on screen with its tick inside the feed's pane (scrolled into view when needed). */
async function openReportInView(X) {
  let list = (await reportNodes(X.page)).filter((x) => !x.folded && x.tick);
  const target = list.at(-1);
  if (!target) {
    throw new Error(`${X.name}: no open report`);
  }
  await X.page.evaluate((k) => {
    [...document.querySelectorAll("#messages .report-end")]
      .find((n) => n.dataset.reportKey === k)
      ?.scrollIntoView({ block: "center" });
  }, target.key);
  await X.page.waitForTimeout(500);
  list = await reportNodes(X.page);
  return list.find((x) => x.key === target.key);
}
/** Taps one control of report `key` ("tick", "read", "line"), measured right before the tap; returns what was hit. */
async function tapReport(X, key, what) {
  await X.page.waitForTimeout(300);
  const n = await nodeOf(X, key);
  const b = n?.[what];
  if (!b) {
    throw new Error(`${X.name}: report ${key} has no ${what}`);
  }
  const x = b.x + b.w / 2;
  const y = b.y + b.h / 2;
  const under = await X.page.evaluate(
    ({ x, y }) => {
      const e = document.elementFromPoint(x, y);
      return e ? `${e.tagName.toLowerCase()}.${[...e.classList].join(".")}` : "nothing";
    },
    { x, y },
  );
  console.log(
    `  ${X.name}: tap ${what} of ${key.slice(0, 12)} at ${Math.round(x)},${Math.round(y)} on ${under}`,
  );
  if (X.phone) {
    await X.page.touchscreen.tap(x, y);
  } else {
    await X.page.mouse.click(x, y);
  }
  return under;
}
/** Exchange 2's answer ("Ordered from the near supplier"): its key, and its head scrolled to the pane's middle. */
const EX2_WORDS = "Ordered from the near supplier";
async function ex2HeadInView(X) {
  await X.page.evaluate((w) => {
    [...document.querySelectorAll("#messages .msg")]
      .filter((m) => m.textContent.includes(w))
      .at(-1)
      ?.scrollIntoView({ block: "center" });
  }, EX2_WORDS);
  await X.page.waitForTimeout(500);
  const ans = HIST.get(ROOT1).find(
    (r) => r.role === "assistant" && rowWordsOf(r).includes(EX2_WORDS),
  );
  return store.reportKeyOf(rowWordsOf(ans));
}
let RD = null; // the receipts' desktop page
let RQ = null; // the receipts' phone page

await step("receipts-glimpse", async () => {
  await resetReceipts();
  RD = await freshMega("rc-desktop", DESKTOP);
  RQ = await freshMega("rc-phone", PHONE);
  const focus = await RD.page.evaluate(() => [document.visibilityState, document.hasFocus()]);
  console.log(`  rc-desktop: visibility ${focus[0]}, hasFocus ${focus[1]}`);
  for (const X of [RD, RQ]) {
    const nodes = await reportNodes(X.page);
    check(
      nodes.length > 0 &&
        nodes.every((x) => x.hints === 1 && x.hint === "unseen" && x.ticked === false),
      `${X.name}: every report shows one "unseen" hint and an unticked Read box`,
      JSON.stringify(nodes.map((x) => [x.hints, x.hint, x.ticked])),
    );
  }
  // No trusted input on either page yet: no glimpse, however long the reports sit in view.
  const t0 = Date.now();
  await sleep(4_000);
  check(
    bodiesSince(t0).length === 0,
    "no input in 30 s: no glimpse is sent",
    `${bodiesSince(t0).length}`,
  );
  // One key press on the desktop page (a trusted input that changes nothing).
  // At the feed's bottom only the tail of the long last answer shows: no head is in view, no glimpse is due.
  // Exchange 2's head to the middle of the pane, then one key press (a trusted input that changes nothing).
  const key2 = await ex2HeadInView(RD);
  const t1 = Date.now();
  await RD.page.keyboard.press("Shift");
  const got = await until(() => bodiesSince(t1).length > 0, 8_000, 100);
  const sent = bodiesSince(t1);
  check(
    got.v === true && bodiesSince(t1).some((b) => b.key === key2),
    "after an input, the report whose head stays in view (exchange 2) is glimpsed",
    `${got.ms} ms ${JSON.stringify(bodiesSince(t1).map((b) => b.key))}`,
  );
  check(
    sent.length > 0 && sent.every((b) => b.state === "glimpsed") && sent[0].at - t1 >= 2_400,
    "the first glimpse comes after the 2.5 s dwell, never sooner",
    `${sent.length ? sent[0].at - t1 : "-"} ms`,
  );
  await sleep(3_000);
  const all = bodiesSince(t1);
  const perKey = new Map();
  for (const b of all) {
    perKey.set(b.key, (perKey.get(b.key) ?? 0) + 1);
  }
  check(
    [...perKey.values()].every((n) => n === 1),
    "one glimpse per key per page life",
    JSON.stringify([...perKey]),
  );
  for (const X of [RD, RQ]) {
    const r = await until(async () => {
      const nodes = await reportNodes(X.page);
      return [...perKey.keys()].every((k) => nodes.find((x) => x.key === k)?.hint === "glimpsed");
    }, 5_000);
    const nodes = await reportNodes(X.page);
    check(
      r.v === true && nodes.every((x) => x.hints === 1),
      `${X.name}: the glimpsed reports show "👁 glimpsed" (the phone too), one hint each`,
      JSON.stringify(nodes.map((x) => [x.key.slice(0, 10), x.hint, x.hints])),
    );
  }
  check(
    bodiesSince(t1).every((b) => typeof b.id === "string" && b.id.length >= 8),
    "each receipt carries an id",
  );
  // A redraw from a store event (an unrelated mark) adds no second hint and flips nothing.
  const before = await reportNodes(RD.page);
  store.setRead(PDIR, "agent:main:tinker:unrelated", "rp:zz", true, Date.now());
  await sleep(1_200);
  const after = await reportNodes(RD.page);
  check(
    JSON.stringify(after.map((x) => [x.key, x.hint, x.hints, x.ticked])) ===
      JSON.stringify(before.map((x) => [x.key, x.hint, x.hints, x.ticked])),
    "a redraw keeps every hint and tick as it was, one hint per report",
  );
  check(
    (await reportNodes(RQ.page)).every((x) => x.acts === null || x.acts.rows === 1),
    "rc-phone: the hint, the Read box, Dismiss and Discuss sit on one row",
    JSON.stringify((await reportNodes(RQ.page)).map((x) => x.acts?.rows)),
  );
  await moveAway(RD);
  await shot(RD, "receipts-glimpsed");
  await shot(RQ, "receipts-glimpsed");
});

await step("receipts-fast-scroll", async () => {
  await resetReceipts();
  for (const X of [RD, RQ]) {
    await X?.ctx.close();
  }
  RD = null;
  RQ = null;
  const F = await freshMega("rc-scroll", DESKTOP);
  const box = await F.page.evaluate(() => {
    const r = document.getElementById("messages").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height };
  });
  await F.page.mouse.move(box.x, box.y);
  const t0 = Date.now();
  for (let i = 0; i < 28; i++) {
    await F.page.mouse.wheel(0, i % 2 ? -box.h * 0.8 : box.h * 0.8);
    await sleep(150);
  }
  const during = bodiesSince(t0).length;
  await ex2HeadInView(F);
  check(
    during === 0,
    "scrolling faster than a screen a second: no glimpse",
    `${during} sent in ${Date.now() - t0} ms`,
  );
  const t1 = Date.now();
  await F.page.keyboard.press("Shift");
  const r = await until(() => bodiesSince(t1).length > 0, 8_000);
  check(r.v === true, "the feed at rest again: the glimpse comes", `${r.ms} ms`);
  await F.ctx.close();
});

await step("receipts-hidden-tab", async () => {
  await resetReceipts();
  const H = await freshMega("rc-hidden", DESKTOP);
  await ex2HeadInView(H);
  await H.page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  });
  const t0 = Date.now();
  await H.page.keyboard.press("Shift");
  await sleep(4_500);
  check(bodiesSince(t0).length === 0, "a hidden tab: no glimpse", `${bodiesSince(t0).length}`);
  await H.page.evaluate(() => {
    delete document.visibilityState;
  });
  const t1 = Date.now();
  await H.page.keyboard.press("Shift");
  const r = await until(() => bodiesSince(t1).length > 0, 8_000);
  check(r.v === true, "visible again: the glimpse comes", `${r.ms} ms`);
  await H.ctx.close();
});

await step("receipts-tick", async () => {
  await resetReceipts();
  RD = await freshMega("rc-tick-desktop", DESKTOP);
  RQ = await freshMega("rc-tick-phone", PHONE);
  const target = await openReportInView(RD);
  const t0 = Date.now();
  await tapReport(RD, target.key, "tick");
  await sleep(250);
  const now = await nodeOf(RD, target.key);
  check(
    now?.ticked === true && now.hint === "read" && !now.folded,
    "desktop: the tick shows at once, the hint reads ✓ read, the report stays open",
    JSON.stringify(now && [now.ticked, now.hint, now.folded]),
  );
  const reads = () => bodiesSince(t0).filter((b) => b.key === target.key && b.state === "read");
  await until(() => reads().length > 0, 3_000);
  check(reads().length === 1, "one POST read for the tick", `${reads().length}`);
  const onPhone = await until(async () => (await nodeOf(RQ, target.key))?.ticked === true, 5_000);
  const q = await nodeOf(RQ, target.key);
  check(
    onPhone.v === true && q.hint === "read" && !q.folded,
    "the phone (another device) shows it ticked and read, still open",
    `${onPhone.ms} ms`,
  );
  check(diskReceipt(target.key)?.state === "read", "_receipts.json holds his read for that key");
  await moveAway(RD);
  await shot(RD, "receipts-ticked");
  await RQ.page.evaluate((k) => {
    [...document.querySelectorAll("#messages .report-end")]
      .find((n) => n.dataset.reportKey === k)
      ?.scrollIntoView({ block: "center" });
  }, target.key);
  await RQ.page.waitForTimeout(400);
  await shot(RQ, "receipts-ticked");
  // Untick on the phone: the Undo, on both devices.
  const t1 = Date.now();
  await tapReport(RQ, target.key, "tick");
  const un = await until(async () => (await nodeOf(RD, target.key))?.ticked === false, 5_000);
  const d = await nodeOf(RD, target.key);
  check(
    un.v === true && d.hint !== "read" && bodiesSince(t1).some((b) => b.state === "none"),
    "unticking on the phone undoes it on the desktop too (POST none)",
    JSON.stringify([d && [d.ticked, d.hint], bodiesSince(t1).map((b) => b.state)]),
  );
});

await step("receipts-dismiss", async () => {
  const target = await openReportInView(RQ);
  const t0 = Date.now();
  await tapReport(RQ, target.key, "read");
  const folded = await until(async () => (await nodeOf(RD, target.key))?.folded === true, 5_000);
  const q = await nodeOf(RQ, target.key);
  const d = await nodeOf(RD, target.key);
  check(
    q?.folded && q.hint === "read" && folded.v && d.hint === "read",
    "Dismiss on the phone folds the report on both devices, its line reads ✓ read",
    JSON.stringify([q?.folded, q?.hint, d?.folded, d?.hint]),
  );
  check(
    bodiesSince(t0).filter((b) => b.key === target.key).length === 0 &&
      diskReceipt(target.key)?.state === "read",
    "the read receipt came with the fold (POST read), not as a second request",
  );
  await shot(RQ, "receipts-dismissed");
  await moveAway(RD);
  await shot(RD, "receipts-dismissed");
  // He opens the folded line on the desktop: the fold goes, the tick stays.
  await tapReport(RD, target.key, "line");
  const opened = await until(async () => (await nodeOf(RQ, target.key))?.folded === false, 5_000);
  const d2 = await nodeOf(RD, target.key);
  const q2 = await nodeOf(RQ, target.key);
  check(
    opened.v && !d2.folded && d2.ticked === true && q2.ticked === true,
    "opening the folded line keeps the Read tick on both devices",
    JSON.stringify([d2.folded, d2.ticked, q2.folded, q2.ticked]),
  );
  await moveAway(RD);
  await shot(RD, "receipts-reopened");
});

await step("receipts-butler-fold", async () => {
  await resetReceipts();
  await RD.page.reload({ waitUntil: "domcontentloaded" });
  await waitFeed(RD.page, FEED1, "rc reload");
  await RD.page.waitForTimeout(2_500);
  await RQ.page.reload({ waitUntil: "domcontentloaded" });
  await waitFeed(RQ.page, FEED1, "rc reload");
  await RQ.page.waitForTimeout(2_500);
  const nodes = await reportNodes(RD.page);
  const target = nodes.filter((x) => !x.folded).at(0);
  const r = await runTool(ROOT1, ["report", "collapse", target.key, "--why", "obsolete"]);
  check(r.code === 0, "the butler's report collapse folds it", r.err.join(" "));
  const f = await until(async () => (await nodeOf(RD, target.key))?.folded === true, 5_000);
  const d = await nodeOf(RD, target.key);
  check(
    f.v && d.hints === 1 && d.hint === "unseen" && /not read by you/.test(d.hintText ?? ""),
    'a butler\'s fold says "not read by you"',
    JSON.stringify([d.hint, d.hintText]),
  );
  check(
    receiptsOnDisk() === null || !diskReceipt(target.key),
    "the butler's fold wrote no receipt",
  );
  const list = await runTool(ROOT1, ["report", "list", "--all", "--json"]);
  const row = reportsJson(list)?.find((x) => x.key === target.key);
  check(
    row?.state === "collapsed" && row.receipt === "unseen",
    "report list --json: collapsed, receipt unseen",
    JSON.stringify(row && [row.state, row.receipt]),
  );
  await RD.page.evaluate((k) => {
    [...document.querySelectorAll("#messages .report-fold")]
      .find((n) => n.dataset.reportKey === k)
      ?.scrollIntoView({ block: "center" });
  }, target.key);
  await moveAway(RD);
  await shot(RD, "receipts-butler-fold");
  await RQ.page.evaluate((k) => {
    [...document.querySelectorAll("#messages .report-fold")]
      .find((n) => n.dataset.reportKey === k)
      ?.scrollIntoView({ block: "center" });
  }, target.key);
  await RQ.page.waitForTimeout(400);
  await shot(RQ, "receipts-butler-fold");
});

await step("receipts-new-answer", async () => {
  await resetReceipts();
  // Exchange 2's answer, one row: its key is the store's reportKeyOf over its words (the page's own key).
  const rows = HIST.get(ROOT1);
  const ans = rows.find(
    (x) => x.role === "assistant" && rowWordsOf(x).includes("Ordered from the near supplier"),
  );
  const oldText = rowWordsOf(ans);
  const oldKey = store.reportKeyOf(oldText);
  store.setReceipt(PDIR, ROOT1, oldKey, "read", Date.now(), { id: "rc-test-old-0001" });
  await RD.page.reload({ waitUntil: "domcontentloaded" });
  await waitFeed(RD.page, FEED1, "rc reload");
  await RD.page.waitForTimeout(2_500);
  const was = await nodeOf(RD, oldKey);
  check(
    was?.ticked === true && was.hint === "read",
    "the old answer shows read",
    JSON.stringify(was && [was.ticked, was.hint]),
  );
  ans.content = [{ type: "text", text: `${oldText}\n\nUpdate: the washers came too.` }];
  const newKey = store.reportKeyOf(rowWordsOf(ans));
  await RD.page.reload({ waitUntil: "domcontentloaded" });
  await waitFeed(RD.page, FEED1, "rc reload");
  await RD.page.waitForTimeout(2_500);
  const now = await nodeOf(RD, newKey);
  check(
    newKey !== oldKey &&
      now &&
      now.ticked === false &&
      now.hint !== "read" &&
      !(await nodeOf(RD, oldKey)),
    "a new answer text is a new key: unread again, the old receipt does not apply",
    JSON.stringify(now && [now.ticked, now.hint]),
  );
  await RD.page.evaluate((k) => {
    [...document.querySelectorAll("#messages .report-end")]
      .find((n) => n.dataset.reportKey === k)
      ?.scrollIntoView({ block: "center" });
  }, newKey);
  await moveAway(RD);
  await shot(RD, "receipts-new-answer");
  ans.content = [{ type: "text", text: oldText }];
});

await step("receipts-offline", async () => {
  await resetReceipts();
  await RD.page.reload({ waitUntil: "domcontentloaded" });
  await waitFeed(RD.page, FEED1, "rc reload");
  await RD.page.waitForTimeout(2_500);
  const target = await openReportInView(RD);
  await RD.ctx.setOffline(true);
  const t0 = Date.now();
  await tapReport(RD, target.key, "tick");
  await sleep(1_500);
  const n = await nodeOf(RD, target.key);
  const queue = await RD.page.evaluate(() =>
    JSON.parse(localStorage.getItem("report-receipts:queue") || "[]"),
  );
  const mine = queue.filter((q) => q.key === target.key && q.state === "read");
  check(
    n?.ticked === true && !n.err && mine.length === 1,
    "offline: the tick shows, no error, one read waits in the queue",
    JSON.stringify([n?.ticked, n?.err, mine.length]),
  );
  check(
    bodiesSince(t0).filter((b) => b.key === target.key).length === 0,
    "offline: nothing reached the server",
  );
  await RD.ctx.setOffline(false);
  await RD.page.evaluate(() => window.dispatchEvent(new Event("online")));
  const r = await until(() => diskReceipt(target.key)?.state === "read", 8_000);
  await sleep(1_500);
  const reads = bodiesSince(t0).filter((b) => b.key === target.key && b.state === "read");
  check(r.v === true, "back online: the read reaches the store", `${r.ms} ms`);
  check(
    reads.length >= 1 && new Set(reads.map((b) => b.id)).size === 1 && reads[0].id === mine[0].id,
    "it went with the queued id (a resend would carry the same one)",
    JSON.stringify(reads.map((b) => b.id)),
  );
  check(
    Object.keys(receiptsOnDisk()?.ids ?? {}).filter((id) => id === mine[0].id).length === 1 &&
      apiLog.filter((l) => /receipt .* read now=read/.test(l)).length >= 1,
    "the store took that id once",
  );
  const left = await RD.page.evaluate(() =>
    JSON.parse(localStorage.getItem("report-receipts:queue") || "[]"),
  );
  check(left.length === 0, "the queue is empty", JSON.stringify(left));
  for (const X of [RD, RQ]) {
    await X?.ctx.close();
  }
  RD = null;
  RQ = null;
});

// ══ mega-chat subjects (FORK 2026-12-17, tinker-ui.md §5.8CA) ══
// Area one's mega-chat becomes one subject's story: his ask, the butler's "on it", an answer about another subject, a
// rework wake, then (step subject-final) the wake that brings the result. The butler ends each answer with its subject
// marker. Steps: subject-before (chips, no marker), subject-final (his prompt, one bar, the final), subject-bar-open,
// subject-dismissed (one faint line, the message above it last), subject-faint-open. Pictures report-<desktop|phone>-
// subject-<before|final|bar-open|dismissed|faint-open>.png.
const SJ = { id: "t-mxparts0001", other: "t-mxlunch0001" };
const SUBJ_ASK = "Order the bolts and washers for the new shelves, please.";
const SUBJ_ON_IT = "On it. A worker has the order and checks both suppliers.";
const SUBJ_LUNCH_ASK = "What is on the lunch menu on Friday?";
const SUBJ_LUNCH = "Pasta with tomato and a green salad.";
const SUBJ_REWORK =
  "The worker stopped short: it priced the bolts but forgot the washers. I sent it back for rework.";
const SUBJ_FINAL =
  "The bolts and washers are ordered from the second supplier; they arrive on Tuesday.";
const subjectRows = (withFinal) => [
  row("user", SUBJ_ASK, ago(30)),
  row(
    "assistant",
    `**Atlas:** ${SUBJ_ON_IT}\n\n${fence("points", ["Bolt order taken on"])}\n\n⟦subject:${SJ.id}⟧`,
    ago(29),
  ),
  row("user", SUBJ_LUNCH_ASK, ago(26)),
  row(
    "assistant",
    `**Atlas:** ${SUBJ_LUNCH}\n\n${fence("points", ["Friday lunch: pasta"])}\n\n⟦subject:${SJ.other}⟧`,
    ago(25),
  ),
  row("user", "⟦AGENT:🔩 the parts list⟧ The ticket the parts list finished its turn.", ago(20)),
  row(
    "assistant",
    `**Atlas:** ${SUBJ_REWORK}\n\n${fence("points", ["Bolt order sent back for rework"])}\n⟦subject:${SJ.id}⟧\n`,
    ago(19),
  ),
  ...(withFinal
    ? [
        row(
          "user",
          "⟦AGENT:🔩 the parts list⟧ The ticket the parts list finished its turn again.",
          ago(8),
        ),
        row(
          "assistant",
          `**Atlas:** ${SUBJ_FINAL}\n\n${fence("points", ["Bolts and washers ordered", "Delivery on Tuesday"])}\n\n   ⟦subject:${SJ.id} final⟧  `,
          ago(7),
        ),
      ]
    : []),
];
const subjectCard = (id, title, icon, color, state) => ({
  id,
  area: "area-one",
  title,
  state,
  line: "",
  steps: [],
  icon,
  color,
  createdAt: ago(30),
  changedAt: ago(7),
});
function subjectScene(withFinal) {
  HIST.set(ROOT1, subjectRows(withFinal));
  subjectFeed = {
    v: 1,
    now: Date.now(),
    seenAt: Date.now(),
    areas: [{ id: "area-one", name: "Area one" }],
    families: [],
    cards: [
      subjectCard(SJ.id, "Bolts and washers order", "🔩", "#2e7d6b", "going"),
      subjectCard(SJ.other, "Friday lunch", "🍝", "#b5651d", "done"),
    ],
  };
}
/** Area one's mega-chat on screen, showing `last` (words of its last answer). */
async function toSubjects(X, last) {
  await X.page.evaluate(() =>
    document.querySelector('#tab-bar-scroll .area-tab[data-area-id="area-one"]')?.click(),
  );
  const r = await until(
    () =>
      X.page.evaluate(
        (w) =>
          [...document.querySelectorAll("#messages .msg")].some((m) => m.textContent.includes(w)),
        last,
      ),
    15_000,
    200,
  );
  if (!r.v) {
    throw new Error(`${X.name}: the subject feed never showed "${last}"`);
  }
  await ensurePanel(X, false);
  // the board's read (names and icons) lands a moment after the chat
  await until(
    () =>
      X.page.evaluate(
        () =>
          !!document
            .querySelector("#messages [data-subject] .subject-name")
            ?.textContent?.includes("Bolts"),
      ),
    8_000,
    200,
  );
  await X.page.waitForTimeout(600);
}
/** What the subject steps read in the page, in one pass. */
const subjectProbe = (X) =>
  X.page.evaluate(
    ({ ask, onIt, lunch, rework, fin }) => {
      const pane = document.getElementById("messages");
      const kids = [...pane.children];
      const top = (el) => {
        while (el && el.parentElement && el.parentElement !== pane) {
          el = el.parentElement;
        }
        return el;
      };
      const shown = (el) => !!el && el.checkVisibility();
      const msgOf = (t) =>
        [...pane.querySelectorAll(".msg")].find(
          (m) => m.textContent.includes(t) && !m.closest(".subject-bar-body, .report-body"),
        ) ?? [...pane.querySelectorAll(".msg")].find((m) => m.textContent.includes(t));
      const at = (el) => (el ? kids.indexOf(top(el)) : -1);
      const box = (el) => {
        const r = el?.getBoundingClientRect();
        return r ? { l: r.left, t: r.top, w: r.width, h: r.height } : null;
      };
      const bars = [...pane.querySelectorAll(".subject-bar")];
      const faints = [...pane.querySelectorAll(".subject-faint")];
      const chips = [...pane.querySelectorAll(".subject-chip")].filter(shown);
      const visibleMsgs = [...pane.querySelectorAll(".msg")].filter(shown);
      const ends = [...pane.querySelectorAll(".report-end")].filter(
        (n) => !n.closest(".subject-bar-body, .report-body"),
      );
      const els = {
        ask: msgOf(ask),
        onIt: msgOf(onIt),
        lunch: msgOf(lunch),
        rework: msgOf(rework),
        fin: msgOf(fin),
      };
      return {
        marker: pane.textContent.includes("⟦subject"),
        chips: chips.map((c) => ({
          name: c.querySelector(".subject-name")?.textContent ?? "",
          icon: c.querySelector(".subject-icon")?.textContent ?? "",
          subject: c.dataset.subject,
          kind: c.classList.contains("subject-chip--prompt") ? "prompt" : "answer",
          box: box(c),
          oneLine: c.getBoundingClientRect().height < 32,
          cut:
            c.querySelector(".subject-name").scrollWidth >
            c.querySelector(".subject-name").clientWidth,
        })),
        bars: bars.map((b) => ({
          text: b.textContent.replace(/\s+/g, " ").trim(),
          open: b.getAttribute("aria-expanded") === "true",
          at: at(b),
          box: box(b),
          bodyShown: shown(b.parentElement.querySelector(".subject-bar-body")),
        })),
        faints: faints.map((f) => {
          const line = f.querySelector(".subject-faint-line");
          return {
            text: line.textContent.replace(/\s+/g, " ").trim(),
            opacity: Number(getComputedStyle(line).opacity),
            border: getComputedStyle(line).borderTopStyle,
            bg: getComputedStyle(line).backgroundColor,
            box: box(line),
            at: at(f),
          };
        }),
        pos: Object.fromEntries(Object.entries(els).map(([k, el]) => [k, at(el)])),
        vis: Object.fromEntries(Object.entries(els).map(([k, el]) => [k, shown(el)])),
        lastVisible: visibleMsgs.at(-1)?.textContent.slice(0, 80) ?? "",
        finalActs: ends.length,
        width: innerWidth,
      };
    },
    { ask: SUBJ_ASK, onIt: SUBJ_ON_IT, lunch: SUBJ_LUNCH, rework: SUBJ_REWORK, fin: SUBJ_FINAL },
  );
let SD = null; // the subject steps' desktop page
let SPh = null; // and their phone
async function subjectPages(last) {
  for (const X of [SD, SPh]) {
    await X?.ctx.close();
  }
  SD = await openPage("subjects-desktop", DESKTOP);
  SPh = await openPage("subjects-phone", PHONE);
  for (const X of [SD, SPh]) {
    await toSubjects(X, last);
  }
}
async function scrollToBottom(X) {
  await X.page.evaluate(() => {
    const p = document.getElementById("messages");
    p.scrollTop = p.scrollHeight;
  });
  await X.page.waitForTimeout(500);
}

await step("subject-before", async () => {
  subjectScene(false);
  await subjectPages(SUBJ_REWORK);
  for (const X of [SD, SPh]) {
    const s = await subjectProbe(X);
    check(!s.marker, `${X.name}: no ⟦subject marker anywhere in the feed`);
    check(
      s.bars.length === 0 && s.faints.length === 0,
      `${X.name}: no bar and no faint line before the final`,
    );
    const parts = s.chips.filter((c) => c.subject === SJ.id);
    check(
      parts.length === 4 && parts.filter((c) => c.kind === "prompt").length === 2,
      `${X.name}: the subject's chip on his prompt, the wake and both answers`,
      JSON.stringify(parts.map((c) => c.kind)),
    );
    check(
      parts.every((c) => c.name === "Bolts and washers order" && c.icon === "🔩"),
      `${X.name}: the chip shows the card's icon and title from the board`,
      JSON.stringify(parts[0]),
    );
    check(
      s.chips.some((c) => c.subject === SJ.other && c.name === "Friday lunch"),
      `${X.name}: the other subject has its own chip`,
    );
    check(
      s.pos.ask < s.pos.onIt && s.pos.onIt < s.pos.lunch && s.pos.lunch < s.pos.rework,
      `${X.name}: every message where it was written`,
      JSON.stringify(s.pos),
    );
    if (X.phone) {
      check(
        s.chips.every((c) => c.oneLine && c.box.l >= 0 && c.box.l + c.box.w <= s.width),
        "phone: every chip is one line inside the screen",
        JSON.stringify(s.chips.map((c) => c.box)),
      );
    }
    await scrollToBottom(X);
    await shot(X, "subject-before");
  }
});

await step("subject-final", async () => {
  subjectScene(true);
  await subjectPages(SUBJ_FINAL);
  for (const X of [SD, SPh]) {
    const s = await subjectProbe(X);
    check(!s.marker, `${X.name}: no ⟦subject marker, the final's included`);
    check(s.bars.length === 1, `${X.name}: one bar`, String(s.bars.length));
    const bar = s.bars[0] ?? { text: "", at: -1 };
    check(
      /Bolts and washers order/.test(bar.text) &&
        /4 earlier messages/.test(bar.text) &&
        bar.text.includes("🔩"),
      `${X.name}: the bar reads "▸ 🔩 <name> · 4 earlier messages"`,
      bar.text,
    );
    check(
      s.pos.lunch < s.pos.ask && s.pos.ask === bar.at - 1 && bar.at < s.pos.fin,
      `${X.name}: the other subject above; then his prompt, the bar, the final`,
      JSON.stringify({ ...s.pos, bar: bar.at }),
    );
    check(
      !s.vis.onIt && !s.vis.rework && s.vis.ask && s.vis.fin && !bar.bodyShown,
      `${X.name}: the interim answers and the wakes are inside the closed bar`,
      JSON.stringify(s.vis),
    );
    check(
      s.finalActs >= 2,
      `${X.name}: the final keeps its Dismiss / Discuss row (and lunch its own)`,
      String(s.finalActs),
    );
    if (X.phone) {
      check(
        bar.box && bar.box.h >= 40 && bar.box.l >= 0 && bar.box.l + bar.box.w <= s.width,
        "phone: the bar is a 40 px target inside the screen",
        JSON.stringify(bar.box),
      );
    }
    await scrollToBottom(X);
    await shot(X, "subject-final");
  }
});

await step("subject-bar-open", async () => {
  for (const X of [SD, SPh]) {
    if (!X) {
      throw new Error("subject-final did not run");
    }
    const bar = X.page.locator("#messages .subject-bar").first();
    await bar.scrollIntoViewIfNeeded();
    await (X.phone ? bar.tap() : bar.click());
    await X.page.waitForTimeout(700);
    let s = await subjectProbe(X);
    check(
      s.bars[0]?.open === true && s.bars[0]?.bodyShown && s.vis.onIt && s.vis.rework,
      `${X.name}: a tap opens the bar in place; the interim answers show`,
      JSON.stringify({ bar: s.bars[0], vis: s.vis }),
    );
    await X.page.evaluate(() =>
      document.querySelector("#messages .subject-bar")?.scrollIntoView({ block: "start" }),
    );
    await X.page.waitForTimeout(400);
    await shot(X, "subject-bar-open");
    await (X.phone ? bar.tap() : bar.click());
    await X.page.waitForTimeout(700);
    s = await subjectProbe(X);
    check(s.bars[0]?.open === false && !s.vis.rework, `${X.name}: a second tap closes it`);
  }
});

/** The checks of a dismissed cycle on page X. */
async function checkFaint(X, how) {
  const s = await subjectProbe(X);
  check(
    s.faints.length === 1 && s.bars.length === 0,
    `${X.name}: ${how}: prompt, bar and final are one faint line`,
    String(s.faints.length),
  );
  const f = s.faints[0] ?? {};
  check(
    /Bolts and washers order/.test(f.text ?? "") &&
      /Bolts and washers ordered/.test(f.text ?? "") &&
      (f.text ?? "").includes("🔩"),
    `${X.name}: the line reads "🔩 <name> · <the final's gist>"`,
    f.text,
  );
  check(
    f.opacity < 0.5 && f.border === "none" && /rgba\(0, 0, 0, 0\)|transparent/.test(f.bg ?? ""),
    `${X.name}: faint, no box`,
    JSON.stringify({ o: f.opacity, b: f.border, bg: f.bg }),
  );
  check(
    f.box && f.box.h >= 40 && f.box.l >= 0 && f.box.l + f.box.w <= s.width,
    `${X.name}: still a 40 px tap target on screen`,
    JSON.stringify(f.box),
  );
  check(
    s.lastVisible.includes(SUBJ_LUNCH) && !s.vis.ask && !s.vis.fin,
    `${X.name}: the message above it reads as the last thing`,
    s.lastVisible,
  );
}
/** The checks of an open cycle (prompt, closed bar, final) on page X. */
async function checkGroup(X, how) {
  const s = await subjectProbe(X);
  check(
    s.faints.length === 0 && s.bars.length === 1 && s.vis.ask && s.vis.fin && !s.vis.rework,
    `${X.name}: ${how}: the group is back (prompt, closed bar, final)`,
    JSON.stringify({ f: s.faints.length, b: s.bars.length, vis: s.vis }),
  );
}
const finalDismiss = (X) =>
  X.page
    .locator("#messages .report-end:not(.subject-bar-body .report-end) button[data-report-read]")
    .last();

await step("subject-dismissed", async () => {
  if (!SD || !SPh) {
    throw new Error("subject-final did not run");
  }
  await scrollToBottom(SD);
  const n0 = readPosts.length;
  await finalDismiss(SD).click();
  await until(
    () => SD.page.evaluate(() => !!document.querySelector("#messages .subject-faint")),
    6_000,
    150,
  );
  await SD.page.waitForTimeout(700);
  check(
    readPosts.length === n0 + 1,
    "desktop: Dismiss posts one read mark",
    String(readPosts.length - n0),
  );
  await checkFaint(SD, "his Dismiss");
  await scrollToBottom(SD);
  await shot(SD, "subject-dismissed");
  // the mark travels: the phone shows the same faint line with no tap of its own
  const r = await until(
    () => SPh.page.evaluate(() => !!document.querySelector("#messages .subject-faint")),
    8_000,
    150,
  );
  check(r.v === true, "phone: the Dismiss travels to the other page", `${r.ms} ms`);
  await SPh.page.waitForTimeout(500);
  await checkFaint(SPh, "travelled");
  await scrollToBottom(SPh);
  await shot(SPh, "subject-dismissed");
});

await step("subject-faint-open", async () => {
  if (!SD || !SPh) {
    throw new Error("subject-final did not run");
  }
  // the phone's own tap on the faint line opens the group; the desktop follows
  let n0 = readPosts.length;
  await SPh.page.locator("#messages .subject-faint-line").first().tap();
  await until(
    () => SPh.page.evaluate(() => !!document.querySelector("#messages .subject-bar")),
    6_000,
    150,
  );
  await SPh.page.waitForTimeout(700);
  check(
    readPosts.length === n0 + 1,
    "phone: the tap posts the open, as a folded report's line does",
    String(readPosts.length - n0),
  );
  await checkGroup(SPh, "one tap on the faint line");
  await scrollToBottom(SPh);
  await shot(SPh, "subject-faint-open");
  const r = await until(
    () => SD.page.evaluate(() => !!document.querySelector("#messages .subject-bar")),
    8_000,
    150,
  );
  check(r.v === true, "desktop: the open travels too", `${r.ms} ms`);
  await SD.page.waitForTimeout(500);
  await checkGroup(SD, "travelled");
  await scrollToBottom(SD);
  await shot(SD, "subject-faint-open");
  // and the phone's own Dismiss tap folds it again, its own open opens it again
  n0 = readPosts.length;
  await scrollToBottom(SPh);
  await finalDismiss(SPh).tap();
  await until(
    () => SPh.page.evaluate(() => !!document.querySelector("#messages .subject-faint")),
    6_000,
    150,
  );
  await SPh.page.waitForTimeout(500);
  check(
    readPosts.length === n0 + 1,
    "phone: its own Dismiss tap posts one read mark",
    String(readPosts.length - n0),
  );
  await checkFaint(SPh, "its own Dismiss");
  await SPh.page.locator("#messages .subject-faint-line").first().tap();
  await until(
    () => SPh.page.evaluate(() => !!document.querySelector("#messages .subject-bar")),
    6_000,
    150,
  );
  await SPh.page.waitForTimeout(500);
  await checkGroup(SPh, "its own open");
  for (const X of [SD, SPh]) {
    await X?.ctx.close();
  }
  SD = null;
  SPh = null;
});

// ── the end ──
console.log(`\nkeys: ${JSON.stringify(keys)}`);
console.log(`server log: ${apiLog.join(" | ") || "none"}`);
console.log(`console: ${consoleLines.slice(0, 20).join(" | ") || "none"}`);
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
