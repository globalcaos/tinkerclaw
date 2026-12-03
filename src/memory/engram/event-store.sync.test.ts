import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventStore, type EventStore } from "./event-store.js";
import type { MemoryEvent } from "./event-types.js";

// FORK 2026-11-28: a loaded store catches up with another process's appends by reading only the
// new bytes, and falls back to a full read when the file was replaced, shrank or was rewritten.
describe("event store syncFromDisk", () => {
  let dir = "";
  let store: EventStore;
  let n = 0;
  const event = (content: string): MemoryEvent => ({
    id: `ext-${++n}`,
    timestamp: "2026-11-28T20:00:00.000Z",
    turnId: n,
    sessionKey: "cc-experience",
    kind: "system_event",
    content,
    tokens: 1,
    metadata: {},
  });
  const externalAppend = (...events: MemoryEvent[]) =>
    fs.appendFileSync(store.filePath, events.map((e) => JSON.stringify(e) + "\n").join(""));
  const fresh = () =>
    createEventStore({ baseDir: dir, sessionKey: "cc-experience" })
      .readAll()
      .map((e) => e.content);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "engram-sync-"));
    store = createEventStore({ baseDir: dir, sessionKey: "cc-experience" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads only what another process appended", () => {
    externalAppend(event("a"), event("b"));
    expect(store.count()).toBe(2);
    externalAppend(event("c"));
    const whole = vi.spyOn(fs, "readFileSync");
    store.syncFromDisk!();
    expect(whole).not.toHaveBeenCalled();
    expect(store.readAll().map((e) => e.content)).toEqual(["a", "b", "c"]);
    expect(store.readAll().map((e) => e.content)).toEqual(fresh());
  });

  it("keeps its own appends and then picks up the next external ones once", () => {
    externalAppend(event("a"));
    expect(store.count()).toBe(1);
    store.append({
      turnId: 9,
      sessionKey: "cc-experience",
      kind: "system_event",
      content: "own",
      tokens: 1,
      metadata: {},
    });
    externalAppend(event("b"));
    store.syncFromDisk!();
    expect(store.readAll().map((e) => e.content)).toEqual(["a", "own", "b"]);
    expect(store.readAll().map((e) => e.content)).toEqual(fresh());
  });

  it("waits for a line still being written", () => {
    externalAppend(event("a"));
    expect(store.count()).toBe(1);
    const line = JSON.stringify(event("b")) + "\n";
    fs.appendFileSync(store.filePath, line.slice(0, 20));
    store.syncFromDisk!();
    expect(store.count()).toBe(1);
    fs.appendFileSync(store.filePath, line.slice(20));
    store.syncFromDisk!();
    expect(store.readAll().map((e) => e.content)).toEqual(["a", "b"]);
  });

  it("reads again in full after the file is replaced, shrinks or is rewritten in place", () => {
    externalAppend(event("a"), event("b"));
    expect(store.count()).toBe(2);
    // Replaced by rename (another inode).
    const tmp = `${store.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(event("x")) + "\n");
    fs.renameSync(tmp, store.filePath);
    store.syncFromDisk!();
    expect(store.readAll().map((e) => e.content)).toEqual(["x"]);
    // Shrunk in place.
    fs.writeFileSync(store.filePath, "");
    store.syncFromDisk!();
    expect(store.count()).toBe(0);
    // Rewritten in place, longer than before, different bytes before the old end.
    externalAppend(event("p"));
    store.syncFromDisk!();
    expect(store.count()).toBe(1);
    fs.writeFileSync(
      store.filePath,
      [event("q"), event("r")].map((e) => JSON.stringify(e) + "\n").join(""),
    );
    store.syncFromDisk!();
    expect(store.readAll().map((e) => e.content)).toEqual(["q", "r"]);
  });

  it("an own append racing an external one makes the next read start over, without duplicates", () => {
    externalAppend(event("a"));
    expect(store.count()).toBe(1);
    externalAppend(event("b"));
    store.appendRaw(event("own"));
    expect(store.readAll().map((e) => e.content)).toEqual(["a", "b", "own"]);
  });

  it("is a no-op before the first read", () => {
    externalAppend(event("a"));
    store.syncFromDisk!();
    expect(store.count()).toBe(1);
  });
});
