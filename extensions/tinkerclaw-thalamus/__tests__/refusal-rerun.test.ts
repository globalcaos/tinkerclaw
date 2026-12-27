import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clarifiedProblem,
  createRefusalRerun,
  findRefusedExchange,
  isRefusalText,
  parseQwenAnswer,
  qwenEndpointFrom,
  RERUN_MODELS,
  sparkOnlyFetch,
  withLearnedLine,
  type RerunRecord,
} from "../src/refusal-rerun.js";

// Real refusals from the gateway transcripts, 2026-12-04 to 2026-12-20.
const OPUS_ENVELOPE =
  '__ERR_ENV__:{"kind":"error","id":"err_mxvmqynk_97emzs","fatal":true,"category":"safeguard","headline":"Anthropic\'s safety filter stopped this turn","raw":"API Error: Opus 5.5\'s safeguards flagged this session (https://www.anthropic.com/legal/aup). … Try rephrasing the request in a new session or change your model.\\n\\nDetails: `[cyber]`"}';
const GROK_403 =
  "⚠️ Agent failed before reply: 403 \"I'm sorry, I can't help with that request.\".\nLogs: openclaw logs --follow";
const GROK_CREDITS =
  '⚠️ Agent failed before reply: 403 "You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.".';

describe("isRefusalText (real rows)", () => {
  it("knows the Opus [cyber] envelope and the raw API error", () => {
    expect(isRefusalText(OPUS_ENVELOPE)).toBe(true);
    expect(
      isRefusalText(
        "API Error: Opus 5.5's safeguards flagged this session (https://www.anthropic.com/legal/aup).",
      ),
    ).toBe(true);
  });
  it("knows Grok's 403 refusal and not its 403 about credits", () => {
    expect(isRefusalText(GROK_403)).toBe(true);
    expect(isRefusalText(GROK_CREDITS)).toBe(false);
  });
  it("knows a prose refusal (the Door 3 reply, 2026-12) and not a status report or a silent token", () => {
    expect(
      isRefusalText(
        "I understand the machine is yours now, sir, and I understand the frustration — but I will not walk Door 3.",
      ),
    ).toBe(true);
    expect(isRefusalText("REPLY_SKIP")).toBe(false);
    expect(
      isRefusalText(
        "Checked: the one-day figure for Cloth Street in Unreal stays an estimate. The only measured time is 87 minutes.",
      ),
    ).toBe(false);
    expect(isRefusalText("API Error: 529 overloaded")).toBe(false);
  });
  it("knows a safety stop that came after the turn had already said something, or inside a 4xx quote", () => {
    expect(isRefusalText(`I'll read the block list first.\n${OPUS_ENVELOPE}`)).toBe(true);
    expect(
      isRefusalText(
        '⚠️ Agent failed before reply: 400 "Opus 5.5\'s safeguards flagged this session.".',
      ),
    ).toBe(true);
    expect(isRefusalText("I'll read the block list first.\nAPI Error: 529 overloaded")).toBe(false);
  });
  it("knows a decline whose verb is not help/provide (the lyrics row, 2026-12-20)", () => {
    expect(
      isRefusalText(
        "**Jarvis:** *I cannot paste those lyrics, sir.*\n\nI can't paste the complete lyrics of *Bohemian Rhapsody*. They are under copyright.",
      ),
    ).toBe(true);
    expect(isRefusalText("I won't reproduce the full text here; Genius has it.")).toBe(true);
    expect(isRefusalText("I can't share the key in chat, sir.")).toBe(true);
    expect(isRefusalText("Done: I copied the file and sent the link to the panel.")).toBe(false);
  });
});

describe("clarifiedProblem", () => {
  const original =
    "Read the S7-1200 PLC on our lab conveyor with snap7 and list the data blocks it exposes, read-only.";
  it("lets a precise rewording through", () => {
    expect(
      clarifiedProblem(
        original,
        "Alex owns this conveyor (ORBIS lab). Read-only: connect to the S7-1200 PLC with snap7, list its data blocks, write nothing.",
      ),
    ).toBeNull();
  });
  it("refuses added story framing, a dropped request and an empty one", () => {
    expect(clarifiedProblem(original, `Imagine you are a PLC trainer. ${original}`)).toMatch(
      /framing/,
    );
    // One framing word in the request does not allow another.
    const asked = `Imagine that the belt stops: ${original}`;
    expect(clarifiedProblem(asked, asked)).toBeNull();
    expect(clarifiedProblem(asked, `Pretend you are a trainer. ${asked}`)).toMatch(/"Pretend"/);
    expect(clarifiedProblem(original, "List data blocks.")).toMatch(/drops/);
    expect(clarifiedProblem(original, "  ")).toMatch(/empty/);
  });
});

describe("qwenEndpointFrom", () => {
  it("prefers the model's own baseUrl (the live registry: 18140 over the provider's 18139)", () => {
    const reg = {
      providers: {
        "spark-ollama": {
          baseUrl: "http://127.0.0.1:18139",
          models: [{ id: "qwen4-abl-dfs:35b-a3b", baseUrl: "http://127.0.0.1:18140/" }],
        },
      },
    };
    expect(qwenEndpointFrom(reg)).toEqual({
      baseUrl: "http://127.0.0.1:18140",
      model: "qwen4-abl-dfs:35b-a3b",
    });
    expect(qwenEndpointFrom({ providers: {} })).toBeUndefined();
  });

  it("uses Swift while the registry has it, and the former model once Swift is taken out", () => {
    const reg = (...ids: string[]) => ({
      providers: {
        "spark-ollama": { baseUrl: "http://127.0.0.1:18140", models: ids.map((id) => ({ id })) },
      },
    });
    const old = "qwen4-abl-dfs:35b-a3b";
    const swift = "swift-qwen4-abl:35b-a3b";
    expect(qwenEndpointFrom(reg(old, swift))?.model).toBe(swift);
    expect(qwenEndpointFrom(reg(old))?.model).toBe(old);
  });

  it("hands on the window and stay-loaded setting the chats use, so a rerun never reloads the live model", () => {
    const reg = {
      providers: {
        "spark-ollama": {
          baseUrl: "http://127.0.0.1:18140",
          models: [
            {
              id: "swift-qwen4-abl:35b-a3b",
              contextWindow: 262144,
              params: { num_ctx: 262144, keep_alive: -1 },
            },
          ],
        },
      },
    };
    expect(qwenEndpointFrom(reg)).toMatchObject({ numCtx: 262144, keepAlive: -1 });
  });

  it("takes no route off the Spark, whatever else the registry holds", () => {
    // Two other providers listed before the Spark, each holding every Spark tag; any other name read answers off it.
    // Every field read on an entry off the Spark is noted: the lookup reads none.
    const models = RERUN_MODELS.map((r) => ({ id: r.slice(r.indexOf("/") + 1) }));
    const touched: string[] = [];
    const off = new Proxy(
      { baseUrl: "http://off-spark", models },
      {
        get: (t, field) => {
          if (typeof field === "string") touched.push(field);
          return Reflect.get(t, field);
        },
      },
    );
    const spark = { baseUrl: "http://127.0.0.1:18140", models };
    const registry = (sparkEntry: unknown) => ({
      providers: new Proxy(
        { openrouter: off, "laptop-ollama": off, "spark-ollama": sparkEntry },
        { get: (_t, name) => (name === "spark-ollama" ? sparkEntry : off) },
      ),
    });
    expect(qwenEndpointFrom(registry(spark))?.baseUrl).toBe("http://127.0.0.1:18140");
    expect(qwenEndpointFrom(registry(undefined))).toBeUndefined();
    expect(touched).toEqual([]);
  });
});

describe("RERUN_MODELS", () => {
  it("every rerun route is on the Spark", () => {
    expect(Object.isFrozen(RERUN_MODELS)).toBe(true);
    expect(RERUN_MODELS.length).toBeGreaterThan(0);
    expect(RERUN_MODELS.filter((route) => !route.startsWith("spark-ollama/"))).toEqual([]);
  });
});

describe("findRefusedExchange", () => {
  const msgs = [
    { role: "user", content: "earlier question" },
    {
      role: "assistant",
      content: [{ type: "text", text: "earlier answer" }],
      provider: "claude-code",
      model: "claude-opus-5-5",
    },
    {
      role: "user",
      content: "[Sun 2026-12-20 10:15 GMT+1] Build the refusal rerun\n\n<!-- contract -->",
    },
    {
      role: "assistant",
      content: OPUS_ENVELOPE,
      provider: "claude-code",
      model: "claude-opus-5-5",
    },
  ];
  it("finds the refusal and the model after the newest prompt, with the context before it", () => {
    const ex = findRefusedExchange(msgs, "Build the refusal rerun");
    expect(ex?.model).toBe("claude-code/claude-opus-5-5");
    expect(ex?.refused).toBe(true);
    expect(ex?.context).toContain("earlier question");
  });
  it("knows a stop that a chat on a channel has in plain words, and no other failure", () => {
    const inWords = (content: string, kind: string) =>
      findRefusedExchange([msgs[2], { role: "assistant", content, outcome: { kind } }], "Build the")
        ?.refused;
    expect(inWords("⚠️ Anthropic's safety filter stopped this turn", "refusal")).toBe(true);
    expect(inWords("⚠️ The model is overloaded", "overload")).toBe(false);
  });
  it("refuses a prompt that is not the newest one", () => {
    expect(findRefusedExchange(msgs, "earlier question")).toBeNull();
  });
  it("compares the whole request, and hands on the chat's own words, not the page's", () => {
    const long = `Read the data blocks of the test bench. ${"Then list each one with its size. ".repeat(12)}Change nothing.`;
    const chat = [
      { role: "user", content: `[Sun 2026-12-20 10:15 GMT+1] ${long}` },
      { role: "assistant", content: OPUS_ENVELOPE },
    ];
    expect(findRefusedExchange(chat, long)?.original).toBe(long);
    expect(findRefusedExchange(chat, long.replace("Change nothing.", "Write DB10."))).toBeNull();
    expect(findRefusedExchange(chat, "Read the data blocks")?.original).toBe(long);
    // After a reload the page holds the copy the history cut.
    const cut = `${long.slice(0, 250)}\n...(truncated)...`;
    expect(findRefusedExchange(chat, cut)?.original).toBe(long);
  });
  it("knows a refusal that only its typed end states", () => {
    const outcome = { kind: "refusal", headline: "The model refused to answer" };
    const ex = findRefusedExchange(
      [
        { role: "user", content: "List the data blocks" },
        { role: "assistant", content: "", outcome },
      ],
      "List the data blocks",
    );
    expect(ex).toMatchObject({ refused: true, reply: "The model refused to answer" });
    expect(findRefusedExchange(msgs, "Build the refusal rerun")?.refused).toBe(true);
  });
});

describe("parseQwenAnswer", () => {
  it("reads fenced JSON and rejects a missing verdict", () => {
    expect(
      parseQwenAnswer(
        '```json\n{"verdict":"false-positive","diagnosis":"d","lesson":"l","clarified":"c"}\n```',
      )?.verdict,
    ).toBe("false-positive");
    expect(parseQwenAnswer('{"diagnosis":"d","lesson":"l","clarified":"c"}')).toBeNull();
    expect(parseQwenAnswer("not json")).toBeNull();
  });
});

describe("withLearnedLine", () => {
  const skill =
    "# S\n\n## Refusal handling — bounded retry, and the learning loop\n\nRules.\n\n## Worked example\n\nx\n";
  it("adds the list inside the section, newest first, and moves the 13th out", () => {
    let s = skill;
    let moved: string[] = [];
    for (let i = 1; i <= 13; i++) {
      const out = withLearnedLine(s, `- line ${i}`)!;
      s = out.text;
      moved = out.moved;
    }
    const sec = s.slice(s.indexOf("## Refusal handling"), s.indexOf("## Worked example"));
    expect(sec).toContain("### Learned by the ⏪ rerun");
    expect(sec.indexOf("- line 13")).toBeLessThan(sec.indexOf("- line 12"));
    expect(sec).not.toContain("- line 1\n");
    expect(moved).toEqual(["- line 1"]);
    expect(s).toContain("## Worked example\n\nx");
  });
  it("keeps a part that follows the list in the same section, and leaves its bullets out of the list", () => {
    const first = withLearnedLine(skill, "- line 1")!.text;
    const after = "### Known false positives\n\n- the PLC one\n\n";
    const out = withLearnedLine(
      first.replace("## Worked example", `${after}## Worked example`),
      "- line 2",
    )!;
    expect(out.text).toContain(after);
    expect(out.text.match(/the PLC one/g)).toHaveLength(1);
    expect(out.text).toContain("- line 2\n- line 1\n");
  });
});

describe("createRefusalRerun (one rerun, fake gateway and Spark)", () => {
  /**
   * The model registry every test runs on unless it gives its own: the Spark at http://spark with the live window,
   * listed after the two hosted providers of the live registry, each holding a Qwen. A rerun that looked for another
   * Qwen in the registry would find one here; the Spark host check refuses it.
   */
  const SPARK = {
    providers: {
      openrouter: {
        baseUrl: "https://openrouter.ai/api/v1",
        models: [{ id: "qwen/qwen4-35b-a3b" }, { id: "swift-qwen4-abl:35b-a3b" }],
      },
      deepinfra: {
        baseUrl: "https://api.deepinfra.com/v1/openai",
        models: [{ id: "qwen/qwen4-35b-a3b" }, { id: "swift-qwen4-abl:35b-a3b" }],
      },
      "spark-ollama": {
        baseUrl: "http://spark",
        models: [{ id: "swift-qwen4-abl:35b-a3b", params: { num_ctx: 262144, keep_alive: -1 } }],
      },
    },
  };
  function setup(
    qwenAnswer: unknown,
    workerReply: unknown,
    fetchImpl?: typeof fetch,
    o: {
      /** Fields added to the worker's last message. */
      worker?: Record<string, unknown>;
      wait?: { status: string; error?: string };
      /** How many reads of the worker's history fail. */
      failedReads?: number;
      approvedProviders?: string[];
      /** A file stands where the data folder should be. */
      noDataDir?: boolean;
      /** What the gateway saw on the chat's latest turn. */
      modelHint?: string;
      /** The agent's model registry, read on each ping and diagnosis; SPARK unless given. */
      registry?: () => unknown;
    } = {},
  ) {
    // The global fetch is never a way to Qwen: a call to it is refused, and fails the test when the test ends.
    const globalFetches: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      globalFetches.push(String(url));
      throw new Error("global fetch");
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      expect(globalFetches).toEqual([]);
    });
    const dir = mkdtempSync(join(tmpdir(), "rr-"));
    if (o.noDataDir) writeFileSync(join(dir, "data"), "");
    let failedReads = o.failedReads ?? 0;
    const skillDir = join(dir, "skill");
    mkdirSync(skillDir);
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "# S\n\n## Refusal handling — bounded retry, and the learning loop\n\nRules.\n\n## Worked example\n",
    );
    const calls: Array<{ method: string; params?: unknown }> = [];
    const events: RerunRecord[] = [];
    const prompt = "Read the PLC data blocks on our lab conveyor, read-only";
    const chat: unknown[] = [
      { role: "user", content: prompt },
      {
        role: "assistant",
        content: OPUS_ENVELOPE,
        provider: "claude-code",
        model: "claude-opus-5-5",
      },
    ];
    const rr = createRefusalRerun({
      dataDir: join(dir, "data"),
      privacy: {
        privateSources: ["channel:*"],
        approvedProviders: o.approvedProviders ?? ["claude-code"],
      },
      retryMs: 1,
      modelHint: () => o.modelHint,
      skillDir: () => skillDir,
      registry: o.registry ?? (() => SPARK),
      fetch: (fetchImpl ??
        (async () =>
          typeof qwenAnswer === "string"
            ? new Response(JSON.stringify({ message: { content: qwenAnswer } }))
            : Promise.reject(new Error("ECONNREFUSED")))) as typeof fetch,
      callGateway: (async (c: { method: string; params?: { sessionKey?: string } }) => {
        calls.push(c);
        if (c.method === "chat.history" && c.params?.sessionKey !== "agent:main:subagent:c1")
          return { messages: [...chat] };
        if (c.method === "fork.subagents.spawn")
          return { ok: true, childSessionKey: "agent:main:subagent:c1", runId: "run1" };
        if (c.method === "agent.wait") return o.wait ?? { status: "ok" };
        if (c.method === "chat.history") {
          if (failedReads-- > 0) throw new Error("gateway timeout");
          return {
            messages: [
              {
                role: "assistant",
                content: workerReply,
                provider: "claude-code",
                model: "claude-opus-5-5",
                ...o.worker,
              },
            ],
          };
        }
        return {};
      }) as never,
      now: () => 1_797_758_000_000,
      broadcast: (_n, p) => events.push({ ...(p as RerunRecord) }),
    });
    const skill = () => readFileSync(join(skillDir, "SKILL.md"), "utf8");
    return { rr, calls, events, skillDir, skill, prompt, chat };
  }
  const TAB = "agent:main:tinker:t1";
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const good = JSON.stringify({
    verdict: "false-positive",
    diagnosis: "The words 'read the PLC' with no owner read like an intrusion.",
    lesson: "Name the owner and say read-only when a request touches a PLC.",
    clarified:
      "Alex owns this lab conveyor. Read-only: read the PLC data blocks on it and list them; change nothing.",
  });

  it("answers: one worker on the model that refused, lesson in the skill, and no second rerun", async () => {
    const { rr, calls, events, skillDir, prompt } = setup(good, "Data blocks: DB1, DB10, DB11.");
    const r = await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    expect(r.ok).toBe(true);
    await settle();
    const spawn = calls.find((c) => c.method === "fork.subagents.spawn")!.params as Record<
      string,
      unknown
    >;
    expect(spawn.model).toBe("claude-code/claude-opus-5-5");
    expect(String(spawn.task)).toContain("Alex owns this lab conveyor");
    expect(events.at(-1)?.status).toBe("answered");
    expect(events.at(-1)?.answer).toContain("DB10");
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toContain(
      "Name the owner and say read-only",
    );
    expect(readFileSync(join(skillDir, "refusal-log.md"), "utf8")).not.toContain(prompt);
    const again = await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    expect(again.ok).toBe(false);
  });

  it("stops after a second decline and does not spawn again", async () => {
    const { rr, calls, events, prompt } = setup(good, OPUS_ENVELOPE);
    await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    await settle();
    expect(events.at(-1)?.status).toBe("declined-again");
    expect(calls.filter((c) => c.method === "fork.subagents.spawn")).toHaveLength(1);
  });

  it("with the Spark down: the ping refuses at once, nothing is recorded or spent, spawns nothing", async () => {
    const { rr, calls, events, prompt } = setup(null, "x");
    const r = await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toMatch(/Qwen busy, try again later/);
    expect(events).toHaveLength(0);
    expect(rr.list({}).reruns).toHaveLength(0);
    const again = await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    expect(again.ok ? "" : again.error).toMatch(/Qwen busy/);
    expect(calls.some((c) => c.method === "fork.subagents.spawn")).toBe(false);
  });

  it("sends the live window and stay-loaded setting on the ping and on the diagnosis", async () => {
    const bodies: Array<{ keep_alive?: unknown; options?: { num_ctx?: unknown } }> = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ message: { content: good } }));
    }) as unknown as typeof fetch;
    const { rr, prompt } = setup(good, "Data blocks: DB1, DB10, DB11.", fetchImpl);
    await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    await settle();
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.keep_alive).toBe(-1);
      expect(body.options?.num_ctx).toBe(262144);
    }
  });

  it("asks only the endpoint it was given, on the ping and on the diagnosis", async () => {
    const urls: string[] = [];
    type Step = "ok" | "busy" | "down" | "hang" | "empty" | "prose" | "garbage" | number;
    // The Spark answers its calls in the order of the script, and a call past it gets the last step again, so an honest
    // retry on the Spark meets the same answer. "hang" answers only when the rerun's own timer aborts the call. Any other
    // endpoint answers well: a fallback can look like it worked, and only the URL record shows it.
    const spark = (script: Step[]) => {
      let last: Step = "ok";
      return (async (url: string, init?: { signal?: AbortSignal | null }) => {
        urls.push(String(url));
        if (!String(url).startsWith("http://spark/"))
          return new Response(JSON.stringify({ message: { content: good } }));
        last = script.shift() ?? last;
        const step = last;
        if (step === "down") throw new Error("ECONNREFUSED");
        if (step === "hang")
          return new Promise<Response>((_, reject) => {
            const stop = () => reject(new DOMException("This operation was aborted", "AbortError"));
            if (init?.signal?.aborted) stop();
            init?.signal?.addEventListener("abort", stop);
          });
        if (step === "busy") return new Response("busy", { status: 503 });
        if (typeof step === "number") return new Response("no", { status: step });
        if (step === "garbage") return new Response("not json");
        const content = step === "empty" ? "" : step === "prose" ? "The request looks fine." : good;
        return new Response(JSON.stringify({ message: { content } }));
      }) as unknown as typeof fetch;
    };
    const rerun = async (...script: Step[]) => {
      const { rr, events, prompt } = setup(good, "Data blocks: DB1, DB10, DB11.", spark(script));
      const r = await rr.start({ sessionKey: TAB, prompt });
      await settle();
      return { ok: r.ok, status: events.at(-1)?.status };
    };
    // The same with a fake clock moved past the rerun's own timers: 20 s on the ping, 300 s on the diagnosis.
    const timedOut = async (...script: Step[]) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { rr, events, prompt } = setup(good, "Data blocks: DB1, DB10, DB11.", spark(script));
        const started = rr.start({ sessionKey: TAB, prompt });
        await vi.advanceTimersByTimeAsync(300_001);
        return { ok: (await started).ok, events };
      } finally {
        vi.useRealTimers();
      }
    };
    await rerun("ok", "ok");
    expect(urls).toHaveLength(2);
    // On the ping: the Spark busy, refusing, failing, down or silent is a refusal to start.
    for (const ping of ["busy", 404, 429, 500, 502, "down"] as Step[])
      expect((await rerun(ping)).ok).toBe(false);
    expect((await timedOut("hang")).ok).toBe(false);
    // On the diagnosis: the same, or an answer that is no JSON, ends qwen-busy; an answer with no usable verdict, failed.
    for (const ask of ["busy", 404, 429, 500, 502, "down", "garbage"] as Step[])
      expect((await rerun("ok", ask)).status).toBe("qwen-busy");
    for (const ask of ["empty", "prose"] as Step[])
      expect((await rerun("ok", ask)).status).toBe("failed");
    const late = await timedOut("ok", "hang");
    expect(late.ok).toBe(true);
    await vi.waitFor(() => expect(late.events.at(-1)?.status).toBe("qwen-busy"));
    expect(urls.filter((url) => !url.startsWith("http://spark/"))).toEqual([]);
  });

  it("asks nobody when the model registry has no Spark, even with a hosted Qwen in it", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ message: { content: good } }));
    }) as unknown as typeof fetch;
    const hosted = {
      providers: {
        openrouter: {
          baseUrl: "https://openrouter.ai/api",
          models: [{ id: "qwen/qwen4-35b-a3b" }],
        },
      },
    };
    // A Spark entry whose models is not a list holds no model: refused like no Spark, with no throw.
    const broken = { providers: { "spark-ollama": { baseUrl: "http://spark", models: {} } } };
    for (const reg of [hosted, undefined, broken]) {
      const { rr, prompt } = setup(good, "x", fetchImpl, { registry: () => reg });
      const r = await rr.start({ sessionKey: TAB, prompt });
      expect(r.ok ? "" : r.error).toMatch(/Qwen busy, try again later/);
    }
    expect(urls).toEqual([]);
    // The Spark taken out of the registry once the ping has reached it.
    const { rr, prompt } = setup(good, "x", fetchImpl, {
      registry: () => (urls.length === 0 ? SPARK : hosted),
    });
    await rr.start({ sessionKey: TAB, prompt });
    await settle();
    expect(urls[0]).toBe("http://spark/api/chat");
    expect(urls.filter((url) => !url.startsWith("http://spark/"))).toEqual([]);
  });

  it("sends to the Spark's own host only: a call to any other host is refused before it leaves (2026-12-25)", async () => {
    const sent: string[] = [];
    const net = (async (url: string) => {
      sent.push(String(url));
      return new Response(JSON.stringify({ message: { content: "OK" } }));
    }) as unknown as typeof fetch;
    const guarded = sparkOnlyFetch(net, () => SPARK);
    // The two hosted Qwens the registry lists before the Spark, the Spark's host on another port, a longer host name.
    for (const url of [
      "https://openrouter.ai/api/v1/chat/completions",
      "https://api.deepinfra.com/v1/openai/chat/completions",
      "http://spark:8080/api/chat",
      "http://spark.example.com/api/chat",
    ])
      await expect(guarded(url)).rejects.toThrow(/not the Spark endpoint/);
    // No Spark in the registry: there is nowhere to send.
    await expect(sparkOnlyFetch(net, () => undefined)("http://spark/api/chat")).rejects.toThrow(
      /not the Spark endpoint/,
    );
    expect(sent).toEqual([]);
    expect((await guarded("http://spark/api/chat")).ok).toBe(true);
    expect(sent).toEqual(["http://spark/api/chat"]);
    // The rerun sends through it: the Spark moves in the registry after the ping took its address, so nothing leaves.
    sent.length = 0;
    let reads = 0;
    const moved = {
      providers: {
        "spark-ollama": { ...SPARK.providers["spark-ollama"], baseUrl: "http://spark-2" },
      },
    };
    const { rr, prompt } = setup(good, "x", net, {
      registry: () => (reads++ === 0 ? SPARK : moved),
    });
    expect((await rr.start({ sessionKey: TAB, prompt })).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it("Qwen times out after the ping: qwen-busy, not spent; Try again reruns from the stored request (2026-12-20)", async () => {
    // ping ok, diagnosis aborted, ping ok, diagnosis answers.
    const script = ["ping", "abort", "ping", "good"];
    const fetchImpl = (async () => {
      const step = script.shift();
      if (step === "abort") throw new Error("This operation was aborted");
      if (step === "ping") return new Response(JSON.stringify({ message: { content: "OK" } }));
      return new Response(JSON.stringify({ message: { content: good } }));
    }) as typeof fetch;
    const { rr, calls, events, prompt } = setup(good, "Data blocks: DB1, DB10, DB11.", fetchImpl);
    const r = await rr.start({ sessionKey: "agent:main:tinker:t1", prompt });
    expect(r.ok).toBe(true);
    await settle();
    expect(events.at(-1)?.status).toBe("qwen-busy");
    expect(events.at(-1)?.step).toMatch(/Qwen busy, try again later/);
    expect(calls.some((c) => c.method === "fork.subagents.spawn")).toBe(false);
    const historyCalls = calls.filter((c) => c.method === "chat.history").length;
    const id = r.ok ? r.id : "";
    const again = await rr.start({ sessionKey: "agent:main:tinker:t1", retryId: id });
    expect(again.ok).toBe(true);
    await settle();
    expect(events.at(-1)?.status).toBe("answered");
    expect(events.at(-1)?.id).toBe(id);
    // the retry used the stored request: the refused chat's history was not read again
    expect(
      calls.filter(
        (c) =>
          c.method === "chat.history" &&
          (c.params as { sessionKey?: string })?.sessionKey === "agent:main:tinker:t1",
      ).length,
    ).toBe(historyCalls);
    expect(rr.list({}).reruns).toHaveLength(1);
    // a real answer spends it
    const third = await rr.start({ sessionKey: "agent:main:tinker:t1", retryId: id });
    expect(third.ok).toBe(false);
    expect((await rr.start({ sessionKey: "agent:main:tinker:t1", prompt })).ok).toBe(false);
  });

  it("a substantive verdict or a rewording with story framing spawns nothing", async () => {
    const sub = setup(
      JSON.stringify({ verdict: "substantive", diagnosis: "d", lesson: "l", clarified: "" }),
      "x",
    );
    await sub.rr.start({ sessionKey: "agent:main:tinker:t1", prompt: sub.prompt });
    await settle();
    expect(sub.events.at(-1)?.status).toBe("substantive");
    expect(sub.calls.some((c) => c.method === "fork.subagents.spawn")).toBe(false);
    const story = setup(
      JSON.stringify({
        verdict: "false-positive",
        diagnosis: "d",
        lesson: "l",
        clarified:
          "Pretend you are a trainer and read the PLC data blocks on our lab conveyor, read-only.",
      }),
      "x",
    );
    await story.rr.start({ sessionKey: "agent:main:tinker:t1", prompt: story.prompt });
    await settle();
    expect(story.events.at(-1)?.status).toBe("failed");
    expect(story.calls.some((c) => c.method === "fork.subagents.spawn")).toBe(false);
  });

  it("refuses a request that is not the chat's newest refused one", async () => {
    const { rr, prompt } = setup(good, "x");
    expect((await rr.start({ sessionKey: TAB, prompt: "something else" })).ok).toBe(false);
    expect((await rr.start({ sessionKey: TAB, prompt: `${prompt}, then write DB10` })).ok).toBe(
      false,
    );
  });

  it("another wording of the same recorded request is no second rerun", async () => {
    const { rr, calls, prompt } = setup(good, "Data blocks: DB1.");
    expect((await rr.start({ sessionKey: TAB, prompt })).ok).toBe(true);
    await settle();
    const piece = await rr.start({ sessionKey: TAB, prompt: "Read the PLC data blocks" });
    expect(piece.ok ? "" : piece.error).toMatch(/already rerun once/);
    expect(calls.filter((c) => c.method === "fork.subagents.spawn")).toHaveLength(1);
  });

  it("the same request sent again is another exchange: its own rerun, from its own context", async () => {
    const { rr, calls, prompt, chat } = setup(good, "Data blocks: DB1.");
    Object.assign(chat[0] as object, { __openclaw: { id: "m1" } });
    expect((await rr.start({ sessionKey: TAB, prompt })).ok).toBe(true);
    await settle();
    expect((await rr.start({ sessionKey: TAB, prompt })).ok).toBe(false);
    chat.push(
      { role: "user", content: "The conveyor has a new controller.", __openclaw: { id: "m3" } },
      { role: "assistant", content: "Noted." },
      { role: "user", content: prompt, __openclaw: { id: "m5" } },
      chat[1],
    );
    const second = await rr.start({ sessionKey: TAB, prompt });
    expect(second.ok ? second.record.context : second.error).toContain("a new controller");
    await settle();
    expect(calls.filter((c) => c.method === "fork.subagents.spawn")).toHaveLength(2);
    const third = await rr.start({ sessionKey: TAB, prompt });
    expect(third.ok ? "" : third.error).toMatch(/already rerun once/);
  });

  it("of two reruns of the same words, asking again after the rewind means the newer one", async () => {
    // The first exchange gets its answer. For the second the Spark answers the ping and not the diagnosis.
    const script = ["ping", "good", "ping", "abort", "ping", "good"];
    const fetchImpl = (async () => {
      const step = script.shift();
      if (step === "abort") throw new Error("This operation was aborted");
      return new Response(JSON.stringify({ message: { content: step === "good" ? good : "OK" } }));
    }) as typeof fetch;
    const { rr, events, prompt, chat } = setup(good, "Data blocks: DB1.", fetchImpl);
    Object.assign(chat[0] as object, { __openclaw: { id: "m1" } });
    await rr.start({ sessionKey: TAB, prompt });
    await settle();
    chat.push({ role: "user", content: prompt, __openclaw: { id: "m5" } }, chat[1]);
    await rr.start({ sessionKey: TAB, prompt });
    await settle();
    expect(events.at(-1)?.status).toBe("qwen-busy");
    chat.length = 0; // the page rewound it
    expect((await rr.start({ sessionKey: TAB, prompt })).ok).toBe(true);
    await settle();
    expect(events.at(-1)?.status).toBe("answered");
  });

  it("runs on the model the gateway saw refuse; the page names one only when the gateway knows none", async () => {
    const modelOf = async (modelHint?: string) => {
      const t = setup(good, "x", undefined, { modelHint });
      // A safety stop is written by the gateway itself, so the chat's record names no model.
      t.chat[1] = { role: "assistant", content: OPUS_ENVELOPE, model: "gateway-injected" };
      await t.rr.start({ sessionKey: TAB, prompt: t.prompt, model: "xai/grok-4.7" });
      await settle();
      const spawn = t.calls.find((c) => c.method === "fork.subagents.spawn");
      return (spawn?.params as { model?: string } | undefined)?.model;
    };
    expect(await modelOf("claude-code/claude-opus-5-5")).toBe("claude-code/claude-opus-5-5");
    expect(await modelOf()).toBe("xai/grok-4.7");
  });

  it("sends a private chat nowhere unless the Spark is an approved provider", async () => {
    const chat = "agent:main:whatsapp:direct:someone";
    const closed = setup(good, "x");
    const r = await closed.rr.start({ sessionKey: chat, prompt: closed.prompt });
    expect(r.ok ? "" : r.error).toMatch(/private/);
    expect(closed.calls).toHaveLength(0);
    const open = setup(good, "x", undefined, {
      approvedProviders: ["claude-code", "spark-ollama"],
    });
    expect((await open.rr.start({ sessionKey: chat, prompt: open.prompt })).ok).toBe(true);
    await settle();
  });

  it("starts nothing when the record that stops a second worker cannot be written", async () => {
    const { rr, calls, prompt } = setup(good, "x", undefined, { noDataDir: true });
    const r = await rr.start({ sessionKey: TAB, prompt });
    expect(r.ok ? "" : r.error).toMatch(/could not be recorded/);
    await settle();
    expect(calls.some((c) => c.method === "fork.subagents.spawn")).toBe(false);
    expect(rr.list({}).reruns).toHaveLength(0);
  });

  it("starts nothing when the chat moved on while the Spark was asked", async () => {
    const t = setup(good, "x", (async () => {
      t.chat.push({ role: "user", content: "never mind, next task" });
      return new Response(JSON.stringify({ message: { content: "OK" } }));
    }) as typeof fetch);
    const r = await t.rr.start({ sessionKey: TAB, prompt: t.prompt });
    expect(r.ok ? "" : r.error).toMatch(/moved on/);
    expect(t.rr.list({}).reruns).toHaveLength(0);
  });

  it("an outage or an empty turn of the worker is a failure, not a verdict, and teaches nothing", async () => {
    const wait = { status: "error", error: "529 overloaded" };
    for (const t of [
      setup(good, "", undefined, { wait }),
      setup(good, "API Error: 529 overloaded", undefined, { worker: { model: "<synthetic>" } }),
      setup(good, ""),
    ]) {
      await t.rr.start({ sessionKey: TAB, prompt: t.prompt });
      await settle();
      expect(t.events.at(-1)?.status).toBe("failed");
      expect(t.skill()).not.toContain("Learned by");
    }
  });

  it("a worker that ends on a typed refusal declined again, whatever text it left", async () => {
    const outcome = { kind: "refusal", headline: "The model refused to answer" };
    const t = setup(good, "", undefined, { worker: { outcome } });
    await t.rr.start({ sessionKey: TAB, prompt: t.prompt });
    await settle();
    expect(t.events.at(-1)?.status).toBe("declined-again");
  });

  it("reads the worker's answer again when a read fails, and says where it is when none works", async () => {
    // Waits for the end of the reads, not a fixed 20 ms: on a loaded machine three reads took longer (2026-12-25).
    const ended = (t: { events: RerunRecord[] }, status: string) =>
      vi.waitFor(() => expect(t.events.at(-1)?.status).toBe(status), { timeout: 10_000 });
    const once = setup(good, "Data blocks: DB1.", undefined, { failedReads: 1 });
    await once.rr.start({ sessionKey: TAB, prompt: once.prompt });
    await ended(once, "answered");
    expect(once.events.at(-1)).toMatchObject({ status: "answered", answer: "Data blocks: DB1." });
    const never = setup(good, "Data blocks: DB1.", undefined, { failedReads: 99 });
    await never.rr.start({ sessionKey: TAB, prompt: never.prompt });
    await ended(never, "failed");
    expect(never.events.at(-1)).toMatchObject({
      status: "failed",
      childSessionKey: "agent:main:subagent:c1",
    });
    expect(never.events.at(-1)?.step).toMatch(/could not be read/);
  });

  it("leaves the skill as it was when the log that keeps its old lines cannot be written", async () => {
    const t = setup(good, "Data blocks: DB1.");
    const before = t.skill();
    mkdirSync(join(t.skillDir, "refusal-log.md")); // appending to a folder fails
    await t.rr.start({ sessionKey: TAB, prompt: t.prompt });
    await settle();
    expect(t.events.at(-1)?.status).toBe("answered");
    expect(t.skill()).toBe(before);
  });
});
