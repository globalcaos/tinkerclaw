// FORK 2026-12-08 (ticket Stop): which child runs a ticket's Stop kills. The page and openclaw-ticket.mjs
// send chat.abort for the ticket's own turn and fork.subagents.stopChat for its children; this is the
// selector behind the second.
import { describe, expect, it } from "vitest";
import type { SubagentRunRecord } from "../agents/subagent-registry.types.js";
import { runningChildrenOfChat } from "./subagents-rpc.js";

const TICKET = "agent:main:tinker:mxtest01";

function run(p: Partial<SubagentRunRecord> & { runId: string; childSessionKey: string }) {
  return {
    requesterSessionKey: TICKET,
    createdAt: 1,
    ...p,
  } as SubagentRunRecord;
}

function lookupOf(runs: SubagentRunRecord[]) {
  const by = new Map(runs.map((r) => [r.childSessionKey, r]));
  return (k: string) => by.get(k) ?? null;
}

describe("runningChildrenOfChat", () => {
  it("takes the ticket's running children, by stored chat or by requester chain", () => {
    const runs = [
      run({ runId: "a", childSessionKey: "agent:main:subagent:a", chatSessionKey: TICKET }),
      run({ runId: "b", childSessionKey: "agent:main:subagent:b" }),
      // a grandchild: its requester is child a, so its chat is the ticket
      run({
        runId: "c",
        childSessionKey: "agent:main:subagent:c",
        requesterSessionKey: "agent:main:subagent:a",
      }),
    ];
    expect(runningChildrenOfChat(runs, TICKET, lookupOf(runs))).toEqual([
      "agent:main:subagent:a",
      "agent:main:subagent:b",
      "agent:main:subagent:c",
    ]);
  });

  it("leaves ended runs, other chats' children and superseded runs alone", () => {
    const runs = [
      run({ runId: "a", childSessionKey: "agent:main:subagent:a", endedAt: 5 }),
      run({
        runId: "b",
        childSessionKey: "agent:main:subagent:b",
        requesterSessionKey: "agent:main:tinker:other",
      }),
      run({ runId: "old", childSessionKey: "agent:main:subagent:d" }),
      run({ runId: "new", childSessionKey: "agent:main:subagent:d", endedAt: 9 }),
    ];
    expect(runningChildrenOfChat(runs, TICKET, lookupOf(runs))).toEqual([]);
  });

  it("compares the chat key trimmed and case-blind; an empty key matches nothing", () => {
    const runs = [run({ runId: "a", childSessionKey: "agent:main:subagent:a" })];
    expect(runningChildrenOfChat(runs, ` ${TICKET.toUpperCase()} `, lookupOf(runs))).toEqual([
      "agent:main:subagent:a",
    ]);
    expect(runningChildrenOfChat(runs, "  ", lookupOf(runs))).toEqual([]);
  });
});
