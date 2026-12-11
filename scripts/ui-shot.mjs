#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
/**
 * FORK 2026-06-04 — ui-shot: headless screenshot of the live Tinker UI so the
 * agent has a closed loop for UI work (see what it renders, not just what it
 * compiles). Uses the repo's playwright-core + the installed chromium.
 *
 *   node scripts/ui-shot.mjs <out.png> [selector] [--pulse]
 *     out.png   : output path (default /tmp/ui-shot.png)
 *     selector  : element to capture full-height (default '.exec-panel'); '' = full page
 *     --pulse   : open Exec mode + the Pulse tab before shooting
 *
 * Prints any console errors/warnings + page errors — that's the diagnosis.
 */
import { chromium } from "playwright-core";

// FORK 2026-11-21: the Pi has no Playwright browser cache and Vite :18790 is retired.
// Fall back to the system chromium, and default to the production page on :18793.
const PW_CHROME = path.join(os.homedir(), ".cache/ms-playwright/chromium-1134/chrome-linux/chrome");
const CHROME =
  process.env.UI_SHOT_CHROME ||
  [PW_CHROME, "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => fs.existsSync(p)) ||
  PW_CHROME;
let URL = process.env.UI_SHOT_URL || "http://127.0.0.1:18793/tinker/";
// The dev UI authenticates via a ?token= param; pull the gateway token from
// openclaw.json so the headless instance connects like the real browser.
// (Token is appended to the URL but never printed.)
try {
  const tok =
    process.env.UI_SHOT_TOKEN ||
    resolveConfigRef(
      JSON.parse(fs.readFileSync(path.join(os.homedir(), ".openclaw", "openclaw.json"), "utf8"))
        ?.gateway?.auth?.token,
    );
  if (tok && !URL.includes("token="))
    URL += (URL.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(tok);
} catch {
  /* no token available */
}
const OUT = process.argv[2] || "/tmp/ui-shot.png";
const SEL = process.argv[3] !== undefined ? process.argv[3] : ".exec-panel";
const PULSE = process.argv.includes("--pulse");
// FORK 2026-07-28: --wait-for <selector> / --wait <ms>. The fixed 2.5s delay was
// enough for the exec panel but NOT for panels fed by a later gateway WS burst —
// screenshotting #models-panel captured its "Loading…" placeholder, which reads as
// a broken panel and sent me tuning CSS against a render that had not happened.
// Any panel with an async fill should be captured with --wait-for its real content.
const argOf = (flag) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
};
const WAIT_FOR = argOf("--wait-for");
const EXTRA_WAIT = Number(argOf("--wait")) || 0;
// --click <selector> (repeatable): open collapsed sections before capturing. A
// collapsed group renders NO children, so without this the shot silently shows an
// empty section and you measure a layout that isn't on screen.
const CLICKS = process.argv.reduce(
  (acc, a, i) => (a === "--click" && process.argv[i + 1] ? [...acc, process.argv[i + 1]] : acc),
  [],
);

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({ viewport: { width: 1500, height: 1200 } });
const logs = [];
page.on("console", (m) => {
  const t = m.type();
  if (t === "error" || t === "warning") logs.push(`[${t}] ${m.text()}`);
});
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));

try {
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2500); // let the app connect to the gateway + render
  if (PULSE) {
    try {
      // FORK 2026-12-05: exec mode opens from the handle on the exec panel's rim (was #tb-exec).
      await page.click("#rim-exec", { timeout: 5000 });
    } catch (e) {
      logs.push(`[warn] click #rim-exec: ${e.message}`);
    }
    await page.waitForTimeout(700);
    try {
      await page.click('.exec-tab[data-tab="pulse"]', { timeout: 5000 });
    } catch (e) {
      // FORK 2026-11-21: the tab strip is built after the plugin probes and the
      // button can match while not "visible"; a DOM click still switches the tab.
      const ok = await page.evaluate(() => {
        const b = document.querySelector('.exec-tab[data-tab="pulse"]');
        if (b) b.click();
        return !!b;
      });
      if (!ok) logs.push(`[warn] click pulse tab: ${e.message.split("\n")[0]}`);
    }
    // Metrics arrive over the gateway WS (several seconds) — wait for the
    // charts (or an error block) rather than a fixed delay.
    try {
      await page.waitForSelector(".pg-chart, .exec-kpi-error", { timeout: 25000 });
    } catch {
      logs.push("[warn] no .pg-chart after 25s");
    }
    await page.waitForTimeout(1800);
  }
  for (const sel of CLICKS) {
    try {
      await page.locator(sel).first().click({ timeout: 8000 });
      await page.waitForTimeout(500);
    } catch (e) {
      logs.push(`[warn] --click "${sel}": ${e.message.split("\n")[0]}`);
    }
  }
  if (WAIT_FOR) {
    try {
      await page.waitForSelector(WAIT_FOR, { timeout: 30000 });
    } catch {
      logs.push(`[warn] --wait-for "${WAIT_FOR}" never appeared in 30s`);
    }
  }
  if (EXTRA_WAIT > 0) {
    await page.waitForTimeout(EXTRA_WAIT);
  }
  const target = SEL ? page.locator(SEL).first() : null;
  if (target && (await target.count()) > 0) {
    await target.screenshot({ path: OUT });
    console.log("SHOT(element)", OUT);
  } else {
    if (SEL) logs.push(`[warn] selector "${SEL}" not found — full-page shot`);
    await page.screenshot({ path: OUT, fullPage: true });
    console.log("SHOT(fullpage)", OUT);
  }
} catch (e) {
  console.log("FATAL", e.message);
  try {
    await page.screenshot({ path: OUT, fullPage: true });
  } catch {
    /* noop */
  }
}
console.log("--- console errors/warnings + page errors ---");
console.log(logs.length ? logs.join("\n") : "(none)");
await browser.close();

// Secret Keeper (2026-11-28): openclaw.json may hold "${NAME}" instead of the gateway token; resolved like the
// gateway does (process env, then ~/.openclaw/.env). Canonical copy: ~/src/tinkerclaw/scripts/lib/config-ref.mjs
// --- resolveConfigRef: begin (keep identical in every copy) ---
function resolveConfigRef(v) {
  const m = typeof v === "string" ? /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(v) : null;
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  try {
    const fs = process.getBuiltinModule("node:fs");
    const p = process
      .getBuiltinModule("node:path")
      .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", ".env");
    for (const line of fs.readFileSync(p, "utf8").split("\n")) {
      const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (k && k[1] === m[1] && k[2]) return k[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  return undefined;
}
// --- resolveConfigRef: end ---
