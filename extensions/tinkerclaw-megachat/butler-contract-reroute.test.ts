// 2026-12-15 15:40 (ORBIS root): an earlier ask whose ticket had overflowed was handed to a new ticket with a brief
// saying nothing had run on it. The old ticket had restarted on a fresh session at 15:39 and answered that a worker
// already held that work; the read came after the hand-over, so a correcting send had to follow.
import { describe, expect, it } from "vitest";
import { butlerContractBlock } from "./butler-contract.js";

describe("front desk: an earlier ask handed over again", () => {
  it("reads the old ticket's last answer before the hand-over, and writes what it says into the brief", () => {
    const lines = butlerContractBlock(
      { areaId: "garden", areaName: "Garden", tickets: [] },
      "/opt/tc/openclaw-ticket.mjs",
    ).split("\n");
    const at = lines.indexOf("His prompt: read if required, hand off, reply");
    const end = lines.indexOf("Maintenance and ticket-wake turns, first");
    expect(at).toBeGreaterThan(0);
    const section = lines.slice(at, end).join("\n");
    expect(section).toContain("whose ticket died, overflowed or went quiet is not a new subject");
    expect(section).toContain("read that ticket's last answer (`read <key> 1`, one Bash call)");
    expect(section).toContain("never that nothing ran on it without that read in this turn");
  });
});
