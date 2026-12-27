import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetTranscriptOpenCacheForTest,
  forgetTranscriptOpenCache,
  openSessionManagerForRun,
  transcriptOpenCacheSnapshot,
  transcriptOpenStats,
} from "./transcript-open-incremental.js";

// Force the sliced path on small test files, and yield as often as possible.
const FORCE = { minBytes: 0, sliceMs: 0 } as const;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-open-inc-"));
  __resetTranscriptOpenCacheForTest();
});
afterEach(() => {
  __resetTranscriptOpenCacheForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Line = Record<string, unknown>;
const header = (extra: Line = {}): Line => ({
  type: "session",
  version: 3,
  id: "sess-1",
  timestamp: "2026-12-25T00:00:00.000Z",
  cwd: "/w",
  ...extra,
});
const msg = (id: string, parentId: string | null, role: string, text: string): Line => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-12-25T00:00:01.000Z",
  message:
    role === "assistant"
      ? {
          role,
          content: [{ type: "text", text }],
          api: "openai-responses",
          provider: "openclaw",
          model: "m",
          stopReason: "stop",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
          timestamp: 1,
        }
      : role === "toolResult"
        ? {
            role,
            toolCallId: `call-${id}`,
            toolName: "read",
            content: [{ type: "text", text }],
            isError: false,
            timestamp: 1,
          }
        : { role, content: [{ type: "text", text }], timestamp: 1 },
});
const compaction = (id: string, parentId: string, firstKeptEntryId: string): Line => ({
  type: "compaction",
  id,
  parentId,
  timestamp: "2026-12-25T00:00:02.000Z",
  summary: `summary before ${id}`,
  firstKeptEntryId,
  tokensBefore: 1000,
});
const custom = (id: string, parentId: string, data: unknown): Line => ({
  type: "custom",
  customType: "openclaw.test",
  data,
  id,
  parentId,
  timestamp: "2026-12-25T00:00:03.000Z",
});
const label = (id: string, parentId: string, targetId: string, text?: string): Line => ({
  type: "label",
  id,
  parentId,
  timestamp: "2026-12-25T00:00:04.000Z",
  targetId,
  label: text,
});

const toJsonl = (lines: Line[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
function writeFile(name: string, content: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

/** A linear chain of N user/assistant/toolResult messages, ids m1..mN. */
function chain(n: number, from = 1, parent: string | null = null, prefix = "m"): Line[] {
  const out: Line[] = [];
  let p = parent;
  for (let i = from; i < from + n; i++) {
    const id = `${prefix}${i}`;
    const role = i % 3 === 1 ? "user" : i % 3 === 2 ? "assistant" : "toolResult";
    out.push(msg(id, p, role, `${role} text ${i} ${"x".repeat(200)} é ✓`));
    p = id;
  }
  return out;
}

/** Counts event-loop turns while `fn` runs: 0 means `fn` blocked the loop the whole time. */
async function loopTurnsDuring<T>(fn: () => Promise<T>): Promise<{ value: T; turns: number }> {
  let turns = 0;
  let running = true;
  const tick = () => {
    if (!running) {
      return;
    }
    turns++;
    setImmediate(tick);
  };
  setImmediate(tick);
  try {
    const value = await fn();
    return { value, turns };
  } finally {
    running = false;
  }
}

/** Every field pi keeps, plus what a run reads, must equal pi's own full open. */
function expectSameAsPi(actual: SessionManager, file: string): void {
  const reference = SessionManager.open(file);
  const ref = reference as unknown as Record<string, unknown>;
  const got = actual as unknown as Record<string, unknown>;
  expect(Object.keys(got).toSorted()).toEqual(Object.keys(ref).toSorted());
  for (const key of Object.keys(ref)) {
    expect(got[key], `field ${key}`).toEqual(ref[key]);
  }
  expect(actual.getLeafId()).toBe(reference.getLeafId());
  expect(actual.getHeader()).toEqual(reference.getHeader());
  expect(actual.getEntries()).toEqual(reference.getEntries());
  expect(actual.getBranch()).toEqual(reference.getBranch());
  expect(actual.buildSessionContext()).toEqual(reference.buildSessionContext());
  expect(actual.getTree()).toEqual(reference.getTree());
  expect(Object.getPrototypeOf(actual)).toBe(SessionManager.prototype);
}

async function openAndCheck(
  file: string,
  options: Parameters<typeof openSessionManagerForRun>[1] = FORCE,
) {
  const { value, turns } = await loopTurnsDuring(() => openSessionManagerForRun(file, options));
  expectSameAsPi(value, file);
  // The bug: the old open parsed the whole file in one synchronous block.
  expect(turns, "the event loop turned during the open").toBeGreaterThan(0);
  return value;
}

describe("openSessionManagerForRun", () => {
  it("matches pi's full parse on a transcript with no compaction, then reuses the cache", async () => {
    const lines = [header(), ...chain(60)];
    const file = writeFile("plain.jsonl", toJsonl(lines));
    await openAndCheck(file);
    expect(transcriptOpenStats.coldParses).toBe(1);

    const size = fs.statSync(file).size;
    fs.appendFileSync(file, toJsonl(chain(4, 61, "m60")));
    await openAndCheck(file);
    expect(transcriptOpenStats.warmOpens).toBe(1);
    // Only the held-back last line plus the appended bytes were parsed.
    expect(transcriptOpenStats.lastBytesParsed).toBeLessThan(fs.statSync(file).size - size + 2000);
  });

  it("matches pi on several compactions along the path, across warm reopens", async () => {
    const a = chain(30);
    const c1 = compaction("c1", "m30", "m20");
    const b = chain(30, 31, "c1");
    const c2 = compaction("c2", "m60", "m55");
    const c3 = compaction("c3", "c2", "m58");
    const tail = chain(10, 61, "c3");
    const file = writeFile("comp.jsonl", toJsonl([header(), ...a, c1, ...b, c2, c3, ...tail]));
    const first = await openAndCheck(file);
    expect(first.buildSessionContext().messages[0]).toMatchObject({ role: "compactionSummary" });

    fs.appendFileSync(file, toJsonl([compaction("c4", "m70", "m66"), ...chain(5, 71, "c4")]));
    await openAndCheck(file);
    fs.appendFileSync(file, toJsonl(chain(3, 76, "m75")));
    await openAndCheck(file);
    expect(transcriptOpenStats.coldParses).toBe(1);
    expect(transcriptOpenStats.warmOpens).toBe(2);
  });

  it("matches pi on a tree with several leaves, labels and a leaf that is not on the longest branch", async () => {
    const trunk = chain(20);
    const branchA = chain(15, 1, "m10", "a");
    const branchB = chain(8, 1, "m15", "b");
    const lbl = label("l1", "b8", "m5", "bookmark");
    const lblClear = label("l2", "l1", "m7", undefined);
    const lblSet = label("l3", "l2", "m7", "again");
    const branchC = chain(3, 1, "a7", "c");
    const file = writeFile(
      "tree.jsonl",
      toJsonl([header(), ...trunk, ...branchA, ...branchB, lbl, lblClear, lblSet, ...branchC]),
    );
    const m = await openAndCheck(file);
    expect(m.getLeafId()).toBe("c3");
    expect(m.getLabel("m7")).toBe("again");

    fs.appendFileSync(file, toJsonl([...chain(2, 1, "b4", "d"), custom("z1", "d2", { n: 1 })]));
    const again = await openAndCheck(file);
    expect(again.getLeafId()).toBe("z1");
    expect(transcriptOpenStats.warmOpens).toBe(1);
  });

  it("matches pi on a torn last line, before and after the writer finishes it", async () => {
    const lines = [header(), ...chain(40)];
    const whole = JSON.stringify(msg("m41", "m40", "user", "finished later"));
    const cut = Math.floor(whole.length / 2);
    const file = writeFile("torn.jsonl", toJsonl(lines) + whole.slice(0, cut));
    const torn = await openAndCheck(file);
    expect(torn.getLeafId()).toBe("m40");

    // The writer completes the line, then appends another.
    fs.appendFileSync(
      file,
      whole.slice(cut) + "\n" + JSON.stringify(msg("m42", "m41", "assistant", "ok")) + "\n",
    );
    const fixed = await openAndCheck(file);
    expect(fixed.getLeafId()).toBe("m42");
    expect(transcriptOpenStats.warmOpens).toBe(1);
  });

  it("matches pi when a crash left a torn line and the next append glued onto it", async () => {
    const lines = [header(), ...chain(40)];
    const torn = JSON.stringify(msg("m41", "m40", "user", "lost")).slice(0, 30);
    const file = writeFile("glued.jsonl", toJsonl(lines) + torn);
    await openAndCheck(file);
    // pi skips the glued line (torn fragment + m42) as malformed; so must we.
    fs.appendFileSync(
      file,
      toJsonl([msg("m42", "m40", "user", "after crash"), msg("m43", "m42", "assistant", "x")]),
    );
    const m = await openAndCheck(file);
    expect(m.getEntry("m42")).toBeUndefined();
    expect(m.getLeafId()).toBe("m43");
  });

  it("follows pi's whole-file trim: BOM and blank lines at the start, odd spaces on the last line", async () => {
    const body = toJsonl([header(), ...chain(20)]).trimEnd();
    const nbsp = "\u00a0";
    const file = writeFile(
      "trim.jsonl",
      "\n  \n\ufeff" +
        body +
        "\n" +
        JSON.stringify(msg("m21", "m20", "user", "last")) +
        nbsp +
        "\n\n \n",
    );
    const m = await openAndCheck(file);
    // pi trims the whole file, so the last line parses even with a no-break space after it.
    expect(m.getLeafId()).toBe("m21");

    // Once it is no longer last, pi no longer trims it and skips it; the cache must not remember it.
    fs.appendFileSync(file, toJsonl([msg("m22", "m20", "assistant", "next")]));
    const after = await openAndCheck(file);
    expect(after.getEntry("m21")).toBeUndefined();
    expect(after.getLeafId()).toBe("m22");
  });

  it("gives every run its own objects: in-place edits by a run never reach the next run", async () => {
    const file = writeFile("mut.jsonl", toJsonl([header(), ...chain(30)]));
    const first = await openAndCheck(file);
    // What enforceToolResultLimitInPlace and friends do to live messages.
    for (const entry of first.getEntries()) {
      if (entry.type === "message") {
        const message = entry.message as unknown as Record<string, unknown>;
        message.content = [{ type: "text", text: "[truncated]" }];
        delete message.timestamp;
      }
    }
    (first.getEntries()[0] as unknown as Record<string, unknown>).id = "renamed";
    const second = await openAndCheck(file);
    expect(transcriptOpenStats.warmOpens).toBe(1);
    expect(second.getEntries()).not.toEqual(first.getEntries());
  });

  it("keeps an own __proto__ key exactly as JSON.parse does", async () => {
    const odd = JSON.parse(
      '{"type":"custom","customType":"t","id":"p1","parentId":"m5","timestamp":"t","data":{"__proto__":{"x":1},"y":2}}',
    );
    const file = writeFile(
      "proto.jsonl",
      toJsonl([header(), ...chain(5), odd, ...chain(3, 6, "p1")]),
    );
    await openAndCheck(file);
    fs.appendFileSync(file, toJsonl(chain(1, 9, "m8")));
    const m = await openAndCheck(file);
    const data = (m.getEntry("p1") as unknown as { data: Record<string, unknown> }).data;
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(data, "__proto__")).toBe(true);
  });

  it("parses from scratch when the file was replaced, shortened or rewritten", async () => {
    const file = writeFile("swap.jsonl", toJsonl([header(), ...chain(30)]));
    await openAndCheck(file);

    // Replaced by rename (session repair, compaction successor): new inode.
    const tmp = path.join(dir, "swap.tmp");
    fs.writeFileSync(tmp, toJsonl([header(), ...chain(31)]));
    fs.renameSync(tmp, file);
    await openAndCheck(file);
    expect(transcriptOpenStats.coldParses).toBe(2);

    // Shortened in place.
    fs.writeFileSync(file, toJsonl([header(), ...chain(10)]));
    await openAndCheck(file);
    expect(transcriptOpenStats.coldParses).toBe(3);

    // Same length, same inode, header rewritten in place.
    const before = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, before.replace('"cwd":"/w"', '"cwd":"/v"'));
    const m = await openAndCheck(file);
    expect(m.getCwd()).toBe("/v");
    expect(transcriptOpenStats.coldParses).toBe(4);
  });

  it("sees a same-length rewrite of one line deep inside a cached prefix (the secret scrubber)", async () => {
    const file = writeFile("scrub.jsonl", toJsonl([header(), ...chain(3000)]));
    await openAndCheck(file);
    const bytes = fs.readFileSync(file);
    // Keep it clear of the byte windows a sampled check would read: both 64 KiB edges and 32
    // evenly spaced 1 KiB samples of the prefix. Only a hash of every byte sees this change.
    const end = transcriptOpenCacheSnapshot()[0]?.committedEnd ?? 0;
    expect(end).toBeGreaterThan(256 * 1024);
    const windows: Array<[number, number]> = [
      [0, 64 * 1024],
      [end - 64 * 1024, end],
    ];
    for (let i = 1; i <= 32; i++) {
      const at = Math.floor((end * i) / 33);
      windows.push([at, at + 1024]);
    }
    let target = -1;
    for (let id = 1500; id < 2900 && target < 0; id++) {
      const at = bytes.indexOf(`"id":"m${id}"`);
      const lineEnd = bytes.indexOf(0x0a, at);
      if (windows.every(([a, b]) => lineEnd < a || at - 64 >= b)) {
        target = id;
      }
    }
    expect(target).toBeGreaterThan(0);
    const text = bytes.toString("utf8");
    const old = `text ${target} ${"x".repeat(200)}`;
    const scrubbed = `text ${target} ${"y".repeat(200)}`;
    expect(text.split(old)).toHaveLength(2);
    fs.writeFileSync(file, text.replace(old, scrubbed));
    expect(fs.statSync(file).size).toBe(bytes.length);

    const m = await openAndCheck(file);
    expect(JSON.stringify(m.getEntries())).toContain(scrubbed);
    expect(transcriptOpenStats.coldParses).toBe(2);
  });

  it("forgets a file on request (the gateway's rewrite watcher)", async () => {
    const file = writeFile("forget.jsonl", toJsonl([header(), ...chain(20)]));
    await openAndCheck(file);
    expect(transcriptOpenCacheSnapshot()).toHaveLength(1);
    forgetTranscriptOpenCache(path.relative(process.cwd(), file));
    expect(transcriptOpenCacheSnapshot()).toEqual([]);
  });

  it("walks every branch without Array#unshift and gives pi's answer for every entry", async () => {
    const trunk = chain(400);
    const side = chain(50, 1, "m200", "s");
    const lines = [header(), ...trunk, ...side, label("l1", "s50", "m10", "here")];
    const file = writeFile("branch.jsonl", toJsonl(lines));
    const small = writeFile("branch-small.jsonl", toJsonl([header(), ...chain(5)]));
    const managers = [
      await openAndCheck(file),
      // A small file goes to pi's own open and still gets the linear walk.
      await openSessionManagerForRun(small),
    ];
    for (const m of managers) {
      const unshift = vi.spyOn(Array.prototype, "unshift");
      let got: unknown[];
      let unshiftCalls: number;
      try {
        got = m.getBranch();
      } finally {
        unshiftCalls = unshift.mock.calls.length;
        unshift.mockRestore();
      }
      expect(unshiftCalls).toBe(0);
      const piGetBranch = SessionManager.prototype.getBranch;
      expect(got).toEqual(piGetBranch.call(m));
      for (const entry of m.getEntries()) {
        expect(m.getBranch(entry.id)).toEqual(piGetBranch.call(m, entry.id));
      }
      expect(m.getBranch("no-such-id")).toEqual([]);
      expect(Object.keys(m)).not.toContain("getBranch");
    }
  });

  it("appends from the run land in the same file and format pi uses", async () => {
    const file = writeFile("append.jsonl", toJsonl([header(), ...chain(12)]));
    const m = await openAndCheck(file);
    const id = m.appendMessage({
      role: "user",
      content: [{ type: "text", text: "new" }],
      timestamp: 2,
    });
    const lastLine = fs.readFileSync(file, "utf8").trimEnd().split("\n").at(-1) ?? "";
    expect(JSON.parse(lastLine)).toMatchObject({ type: "message", id, parentId: "m12" });
    const reopened = await openAndCheck(file);
    expect(reopened.getLeafId()).toBe(id);
  });

  it("hands headers pi would reject or migrate to pi's own open", async () => {
    const oldVersion = writeFile("v2.jsonl", toJsonl([header({ version: 2 }), ...chain(5)]));
    const m = await openSessionManagerForRun(oldVersion, FORCE);
    expect(transcriptOpenStats.fallbacks.migration).toBe(1);
    expect(m.getLeafId()).toBe(SessionManager.open(oldVersion).getLeafId());
    expect(transcriptOpenCacheSnapshot()).toEqual([]);

    const noHeader = writeFile("nohdr.jsonl", toJsonl(chain(5)));
    await openSessionManagerForRun(noHeader, FORCE);
    expect(transcriptOpenStats.fallbacks["no-header"]).toBe(1);
  });

  it("keeps the cache inside its byte budget", async () => {
    const a = writeFile("a.jsonl", toJsonl([header(), ...chain(40)]));
    const b = writeFile("b.jsonl", toJsonl([header(), ...chain(40, 1, null, "n")]));
    const budget = Math.floor(fs.statSync(a).size * 1.5);
    await openAndCheck(a, { ...FORCE, cacheBytes: budget });
    await openAndCheck(b, { ...FORCE, cacheBytes: budget });
    expect(transcriptOpenCacheSnapshot().map((e) => path.basename(e.file))).toEqual(["b.jsonl"]);

    await openAndCheck(a, { ...FORCE, cacheBytes: 0 });
    expect(transcriptOpenCacheSnapshot().map((e) => path.basename(e.file))).toEqual(["b.jsonl"]);
  });

  it("drops a file left idle for 30 minutes while another file keeps being opened", async () => {
    // The open's yields use setImmediate, which stays real; only the idle timer and the clock are faked.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const a = writeFile("idle-a.jsonl", toJsonl([header(), ...chain(20)]));
      const b = writeFile("idle-b.jsonl", toJsonl([header(), ...chain(20, 1, null, "n")]));
      const names = () =>
        transcriptOpenCacheSnapshot()
          .map((e) => path.basename(e.file))
          .toSorted();
      await openSessionManagerForRun(a, FORCE);
      for (let minute = 0; minute <= 40; minute += 10) {
        if (minute > 0) {
          await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        }
        await openSessionManagerForRun(b, FORCE);
        if (minute === 20) {
          expect(names(), "nothing is idle yet at 20 min").toEqual([
            "idle-a.jsonl",
            "idle-b.jsonl",
          ]);
        }
      }
      expect(names(), "A was opened once, 40 min ago").toEqual(["idle-b.jsonl"]);

      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(names(), "B idle for 30 min too").toEqual([]);
    } finally {
      __resetTranscriptOpenCacheForTest();
      vi.useRealTimers();
    }
  });

  it("serves a file truncated to exactly the cached prefix from the cache, then its appends", async () => {
    const file = writeFile("cut.jsonl", toJsonl([header(), ...chain(30)]));
    await openAndCheck(file);
    const [cached] = transcriptOpenCacheSnapshot();
    expect(cached?.committedEnd).toBeGreaterThan(0);

    // Drops only the held-back last line: the size equals committedEnd, so the size check passes.
    fs.truncateSync(file, cached.committedEnd);
    await openAndCheck(file);
    expect(transcriptOpenStats.warmOpens).toBe(1);
    expect(transcriptOpenStats.coldParses).toBe(1);

    fs.appendFileSync(file, toJsonl(chain(3, 31, "m29")));
    await openAndCheck(file);
    expect(transcriptOpenStats.warmOpens).toBe(2);
  });
});
