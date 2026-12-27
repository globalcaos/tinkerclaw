import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin, { resolveForgetConfig } from "./index.js";
import { forgetState } from "./src/forget.js";
import type { Receipt } from "./src/receipt.js";

type Factory = (ctx: Record<string, unknown>) => { name: string } | null;

function mockApi(pluginConfig: Record<string, unknown>) {
  const tools: Array<{ factory: Factory; opts: unknown }> = [];
  const methods: Array<{ name: string; opts: unknown }> = [];
  const hooks: string[] = [];
  const api = {
    id: "tinkerclaw-forget",
    name: "Forget",
    source: "local" as const,
    pluginConfig,
    config: {},
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { agent: { resolveAgentWorkspaceDir: () => "/nonexistent" } },
    registerTool: vi.fn((factory: Factory, opts: unknown) => tools.push({ factory, opts })),
    registerGatewayMethod: vi.fn((name: string, _handler: unknown, opts: unknown) =>
      methods.push({ name, opts }),
    ),
    on: vi.fn((event: string) => hooks.push(event)),
  };
  return { api, tools, methods, hooks };
}

const saved = process.env.OPENCLAW_STATE_DIR;
let state: string;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "forget-reg-"));
  process.env.OPENCLAW_STATE_DIR = state;
});
afterEach(() => {
  if (saved === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = saved;
  }
  rmSync(state, { recursive: true, force: true });
});

describe("register()", () => {
  it("defaults to preview: an optional tool for the owner only, and an admin-scoped gateway method", () => {
    const { api, tools, methods, hooks } = mockApi({});
    plugin.register(api as never);
    expect(tools).toHaveLength(1);
    expect(tools[0].opts).toEqual({ optional: true });
    expect(tools[0].factory({ senderIsOwner: true })?.name).toBe("forget");
    expect(tools[0].factory({ senderIsOwner: false })).toBeNull();
    expect(tools[0].factory({ senderIsOwner: true, sandboxed: true })).toBeNull();
    expect(methods).toEqual([{ name: "memory.forget", opts: { scope: "operator.admin" } }]);
    expect(hooks).toContain("gateway_stop");
  });

  it("registers nothing when off", () => {
    const { api, tools, methods } = mockApi({ mode: "off" });
    plugin.register(api as never);
    expect(tools).toHaveLength(0);
    expect(methods).toHaveLength(0);
  });
});

describe("the gateway stops before a follow-up pass was due", () => {
  const FACT = "600 111 222";
  const chat = () => join(state, "agents", "main", "sessions", "s1.jsonl");
  const line = (text: string) =>
    `${JSON.stringify({ message: { role: "user", content: text } })}\n`;

  type Answer = { ok: boolean; receipt: Receipt };
  type Method = (o: { params: unknown; respond: (ok: boolean, a: Answer) => void }) => unknown;

  /** Registers the plugin in apply mode and forgets FACT, as the admin method does it. */
  async function forgetFact() {
    mkdirSync(join(chat(), ".."), { recursive: true });
    writeFileSync(chat(), line(`my number is ${FACT}`));
    const { api } = mockApi({ mode: "apply", claudeCode: false, gitHistory: false });
    const stops: Array<() => Promise<void>> = [];
    let forget: Method | undefined;
    plugin.register({
      ...api,
      on: (event: string, handler: () => Promise<void>) => {
        if (event === "gateway_stop") {
          stops.push(handler);
        }
      },
      registerGatewayMethod: (_name: string, handler: Method) => {
        forget = handler;
      },
    } as never);
    const ask = (params: unknown) =>
      new Promise<Receipt>((done) => {
        void forget?.({ params, respond: (_ok, answer) => done(answer.receipt) });
      });
    const { confirm } = await ask({ fact: FACT });
    const receipt = await ask({ fact: FACT, confirm });
    // The request itself reaches the chat record after the apply.
    appendFileSync(chat(), line(`please forget ${FACT}`));
    return { receipt, stop: async () => void (await Promise.all(stops.map((s) => s()))) };
  }
  const receipts = () => join(state, "data", "forget");

  it("cleans the request's own copies then, once per request, and adds that to the receipt", async () => {
    const { receipt, stop } = await forgetFact();
    expect(readFileSync(chat(), "utf8")).toContain(FACT);
    await stop();
    expect(readFileSync(chat(), "utf8")).not.toContain(FACT);
    const [file] = readdirSync(join(receipts(), "receipts"));
    const stored = JSON.parse(readFileSync(join(receipts(), "receipts", file), "utf8")) as Receipt;
    expect(stored.id).toBe(receipt.id);
    expect(stored.followUps).toMatchObject([{ files: 1, copies: 1, failed: 0 }]);
    // Nothing is left to run later, and a second stop finds nothing to do.
    await stop();
    expect(readFileSync(join(receipts(), "receipts.md"), "utf8").match(/follow-up/g)).toHaveLength(
      1,
    );
  });

  it("waits for a pass that has begun", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let receipt: Receipt;
    try {
      const forgotten = await forgetFact();
      receipt = forgotten.receipt;
      // Ten minutes later both passes are due, while another sweep still has the turn.
      let endOfSweep = () => {};
      forgetState().queue = new Promise<void>((done) => {
        endOfSweep = done;
      });
      await vi.advanceTimersByTimeAsync(600_000);
      endOfSweep();
      await forgotten.stop();
    } finally {
      vi.useRealTimers();
    }
    expect(readFileSync(chat(), "utf8")).not.toContain(FACT);
    const file = join(receipts(), "receipts", `${receipt.id}.json`);
    const stored = JSON.parse(readFileSync(file, "utf8")) as Receipt;
    expect(stored.followUps).toMatchObject([{ copies: 1 }, { copies: 0 }]);
  });

  it("does not hold the stop when a pass takes too long, and says on the receipt that it is open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { receipt, stop } = await forgetFact();
    const queue = forgetState().queue;
    forgetState().queue = new Promise(() => {}); // a sweep that never ends holds every pass
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
      shouldClearNativeTimers: true, // the passes were scheduled on the real clock
    });
    try {
      const stopped = stop();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopped;
    } finally {
      vi.useRealTimers();
      forgetState().queue = queue;
      vi.restoreAllMocks();
    }
    expect(readFileSync(join(receipts(), "receipts.md"), "utf8")).toContain(
      `follow-up for ${receipt.id} NOT finished`,
    );
  });
});

describe("resolveForgetConfig", () => {
  it("fills the defaults and keeps only known modes", () => {
    expect(resolveForgetConfig(undefined, "/s")).toEqual({
      mode: "preview",
      extraRoots: [],
      backupDirs: ["/s/backups"],
      remoteCopies: [],
      claudeCode: true,
      gitHistory: true,
      maxBinaryScanMB: 2048,
    });
    expect(
      resolveForgetConfig({ mode: "apply", backupDirs: [], claudeCode: false }, "/s"),
    ).toMatchObject({
      mode: "apply",
      backupDirs: [],
      claudeCode: false,
    });
    expect(resolveForgetConfig({ mode: "yes" }, "/s").mode).toBe("preview");
  });
});
