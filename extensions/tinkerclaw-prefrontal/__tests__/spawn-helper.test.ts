import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSpawnHelper } from "../recipe-runner.js";

/** The script that starts a worker lies in the checkout; the build decides where the runner's own code ends up. */
describe("findSpawnHelper", () => {
  const SCRIPT = path.join("scripts", "openclaw-spawn-subagent.mjs");
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-spawn-helper-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each([
    ["a shared chunk at the root of the build", "dist"],
    ["the plugin's folder in the build", "dist/extensions/tinkerclaw-prefrontal"],
    ["the plugin's source folder", "extensions/tinkerclaw-prefrontal"],
  ])("finds the script of the checkout from %s", (_name, from) => {
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, SCRIPT), "");
    expect(findSpawnHelper(path.join(root, from))).toBe(path.join(root, SCRIPT));
  });

  it("finds this repository's script from the runner's own place", () => {
    expect(findSpawnHelper()).toBe(path.resolve(import.meta.dirname, "../../..", SCRIPT));
  });

  it("finds nothing outside a checkout", () => {
    expect(findSpawnHelper(path.join(root, "dist"))).toBeUndefined();
  });
});
