#!/usr/bin/env node
/**
 * How many commands change effect class between two versions of the classifier? Counts only: no command is printed and
 * nothing is written, so it can read a private command store.
 *
 *   node scripts/reclass-count.mjs [OLD.ts [NEW.ts]] < commands.jsonl
 *
 * stdin holds one JSON object per line, `{"command": "..."}`; other lines are counted as skipped. NEW is the classifier of
 * this checkout unless a path is given. Without OLD, "old" is the class the new classifier says an upload had before it
 * counted as a send (`was`). For a check that does not rest on that, take the old file from git:
 *
 *   git show 227f6bb57d3:extensions/tinkerclaw-amygdala/src/effect-class.ts > /tmp/old-effect-class.ts
 *   node scripts/reclass-count.mjs /tmp/old-effect-class.ts < commands.jsonl
 *
 * Node 22.18 or later reads the .ts files as they are; before that, add `--experimental-strip-types` after `node`.
 */
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const [oldPath, newPath = fileURLToPath(new URL("../src/effect-class.ts", import.meta.url))] =
  process.argv.slice(2);
if (process.stdin.isTTY) {
  console.error("usage: node reclass-count.mjs [OLD.ts [NEW.ts]] < commands.jsonl");
  process.exit(2);
}

const load = async (path) => {
  try {
    return (await import(pathToFileURL(resolve(path)).href)).classifyEffect;
  } catch (err) {
    if (err?.code === "ERR_UNKNOWN_FILE_EXTENSION") {
      console.error(
        "this Node cannot read .ts files: use node --experimental-strip-types <script>",
      );
      process.exit(2);
    }
    throw err;
  }
};
const now = await load(newPath);
const before = oldPath ? await load(oldPath) : null;

const totals = new Map(); // class -> [old, new]
const changes = new Map(); // "old -> new" -> count
let read = 0;
let skipped = 0;

const total = (cls) => totals.get(cls) ?? totals.set(cls, [0, 0]).get(cls);

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) {
    continue;
  }
  let command;
  try {
    command = JSON.parse(line)?.command;
  } catch {
    // not JSON: counted below
  }
  if (typeof command !== "string") {
    skipped += 1;
    continue;
  }
  read += 1;
  const is = now("Bash", command);
  const was = before ? before("Bash", command).value : (is.was ?? is.value);
  total(was)[0] += 1;
  total(is.value)[1] += 1;
  if (was !== is.value) {
    const key = `${was} -> ${is.value}`;
    changes.set(key, (changes.get(key) ?? 0) + 1);
  }
}

const byCount = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
const changed = [...changes.values()].reduce((sum, n) => sum + n, 0);
console.log(`commands: ${read}, lines skipped: ${skipped}`);
console.log(`\n${"class".padEnd(24)}${"old".padStart(8)}${"new".padStart(8)}`);
for (const [cls, [o, n]] of [...totals].toSorted((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`${cls.padEnd(24)}${String(o).padStart(8)}${String(n).padStart(8)}`);
}
console.log(`\nchanged class: ${changed}`);
for (const [key, n] of [...changes].toSorted(byCount)) {
  console.log(`  ${key.padEnd(32)}${String(n).padStart(8)}`);
}
