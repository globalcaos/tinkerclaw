import { describe, expect, it } from "vitest";
import { isAgentOrder } from "../index.js";

describe("a master's order to its slave carries no recall pack (2026-11-29)", () => {
  it("matches the tab-chain marker at the start or on its own line", () => {
    expect(isAgentOrder("⟦AGENT:Jarvis⟧ Step 1: read the doc")).toBe(true);
    expect(isAgentOrder("⟦AGENT⟧ hello")).toBe(true);
    expect(isAgentOrder("<turn_context>\\n…</turn_context>\n⟦AGENT:Jarvis⟧ Step 1")).toBe(true);
    // The real prompt of 2026-11-29 18:11, as the hook received it: envelope, blank line, time stamp.
    expect(
      isAgentOrder(
        "…bootstrapTotalMaxChars.\n</turn_context>\n\n[Sun 2026-11-29 18:11 GMT+1] ⟦AGENT:Jarvis⟧ Hi.",
      ),
    ).toBe(true);
  });
  it("leaves human prompts alone", () => {
    expect(isAgentOrder("keep going")).toBe(false);
    expect(isAgentOrder("the word ⟦AGENT⟧ in the middle")).toBe(false);
    expect(isAgentOrder("[Sun 2026-11-29 18:11 GMT+1] keep going")).toBe(false);
  });
});
