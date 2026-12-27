import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();
const SCRIPT = path.resolve("scripts/build-symbol-map.mjs");

/** The script indexes the tree it sits in and writes docs/ there, so run a copy inside a temp tree. */
function buildMap(source: string): string[] {
  const root = createTempDir("openclaw-symbol-map-");
  fs.mkdirSync(path.join(root, "scripts"));
  fs.mkdirSync(path.join(root, "src"));
  const copy = path.join(root, "scripts", "build-symbol-map.mjs");
  fs.copyFileSync(SCRIPT, copy);
  fs.writeFileSync(path.join(root, "src", "sample.ts"), source);
  const run = spawnSync(process.execPath, [copy], { encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  return fs
    .readFileSync(path.join(root, "docs", "SYMBOLS.tsv"), "utf8")
    .split("\n")
    .filter((line) => line.includes("\tsrc/sample.ts:"));
}

describe("build-symbol-map", () => {
  it("lists default-exported functions by name, like named exports", () => {
    expect(
      buildMap(
        [
          "export default function register() {}",
          "export default async function boot() {}",
          "export function named() {}",
          "function local() {}",
        ].join("\n"),
      ),
    ).toEqual([
      "boot\tsrc/sample.ts:2\tfn",
      "local\tsrc/sample.ts:4\tfn-local",
      "named\tsrc/sample.ts:3\tfn",
      "register\tsrc/sample.ts:1\tfn",
    ]);
  });
});
