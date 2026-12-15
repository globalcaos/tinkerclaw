import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * FORK 2026-12-13 (recall line): the recall switch. Off means recall stops injecting for that chat: the
 * before_prompt_build hook returns nothing and opens no store (so no pack refresh can be scheduled).
 */

const createEventStoreSpy = vi.fn();
vi.mock("openclaw/plugin-sdk/memory-engram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/memory-engram")>();
  return {
    ...actual,
    createEventStore: (...args: Parameters<typeof actual.createEventStore>) => {
      createEventStoreSpy(...args);
      return actual.createEventStore(...args);
    },
  };
});

const CHAT = "agent:main:tinker-test-chat";
let stateDir: string;
const prevStateDir = process.env.OPENCLAW_STATE_DIR;

beforeEach(async () => {
  stateDir = mkdtempSync(join(tmpdir(), "recall-switch-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  createEventStoreSpy.mockClear();
  (await import("../index.js")).clearRecallSwitchCache();
});

afterEach(() => {
  if (prevStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = prevStateDir;
  }
  rmSync(stateDir, { recursive: true, force: true });
});

describe("recall switch state", () => {
  it("is on with no file, and names the file and the README", async () => {
    const { getRecallSwitch } = await import("../index.js");
    const view = getRecallSwitch({ sessionKey: CHAT });
    expect(view).toMatchObject({ ok: true, global: true, chat: null, on: true });
    if (!view.ok) {
      throw new Error("expected ok");
    }
    expect(view.file).toBe(join(stateDir, "data", "recall-switch.json"));
    expect(view.source.endsWith(join("tinkerclaw-total-recall", "README.md"))).toBe(true);
  });

  it("turns one chat off and on, and writes the shape of the design", async () => {
    const { setRecallSwitch, recallOnFor } = await import("../index.js");
    expect(setRecallSwitch({ scope: "chat", sessionKey: CHAT, on: false })).toMatchObject({
      ok: true,
      global: true,
      chat: false,
      on: false,
    });
    expect(recallOnFor(CHAT)).toBe(false);
    expect(recallOnFor("agent:main:other")).toBe(true);
    const file = join(stateDir, "data", "recall-switch.json");
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
      global: true,
      chats: { [CHAT]: false },
    });
    expect(setRecallSwitch({ scope: "chat", sessionKey: CHAT, on: true })).toMatchObject({
      chat: true,
      on: true,
    });
  });

  it("global off wins over a chat that is on; global on brings it back", async () => {
    const { setRecallSwitch, getRecallSwitch, recallOnFor } = await import("../index.js");
    setRecallSwitch({ scope: "chat", sessionKey: CHAT, on: true });
    expect(setRecallSwitch({ scope: "global", on: false, sessionKey: CHAT })).toMatchObject({
      global: false,
      chat: true,
      on: false,
    });
    expect(recallOnFor("agent:main:other")).toBe(false);
    setRecallSwitch({ scope: "global", on: true });
    expect(getRecallSwitch({ sessionKey: CHAT })).toMatchObject({ on: true });
  });

  it("reads the file at most once per 2 s; a set clears the cache", async () => {
    const { readRecallSwitch, setRecallSwitch } = await import("../index.js");
    const file = join(stateDir, "data", "recall-switch.json");
    expect(readRecallSwitch(1_000).global).toBe(true);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ global: false, chats: {} }));
    expect(readRecallSwitch(2_500).global).toBe(true);
    expect(readRecallSwitch(3_000).global).toBe(false);
    setRecallSwitch({ scope: "global", on: true });
    expect(readRecallSwitch(3_100).global).toBe(true);
  });

  it("answers bad params with { ok: false, error }", async () => {
    const { getRecallSwitch, setRecallSwitch } = await import("../index.js");
    expect(getRecallSwitch({})).toMatchObject({ ok: false });
    expect(setRecallSwitch({ scope: "chat", on: false })).toMatchObject({ ok: false });
    expect(setRecallSwitch({ scope: "global", on: "no" })).toMatchObject({ ok: false });
    expect(setRecallSwitch({ scope: "room", on: true })).toMatchObject({ ok: false });
  });
});

describe("recall switch gateway methods and hook", () => {
  function createMockApi() {
    const hooks = new Map<string, Function[]>();
    const methods = new Map<string, Function>();
    const api = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      pluginConfig: { budgetTokens: 2000 },
      registerTool: vi.fn(),
      registerGatewayMethod: vi.fn((name: string, handler: Function) => {
        methods.set(name, handler);
      }),
      registerService: vi.fn(),
      on: vi.fn((event: string, handler: Function) => {
        hooks.set(event, [...(hooks.get(event) ?? []), handler]);
      }),
    };
    return { api, hooks, methods };
  }

  it("registers get and set, which answer through respond(true, payload)", async () => {
    const { api, methods } = createMockApi();
    (await import("../index.js")).default.register(api as never);
    const respond = vi.fn();
    methods.get("recall.switch.set")!({
      params: { scope: "chat", sessionKey: CHAT, on: false },
      respond,
    });
    expect(respond).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ ok: true, on: false }),
    );
    methods.get("recall.switch.get")!({ params: { sessionKey: CHAT }, respond });
    expect(respond).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ ok: true, chat: false, on: false }),
    );
    methods.get("recall.switch.set")!({ params: {}, respond });
    expect(respond).toHaveBeenLastCalledWith(true, expect.objectContaining({ ok: false }));
  });

  it("before_prompt_build returns nothing and opens no store when the chat is off", async () => {
    const { api, hooks } = createMockApi();
    (await import("../index.js")).default.register(api as never);
    const { setRecallSwitch } = await import("../index.js");
    const hook = hooks.get("before_prompt_build")![0];
    setRecallSwitch({ scope: "chat", sessionKey: CHAT, on: false });
    createEventStoreSpy.mockClear();
    await expect(
      hook({ prompt: "how warm is the shed?" }, { sessionKey: CHAT, runId: "r1" }),
    ).resolves.toBeUndefined();
    expect(createEventStoreSpy).not.toHaveBeenCalled();

    // On again, the same turn reaches the store: the switch is what stopped it.
    setRecallSwitch({ scope: "chat", sessionKey: CHAT, on: true });
    await hook({ prompt: "how warm is the shed?" }, { sessionKey: CHAT, runId: "r2" });
    expect(createEventStoreSpy).toHaveBeenCalled();
  });
});
