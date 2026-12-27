// Golden test for the child index of sessions.list (stall repairs, 2026-12-24).
//
// FOR: listSessionsFromStore finds each row's childSessions through an index built once per listing, where it
//      walked the whole store once per row (551 rows x 551 entries on the live store). The rows must not change.
// DERIVED: the expected arrays are what listSessionsFromStore gave at develop 9f1f2ccf2ca, before the index; the
//      store mixes every way an entry can name a parent (spawnedBy, parentSessionKey, both, padded, itself).
// CHANGE: a change to which children a row keeps changes these arrays; say so in the commit.

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import type { OpenClawConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";
import { listSessionsFromStore } from "./session-utils.js";

const cfg = {
  session: { mainKey: "main" },
  agents: { list: [{ id: "main", default: true }] },
} as OpenClawConfig;

const MIN = 60_000;

function goldenStore(now: number): Record<string, SessionEntry> {
  const e = (fields: Partial<SessionEntry>) => ({ sessionId: "s", ...fields }) as SessionEntry;
  return {
    "agent:main:main": e({ updatedAt: now - 1 * MIN }),
    "agent:main:subagent:c1": e({
      spawnedBy: "agent:main:main",
      status: "running",
      updatedAt: now - 2 * MIN,
    }),
    "agent:main:subagent:c2": e({
      parentSessionKey: " agent:main:main ",
      startedAt: now - 20 * MIN,
      updatedAt: now - 3 * MIN,
    }),
    "agent:main:subagent:c3": e({
      spawnedBy: "agent:main:main",
      parentSessionKey: "agent:main:subagent:c1",
      status: "running",
      updatedAt: now - 4 * MIN,
    }),
    "agent:main:subagent:c4": e({
      spawnedBy: "agent:main:main",
      status: "done",
      endedAt: now - 600 * MIN,
      updatedAt: now - 5 * MIN,
    }),
    "agent:main:subagent:c5": e({ spawnedBy: "agent:main:subagent:c1", updatedAt: now - 6 * MIN }),
    "agent:main:loop": e({ spawnedBy: "agent:main:loop", updatedAt: now - 7 * MIN }),
    "agent:main:subagent:c6": e({ spawnedBy: "agent:main:main", updatedAt: now - 120 * MIN }),
    "agent:main:subagent:c7": e({
      spawnedBy: "agent:main:main",
      parentSessionKey: "agent:main:main",
      status: "running",
      updatedAt: now - 8 * MIN,
    }),
  };
}

describe("sessions.list childSessions (golden)", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests({ persist: false });
    resetAgentRunContextForTest();
  });
  afterEach(() => {
    resetSubagentRegistryForTests({ persist: false });
    resetAgentRunContextForTest();
  });

  test("every row keeps the same children, in store order", () => {
    const now = Date.now();
    const result = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store: goldenStore(now),
      opts: {},
    });
    const children = Object.fromEntries(
      result.sessions.map((row) => [row.key, row.childSessions ?? null]),
    );
    expect(children).toEqual({
      "agent:main:main": [
        "agent:main:subagent:c1",
        "agent:main:subagent:c2",
        "agent:main:subagent:c3",
        "agent:main:subagent:c7",
      ],
      "agent:main:subagent:c1": ["agent:main:subagent:c3", "agent:main:subagent:c5"],
      "agent:main:subagent:c2": null,
      "agent:main:subagent:c3": null,
      "agent:main:subagent:c4": null,
      "agent:main:subagent:c5": null,
      "agent:main:loop": null,
      "agent:main:subagent:c6": null,
      "agent:main:subagent:c7": null,
    });
  });

  test("a listing limited to one row gives that row the children the full listing gives it", () => {
    const now = Date.now();
    const full = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store: goldenStore(now),
      opts: {},
    });
    const one = listSessionsFromStore({
      cfg,
      storePath: "/tmp/sessions.json",
      store: goldenStore(now),
      opts: { limit: 1 },
    });
    expect(one.sessions[0]?.childSessions).toEqual(full.sessions[0]?.childSessions);
  });
});
