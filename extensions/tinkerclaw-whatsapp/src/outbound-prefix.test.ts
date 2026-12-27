import { describe, expect, it } from "vitest";
import { extractPersonaIcon } from "./outbound-prefix.js";

describe("extractPersonaIcon", () => {
  it.each([
    ["🤖 Assistant:", "🤖"],
    ["👍🏽 Assistant:", "👍🏽"],
    ["👩🏽‍💻 Assistant:", "👩🏽‍💻"],
    ["🇧🇷 Assistant:", "🇧🇷"],
    ["Assistant:", "🤖"],
    [undefined, "🤖"],
  ])("takes the whole icon from %s", (prefix, icon) => {
    expect(extractPersonaIcon(prefix)).toBe(icon);
  });
});
