import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEventStore, type EventStore } from "./event-store.js";
import type { MemoryEvent } from "./event-types.js";
import { fingerprintEvents } from "./fts-worker-core.js";
import { extendFingerprintParts, FNV_OFFSET_BASIS } from "./fts-worker-core.js";

// FORK 2026-11-29 (gateway-memory lane): a store whose file is at least maxCachedBytes keeps a
// line index instead of the parsed events and reads them from the file when asked. Every read of
// such a store must equal the same read of a store that holds the file parsed, through appends of
// its own and of another process, a line still being written, a file edited in place and a file
// rotated under the same name.

const SESSION = "cc-experience";
let dir = "";
let n = 0;

const event = (content: string, kind = "system_event"): MemoryEvent =>
  ({
    id: `ev-${++n}`,
    timestamp: "2026-11-29T10:00:00.000Z",
    turnId: n,
    sessionKey: SESSION,
    kind,
    content,
    tokens: 1,
    metadata: { n },
  }) as MemoryEvent;

const line = (e: MemoryEvent) => JSON.stringify(e) + "\n";
const file = () => join(dir, "events", `${SESSION}.jsonl`);
const indexed = () => createEventStore({ baseDir: dir, sessionKey: SESSION, maxCachedBytes: 1 });
const parsed = () =>
  createEventStore({ baseDir: dir, sessionKey: SESSION, maxCachedBytes: Number.MAX_SAFE_INTEGER });

function snapshotEvents(store: EventStore): MemoryEvent[] {
  const snap = store.snapshot!();
  return Array.from({ length: snap.length }, (_, i) => snap.at(i)!);
}

/** Every read of `store` equals the same read of a fresh store that parses the file whole. */
function expectParity(store: EventStore): void {
  const truth = parsed();
  const all = truth.readAll();
  expect(store.count()).toBe(all.length);
  expect(store.readAll()).toEqual(all);
  expect(store.readByKind("tool_call")).toEqual(truth.readByKind("tool_call"));
  expect(store.readRange(2, 5)).toEqual(truth.readRange(2, 5));
  for (const probe of [all[0], all.at(-1), all[Math.floor(all.length / 2)]]) {
    if (probe) {
      expect(store.readById(probe.id)).toEqual(truth.readById(probe.id));
    }
  }
  expect(store.readById("missing")).toBeUndefined();
  const snap = store.snapshot!();
  expect(snap.fold(FNV_OFFSET_BASIS, extendFingerprintParts)).toBe(fingerprintEvents(all));
  expect(snapshotEvents(store)).toEqual(all);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engram-indexed-"));
  n = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("indexed event store parity", () => {
  it("serves what the parsed store serves, through own and external appends", () => {
    const store = indexed();
    expect(store.count()).toBe(0);
    store.append({ ...event("first"), kind: "tool_call" } as never);
    store.appendRaw(event("second"));
    expectParity(store);
    // Indexed: nothing held parsed, each read parses its own objects (the parsed store shares them).
    expect(store.readAll()[0]).not.toBe(store.readAll()[0]);
    const held = parsed();
    expect(held.readAll()[0]).toBe(held.readAll()[0]);

    fs.appendFileSync(
      file(),
      line(event("external one", "tool_call")) + line(event("external two")),
    );
    store.syncFromDisk!();
    expectParity(store);

    // A line still being written is not indexed until its newline lands.
    const pending = line(event("pending"));
    fs.appendFileSync(file(), pending.slice(0, 10));
    store.syncFromDisk!();
    expect(store.count()).toBe(4);
    fs.appendFileSync(file(), pending.slice(10));
    store.syncFromDisk!();
    expectParity(store);
  });

  it("reads a file it did not write, with blank lines, a trailing blank and no final newline", () => {
    fs.mkdirSync(join(dir, "events"), { recursive: true });
    fs.writeFileSync(
      file(),
      "\n  \n" +
        line(event("a")) +
        line(event("ünïcödé ✓ content", "tool_call")) +
        "\n" +
        line(event("c")) +
        "  \n" +
        JSON.stringify(event("no newline")),
    );
    expect(() => parsed().readAll()).toThrow(); // "  " between two events: both reject it
    expect(() => indexed().readAll()).toThrow();

    fs.writeFileSync(
      file(),
      "\n  \n" +
        line(event("a")) +
        line(event("ünïcödé ✓ content", "tool_call")) +
        "\n" +
        JSON.stringify(event("no newline")) +
        "\n \n",
    );
    expectParity(indexed());
  });

  it("an in-place edit the sync sees, and one it cannot see, both end in the file's answer", () => {
    const store = indexed();
    for (let i = 0; i < 20; i++) {
      store.appendRaw(event(`content ${i}`, i % 3 === 0 ? "tool_call" : "system_event"));
    }
    expectParity(store);

    // The tail rewritten: the guard sees it, the next read re-indexes.
    fs.writeFileSync(file(), fs.readFileSync(file(), "utf8").replace("content 19", "CONTENT 19"));
    store.syncFromDisk!();
    expectParity(store);

    // A line in the middle rewritten to the same byte length: no sync can see it. The parsed
    // store kept serving its stale copy; the indexed one reads the line, sees it no longer holds
    // the event it indexed (the id changed), re-indexes and serves the file.
    fs.writeFileSync(file(), fs.readFileSync(file(), "utf8").replace('"id":"ev-7"', '"id":"ev-X"'));
    store.syncFromDisk!();
    expectParity(store);
  });

  it("follows a rotated file and a file that shrank", () => {
    const store = indexed();
    for (let i = 0; i < 6; i++) {
      store.appendRaw(event(`old ${i}`));
    }
    expect(store.count()).toBe(6);

    const next = `${file()}.next`;
    fs.writeFileSync(next, line(event("new a")) + line(event("new b", "tool_call")));
    fs.renameSync(next, file());
    store.syncFromDisk!();
    expectParity(store);

    fs.writeFileSync(file(), line(event("only")));
    store.syncFromDisk!();
    expectParity(store);
  });

  it("a parsed store that grows past the cap is indexed from its next read", () => {
    const first = line(event("x".repeat(100)));
    const store = createEventStore({
      baseDir: dir,
      sessionKey: SESSION,
      maxCachedBytes: first.length * 3,
    });
    store.appendRaw(event("x".repeat(100)));
    expect(store.count()).toBe(1); // loaded parsed (one line, under the cap)
    store.appendRaw(event("y".repeat(100)));
    store.appendRaw(event("z".repeat(100)));
    store.appendRaw(event("w".repeat(100)));
    expectParity(store);
  });

  it("a snapshot taken before an append still answers for its own events", () => {
    const store = indexed();
    store.appendRaw(event("one"));
    store.appendRaw(event("two"));
    const snap = store.snapshot!();
    store.appendRaw(event("three"));
    expect(snap.length).toBe(2);
    expect(snap.at(1)?.content).toBe("two");
    expect(snap.at(2)).toBeUndefined();
  });
});
