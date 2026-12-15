import { describe, expect, it } from "vitest";
import { requestAllows } from "./grant-code.js";

// FORK 2026-12-13 (tap marker): the page's Allow buttons send `allow <code>` behind a "🔘 Sent by a tap on the button
// "Allow"" line. The release must still be found, and the marker's own words must release nothing.
// The line as src/shared/tap-marker.ts writes it (an extension does not import core source).
const markTapped = (label: string, text: string): string =>
  `\u{1F518} Sent by a tap on the button "${label}"\n${text}`;

describe("requestAllows and a tap's marker", () => {
  it("a tap-marked Allow still releases its code", () => {
    expect(requestAllows(markTapped("Allow", "allow JEV-0A1B2C"), "JEV-0A1B2C")).toBe(true);
  });

  it("the marker line alone releases nothing", () => {
    expect(requestAllows(markTapped("Allow", "Merge it"), "JEV-0A1B2C")).toBe(false);
  });
});
