#!/usr/bin/env node
// Writes a SYNTHETIC pi transcript shaped like the 25 Dec mega-chat (no real content):
// ~54k entries, ~263 MB, 91 compactions (52 on the active path), ~600 side branches, images and
// thinking in old history, and a last-compaction region of ~65 MB dominated by ~37 KB
// `openclaw.runtime-context` custom messages and `tinker-bridge-tool` custom entries.
// Usage: node scripts/bench/synthetic-transcript.mjs <out.jsonl> [scale=1]
import fs from "node:fs";

const out = process.argv[2];
const scale = Number(process.argv[3] ?? "1");
if (!out) {
  console.error("usage: synthetic-transcript.mjs <out.jsonl> [scale]");
  process.exit(2);
}

let seed = 0x5eed1225;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
};
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const WORDS = [
  "gateway",
  "session",
  "transcript",
  "compaction",
  "the",
  "and",
  "loop",
  "worker",
  "model",
  "árbol",
  "camión",
  "niño",
  "façana",
  "çà",
  "📦",
  "✓",
  "→",
  "Wenlow",
  "ticket",
  "lane",
  "build",
  "build1",
  "spark",
  "pi",
  "merge",
  "develop",
  "review",
  "token",
  "seat",
  "quota",
  "fix",
  "test",
];
function text(bytes) {
  const parts = [];
  let n = 0;
  while (n < bytes) {
    const w = pick(WORDS);
    parts.push(w);
    n += w.length + 1;
    if (rand() < 0.0005) {
      parts.push("\ud83c"); // a lone surrogate, as the real file has
    }
  }
  return parts.join(" ");
}
const b64 = (bytes) => {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let s = "";
  for (let i = 0; i < bytes; i++) {
    s += chars[Math.floor(rand() * 64)];
  }
  return s;
};

const fd = fs.openSync(out, "w");
let bytes = 0;
let count = 0;
let nextId = 1;
const newId = () => (nextId++).toString(16).padStart(8, "0");
const ts = (i) => new Date(Date.UTC(2026, 11, 10) + i * 1000).toISOString();
function write(entry) {
  const line = `${JSON.stringify(entry)}\n`;
  fs.writeSync(fd, line);
  bytes += Buffer.byteLength(line);
  count++;
}

write({
  type: "session",
  version: 3,
  id: "synthetic-mega",
  timestamp: ts(0),
  cwd: "/home/x/workspace",
});
let leaf = newId();
write({
  type: "model_change",
  id: leaf,
  parentId: null,
  timestamp: ts(1),
  provider: "claude-code",
  modelId: "claude-opus-5-5",
});
let p = leaf;
leaf = newId();
write({
  type: "thinking_level_change",
  id: leaf,
  parentId: p,
  timestamp: ts(2),
  thinkingLevel: "high",
});

const usage = {
  input: 1200,
  output: 300,
  cacheRead: 90000,
  cacheWrite: 0,
  totalTokens: 91500,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function append(entry) {
  const id = newId();
  write({ ...entry, id, parentId: leaf, timestamp: ts(count) });
  leaf = id;
  return id;
}
const user = (n) => ({
  type: "message",
  message: { role: "user", content: [{ type: "text", text: text(n) }], timestamp: Date.now() },
});
function assistant(n, { thinking = 0, toolCall = false } = {}) {
  const content = [];
  if (thinking) {
    content.push({ type: "thinking", thinking: text(thinking), thinkingSignature: b64(200) });
  }
  content.push({ type: "text", text: text(n) });
  if (toolCall) {
    content.push({
      type: "toolCall",
      id: `toolu_${newId()}`,
      name: pick(["exec", "read", "edit"]),
      arguments: { command: text(80) },
    });
  }
  return {
    type: "message",
    message: {
      role: "assistant",
      content,
      api: "anthropic-messages",
      provider: "claude-code",
      model: "claude-opus-5-5",
      usage,
      stopReason: toolCall ? "toolUse" : "stop",
      timestamp: Date.now(),
    },
  };
}
function toolResult(n, image = 0) {
  const content = [{ type: "text", text: text(n) }];
  if (image) {
    content.push({ type: "image", data: b64(image), mimeType: "image/png" });
  }
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: `toolu_${newId()}`,
      toolName: "exec",
      content,
      isError: false,
      timestamp: Date.now(),
    },
  };
}
const bridgeTool = () => ({
  type: "custom",
  customType: "tinker-bridge-tool",
  data: { tool: "Bash", input: text(600), output: text(1800) },
});
const runtimeContext = (n) => ({
  type: "custom_message",
  customType: "openclaw.runtime-context",
  content: text(n),
  display: false,
  details: { source: "runtime" },
});
const promptKey = () => ({
  type: "custom",
  customType: "openclaw.prompt-key",
  data: { key: newId(), at: Date.now() },
});
const cacheTtl = () => ({
  type: "custom",
  customType: "openclaw.cache-ttl",
  data: { timestamp: Date.now(), provider: "claude-code", modelId: "claude-opus-5-5" },
});

// A turn: prompt key, runtime context, user, then a few assistant/tool rounds, bridge tool rows.
function turn({ old }) {
  append(promptKey());
  append(runtimeContext(old ? 30_000 : 37_000));
  append(user(old ? 1500 : 800));
  const rounds = old ? 2 : 1;
  for (let r = 0; r < rounds; r++) {
    if (old) {
      append(assistant(1200, { thinking: rand() < 0.3 ? 9000 : 0, toolCall: true }));
      append(toolResult(4500, rand() < 0.025 ? 120_000 : 0));
    }
    for (let k = 0; k < (old ? 4 : 8); k++) {
      append(bridgeTool());
    }
  }
  append(assistant(old ? 2500 : 1600));
  append(cacheTtl());
}

// Side branches off the path: abandoned retries (entries that stay in the file, off the path).
function sideBranch(from, size) {
  const saved = leaf;
  leaf = from;
  for (let i = 0; i < size; i++) {
    append(i % 2 ? assistant(3000, { thinking: 2000 }) : toolResult(5000));
  }
  leaf = saved;
}

const targetBytes = 263_000_000 * scale;
const historyBytes = targetBytes * 0.75; // before the last compaction's kept region
let comps = 0;
let sinceComp = 0;
let lastFirstKept = leaf;
// Old history with periodic compactions and side branches.
// oxlint-disable-next-line no-unmodified-loop-condition -- append() raises `bytes`
while (bytes < historyBytes) {
  turn({ old: true });
  sinceComp++;
  if (sinceComp === 2) {
    lastFirstKept = leaf;
  }
  if (rand() < 0.35) {
    sideBranch(leaf, 2 + Math.floor(rand() * 60));
  }
  if (sinceComp >= 25 && comps < 51) {
    append({
      type: "compaction",
      summary: text(1500),
      firstKeptEntryId: lastFirstKept,
      tokensBefore: 180000,
      details: { readFiles: [], modifiedFiles: [] },
    });
    comps++;
    sinceComp = 0;
  }
}
// Off-path compactions (on abandoned branches), to reach 91 compactions in all.
for (let i = 0; i < 39; i++) {
  const saved = leaf;
  append(user(400));
  append({ type: "compaction", summary: text(1500), firstKeptEntryId: leaf, tokensBefore: 150000 });
  leaf = saved;
}
// The last compaction on the path, then the in-context region (~65 MB).
const firstKept = leaf;
turn({ old: false });
append({
  type: "compaction",
  summary: text(2000),
  firstKeptEntryId: firstKept,
  tokensBefore: 200000,
});
// oxlint-disable-next-line no-unmodified-loop-condition -- turn() raises `bytes`
while (bytes < targetBytes) {
  turn({ old: false });
}
fs.closeSync(fd);
console.log(JSON.stringify({ out, bytes, entries: count, compactions: comps + 40 }));
