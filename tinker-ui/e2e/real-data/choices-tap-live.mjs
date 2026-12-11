// Choice buttons, live (2026-12-06): one real tap in one scratch chat, through real-proxy.mjs --scratch <key>.
// On a phone-sized page it sends a prompt asking the agent for a ```choices block, waits for the buttons, keeps a draft
// in the composer, taps Green, checks the sent bubble, the answered block and the kept draft, waits for the agent's
// answer, reloads and checks the block comes back answered. One PASS|FAIL line per step, a JSON summary, exit 1 on a FAIL.
// node choices-tap-live.mjs --url http://127.0.0.1:18996 --key agent:main:tinker:scratch-<id> --out <dir> [--chrome /usr/bin/google-chrome] [--wait 240]
// It does not delete the chat. Fractal reflection is switched off in this browser: its turn goes to a side session,
// which the scratch door refuses.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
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
if (!a.url || !a.out) {
  console.error("--url and --out are required");
  process.exit(2);
}
const WAIT_MS = Number(a.wait ?? 240) * 1000;
mkdirSync(a.out, { recursive: true });

const FENCE = "```";
const BLUE = "I pick blue. This is a test: answer with the one word ok.";
const GREEN = "I pick green. This is a test: answer with the one word ok.";
const PROMPT = [
  "Test of the choice buttons, nothing to do. Reply with only this block and no other text:",
  "",
  `${FENCE}choices`,
  "? Which colour?",
  `* Blue => ${BLUE}`,
  `Green => ${GREEN}`,
  FENCE,
].join("\n");
const DRAFT = "draft kept";
const tab = {
  id: `tab-${a.key.split(":").pop()}`,
  sessionKey: a.key,
  title: "Choice tap",
  isAttached: true,
};

/** Everything the steps read, in one pass over the page. Runs in the page. */
function look({ tabId, tap }) {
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
  const users = [...document.querySelectorAll("#messages .msg.user")];
  const said = users.filter((b) => tap && own(b) === norm(tap));
  const blocks = [...document.querySelectorAll("#messages .msg.assistant .choices")];
  const el = blocks.at(-1);
  const block = el && {
    cls: el.className,
    q: norm(el.querySelector(".choices-q")?.textContent),
    buttons: [...el.querySelectorAll("button.choice-btn")].map((x) => ({
      // The label is the button's own text; the sent text under it (`.choice-send`) is not part of it.
      label: norm(
        [...x.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent)
          .join(""),
      ),
      send: x.getAttribute("data-choice-send"),
      disabled: x.disabled,
      rec: x.classList.contains("choice-btn--rec"),
      chosen: x.classList.contains("choice-btn--chosen"),
    })),
  };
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
  return {
    tabActive: !!document.querySelector(`[data-tab-id="${CSS.escape(tabId)}"].tab-active`),
    rows: document.querySelectorAll("#messages .msg.user, #messages .msg.assistant").length,
    promptShown: users.some((b) => own(b).startsWith("Test of the choice buttons")),
    said: said.length,
    blocks: blocks.length,
    block,
    answer: answer ?? null,
    composer: document.getElementById("chat-textarea")?.value ?? null,
    pendingSeen: window.__choicesPendingSeen === true,
  };
}
const live = (s) =>
  !!s.block &&
  s.block.cls.includes("choices--live") &&
  s.block.buttons.length === 2 &&
  s.block.buttons.every((b) => !b.disabled);
const green = (s) => s.block?.buttons.find((b) => b.label === "Green");

const browser = await chromium.launch({ executablePath: a.chrome ?? "/usr/bin/google-chrome" });
const summary = {
  key: a.key,
  sent: { prompt: PROMPT, tap: null },
  ms: {},
  pendingSeen: false,
  answer: null,
  errors: [],
};
let failed = false;
try {
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 915 },
    hasTouch: true,
    isMobile: true,
  });
  await ctx.addInitScript((t) => {
    localStorage.setItem("tinker-tabs", JSON.stringify([t]));
    localStorage.setItem("tinker.uiChoices", JSON.stringify({ "tab:active": t.id }));
    localStorage.setItem("tinker.uiFlags", JSON.stringify({ "topbar:fractal": false }));
    // A fence still open while the answer streams is drawn pending; it can last a moment, so watch for it.
    document.addEventListener("DOMContentLoaded", () =>
      new MutationObserver(() => {
        if (document.querySelector("#messages .choices--pending"))
          window.__choicesPendingSeen = true;
      }).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class"],
      }),
    );
  }, tab);
  const page = await ctx.newPage();
  page.on(
    "pageerror",
    (e) => summary.errors.length < 5 && summary.errors.push(String(e).slice(0, 200)),
  );
  const ctxArg = { tabId: tab.id, tap: null };
  const read = () => page.evaluate(look, ctxArg);
  const until = async (ms, ok) => {
    const end = Date.now() + ms;
    let s = await read();
    while (!ok(s) && Date.now() < end) {
      await page.waitForTimeout(300);
      s = await read();
    }
    return s;
  };
  const shot = (name) => page.screenshot({ path: join(a.out, name) });
  const step = async (name, run) => {
    if (failed) return;
    const { ok, saw } = await run();
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${saw}`);
    if (!ok) {
      failed = true;
      await shot("live-fail.png").catch(() => {});
    }
  };
  const t0 = Date.now();

  await step("1 open the scratch tab", async () => {
    await page.goto(`${a.url}/tinker/`);
    await page.locator("#chat-textarea").waitFor({ timeout: 60000 });
    const s = await until(10000, (x) => x.tabActive);
    await page.waitForTimeout(3000); // the history read of a new chat answers empty; give it time to paint anything
    const s2 = await read();
    return {
      ok: s.tabActive && s2.rows === 0,
      saw: `tab ${tab.id} active=${s.tabActive}, ${s2.rows} messages`,
    };
  });

  await step("2 send the prompt", async () => {
    await page.locator("#chat-textarea").fill(PROMPT);
    await page.locator("#action-btn").tap();
    summary.ms.sentAt = Date.now() - t0;
    const s = await until(15000, (x) => x.promptShown);
    return {
      ok: s.promptShown,
      saw: `${PROMPT.length} characters, user bubble shown=${s.promptShown}, composer=${JSON.stringify(s.composer)}`,
    };
  });

  await step("3 the agent's buttons", async () => {
    const s = await until(WAIT_MS, live);
    summary.ms.buttons = Date.now() - t0 - summary.ms.sentAt;
    summary.pendingSeen = s.pendingSeen;
    await shot("live-1-buttons.png");
    const b = s.block;
    return {
      ok: live(s) && !!green(s),
      saw: b
        ? `${b.cls} q=${JSON.stringify(b.q)} [${b.buttons.map((x) => `${x.label}${x.rec ? "*" : ""}${x.disabled ? " disabled" : ""}`).join(", ")}] after ${summary.ms.buttons} ms; pending seen=${s.pendingSeen}`
        : `no choices block in an assistant bubble after ${summary.ms.buttons} ms; pending seen=${s.pendingSeen}`,
    };
  });

  await step("4 keep a draft, tap Green", async () => {
    const s = await read();
    ctxArg.tap = green(s).send;
    summary.sent.tap = ctxArg.tap;
    await page.locator("#chat-textarea").fill(DRAFT);
    await page
      .locator("#messages .msg.assistant .choices.choices--live button.choice-btn", {
        hasText: "Green",
      })
      .last()
      .tap();
    summary.ms.tappedAt = Date.now() - t0;
    const note =
      ctxArg.tap === GREEN ? "" : ` (the agent changed it; asked for ${JSON.stringify(GREEN)})`;
    return { ok: true, saw: `tapped Green, its send text ${JSON.stringify(ctxArg.tap)}${note}` };
  });

  await step("5 sent, answered, draft kept", async () => {
    const done = (x) =>
      x.said === 1 &&
      x.block?.cls.includes("choices--answered") &&
      x.block.buttons.every((b) => b.disabled) &&
      green(x)?.chosen === true &&
      x.composer === DRAFT;
    const s = await until(10000, done);
    summary.ms.tapToBubble = Date.now() - t0 - summary.ms.tappedAt;
    await shot("live-2-tapped.png");
    const b = s.block;
    return {
      ok: done(s),
      saw: `user bubbles with the text=${s.said}, block=${b?.cls}, disabled=${b?.buttons.map((x) => x.disabled).join("/")}, chosen=${
        b?.buttons
          .filter((x) => x.chosen)
          .map((x) => x.label)
          .join(",") || "none"
      }, composer=${JSON.stringify(s.composer)}`,
    };
  });

  await step("6 the agent answers the tap", async () => {
    let s = await until(WAIT_MS, (x) => !!x.answer);
    // Let the answer finish streaming: the same text for 2 s.
    for (let last = null; s.answer && s.answer !== last; ) {
      last = s.answer;
      await page.waitForTimeout(2000);
      s = await read();
    }
    summary.ms.answer = Date.now() - t0 - summary.ms.tappedAt;
    summary.answer = s.answer?.slice(0, 80) ?? null;
    await shot("live-3-answered.png");
    return {
      ok: !!s.answer,
      saw: `${JSON.stringify(summary.answer)} after ${summary.ms.answer} ms`,
    };
  });

  await step("7 reload: still answered", async () => {
    await page.reload();
    await page.locator("#chat-textarea").waitFor({ timeout: 60000 });
    if (!(await read()).tabActive)
      await page
        .locator(`[data-tab-id="${tab.id}"]`)
        .click()
        .catch(() => {});
    const done = (x) =>
      x.block?.cls.includes("choices--answered") &&
      x.block.buttons.every((b) => b.disabled) &&
      green(x)?.chosen === true;
    const s = await until(60000, done);
    await shot("live-4-reloaded.png");
    const b = s.block;
    return {
      ok: !!done(s),
      saw: `tab active=${s.tabActive}, ${s.rows} messages, block=${b?.cls ?? "none"}, chosen=${
        b?.buttons
          .filter((x) => x.chosen)
          .map((x) => x.label)
          .join(",") || "none"
      }`,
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
