// FORK 2026-12-17 (area notes): the owner's standing text for ONE area, said to its mega-chat and its tickets each
// turn, after their contract. It is private data beside the desk file (megachat-area-notes/<area>.md), never code:
// an install with no such file changes nothing.

import fs from "node:fs";
import path from "node:path";

export const AREA_NOTES_DIR = "megachat-area-notes";

/** The block for `areaId`, or "" when the area has no notes file (or an empty one). */
export function areaNotesBlock(deskFile: string, areaId: string): string {
  // Area ids are slugs (areas.ts areaSlug); anything else never becomes a path.
  if (!/^[a-z0-9-]+$/.test(areaId)) {
    return "";
  }
  let text: string;
  try {
    const file = path.join(path.dirname(deskFile), AREA_NOTES_DIR, `${areaId}.md`);
    text = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[megachat] area notes of ${areaId} unreadable`, err);
    }
    return "";
  }
  return text ? `<area_notes area="${areaId}">\n${text}\n</area_notes>` : "";
}
