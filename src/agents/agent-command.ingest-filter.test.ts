// Secret Keeper ingest site 3 (plan 4.6, turn 05): agentCommandFromIngress hands the inbound message to the ingest filter
// before anything else runs. The filter's own behaviour (dormant by default, D2 only, adoption) is tested in
// src/secret-keeper/ingest.test.ts; this file proves the wiring. FAKE values only.
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("../secret-keeper/api.js", () => ({
  filterInboundText: (text: string) => {
    seen.calls.push(text);
    return text.replace(/sk-ant-api03-[A-Za-z0-9_-]+/gu, "[[SECRET:aaaaaaaa]]");
  },
}));

import { agentCommand, agentCommandFromIngress } from "./agent-command.js";

const KEY = "sk-ant-api03-FAKEINGRESSFAKEINGRESSFAKEINGRESS";

describe("agentCommandFromIngress: ingest filter (site 3)", () => {
  beforeEach(() => {
    seen.calls = [];
  });

  it("passes the inbound message through the filter before the run starts", async () => {
    // No target: the run stops at its first check, after the filter has seen the message.
    await expect(
      agentCommandFromIngress({
        message: `key ${KEY}`,
        senderIsOwner: false,
        allowModelOverride: false,
      } as never),
    ).rejects.toThrow(/--to|--session-id|--agent/u);
    expect(seen.calls).toEqual([`key ${KEY}`]);
  });

  it("does not call the filter for a missing message", async () => {
    await expect(
      agentCommandFromIngress({ senderIsOwner: false, allowModelOverride: false } as never),
    ).rejects.toThrow(/Message/u);
    expect(seen.calls).toEqual([]);
  });

  it("leaves the trusted local entry point (agentCommand) unfiltered", async () => {
    await expect(agentCommand({ message: `key ${KEY}` } as never)).rejects.toThrow(
      /--to|--session-id|--agent/u,
    );
    expect(seen.calls).toEqual([]);
  });
});
