import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The live hook event (CONTRACT.md "Live hook event", FORK 2026-10-15): a spool row →
 * `amygdala.hook`, and the tail that notices the row. HOME is redirected before the module
 * loads, as registration.test.ts does: index.ts resolves its data paths from the home dir and
 * this test must never look at the real one.
 */

let home: string;
let dir: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "amy-hook-event-"));
  vi.stubEnv("HOME", home);
  dir = join(home, ".openclaw", "data", "amygdala");
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function load() {
  return await import("../index.js");
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for the tail");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TS = "2026-10-15T10:00:00.000Z";

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: TS,
    tool: "Bash",
    target: "rm -rf ~/src",
    decision: "deny",
    rule: "DESTRUCTIVE_RM",
    enforced: true,
    src: "cc-hook",
    toolUseId: "toolu_01",
    sessionId: "sess-1",
    ...over,
  };
}

describe("hookEventFromRow", () => {
  it("maps a deny row to the event shape with a ms ts and a stable 12-hex id", async () => {
    const { hookEventFromRow, hookRowId } = await load();
    const ev = hookEventFromRow(row());
    expect(ev).toEqual({
      id: hookRowId(Date.parse(TS), "toolu_01", "DESTRUCTIVE_RM"),
      ts: Date.parse(TS),
      tool: "Bash",
      target: "rm -rf ~/src",
      decision: "deny",
      rule: "DESTRUCTIVE_RM",
      toolUseId: "toolu_01",
      sessionId: "sess-1",
      enforced: true,
    });
    expect(ev!.id).toMatch(/^hook-[0-9a-f]{12}$/);
    expect(hookEventFromRow(row())!.id).toBe(ev!.id);
  });

  it("carries a deny's owner grant code, so the page can draw its Allow button", async () => {
    const { hookEventFromRow } = await load();
    expect(hookEventFromRow(row({ grant: "AEGIS-0A1B2C" }))?.grant).toBe("AEGIS-0A1B2C");
    expect(hookEventFromRow(row())).not.toHaveProperty("grant");
  });

  it("serves the grant in the feed too, under the live event's id", async () => {
    const { hookEventFromRow, hookFeedRow } = await load();
    const fed = hookFeedRow(row({ grant: "AEGIS-0A1B2C" }));
    expect(fed.grant).toBe("AEGIS-0A1B2C");
    expect(fed.id).toBe(hookEventFromRow(row({ grant: "AEGIS-0A1B2C" }))?.id);
    expect(fed.decision).toBe("hard_block");
    expect(fed.hookDecision).toBe("deny");
    expect(hookFeedRow(row())).not.toHaveProperty("grant");
  });

  it("passes every bubble decision and skips allow, observe and non-rows", async () => {
    const { hookEventFromRow } = await load();
    for (const decision of ["deny", "owner-intent", "owner-pasted-secret", "owner-allow"]) {
      expect(hookEventFromRow(row({ decision }))?.decision).toBe(decision);
    }
    expect(hookEventFromRow(row({ decision: "allow", rule: null, enforced: false }))).toBeNull();
    expect(hookEventFromRow(row({ decision: "observe" }))).toBeNull();
    expect(hookEventFromRow(row({ decision: undefined }))).toBeNull();
    expect(hookEventFromRow(null)).toBeNull();
    expect(hookEventFromRow("deny")).toBeNull();
    expect(hookEventFromRow(42)).toBeNull();
  });

  it("tolerates rows spooled before toolUseId/sessionId existed, and a numeric ts", async () => {
    const { hookEventFromRow, hookRowId } = await load();
    const ev = hookEventFromRow({ ts: 1_700_000_000_000, tool: "Edit", decision: "deny" });
    expect(ev).toEqual({
      id: hookRowId(1_700_000_000_000, null, null),
      ts: 1_700_000_000_000,
      tool: "Edit",
      target: "",
      decision: "deny",
      rule: null,
      toolUseId: null,
      sessionId: null,
      enforced: false,
    });
    expect(hookEventFromRow(row({ ts: "not a date" }))!.ts).toBe(0);
  });

  it("gives a different id when the tool call or the rule differs", async () => {
    const { hookEventFromRow } = await load();
    const a = hookEventFromRow(row())!.id;
    expect(hookEventFromRow(row({ toolUseId: "toolu_02" }))!.id).not.toBe(a);
    expect(hookEventFromRow(row({ rule: "CREDENTIAL_WRITE" }))!.id).not.toBe(a);
    expect(hookEventFromRow(row({ ts: "2026-10-15T10:00:01.000Z" }))!.id).not.toBe(a);
  });
});

describe("createHookSpoolTail", () => {
  it("emits only rows appended after start, keeps a torn line, survives the feed trim, stops", async () => {
    const { createHookSpoolTail } = await load();
    const file = join(dir, "hook-decisions.jsonl");
    writeFileSync(file, JSON.stringify(row({ target: "old" })) + "\n");
    const got: Array<Record<string, unknown>> = [];
    const tail = createHookSpoolTail({ file, onRow: (r) => got.push(r), pollMs: 20 });
    tail.start();

    // the tail hands over every row; allow/observe filtering is the service's job
    appendFileSync(
      file,
      JSON.stringify(row({ target: "new-1" })) +
        "\n" +
        JSON.stringify(row({ decision: "allow", target: "new-2" })) +
        "\n",
    );
    await until(() => got.length >= 2);
    expect(got.map((r) => r.target)).toEqual(["new-1", "new-2"]);

    // a line without its newline waits (the hook writes a row in one append, but a reader
    // can still see the first half of it)
    appendFileSync(file, '{"ts":"2026-10-15T10:00:01.000Z","decision":"deny","target":"ha');
    await sleep(80);
    expect(got.length).toBe(2);
    appendFileSync(file, 'lf","tool":"Bash"}\n');
    await until(() => got.length >= 3);
    expect(got[2].target).toBe("half");

    // amygdala.feed rewrites the file shorter: the offset resets and the new content is read
    writeFileSync(file, JSON.stringify(row({ target: "after-trim" })) + "\n");
    await until(() => got.length >= 4);
    expect(got[3].target).toBe("after-trim");

    tail.stop();
    appendFileSync(file, JSON.stringify(row({ target: "after-stop" })) + "\n");
    await sleep(80);
    expect(got.length).toBe(4);
  });

  it("starts before the file exists and picks up its first row", async () => {
    const { createHookSpoolTail } = await load();
    const file = join(dir, "hook-decisions.jsonl");
    const got: Array<Record<string, unknown>> = [];
    const tail = createHookSpoolTail({ file, onRow: (r) => got.push(r), pollMs: 20 });
    tail.start();
    writeFileSync(file, JSON.stringify(row({ target: "first" })) + "\n");
    await until(() => got.length >= 1);
    expect(got[0].target).toBe("first");
    tail.stop();
  });

  it("skips a torn line and keeps going", async () => {
    const { createHookSpoolTail } = await load();
    const file = join(dir, "hook-decisions.jsonl");
    writeFileSync(file, "");
    const got: Array<Record<string, unknown>> = [];
    const tail = createHookSpoolTail({ file, onRow: (r) => got.push(r), pollMs: 20 });
    tail.start();
    appendFileSync(file, "{not json}\n" + JSON.stringify(row({ target: "good" })) + "\n");
    await until(() => got.length >= 1);
    expect(got.map((r) => r.target)).toEqual(["good"]);
    tail.stop();
  });
});

/**
 * The registered plugin, end to end (2026-11-22): a held step drew no Allow button on an open page. The gateway
 * gives a plugin no `broadcast` of its own, so the fake API below has none either; the function comes with a
 * method call, in `context.broadcast`.
 */
type Method = (o: Record<string, unknown>) => unknown;
type Service = { id: string; start: () => void; stop?: () => void };

function fakeApi() {
  const methods = new Map<string, Method>();
  const services: Service[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const api = {
    logger,
    pluginConfig: { phase: 1, observeOnly: true },
    rootDir: __dirname,
    registerTool: vi.fn(),
    registerGatewayMethod: (name: string, handler: Method) => void methods.set(name, handler),
    registerHook: vi.fn(),
    registerHttpRoute: vi.fn(),
    registerChannel: vi.fn(),
    registerCli: vi.fn(),
    registerService: (s: Service) => void services.push(s),
    registerProvider: vi.fn(),
    registerCommand: vi.fn(),
    registerContextEngine: vi.fn(),
    resolvePath: (p: string) => p,
    on: vi.fn(),
    config: {},
    id: "tinkerclaw-learned-intuition",
    name: "Learned Intuition",
    source: "local" as const,
    runtime: {},
  };
  return { api, methods, services, logger };
}

async function registered() {
  const mod = await load();
  const f = fakeApi();
  mod.default.register(f.api as never);
  const tail = f.services.find((s) => s.id === "tinkerclaw-learned-intuition-hook-tail")!;
  const feed = f.methods.get("amygdala.feed")!;
  return { ...f, mod, tail, feed };
}

const nowRow = (over: Record<string, unknown> = {}) =>
  row({ ts: new Date().toISOString(), ...over });

describe("the hook tail reaches the open pages", () => {
  afterEach(async () => {
    (await load()).resetHookBroadcastForTests();
  });

  it("sends a spooled deny as amygdala.hook through the broadcast a page's method call handed over", async () => {
    const { tail, feed, logger } = await registered();
    const sent: Array<[string, Record<string, unknown>]> = [];
    const broadcast = (event: string, payload: Record<string, unknown>) => {
      sent.push([event, payload]);
      return { attempted: 2, sent: 2, scopeSkipped: 0, droppedSlow: 0, sendThrew: 0 };
    };
    // A page asks for the feed as it connects; that call is where the plugin gets the broadcast.
    await feed({ respond: () => undefined, context: { broadcast } });
    tail.start();
    try {
      appendFileSync(
        join(dir, "hook-decisions.jsonl"),
        JSON.stringify(nowRow({ grant: "AEGIS-0A1B2C" })) + "\n",
      );
      await until(() => sent.length >= 1, 5000);
    } finally {
      tail.stop?.();
    }
    expect(sent[0][0]).toBe("amygdala.hook");
    expect(sent[0][1]).toMatchObject({
      decision: "deny",
      grant: "AEGIS-0A1B2C",
      toolUseId: "toolu_01",
      enforced: true,
    });
    // The journal says how many pages got it, so "was the button sent" has an answer.
    const said = logger.info.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toMatch(/amygdala\.hook .*sent to 2 of 2/);
  });

  it("says so when a held step cannot be sent because no page has handed over a broadcast", async () => {
    const { tail, logger } = await registered();
    tail.start();
    try {
      appendFileSync(
        join(dir, "hook-decisions.jsonl"),
        JSON.stringify(nowRow({ grant: "AEGIS-0A1B2C" })) + "\n",
      );
      await until(
        () => logger.warn.mock.calls.some((c) => /amygdala\.hook/.test(String(c[0]))),
        5000,
      );
    } finally {
      tail.stop?.();
    }
    const warned = logger.warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).toMatch(/amygdala\.hook .*not sent/);
  });
});

describe("amygdala.feed keeps what the hook acted on", () => {
  it("serves a held step and its Allow code when newer routine rows fill the feed", async () => {
    const { feed } = await registered();
    const t0 = Date.parse("2026-10-15T10:00:00.000Z");
    const at = (i: number) => new Date(t0 + i * 1000).toISOString();
    const lines = [JSON.stringify(row({ ts: at(0), grant: "AEGIS-0A1B2C" }))];
    for (let i = 1; i <= 320; i++) {
      lines.push(
        JSON.stringify(row({ ts: at(i), decision: "allow", rule: null, toolUseId: `toolu_a${i}` })),
      );
    }
    writeFileSync(join(dir, "hook-decisions.jsonl"), lines.join("\n") + "\n");
    let payload: { decisions: Array<Record<string, unknown>> } | undefined;
    await feed({ respond: (_ok: boolean, p: typeof payload) => void (payload = p) });
    const held = payload!.decisions.filter((d) => d.hookDecision === "deny");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ grant: "AEGIS-0A1B2C", toolUseId: "toolu_01" });
    // The routine rows still stop at the newest 300.
    expect(payload!.decisions.filter((d) => d.hookDecision === "allow")).toHaveLength(300);
  });
});
