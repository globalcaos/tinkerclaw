import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJsonFileWithFallback } from "./json-store.js";
import { createPluginSdkTestHarness } from "./test-helpers.js";

const { createTempDir } = createPluginSdkTestHarness();

type Store = { entries: string[] };

const fallback: Store = { entries: [] };

async function createStorePath(raw?: string): Promise<string> {
  const filePath = path.join(await createTempDir("json-store-"), "store.json");
  if (raw !== undefined) {
    await fs.promises.writeFile(filePath, raw, "utf8");
  }
  return filePath;
}

describe("readJsonFileWithFallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the fallback for a missing file and the stored value for a healthy one", async () => {
    await expect(readJsonFileWithFallback(await createStorePath(), fallback)).resolves.toEqual({
      value: fallback,
      exists: false,
    });
    await expect(
      readJsonFileWithFallback(await createStorePath('{"entries":["a"]}'), fallback),
    ).resolves.toEqual({ value: { entries: ["a"] }, exists: true });
    await expect(
      readJsonFileWithFallback(await createStorePath("null"), fallback),
    ).resolves.toEqual({ value: fallback, exists: true });
  });

  it.each([
    ["half-written", '{"entries":["a","b'],
    ["empty", ""],
  ])("rejects a %s file and names it", async (_state, raw) => {
    const filePath = await createStorePath(raw);

    await expect(readJsonFileWithFallback(filePath, fallback)).rejects.toThrow(filePath);
  });

  it("rejects when an existing file cannot be read and names it", async () => {
    const filePath = await createStorePath('{"entries":["a"]}');
    vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(
      Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }),
    );

    await expect(readJsonFileWithFallback(filePath, fallback)).rejects.toThrow(filePath);
  });
});
