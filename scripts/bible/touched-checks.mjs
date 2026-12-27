#!/usr/bin/env node
/**
 * FORK 2026-12-24 — the design checks a change may have turned red, in seconds.
 *
 *   git diff -U0 --no-color --no-renames develop...my-branch | node scripts/bible/touched-checks.mjs
 *   node scripts/bible/touched-checks.mjs --all      # every check that reads files (about a minute on a Pi)
 *
 * Why: many `verify:` lines look for an exact line of code, so a commit that rewords the line turns the check red. The
 * full gate (`pnpm bible:invariants`) takes minutes and is no part of a merge, so nobody saw it: on 2026-12-24 develop
 * held 23 of them (bug-log `design-checks-red-unseen`).
 * What: of the checks that read files, runs the few this diff can turn: a phrase the check looks for stands in a
 * changed line of a file it names, a file it names came or went, or the check itself is new. Of a check that also runs
 * tests it runs the reading steps alone. Prints one line per red check, sorted: `<page>: <name>`. It reports and does
 * not judge: exit 0 with red ones too, 2 for a bible it cannot read, 3 when the time was up before every check ran (a
 * list with holes is not printed).
 * Who: the merge tool `merge-to-develop.sh`, before and after a merge, to show what that merge turned red.
 */
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { aimAtCheckout, isEntryPoint, parseFrontmatter } from "../test-invariants.mjs";

const QUOTED = /'([^']*)'|"((?:[^"\\]|\\.)*)"/g;
// Programs that run tests, ask the gateway or the network, or start something: those checks stay with the full gate.
const STARTS =
  /(?<![\w./-])(?:node|npm|npx|pnpm|vitest|bash|sh|timeout|git|curl|ssh|docker|openclaw|systemctl|journalctl|sqlite3)(?![\w-])/;
const PYTHON_STARTS =
  /subprocess|socket|urllib|http\.client|os\.system|popen|sqlite3|import server\b/;
const WORKERS = 2;
const CHECK_LIMIT_MS = 20_000;

/** True when a check, or one step of it, only reads files, so it runs in a moment and without a gateway. */
export function readsFilesOnly(cmd) {
  // A `true shared-build;` check is about the installed build, not about this checkout.
  if (cmd.startsWith("true shared-build;")) {
    return false;
  }
  const bare = cmd.replace(QUOTED, "_");
  return !STARTS.test(bare) && !(/\bpython3?\b/.test(bare) && PYTHON_STARTS.test(cmd));
}

// The steps `&&` joins, brackets and quotes kept whole. None when `||` or `;` stands between them: there a red step
// need not make the check red.
function stepsOf(cmd) {
  const bare = cmd.replace(QUOTED, (quoted) => "_".repeat(quoted.length));
  const steps = [];
  let depth = 0;
  let start = 0;
  for (const { 0: sign, index } of bare.matchAll(/&&|\|\||[;(){}]/g)) {
    if (sign === "(" || sign === "{") {
      depth += 1;
    } else if (sign === ")" || sign === "}") {
      depth -= 1;
    } else if (depth === 0 && sign !== "&&") {
      return [];
    } else if (depth === 0) {
      steps.push(cmd.slice(start, index).trim());
      start = index + sign.length;
    }
  }
  return [...steps, cmd.slice(start).trim()];
}

/** What of a check only reads files: all of it, or the steps beside its test runs. "" when nothing does. */
export function readingSteps(cmd) {
  if (readsFilesOnly(cmd)) {
    return cmd;
  }
  const reading = stepsOf(cmd).filter(readsFilesOnly);
  return reading.some((step) => !/^(?:cd\s|\w+=)/.test(step)) ? reading.join(" && ") : "";
}

/** A unified diff, file by file: its path, whether it came or went, and the text of its changed lines. */
export function readDiff(diff) {
  const changes = [];
  let left = 0; // changed lines still to come in this hunk: a removed `-- x` also starts with `---`
  for (const line of diff.split("\n")) {
    if (left > 0 && /^[+-]/.test(line)) {
      changes.at(-1).text += `${line.slice(1)}\n`;
      left -= 1;
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      left = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1);
    } else if (line.startsWith("diff --git ")) {
      const file = /^diff --git a\/(.+) b\/\1$/.exec(line)?.[1] ?? line; // a quoted name stays as it is
      changes.push({ file, cameOrWent: false, text: "" });
    } else if (/^(?:new|deleted) file mode /.test(line)) {
      changes.at(-1).cameOrWent = true;
    }
  }
  return changes;
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function names(cmd, file) {
  const base = path.posix.basename(file);
  return cmd.includes(base) && new RegExp(`(?<![\\w.-])${escaped(base)}(?![\\w-])`).test(cmd);
}

// The file patterns a check names (`scripts/` + `**` + `/*.test.*`): a new file that fits one is a file it names.
function patternsIn(cmd) {
  return (cmd.match(/[\w@.-]+\/[\w@./*-]*\*[\w@./*-]*/g) ?? []).map((glob) => {
    const parts = glob.split(/(\*\*\/|\*\*|\*)/).map((part) => {
      if (part === "**/") {
        return "(?:.*/)?";
      }
      if (part === "**") {
        return ".*";
      }
      return part === "*" ? "[^/]*" : escaped(part);
    });
    return new RegExp(`(?:^|/)${parts.join("")}$`);
  });
}

/** What a check looks for: each quoted string in it, also those inside a quoted Python program. */
function phrasesIn(cmd) {
  const quoted = [...cmd.matchAll(QUOTED)].map((m) => m[1] ?? m[2]);
  const inside = quoted.flatMap((text) => [...text.matchAll(QUOTED)].map((m) => m[1] ?? m[2]));
  return [...quoted, ...inside].filter((phrase) => phrase.length > 3);
}

function standsIn(text, phrase) {
  if (text.includes(phrase)) {
    return true;
  }
  if (!/[\\[(*+?|^$]/.test(phrase)) {
    return false;
  }
  if (text.includes(phrase.replace(/\\(.)/g, (_, char) => (char === "n" ? "\n" : char)))) {
    return true;
  }
  try {
    return new RegExp(phrase.replaceAll("[[:space:]]", "\\s"), "m").test(text);
  } catch {
    return false; // shell or Python text, not a pattern
  }
}

/** The checks a diff can turn, out of all of them. */
export function touchedChecks(checks, changes) {
  return checks.filter(({ page, cmd, reads }) => {
    const patterns = patternsIn(reads);
    const phrases = phrasesIn(reads);
    return changes.some(({ file, cameOrWent, text }) => {
      if (file === `TINKER_UI_DESIGN_BIBLE/${page}` && text.includes(cmd)) {
        return true;
      }
      if (cameOrWent && patterns.some((pattern) => pattern.test(file))) {
        return true;
      }
      if (!names(reads, file)) {
        return false;
      }
      return cameOrWent || phrases.some((phrase) => standsIn(text, phrase));
    });
  });
}

async function readingChecks(bibleDir) {
  const checks = [];
  for (const page of (await readdir(bibleDir)).filter((name) => name.endsWith(".md")).toSorted()) {
    const { verify } = parseFrontmatter(await readFile(path.join(bibleDir, page), "utf8"));
    for (const { name, cmd } of verify) {
      const reads = cmd ? readingSteps(cmd) : "";
      if (reads) {
        checks.push({ page, name: name ?? cmd.slice(0, 80), cmd, reads });
      }
    }
  }
  return checks;
}

// Many checks name their files from the checkout's root. No login shell (the full gate needs one for `openclaw`): it
// costs more than the check itself on a small machine.
function runCheck(cmd, cwd) {
  return new Promise((resolve) => {
    const options = { cwd, timeout: CHECK_LIMIT_MS, maxBuffer: 16 * 1024 * 1024 };
    execFile("bash", ["-c", cmd], options, (err) =>
      resolve({ ok: !err, timedOut: Boolean(err?.killed) }),
    );
  });
}

async function main() {
  const { values } = parseArgs({
    options: { all: { type: "boolean" }, "limit-s": { type: "string", default: "90" } },
  });
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const bibleDir = path.resolve(
    process.env.BIBLE_DIR?.trim() || path.join(repo, "TINKER_UI_DESIGN_BIBLE"),
  );
  process.env.BIBLE_DIR = bibleDir; // the checks find their checkout by it
  let todo = await readingChecks(bibleDir);
  if (!values.all) {
    let diff = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      diff += chunk;
    }
    todo = touchedChecks(todo, readDiff(diff));
  }
  const deadline = Date.now() + Number(values["limit-s"]) * 1000;
  const red = [];
  let done = 0;
  const queue = todo.values();
  const work = async () => {
    for (const { page, name, reads } of queue) {
      if (Date.now() >= deadline) {
        return;
      }
      const result = await runCheck(aimAtCheckout(reads, bibleDir), path.dirname(bibleDir));
      if (result.timedOut) {
        continue;
      }
      done += 1;
      if (!result.ok) {
        red.push(`${page}: ${name}`);
      }
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, work));
  if (done < todo.length) {
    console.error(`[touched-checks] time was up after ${done} of ${todo.length} checks`);
    process.exit(3);
  }
  for (const line of red.toSorted()) {
    console.log(line);
  }
  console.error(`[touched-checks] ${todo.length} checks run, ${red.length} red`);
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error(`[touched-checks] ${String(err)}`);
    process.exit(2);
  });
}
