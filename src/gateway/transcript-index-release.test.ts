import { describe, expect, it } from "vitest";
import {
  holdsReleasedRow,
  onTranscriptRowsReleased,
  releaseTranscriptRows,
} from "./transcript-index-release.js";

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ i }));

describe("transcript rows released by a cache", () => {
  it("tells every listener which rows were let go, and nothing for an empty list", () => {
    const seen: number[] = [];
    const off = onTranscriptRowsReleased((released) => seen.push(released.size));
    try {
      releaseTranscriptRows(rows(3));
      releaseTranscriptRows([]);
      expect(seen).toEqual([3]);
    } finally {
      off();
    }
    releaseTranscriptRows(rows(2));
    expect(seen).toEqual([3]);
  });

  it("finds a released read from its ends or its sampled positions", () => {
    const read = rows(1000);
    const released = new Set<unknown>(read);
    expect(holdsReleasedRow(read, released)).toBe(true);
    expect(holdsReleasedRow(read.slice(400, 600), released)).toBe(true);
    expect(holdsReleasedRow(rows(1000), released)).toBe(false);
    expect(holdsReleasedRow([], released)).toBe(false);
  });
});
