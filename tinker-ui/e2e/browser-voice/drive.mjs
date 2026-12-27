/**
 * The automatic voice on a hosted agent's install (tinker-ui.md §5.8AY, bug id browser-voice-unfed): the page's config
 * says `voice.engine: "browser"` and there is no `jarvis` script, so nothing writes the lines file.
 *
 *   1. No areas: the chat on screen speaks its newest finished answer's purple line once, though its final comes twice
 *      and nobody has touched the page for longer than the presence gate lasts; the line is lit, the draft keeps its
 *      focus and selection, and the lines file is never asked for.
 *   2. The same words in a later answer are said again, and the newest answer is the one lit.
 *   3. Another chat's answer is silent, and stays silent when that chat is opened.
 *   4. Blur, and a change of chat, cut the voice; coming back reads nothing again. An answer that ends while the page is
 *      blurred is not read on return.
 *   5. Two windows of one browser: only the one in front speaks.
 *   6. Voice switched off: silent.
 *   7. Areas on: the mega-chat rule. An ordinary chat is silent, the selected mega-chat speaks.
 * Each at desktop width and at 412 px with touch.
 *
 * The speech engine is a stand-in that makes no sound and logs what it was asked to say.
 * Usage: node mock-gateway.mjs --port 18998 --voice browser   (e2e/chat-viewport), then
 *        node drive.mjs --url http://127.0.0.1:18998 [--only desktop|phone|areas] [--fast]
 *        (--fast skips the wait past the presence gate)
 * PW_CHROMIUM=<path> picks the browser. Exit code 1 when a check fails.
 */
import { createRequire } from "node:module";

const require = createRequire(process.env.NM ? `${process.env.NM}/` : import.meta.url);
const { chromium } = require("playwright-core");
const urlAt = process.argv.indexOf("--url");
const BASE = urlAt > 0 ? process.argv[urlAt + 1] : "http://127.0.0.1:18998";
const FAST = process.argv.includes("--fast");
/** desktop, phone or areas: one part, so that parts can run side by side, each against its own mock. */
const ONLY = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : "";
const A = "agent:main:main";
const B = "agent:main:tinker:mockb";
const F = "agent:main:tinker:mockf";
/** Longer than PRESENCE_TTL_MS (voice-presence.ts): a reader who waits for a long answer without moving. */
const IDLE_MS = 32_000;
/** Longer than one poll of the queue (2.5 s): a line that has not started by then is not coming. */
const QUIET_MS = 3500;

const failures = [];
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok || !detail ? "" : `  (${detail})`}`);
  if (!ok) failures.push(what);
};
const post = (path, body) =>
  fetch(`${BASE}/__mock/${path}`, { method: "POST", body: JSON.stringify(body) });
let n = 0;
const end = (sessionKey, line, runId = `r${process.pid}-${++n}`) =>
  post("final", { sessionKey, runId, text: `**Jarvis:** *${line}*\n\nThe rest of answer ${n}.` });

/** What the page sees before its own code runs: the tabs, the areas (or none), and a silent speech engine. */
function seed({ a, b, f, areas }) {
  if (!localStorage.getItem("tinker-tabs")) {
    const tab = (id, sessionKey, title) => ({ id, sessionKey, title, isAttached: true });
    localStorage.setItem(
      "tinker-tabs",
      JSON.stringify([
        tab("tab-a", a, "Main"),
        tab("tab-b", b, "Second"),
        tab("tab-f", f, "Voice"),
      ]),
    );
    const book = {
      v: 1,
      at: Date.now(),
      on: true,
      areas: [
        { id: "main", name: "Main", icon: "🏠" },
        { id: "fx", name: "Fixture", icon: "🔷" },
      ],
      tabs: {},
      chats: { [f]: "fx", [b]: "fx" },
      roots: { fx: f },
    };
    localStorage.setItem(
      "tinker.uiChoices",
      JSON.stringify({
        "tab:active": "tab-a",
        ...(areas ? { "areas:book": JSON.stringify(book) } : {}),
      }),
    );
    localStorage.setItem("tinker-active-tab", areas ? "tab-f" : "tab-a");
  }
  window.said = [];
  window.cuts = 0;
  const synth = new EventTarget();
  let live = null;
  Object.assign(synth, {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: () => [
      { name: "Samantha", lang: "en-US", localService: true, default: true, voiceURI: "Samantha" },
    ],
    speak(u) {
      if (!u.text) return;
      live = u;
      window.said.push(u.text);
      setTimeout(() => live === u && u.onstart?.({}), 20);
      setTimeout(() => {
        if (live !== u) return;
        live = null;
        u.onend?.({});
      }, window.lineMs ?? 1500);
    },
    cancel() {
      if (live) window.cuts++;
      live = null;
    },
    pause() {},
    resume() {},
  });
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
    }
  };
}

const said = (page) => page.evaluate(() => window.said);
const until = (page, count, ms = 8000) =>
  page
    .waitForFunction((c) => window.said.length >= c, count, { timeout: ms })
    .then(() => true)
    .catch(() => false);
const lit = (page) => page.locator("#messages .jarvis-voice.voice-reading");
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

async function open(browser, mobile, areas, mute = false) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 412 : 1300, height: 850 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  await ctx.addInitScript(seed, { a: A, b: B, f: F, areas });
  if (mute) {
    await ctx.route("**/api/jarvis-mute", (r) => r.fulfill({ json: { muted: true } }));
  }
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  await page.goto(`${BASE}/tinker/`);
  await page.locator("#messages .msg").last().waitFor({ timeout: 30_000 });
  return { ctx, page };
}
/** The page's own switch, by the tab's button; hidden on the phone, so the press goes to the element. */
const show = async (page, id) => {
  await page.evaluate((tab) => {
    const el = document.querySelector(`[data-tab-id="${tab}"]`);
    if (!el) throw new Error(`no tab ${tab}`);
    el.click();
  }, id);
  await page.waitForTimeout(700);
};
const blur = (page) => page.evaluate(() => window.dispatchEvent(new Event("blur")));

const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM || undefined,
  args: ["--mute-audio"],
});

async function noAreas(mobile) {
  const at = mobile ? "phone" : "desktop";
  await post("state", { resetRuns: true });
  const { ctx, page } = await open(browser, mobile, false);
  const box = page.locator("#chat-textarea");
  await box.click();
  await box.fill("a draft of mine");
  await box.evaluate((el) => el.setSelectionRange(2, 7));
  await page.waitForTimeout(FAST ? 300 : IDLE_MS);

  await page.evaluate(() => (window.lineMs = 6000));
  await end(A, "The answer is ready.", `${at}-1`);
  check(await until(page, 1), `${at} 1: the chat on screen speaks its finished answer`);
  const mark = await lit(page)
    .textContent({ timeout: 3000 })
    .catch(() => null);
  check(mark === "The answer is ready.", `${at} 1: the line said is lit`, String(mark));
  const draft = await box.evaluate((el) => [
    document.activeElement === el,
    el.value,
    el.selectionStart,
    el.selectionEnd,
  ]);
  check(
    same(draft, [true, "a draft of mine", 2, 7]),
    `${at} 1: draft, focus, selection kept`,
    `${draft}`,
  );
  await end(A, "The answer is ready.", `${at}-1`);
  await page.waitForTimeout(6000 + QUIET_MS);
  check((await said(page)).length === 1, `${at} 1: said once`, `${await said(page)}`);
  check((await lit(page).count()) === 0, `${at} 1: the light goes when the line ends`);

  await end(A, "The answer is ready.");
  await until(page, 2);
  await lit(page)
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  const where = await page.evaluate(() => {
    const all = [...document.querySelectorAll("#messages .jarvis-voice")].filter(
      (e) => e.textContent === "The answer is ready.",
    );
    return [all.length, all.findIndex((e) => e.classList.contains("voice-reading"))];
  });
  check(
    where[0] >= 2 && where[1] === where[0] - 1,
    `${at} 2: same words again, newest lit`,
    `${where}`,
  );

  await blur(page);
  await page.waitForTimeout(300);
  const cuts = await page.evaluate(() => window.cuts);
  check(cuts >= 1 && (await lit(page).count()) === 0, `${at} 4: blur cuts the voice and the light`);
  await page.evaluate(() => (window.hasFocusWas = document.hasFocus));
  await page.evaluate(() => (document.hasFocus = () => false));
  await end(A, "Ended while away.");
  await page.waitForTimeout(QUIET_MS);
  await page.evaluate(() => {
    document.hasFocus = window.hasFocusWas;
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(QUIET_MS);
  check(
    (await said(page)).length === 2,
    `${at} 4: nothing is read on return`,
    `${await said(page)}`,
  );

  await end(B, "From the other chat.");
  await page.waitForTimeout(QUIET_MS);
  await show(page, "tab-b");
  await page.waitForTimeout(QUIET_MS);
  check(
    (await said(page)).length === 2,
    `${at} 3: the other chat stays silent`,
    `${await said(page)}`,
  );
  await end(B, "Now this one is open.");
  check(await until(page, 3), `${at} 3: the chat now open speaks`);
  await show(page, "tab-a");
  await page.waitForTimeout(QUIET_MS);
  await show(page, "tab-b");
  await page.waitForTimeout(QUIET_MS);
  check(
    (await said(page)).length === 3 && (await page.evaluate(() => window.cuts)) > cuts,
    `${at} 4: a change of chat cuts it, coming back reads nothing`,
    `${await said(page)}`,
  );

  if (!mobile) {
    const other = await ctx.newPage();
    await other.goto(`${BASE}/tinker/`);
    await other.locator("#messages .msg").last().waitFor();
    await page.evaluate(() => (document.hasFocus = () => false));
    await other.locator("#chat-textarea").click();
    await show(other, "tab-b");
    await end(B, "Two windows are open.");
    const front = await until(other, 1);
    await page.waitForTimeout(QUIET_MS);
    check(front && (await said(page)).length === 3, `${at} 5: only the window in front speaks`);
    await other.close();
    await page.evaluate(() => {
      document.hasFocus = window.hasFocusWas;
      window.dispatchEvent(new Event("focus"));
    });
    await page.waitForTimeout(QUIET_MS);
    check((await said(page)).length === 3, `${at} 5: the window behind does not repeat it`);
  }
  await ctx.close();
}

async function muted() {
  const { ctx, page } = await open(browser, false, false, true);
  await page.locator("#chat-textarea").click();
  await end(A, "Nobody should hear this.");
  await page.waitForTimeout(QUIET_MS);
  check((await said(page)).length === 0, "desktop 6: voice off is silent");
  await ctx.close();
}

async function withAreas(mobile) {
  const at = mobile ? "phone" : "desktop";
  await post("state", { resetRuns: true });
  const { ctx, page } = await open(browser, mobile, true);
  await page.locator("#chat-textarea").click();
  const key = () => page.evaluate(() => localStorage.getItem("tinker-active-tab"));
  await page.waitForTimeout(500);
  await end(B, "An ordinary chat, not on screen.");
  await page.waitForTimeout(QUIET_MS);
  check(
    (await said(page)).length === 0,
    `${at} 7: areas on, another chat is silent`,
    `${await key()}`,
  );
  await page.locator("#chat-textarea").press("x"); // presence, as the mega-chat rule asks
  await end(F, "The selected mega-chat.");
  await end(A, "Main's mega-chat, in case it is the one on screen.");
  check(await until(page, 1), `${at} 7: areas on, the selected mega-chat speaks`, `${await key()}`);
  await page.waitForTimeout(QUIET_MS);
  check((await said(page)).length === 1, `${at} 7: and only that one`, `${await said(page)}`);
  await ctx.close();
}

try {
  if (ONLY !== "phone" && ONLY !== "areas") await noAreas(false);
  if (ONLY !== "desktop" && ONLY !== "areas") await noAreas(true);
  if (!ONLY || ONLY === "areas") {
    await muted();
    await withAreas(false);
    await withAreas(true);
  }
  const { asks } = await (await fetch(`${BASE}/__mock/voice-asks`)).json();
  check(asks === 0, "the lines file is never asked for", `${asks} asks`);
} finally {
  await browser.close();
}
console.log(failures.length ? `\n${failures.length} FAILED` : "\nall passed");
process.exit(failures.length ? 1 : 0);
