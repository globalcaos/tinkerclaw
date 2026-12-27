// Read the local phone book in memory only. Never print a parse error: it can include JSON text.
import { readFileSync } from "node:fs";

const suffixes = new Set();
try {
  const book = JSON.parse(
    readFileSync(`${process.env.HOME}/.openclaw/workspace/memory/people/_aliases.json`, "utf8"),
  );
  for (const contact of Object.values(book)) {
    const phones = contact.phones ?? [];
    if (!Array.isArray(phones)) throw new Error("Invalid phones");
    for (const phone of phones) {
      if (typeof phone !== "string") throw new Error("Invalid phone");
      // One string can hold two numbers ("+34 … / +44 …"): take a suffix from each part as well.
      for (const part of [phone, ...phone.split(/[+,;/|]|\s{2,}/)]) {
        const digits = part.replace(/\D/g, "");
        if (digits.length >= 9) suffixes.add(digits.slice(-9));
      }
    }
  }
  if (!suffixes.size) throw new Error("Empty phone book");
} catch {
  console.error("[pii-pre-push] BLOCKED: cannot load usable phones from the local _aliases.json");
  process.exit(1);
}

// Check at each digit boundary so a following space and another number cannot hide a hit.
function hasPhone(text) {
  // Separators between digit groups: dots, spaces (NBSP too), brackets, ASCII and Unicode
  // hyphens and dashes (pasted Word text), slashes and underscores.
  for (const [run] of text.matchAll(/\d[\d.\s()\-\u2010-\u2015\u2212/_]*/g)) {
    const digits = run.replace(/\D/g, "");
    for (let end = 9; end <= digits.length; end++) {
      if (suffixes.has(digits.slice(end - 9, end))) return true;
    }
  }
  return false;
}

// Unified patches, not a grep of '+' lines: a line of content can itself start with '++ '.
let file = "";
let line = 0;
let hits = 0;
let message = ""; // the commit whose message is being read (the hook marks it), else ""
let newFile = ""; // the b/ path of a "diff --git" header, checked when the file is new
// The hook marks each commit message with a per-push random tag, so a message cannot fake one.
const tag = process.env.PII_MSG_TAG ?? "";
const msgStart = tag ? `\x1ePII-MSG-${tag} ` : null;
const msgEnd = tag ? `\x1ePII-END-${tag}` : null;
const block = (where) => {
  if (++hits <= 30) console.error(`[pii-pre-push] BLOCKED: phone-book match ${where}`);
  process.exitCode = 1;
};
function onLine(row) {
  if (msgStart && row.startsWith(msgStart)) {
    const sha = row.slice(msgStart.length).trim();
    message = /^[0-9a-f]{4,40}$/.test(sha) ? sha : "?";
    line = 0;
  } else if (msgEnd && row === msgEnd) {
    message = "";
  } else if (message) {
    if (hasPhone(row)) block(`in the message of commit ${message}`);
  } else if (row.startsWith("diff --git ")) {
    file = "";
    line = 0;
    const b = row.lastIndexOf(" b/");
    newFile = b > 0 ? row.slice(b + 3) : "";
  } else if (!line && row.startsWith("new file mode")) {
    // An empty new file has no +++ line: its name is only in the "diff --git" header.
    if (newFile && hasPhone(newFile)) block("in a file name ([redacted path])");
  } else if (!line && row.startsWith("+++ ")) {
    file = row.slice(4).replace(/^b\//, "").trimEnd();
    if (hasPhone(file)) {
      file = "[redacted path]";
      block("in a file name ([redacted path])");
    }
  } else if (!line && /^(?:rename|copy) to /.test(row)) {
    // A pure rename or copy has no +++ line: its new name is only here.
    if (hasPhone(row.replace(/^(?:rename|copy) to /, "")))
      block("in a file name ([redacted path])");
  } else if (!line && row.startsWith("Binary files ")) {
    const added = / and b\/(.*) differ$/.exec(row)?.[1];
    if (added && hasPhone(added)) block("in a file name ([redacted path])");
  } else if (row.startsWith("@@ ")) {
    line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row)?.[1]);
    if (!file || !Number.isInteger(line)) throw new Error("Invalid patch header");
  } else if (line && row.startsWith("+")) {
    if (hasPhone(row)) block(`at ${file}:${line}`);
    line++;
  } else if (line && row.startsWith(" ")) {
    line++;
  }
}

// Split on LF only, as Git does: a lone CR inside an added line must not start a new line.
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const rows = (rest + chunk).split("\n");
  rest = rows.pop();
  for (const row of rows) onLine(row.endsWith("\r") ? row.slice(0, -1) : row);
});
process.stdin.on("end", () => {
  if (rest) onLine(rest.endsWith("\r") ? rest.slice(0, -1) : rest);
});
