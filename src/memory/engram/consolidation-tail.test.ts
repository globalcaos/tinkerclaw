import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readUnprocessedEvents, type ConsolidationMarker } from "./consolidation-tail.js";
import { createEventStore } from "./event-store.js";
import type { MemoryEvent } from "./event-types.js";

let dir: string;
let file: string;
let n = 0;

function ev(content = "x"): MemoryEvent {
  n++;
  return {
    id: `01TEST${String(n).padStart(20, "0")}`,
    timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(),
    turnId: n,
    sessionKey: "s",
    kind: "user_message",
    content,
    tokens: 1,
    metadata: {},
  } as MemoryEvent;
}

function append(...events: MemoryEvent[]): MemoryEvent[] {
  appendFileSync(file, events.map((e) => JSON.stringify(e) + "\n").join(""));
  return events;
}

/** What the old path processed: readAll() then everything after the first line holding lastId. */
function oldUnprocessed(lastId: string | null): MemoryEvent[] {
  const all = createEventStore({ baseDir: dir, sessionKey: "s" }).readAll();
  if (!lastId) {
    return all;
  }
  const i = all.findIndex((e) => e.id === lastId);
  return i >= 0 ? all.slice(i + 1) : all;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engram-tail-"));
  file = join(dir, "events", "s.jsonl");
  createEventStore({ baseDir: dir, sessionKey: "s" }); // makes events/
  n = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("readUnprocessedEvents", () => {
  it("absent file: no events, no marker", async () => {
    const r = await readUnprocessedEvents(file, null, undefined);
    expect(r.events).toEqual([]);
    expect(r.marker).toBeUndefined();
  });

  it("first run reads everything; next run reads only the appended tail, nothing doubled", async () => {
    append(ev(), ev(), ev());
    const r1 = await readUnprocessedEvents(file, null, undefined);
    expect(r1.events).toEqual(oldUnprocessed(null));
    const lastId = r1.events.at(-1)!.id;
    const added = append(ev("new1"), ev("new2"));
    const r2 = await readUnprocessedEvents(file, lastId, r1.marker);
    expect(r2.mode).toBe("tail");
    expect(r2.events).toEqual(added);
    expect(r2.events).toEqual(oldUnprocessed(lastId));
    const r3 = await readUnprocessedEvents(file, r2.events.at(-1)!.id, r2.marker);
    expect(r3.mode).toBe("tail");
    expect(r3.events).toEqual([]);
    expect(r3.marker).toEqual(r2.marker);
  });

  it("the tail reads far fewer bytes than the file", async () => {
    append(...Array.from({ length: 2000 }, () => ev("y".repeat(200))));
    const r1 = await readUnprocessedEvents(file, null, undefined);
    append(ev("tail"));
    const r2 = await readUnprocessedEvents(file, r1.events.at(-1)!.id, r1.marker);
    expect(r2.mode).toBe("tail");
    expect(r2.events.map((e) => e.content)).toEqual(["tail"]);
    expect(r2.bytesRead).toBeLessThan(2000);
  });

  it("state without a marker (the night after the rebuild): full search finds the id", async () => {
    const before = append(ev(), ev(), ev(), ev());
    const lastId = before[1]!.id;
    const r = await readUnprocessedEvents(file, lastId, undefined);
    expect(r.mode).toBe("full");
    expect(r.events).toEqual(oldUnprocessed(lastId));
    expect(r.events).toEqual(before.slice(2));
    // and the marker it leaves makes the next night a tail read
    append(ev("later"));
    const r2 = await readUnprocessedEvents(file, r.events.at(-1)!.id, r.marker);
    expect(r2.mode).toBe("tail");
    expect(r2.events.map((e) => e.content)).toEqual(["later"]);
  });

  it("an id that appears inside another event's text is not taken for the line", async () => {
    const target = ev("target");
    const mention = ev(`mentions ${target.id}`);
    const after = ev("after");
    writeFileSync(file, [mention, target, after].map((e) => JSON.stringify(e) + "\n").join(""));
    const r = await readUnprocessedEvents(file, target.id, undefined);
    expect(r.events).toEqual([after]);
    expect(r.events).toEqual(oldUnprocessed(target.id));
  });

  it("an id not in the file: every event, as the old findIndex path did", async () => {
    append(ev(), ev());
    const r = await readUnprocessedEvents(file, "01NOT-THERE", undefined);
    expect(r.events).toEqual(oldUnprocessed("01NOT-THERE"));
    expect(r.events.length).toBe(2);
  });

  it("replaced file (new inode): falls back to the full search", async () => {
    const a = append(ev(), ev(), ev());
    const r1 = await readUnprocessedEvents(file, null, undefined);
    const tmp = `${file}.new`;
    writeFileSync(tmp, [...a, ev("x2")].map((e) => JSON.stringify(e) + "\n").join(""));
    renameSync(tmp, file);
    const r2 = await readUnprocessedEvents(file, a[2]!.id, r1.marker);
    expect(r2.mode).toBe("full");
    expect(r2.events).toEqual(oldUnprocessed(a[2]!.id));
    expect(r2.events.map((e) => e.content)).toEqual(["x2"]);
  });

  it("truncated file: falls back to the full search", async () => {
    const a = append(ev(), ev(), ev());
    const r1 = await readUnprocessedEvents(file, null, undefined);
    truncateSync(file, r1.marker!.start); // the last line is gone
    const r2 = await readUnprocessedEvents(file, a[2]!.id, r1.marker);
    expect(r2.mode).toBe("full");
    expect(r2.events).toEqual(oldUnprocessed(a[2]!.id));
  });

  it("rewritten in place with a different line at the marker: falls back", async () => {
    const a = append(ev("aaaa"), ev("bbbb"));
    const r1 = await readUnprocessedEvents(file, null, undefined);
    // Same inode, same length, a different event where the marker points.
    const other = { ...a[1]!, id: `${a[1]!.id.slice(0, -1)}Z` };
    writeFileSync(file, [a[0]!, other, ev("cc")].map((e) => JSON.stringify(e) + "\n").join(""));
    const r2 = await readUnprocessedEvents(file, a[1]!.id, r1.marker);
    expect(r2.mode).toBe("full");
    expect(r2.events).toEqual(oldUnprocessed(a[1]!.id));
  });

  it("a stale marker from another inode number never reads the wrong bytes", async () => {
    append(ev(), ev());
    const r1 = await readUnprocessedEvents(file, null, undefined);
    const wrong: ConsolidationMarker = { ...r1.marker!, ino: r1.marker!.ino + 1 };
    const r2 = await readUnprocessedEvents(file, r1.events.at(-1)!.id, wrong);
    expect(r2.mode).toBe("full");
    expect(r2.events).toEqual([]);
  });

  it("a last line still being written is left for later, then read once, never doubled", async () => {
    const a = append(ev(), ev());
    const half = JSON.stringify(ev("half"));
    appendFileSync(file, half.slice(0, 20));
    const r1 = await readUnprocessedEvents(file, null, undefined);
    expect(r1.events).toEqual(a);
    appendFileSync(file, half.slice(20) + "\n");
    const r2 = await readUnprocessedEvents(file, r1.events.at(-1)!.id, r1.marker);
    expect(r2.mode).toBe("tail");
    expect(r2.events.map((e) => e.content)).toEqual(["half"]);
  });

  it("a complete last line without its newline is read, and not read again later", async () => {
    const a = append(ev());
    const b = ev("no-newline");
    appendFileSync(file, JSON.stringify(b));
    const r1 = await readUnprocessedEvents(file, null, undefined);
    expect(r1.events).toEqual([...a, b]);
    appendFileSync(file, "\n");
    const c = append(ev("next"));
    const r2 = await readUnprocessedEvents(file, b.id, r1.marker);
    expect(r2.mode).toBe("tail");
    expect(r2.events).toEqual(c);
  });

  it("a corrupt complete line among the new events throws, as readAll did", async () => {
    append(ev());
    appendFileSync(file, "{not json\n");
    await expect(readUnprocessedEvents(file, null, undefined)).rejects.toThrow();
  });

  it("gives the event loop a turn while reading a big file", async () => {
    append(...Array.from({ length: 30_000 }, () => ev("z".repeat(100))));
    let turns = 0;
    let stop = false;
    const tick = () => {
      if (!stop) {
        turns++;
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    const r = await readUnprocessedEvents(file, "01NOT-THERE", undefined, { yieldAfterMs: 0 });
    stop = true;
    expect(r.events.length).toBe(30_000);
    // The loop also spins while each async read waits (1,300-7,370 turns measured without the
    // pacer); the per-line pacer at 0 ms gives about 60,000.
    expect(turns).toBeGreaterThan(25_000);
  });

  it("a marker line joined to the line before it is not trusted (readAll would throw)", async () => {
    append(ev(), ev(), ev());
    const r1 = await readUnprocessedEvents(file, null, undefined);
    const text = readFileSync(file, "utf-8");
    const m = r1.marker!;
    // the newline just before the last line becomes a space: same length, same inode
    writeFileSync(file, text.slice(0, m.start - 1) + " " + text.slice(m.start));
    append(ev("after"));
    await expect(readUnprocessedEvents(file, r1.events.at(-1)!.id, m)).rejects.toThrow();
    expect(() => oldUnprocessed(r1.events.at(-1)!.id)).toThrow();
  });

  it("an id stored with JSON escapes is still found, as findIndex finds it", async () => {
    const a = ev("first");
    const b = ev("second");
    const c = ev("third");
    const escaped = JSON.stringify(b).replace(`"id":"${b.id}"`, `"id":"\\u0030${b.id.slice(1)}"`);
    expect(b.id.startsWith("0")).toBe(true);
    writeFileSync(file, `${JSON.stringify(a)}\n${escaped}\n${JSON.stringify(c)}\n`);
    const r = await readUnprocessedEvents(file, b.id, undefined);
    expect(r.events).toEqual(oldUnprocessed(b.id));
    expect(r.events.map((e) => e.content)).toEqual(["third"]);
  });

  it("a file rewritten in place during the read is read again, or the read fails; never a wrong cut", async () => {
    const all = append(...Array.from({ length: 20_000 }, () => ev("w".repeat(120))));
    const lines = all.map((e) => JSON.stringify(e));
    const lastId = all[9_999]!.id;
    const start = lines.slice(0, 9_999).reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
    const marker: ConsolidationMarker = {
      ino: statSync(file).ino,
      start,
      end: start + Buffer.byteLength(lines[9_999]!),
    };
    const clean = await readUnprocessedEvents(file, lastId, marker);
    expect(clean.mode).toBe("tail");
    expect(clean.events.length).toBe(10_000);
    // After the first turn of the loop, rewrite the same inode with the anchor's id changed.
    const changed = all.map((e, i) => (i === 9_999 ? { ...e, id: `${e.id.slice(0, -1)}Z` } : e));
    // 200 turns in, the tail read is under way (with yieldAfterMs 0 it yields once per line).
    let k = 0;
    const tick = () => {
      if (++k === 200) {
        writeFileSync(file, changed.map((e) => JSON.stringify(e) + "\n").join(""));
      } else {
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    const settled = await readUnprocessedEvents(file, lastId, marker, { yieldAfterMs: 0 }).then(
      (r) => ({ ok: true as const, r }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    if (settled.ok) {
      expect(settled.r.events).toEqual(oldUnprocessed(lastId));
      expect(settled.r.events.length).toBe(20_000); // the id is gone: every event, as findIndex
    } else {
      expect(String(settled.err)).toMatch(/changed during/);
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "a file it may not read throws; it is not an empty store",
    async () => {
      append(ev());
      chmodSync(file, 0o000);
      try {
        await expect(readUnprocessedEvents(file, null, undefined)).rejects.toThrow();
      } finally {
        chmodSync(file, 0o644);
      }
    },
  );

  it("a marker on a line longer than 4 MB is not trusted", async () => {
    append(ev());
    const big = append(ev("b".repeat(4.5 * 1024 * 1024)))[0]!;
    const r1 = await readUnprocessedEvents(file, null, undefined);
    expect(r1.marker!.end - r1.marker!.start).toBeGreaterThan(4 * 1024 * 1024);
    expect(r1.events.at(-1)!.id).toBe(big.id); // a real long line reads fine
    const r2 = await readUnprocessedEvents(file, big.id, r1.marker);
    expect(r2.mode).toBe("full");
    expect(r2.events).toEqual([]);
    append(ev("after"));
    const r3 = await readUnprocessedEvents(file, big.id, r2.marker);
    expect(r3.events.map((e) => e.content)).toEqual(["after"]);
  });

  it("random appends over many nights equal the old path every night", async () => {
    let lastId: string | null = null;
    let marker: ConsolidationMarker | undefined;
    for (let night = 0; night < 25; night++) {
      const k = (night * 7) % 5; // 0..4 new events, some nights none
      append(
        ...Array.from({ length: k }, (_, i) => ev(`n${night}-${i}-${"q".repeat(night * 13)}`)),
      );
      const expected = oldUnprocessed(lastId);
      const r = await readUnprocessedEvents(file, lastId, marker);
      expect(r.events).toEqual(expected);
      if (r.events.length > 0) {
        lastId = r.events.at(-1)!.id;
      }
      marker = r.marker;
    }
  });
});

describe("runSleepConsolidation with tailRead", () => {
  it("gives the same episodes, counts and state as the full read, night after night", async () => {
    const { runSleepConsolidation } = await import("./sleep-consolidation.js");
    const { createArtifactStore } = await import("./artifact-store.js");
    const { createInitialConsolidationState } = await import("./episode-detection.js");
    const dirB = mkdtempSync(join(tmpdir(), "engram-tail-b-"));
    try {
      const artA = createArtifactStore({ baseDir: dir });
      const artB = createArtifactStore({ baseDir: dirB });
      const stA = createInitialConsolidationState();
      const stB = createInitialConsolidationState();
      for (let night = 0; night < 6; night++) {
        // The job builds a fresh store each night (engram-consolidate.ts).
        const storeA = createEventStore({ baseDir: dir, sessionKey: "s" });
        const storeB = createEventStore({ baseDir: dirB, sessionKey: "s" });
        const batch = Array.from({ length: 3 + night }, (_, i) => {
          const e = ev(`night ${night} msg ${i}`);
          // a gap between nights so the detector cuts episodes
          e.timestamp = new Date(1_700_000_000_000 + night * 86_400_000 + i * 1000).toISOString();
          return e;
        });
        const lines = batch.map((e) => JSON.stringify(e) + "\n").join("");
        appendFileSync(storeA.filePath, lines);
        appendFileSync(storeB.filePath, lines);
        const ra = await runSleepConsolidation(storeA, artA, stA, { emitCycleRow: false });
        const rb = await runSleepConsolidation(storeB, artB, stB, {
          emitCycleRow: false,
          tailRead: true,
        });
        expect(rb.eventsProcessed).toBe(ra.eventsProcessed);
        expect(rb.summariesGenerated).toBe(ra.summariesGenerated);
        expect(rb.newEpisodes.map((e) => e.sourceEventIds)).toEqual(
          ra.newEpisodes.map((e) => e.sourceEventIds),
        );
        expect(stB.lastConsolidatedEventId).toBe(stA.lastConsolidatedEventId);
        expect(stB.episodeCount).toBe(stA.episodeCount);
        expect(stB.lastConsolidatedMarker).toBeDefined();
        expect(stA.lastConsolidatedMarker).toBeUndefined();
      }
    } finally {
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});
