import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeAskResolver,
  parseNamedValues,
  type AskGatewayCall,
  type AskMessage,
} from "./recipe-ask-resolver.js";
import type { RecipeParamSpec } from "./recipe-author.js";
import { createVarStore, mergePrecedence, SECRET_MASK } from "./recipe-var-store.js";

// A scripted chat.history: each poll returns the messages-so-far. We grow the
// transcript between polls to simulate the operator typing over time. The fake
// records every call so we can assert poll counts.
function fakeGateway(script: AskMessage[][]): {
  call: AskGatewayCall;
  historyCalls: number;
} {
  let poll = 0;
  const state = { historyCalls: 0 };
  const call: AskGatewayCall = async <T>(args: { method: string }) => {
    if (args.method !== "chat.history") throw new Error(`unhandled method ${args.method}`);
    state.historyCalls++;
    const idx = Math.min(poll, script.length - 1);
    poll++;
    return { messages: script[idx] ?? [] } as T;
  };
  return {
    call,
    get historyCalls() {
      return state.historyCalls;
    },
  };
}

/** An operator message. The clocks below start at 0, so a time of 0 or later is after the question. */
const said = (content: string, timestamp: number | string): AskMessage => ({
  role: "user",
  content,
  timestamp,
});

// A controllable clock + no-op sleep so the poll loop never waits in real time.
function fakeClock(startMs = 0): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms; // advancing the clock IS the sleep
    },
  };
}

describe("recipe-ask-resolver: parseNamedValues (pure)", () => {
  it("reads one `name: value` line per var", () => {
    const out = parseNamedValues("target: a.com\nBranch = develop\nnoise here", [
      "target",
      "branch",
    ]);
    expect(out).toEqual({ target: "a.com", branch: "develop" });
  });

  it("empty / unmatched reply → {} (keep polling)", () => {
    expect(parseNamedValues("   ", ["a"])).toEqual({});
    expect(parseNamedValues("unrelated: chatter\nhttps://a.example", ["a", "b"])).toEqual({});
  });
});

describe("recipe-ask-resolver: makeAskResolver", () => {
  let baseDir: string;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-resolver-"));
  });
  afterEach(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  // §3.C #8 — happy path: answer parsed + varStore.set(kitRef,name,value,false),
  // then a later mergePrecedence resolves it from the recipe-store tier (asked-once-then-reused).
  it("#8 happy path: parses the answer, persists non-secret, and is reused via mergePrecedence", async () => {
    const varStore = createVarStore(baseDir);
    const kitRef = "globalcaos/funnel";
    const decls: Record<string, RecipeParamSpec> = { target: { type: "string" } };
    const clock = fakeClock();
    const gw = fakeGateway([
      [said("thetinkerzone.com", 0)], // first poll already has the answer
    ]);
    const resolve = makeAskResolver({
      callGateway: gw.call,
      varStore,
      declaredParams: decls,
      pollIntervalMs: 3_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    const out = await resolve({
      sessionKey: "agent:main:main",
      kitRef,
      missingVars: [{ name: "target", prompt: "which target site?" }],
      timeoutMs: 30_000,
    });

    expect(out).toEqual({ target: "thetinkerzone.com" });
    // persisted into the recipe scope, NOT secret
    expect(varStore.read(kitRef, "target")).toBe("thetinkerzone.com");
    expect(varStore.isSecret(kitRef, "target")).toBe(false);

    // asked-once-then-reused: a later resolve finds it via the recipe-store tier.
    const { resolvedParams, provenance } = mergePrecedence(decls, {}, varStore, kitRef, {});
    expect(resolvedParams.target).toBe("thetinkerzone.com");
    expect(provenance.target).toBe("recipe-store");
  });

  it("does not take a message from before the question for its answer", async () => {
    const varStore = createVarStore(baseDir);
    const clock = fakeClock(1_000);
    const before: AskMessage = { role: "user", content: "run the recipe", timestamp: 999 };
    const answer: AskMessage = { role: "user", content: "site.example", timestamp: 4_000 };
    const resolve = makeAskResolver({
      callGateway: fakeGateway([[before], [before, answer]]).call,
      varStore,
      declaredParams: { target: { type: "string" } },
      now: clock.now,
      sleep: clock.sleep,
    });
    const missingVars = [{ name: "target", prompt: "which site?" }];
    const out = await resolve({ sessionKey: "s", kitRef: "o/s", missingVars, timeoutMs: 30_000 });
    expect(out).toEqual({ target: "site.example" });
    expect(varStore.read("o/s", "target")).toBe("site.example");
  });

  // §3.C #9 — timeout: no reply → null.
  it("#9 timeout: no operator reply before the deadline → null (nothing persisted)", async () => {
    const varStore = createVarStore(baseDir);
    const clock = fakeClock();
    const gw = fakeGateway([[], [], []]); // every poll: empty transcript
    const resolve = makeAskResolver({
      callGateway: gw.call,
      varStore,
      declaredParams: { target: { type: "string" } },
      pollIntervalMs: 3_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    const out = await resolve({
      sessionKey: "s",
      kitRef: "o/s",
      missingVars: [{ name: "target", prompt: "?" }],
      timeoutMs: 9_000, // ~3 polls at 3s before the clock crosses the deadline
    });

    expect(out).toBeNull();
    expect(gw.historyCalls).toBeGreaterThan(1); // it actually polled
    expect(varStore.read("o/s", "target")).toBeUndefined(); // nothing written
  });

  // §3.C #10 — secret: value masked in the returned form + NOT persisted until the confirm
  // turn, then persisted with secret=true + isSecret true.
  it("#10 secret: masked in return, not persisted until confirm, then persisted secret=true", async () => {
    const varStore = createVarStore(baseDir);
    const kitRef = "globalcaos/deploy";
    const RAW_SECRET = "sk-live-supersecret-123";
    const decls: Record<string, RecipeParamSpec> = { api_key: { type: "string", secret: true } };
    const clock = fakeClock();
    // poll 1: the secret value is given (must NOT persist yet, must be masked)
    // poll 2: still no confirm → still not persisted
    // poll 3: an explicit confirm turn arrives → now persist secret=true
    const gw = fakeGateway([
      [said(RAW_SECRET, 0)],
      [said(RAW_SECRET, 0)],
      [said(RAW_SECRET, 0), said("yes", 5_000)],
    ]);
    const resolve = makeAskResolver({
      callGateway: gw.call,
      varStore,
      declaredParams: decls,
      pollIntervalMs: 3_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    const out = await resolve({
      sessionKey: "s",
      kitRef,
      missingVars: [{ name: "api_key", prompt: "paste the key" }],
      timeoutMs: 60_000,
    });

    // returned form is MASKED — the raw secret never leaves the resolver
    expect(out).toEqual({ api_key: SECRET_MASK });
    expect(JSON.stringify(out)).not.toContain(RAW_SECRET);
    // persisted only after the confirm turn, and flagged secret
    expect(varStore.read(kitRef, "api_key")).toBe(RAW_SECRET);
    expect(varStore.isSecret(kitRef, "api_key")).toBe(true);
  });

  it("#10b secret without a confirm turn → masked return but NEVER persisted", async () => {
    const varStore = createVarStore(baseDir);
    const kitRef = "o/s";
    const RAW_SECRET = "sk-never-saved";
    const clock = fakeClock();
    const gw = fakeGateway([[said(RAW_SECRET, 0)], [said(RAW_SECRET, 0)], [said(RAW_SECRET, 0)]]); // value given, confirm never arrives
    const resolve = makeAskResolver({
      callGateway: gw.call,
      varStore,
      declaredParams: { api_key: { type: "string", secret: true } },
      pollIntervalMs: 3_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    const out = await resolve({
      sessionKey: "s",
      kitRef,
      missingVars: [{ name: "api_key", prompt: "?" }],
      timeoutMs: 9_000,
    });

    expect(out).toEqual({ api_key: SECRET_MASK }); // masked, since it was answered
    expect(varStore.read(kitRef, "api_key")).toBeUndefined(); // never persisted without confirm
  });

  it("any gateway error → null (never throws into the run)", async () => {
    const varStore = createVarStore(baseDir);
    const clock = fakeClock();
    const call: AskGatewayCall = async () => {
      throw new Error("gateway boom");
    };
    const resolve = makeAskResolver({
      callGateway: call,
      varStore,
      pollIntervalMs: 3_000,
      now: clock.now,
      sleep: clock.sleep,
    });
    await expect(
      resolve({
        sessionKey: "s",
        kitRef: "o/s",
        missingVars: [{ name: "x", prompt: "?" }],
        timeoutMs: 6_000,
      }),
    ).resolves.toBeNull();
  });

  describe("which messages answer the question", () => {
    const RAW = "pw-invented-1";
    const KIT = "globalcaos/deploy";
    const string: RecipeParamSpec = { type: "string", required: true };
    const secret: RecipeParamSpec = { ...string, secret: true };
    const imported = (row: AskMessage): AskMessage => ({
      ...row,
      __openclaw: { importedFrom: "claude-cli" },
    });
    let varStore: ReturnType<typeof createVarStore>;
    beforeEach(() => {
      varStore = createVarStore(baseDir);
    });

    /** Ask for these values at the time 0, look at the chat ten times, and say what came back. */
    const ask = (declaredParams: Record<string, RecipeParamSpec>, ...reads: AskMessage[][]) =>
      makeAskResolver({
        callGateway: fakeGateway(reads).call,
        varStore,
        declaredParams,
        ...fakeClock(),
      })({
        sessionKey: "s",
        kitRef: KIT,
        missingVars: Object.keys(declaredParams).map((name) => ({ name, prompt: "?" })),
        timeoutMs: 30_000,
      });

    it("leaves out what was said before the question", async () => {
      const before = [said("ok", -9_000), said("run the db recipe", -8_000)];
      const out = await ask({ username: string, password: secret }, before, [
        ...before,
        said("username: ana", 1_000),
      ]);
      expect(out).toEqual({ username: "ana" });
      expect(varStore.readScope(KIT)).toEqual({ username: "ana" });
    });

    it("reads a time in either form the chat keeps", async () => {
      const iso = (ms: number) => new Date(ms).toISOString();
      expect(await ask({ site: string }, [said("old.example", iso(-1))])).toBeNull();
      expect(await ask({ site: string }, [said("new.example", iso(1))])).toEqual({
        site: "new.example",
      });
    });

    it("takes a message without a time only when it came after the first look", async () => {
      const untimed = (content: string): AskMessage => ({ role: "user", content });
      expect(
        await ask(
          { site: string },
          [untimed("old.example")],
          [untimed("old.example"), untimed("new.example")],
        ),
      ).toEqual({ site: "new.example" });
    });

    it.each([
      ["from before the question", said("yes", -1_000)],
      ["from before the value", said("ok", 1_000)],
    ])("does not let a yes %s confirm a secret", async (_when, yes) => {
      const out = await ask({ password: secret }, [yes, said(RAW, 2_000)]);
      expect(out).toEqual({ password: SECRET_MASK });
      expect(varStore.read(KIT, "password")).toBeUndefined();
    });

    it("confirms the value that was given last", async () => {
      await ask({ password: secret }, [
        said("pw-with-a-typo", 1_000),
        said(RAW, 2_000),
        said("Yes. Save it.", 3_000),
      ]);
      expect(varStore.read(KIT, "password")).toBe(RAW);
    });

    it("forgets a secret that is taken back", async () => {
      const out = await ask({ password: secret }, [
        said(RAW, 1_000),
        said("no, not that one", 2_000),
        said("ok", 3_000),
      ]);
      expect(out).toBeNull();
      expect(varStore.read(KIT, "password")).toBeUndefined();
    });

    it("counts a message once although the chat shows an imported copy of it later", async () => {
      const chat = [said("one moment", 1_000), said("city: Lisbon", 2_000)];
      const out = await ask({ city: string, country: string }, chat, [
        ...chat,
        imported(said("one  moment\n", 2_500)),
      ]);
      expect(out).toEqual({ city: "Lisbon" });
    });

    it("counts a message once although its imported copy comes first", async () => {
      const copies = [imported(said("one moment", 1_000)), imported(said("city: Lisbon", 2_000))];
      const out = await ask({ city: string, country: string }, copies, [
        copies[0],
        copies[1],
        said("one moment", 2_500),
      ]);
      expect(out).toEqual({ city: "Lisbon" });
    });

    it.each([
      [{ type: "boolean" }, "Yes", "Yes"],
      [{ type: "boolean" }, "no.", "no"],
      [{ type: "enum", enum: ["yes", "later"] }, "yes", "yes"],
      [{ type: "string" }, "Save the date", "Save the date"],
    ] satisfies Array<[RecipeParamSpec, string, string]>)(
      "takes a word of consent as the value where it is one: %j %s",
      async (spec, reply, value) => {
        expect(await ask({ it: spec }, [said(reply, 1_000)])).toEqual({ it: value });
      },
    );

    it.each([
      [{ type: "string" }, "ok"],
      [{ type: "number" }, "Sure!"],
      [{ type: "boolean" }, "ok"],
      [{ type: "enum", enum: ["tea", "wine"] }, "yes"],
      [{ type: "string", secret: true }, "ok, one moment"],
    ] satisfies Array<[RecipeParamSpec, string]>)(
      "does not take a word of consent to the question as the value: %j %s",
      async (spec, reply) => {
        expect(await ask({ it: spec }, [said(reply, 1_000)])).toBeNull();
      },
    );

    it("reads a name in front of the value also when only one is asked for", async () => {
      expect(await ask({ site: string }, [said("Site: www.example.org", 1_000)])).toEqual({
        site: "www.example.org",
      });
    });

    it("takes the words of the person, without what the gateway puts around them", async () => {
      const row = (content: unknown): AskMessage => ({ role: "user", content, timestamp: 1_000 });
      const out = await ask({ site: string }, [
        row([{ type: "tool_result", content: [{ type: "text", text: "tool.example" }] }]),
        row("<task-notification>worker.example</task-notification>"),
        row("[Fri 2026-12-18 20:56 GMT+1] www.example.org"),
      ]);
      expect(out).toEqual({ site: "www.example.org" });
    });

    it("reads each message of a prompt that collects several", async () => {
      const collected = [
        "[Queued messages while agent was busy]",
        `---\nQueued #1 (from Somebody)\n[Fri 2026-12-18 20:56 GMT+1] ${RAW}`,
        "---\nQueued #2 (from Somebody)\nyes",
      ].join("\n\n");
      const out = await ask({ password: secret }, [said(collected, 1_000)]);
      expect(out).toEqual({ password: SECRET_MASK });
      expect(varStore.read(KIT, "password")).toBe(RAW);
    });
  });
});

describe("recipe-ask-resolver: which turns count", () => {
  const ASKED_AT = 1_000_000;
  const KIT = "globalcaos/deploy";
  const said = (content: string, timestamp?: number): AskMessage => ({
    role: "user",
    content,
    ...(timestamp === undefined ? {} : { timestamp }),
  });
  let baseDir: string;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-turns-"));
  });
  afterEach(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  /** Ask for `decls` and answer with one transcript per poll; the last one repeats until the deadline. */
  function ask(decls: Record<string, RecipeParamSpec>, polls: AskMessage[][]) {
    const varStore = createVarStore(baseDir);
    const clock = fakeClock(ASKED_AT);
    const resolve = makeAskResolver({
      callGateway: fakeGateway(polls).call,
      varStore,
      declaredParams: decls,
      now: clock.now,
      sleep: clock.sleep,
    });
    const ev = {
      sessionKey: "s",
      kitRef: KIT,
      missingVars: Object.keys(decls).map((name) => ({ name, prompt: "?" })),
      timeoutMs: 15_000,
    };
    return {
      varStore,
      answers: () => resolve(ev),
    };
  }
  const SECRET = { api_key: { type: "string", secret: true } } as const;
  const TWO = { target: { type: "string" }, branch: { type: "string" } } as const;

  it.each([
    ["from before the ask", [said("yes", ASKED_AT - 500), said("key-1", ASKED_AT + 500)]],
    ["written before the secret", [said("ok", ASKED_AT + 100), said("key-1", ASKED_AT + 500)]],
  ])("a yes %s does not confirm the secret", async (_what, transcript) => {
    const { varStore, answers } = ask(SECRET, [transcript]);
    expect(await answers()).toEqual({ api_key: SECRET_MASK });
    expect(varStore.read(KIT, "api_key")).toBeUndefined();
  });

  it("a yes after the secret does, also when the secret's turn has left the window", async () => {
    const { varStore, answers } = ask(SECRET, [
      [said("key-1", ASKED_AT + 500)],
      [
        { role: "assistant", content: "Save it?", timestamp: ASKED_AT + 600 },
        said("yes", ASKED_AT + 900),
      ],
    ]);
    expect(await answers()).toEqual({ api_key: SECRET_MASK });
    expect(varStore.read(KIT, "api_key")).toBe("key-1");
  });

  it("the message that started the run is not the value", async () => {
    const start = said("run the deploy recipe", ASKED_AT - 2_000);
    const { varStore, answers } = ask({ target: { type: "string" } }, [
      [start],
      [start, said("shop.example", ASKED_AT + 4_000)],
    ]);
    expect(await answers()).toEqual({ target: "shop.example" });
    expect(varStore.read(KIT, "target")).toBe("shop.example");
  });

  it.each([
    [
      "one poll each",
      [
        [said("target: a.example", ASKED_AT + 1)],
        [said("target: a.example", ASKED_AT + 1), said("Branch: develop", ASKED_AT + 2)],
      ],
    ],
    ["one poll", [[said("target: a.example", ASKED_AT), said("branch = develop", ASKED_AT)]]],
    [
      "the last one bare",
      [
        [
          said("one moment", ASKED_AT + 1),
          said("target: a.example", ASKED_AT + 2),
          said("develop", ASKED_AT + 3),
        ],
      ],
    ],
  ])("two values in separate replies, %s, are saved without their names", async (_what, polls) => {
    const { varStore, answers } = ask(TWO, polls);
    expect(await answers()).toEqual({ target: "a.example", branch: "develop" });
    expect(varStore.readScope(KIT)).toEqual({ target: "a.example", branch: "develop" });
  });
});
