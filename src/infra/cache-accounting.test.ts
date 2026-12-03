import { afterEach, describe, expect, it } from "vitest";
import {
  CACHE_ACCOUNTING_KEY,
  cacheAccountingState,
  listCaches,
  registerCache,
} from "./cache-accounting.js";

const removers: Array<() => void> = [];

afterEach(() => {
  for (const remove of removers.splice(0)) {
    remove();
  }
});

describe("cache accounting", () => {
  it("lists registered caches by name, with what each reporter returns", () => {
    removers.push(
      registerCache("test.b", () => ({ entries: 2, bytes: 20, limitBytes: 100 })),
      registerCache("test.a", () => ({ entries: 1, bytes: 10, limitBytes: null, hits: 3 })),
    );
    const rows = listCaches().filter((row) => row.name.startsWith("test."));
    expect(rows).toEqual([
      { name: "test.a", entries: 1, bytes: 10, limitBytes: null, hits: 3 },
      { name: "test.b", entries: 2, bytes: 20, limitBytes: 100 },
    ]);
  });

  it("a reporter that throws gives a row with the error, and the others still report", () => {
    removers.push(
      registerCache("test.broken", () => {
        throw new Error("boom");
      }),
      registerCache("test.ok", () => ({ entries: 0, bytes: 0, limitBytes: null })),
    );
    const rows = listCaches().filter((row) => row.name.startsWith("test."));
    expect(rows.map((row) => [row.name, row.error])).toEqual([
      ["test.broken", "boom"],
      ["test.ok", undefined],
    ]);
  });

  it("the remover only removes the reporter it registered", () => {
    const first = registerCache("test.same", () => ({ entries: 1, bytes: 1, limitBytes: null }));
    removers.push(registerCache("test.same", () => ({ entries: 2, bytes: 2, limitBytes: null })));
    first();
    expect(listCaches().find((row) => row.name === "test.same")?.entries).toBe(2);
  });

  it("publishes one table on globalThis for readers that do not import core", () => {
    const state = (globalThis as Record<symbol, unknown>)[CACHE_ACCOUNTING_KEY];
    expect(state).toBe(cacheAccountingState());
  });
});
