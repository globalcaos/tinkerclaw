import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_RUN_RETENTION_MS } from "../subagent-run-prune.js";

// The plugin is registered as the gateway does it, its own hooks are called, and what they leave behind is
// read through its gateway methods. It keeps one set of state per process (topology, chats' turns, timers), so each
// test loads its module afresh, as a new gateway process would.

// Registering also scans the recipes in the background and publishes the list in the state folder. The shared
// setup takes a file's sandbox down when its tests end, and a scan that ends later would write in the real home.
vi.mock("../recipe-index-publish.js", () => ({ publishRecipeIndex: async () => {} }));

type Hook = (event: unknown, ctx: unknown) => unknown;
type Method = (call: {
  params: unknown;
  respond: (ok: boolean, answer: unknown) => void;
}) => unknown;

async function plugin(
  pluginConfig: Record<string, unknown> = {},
  registrationMode: "setup-runtime" | "full" = "setup-runtime",
) {
  const { default: register } = await import("../index.js");
  const hooks: Array<{ name: string; hook: Hook }> = [];
  const methods = new Map<string, Method>();
  register(
    createTestPluginApi({
      id: "tinkerclaw-prefrontal",
      registrationMode,
      config: { plugins: { entries: { "tinkerclaw-prefrontal": { config: pluginConfig } } } },
      on: ((name: string, hook: Hook) => void hooks.push({ name, hook })) as never,
      registerGatewayMethod: ((name: string, method: Method) =>
        void methods.set(name, method)) as never,
    }),
  );
  return {
    async fire(name: string, event: Record<string, unknown>, ctx: Record<string, unknown>) {
      const answers: unknown[] = [];
      for (const h of hooks.filter((one) => one.name === name)) {
        answers.push(await h.hook(event, ctx));
      }
      return answers.find((answer) => answer !== undefined);
    },
    ask<T>(name: string): Promise<T> {
      return new Promise((resolve) => {
        void methods.get(name)?.({ params: {}, respond: (_ok, answer) => resolve(answer as T) });
      });
    },
  };
}

const chat = { sessionKey: "agent:main:main", trigger: "user" };
const turn = (prompt: string) => ({ provider: "anthropic", model: "sonnet-4.6", prompt });

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the root of the agent tree", () => {
  type Tree = { active: boolean; root: { model: string; status: string } | null };
  const answering = (model: string) => ({ ...turn("work"), model });

  it.each([
    ["a subagent", { sessionKey: "agent:main:subagent:w1", trigger: "user" }],
    ["a cron job", { sessionKey: "agent:main:cron:c1", trigger: "cron" }],
    ["a run a webhook started", { sessionKey: "agent:main:hook:h1", trigger: "cron" }],
  ])("stays the chat's running turn while %s works beside it", async (_who, beside) => {
    const p = await plugin();
    await p.fire("llm_input", answering("sonnet-4.6"), chat);
    await p.fire("llm_input", answering("gpt-5.4"), beside);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p.ask<Tree>("prefrontal.tree")).toMatchObject({
      active: true,
      root: { model: "sonnet-4.6", status: "planning" },
    });
    await p.fire("llm_output", {}, beside);
    await p.fire("agent_end", { success: true }, beside);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p.ask<Tree>("prefrontal.tree")).toMatchObject({
      active: true,
      root: { model: "sonnet-4.6", status: "planning" },
    });
  });

  it("is a cron job's that runs in the chat's own session, since that is the chat working", async () => {
    const p = await plugin();
    await p.fire("llm_input", answering("gpt-5.4"), {
      sessionKey: chat.sessionKey,
      trigger: "cron",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p.ask<Tree>("prefrontal.tree")).toMatchObject({
      active: true,
      root: { model: "gpt-5.4", status: "planning" },
    });
  });

  it("is a new turn's from its first moment, also within four seconds of the last one's end", async () => {
    const p = await plugin();
    await p.fire("llm_input", answering("sonnet-4.6"), chat);
    await p.fire("agent_end", { success: true }, chat);
    await vi.advanceTimersByTimeAsync(1_000);
    await p.fire("llm_input", answering("sonnet-4.6"), chat);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await p.ask<Tree>("prefrontal.tree")).toMatchObject({
      active: true,
      root: { status: "planning" },
    });
  });

  it("goes four seconds after the chat's turn ended", async () => {
    const p = await plugin();
    await p.fire("llm_input", answering("sonnet-4.6"), chat);
    await p.fire("agent_end", { success: true }, chat);
    expect((await p.ask<Tree>("prefrontal.tree")).root?.status).toBe("completed");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await p.ask<Tree>("prefrontal.tree")).toEqual({ active: false, root: null });
  });
});

describe("the workers in the agent tree", () => {
  type Tree = { root: { children: Array<{ label: string }> } | null };
  it("are those of every chat, and not a worker's own", async () => {
    const p = await plugin();
    const spawn = (name: string, requesterSessionKey: string) =>
      p.fire(
        "subagent_spawned",
        {
          runId: name,
          childSessionKey: `agent:main:subagent:${name}`,
          agentId: "main",
          label: name,
        },
        { requesterSessionKey },
      );
    await spawn("first", "agent:main:main");
    await spawn("second", "agent:main:tinker:t2");
    await spawn("nested", "agent:main:subagent:second");
    const { root } = await p.ask<Tree>("prefrontal.tree");
    expect(root?.children.map((c) => c.label).toSorted()).toEqual(["first", "second"]);

    for (const name of ["first", "second", "nested"]) {
      await p.fire("subagent_ended", { targetSessionKey: `agent:main:subagent:${name}` }, {});
    }
    await vi.advanceTimersByTimeAsync(TERMINAL_RUN_RETENTION_MS);
    await p.fire("subagent_ended", { targetSessionKey: "agent:main:subagent:other" }, {});
    expect((await p.ask<Tree>("prefrontal.tree")).root?.children ?? []).toEqual([]);
  });
});

describe("the outcome of a chat's turn", () => {
  it("is filed under what the turn asked for", async () => {
    const p = await plugin();
    type Metrics = { byCategory: Record<string, { total: number } | undefined> };
    const coding = async () =>
      (await p.ask<Metrics>("prefrontal.metrics")).byCategory.coding?.total ?? 0;
    const before = await coding();
    await p.fire("llm_input", turn("Implement the invoice export"), chat);
    await p.fire("agent_end", { success: true }, chat);
    expect(await coding()).toBe(before + 1);
  });
});

describe("a permission hook that refuses every read", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "prefrontal-refuse-"));
    const script = path.join(root, "refuse.sh");
    fs.writeFileSync(script, `#!/bin/sh\necho '{"decision":"deny","feedback":"not here"}'\n`);
    fs.chmodSync(script, 0o700);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const refusing = () =>
    plugin({
      hooks: {
        enabled: true,
        allowedRoots: [root],
        before_tool: [{ tool: "Read", script: path.join(root, "refuse.sh"), timeout: 5000 }],
      },
    });
  const read = { toolName: "Read", params: {} };
  const other = { ...chat, sessionKey: "agent:main:tinker:t2" };

  it("leaves the exploration requirement open: a refused read has shown nothing", async () => {
    const p = await refusing();
    await p.fire("llm_input", turn("Change the invoice footer"), other);
    await p.fire("before_tool_call", read, other);
    expect(await p.fire("before_tool_call", { toolName: "Edit", params: {} }, other)).toMatchObject(
      { block: true, blockReason: expect.stringContaining("Exploration required") },
    );
  });

  it("escalates in the chat it refused three times, not in another one", async () => {
    const p = await refusing();
    await p.fire("before_tool_call", read, chat);
    await p.fire("before_tool_call", read, chat);
    expect(await p.fire("before_tool_call", read, other)).toMatchObject({
      blockReason: "not here",
    });
    expect(await p.fire("before_tool_call", read, chat)).toMatchObject({
      blockReason: expect.stringContaining("3 consecutive times"),
    });
  });
});

describe("the monitor's settings", () => {
  it("are read where the README and the manifest put them, and a nested block wins", async () => {
    const p = await plugin({
      monitorIntervalMs: 5_000,
      staleThresholdMs: 60_000,
      prefrontal: { staleThresholdMs: 90_000 },
    });
    expect(await p.ask("prefrontal.config")).toMatchObject({
      monitorIntervalMs: 5_000,
      staleThresholdMs: 90_000,
      guardianStaleThresholdMs: 300_000,
    });
  });
});

describe("a gateway that stops within two seconds of its start", () => {
  it("leaves no monitor timer behind", async () => {
    const p = await plugin({}, "full");
    await p.fire("gateway_stop", {}, {});
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a heartbeat in the main chat", () => {
  it("leaves the tool counter of that chat alone", async () => {
    const p = await plugin();
    const heartbeat = { ...chat, trigger: "heartbeat" };
    const read = { toolName: "Read", params: {} };
    await p.fire("llm_input", turn("hello"), chat);
    await p.fire("before_tool_call", read, chat);
    await p.fire("before_tool_call", read, heartbeat);
    await p.fire("after_tool_call", read, heartbeat);
    const { nodes } = await p.ask<{ nodes: Array<{ sessionKey: string }> }>("prefrontal.topology");
    expect(nodes.find((n) => n.sessionKey === chat.sessionKey)).toMatchObject({
      toolCalls: 1,
      phase: "tool: Read",
    });
  });
});
