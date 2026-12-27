import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadState, saveState } from "../persistence.js";
import type { TopologySnapshot } from "../topology.js";

const SNAPSHOT = { nodes: [], edges: [] } as unknown as TopologySnapshot;

describe("topology snapshot on disk", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-persist-"));
    file = path.join(dir, "state", "topology.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is read back as it was saved, and leaves no temporary file", () => {
    saveState(file, SNAPSHOT);
    expect(loadState(file)).toEqual(SNAPSHOT);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["topology.json"]);
  });

  it("does not write through a link waiting at the temporary path", () => {
    const other = path.join(dir, "notes.txt");
    fs.writeFileSync(other, "mine");
    fs.mkdirSync(path.dirname(file));
    fs.symlinkSync(other, `${file}.tmp`);
    saveState(file, SNAPSHOT);
    expect(fs.readFileSync(other, "utf-8")).toBe("mine");
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(loadState(file)).toEqual(SNAPSHOT);
  });

  it("removes its temporary file when the save fails", () => {
    fs.mkdirSync(file, { recursive: true }); // a directory cannot be replaced by a file
    fs.writeFileSync(path.join(file, "keep"), "");
    expect(() => saveState(file, SNAPSHOT)).toThrow();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["topology.json"]);
  });
});
