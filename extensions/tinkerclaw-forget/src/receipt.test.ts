import { describe, expect, it } from "vitest";
import type { PlaceId } from "./places.js";
import { buildPlaces, headline, type Receipt, type ReceiptItem } from "./receipt.js";

const receipt = (items: Partial<Record<PlaceId, ReceiptItem[]>>): Receipt => ({
  id: "r1",
  at: "2026-10-25T18:00:00.000Z",
  mode: "preview",
  fact: { kind: "number", spellings: 1 },
  places: buildPlaces(new Map(Object.entries(items) as Array<[PlaceId, ReceiptItem[]]>)),
  searched: ["~/notes"],
});

describe("headline of a preview", () => {
  it("counts a place that holds it beside a copy out of reach", () => {
    const r = receipt({
      backups: [
        { path: "~/backups/dump.jsonl", status: "found", copies: 2 },
        { path: "~/backups/night.tar.gz", status: "out_of_reach", detail: "an archive" },
      ],
    });
    expect(headline(r)).toBe("Preview: it is held in 1 of the 7 places. Nothing was changed.");
  });
});

describe("the line of one place", () => {
  it("gives each group its own copies, not the sum of the place", () => {
    const [note] = receipt({
      note: [
        { path: "~/a.md", status: "done", copies: 2 },
        { path: "~/b.json", status: "failed", copies: 3, detail: "1 line cannot be cleaned" },
        { path: "~/c.md", status: "found", copies: 4 },
      ],
    }).places;
    expect(note.detail).toBe(
      "cleaned in 1 file (2 copies); held in 1 file (4 copies); 1 line cannot be cleaned",
    );
  });
});
