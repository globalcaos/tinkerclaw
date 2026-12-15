import { describe, expect, it } from "vitest";
import { ownerWords } from "./prompt-envelope.js";
import { markTapped, stripTapMarker, tapLabel, tapMarkerOf, TAP_LABEL_MAX } from "./tap-marker.js";

// FORK 2026-12-13 (tap marker): a prompt a tap produced says so on its first line; readers of his words take it off.

const SENT =
  "Extend the pace rule to subagent workers and ticket chats, keeping mega-chats on the slider";
const SENDER = 'Sender (untrusted metadata):\n```json\n{"label":"openclaw-tinker"}\n```\n\n';
const STAMP = "[Sun 2026-12-13 13:39 GMT+1] ";

describe("markTapped", () => {
  it("puts one marker line with the label in front of the words", () => {
    expect(markTapped("Yes, everywhere", SENT)).toBe(
      `🔘 Sent by a tap on the button "Yes, everywhere"\n${SENT}`,
    );
  });

  it("keeps the label on one line, without a double quote, and cut when long", () => {
    expect(tapLabel(' Say "hi"\n  now ')).toBe("Say 'hi' now");
    expect(tapLabel("")).toBe("?");
    const long = tapLabel("x".repeat(200));
    expect(long).toHaveLength(TAP_LABEL_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  it("never marks twice", () => {
    const once = markTapped("A", "go");
    expect(markTapped("B", once)).toBe(once);
  });
});

describe("tapMarkerOf / stripTapMarker", () => {
  it("reads the label of a marked text and gives back the words", () => {
    const t = markTapped("Merge now", "Merge feat/x into develop now");
    expect(tapMarkerOf(t)).toBe("Merge now");
    expect(stripTapMarker(t)).toBe("Merge feat/x into develop now");
  });

  it("a typed text has no marker and comes back byte for byte, even one that quotes the line further down", () => {
    const typed = `why did this say\n🔘 Sent by a tap on the button "X"\n?`;
    expect(tapMarkerOf(typed)).toBeNull();
    expect(stripTapMarker(typed)).toBe(typed);
    expect(tapMarkerOf("Yes")).toBeNull();
  });
});

describe("ownerWords (prompt-envelope: Thalamus correction capture, the choices block, cli-evict)", () => {
  it("drops the marker line behind the sender block and the stamp; the button's words stay", () => {
    expect(ownerWords(SENDER + STAMP + markTapped("Yes, everywhere", SENT))).toBe(SENT);
  });

  it("a marked prompt is still an owner prompt, not an agent's", () => {
    expect(ownerWords(STAMP + markTapped("Allow", "allow JEV-0A1B2C"))).toBe("allow JEV-0A1B2C");
  });

  it("a typed prompt is unchanged", () => {
    expect(ownerWords(STAMP + "try again please")).toBe("try again please");
  });
});
