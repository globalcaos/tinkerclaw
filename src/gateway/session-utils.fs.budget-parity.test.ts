import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCaches } from "../infra/cache-accounting.js";
import {
  __resetTranscriptReadCacheForTest,
  readSessionMessagesWithCursor,
  readTranscriptFileMessages,
  TRANSCRIPT_CACHE_PROTECT_AFTER_MS,
} from "./session-utils.fs.js";
import { onTranscriptRowsReleased } from "./transcript-index-release.js";
import {
  __setTranscriptIndexRegistryLimitsForTest,
  getTranscriptIndex,
} from "./transcript-index.js";

// FORK 2026-11-29 (gateway-memory lane): the read cache and the index registry share a byte cap;
// over it entries are dropped and indexes demoted (rows dropped, structure kept). Whatever the cap,
// a read must serve exactly what the legacy loader reads from the same bytes. Here the cap holds
// one file, and the reads alternate between files so that every read finds its file dropped.

const tmpDirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-29T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  __resetTranscriptReadCacheForTest();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const header = (id: string) => ({
  type: "session",
  version: 3,
  id,
  timestamp: "2026-11-29T10:00:00.000Z",
  cwd: "/tmp",
});

function turn(i: number, parentId: string | null) {
  const ts = `2026-11-29T10:${String(i % 60).padStart(2, "0")}:00.000Z`;
  return [
    {
      type: "custom",
      customType: "openclaw.prompt-key",
      id: `k${i}`,
      parentId,
      timestamp: ts,
      data: { key: `idem-${i}` },
    },
    {
      type: "message",
      id: `u${i}`,
      parentId: `k${i}`,
      timestamp: ts,
      message: { role: "user", content: `question ${i}`, timestamp: Date.parse(ts) },
    },
    {
      type: "message",
      id: `a${i}`,
      parentId: `u${i}`,
      timestamp: ts,
      message: {
        role: "assistant",
        content: [{ type: "text", text: `answer ${i} `.repeat(20) }],
        stopReason: "stop",
        timestamp: Date.parse(ts) + 1000,
      },
    },
  ];
}

function transcript(sessionId: string, turns: number, from = 0, parent: string | null = null) {
  const entries: object[] = from === 0 ? [header(sessionId)] : [];
  let leaf = parent;
  for (let i = from; i < from + turns; i++) {
    entries.push(...turn(i, leaf));
    leaf = `a${i}`;
  }
  return entries.map((e) => JSON.stringify(e) + "\n").join("");
}

function session(sessionId: string, turns: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsm-budget-"));
  tmpDirs.push(dir);
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, transcript(sessionId, turns));
  return { sessionId, file, storePath: path.join(dir, "sessions.json") };
}

type Session = ReturnType<typeof session>;

/** The production read deep-equals the legacy loader's read of a copy of the same bytes. */
function expectParity(s: Session) {
  const copy = `${s.file}.legacy-copy`;
  fs.copyFileSync(s.file, copy);
  const reference = readTranscriptFileMessages(copy, "legacy").messages;
  fs.rmSync(copy);
  const read = readSessionMessagesWithCursor(s.sessionId, s.storePath, s.file);
  expect(read.messages).toStrictEqual(reference);
  expect(read.epoch).toEqual(expect.any(String));
  return read;
}

describe("transcript reads under the byte cap", () => {
  it("serve the legacy loader's rows through drops, appends, an in-place edit and a rotation", () => {
    const a = session("sa", 40);
    const b = session("sb", 40);
    __setTranscriptIndexRegistryLimitsForTest({ maxBytes: fs.statSync(a.file).size + 10 });

    const a1 = expectParity(a);
    const b1 = expectParity(b); // drops a (cache entry and parsed rows)
    expect(getTranscriptIndex(a.file).isMaterialized).toBe(false);
    const a2 = expectParity(a); // rows read back: same epoch, the cursor stays valid
    expect(a2.epoch).toBe(a1.epoch);

    fs.appendFileSync(b.file, transcript("sb", 3, 40, "a39")); // b grows while dropped
    const b2 = expectParity(b);
    expect(b2.epoch).toBe(b1.epoch);
    expect(b2.messages.length).toBeGreaterThan(b1.messages.length);

    // a rewritten in place while dropped: one indexed id changes, every length stays.
    fs.writeFileSync(a.file, fs.readFileSync(a.file, "utf8").replace('"id":"u7"', '"id":"U7"'));
    expectParity(b);
    const a3 = expectParity(a);
    expect(a3.epoch).not.toBe(a2.epoch);

    // b rotated while dropped: a new file under the same name.
    const next = `${b.file}.next`;
    fs.writeFileSync(next, transcript("sb", 5));
    fs.renameSync(next, b.file);
    expectParity(a);
    const b3 = expectParity(b);
    expect(b3.epoch).not.toBe(b2.epoch);
    expect(b3.messages.length).toBeLessThan(b2.messages.length);
  });

  it("tells the memos which rows were let go", () => {
    const a = session("ra", 10);
    const b = session("rb", 10);
    __setTranscriptIndexRegistryLimitsForTest({ maxBytes: fs.statSync(a.file).size + 10 });
    const released: Array<ReadonlySet<unknown>> = [];
    const off = onTranscriptRowsReleased((rows) => released.push(rows));
    try {
      const first = readSessionMessagesWithCursor(a.sessionId, a.storePath, a.file).messages;
      expect(released).toHaveLength(0);
      readSessionMessagesWithCursor(b.sessionId, b.storePath, b.file);
      expect(released).toHaveLength(1);
      expect(first.every((row) => released[0]!.has(row))).toBe(true);
    } finally {
      off();
    }
  });

  it("keeps the tabs a poll round re-reads instead of the newcomer (scan resistance)", () => {
    const tabs = [session("p0", 20), session("p1", 20), session("p2", 20)];
    const size = fs.statSync(tabs[0]!.file).size;
    __setTranscriptIndexRegistryLimitsForTest({ maxBytes: 2 * size + 10 });
    const hits = () => listCaches().find((c) => c.name === "gateway.transcript-read-cache")!.hits!;
    const round = () => {
      const before = hits();
      for (const tab of tabs) {
        expectParity(tab);
      }
      vi.setSystemTime(Date.now() + TRANSCRIPT_CACHE_PROTECT_AFTER_MS);
      return hits() - before;
    };
    round();
    round();
    // Plain LRU missed on all three every round once they outgrew the cap. Now the tab that was
    // re-read keeps its place and hits every round, and the other two share the second slot (with
    // two slots for three tabs in turn, even a perfect choice averages 1.5 hits a round).
    expect(round()).toBe(1);
    expect(round()).toBe(1);
    expect(tabs.filter((tab) => getTranscriptIndex(tab.file).isMaterialized)).toHaveLength(2);
  });
});
