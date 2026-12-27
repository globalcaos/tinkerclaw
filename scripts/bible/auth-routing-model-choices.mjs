#!/usr/bin/env node
/**
 * auth-routing.md "Model choices follow the rank table" — made executable.
 *
 * The INVARIANT lives in TINKER_UI_DESIGN_BIBLE/auth-routing.md and is the authority.
 *
 * Every place that CHOOSES a Claude model for work — the spawn guidance prompts, the bridge's
 * `opus`/`sonnet` aliases, prefrontal's defaults and kits, the round-table roles, the bundled cron
 * fallbacks, and the live config's primary / prefrontal routes — must name the best-ranked
 * `claude-code/*` model of its line (opus, sonnet, fable, haiku). The ranks come from
 * `agents.defaults.models[*].rank` in ~/.openclaw/openclaw.json, refreshed daily by the
 * model-rank-refresh cron, so nothing here freezes a model name.
 *
 * Why it exists (2026-10-03): Opus 5.5 took rank 1 and was 20% cheaper than Opus 5, yet the
 * primary, the "maximum" route, the spawn guidance and the `opus` alias all still said Opus 5,
 * so most subagents ran on the older, pricier model. Sonnet 4.6 (rank 41) was still the "standard"
 * route and leaf default with Sonnet 5.5 at rank 2 and a lower price. Nothing pointed at the sites.
 *
 * DECLARED PINS (2026-12-26): a site may stay behind the rank table only when
 * `auth-routing-model-pins.json` (next to this file) declares it: the site, the model, who decided
 * and when, the reason and a review date. A pin is green only while the site still names that
 * model and the review date has not passed. An undeclared site behind the table, a site whose
 * value differs from its pin, a pin whose site is gone or shared by two lines, and an expired pin
 * are all red. Why: on 2026-12-21 the owner added Opus 5.6 for picking by hand and kept 5.5 as the
 * default (ticket mxxv7247); the next rank refresh put 5.6 first, this check went red, and on
 * 2026-12-26 a worker moved 46 sites to 5.6 to turn it green (reverted as 7e3a06c6376b).
 *
 * A SITE is `<repo file>:<symbol>` for a repo line, or the config path for a live value. The symbol
 * is the line's key with its enclosing keys (`DEFAULT_PREFRONTAL_CONFIG.effortRouting.maximum`,
 * `payload.fallbacks`, `model.name`), or `§ <heading>` for a prose line of a markdown file, so a pin
 * survives lines moving.
 *
 * SCOPE: choice sites only. Catalogs (provider model lists, DEFAULT_MODELS), price and benchmark
 * tables, and history in the bible legitimately name older models and are not scanned.
 *
 * Usage: node scripts/bible/auth-routing-model-choices.mjs            (every choice site, per line)
 *        node scripts/bible/auth-routing-model-choices.mjs --primary  (the primary is the best-ranked
 *                                                                       non-fable claude-code model)
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ID = /\bclaude-(opus|sonnet|fable|haiku)-(\d+(?:-\d+)?)\b/g;
export const PINS_FILE = "scripts/bible/auth-routing-model-pins.json";
const PIN_FIELDS = ["site", "model", "decidedBy", "decidedOn", "ticket", "reason", "review"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const PRIMARY_SITE = "agents.defaults.model.primary";

const KEY =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)|^\s*["']?([A-Za-z_$][\w$-]*)["']?\s*:/;
const keyOf = (line) => {
  const m = KEY.exec(line);
  return m ? (m[1] ?? m[2]) : null;
};
const indentOf = (line) => /^\s*/.exec(line)[0].length;

/** The symbol of line `i`: its key with the keys of the blocks around it, or `§ <heading>` for prose. */
export function siteSymbol(lines, i, markdown = false) {
  const inFrontmatter =
    markdown &&
    lines[0]?.trim() === "---" &&
    lines.slice(1).findIndex((l) => l.trim() === "---") + 1 > i;
  if (markdown && !inFrontmatter) {
    for (let j = i; j >= 0; j--) {
      const h = /^#+\s+(.*)$/.exec(lines[j]);
      if (h) return `§ ${h[1].trim()}`;
    }
    return "§ (top)";
  }
  const own = keyOf(lines[i]);
  if (!own) return null;
  const keys = [own];
  let indent = indentOf(lines[i]);
  for (let j = i - 1; j >= 0 && indent > 0; j--) {
    if (!lines[j].trim()) continue;
    const n = indentOf(lines[j]);
    const k = n < indent ? keyOf(lines[j]) : null;
    if (k) {
      keys.unshift(k);
      indent = n;
    }
  }
  return keys.join(".");
}

/**
 * Judge every Claude model a choice site names.
 * found: [{ site, label, id, line }] — `line` keys `best` (opus, sonnet, … or "primary").
 * Returns { problems, pinned }; any problem is red.
 */
export function evaluate(found, best, pins, today) {
  const problems = [];
  const pinned = [];
  const declared = new Map();
  for (const p of pins) {
    const missing = PIN_FIELDS.filter((f) => typeof p?.[f] !== "string" || !p[f].trim());
    if (missing.length)
      problems.push(`pin ${p?.site ?? "(no site)"}: missing ${missing.join(", ")}`);
    else if (!ISO_DATE.test(p.decidedOn) || !ISO_DATE.test(p.review))
      problems.push(`pin ${p.site}: decidedOn and review must be YYYY-MM-DD`);
    else if (declared.has(p.site)) problems.push(`pin ${p.site}: declared twice`);
    else {
      declared.set(p.site, p);
      continue;
    }
    declared.set(p?.site, null); // malformed: reported, never green
  }
  const bySite = new Map();
  for (const f of found) bySite.set(f.site, [...(bySite.get(f.site) ?? []), f]);
  const valid = new Map();
  for (const [site, pin] of declared) {
    if (!pin) continue;
    const at = bySite.get(site) ?? [];
    const lines = [...new Set(at.map((f) => f.label))];
    if (at.length === 0)
      problems.push(
        `pin ${site}: the site names no Claude model now (pin says ${pin.model}); drop or fix the pin`,
      );
    else if (lines.length > 1)
      problems.push(
        `pin ${site}: ${lines.length} lines share this site (${lines.join(", ")}); a pin names one`,
      );
    else if (!at.some((f) => f.id === pin.model))
      problems.push(
        `${lines[0]}: names ${at.map((f) => f.id).join(" ")}, but its pin says ${pin.model}; drop or fix the pin`,
      );
    else valid.set(site, pin);
  }
  for (const f of found) {
    const want = best[f.line];
    if (!want) {
      problems.push(`${f.label}: names ${f.id}, but no claude-code/${f.line} model has a rank`);
      continue;
    }
    if (f.id === want.id) continue;
    const behind = `${f.label}: names ${f.id}, best-ranked ${f.line} is ${want.id} (rank ${want.rank})`;
    const pin = valid.get(f.site);
    if (!pin) {
      if (!declared.has(f.site)) problems.push(`${behind}; no pin declares ${f.site}`);
      continue; // a declared but broken pin is already reported above
    }
    const who = `${pin.decidedBy}, ${pin.decidedOn}, ${pin.ticket}`;
    if (f.id !== pin.model) problems.push(`${behind}; its pin covers only ${pin.model}`);
    else if (pin.review < today)
      problems.push(`${behind}; its pin (${who}) expired on ${pin.review}`);
    else pinned.push(`${f.label}: ${f.id} pinned (${who}), review ${pin.review}`);
  }
  return { problems, pinned };
}

function localDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function main(argv) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const configPath =
    process.env.OPENCLAW_CONFIG_PATH ?? path.join(os.homedir(), ".openclaw", "openclaw.json");
  if (!existsSync(configPath)) {
    console.error(`FAIL: ${configPath} not found — the rank table lives there`);
    return 1;
  }
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const pinsPath = path.join(repoRoot, PINS_FILE);
  const pins = existsSync(pinsPath) ? (JSON.parse(readFileSync(pinsPath, "utf8")).pins ?? []) : [];
  const ranked = Object.entries(cfg.agents?.defaults?.models ?? {}).filter(
    ([key, v]) => key.startsWith("claude-code/") && typeof v?.rank === "number",
  );
  const found = [];
  const best = {};

  if (argv.includes("--primary")) {
    // The primary: best-ranked claude-code model EXCLUDING fable (fable = escalation tier, 2026-07-21).
    const subs = ranked.filter(([key]) => !key.includes("fable"));
    if (!subs.length) {
      console.error("FAIL: no ranked non-fable claude-code model");
      return 1;
    }
    const [key, v] = subs.reduce((a, b) => (b[1].rank < a[1].rank ? b : a));
    best.primary = { id: key.slice("claude-code/".length), rank: v.rank };
    const p = cfg.agents?.defaults?.model?.primary ?? "";
    const id = p.startsWith("claude-code/") ? p.slice("claude-code/".length) : p;
    found.push({ site: PRIMARY_SITE, label: `${configPath} ${PRIMARY_SITE}`, id, line: "primary" });
    const { problems, pinned } = evaluate(
      found,
      best,
      pins.filter((x) => x?.site === PRIMARY_SITE),
      localDate(),
    );
    return report(problems, pinned, `primary ${p} is the best-ranked non-fable claude-code model`);
  }

  // Best-ranked claude-code model per line.
  for (const [key, v] of ranked) {
    const m = /^claude-code\/(claude-(opus|sonnet|fable|haiku)-[\d-]+)$/.exec(key);
    if (m && (!best[m[2]] || v.rank < best[m[2]].rank)) best[m[2]] = { id: m[1], rank: v.rank };
  }
  const collect = (site, label, text) => {
    for (const m of text.matchAll(ID)) found.push({ site, label, id: m[0], line: m[1] });
  };
  // `pick` blanks the lines that are not choices; it keeps the line count, so labels are real lines.
  function scanFile(rel, pick = (t) => t) {
    const text = readFileSync(path.join(repoRoot, rel), "utf8");
    const lines = text.split("\n");
    const markdown = rel.endsWith(".md");
    pick(text)
      .split("\n")
      .forEach((line, i) => {
        if (!line.includes("claude-")) return;
        const symbol = siteSymbol(lines, i, markdown) ?? `line ${i + 1}`;
        collect(`${rel}:${symbol}`, `${rel}:${i + 1} (${symbol})`, line);
      });
  }
  const dirs = (rel) =>
    readdirSync(path.join(repoRoot, rel), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => `${rel}/${d.name}`);

  const bridge = "extensions/tinkerclaw-tinker-bridge";
  const prefrontal = "extensions/tinkerclaw-prefrontal";
  scanFile(`${bridge}/prompts/subagent-helper.md`);
  scanFile(`${bridge}/prompts/orchestration-disposition.md`);
  scanFile(`${bridge}/src/defaults.ts`, (t) => {
    const at = t.indexOf("export const MODEL_ALIASES");
    return t.slice(0, at).replace(/[^\n]/g, "") + t.slice(at);
  });
  for (const d of dirs(`${bridge}/crons`)) {
    if (existsSync(path.join(repoRoot, d, "job.json"))) scanFile(`${d}/job.json`);
  }
  scanFile(`${prefrontal}/prefrontal-types.ts`);
  scanFile(`${prefrontal}/orchestration-deps.ts`);
  // Kits and recipes: only the `model: name:` line is a choice; the prose around it is history.
  const modelNameLines = (t) =>
    t
      .split("\n")
      .map((l) => (/^\s+name:\s*"claude-/.test(l) ? l : ""))
      .join("\n");
  for (const d of dirs(`${prefrontal}/kits`)) {
    if (existsSync(path.join(repoRoot, d, "kit.md"))) scanFile(`${d}/kit.md`, modelNameLines);
  }
  for (const d of dirs(`${prefrontal}/recipes`)) {
    if (existsSync(path.join(repoRoot, d, "recipe.md"))) scanFile(`${d}/recipe.md`, modelNameLines);
  }
  scanFile("extensions/tinkerclaw-round-table/src/real-participant.ts");

  // Live config: the primary, the heartbeat, and prefrontal's planner + routes.
  const pfPath = "plugins.entries.tinkerclaw-prefrontal.config";
  const pf = cfg.plugins?.entries?.["tinkerclaw-prefrontal"]?.config ?? {};
  const live = [
    [PRIMARY_SITE, cfg.agents?.defaults?.model?.primary],
    ["agents.defaults.heartbeat.model", cfg.agents?.defaults?.heartbeat?.model],
    [`${pfPath}.model`, pf.model],
    [`${pfPath}.summaryModel`, pf.summaryModel],
  ];
  for (const [tier, list] of Object.entries(pf.effortRouting ?? {})) {
    live.push([`${pfPath}.effortRouting.${tier}`, (list ?? []).join(" ")]);
  }
  for (const [site, value] of live) {
    if (typeof value === "string") collect(site, `${configPath} ${site}`, value);
  }

  const { problems, pinned } = evaluate(found, best, pins, localDate());
  const summary = Object.entries(best)
    .map(([line, b]) => `${line}=${b.id}`)
    .join(" ");
  return report(
    problems,
    pinned,
    `every model choice names the best-ranked model of its line (${summary})`,
  );
}

function report(problems, pinned, okText) {
  if (problems.length) {
    console.error(
      `FAIL: ${problems.length} model choice(s) behind the rank table or its pins (${PINS_FILE})`,
    );
    for (const p of problems) console.error(`  ${p}`);
    return 1;
  }
  console.log(`OK: ${okText}${pinned.length ? `, or a declared pin (${pinned.length})` : ""}`);
  for (const p of pinned) console.log(`  ${p}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
