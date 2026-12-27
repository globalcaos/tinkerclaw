import { describe, expect, it } from "vitest";
import { narrationTitle } from "./narration-title.js";

describe("narrationTitle", () => {
  it("keeps a file name whole", () => {
    expect(narrationTitle("Reading orca/SKILL.md")).toBe("Reading orca/SKILL.md");
    expect(narrationTitle("Found it. Opening stream.ts now.")).toBe("Opening stream.ts now.");
  });
  it("takes the last sentence, across lines, and shortens a long one", () => {
    expect(narrationTitle("One thing.\nDoes the hook fire?")).toBe("Does the hook fire?");
    expect(narrationTitle("x".repeat(300))).toHaveLength(158);
  });
});
