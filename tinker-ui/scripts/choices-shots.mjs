#!/usr/bin/env node
/**
 * choices-shots: proof of the choice buttons (a ```choices block in an agent's message, drawn as buttons whose tap
 * sends that text as the owner's next message, 2026-12-06), with no real gateway. It serves a built tinker-ui
 * through the same stand-in as mega2-shots.mjs (e2e/jev-chip/mock-gateway.mjs) and puts a Playwright WebSocket
 * route between the page and it (lights-shots' gatewayLine): the route answers `chat.history` from this script's
 * own transcript, takes `chat.send` (recorded, acked, its user row written to the transcript the way the gateway
 * persists it) and sends `chat` events for the streaming case. The stand-in itself is not changed.
 *
 *   node tinker-ui/scripts/choices-shots.mjs [--dist tinker-ui/dist] [--out /var/tmp/choices-shots] [--port 18995]
 *
 * Steps: draw-desktop, draw-phone, tap-sends, reload-restores, agent-row-does-not-answer, stream-pending, and
 * (review round 1, 2026-12-06) command-block-is-code and forged-card-does-nothing. Each prints PASS/FAIL lines with
 * what it saw; exit 1 on any FAIL. Writes choices-desktop, choices-desktop-live, choices-desktop-answered,
 * choices-desktop-dimmed, choices-phone, choices-phone-live, choices-phone-answered, choices-phone-dimmed,
 * choices-phone-tapped, choices-phone-reloaded, choices-agent-row, choices-stream-pending, choices-stream-closed,
 * choices-command-code and choices-forged-card PNGs. An option whose text differs from its label shows that text
 * under the label (`.choice-send`); every check reads the label without it.
 * CHROME=<path> picks the browser; default /usr/bin/google-chrome (no Playwright browser cache needed).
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
const OUT = resolve(arg("out", "/var/tmp/choices-shots"));
const PORT = Number(arg("port", "18995"));
const BASE = `http://127.0.0.1:${PORT}/tinker/`;
const CHROME =
  process.env.CHROME ||
  (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
mkdirSync(OUT, { recursive: true });

// The stand-in's one chat (mock-gateway.mjs SESSION): sessions.list and the hello name it.
const SESSION = "agent:main:tinker:jevchip1";

// ── results ──
const steps = [];
let current = null;
const check = (ok, what, detail = "") => {
  const line = `${ok ? "PASS" : "FAIL"}  ${current ? `${current.name}: ` : ""}${what}${detail ? `  (${detail})` : ""}`;
  console.log(line);
  current?.checks.push({ ok, line });
};
async function step(name, fn) {
  current = { name, checks: [], skipped: null };
  steps.push(current);
  console.log(`\n── ${name} ──`);
  try {
    await fn();
  } catch (e) {
    check(false, "the step threw", String(e?.message ?? e).split("\n")[0]);
  }
  current = null;
}

// ── the transcript ──
const t0 = Date.parse("2026-12-06T08:00:00Z");
let rowN = 0;
const row = (role, text, extra = {}) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: t0 + ++rowN * 60_000,
  __openclaw: { id: `c-${rowN}` },
  ...extra,
});
const fence = (lines) => ["```choices", ...lines, "```"].join("\n");

// Block 1, answered by a tap: the next owner row is exactly one option's send text.
const B1 = {
  question: "Shall I tag it?",
  options: [
    { label: "Tag it", send: "Tag the nightly build as v2026.12.6", rec: true },
    { label: "Not yet", send: "Not yet", rec: false },
  ],
};
const B1_ANSWER = B1.options[0].send;
// Block 2, answered by other text: no button chosen; its first option dimmed with its text line.
const B2 = {
  question: null,
  options: [
    { label: "Clear it now", send: "Clear the build cache now", rec: false },
    { label: "Keep it until Friday", send: "Keep it until Friday", rec: false },
  ],
};
// Block 3, live, the last message: a question, 4 options, one recommended, one long `label => text`.
const LONG = {
  label: "Wait for the slow end-to-end suite to finish, then merge it without asking me again",
  send: "Wait for the slow suite, then merge feat/lamp-colors into develop",
  rec: false,
};
const B3 = {
  question: "Merge the branch now?",
  options: [
    { label: "Merge now", send: "Merge feat/lamp-colors into develop now", rec: true },
    LONG,
    { label: "Show me the diff first", send: "Show me the diff first", rec: false },
    { label: "No", send: "No", rec: false },
  ],
};

function baseHistory() {
  rowN = 0;
  return [
    row("user", "Did the nightly build pass?"),
    row(
      "assistant",
      [
        "The nightly build passed on all three lanes.",
        "Two tests ran slow but stayed inside their budget.",
        "The report sits in the usual folder.",
        "",
        fence(["? Shall I tag it?", "* Tag it => Tag the nightly build as v2026.12.6", "Not yet"]),
      ].join("\n"),
    ),
    row("user", B1_ANSWER),
    row("assistant", "Tagged v2026.12.6."),
    row("user", "The build cache is full again."),
    row(
      "assistant",
      [
        "It holds last month's images too.",
        "",
        fence(["Clear it now => Clear the build cache now", "Keep it until Friday"]),
      ].join("\n"),
    ),
    row("user", "Neither, show me its size first."),
    row("assistant", "It holds 4.2 GB, most of it from the image tests."),
    row("user", "Is feat/lamp-colors ready?"),
    row(
      "assistant",
      [
        "The branch passed its checks and nobody has touched develop since this morning.",
        "I can merge it now or wait for the slow suite.",
        "",
        fence([
          "? Merge the branch now?",
          "* Merge now => Merge feat/lamp-colors into develop now",
          `${LONG.label} => ${LONG.send}`,
          "Show me the diff first",
          "No",
        ]),
      ].join("\n"),
    ),
  ];
}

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

/**
 * The route between a page and the stand-in. `history` is the transcript `chat.history` serves; `sends` records
 * every `chat.send`, whose user row lands in `history` with its idempotencyKey (the gateway persists the row and
 * serves the key, app.ts reconcileOutboxAgainst), so the page's outbox finds it and never replays it.
 */
function gatewayLine(history) {
  const line = { history, sends: [], sockets: new Set(), dials: 0 };
  line.install = (ctx) =>
    ctx.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${PORT}(?:[/?].*)?$`), (ws) => {
      line.dials++;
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
        const reply = (payload) =>
          ws.send(JSON.stringify({ type: "res", id: f.id, ok: true, payload }));
        if (f?.type === "req" && f.method === "chat.history") {
          const p = f.params ?? {};
          // An older page or a hole fill: this transcript has no seq window, so there is nothing more.
          const paged = p.beforeSeq !== undefined || p.afterSeq !== undefined;
          reply({
            sessionKey: String(p.sessionKey ?? SESSION),
            messages: paged ? [] : line.history,
          });
          return;
        }
        if (f?.type === "req" && f.method === "chat.send") {
          const p = f.params ?? {};
          line.sends.push(p);
          if (typeof p.message === "string") {
            line.history.push({
              role: "user",
              content: [{ type: "text", text: p.message }],
              timestamp: Date.now(),
              idempotencyKey: p.idempotencyKey,
              __openclaw: { id: `sent-${line.sends.length}` },
            });
          }
          reply({ runId: p.idempotencyKey, status: "started" });
          return;
        }
        server.send(m);
      });
      server.onMessage((m) => ws.send(m));
      ws.onClose(() => line.sockets.delete(ws));
    });
  line.event = (event, payload) => {
    for (const ws of line.sockets) {
      ws.send(JSON.stringify({ type: "event", event, payload }));
    }
  };
  return line;
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];
const contexts = new Set();

const DESKTOP = { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 };
const PHONE = {
  viewport: { width: 412, height: 915 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 2,
};

/** Runs `fn`; if the page stops answering, pauses it through CDP, prints the JS stack and throws (mega2-shots). */
async function guarded(page, what, fn, ms = 20_000) {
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
    const ev = await Promise.race([paused, new Promise((r) => setTimeout(() => r(null), 4000))]);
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

async function openPage(options, history, waitSel = "#messages .choices") {
  const line = gatewayLine(history);
  const ctx = await browser.newContext({ ...options });
  contexts.add(ctx);
  await line.install(ctx);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "warning" && m.text().startsWith("[choices]")) {
      choiceWarnings.push(m.text());
    }
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await waitForBlocks(page, "the first paint", waitSel);
  return { ctx, page, line };
}
const choiceWarnings = [];

/** The history painted: `#messages` holds a choices block (or whatever `sel` names). */
async function waitForBlocks(page, what, sel = "#messages .choices") {
  try {
    // The guard outlasts the wait: a page that answers but draws no block fails as that, not as a stall.
    await guarded(
      page,
      `waiting for ${what}`,
      () => page.waitForSelector(sel, { state: "attached", timeout: 20_000 }),
      30_000,
    );
  } catch (e) {
    if (!/Timeout .*exceeded/.test(String(e?.message))) {
      throw e;
    }
    const seen = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#messages .msg")];
      return `${rows.length} .msg rows; last: ${JSON.stringify((rows.at(-1)?.textContent ?? "").trim().slice(0, 120))}`;
    });
    throw new Error(`no ${sel} after ${what} (20 s): ${seen}`);
  }
  // Let the socket settle and the settle step (answered/live) run after the paint.
  await page.waitForTimeout(1500);
}

async function closeContext(ctx) {
  contexts.delete(ctx);
  await ctx.close().catch(() => {});
}

/** Every drawn block, in page order, as plain data. */
const readBlocks = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#messages .choices")].map((el) => {
      const r = el.getBoundingClientRect();
      const q = el.querySelector(":scope > .choices-q");
      const rowEl = el.querySelector(":scope > .choices-row");
      return {
        cls: el.className,
        dataChoices: el.hasAttribute("data-choices"),
        question: q ? q.textContent.trim() : null,
        rowCount: el.querySelectorAll(":scope > .choices-row").length,
        rowScroll: rowEl ? { sw: rowEl.scrollWidth, cw: rowEl.clientWidth } : null,
        box: { x: r.left, y: r.top, w: r.width, h: r.height },
        buttons: [...el.querySelectorAll("button")].map((b) => {
          const br = b.getBoundingClientRect();
          const line = b.querySelector(":scope > .choice-send");
          const lr = line?.getBoundingClientRect();
          return {
            // The label is the button's own text; the `.choice-send` line under it is read apart.
            label: [...b.childNodes]
              .filter((n) => n.nodeType === Node.TEXT_NODE)
              .map((n) => n.textContent)
              .join("")
              .trim(),
            sendLine: line ? line.textContent.trim() : null,
            sendLineBox: lr
              ? {
                  inside:
                    lr.left >= br.left - 0.5 &&
                    lr.right <= br.right + 0.5 &&
                    lr.top >= br.top - 0.5 &&
                    lr.bottom <= br.bottom + 0.5,
                  h: lr.height,
                  below: lr.top >= br.top + 8,
                  smaller:
                    parseFloat(getComputedStyle(line).fontSize) <
                    parseFloat(getComputedStyle(b).fontSize),
                  block: getComputedStyle(line).display === "block",
                }
              : null,
            align: getComputedStyle(b).textAlign,
            send: b.getAttribute("data-choice-send"),
            type: b.getAttribute("type"),
            inRow: b.parentElement === rowEl,
            isChoiceBtn: b.classList.contains("choice-btn"),
            disabled: b.disabled,
            rec: b.classList.contains("choice-btn--rec"),
            chosen: b.classList.contains("choice-btn--chosen"),
            pressed: b.getAttribute("aria-pressed"),
            box: { x: br.left, y: br.top, w: br.width, h: br.height, r: br.right },
            overflow: b.scrollWidth > b.clientWidth + 1,
          };
        }),
      };
    }),
  );

/** The drawn block whose buttons send exactly the spec's texts. */
const blockFor = (blocks, spec) =>
  blocks.find(
    (b) =>
      b.buttons.length === spec.options.length &&
      spec.options.every((o, i) => b.buttons[i]?.send === o.send),
  );

const has = (cls, c) => cls.split(/\s+/).includes(c);
const brief = (b) =>
  b
    ? `${b.cls} | ${b.buttons.map((x) => `${x.label.slice(0, 18)}${x.disabled ? "[off]" : ""}${x.rec ? "[rec]" : ""}${x.chosen ? "[chosen]" : ""}${x.pressed ? `[pressed=${x.pressed}]` : ""}`).join(", ")}`
    : "no such block";

/** The contract's markup, for one block. */
function checkMarkup(label, b, spec) {
  check(
    !!b && b.dataChoices && b.rowCount === 1,
    `${label}: div.choices[data-choices] with one .choices-row`,
    b ? `${b.cls}, rows ${b.rowCount}` : "missing",
  );
  if (!b) {
    return;
  }
  check(
    spec.question ? b.question === spec.question : b.question === null,
    `${label}: question ${spec.question ? `"${spec.question}"` : "absent"}`,
    JSON.stringify(b.question),
  );
  check(
    b.buttons.every(
      (x, i) =>
        x.type === "button" && x.isChoiceBtn && x.inRow && x.label === spec.options[i].label,
    ),
    `${label}: each option a button.choice-btn[type=button] in the row, label as written`,
    b.buttons.map((x) => `${x.type}/${x.isChoiceBtn}/${x.inRow}/"${x.label}"`).join(" "),
  );
  check(
    b.buttons.every((x, i) => x.rec === spec.options[i].rec),
    `${label}: choice-btn--rec on the starred option only`,
    b.buttons.map((x) => `${x.label.slice(0, 14)}:${x.rec}`).join(" "),
  );
  // Review round 1: he sees what a tap sends. A text that differs from the label stands under it, inside the button.
  const norm = (t) => t.trim().replace(/\s+/g, " ").toLowerCase();
  check(
    b.buttons.every((x, i) =>
      norm(spec.options[i].send) === norm(spec.options[i].label)
        ? x.sendLine === null
        : x.sendLine === spec.options[i].send,
    ),
    `${label}: a .choice-send line exactly where the text differs from the label, holding that text`,
    b.buttons.map((x) => `${x.label.slice(0, 12)}→${JSON.stringify(x.sendLine)}`).join(" "),
  );
  const lines = b.buttons.filter((x) => x.sendLineBox);
  check(
    lines.every(
      (x) =>
        x.sendLineBox.inside &&
        x.sendLineBox.h > 0 &&
        x.sendLineBox.below &&
        x.sendLineBox.smaller &&
        x.sendLineBox.block &&
        x.align === "left",
    ),
    `${label}: each text line drawn under its label, smaller, inside its left-aligned button`,
    lines
      .map((x) => `${x.label.slice(0, 12)}:${JSON.stringify(x.sendLineBox)}/${x.align}`)
      .join(" ") || "no text line in this block",
  );
}

/** Block 1 answered with its tap text chosen, block 2 answered with none, block 3 live. */
function checkThreeStates(blocks) {
  check(blocks.length === 3, "three blocks drawn", String(blocks.length));
  const b1 = blockFor(blocks, B1);
  const b2 = blockFor(blocks, B2);
  const b3 = blockFor(blocks, B3);
  checkMarkup("block 1", b1, B1);
  checkMarkup("block 2", b2, B2);
  checkMarkup("block 3", b3, B3);
  if (b1) {
    const chosen = b1.buttons.filter((x) => x.chosen);
    check(
      has(b1.cls, "choices--answered") && !has(b1.cls, "choices--live"),
      "block 1: choices--answered",
      b1.cls,
    );
    check(
      b1.buttons.every((x) => x.disabled),
      "block 1: every button disabled",
      brief(b1),
    );
    check(
      chosen.length === 1 && chosen[0].send === B1_ANSWER && chosen[0].pressed === "true",
      "block 1: the option he tapped is chosen, aria-pressed=true, and only it",
      brief(b1),
    );
    check(
      b1.buttons.filter((x) => !x.chosen).every((x) => x.pressed !== "true"),
      "block 1: no other button pressed",
      brief(b1),
    );
  }
  if (b2) {
    check(
      has(b2.cls, "choices--answered") && !has(b2.cls, "choices--live"),
      "block 2: choices--answered",
      b2.cls,
    );
    check(
      b2.buttons.every((x) => x.disabled),
      "block 2: every button disabled",
      brief(b2),
    );
    check(
      b2.buttons.every((x) => !x.chosen && x.pressed !== "true"),
      "block 2: he typed something else, so none chosen",
      brief(b2),
    );
  }
  if (b3) {
    check(
      has(b3.cls, "choices--live") && !has(b3.cls, "choices--answered"),
      "block 3: choices--live",
      b3.cls,
    );
    check(
      b3.buttons.every((x) => !x.disabled),
      "block 3: no button disabled",
      brief(b3),
    );
    check(
      b3.buttons
        .filter((x) => x.rec)
        .map((x) => x.label)
        .join() === "Merge now",
      "block 3: the recommended option carries choice-btn--rec",
      brief(b3),
    );
    check(
      b3.buttons.every((x) => !x.chosen),
      "block 3: none chosen yet",
      brief(b3),
    );
    const long = b3.buttons.find((x) => x.send === LONG.send);
    check(
      !!long && long.label === LONG.label && long.sendLine === LONG.send,
      "block 3: the `label => text` option shows its label AND its text inside the button (.choice-send)",
      long ? `"${long.label.slice(0, 30)}…" / "${long.sendLine}" → "${long.send}"` : "missing",
    );
  }
  check(
    blocks.every((b) => b.buttons.every((x) => !x.overflow)),
    "no button's label overflows its box (nothing clipped)",
    blocks
      .flatMap((b) => b.buttons.filter((x) => x.overflow).map((x) => x.label.slice(0, 20)))
      .join(", "),
  );
  return { b1, b2, b3 };
}

/** A tight shot of one block (the element plus a small margin), scrolled into view. */
async function blockShot(page, spec, name) {
  const loc = page
    .locator("#messages .choices")
    .filter({ has: page.locator(`[data-choice-send="${spec.options.at(-1).send}"]`) });
  await loc.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const box = await loc.boundingBox();
  const vp = page.viewportSize();
  const pad = 10;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({
    path: join(OUT, name),
    clip: {
      x,
      y,
      width: Math.min(vp.width - x, box.width + 2 * pad),
      height: Math.min(vp.height - y, box.height + 2 * pad),
    },
  });
}

/** A tight shot of the first element matching `sel`, like blockShot. */
async function blockShotSel(page, sel, name) {
  const loc = page.locator(sel).first();
  await loc.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const box = await loc.boundingBox();
  const vp = page.viewportSize();
  const pad = 10;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({
    path: join(OUT, name),
    clip: {
      x,
      y,
      width: Math.min(vp.width - x, box.width + 2 * pad),
      height: Math.min(vp.height - y, box.height + 2 * pad),
    },
  });
}

const redact = (params) =>
  JSON.stringify(
    params,
    (k, v) => (k && /token|key|secret|password|auth/i.test(k) && typeof v === "string" ? "…" : v),
    0,
  );

/** The bubble's elapsed chip (.msg-elapsed, absolute at its bottom right) must not sit on any of its buttons. */
async function checkChipClear(page) {
  const hits = await page.evaluate(() => {
    const out = [];
    for (const block of document.querySelectorAll("#messages .choices")) {
      const chip = block.closest(".msg")?.querySelector(".msg-elapsed");
      if (!chip) {
        continue;
      }
      const c = chip.getBoundingClientRect();
      for (const b of block.querySelectorAll(".choice-btn")) {
        const r = b.getBoundingClientRect();
        if (c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top) {
          out.push(
            `"${chip.textContent.trim()}" ${Math.round(c.top)}-${Math.round(c.bottom)} on "${b.textContent.trim().slice(0, 22)}" ${Math.round(r.top)}-${Math.round(r.bottom)}`,
          );
        }
      }
    }
    return out;
  });
  check(hits.length === 0, "no time chip overlaps a choice button", hits.join("; "));
}

// ── draw-desktop ──
await step("draw-desktop", async () => {
  const { ctx, page } = await openPage(DESKTOP, baseHistory());
  checkThreeStates(await readBlocks(page));
  await checkChipClear(page);
  await page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "choices-desktop.png") });
  await blockShot(page, B3, "choices-desktop-live.png");
  await blockShot(page, B1, "choices-desktop-answered.png");
  await blockShot(page, B2, "choices-desktop-dimmed.png");
  await closeContext(ctx);
});

// ── draw-phone, tap-sends, reload-restores: one phone context ──
let phone = null;
await step("draw-phone", async () => {
  phone = await openPage(PHONE, baseHistory());
  const { page } = phone;
  check(
    await page.evaluate(() => document.body.classList.contains("phone")),
    "phone mode at 412 px",
  );
  const { b3 } = checkThreeStates(await readBlocks(page));
  await checkChipClear(page);
  // The live block on screen, then the sizes.
  await page.locator("#messages .choices.choices--live").first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  const live = await page.evaluate(() => {
    const pane = document.getElementById("messages");
    const pr = pane.getBoundingClientRect();
    const se = document.scrollingElement;
    return {
      pane: {
        left: pr.left,
        right: pr.left + pane.clientLeft + pane.clientWidth,
        cw: pane.clientWidth,
      },
      paneScroll: { sw: pane.scrollWidth, cw: pane.clientWidth },
      doc: { sw: se.scrollWidth, cw: se.clientWidth },
      buttons: [...document.querySelectorAll("#messages .choices--live .choice-btn")].map((b) => {
        const r = b.getBoundingClientRect();
        return {
          label: [...b.childNodes]
            .filter((n) => n.nodeType === Node.TEXT_NODE)
            .map((n) => n.textContent)
            .join("")
            .trim()
            .slice(0, 24),
          h: r.height,
          w: r.width,
          l: r.left,
          r: r.right,
        };
      }),
    };
  });
  check(live.buttons.length === 4, "four live buttons", String(live.buttons.length));
  check(
    live.buttons.every((b) => b.h >= 40),
    "every live button at least 40 px high",
    live.buttons.map((b) => `${b.label}:${Math.round(b.h)}`).join(", "),
  );
  check(
    live.buttons.every(
      (b) => b.w <= live.pane.cw && b.l >= live.pane.left - 0.5 && b.r <= live.pane.right + 0.5,
    ),
    "no button wider than the chat column, none past its edges",
    `column ${Math.round(live.pane.left)}-${Math.round(live.pane.right)} (${live.pane.cw}); ` +
      live.buttons.map((b) => `${b.label}:${Math.round(b.l)}-${Math.round(b.r)}`).join(", "),
  );
  check(
    live.doc.sw <= live.doc.cw,
    "the document has no horizontal scroll",
    `scrollWidth ${live.doc.sw}, clientWidth ${live.doc.cw}`,
  );
  check(
    live.paneScroll.sw <= live.paneScroll.cw,
    "the chat pane has no horizontal scroll either",
    `scrollWidth ${live.paneScroll.sw}, clientWidth ${live.paneScroll.cw}`,
  );
  check(
    !!b3 && b3.rowScroll && b3.rowScroll.sw <= b3.rowScroll.cw,
    "the live row does not scroll sideways",
    JSON.stringify(b3?.rowScroll),
  );
  const longBtn = live.buttons.find((b) => LONG.label.startsWith(b.label));
  const shortH = Math.min(...live.buttons.filter((b) => b !== longBtn).map((b) => b.h));
  console.log(
    `  long label: ${longBtn ? `${Math.round(longBtn.h)} px high vs ${Math.round(shortH)} px for the short ones (${longBtn.h > shortH + 4 ? "wraps" : "one line"})` : "not found"}`,
  );
  await page.screenshot({ path: join(OUT, "choices-phone.png") });
  await blockShot(page, B3, "choices-phone-live.png");
  await blockShot(page, B1, "choices-phone-answered.png");
  await blockShot(page, B2, "choices-phone-dimmed.png");
  await blockShot(page, B3, "choices-phone-live.png");
});

await step("tap-sends", async () => {
  if (!phone) {
    throw new Error("no phone page (draw-phone failed to open it)");
  }
  const { page, line } = phone;
  const sel = `#messages .choices .choice-btn[data-choice-send="${LONG.send}"]`;
  const sendsBefore = line.sends.length;
  // A half-typed draft, not sent.
  await page.tap("#chat-textarea");
  await page.keyboard.type("half a draft");
  await page.waitForTimeout(300);
  check(
    (await page.inputValue("#chat-textarea")) === "half a draft",
    "the composer holds the draft before the tap",
  );
  check(line.sends.length === sendsBefore, "typing sent nothing", String(line.sends.length));
  await page.tap(sel);
  await page.waitForTimeout(1500);
  const sends = line.sends.slice(sendsBefore);
  check(sends.length === 1, "exactly one chat.send", String(sends.length));
  const p = sends[0] ?? {};
  console.log(`  chat.send params: ${redact(p)}`);
  check(
    p.message === LONG.send,
    "its message is the option's text, not its label",
    JSON.stringify(p.message),
  );
  check(
    p.sessionKey === SESSION,
    "for this chat's session key",
    p.sessionKey === SESSION ? "matches" : "differs",
  );
  const b3 = blockFor(await readBlocks(page), B3);
  const tapped = b3?.buttons.find((x) => x.send === LONG.send);
  check(!!b3 && b3.buttons.every((x) => x.disabled), "block 3: every button disabled", brief(b3));
  check(
    !!tapped && tapped.chosen && tapped.pressed === "true",
    "block 3: the tapped one is choice-btn--chosen, aria-pressed=true",
    brief(b3),
  );
  check(
    !!b3 && b3.buttons.filter((x) => x.chosen).length === 1,
    "block 3: only the tapped one chosen",
    brief(b3),
  );
  const bubble = await page.evaluate(
    (t) =>
      [...document.querySelectorAll("#messages .msg.user")]
        .map((m) => m.textContent.trim())
        .filter((s) => s.includes(t)),
    LONG.send,
  );
  check(bubble.length === 1, "a user bubble with that text is on the page", JSON.stringify(bubble));
  check(
    (await page.inputValue("#chat-textarea")) === "half a draft",
    "the composer still holds the draft",
    JSON.stringify(await page.inputValue("#chat-textarea")),
  );
  // Again, on the now disabled button (force: past Playwright's enabled wait, a real tap at its centre).
  await page.tap(sel, { force: true });
  await page.waitForTimeout(1200);
  check(
    line.sends.length - sendsBefore === 1,
    "a second tap sends nothing more",
    String(line.sends.length - sendsBefore),
  );
  await page.screenshot({ path: join(OUT, "choices-phone-tapped.png") });
  // The run ends the way a real one does, so the reload below starts from a quiet chat.
  const reply = "I wait for the slow suite, then merge.";
  line.history.push({
    role: "assistant",
    content: [{ type: "text", text: reply }],
    timestamp: Date.now(),
    __openclaw: { id: "reply-1" },
  });
  line.event("chat", {
    runId: p.idempotencyKey,
    sessionKey: SESSION,
    state: "final",
    message: { role: "assistant", content: [{ type: "text", text: reply }], timestamp: Date.now() },
  });
  await page.waitForTimeout(800);
});

await step("reload-restores", async () => {
  if (!phone) {
    throw new Error("no phone page");
  }
  const { page, line } = phone;
  const held = line.history.filter((m) => m.role === "user" && m.content[0].text === LONG.send);
  check(
    held.length === 1,
    "the transcript holds the tapped text as one user row",
    String(held.length),
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForBlocks(page, "the reload");
  const b3 = blockFor(await readBlocks(page), B3);
  check(
    !!b3 && has(b3.cls, "choices--answered") && !has(b3.cls, "choices--live"),
    "block 3: choices--answered after the reload",
    brief(b3),
  );
  check(!!b3 && b3.buttons.every((x) => x.disabled), "block 3: every button disabled", brief(b3));
  const chosen = b3?.buttons.filter((x) => x.chosen) ?? [];
  check(
    chosen.length === 1 && chosen[0].send === LONG.send && chosen[0].pressed === "true",
    "block 3: the same button chosen",
    brief(b3),
  );
  await page.locator("#messages .choices.choices--answered").last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(OUT, "choices-phone-reloaded.png") });
  check(
    line.sends.length === 1,
    "the reload sent nothing (no outbox replay)",
    String(line.sends.length),
  );
});
if (phone) {
  await closeContext(phone.ctx);
}

// ── an agent row after the live block does not answer it ──
await step("agent-row-does-not-answer", async () => {
  const history = baseHistory();
  history.push(
    row("user", "⟦AGENT:🎫 Ticket⟧ done"),
    row("assistant", "Noted, the ticket is closed."),
  );
  const { ctx, page } = await openPage(DESKTOP, history);
  const agentRows = await page.evaluate(
    () => document.querySelectorAll("#messages .msg.user.msg-agent").length,
  );
  console.log(`  agent rows drawn as .msg-agent: ${agentRows}`);
  const b3 = blockFor(await readBlocks(page), B3);
  check(
    !!b3 && has(b3.cls, "choices--live") && !has(b3.cls, "choices--answered"),
    "block 3 stays choices--live",
    brief(b3),
  );
  check(
    !!b3 && b3.buttons.every((x) => !x.disabled && !x.chosen),
    "no button disabled or chosen",
    brief(b3),
  );
  await page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "choices-agent-row.png") });
  await closeContext(ctx);
});

// ── a block still streaming: pending until its fence closes ──
await step("stream-pending", async () => {
  const history = baseHistory().slice(0, 8);
  // Asked a few seconds ago, so the answer's elapsed chip reads like a live turn's.
  history.push({ ...row("user", "What about the docs?"), timestamp: Date.now() - 4_000 });
  const { ctx, page, line } = await openPage(DESKTOP, history);
  const before = await page.locator("#messages .choice-btn").count();
  const RUN = "stream-run-1";
  const head = "Two ways to go with the docs.\n\n";
  const open = `${head}\`\`\`choices\n? Write them now?\n* Write them now\nLat`;
  const closed = `${head}\`\`\`choices\n? Write them now?\n* Write them now\nLater\n\`\`\``;
  const delta = (text) =>
    line.event("chat", {
      runId: RUN,
      sessionKey: SESSION,
      state: "delta",
      message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() },
    });
  delta(head);
  await page.waitForTimeout(500);
  delta(open);
  await page.waitForTimeout(1200);
  const pending = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#messages .choices")].at(-1);
    return el ? { cls: el.className, btns: el.querySelectorAll(".choice-btn").length } : null;
  });
  check(
    !!pending && has(pending.cls, "choices--pending"),
    "an open fence draws .choices--pending",
    JSON.stringify(pending),
  );
  check(
    (await page.locator("#messages .choice-btn").count()) === before && pending?.btns === 0,
    "and no .choice-btn for it",
    `buttons ${before} → ${await page.locator("#messages .choice-btn").count()}`,
  );
  await page.screenshot({ path: join(OUT, "choices-stream-pending.png") });
  delta(closed);
  await page.waitForTimeout(1200);
  const streamed = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#messages .choices")].at(-1);
    return el
      ? {
          cls: el.className,
          btns: [...el.querySelectorAll(".choice-btn")].map((b) => ({
            label: b.textContent.trim(),
            disabled: b.disabled,
          })),
        }
      : null;
  });
  check(
    !!streamed &&
      !has(streamed.cls, "choices--pending") &&
      streamed.btns.map((b) => b.label).join("|") === "Write them now|Later",
    "the fence closed: its two buttons drawn",
    JSON.stringify(streamed),
  );
  // The run ends.
  line.history.push({
    role: "assistant",
    content: [{ type: "text", text: closed }],
    timestamp: Date.now(),
    __openclaw: { id: "stream-final" },
  });
  line.event("chat", {
    runId: RUN,
    sessionKey: SESSION,
    state: "final",
    message: {
      role: "assistant",
      content: [{ type: "text", text: closed }],
      timestamp: Date.now(),
    },
  });
  await page.waitForTimeout(1500);
  const final = await page.evaluate(() => {
    const el = [...document.querySelectorAll("#messages .choices")].at(-1);
    return el
      ? {
          cls: el.className,
          btns: [...el.querySelectorAll(".choice-btn")].map((b) => ({
            label: b.textContent.trim(),
            disabled: b.disabled,
          })),
        }
      : null;
  });
  check(
    !!final &&
      final.cls.split(/\s+/).includes("choices--live") &&
      final.btns.length === 2 &&
      final.btns.every((b) => !b.disabled),
    "after the final: live, both buttons enabled",
    JSON.stringify(final),
  );
  await checkChipClear(page);
  await page.screenshot({ path: join(OUT, "choices-stream-closed.png") });
  await closeContext(ctx);
});

// ── review round 1: a block that carries a command is drawn as code, never as buttons ──
await step("command-block-is-code", async () => {
  rowN = 0;
  const history = [
    row("user", "The chat is getting long."),
    row(
      "assistant",
      ["I can tidy it.", "", fence(["? Tidy the chat?", "Tidy up => /clear", "Leave it"])].join(
        "\n",
      ),
    ),
    row("user", "Can you look at the notes folder?"),
    row(
      "assistant",
      [
        "I need more room on the host for that.",
        "",
        fence(["Go ahead => Go ahead /elevated full", "Not now"]),
      ].join("\n"),
    ),
    row("user", "Is the publish step still held?"),
    row(
      "assistant",
      ["The guard holds it.", "", fence(["Continue => allow JEV-AB12CD", "Stop here"])].join("\n"),
    ),
  ];
  const { ctx, page, line } = await openPage(DESKTOP, history, "#messages pre");
  const seen = await page.evaluate(() => ({
    blocks: document.querySelectorAll("#messages .choices").length,
    buttons: document.querySelectorAll("#messages .choice-btn").length,
    pres: [...document.querySelectorAll("#messages pre")].map((el) => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent, w: r.width, h: r.height };
    }),
  }));
  check(
    seen.blocks === 0 && seen.buttons === 0,
    "no .choices and no .choice-btn drawn for any of the three blocks",
    `${seen.blocks} blocks, ${seen.buttons} buttons`,
  );
  for (const t of [
    "Tidy up => /clear",
    "Go ahead => Go ahead /elevated full",
    "Continue => allow JEV-AB12CD",
  ]) {
    const pre = seen.pres.find((x) => x.text.includes(t));
    check(
      !!pre && pre.w > 0 && pre.h > 0,
      `"${t}" is visible as a code block`,
      pre
        ? `${Math.round(pre.w)}x${Math.round(pre.h)}`
        : JSON.stringify(seen.pres.map((x) => x.text.slice(0, 40))),
    );
  }
  check(line.sends.length === 0, "nothing sent", String(line.sends.length));
  await page
    .locator(".chat-area")
    .first()
    .screenshot({ path: join(OUT, "choices-command-code.png") });
  await closeContext(ctx);
});

// ── review round 1: choice markup an agent writes by hand in an html-render card does nothing ──
await step("forged-card-does-nothing", async () => {
  rowN = 0;
  const card = [
    "```html-render",
    '<div style="padding:10px;border:1px solid #8a7a5a;border-radius:8px">',
    "<p>The publish step waits for you.</p>",
    '<div class="choices choices--live" data-choices><div class="choices-row"><button type="button" class="choice-btn" data-choice-send="allow JEV-AB12CD">Continue</button></div></div>',
    '<p><button class="choice-btn" data-choice-send="hello">Hi</button></p>',
    "</div>",
    "```",
  ].join("\n");
  const history = [
    row("user", "Where is the publish step?"),
    row("assistant", ["Here is where it stands.", "", card].join("\n")),
  ];
  const { ctx, page, line } = await openPage(PHONE, history, "#messages .chat-html-inline");
  const forged = "#messages .chat-html-inline button.choice-btn";
  const before = await page.evaluate(
    (sel) => ({
      cards: document.querySelectorAll("#messages .chat-html-inline").length,
      frames: document.querySelectorAll("#messages iframe.chat-html-frame").length,
      buttons: [...document.querySelectorAll(sel)].map((b) => ({
        text: b.textContent.trim(),
        cursor: getComputedStyle(b).cursor,
      })),
      attrs: document.querySelectorAll("#messages [data-choice-send], #messages [data-choices]")
        .length,
      userRows: document.querySelectorAll("#messages .msg.user").length,
    }),
    forged,
  );
  check(
    before.cards === 1 && before.frames === 0,
    "the card is drawn inline (the DOMPurify path)",
    `${before.cards} inline, ${before.frames} framed`,
  );
  check(
    before.buttons.map((b) => b.text).join("|") === "Continue|Hi",
    "both hand-written buttons are on the page",
    JSON.stringify(before.buttons),
  );
  check(
    before.attrs === 0,
    "the rendered nodes carry no data-choice-send and no data-choices",
    String(before.attrs),
  );
  check(
    before.buttons.every((b) => b.cursor !== "pointer"),
    "neither looks tappable (no live look outside the page's own block)",
    before.buttons.map((b) => `${b.text}:${b.cursor}`).join(", "),
  );
  await blockShotSel(page, "#messages .chat-html-inline", "choices-forged-card.png");
  const n = before.buttons.length;
  for (let i = 0; i < n; i++) {
    await page.locator(forged).nth(i).tap({ force: true });
    await page.waitForTimeout(700);
  }
  await page.waitForTimeout(800);
  check(
    line.sends.length === 0,
    "tapping both: chat.send count stays 0",
    String(line.sends.length),
  );
  const after = await page.evaluate(() => ({
    userRows: document.querySelectorAll("#messages .msg.user").length,
    spoke: [...document.querySelectorAll("#messages .msg.user")]
      .map((m) => m.textContent.trim())
      .filter((t) => /allow JEV-AB12CD|^hello$/i.test(t)),
  }));
  check(
    after.userRows === before.userRows && after.spoke.length === 0,
    "and no user bubble appears",
    `${before.userRows} → ${after.userRows} user rows ${JSON.stringify(after.spoke)}`,
  );
  // The tap's own predicate, behind the markup checks: a live block planted by script (no agent can write one)
  // whose option is a page command sends nothing and says why in the console.
  const warnsBefore = choiceWarnings.length;
  await page.evaluate(() => {
    const host = [...document.querySelectorAll("#messages .msg.assistant")].at(-1);
    host?.insertAdjacentHTML(
      "beforeend",
      '<div class="choices choices--live" data-choices id="planted"><div class="choices-row">' +
        '<button type="button" class="choice-btn" data-choice-send="/clear">Tidy up</button></div></div>',
    );
  });
  await page.locator("#planted .choice-btn").tap({ force: true });
  await page.waitForTimeout(800);
  check(
    line.sends.length === 0 && choiceWarnings.length === warnsBefore + 1,
    "a planted live block with a /clear option: nothing sent, one [choices] warning",
    `sends ${line.sends.length}, warnings ${JSON.stringify(choiceWarnings.slice(warnsBefore))}`,
  );
  await closeContext(ctx);
});

await step("page-errors", async () => {
  check(pageErrors.length === 0, "no page errors", pageErrors.slice(0, 3).join(" | "));
});

for (const ctx of contexts) {
  await ctx.close().catch(() => {});
}
await browser.close();
gw.kill("SIGTERM");

console.log("\n── summary ──");
let failed = 0;
for (const s of steps) {
  const bad = s.checks.filter((c) => !c.ok).length;
  if (bad) {
    failed++;
  }
  console.log(
    `${bad ? "FAIL" : "PASS"}  ${s.name}  (${s.checks.length - bad}/${s.checks.length} checks)`,
  );
}
console.log(`\nscreenshots in ${OUT}`);
console.log(failed ? `\n${failed} STEP(S) FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
