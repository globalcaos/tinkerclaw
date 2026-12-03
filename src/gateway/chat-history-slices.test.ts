import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  __claudeCliTranscriptCacheTesting as cliCache,
  prewarmClaudeCliSessionTranscript,
  readClaudeCliSessionMessages,
} from "./cli-session-history.claude.js";
import {
  __resetCliHistoryMergeMemoForTest,
  augmentChatHistoryWithCliSessionImports,
} from "./cli-session-history.js";
import {
  __tinkerBridgeSessionMapCacheTesting,
  listTinkerBridgeCliSessionIdsForOpenclawSession,
  resolveTinkerBridgeCliSessionIdForOpenclawSession,
} from "./tinker-bridge-session-map.js";
import {
  __resetTranscriptIndexRegistryForTest,
  getTranscriptIndex,
  prewarmTranscriptIndex,
  TranscriptIndex,
} from "./transcript-index.js";

// FORK 2026-11-28 — the pieces behind chat.history's prewarm and memo, each against the code path
// it replaces: the session map's grouped lookup against the old whole-map scan, a sliced index
// build against a one-piece refresh(), a sliced claude-cli read against a one-piece read, and the
// merge memo against a fresh merge.

const dirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-slices-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  __resetTranscriptIndexRegistryForTest();
  cliCache.reset();
  __resetCliHistoryMergeMemoForTest();
  __tinkerBridgeSessionMapCacheTesting.clear();
});

/** Deterministic pseudo-random numbers, so a failure reproduces. */
function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

describe("tinker-bridge session map: grouped lookup = whole-map scan", () => {
  // The two readers exactly as they were before the index (2026-10-02 / 2026-05-21).
  function oldResolve(map: Record<string, Record<string, unknown>>, target: string) {
    let best: unknown;
    let bestAt = -1;
    for (const entry of Object.values(map)) {
      if (typeof entry?.openclawSessionId !== "string" || entry.openclawSessionId !== target) {
        continue;
      }
      if (typeof entry.sessionId !== "string" || !entry.sessionId.trim()) {
        continue;
      }
      const at =
        typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0;
      if (at > bestAt) {
        bestAt = at;
        best = entry.sessionId;
      }
    }
    return best;
  }
  function oldList(map: Record<string, Record<string, unknown>>, target: string) {
    const firstSeen = new Map<string, number>();
    for (const entry of Object.values(map)) {
      if (typeof entry?.openclawSessionId !== "string" || entry.openclawSessionId !== target) {
        continue;
      }
      const id = typeof entry.sessionId === "string" ? entry.sessionId.trim() : "";
      if (!id) {
        continue;
      }
      const at =
        typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0;
      const seen = firstSeen.get(id);
      if (seen === undefined || at < seen) {
        firstSeen.set(id, at);
      }
    }
    return [...firstSeen.entries()].toSorted((a, b) => a[1] - b[1]).map(([id]) => id);
  }

  it("answers every target the same on random maps", () => {
    const rand = rng(7);
    for (let round = 0; round < 20; round++) {
      const home = tmpDir();
      const map: Record<string, Record<string, unknown>> = {};
      const targets = ["a", "b", "c", " a", "d"];
      for (let i = 0; i < 300; i++) {
        const pick = rand();
        map[`tinker-sp-${i}`] = {
          openclawSessionId: pick < 0.05 ? 42 : targets[Math.floor(rand() * targets.length)],
          sessionId:
            pick < 0.1
              ? ""
              : pick < 0.15
                ? 7
                : pick < 0.2
                  ? " padded "
                  : `cli-${Math.floor(rand() * 40)}`,
          updatedAt:
            pick < 0.3
              ? undefined
              : pick < 0.35
                ? Number.NaN
                : pick < 0.4
                  ? -5
                  : Math.floor(rand() * 50),
        };
      }
      fs.mkdirSync(path.join(home, ".openclaw", "tinker-bridge"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".openclaw", "tinker-bridge", "session-map.json"),
        JSON.stringify(map),
      );
      __tinkerBridgeSessionMapCacheTesting.clear();
      for (const target of ["a", "b", "c", "d", "e"]) {
        expect(
          resolveTinkerBridgeCliSessionIdForOpenclawSession({
            openclawSessionId: target,
            homeDir: home,
          }),
        ).toBe(oldResolve(map, target));
        expect(
          listTinkerBridgeCliSessionIdsForOpenclawSession({
            openclawSessionId: target,
            homeDir: home,
          }),
        ).toEqual(oldList(map, target));
      }
    }
  });
});

const H = { type: "session", version: 3, id: "s", timestamp: "t", cwd: "/" };
const entry = (id: string, parentId: string | null, text = "x") => ({
  type: "message",
  id,
  parentId,
  timestamp: "t",
  message: { role: "user", content: text },
});

describe("prewarmTranscriptIndex: sliced full build = one-piece refresh()", () => {
  const fixtures: Array<{ name: string; body: string }> = [
    {
      name: "plain chain",
      body: [H, entry("a", null), entry("b", "a"), entry("c", "b")]
        .map((o) => JSON.stringify(o) + "\n")
        .join(""),
    },
    {
      name: "a line longer than the slice, a blank line and a corrupt line",
      body:
        [H, entry("a", null, "y".repeat(500)), entry("b", "a")]
          .map((o) => JSON.stringify(o) + "\n")
          .join("") +
        "\n{not json\n" +
        JSON.stringify(entry("c", "b")) +
        "\n",
    },
    {
      name: "unterminated JSON tail",
      body:
        [H, entry("a", null), entry("b", "a")].map((o) => JSON.stringify(o) + "\n").join("") +
        JSON.stringify(entry("c", "b")),
    },
    {
      name: "torn tail, unindexed line, duplicate id",
      body:
        [H, entry("a", null), [1, 2], entry("b", "a"), entry("b", "a", "again")]
          .map((o) => JSON.stringify(o) + "\n")
          .join("") + '{"type":"mess',
    },
  ];

  for (const fx of fixtures) {
    it(fx.name, async () => {
      const file = path.join(tmpDir(), "t.jsonl");
      fs.writeFileSync(file, fx.body);
      const reference = new TranscriptIndex(file);
      const refView = reference.refresh();

      let pauses = 0;
      await prewarmTranscriptIndex(file, {
        minBytes: 0,
        sliceBytes: 17,
        pause: async () => {
          pauses += 1;
        },
      });
      expect(pauses).toBeGreaterThan(0);
      const prewarmed = getTranscriptIndex(file);
      expect(prewarmed.stats.fullBuilds).toBe(1);
      const view = prewarmed.refresh();
      expect(prewarmed.stats.noops).toBe(1); // the read after the prewarm parses nothing
      expect(view.entries.map((e) => e.raw)).toStrictEqual(refView.entries.map((e) => e.raw));
      expect(prewarmed.allEntries().map((e) => e.raw)).toStrictEqual(
        reference.allEntries().map((e) => e.raw),
      );
      expect(prewarmed.fidelity()).toStrictEqual(reference.fidelity());
      // And the next append is a tail parse on the prewarmed index, as on the reference.
      fs.appendFileSync(file, "\n" + JSON.stringify(entry("z", null)) + "\n");
      expect(prewarmed.refresh().entries.map((e) => e.id)).toStrictEqual(
        reference.refresh().entries.map((e) => e.id),
      );
      expect(prewarmed.fidelity()).toStrictEqual(reference.fidelity());
    });
  }

  it("leaves a current index and a small file alone", async () => {
    const file = path.join(tmpDir(), "t.jsonl");
    fs.writeFileSync(file, [H, entry("a", null)].map((o) => JSON.stringify(o) + "\n").join(""));
    await prewarmTranscriptIndex(file); // under the default 2 MiB floor
    const ix = getTranscriptIndex(file);
    expect(ix.stats.fullBuilds).toBe(0);
    ix.refresh();
    await prewarmTranscriptIndex(file, { minBytes: 0 });
    expect(getTranscriptIndex(file)).toBe(ix); // noop: not rebuilt
  });
});

function cliLine(i: number, pad = 0): string {
  return [
    JSON.stringify({
      type: "user",
      uuid: `u${i}`,
      timestamp: `2026-11-28T10:00:0${i % 10}.000Z`,
      message: { role: "user", content: `q${i}` },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: `t${i}`,
      timestamp: `2026-11-28T10:00:0${i % 10}.100Z`,
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "tool_use", id: `tool${i}`, name: "Bash", input: { i } }],
        stop_reason: "tool_use",
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: `r${i}`,
      timestamp: `2026-11-28T10:00:0${i % 10}.200Z`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `tool${i}`, content: "ok" }],
      },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: `a${i}`,
      timestamp: `2026-11-28T10:00:0${i % 10}.300Z`,
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: `a${i} ${"z".repeat(pad)}` }],
        stop_reason: "end_turn",
      },
    }),
  ].join(i % 3 === 0 ? "\r\n" : "\n");
}

describe("prewarmClaudeCliSessionTranscript: sliced read = one-piece read", () => {
  function setup(body: string) {
    const home = tmpDir();
    const dir = path.join(home, ".claude", "projects", "-p");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "cli-1.jsonl");
    fs.writeFileSync(file, body);
    return { home, file };
  }
  const read = (home: string) =>
    readClaudeCliSessionMessages({ cliSessionId: "cli-1", homeDir: home });
  const opts = { minBytes: 0, sliceBytes: 13, pause: async () => {} };

  it("full read, partial trailing line, long line, CRLF", async () => {
    const body =
      Array.from({ length: 12 }, (_, i) => cliLine(i, i === 4 ? 400 : 0)).join("\n") +
      "\n" +
      cliLine(12).slice(0, 40);
    const { home } = setup(body);
    const cold = read(home);
    cliCache.reset();
    await prewarmClaudeCliSessionTranscript({ cliSessionId: "cli-1", homeDir: home }, opts);
    expect(cliCache.stats().fullReads).toBe(1);
    const warm = read(home);
    expect(cliCache.stats().hits).toBe(1);
    expect(warm).toStrictEqual(cold);
  });

  it("long tail, then re-verify, then a rotation", async () => {
    const { home, file } = setup(Array.from({ length: 4 }, (_, i) => cliLine(i)).join("\n") + "\n");
    read(home);
    fs.appendFileSync(file, Array.from({ length: 6 }, (_, i) => cliLine(i + 4)).join("\n") + "\n");
    await prewarmClaudeCliSessionTranscript({ cliSessionId: "cli-1", homeDir: home }, opts);
    expect(cliCache.stats().tailReads).toBe(1);
    const afterTail = read(home);
    cliCache.reset();
    expect(afterTail).toStrictEqual(read(home));

    expect(cliCache.expireVerification(file)).toBe(true);
    await prewarmClaudeCliSessionTranscript({ cliSessionId: "cli-1", homeDir: home }, opts);
    const reverified = read(home);
    cliCache.reset();
    expect(reverified).toStrictEqual(read(home));

    const next = `${file}.next`;
    fs.writeFileSync(next, Array.from({ length: 3 }, (_, i) => cliLine(i + 20)).join("\n") + "\n");
    fs.renameSync(next, file);
    await prewarmClaudeCliSessionTranscript({ cliSessionId: "cli-1", homeDir: home }, opts);
    const rotated = read(home);
    cliCache.reset();
    expect(rotated).toStrictEqual(read(home));
  });
});

describe("augmentChatHistoryWithCliSessionImports memo", () => {
  it("a repeat with the same rows and transcripts reuses the merge; a change recomputes it", () => {
    const home = tmpDir();
    const dir = path.join(home, ".claude", "projects", "-p");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "cli-1.jsonl");
    fs.writeFileSync(file, Array.from({ length: 5 }, (_, i) => cliLine(i)).join("\n") + "\n");
    const local = [
      { role: "user", content: "q0", timestamp: Date.parse("2026-11-28T10:00:00.000Z") },
      { role: "assistant", content: [{ type: "text", text: "local answer" }], timestamp: 1 },
    ];
    const call = (rows: unknown[]) =>
      augmentChatHistoryWithCliSessionImports({
        entry: undefined,
        cliSessionIds: ["cli-1"],
        localMessages: rows,
        homeDir: home,
      });
    const first = call(local.slice());
    const second = call(local.slice());
    expect(second).not.toBe(first);
    expect(second).toStrictEqual(first);
    second.forEach((row, i) => expect(row).toBe(first[i])); // the memo's rows, not a re-merge

    // Other local rows (same content, new objects): recomputed, same answer.
    const fresh = call(local.map((row) => ({ ...row })));
    expect(fresh[0]).not.toBe(first[0]);
    expect(fresh).toStrictEqual(first);

    // The transcript grew: recomputed, and equal to a merge with every cache cold.
    fs.appendFileSync(file, cliLine(9) + "\n");
    const grown = call(local);
    cliCache.reset();
    __resetCliHistoryMergeMemoForTest();
    expect(grown).toStrictEqual(call(local));
  });
});
