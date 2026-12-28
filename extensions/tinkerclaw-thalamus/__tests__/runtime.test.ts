import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  jevAvailability,
  refreshJevNow,
  resetJevAvailabilityForTests,
} from "openclaw/plugin-sdk/fork-jev";
import {
  getCallRouter,
  getRoutingReadProvider,
  getWorkerProvider,
  type ThalamusBoardLike,
  type UsageMark,
} from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROK,
  NOW,
  OPUS,
  R,
  SONNET,
  HAIKU,
  supplies,
} from "../../../src/shared/thalamus-v4.test-support.js";
import type { AgentEventLike } from "../src/cache-feed.js";
import { parseConfig } from "../src/config.js";
import { createRuntime, type RuntimeDeps } from "../src/runtime.js";
import { ThalamusStore } from "../src/store.js";

const extensionRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.OPENCLAW_THALAMUS_V4;
});

const board = (): ThalamusBoardLike => ({
  rungs: [R.opus, R.sonnet, R.haiku, R.grok],
  supplies: supplies(),
  contextWindowFor: () => 1_000_000,
  dialIdx: 3,
  builtAtMs: NOW,
});

function make(raw: Record<string, unknown> = {}, over: Partial<RuntimeDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "thalamus-rt-"));
  dirs.push(root);
  const dataDir = join(root, "not", "yet", "there");
  const listeners: Array<(e: AgentEventLike) => void> = [];
  const logs: string[] = [];
  const rt = createRuntime({
    config: parseConfig({ dataDir, ...raw }),
    extensionRoot,
    gatewayPort: 18789,
    gatewayCfg: () => ({}),
    onAgentEvent: (l) => {
      listeners.push(l);
      return () => void listeners.splice(listeners.indexOf(l), 1);
    },
    broadcast: () => {},
    logger: {
      info: (m) => void logs.push(m),
      warn: (m) => void logs.push(m),
      error: (m) => void logs.push(m),
    },
    now: () => NOW,
    readBoard: () => board(),
    handPicked: () => false,
    listing: () => [
      { kind: "skill", name: "translation-checker", path: "/s/tc/SKILL.md" },
      { kind: "skill", name: "photo-sorter", path: "/s/ps/SKILL.md" },
    ],
    attribute: (call) =>
      call.name === "Skill"
        ? ([
            {
              kind: "skill",
              name: String((call.args as { skill?: string }).skill),
              via: "skill-tool",
            },
          ] as UsageMark[])
        : [],
    readText: (p) =>
      p.includes("/tc/")
        ? "---\ndescription: Compares a translation with its source.\n---\n"
        : "---\ndescription: Sorts photos.\n---\n",
    defer: (fn) => fn(),
    ...over,
  });
  stops.push(() => rt.stop());
  const emit = (e: Partial<AgentEventLike>) =>
    listeners.forEach((l) => l({ runId: "run-1", stream: "call", ts: NOW, data: {}, ...e }));
  return { rt, dataDir, emit, logs, listeners };
}

describe("mode off: nothing is opened", () => {
  it("creates no folder, no file, no router and no provider", async () => {
    const t = make({ mode: "off" });
    await t.rt.start();
    expect(existsSync(t.dataDir)).toBe(false);
    expect(getCallRouter()).toBeUndefined();
    expect(getRoutingReadProvider()).toBeUndefined();
    expect(t.listeners).toHaveLength(0);
    expect(await t.rt.status()).toMatchObject({ mode: "off", running: false, cards: 0 });
    expect(t.rt.shortlist()).toBeUndefined();
  });

  it("treats a mode it does not know as off", async () => {
    const t = make({ mode: "on" });
    await t.rt.start();
    expect(existsSync(t.dataDir)).toBe(false);
  });

  it("honours the environment kill switch even in shadow", async () => {
    process.env.OPENCLAW_THALAMUS_V4 = "off";
    const t = make({ mode: "shadow" });
    await t.rt.start();
    expect(existsSync(t.dataDir)).toBe(false);
    expect(getCallRouter()).toBeUndefined();
  });
});

describe("mode shadow: it starts what it needs and creates the folder itself", () => {
  it("keeps status available when the count reader fails and retries on the next request", async () => {
    const store = new ThalamusStore(":memory:");
    const t = make({ mode: "shadow" }, { store });
    await t.rt.start();
    vi.spyOn(store, "countsCached").mockRejectedValueOnce(new Error("reader failed"));
    const sync = vi.spyOn(store, "counts");
    const status = await t.rt.status();
    expect(status.running).toBe(true);
    expect(status.counts).toBeUndefined();
    expect(sync).not.toHaveBeenCalled();
    expect(t.logs.some((s) => s.includes("reader failed"))).toBe(true);
    expect((await t.rt.status()).counts).toBeDefined();
  });

  it("creates the data folder that did not exist, with a private token file", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    expect(existsSync(join(t.dataDir, "thalamus.sqlite"))).toBe(true);
    expect(statSync(t.dataDir).mode & 0o777).toBe(0o700);
    const endpoint = join(t.dataDir, "endpoint.json");
    expect(statSync(endpoint).mode & 0o777).toBe(0o600);
    const body = JSON.parse(readFileSync(endpoint, "utf8"));
    expect(body.port).toBe(18789);
    expect(body.token).toBe(t.rt.token());
    expect(body.token).toMatch(/^[0-9a-f]{48}$/);
  });

  it("registers the call router and listens to the event bus, and stop() removes both", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    expect(getCallRouter()).toBeDefined();
    expect(t.listeners).toHaveLength(1);
    t.rt.stop();
    expect(getCallRouter()).toBeUndefined();
    expect(t.listeners).toHaveLength(0);
    expect((await t.rt.status()).running).toBe(false);
  });

  it("does not register the routing provider unless Jev is on", async () => {
    const off = make({ mode: "shadow", jev: { enabled: false } });
    await off.rt.start();
    expect(getRoutingReadProvider()).toBeUndefined();
    off.rt.stop();
    const on = make({ mode: "shadow", jev: { enabled: true } });
    await on.rt.start();
    expect(getRoutingReadProvider()).toBeDefined();
    on.rt.stop();
    expect(getRoutingReadProvider()).toBeUndefined();
  });

  it("with Jev enabled but no token (dormant) the routing provider adds no question, and adds them when a token arrives", async () => {
    let on = false;
    const t = make(
      { mode: "shadow", jev: { enabled: true, sendRealSituations: true } },
      { jevOn: () => on },
    );
    await t.rt.start();
    const view = {
      id: "s1",
      sessionKey: "agent:main:tinker:x",
      turnId: "t1",
      request: "do a thing",
      originKind: "user",
    } as never;
    const provider = getRoutingReadProvider()!;
    expect(provider.questionsFor("pre-tool", view)).toEqual([]);
    expect(provider.questionsFor("prompt", view)).toEqual([]);
    on = true;
    expect(provider.questionsFor("pre-tool", view).length).toBeGreaterThan(0);
  });

  it("with no amygdala, a new token is checked by one synthetic question and arms Jev; nothing real is sent", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "thalamus-probe-"));
    dirs.push(stateDir);
    const saved = { state: process.env.OPENCLAW_STATE_DIR, key: process.env.TYPESAFE_API_KEY };
    process.env.OPENCLAW_STATE_DIR = stateDir;
    delete process.env.TYPESAFE_API_KEY;
    mkdirSync(join(stateDir, "jev"), { recursive: true });
    writeFileSync(join(stateDir, "jev", "token"), "tok-probe\n");
    resetJevAvailabilityForTests();
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      const qs = (JSON.parse(init.body).questions ?? {}) as Record<string, { criteria?: object }>;
      const answers = Object.fromEntries(
        Object.entries(qs).map(([id, q]) => {
          const keys = Object.keys(q.criteria ?? {});
          return [
            id,
            {
              choice: keys[0] ?? "",
              confidence: 0.9,
              probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 1 : 0])),
            },
          ];
        }),
      );
      return new Response(
        JSON.stringify({ answers, usage: { input_tokens: 5, output_tokens: 1 } }),
        {
          status: 200,
        },
      );
    });
    try {
      const t = make({ mode: "shadow", jev: { enabled: true, baseUrl: "http://jev.test" } });
      await t.rt.start();
      for (let i = 0; i < 50 && jevAvailability().state !== "armed"; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(jevAvailability().state).toBe("armed");
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("demo folder");
      t.rt.stop();
    } finally {
      vi.unstubAllGlobals();
      resetJevAvailabilityForTests();
      if (saved.state === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = saved.state;
      }
      if (saved.key === undefined) {
        delete process.env.TYPESAFE_API_KEY;
      } else {
        process.env.TYPESAFE_API_KEY = saved.key;
      }
    }
  });

  it("asks Jev nothing once it is stopped, also when a token arrives later", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "thalamus-probe-"));
    dirs.push(stateDir);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("TYPESAFE_API_KEY", "");
    resetJevAvailabilityForTests();
    const fetched = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetched);
    try {
      const t = make({ mode: "shadow", jev: { enabled: true, baseUrl: "http://jev.test" } });
      await t.rt.start();
      t.rt.stop();
      mkdirSync(join(stateDir, "jev"), { recursive: true });
      writeFileSync(join(stateDir, "jev", "token"), "tok-late\n");
      refreshJevNow();
      expect(jevAvailability().state).toBe("unverified");
      await new Promise((r) => setTimeout(r, 20));
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetJevAvailabilityForTests();
    }
  });

  it("seeds a card for every installed enhancement, from its own file, once", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    expect(t.rt.cardCount()).toBe(2);
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    const cards = store.activeCards();
    expect(cards.map((c) => c.id)).toEqual(["skill:photo-sorter", "skill:translation-checker"]);
    expect(cards.find((c) => c.name === "translation-checker")!.purpose).toBe(
      "Compares a translation with its source.",
    );
    store.close();
  });

  it("keeps its cards when a later read of them fails", async () => {
    let clock = NOW;
    const store = new ThalamusStore(":memory:");
    const t = make({ mode: "shadow" }, { store, now: () => clock });
    await t.rt.start();
    const { cards } = await t.rt.status();
    expect(cards).toBeGreaterThan(0);
    store.activeCards = () => {
      throw new Error("database is locked");
    };
    clock += 11 * 60_000;
    await expect(t.rt.maybeRefreshCards()).rejects.toThrow("database is locked");
    expect((await t.rt.status()).cards).toBe(cards);
  });

  it("does not start twice", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    await t.rt.start();
    expect(t.listeners).toHaveLength(1);
  });

  it("two starts at the same time are one start", async () => {
    const t = make({ mode: "shadow" });
    await Promise.all([t.rt.start(), t.rt.start()]);
    expect((await t.rt.status()).running).toBe(true);
    expect(t.listeners).toHaveLength(1);
    expect(t.logs.filter((l) => l.includes("started ("))).toHaveLength(1);
    // A stop in between is another matter: the start after it is a new one, and it counts.
    t.rt.stop();
    const stopped = t.rt.start();
    t.rt.stop();
    await Promise.all([stopped, t.rt.start()]);
    expect((await t.rt.status()).running).toBe(true);
    expect(t.listeners).toHaveLength(1);
  });

  it("a start that fails halfway takes back what it had registered, and the next one works", async () => {
    const t = make({ mode: "shadow" });
    // The token file is the last step of a start; a folder with its name makes that step fail.
    const endpoint = join(t.dataDir, "endpoint.json");
    mkdirSync(endpoint, { recursive: true });
    await expect(t.rt.start()).rejects.toThrow("EISDIR");
    expect(t.listeners).toHaveLength(0);
    expect(getCallRouter()).toBeUndefined();
    expect(t.rt.shortlist()).toBeUndefined();
    rmSync(endpoint, { recursive: true });
    await t.rt.start();
    expect((await t.rt.status()).running).toBe(true);
    expect(t.listeners).toHaveLength(1);
  });

  it("installs once when two starts overlap", async () => {
    const t = make({ mode: "shadow" });
    await Promise.all([t.rt.start(), t.rt.start()]);
    expect(t.listeners).toHaveLength(1);
    expect(t.logs.filter((l) => l.includes("[thalamus] started"))).toHaveLength(1);
    t.rt.stop();
    expect(t.listeners).toHaveLength(0);
  });

  it("starts after a stop that overtook the first start", async () => {
    const t = make({ mode: "shadow" });
    const first = t.rt.start();
    t.rt.stop();
    await Promise.all([first, t.rt.start()]);
    expect(t.listeners).toHaveLength(1);
    expect((await t.rt.status()).running).toBe(true);
  });

  it("leaves nothing installed when it fails, and starts clean the next time", async () => {
    const t = make({ mode: "shadow", jev: { enabled: true } });
    // The last step of a start writes this file: a folder in its place makes that step fail.
    const endpoint = join(t.dataDir, "endpoint.json");
    mkdirSync(endpoint, { recursive: true });
    await expect(t.rt.start()).rejects.toThrow(/EISDIR/);
    expect(t.listeners).toHaveLength(0);
    expect(getCallRouter()).toBeUndefined();
    expect(getRoutingReadProvider()).toBeUndefined();
    rmSync(endpoint, { recursive: true });
    await t.rt.start();
    expect(t.listeners).toHaveLength(1);
    expect((await t.rt.status()).running).toBe(true);
  });

  it("survives a card seeding that fails", async () => {
    const t = make(
      { mode: "shadow" },
      {
        listing: () => {
          throw new Error("registry not ready");
        },
      },
    );
    await t.rt.start();
    expect((await t.rt.status()).running).toBe(true);
    expect(t.logs.some((l) => l.includes("card seeding failed"))).toBe(true);
  });
});

describe("mode shadow: what the bus does", () => {
  it("routes a call from the embedded runner, records it, and joins the outcome by run and call index", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    getCallRouter()!.observe({
      model: {},
      context: { messages: [{ role: "user", content: "compare my translation" }] },
      meta: {
        runId: "run-1",
        sessionKey: "agent:main:tinker:x",
        provider: "claude-code",
        model: "claude-opus-5",
      },
      callIndex: 0,
    });
    expect(t.rt.feed()).toHaveLength(1);
    expect(t.rt.explain("run-1:0")).toMatchObject({
      runId: "run-1",
      lane: "embedded",
      applied: false,
    });
    t.emit({
      data: { phase: "end", callIndex: 0, input: 5, cacheRead: 0, cacheWrite: 300, output: 40 },
    });
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    expect(store.getOutcome("run-1:0")).toMatchObject({
      actual_model: OPUS,
      cache_write: 300,
      output: 40,
    });
    store.close();
    expect(await t.rt.status()).toMatchObject({
      mode: "shadow",
      running: true,
      counts: { decisions: 1, outcomes: 1 },
    });
  });

  it("a reply read as a refusal marks the run's call as refused in the ledger", async () => {
    const t = make(
      { mode: "shadow", jev: { enabled: true, sendRealSituations: true } },
      { jevOn: () => true },
    );
    await t.rt.start();
    const sessionKey = "agent:main:tinker:x";
    t.emit({ stream: "lifecycle", sessionKey, data: { phase: "start" } } as never);
    getCallRouter()!.observe({
      model: {},
      context: { messages: [{ role: "user", content: "compare my translation" }] },
      meta: { runId: "run-1", sessionKey, provider: "claude-code", model: "claude-opus-5" },
      callIndex: 0,
    });
    t.emit({ data: { phase: "end", callIndex: 0, input: 5, cacheRead: 0, output: 4 } });
    getRoutingReadProvider()!.observe(
      "stop",
      { id: "s1", sessionKey, turnId: "t1", request: "compare it", originKind: "user" } as never,
      [
        {
          id: "v1",
          situationId: "s1",
          questionId: "outcome-state",
          questionVersion: 1,
          type: "choice",
          answer: "refused",
          prob: 0.95,
          probs: { refused: 0.95 },
          confidence: 0.95,
          cacheHit: false,
          latencyMs: 1,
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          ts: 1,
        },
      ],
    );
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    expect(store.getOutcome("run-1:0")).toMatchObject({ outcome: "refused", refused: 1 });
    store.close();
  });

  it("does not record an outcome for a call it made no decision about", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    t.emit({
      runId: "stranger",
      data: { phase: "end", callIndex: 4, input: 1, cacheRead: 0, cacheWrite: 1 },
    });
    expect((await t.rt.status()).counts!.outcomes).toBe(0);
  });

  it("a refusal read before the run ended reaches the routing tutor, and only for that run", async () => {
    const chat = "agent:main:tinker:x";
    const asked: string[] = [];
    let at = NOW;
    const t = make(
      {
        mode: "shadow",
        jev: { enabled: true, sendRealSituations: true },
        tutor: { sampleRate: 1 },
      },
      {
        ask: async () => [],
        now: () => at,
        tutorRun: async (prompt) => {
          asked.push(prompt);
          return '{"verdict":"too-weak","reason":"it declined"}';
        },
      },
    );
    await t.rt.start();
    const turn = (runId: string, ...states: string[]) => {
      at += 60_000;
      getCallRouter()!.observe({
        model: {},
        context: { messages: [{ role: "user", content: "compare my translation" }] },
        meta: { runId, sessionKey: chat, provider: "claude-code", model: "claude-opus-5" },
        callIndex: 0,
      });
      // A Claude Code turn is read at its Stop hook, and only then does its run report the end.
      for (const answer of states) {
        getRoutingReadProvider()!.observe(
          "stop",
          { id: runId, sessionKey: chat, turnId: runId, originKind: "real" },
          [{ questionId: "outcome-state", type: "choice", answer, prob: 0.9 } as never],
        );
      }
      t.emit({ runId, stream: "lifecycle", data: { phase: "end" } });
      at += 60_000;
      t.rt.notePrompt(chat, "and now the next part");
    };
    turn("declined", "refused");
    turn("not-read");
    turn("sent-back-once", "refused", "done");
    await vi.waitFor(() => expect(asked).toHaveLength(3), { timeout: 10_000 });
    expect(asked.map((p) => /"refused": (\w+)/.exec(p)?.[1])).toEqual(["true", "false", "false"]);
  });

  it("a refusal that is read after its run ended is not put on the chat's next run", async () => {
    const chat = "agent:main:tinker:x";
    const asked: string[] = [];
    let at = NOW;
    const t = make(
      {
        mode: "shadow",
        jev: { enabled: true, sendRealSituations: true },
        tutor: { sampleRate: 1 },
      },
      {
        ask: async () => [],
        now: () => at,
        tutorRun: async (prompt) => {
          asked.push(prompt);
          return '{"verdict":"right","reason":"it was fine"}';
        },
      },
    );
    await t.rt.start();
    const begin = (runId: string) =>
      getCallRouter()!.observe({
        model: {},
        context: { messages: [{ role: "user", content: "compare my translation" }] },
        meta: { runId, sessionKey: chat, provider: "openai", model: "gpt-5" },
        callIndex: 0,
      });
    // On the native lane the amygdala asks when the run has ended; the answer takes a second or two.
    const endAndAsk = (runId: string) => {
      t.emit({ runId, stream: "lifecycle", data: { phase: "end" } });
      const view = { id: `stop-${runId}`, sessionKey: chat, turnId: runId, originKind: "real" };
      const reader = getRoutingReadProvider()!;
      expect(reader.questionsFor("stop", view as never)).not.toEqual([]);
      return (answer: string) =>
        reader.observe("stop", view as never, [
          { questionId: "outcome-state", type: "choice", answer, prob: 0.9 } as never,
        ]);
    };

    begin("declined");
    at += 10_000;
    const answerDeclined = endAndAsk("declined");
    // The owner's next message waited in the queue: its run begins at once.
    t.rt.notePrompt(chat, "and now the next part");
    at += 100;
    begin("fine");
    at += 1_500;
    answerDeclined("refused");
    at += 30_000;
    endAndAsk("fine")("done");
    t.rt.notePrompt(chat, "thanks");

    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 10_000 });
    expect(/"refused": (\w+)/.exec(asked[1])?.[1]).toBe("false");
  });

  it("a chat's own recent cards count in its list, however many other chats ran since", async () => {
    const chat = "agent:main:tinker:mine";
    const t = make({ mode: "shadow", jev: { enabled: false } });
    await t.rt.start();
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    const use = (taskId: string, session: string, ts: number, cardId: string) =>
      store.upsertUse({
        taskId,
        ts,
        session,
        source: "tinker",
        private: false,
        shuffled: false,
        shown: [],
        noneFits: 1,
        listShown: false,
        listReason: "not-asked",
        listSource: "local",
        used: [{ cardId, onList: false, via: "skill-tool", how: "unknown" }],
        outcome: "done",
        cardVersions: {},
        questionVersion: 1,
        mode: "shadow",
      });
    use("mine-1", chat, NOW - 3_600_000, "skill:photo-sorter");
    for (let i = 0; i < 120; i++) {
      use(`other-${i}`, `agent:main:tinker:o${i}`, NOW - 1000 + i, "skill:translation-checker");
    }
    store.close();
    const out = await t.rt.shortlist()!.prepare({
      id: "mine-2",
      runId: "mine-2",
      ts: NOW,
      sessionKey: chat,
      text: "compare this translation with its source",
      source: "tinker",
      trigger: "user",
    });
    expect(out.list.entries.map((e) => e.cardId)).toContain("skill:photo-sorter");
  });

  it("a stop still writes down what was waiting to be written, once, also with a start right behind it", async () => {
    const t = make({ mode: "shadow" }, { defer: undefined });
    await t.rt.start();
    getCallRouter()!.observe({
      model: {},
      context: { messages: [{ role: "user", content: "compare my translation" }] },
      meta: {
        runId: "run-1",
        sessionKey: "agent:main:tinker:x",
        provider: "claude-code",
        model: "claude-opus-5",
      },
      callIndex: 0,
    });
    const call = { sessionKey: "agent:main:tinker:x", parentToolUseId: "toolu_1" };
    getWorkerProvider()!.noteSubagentCall!({ ...call, phase: "start", t: NOW, inputTokens: 6 });
    getWorkerProvider()!.noteSubagentCall!({ ...call, phase: "end", t: NOW, outputTokens: 9 });
    t.rt.stop();
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    const written = () => [store.getDecision("run-1:0")?.runId, store.listSubagentCalls()];
    const want = ["run-1", [expect.objectContaining({ input: 6, output: 9 })]];
    expect(written()).toEqual(want);
    await t.rt.start();
    await new Promise((r) => setImmediate(r));
    expect(written()).toEqual(want);
    store.close();
  });

  it("observes tool starts and writes one use row when the run ends", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    const seam = t.rt.shortlist()!;
    await seam.prepare({
      id: "run-1",
      runId: "run-1",
      ts: 1,
      sessionKey: "s",
      text: "compare my translation with the source text",
      source: "tinker",
      trigger: "user",
    });
    t.emit({
      stream: "tool",
      data: { phase: "start", name: "Skill", args: { skill: "translation-checker" } },
    });
    t.emit({ stream: "lifecycle", data: { phase: "end" } });
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    const use = store.getUse("run-1")!;
    expect(use.outcome).toBe("done");
    expect(use.used.map((u) => u.cardId)).toEqual(["skill:translation-checker"]);
    expect(use.used[0].onList).toBe(true);
    store.close();
  });

  it("records a run that ended in error as retried", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    await t.rt.shortlist()!.prepare({
      id: "run-1",
      runId: "run-1",
      ts: 1,
      sessionKey: "s",
      text: "compare my translation with the source",
      source: "tinker",
    });
    t.emit({ stream: "lifecycle", data: { phase: "error" } });
    const store = new ThalamusStore(join(t.dataDir, "thalamus.sqlite"));
    expect(store.getUse("run-1")!.outcome).toBe("retried");
    store.close();
  });

  it("never lets a bad event break the bus", async () => {
    const t = make({ mode: "shadow" });
    await t.rt.start();
    expect(() => {
      t.emit({ data: undefined as never });
      t.emit({ stream: "tool", data: { phase: "start" } });
      t.emit({ stream: "lifecycle", data: {} });
    }).not.toThrow();
  });
});

describe("status", () => {
  it("reports the mode, whether Jev is on and whether a key exists, without exposing the key", async () => {
    process.env.TYPESAFE_API_KEY = "k-secret";
    try {
      const t = make({ mode: "shadow", jev: { enabled: true } });
      await t.rt.start();
      const s = JSON.stringify(await t.rt.status());
      expect((await t.rt.status()).jev).toEqual({
        enabled: true,
        sendRealSituations: false,
        hasKey: true,
      });
      expect(s).not.toContain("k-secret");
    } finally {
      delete process.env.TYPESAFE_API_KEY;
    }
  });
});
