import { describe, expect, it } from "vitest";
import { spokenFromCommand, spokenLabel } from "./spoken-label.ts";

describe("spokenLabel", () => {
  it("keeps the whole spoken line of a real Qwen turn (ORBIS 2026-12-19 15:52)", () => {
    const line =
      "The TIA worker was flagged too, sir; the PLC client ticket is the one that built and proved, so it carries the order. Same task, clean seat.";
    expect(spokenLabel(line)).toBe(`Saying out loud: "${line}"`);
  });

  it("marks a cut with an ellipsis inside the label, never a silent stop", () => {
    const long = "word ".repeat(60).trim();
    const label = spokenLabel(long);
    expect(label.endsWith('…"')).toBe(true);
    expect(label.length).toBeLessThan(175);
  });

  it("falls back when there is nothing to say", () => {
    expect(spokenLabel("  ")).toBe("Speaking a response out loud");
  });
});

describe("spokenFromCommand", () => {
  it("does not stop at an escaped quote", () => {
    const cmd = 'jarvis "a butler who freezes when someone says \\"hello\\" and stops"';
    expect(spokenFromCommand(cmd)).toBe('a butler who freezes when someone says "hello" and stops');
  });

  it("reads single quotes and ignores other commands", () => {
    expect(spokenFromCommand("jarvis 'Done, sir.'")).toBe("Done, sir.");
    expect(spokenFromCommand("ls -la")).toBe("");
  });
});
