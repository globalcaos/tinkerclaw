import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDenialTracker } from "../denial-tracking.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

// A permission hook that keeps refusing a tool: after three refusals in a row the agent is told to ask the user.

const A = "agent:main:tinker:a";
const B = "agent:main:tinker:b";
const CHILD = "agent:main:subagent:x";
const REFUSED = "not now";
const ESCALATED =
  'Tool "write" has been denied 3 consecutive times. Please ask the user for guidance before retrying.';

let temp: ReturnType<typeof useTempHome>;
let plugin: ReturnType<typeof registerPlugin>;
let script: string;

beforeAll(() => {
  temp = useTempHome();
  mkdirSync(path.join(temp.home, "hooks"), { mode: 0o755 }); // a folder others may write to is refused
  script = path.join(temp.home, "hooks", "gate.sh");
  writeFileSync(
    script,
    `#!/bin/sh\ncase "$(cat)" in\n*'"allowed":true'*) echo '{"decision":"approve"}' ;;\n*) echo '{"decision":"deny","feedback":"${REFUSED}"}' ;;\nesac\n`,
    { mode: 0o700 },
  );
});
afterAll(() => temp.restore());
beforeEach(() => {
  plugin = registerPlugin({
    config: {
      featureFlags: { explorationGate: false },
      hooks: {
        enabled: true,
        allowedRoots: [path.dirname(script)],
        before_tool: [{ tool: "write", script, timeout: 5000 }],
      },
    },
  });
});

/** What the agent of that session is told when it calls the tool; undefined when the call goes through. */
async function write(sessionKey: string, allowed = false): Promise<string | undefined> {
  const results = await plugin.fire(
    "before_tool_call",
    { toolName: "write", params: { allowed } },
    { sessionKey },
  );
  return (results.find(Boolean) as { blockReason?: string } | undefined)?.blockReason;
}

describe("repeated denials", () => {
  it("are counted for each session on its own", async () => {
    expect(await write(A)).toBe(REFUSED);
    expect(await write(B)).toBe(REFUSED);
    expect(await write(A)).toBe(REFUSED);
    expect(await write(A)).toBe(ESCALATED);
    expect(await write(B)).toBe(REFUSED);
  });

  it("start again after an approval in that session, not in another one", async () => {
    await write(A);
    await write(A);
    expect(await write(B, true)).toBeUndefined();
    expect(await write(A)).toBe(ESCALATED);
    expect(await write(A, true)).toBeUndefined();
    expect(await write(A)).toBe(REFUSED);
  });

  it.each([
    ["a chat is reset", A, "session_end", { sessionId: "s", sessionKey: A, reason: "reset" }],
    ["a subagent ends", CHILD, "subagent_ended", { targetSessionKey: CHILD, outcome: "ok" }],
  ])("are forgotten when %s", async (_when, sessionKey, hook, event) => {
    await write(sessionKey);
    await write(sessionKey);
    await plugin.fire(hook, event, { sessionId: "s", sessionKey });
    expect(await write(sessionKey)).toBe(REFUSED);
  });

  it("go on when the chat is only compacted", async () => {
    await write(A);
    await write(A);
    await plugin.fire("session_end", { sessionId: "s", sessionKey: A, reason: "compaction" });
    expect(await write(A)).toBe(ESCALATED);
  });

  it("are kept for a limited number of sessions, since a scheduled run never says that it ended", () => {
    const tracker = createDenialTracker({ limit: 3 });
    for (let run = 0; run < 600; run++) {
      tracker.recordDenial("write", `agent:main:cron:job:run:${run}`);
      tracker.recordDenial("write", A);
    }
    expect(tracker.getCount("write", "agent:main:cron:job:run:0")).toBe(0);
    expect(tracker.getCount("write", "agent:main:cron:job:run:599")).toBe(1);
    expect(tracker.getCount("write", A)).toBe(600);
  });
});

/** A new turn in which a hook is asked about every read. Calls a tool and gives the reason when it is blocked. */
async function turnWithReadHook() {
  plugin = registerPlugin({
    config: {
      hooks: {
        enabled: true,
        allowedRoots: [path.dirname(script)],
        before_tool: [{ tool: "read", script, timeout: 5000 }],
      },
    },
  });
  await plugin.fire("llm_input", { provider: "test", model: "m" }, { sessionKey: A });
  return async (toolName: string, allowed: boolean) =>
    (
      (
        await plugin.fire("before_tool_call", { toolName, params: { allowed } }, { sessionKey: A })
      ).find(Boolean) as { blockReason?: string } | undefined
    )?.blockReason;
}

describe("a read that a hook refused", () => {
  it("does not count as exploration", async () => {
    const call = await turnWithReadHook();
    expect(await call("read", false)).toBe(REFUSED);
    expect(await call("edit", true)).toContain("Exploration required");
    expect(await call("read", true)).toBeUndefined();
    expect(await call("edit", true)).toBeUndefined();
  });
});

describe("a message with several tool calls", () => {
  // They are looked at together: the edit while the hook of the read has not answered yet.
  it("may read and edit", async () => {
    const call = await turnWithReadHook();
    const reasons = await Promise.all([call("read", true), call("edit", true)]);
    expect(reasons).toEqual([undefined, undefined]);
  });

  it("counts those of its reads that were not refused", async () => {
    const call = await turnWithReadHook();
    await Promise.all([call("read", false), call("read", false)]);
    expect(await call("edit", true)).toContain("Exploration required");
    await Promise.all([call("read", true), call("read", false)]);
    expect(await call("edit", true)).toBeUndefined();
  });
});
