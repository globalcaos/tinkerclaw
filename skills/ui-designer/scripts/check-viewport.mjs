// Measure trusted local presentations without patching them or scrolling elements into view.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const {
  positionals: [file, dir, ...selectors],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    hash: { type: "string", multiple: true, default: [] },
    "on-hash": { type: "string", multiple: true, default: [] },
    open: { type: "string" },
    expect: { type: "string" },
  },
});
if (
  !selectors.length ||
  (values["on-hash"].length && !values.hash.length) ||
  values.hash.some((hash) => !hash.trim()) ||
  ((values.open !== undefined || values.expect !== undefined) &&
    (!values.open?.trim() || !values.expect?.trim()))
) {
  console.error(
    "Usage: node check-viewport.mjs LOCAL.html OUT_DIR SELECTOR... [--hash STATE]... [--on-hash SELECTOR]... [--open BUTTON_TEXT --expect CSS_SELECTOR]",
  );
  process.exit(2);
}

// Runs in the page. A non-scrolling document can still contain a cropped SVG or a scrolling pane.
function measure({ required, open }) {
  const issues = new Set();
  const counts = [];
  const visibility = { opacityProperty: true, visibilityProperty: true };
  const checks = required.map((selector) => [selector, document.querySelectorAll(selector)]);
  let click;
  if (open) {
    // A tooltip, shortcut or accessible name alone is not a label a new viewer can see.
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(
      (el) => el.checkVisibility(visibility) && el.innerText?.replace(/\s+/g, " ").includes(open),
    );
    checks.push([`button "${open}"`, buttons]);
    if (buttons.length > 1) issues.add(`ambiguous button "${open}"`);
    if (buttons.length === 1) {
      const button = buttons[0];
      const r = button.getBoundingClientRect();
      const x = r.left + r.width / 2,
        y = r.top + r.height / 2;
      if (
        button.matches(':disabled,[aria-disabled="true"]') ||
        !button.contains(document.elementFromPoint(x, y))
      ) {
        issues.add(`button "${open}" not clickable`);
      } else click = { x, y };
    }
  }
  function overflow(el, name, nested = false) {
    const dx = el.scrollWidth - el.clientWidth,
      dy = el.scrollHeight - el.clientHeight;
    if (dx <= 1 && dy <= 1) return;
    if (nested) {
      // A pane can fit even when a child scrolls, cuts off a row or ellipsizes a label.
      // Ordinary visible overflow is handled by the enclosing box, not by this child.
      const style = getComputedStyle(el);
      if ((dx <= 1 || style.overflowX === "visible") && (dy <= 1 || style.overflowY === "visible"))
        return;
      if (!el.checkVisibility(visibility) || !el.textContent.trim()) return;
      const tag = el.classList.length ? `${el.localName}.${el.classList[0]}` : el.localName;
      name += el.id ? ` #${el.id}` : ` ${tag}`;
    }
    issues.add(`${name} overflow ${dx}x${dy}px`);
  }
  overflow(document.scrollingElement, "document");
  for (const [selector, nodes] of checks) {
    counts.push(`${selector}:${nodes.length}`);
    if (!nodes.length) issues.add(`${selector} missing`);
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || !el.checkVisibility(visibility)) {
        issues.add(`${selector} hidden`);
        continue;
      }
      if (el.clientWidth && el.clientHeight) overflow(el, selector);
      for (const child of el.querySelectorAll("*")) {
        if (child instanceof HTMLElement) overflow(child, selector, true);
      }
      if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) {
        issues.add(`${selector} outside viewport`);
      }
      for (let p = el.parentElement; p; p = p.parentElement) {
        const style = getComputedStyle(p),
          box = p.getBoundingClientRect();
        if (
          (style.overflowX !== "visible" && (r.left < box.left - 1 || r.right > box.right + 1)) ||
          (style.overflowY !== "visible" && (r.top < box.top - 1 || r.bottom > box.bottom + 1))
        ) {
          issues.add(`${selector} clipped by ${p.id || p.localName}`);
          break;
        }
      }
    }
  }
  return {
    click,
    issues: [...issues],
    counts,
    viewport: `${innerWidth}x${innerHeight}`,
    hash: location.hash,
  };
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
const executablePath =
  process.env.CHROMIUM_PATH ||
  ["/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => existsSync(p));
const browser = await chromium.launch({ executablePath, chromiumSandbox: true });
try {
  for (const [i, hash] of ["", ...values.hash].entries()) {
    const url = pathToFileURL(file);
    url.hash = hash;
    for (const height of [620, 720]) {
      const viewport = { width: 1280, height };
      const page = await browser.newPage({ viewport, offline: true, serviceWorkers: "block" });
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(url.href);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const required = hash ? [...selectors, ...values["on-hash"]] : selectors;
      const result = await page.evaluate(measure, { required, open: values.open });
      if (result.viewport !== `1280x${height}`) errors.push("wrong viewport");
      if (hash && result.hash !== url.hash) {
        // Some apps reorder query keys or add defaults. Do not silently measure the opening state twice.
        const actual = new URLSearchParams(result.hash.slice(1));
        for (const [k, v] of new URLSearchParams(url.hash.slice(1))) {
          if (!actual.getAll(k).includes(v)) errors.push(`state not retained: ${k}`);
        }
      }
      const name = `${i}-${result.viewport}`;
      await page.screenshot({ path: join(dir, `${name}.png`) });
      if (result.click && !result.issues.length && !errors.length) {
        const target = page.locator(`css=${values.expect}`);
        if (await target.isVisible()) {
          errors.push(`${values.expect} already visible before click`);
        } else {
          // Use the measured point, not locator.click(), which can scroll a hidden control into view.
          await page.mouse.click(result.click.x, result.click.y);
          try {
            await target.waitFor({ state: "visible", timeout: 5000 });
          } catch (error) {
            errors.push(`${values.expect} not revealed: ${error.message.split("\n")[0]}`);
          }
          const opened = await page.evaluate(measure, { required: [values.expect] });
          errors.push(...opened.issues);
          result.counts.push(...opened.counts);
          await page.screenshot({ path: join(dir, `${name}-open.png`) });
        }
      }
      const failures = [...result.issues, ...errors];
      console.log(
        name,
        result.hash,
        failures.length ? "FAIL" : "PASS",
        failures.join("; "),
        result.counts.join(" "),
      );
      if (failures.length) process.exitCode = 1;
      await page.close();
    }
  }
} finally {
  await browser.close();
}
