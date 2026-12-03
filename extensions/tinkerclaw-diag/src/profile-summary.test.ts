import { describe, expect, it } from "vitest";
import { type CpuProfile, packageOf, summarizeProfile } from "./profile-summary.js";

const frame = (functionName: string, url = "", lineNumber = -1) => ({
  functionName,
  url,
  lineNumber,
  columnNumber: lineNumber < 0 ? -1 : 4,
});

const THALAMUS = "file:///srv/openclaw/dist/extensions/tinkerclaw-thalamus/index.js";
const PARSER =
  "file:///srv/openclaw/node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/lib/parse.js";
const CHUNK = "file:///srv/openclaw/dist/skills-AbCd1234.js";

// Hand-made profile. Each sample lasts until the next one; the first delta (700 us,
// start -> first sample) is not attributed. Self times in ms:
// handleTurn 3+5 (two nodes, one frame) = 8, idle 4, processTimers 2, parse 1+1 = 2,
// readSkill 1, stringify 1, gc 1, program 1 (last sample, until endTime). Total 20 ms.
const FIXTURE: CpuProfile = {
  nodes: [
    { id: 1, callFrame: frame("(root)"), children: [2, 3, 4, 5, 8] },
    { id: 2, callFrame: frame("(program)") },
    { id: 3, callFrame: frame("(idle)") },
    { id: 4, callFrame: frame("(garbage collector)") },
    { id: 5, callFrame: frame("handleTurn", THALAMUS, 9), children: [6, 7, 9] },
    { id: 6, callFrame: frame("parse", PARSER, 0) },
    { id: 7, callFrame: frame("readSkill", CHUNK, 41), children: [10] },
    { id: 8, callFrame: frame("processTimers", "node:internal/timers", 511) },
    { id: 9, callFrame: frame("stringify") },
    { id: 10, callFrame: frame("handleTurn", THALAMUS, 9) },
  ],
  startTime: 0,
  endTime: 20_700,
  samples: [5, 3, 10, 8, 6, 6, 7, 9, 4, 2],
  timeDeltas: [700, 3000, 4000, 5000, 2000, 1000, 1000, 1000, 1000, 1000],
};

describe("summarizeProfile", () => {
  const summary = summarizeProfile(FIXTURE, { top: 10 });

  it("splits idle, GC and program time out of the function tables", () => {
    expect(summary).toMatchObject({
      duration_s: 0.021,
      samples: 10,
      idle_pct: 20,
      gc_pct: 5,
      program_pct: 5,
    });
  });

  it("ranks functions by self time, merging nodes of the same frame", () => {
    expect(summary.top_functions).toEqual([
      { function: "handleTurn", url: THALAMUS, line: 10, self_ms: 8, self_pct: 40 },
      { function: "parse", url: PARSER, line: 1, self_ms: 2, self_pct: 10 },
      {
        function: "processTimers",
        url: "node:internal/timers",
        line: 512,
        self_ms: 2,
        self_pct: 10,
      },
      { function: "readSkill", url: CHUNK, line: 42, self_ms: 1, self_pct: 5 },
      { function: "stringify", url: "", line: null, self_ms: 1, self_pct: 5 },
    ]);
  });

  it("groups by file and by package", () => {
    expect(summary.by_file).toEqual([
      { url: THALAMUS, self_ms: 8, self_pct: 40 },
      { url: PARSER, self_ms: 2, self_pct: 10 },
      { url: "node:internal/timers", self_ms: 2, self_pct: 10 },
      { url: "(native)", self_ms: 1, self_pct: 5 },
      { url: CHUNK, self_ms: 1, self_pct: 5 },
    ]);
    expect(summary.by_package).toEqual([
      { name: "extensions/tinkerclaw-thalamus", self_ms: 8, self_pct: 40 },
      { name: "node:internal/timers", self_ms: 2, self_pct: 10 },
      { name: "node_modules/@scope/pkg", self_ms: 2, self_pct: 10 },
      { name: "(native)", self_ms: 1, self_pct: 5 },
      { name: "dist/skills", self_ms: 1, self_pct: 5 },
    ]);
  });

  it("honors top", () => {
    const short = summarizeProfile(FIXTURE, { top: 2 });
    expect(short.top_functions.map((f) => f.function)).toEqual(["handleTurn", "parse"]);
    expect(short.by_file).toHaveLength(2);
  });

  it("falls back to hit counts when the profile has no sample stream", () => {
    const fallback = summarizeProfile({
      nodes: [
        { id: 1, callFrame: frame("(root)"), children: [2, 3] },
        { id: 2, callFrame: frame("hot", "file:///srv/a.js", 0), hitCount: 3 },
        { id: 3, callFrame: frame("(idle)"), hitCount: 1 },
      ],
      startTime: 0,
      endTime: 4000,
    });
    expect(fallback.idle_pct).toBe(25);
    expect(fallback.top_functions[0]).toMatchObject({ function: "hot", self_ms: 3, self_pct: 75 });
  });
});

describe("packageOf", () => {
  it.each([
    [
      "file:///home/u/src/tinkerclaw/extensions/tinkerclaw-fractal-reflection/src/run.ts",
      "extensions/tinkerclaw-fractal-reflection",
    ],
    [
      "file:///home/u/src/tinkerclaw/dist/extensions/tinkerclaw-thalamus/index.js",
      "extensions/tinkerclaw-thalamus",
    ],
    ["file:///home/u/.openclaw/extensions/some-plugin/index.js", "extensions/some-plugin"],
    [
      "file:///app/node_modules/.pnpm/@anthropic-ai+sdk@1.2.3/node_modules/@anthropic-ai/sdk/core.js",
      "node_modules/@anthropic-ai/sdk",
    ],
    ["file:///app/node_modules/ws/lib/receiver.js", "node_modules/ws"],
    ["file:///usr/lib/node_modules/openclaw/dist/reply-Bk-vR56D.js", "dist/reply"],
    [
      "file:///usr/lib/node_modules/openclaw/dist/extensions/telegram/index.js",
      "extensions/telegram",
    ],
    ["file:///usr/lib/node_modules/openclaw/node_modules/ws/index.js", "node_modules/ws"],
    ["file:///app/extensions/x/node_modules/yaml/dist/index.js", "node_modules/yaml"],
    ["node:fs", "node:fs"],
    ["node:internal/streams/readable", "node:internal/streams"],
    ["node:internal/timers", "node:internal/timers"],
    ["file:///home/u/src/tinkerclaw/src/gateway/server-methods.ts", "src/gateway"],
    ["file:///home/u/src/tinkerclaw/src/index.ts", "src/index.ts"],
    ["file:///home/u/src/tinkerclaw/dist/reply-Bk-vR56D.js", "dist/reply"],
    ["file:///home/u/src/tinkerclaw/dist/abort-cutoff-C-K-sTlj.js", "dist/abort-cutoff"],
    ["file:///home/u/src/tinkerclaw/dist/abort-cutoff.runtime.js", "dist/abort-cutoff.runtime"],
    ["file:///home/u/src/tinkerclaw/dist/plugin-sdk/core.js", "dist/plugin-sdk"],
    ["", "(native)"],
    ["file:///opt/tool/main.js", "(other)"],
    ["evalmachine.<anonymous>", "(other)"],
  ])("%s -> %s", (url, expected) => {
    expect(packageOf(url)).toBe(expected);
  });
});
