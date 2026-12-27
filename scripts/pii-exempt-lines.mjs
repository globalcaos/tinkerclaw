#!/usr/bin/env node
// FORK 2026-12-27 — reviewed line exemptions for the pre-push leak grep (scripts/pii-pre-push.sh).
//
// The private exemption file lives OUTSIDE the repo ($TINKERCLAW_PII_EXEMPT, default
// ~/.config/tinkerclaw/publish/pii-exempt.json). Its `lines[]` entries name one path and the sha256
// of one EXACT line, each with the evidence for why that line is not private. This filter reads a
// `git diff` / `git log -p` stream on stdin and drops an added line only when its file path AND the
// sha256 of its exact text match an entry. Every other byte passes through unchanged.
//
// Why exact text: any change to the line changes its sha256, so the line is scanned again.
// Whole-file entries (`files[]`) are NOT applied here: a file that shows up in a patch has changed,
// so its whole-file sha256 no longer holds.
//
//   node pii-exempt-lines.mjs --check <file>        exit 0 if the file is valid, 1 otherwise
//   node pii-exempt-lines.mjs <file> <allowed-log>  filter stdin to stdout; appends each dropped
//                                                   line's path to <allowed-log>
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

function load(file) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  const lines = data.lines ?? [];
  if (!Array.isArray(lines)) throw new Error("lines is not a list");
  const keys = new Set();
  for (const e of lines) {
    if (typeof e?.path !== "string" || !e.path || typeof e.line_sha256 !== "string") {
      throw new Error("an entry has no path or line_sha256");
    }
    if (!/^[0-9a-f]{64}$/.test(e.line_sha256)) throw new Error("a line_sha256 is not 64 hex");
    if (typeof e.evidence !== "string" || !e.evidence.trim()) {
      throw new Error("an entry has no evidence");
    }
    keys.add(`${e.path}\0${e.line_sha256}`);
  }
  return keys;
}

const args = process.argv.slice(2);
if (args[0] === "--check") {
  try {
    load(args[1]);
    process.exit(0);
  } catch (err) {
    // Never print the file's contents: it describes private matches.
    console.error(`[pii-exempt-lines] invalid exemption file: ${err.message}`);
    process.exit(1);
  }
}

const keys = load(args[0]);
const allowedLog = args[1];
const NL = 0x0a;
let path = null; // file of the hunk lines that follow; null = unknown, nothing is dropped
let inHeader = false;
let rest = Buffer.alloc(0);

function handle(line) {
  // `line` has no trailing newline.
  if (line.subarray(0, 11).toString("latin1") === "diff --git ") {
    inHeader = true;
    path = null;
    return true;
  }
  if (inHeader && line.subarray(0, 4).toString("latin1") === "+++ ") {
    inHeader = false;
    const target = line.subarray(4).toString("utf8");
    // A quoted path (special characters) or /dev/null never matches: those lines are scanned.
    path = target.startsWith("b/") ? target.slice(2) : null;
    return true;
  }
  if (!inHeader && path !== null && line[0] === 0x2b) {
    const sha = createHash("sha256").update(line.subarray(1)).digest("hex");
    if (keys.has(`${path}\0${sha}`)) {
      if (allowedLog) appendFileSync(allowedLog, `${path}\n`);
      return false;
    }
  }
  return true;
}

process.stdin.on("data", (chunk) => {
  let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
  const out = [];
  let start = 0;
  for (let i = buf.indexOf(NL, start); i !== -1; i = buf.indexOf(NL, start)) {
    const line = buf.subarray(start, i);
    if (handle(line)) out.push(buf.subarray(start, i + 1));
    start = i + 1;
  }
  rest = Buffer.from(buf.subarray(start));
  if (out.length) process.stdout.write(Buffer.concat(out));
});
process.stdin.on("end", () => {
  if (rest.length && handle(rest)) process.stdout.write(rest);
});
