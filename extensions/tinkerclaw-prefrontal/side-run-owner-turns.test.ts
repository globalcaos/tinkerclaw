import { acquireSideRun, sideRunSnapshot } from "openclaw/plugin-sdk/fork-side-runs";
import { beforeEach, describe, expect, it } from "vitest";
// Test-only reset of the shared governor state (a precedent: recipe-rpcs.test.ts reads core the same way).
import { __testing } from "../../src/infra/side-run-governor.js";
import { registerSideRunOwnerTurns } from "./side-run-owner-turns.js";

type Handler = (event: unknown, ctx: Record<string, unknown>) => void;

function hooks() {
  const on: Record<string, Handler> = {};
  registerSideRunOwnerTurns({ on: (name, fn) => void (on[name] = fn as Handler) });
  return on;
}

describe("side-run owner turns", () => {
  beforeEach(() => {
    __testing.reset({ readFiles: () => ({}) });
  });

  it("marks a Tinker message and an owner run, and clears at the first model call", () => {
    const on = hooks();
    on.message_received({}, { sessionKey: "agent:main:tinker:t1", channelId: "webchat" });
    expect(sideRunSnapshot().ownerTurnsPreparing.map((o) => o.sessionKey)).toEqual([
      "agent:main:tinker:t1",
    ]);
    on.before_model_resolve(
      {},
      { sessionKey: "agent:main:tinker:t1", runId: "3f2a", trigger: "user" },
    );
    on.llm_input({}, { sessionKey: "agent:main:tinker:t1", runId: "3f2a" });
    expect(sideRunSnapshot().ownerTurnsPreparing).toEqual([]);
  });

  it("never marks a side run, another channel's message or an automated session", () => {
    const on = hooks();
    on.message_received({}, { sessionKey: "agent:main:fractal:3f2a", channelId: "webchat" });
    on.message_received({}, { sessionKey: "agent:main:whatsapp:group:x", channelId: "whatsapp" });
    on.before_model_resolve(
      {},
      { sessionKey: "temp:jev-explain:jev-explain-1", runId: "jev-explain-1" },
    );
    on.before_model_resolve(
      {},
      { sessionKey: "agent:main:main", runId: "hb", trigger: "heartbeat" },
    );
    expect(sideRunSnapshot().ownerTurnsPreparing).toEqual([]);
  });

  it("an announce in the owner's session does not end the owner's mark", () => {
    const on = hooks();
    on.before_model_resolve({}, { sessionKey: "agent:main:main", runId: "3f2a", trigger: "user" });
    on.llm_input({}, { sessionKey: "agent:main:main", runId: "announce:v1:x" });
    expect(sideRunSnapshot().ownerTurnsPreparing).toHaveLength(1);
    on.agent_end({}, { sessionKey: "agent:main:main", runId: "3f2a", trigger: "user" });
    expect(sideRunSnapshot().ownerTurnsPreparing).toEqual([]);
    // The owner reads the reply now: the reading window is open for that session.
    expect(sideRunSnapshot().ownerReading.map((r) => r.sessionKey)).toEqual(["agent:main:main"]);
  });

  describe("a second message that arrives while the first turn still runs", () => {
    const first = { sessionKey: "agent:main:main", runId: "r1", trigger: "user" };
    const second = { ...first, runId: "r2" };
    const preparing = () => sideRunSnapshot().ownerTurnsPreparing.map((o) => o.source);

    function duringTheFirstTurn() {
      const on = hooks();
      on.before_model_resolve({}, first);
      on.llm_input({}, first);
      on.message_received({}, { sessionKey: first.sessionKey, channelId: "webchat" });
      return on;
    }

    it("counts as being prepared when the first turn ends", () => {
      const on = duringTheFirstTurn();
      on.model_call_started({}, first); // the first turn goes on after a tool call
      on.agent_end({}, first);
      expect(preparing()).toEqual(["message_received"]);
      on.before_model_resolve({}, second);
      on.llm_input({}, second);
      expect(preparing()).toEqual([]);
      on.agent_end({}, second);
      expect(preparing()).toEqual([]);
      expect(sideRunSnapshot().ownerReading).toHaveLength(1);
    });

    it("keeps its mark when the end of the first turn is told late", () => {
      const on = duringTheFirstTurn();
      on.before_model_resolve({}, second);
      on.agent_end({}, first);
      expect(preparing()).toEqual(["before_model_resolve"]);
    });

    it("is not marked again once it has reached its model", () => {
      const on = duringTheFirstTurn();
      on.before_model_resolve({}, second);
      on.llm_input({}, second);
      on.agent_end({}, first);
      expect(preparing()).toEqual([]);
    });
  });

  it("a side run asked for during an owner turn's preparation starts once the turn reaches its model", async () => {
    const on = hooks();
    on.before_model_resolve({}, { sessionKey: "agent:main:main", runId: "3f2a", trigger: "user" });
    let lease: unknown;
    void acquireSideRun({ kind: "fractal" }).then((l) => (lease = l));
    await new Promise((r) => setTimeout(r, 5));
    expect(lease).toBeUndefined();
    on.model_call_started({}, { sessionKey: "agent:main:main", runId: "3f2a" });
    await new Promise((r) => setTimeout(r, 5));
    expect(lease).not.toBeNull();
    expect(lease).toBeDefined();
  });
});
