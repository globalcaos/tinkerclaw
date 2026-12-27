#!/usr/bin/env node
// FORK 2026-12-23 (Spanish switch, ui-lang.ts): lists the English words the page shows, read from the source, so
// the Spanish dictionary (src/ui-es.json) can be checked for gaps. It finds the texts put on elements (textContent,
// title, aria-label, placeholder, data-hint), the text between tags in HTML templates, and labels handed to the
// page's own helpers. It cannot see a text built from pieces at run time: ui-translate.ts counts those on the page.
//
//   node tinker-ui/scripts/harvest-ui-strings.mjs            → JSON array of strings on stdout
//   node tinker-ui/scripts/harvest-ui-strings.mjs --missing  → only those src/ui-es.json lacks
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

function files(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else if (/\.ts$/.test(e.name) && !/\.test\.ts$|\.d\.ts$|generated/.test(e.name)) out.push(p);
  }
  return out;
}

const PATTERNS = [
  /\.(?:textContent|innerText|title|placeholder)\s*=\s*(["'`])((?:(?!\1)[^\\\n]|\\.)+)\1/g,
  /setAttribute\(\s*["'](?:aria-label|title|placeholder|data-hint)["']\s*,\s*(["'`])((?:(?!\1)[^\\\n]|\\.)+)\1/g,
  /\b(?:title|placeholder|aria-label|data-hint)=\\?"([^"$<>{}\\]{2,160})\\?"/g,
  /\b(?:uiText|lookText\([^,]+,|t|text|page\.text|label)\(\s*(["'])((?:(?!\1)[^\\\n]|\\.)+)\1\s*\)/g,
  /\b(?:label|title|hint|heading|text|empty|placeholder|tooltip|ask|name)\s*:\s*(["'])((?:(?!\1)[^\\\n]|\\.)+)\1/g,
  /\.append\(\s*(["'])((?:(?!\1)[^\\\n]|\\.)+)\1\s*\)/g,
  />\s*([A-Za-z][^<>{}$`\n]{1,160}?)\s*</g,
  // Any quoted sentence: a capital, then words (log lines and errors are skipped below).
  /(["'])([A-Z][a-z]*[ ,][^"'\\\n]{2,180})\1/g,
];

/** A text a person reads: words, not a class name, a key, a CSS rule or a path. */
function looksLikeUiText(s) {
  if (s.length < 2 || s.length > 200) return false;
  if (!/[A-Za-z]{2}/.test(s)) return false;
  if (/^[a-z0-9_.:/#-]+$/.test(s)) return false; // a key, a class, a path
  if (/^[A-Z0-9_]+$/.test(s)) return false; // a constant
  if (/[{};]|=>|\bfunction\b|^\s*[.#][\w-]+\s*$/.test(s)) return false;
  if (/^(?:https?:|\/|~\/|\.\/)/.test(s)) return false;
  if (/^[\w-]+\.(?:ts|js|md|json|css|png|svg|html)$/.test(s)) return false;
  if (/^(?:var\(|rgba?\(|#[0-9a-f]{3,8}$|\d+(?:px|em|rem|%|ms|s)\b)/i.test(s)) return false;
  return /[A-Z]|\s/.test(s);
}

const found = new Set();
for (const f of files(SRC)) {
  // Comments, logs and thrown errors are not on the page.
  const text = readFileSync(f, "utf8")
    .split("\n")
    .filter((l) => !/^\s*(?:\/\/|\*|\/\*)|console\.|\blog\.|throw new|new Error\(/.test(l))
    .join("\n");
  for (const re of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const raw = (m[2] ?? m[1] ?? "")
        .replace(/\\(["'`\\])/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      if (raw.includes("${")) continue;
      if (looksLikeUiText(raw)) found.add(raw);
    }
  }
}

let list = [...found].sort();
if (process.argv.includes("--missing")) {
  const have = JSON.parse(readFileSync(join(SRC, "ui-es.json"), "utf8"));
  list = list.filter((s) => !(s in have));
}
process.stdout.write(`${JSON.stringify(list, null, 1)}\n`);
