import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  __resetTranscriptIndexRegistryForTest,
  __setTranscriptIndexRegistryLimitsForTest,
  getTranscriptIndex,
  onTranscriptIndexRelease,
  prewarmTranscriptIndex,
  setTranscriptIndexHeldAbove,
  TranscriptIndex,
} from "./transcript-index.js";

// FORK 2026-11-29 (gateway-memory lane): a demoted index drops its parsed rows and keeps its
// structure; its next refresh reads the rows back. Every case compares what it then serves with a
// fresh index over the same bytes (rows deep-equal, same order), and checks the epoch: unchanged
// for an unchanged or appended file, new for a file rewritten in place or replaced.

const H = { type: "session", version: 3, id: "s", timestamp: "t", cwd: "/" };
const m = (id: string, parentId: string | null, text = `text of ${id}`) => ({
  type: "message",
  id,
  parentId,
  timestamp: "t",
  message: { role: "user", content: text },
});
const line = (o: object) => JSON.stringify(o) + "\n";

const dirs: string[] = [];
function tmp(lines: object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ti-demote-"));
  dirs.push(dir);
  const p = path.join(dir, "t.jsonl");
  fs.writeFileSync(p, lines.map(line).join(""));
  return p;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  __resetTranscriptIndexRegistryForTest();
});

/** What an index serves: the branch's raw rows and every entry line's raw row. */
function served(ix: TranscriptIndex) {
  const view = ix.refresh();
  return {
    epoch: view.epoch,
    branch: view.entries.map((e) => e.raw),
    all: ix.allEntries().map((e) => e.raw),
    fidelity: ix.fidelity(),
  };
}

function fresh(p: string) {
  return served(new TranscriptIndex(p));
}

const chain = (n: number) => {
  const out: object[] = [H];
  for (let i = 0; i < n; i++) out.push(m(`e${i}`, i === 0 ? null : `e${i - 1}`));
  return out;
};

describe("TranscriptIndex demotion", () => {
  it("re-reads the rows of an unchanged file: same epoch, equal rows, new objects", () => {
    const p = tmp(chain(50));
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    expect(ix.demote()).toBe(true);
    expect(ix.isMaterialized).toBe(false);
    expect(ix.materializedBytes).toBe(0);
    expect(ix.allEntries().every((e) => e.raw === undefined)).toBe(true);
    const after = served(ix);
    expect(ix.isMaterialized).toBe(true);
    expect(after.epoch).toBe(before.epoch);
    expect(after.branch).toStrictEqual(before.branch);
    expect(after.all).toStrictEqual(before.all);
    expect(after.branch[0]).not.toBe(before.branch[0]);
    expect(ix.rematerializations).toBe(1);
    expect(ix.stats.fullBuilds).toBe(1);
  });

  it("a demoted index that grew parses only the tail and keeps its epoch", () => {
    const p = tmp(chain(20));
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    fs.appendFileSync(p, line(m("tail", "e19")));
    const after = served(ix);
    expect(after.epoch).toBe(before.epoch);
    expect(ix.stats).toMatchObject({ fullBuilds: 1, tailParses: 1 });
    const reference = fresh(p);
    expect(after.branch).toStrictEqual(reference.branch);
    expect(after.all).toStrictEqual(reference.all);
  });

  it("an in-place edit that keeps every length still serves the new bytes", () => {
    const p = tmp([H, m("aa", null, "first"), m("bb", "aa", "second")]);
    const ix = new TranscriptIndex(p);
    served(ix);
    ix.demote();
    // Same bytes count, same ids, other text: neither probe sees it; the rows read back are the
    // file's current ones (a materialized index would have kept serving the old text).
    const text = fs.readFileSync(p, "utf8").replace("first", "FIRST");
    fs.writeFileSync(p, text);
    const st = fs.statSync(p);
    fs.utimesSync(p, st.atime, new Date(st.mtimeMs - 5000)); // pretend nothing moved
    const after = served(ix);
    expect(after.branch).toStrictEqual(fresh(p).branch);
  });

  it("an in-place edit that changes an indexed id is a full rebuild with a new epoch", () => {
    const p = tmp([H, m("aa", null), m("bb", "aa"), m("cc", "bb")]);
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    const text = fs.readFileSync(p, "utf8").replace('"id":"bb"', '"id":"BB"');
    fs.writeFileSync(p, text);
    const after = served(ix);
    expect(after.epoch).not.toBe(before.epoch);
    expect(ix.stats.fullBuilds).toBe(2);
    const reference = fresh(p);
    expect(after.branch).toStrictEqual(reference.branch);
    expect(after.all).toStrictEqual(reference.all);
    expect(after.fidelity).toStrictEqual(reference.fidelity);
  });

  it("a rotated file (new inode on the path) is a full rebuild with a new epoch", () => {
    const p = tmp(chain(10));
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    const next = `${p}.next`;
    fs.writeFileSync(next, [H, m("r0", null), m("r1", "r0")].map(line).join(""));
    fs.renameSync(next, p);
    const after = served(ix);
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.branch).toStrictEqual(fresh(p).branch);
  });

  it("keeps duplicated ids and the branch walk exactly as a fresh read has them", () => {
    const p = tmp([H, m("a", null), m("b", "a"), m("b", "a", "second copy"), m("c", "b")]);
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    const after = served(ix);
    expect(after).toStrictEqual(before);
    expect(after.fidelity.duplicateIds).toBe(1);
  });

  it("materializeInSlices installs the same rows the synchronous read gives", async () => {
    const p = tmp(chain(200));
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    let pauses = 0;
    const installed = await ix.materializeInSlices(512, async () => {
      pauses++;
    });
    expect(installed).toBe(true);
    expect(pauses).toBeGreaterThan(5);
    expect(ix.isMaterialized).toBe(true);
    expect(ix.allEntries().map((e) => e.raw)).toStrictEqual(before.all);
    const noopsBefore = ix.stats.noops;
    expect(served(ix)).toStrictEqual(before);
    expect(ix.stats.noops).toBe(noopsBefore + 1); // nothing left to read
  });

  it("materializeInSlices gives way when the index changes underneath it", async () => {
    const p = tmp(chain(200));
    const ix = new TranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    const installed = await ix.materializeInSlices(512, async () => {
      ix.refresh(); // a synchronous read meanwhile: it reads the rows itself
    });
    expect(installed).toBe(false);
    expect(served(ix)).toStrictEqual(before);
  });
});

describe("transcript index registry: budget, release and held files", () => {
  const files = (n: number) => Array.from({ length: n }, () => tmp(chain(5)));

  it("tells release listeners about each demotion and eviction", () => {
    const released: string[] = [];
    const off = onTranscriptIndexRelease((p) => released.push(p));
    try {
      const [pa, pb, pc] = files(3);
      const size = fs.statSync(pa).size;
      __setTranscriptIndexRegistryLimitsForTest({
        maxBytes: Math.floor(1.5 * size),
        maxEntries: 2,
      });
      // Sizes are counted as of each index's last refresh, so a cap is enforced from the next call.
      getTranscriptIndex(pa).refresh();
      getTranscriptIndex(pb).refresh();
      getTranscriptIndex(pb); // 2 parsed > 1.5: pa demoted
      expect(released).toEqual([pa]);
      getTranscriptIndex(pc).refresh(); // 3 entries > 2: pa evicted
      expect(released).toEqual([pa, pa]);
      getTranscriptIndex(pc); // pb and pc parsed > 1.5: pb demoted
      expect(released).toEqual([pa, pa, pb]);
    } finally {
      off();
    }
  });

  it("neither counts nor demotes a file a cache above holds", () => {
    const [pa, pb] = files(2);
    const size = fs.statSync(pa).size;
    __setTranscriptIndexRegistryLimitsForTest({ maxBytes: size });
    setTranscriptIndexHeldAbove((p) => p === pa);
    const a = getTranscriptIndex(pa);
    a.refresh();
    const b = getTranscriptIndex(pb);
    b.refresh();
    getTranscriptIndex(pb);
    expect(a.isMaterialized).toBe(true);
    expect(b.isMaterialized).toBe(true);
  });

  it("prewarm reads a demoted index's rows back in slices; the next refresh is a no-op", async () => {
    const p = tmp(chain(4000));
    const ix = getTranscriptIndex(p);
    const before = served(ix);
    ix.demote();
    let pauses = 0;
    await prewarmTranscriptIndex(p, {
      minBytes: 1,
      sliceBytes: 16 * 1024,
      pause: async () => {
        pauses++;
      },
    });
    expect(pauses).toBeGreaterThan(3);
    expect(ix.isMaterialized).toBe(true);
    const noops = ix.stats.noops;
    expect(served(ix)).toStrictEqual(before);
    expect(ix.stats.noops).toBe(noops + 1);
    expect(ix.stats.fullBuilds).toBe(1);
  });
});
