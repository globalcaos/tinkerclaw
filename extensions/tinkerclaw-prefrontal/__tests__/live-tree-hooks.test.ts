/**
 * The live tree, the topology and the routes method through the real plugin entry, registered twice
 * as the gateway does (for itself and per agent) and with its hooks called directly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import register from "../index.js";
import type { PrefrontalNode } from "../topology.js";

type Fn = (...args: unknown[]) => unknown;
type Tree = { active: boolean; root: { model: string; status: string } | null };

function registerPlugin(registrationMode = "setup-runtime") {
  const hooks: Array<{ name: string; fn: Fn }> = [];
  const methods = new Map<string, Fn>();
  register(
    createTestPluginApi({
      id: "tinkerclaw-prefrontal",
      registrationMode: registrationMode as never,
      on: ((name: string, fn: Fn) => void hooks.push({ name, fn })) as never,
      registerGatewayMethod: ((name: string, fn: Fn) => void methods.set(name, fn)) as never,
    }),
  );
  return {
    fire: async (name: string, event: object, ctx: object = {}) => {
      for (const h of hooks) {
        if (h.name === name) {
          await h.fn(event, ctx);
        }
      }
    },
    call: async <T>(method: string, params: object = {}): Promise<T> => {
      let payload: unknown;
      await methods.get(method)!({ params, respond: (_ok: boolean, p: unknown) => (payload = p) });
      return payload as T;
    },
  };
}

const MAIN = "agent:main:main";
const CHILD = "agent:main:subagent:w1";
const OTHER = "agent:main:tinker:t2";

let home: string;
let gateway: ReturnType<typeof registerPlugin>;
let perAgent: ReturnType<typeof registerPlugin>;

const turn = (sessionKey: string, model: string, runId = `run-${sessionKey}`, trigger = "user") =>
  gateway.fire(
    "llm_input",
    { provider: "claude", model, runId, prompt: "x" },
    { sessionKey, runId, trigger },
  );
const end = (sessionKey: string) =>
  gateway.fire("agent_end", { success: true, durationMs: 5 }, { sessionKey, trigger: "user" });
const tree = () => gateway.call<Tree>("prefrontal.tree");
const node = async (key: string, from = gateway) =>
  (await from.call<{ nodes: PrefrontalNode[] }>("prefrontal.topology")).nodes.find(
    (n) => n.sessionKey === key,
  );

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "live-tree-"));
  fs.mkdirSync(path.join(home, ".openclaw"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", home);
  vi.spyOn(os, "homedir").mockReturnValue(home);
  gateway = registerPlugin();
  perAgent = registerPlugin();
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the live main tree", () => {
  it("keeps showing the main session while a subagent of its works and ends", async () => {
    await turn(MAIN, "main-model");
    await turn(CHILD, "child-model");
    expect((await tree()).root?.model).toBe("main-model");
    await gateway.fire("llm_output", { usage: {} }, { sessionKey: CHILD });
    await end(CHILD);
    vi.advanceTimersByTime(5_000);
    expect(await tree()).toMatchObject({ active: true, root: { model: "main-model" } });
    expect((await tree()).root?.status).toBe("planning");
  });

  it("shows the end of the session it follows, then clears", async () => {
    await turn(MAIN, "main-model");
    await gateway.fire("llm_output", { usage: {} }, { sessionKey: MAIN });
    await end(MAIN);
    expect((await tree()).root).toMatchObject({ model: "main-model", status: "completed" });
    vi.advanceTimersByTime(5_000);
    expect(await tree()).toEqual({ active: false, root: null });
  });

  it("is not cleared under a turn that started right after the last one", async () => {
    await turn(MAIN, "main-model");
    await end(MAIN);
    vi.advanceTimersByTime(1_000);
    await turn(MAIN, "next-model");
    vi.advanceTimersByTime(5_000);
    expect((await tree()).root).toMatchObject({ model: "next-model", status: "planning" });
  });

  it("is not taken over by the end of another chat", async () => {
    await turn(OTHER, "other-model");
    await turn(MAIN, "main-model");
    await end(OTHER);
    vi.advanceTimersByTime(5_000);
    expect((await tree()).root).toMatchObject({ model: "main-model", status: "planning" });
  });
});

describe("the topology", () => {
  it("is one for every registration of the plugin", async () => {
    await turn(MAIN, "main-model");
    expect((await node(MAIN, perAgent))?.model).toBe("main-model");
  });

  it("does not count a heartbeat's tool calls as the session's own", async () => {
    await turn(MAIN, "main-model", "run-owner");
    const beat = { sessionKey: MAIN, runId: "run-beat" };
    await turn(MAIN, "beat-model", "run-beat", "heartbeat");
    await gateway.fire("before_tool_call", { toolName: "Read", params: {} }, beat);
    await gateway.fire("after_tool_call", { toolName: "Read" }, beat);
    expect(await node(MAIN)).toMatchObject({ toolCalls: 0, phase: "", model: "main-model" });
    await end(MAIN);

    const owner = { sessionKey: MAIN, runId: "run-owner" };
    await turn(MAIN, "main-model", "run-owner");
    await gateway.fire("before_tool_call", { toolName: "Read", params: {} }, owner);
    expect(await node(MAIN)).toMatchObject({ toolCalls: 1, phase: "tool: Read" });
  });
});

describe("the monitor timers", () => {
  it("do not start when the gateway stops before their delay is over", async () => {
    const short = registerPlugin("full");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await short.fire("gateway_stop", {});
    vi.advanceTimersByTime(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("prefrontal.routes", () => {
  const row = (unit: number, run?: string) => JSON.stringify({ unit, run });
  const file = () => path.join(home, ".openclaw", "orca-routes.jsonl");
  const routes = async () =>
    (await gateway.call<{ routes: Array<{ unit: number; run?: string }> }>("prefrontal.routes"))
      .routes;

  it("answers from the end of the log, whatever its size", async () => {
    const lines = [row(1, "old"), row(2, "new"), '{"torn', row(3, "new")];
    fs.writeFileSync(file(), "");
    fs.truncateSync(file(), 600 * 1024 ** 2); // sparse: takes no space, too long for one string
    fs.appendFileSync(file(), `\n${lines.join("\n")}\n`);
    expect((await routes()).map((r) => r.unit)).toEqual([2, 3]);
  });

  it("keeps to the last 64 rows, and to the last 8 when no row names a run", async () => {
    const many = Array.from({ length: 5000 }, (_v, i) => row(i, "one"));
    fs.writeFileSync(file(), `${many.join("\n")}\n`);
    expect((await routes()).map((r) => r.unit)).toEqual(
      Array.from({ length: 64 }, (_v, i) => 4936 + i),
    );
    fs.writeFileSync(file(), Array.from({ length: 20 }, (_v, i) => row(i)).join("\n"));
    expect((await routes()).map((r) => r.unit)).toEqual([12, 13, 14, 15, 16, 17, 18, 19]);
    fs.rmSync(file());
    expect(await routes()).toEqual([]);
  });
});
