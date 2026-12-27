// FORK 2026-12-17 — area notes (area-notes.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AREA_NOTES_DIR, areaNotesBlock } from "./area-notes.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "area-notes-"));
const desk = path.join(dir, "tinker-ui-state.json");
fs.mkdirSync(path.join(dir, AREA_NOTES_DIR));
fs.writeFileSync(path.join(dir, AREA_NOTES_DIR, "garden.md"), "Water on Mondays.\n");
fs.writeFileSync(path.join(dir, AREA_NOTES_DIR, "blank.md"), "\n");
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("areaNotesBlock", () => {
  it("wraps the area's own notes", () => {
    expect(areaNotesBlock(desk, "garden")).toBe(
      '<area_notes area="garden">\nWater on Mondays.\n</area_notes>',
    );
  });

  it("says nothing with no file, an empty file or a name that is no slug", () => {
    expect(areaNotesBlock(desk, "work")).toBe("");
    expect(areaNotesBlock(desk, "blank")).toBe("");
    expect(areaNotesBlock(desk, "../garden")).toBe("");
  });
});
