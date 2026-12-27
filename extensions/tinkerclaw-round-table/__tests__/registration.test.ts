import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPersistentDeliberation } from "../src/persistent-deliberation.js";

/**
 * Tests for the Round Table plugin registration and synapse_debate tool.
 * Validates that the plugin correctly registers a tool factory and that
 * the tool executes debates returning the expected result shape.
 */

type Ask = { role: string; phase: string; model: string; prompt: string };

const CONSENSUS = "Take the boring database that everybody knows";
const everyModelAnswers = ({ role, phase }: Ask): string | null =>
  phase === "RATIFY" ? "ACCEPT" : phase === "SYNTHESIZE" ? CONSENSUS : `${phase} of the ${role}`;
const everyModelIsDown = (): string | null => null;

const gateway = vi.hoisted(() => ({
  asked: [] as Ask[],
  answers: [] as Array<string | null>,
  /** What a model says; null is a model that is down. */
  answer: (_ask: Ask): string | null => null,
}));

// The gateway is the network here: one child run per model call, waited for and read back.
vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({
  callGatewayFromCli: async (method: string, _opts: unknown, params: Record<string, string>) => {
    if (method === "fork.subagents.spawn") {
      const phase = /This is the (\w+) phase/.exec(params.task)?.[1] ?? "";
      const role = params.label.replace("debate:", "");
      const ask = { role, phase, model: params.model, prompt: params.task };
      gateway.asked.push(ask);
      const id = String(gateway.answers.push(gateway.answer(ask)) - 1);
      return { ok: true, childSessionKey: id, runId: id };
    }
    const answer = gateway.answers[Number(params.runId ?? params.sessionKey)];
    if (method === "agent.wait") {
      return { status: answer === null ? "error" : "ok" };
    }
    if (method === "chat.history") {
      return { messages: [{ role: "assistant", content: answer }] };
    }
    throw new Error(`unknown method: ${method}`);
  },
}));

beforeEach(() => {
  gateway.asked.length = 0;
  gateway.answers.length = 0;
  gateway.answer = everyModelAnswers;
});

/** One call of the registered tool: its details. */
async function debate(
  answer: typeof gateway.answer,
  params: Record<string, unknown> = {},
  pluginConfig: Record<string, unknown> = {},
) {
  gateway.answer = answer;
  gateway.asked.length = 0;
  const registerTool = vi.fn();
  const { default: plugin } = await import("../index.js");
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  plugin.register({ logger, pluginConfig, registerTool } as never);
  const tool = registerTool.mock.calls[0][0]({});
  return (await tool.execute("call", { topic: "Which database?", ...params })).details;
}

describe("Plugin Registration", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("registers synapse_debate tool", async () => {
    const registerTool = vi.fn();
    const mockApi = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      pluginConfig: { defaultDepth: "standard", maxRounds: 6 },
      rootDir: __dirname,
      registerTool,
      registerGatewayMethod: vi.fn(),
      registerHook: vi.fn(),
      registerHttpRoute: vi.fn(),
      registerChannel: vi.fn(),
      registerCli: vi.fn(),
      registerService: vi.fn(),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      registerContextEngine: vi.fn(),
      resolvePath: (p: string) => p,
      on: vi.fn(),
      config: {},
      id: "tinkerclaw-round-table",
      name: "Round Table",
      source: "local" as const,
      runtime: {} as any,
    };

    const mod = await import("../index.js");
    const entry = mod.default;
    // definePluginEntry returns an object with a register function
    entry.register(mockApi as any);

    expect(registerTool).toHaveBeenCalledTimes(1);
    // registerTool receives a factory function and options
    const toolFactory = registerTool.mock.calls[0][0];
    expect(typeof toolFactory).toBe("function");

    // Call factory with a mock context to get the tool
    const tool = toolFactory({});
    expect(tool.name).toBe("synapse_debate");
    expect(tool.parameters.required).toContain("topic");
    expect(typeof tool.execute).toBe("function");
  });

  it("tool execute runs a debate and returns a result", async () => {
    const registerTool = vi.fn();
    const mockApi = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      pluginConfig: { defaultDepth: "quick", maxRounds: 2 },
      rootDir: __dirname,
      registerTool,
      registerGatewayMethod: vi.fn(),
      registerHook: vi.fn(),
      registerHttpRoute: vi.fn(),
      registerChannel: vi.fn(),
      registerCli: vi.fn(),
      registerService: vi.fn(),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      registerContextEngine: vi.fn(),
      resolvePath: (p: string) => p,
      on: vi.fn(),
      config: {},
      id: "tinkerclaw-round-table",
      name: "Round Table",
      source: "local" as const,
      runtime: {} as any,
    };

    const mod = await import("../index.js");
    mod.default.register(mockApi as any);

    const toolFactory = registerTool.mock.calls[0][0];
    const tool = toolFactory({});
    const rawResult = await tool.execute("test-call-id", {
      topic: "REST vs GraphQL",
      depth: "quick",
    });

    expect(rawResult).toBeDefined();
    expect(rawResult.content).toBeDefined();
    expect(rawResult.content[0].type).toBe("text");

    const result = rawResult.details;
    expect(result.consensus).toBeTruthy();
    expect(result.confidence).toBeGreaterThan(0);
    expect(result.rounds).toBeDefined();
    expect(result.rounds.length).toBeGreaterThan(0);
    expect(result.dissent).toBeDefined();
    expect(typeof result.diversityScore).toBe("number");
  });

  it("respects depth parameter for round count", async () => {
    const registerTool = vi.fn();
    const mockApi = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      pluginConfig: { defaultDepth: "standard" },
      rootDir: __dirname,
      registerTool,
      registerGatewayMethod: vi.fn(),
      registerHook: vi.fn(),
      registerHttpRoute: vi.fn(),
      registerChannel: vi.fn(),
      registerCli: vi.fn(),
      registerService: vi.fn(),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      registerContextEngine: vi.fn(),
      resolvePath: (p: string) => p,
      on: vi.fn(),
      config: {},
      id: "tinkerclaw-round-table",
      name: "Round Table",
      source: "local" as const,
      runtime: {} as any,
    };

    const mod = await import("../index.js");
    mod.default.register(mockApi as any);

    const toolFactory = registerTool.mock.calls[0][0];
    const tool = toolFactory({});

    // Quick depth should produce fewer rounds than deep
    const quickResult = await tool.execute("call-1", {
      topic: "Testing depths",
      depth: "quick",
    });
    const quickRounds = quickResult.details.rounds.length;

    // Quick should have at most 2 rounds
    expect(quickRounds).toBeLessThanOrEqual(2);
    expect(quickRounds).toBeGreaterThan(0);
  });
});

describe("a thread whose last debate reached no model", () => {
  it("goes on from the last real synthesis", async () => {
    const thread = { resumeMemoryId: "one-outage" };
    await debate(everyModelAnswers, thread);
    await debate(everyModelIsDown, thread);
    await debate(everyModelAnswers, thread);
    expect(gateway.asked[0].prompt).toContain(`Prior synthesis to refine: ${CONSENSUS}\n`);
  });

  it("also when an older version has stored the error text as a turn", async () => {
    const dir = join(homedir(), ".openclaw", "synapse");
    const store = createPersistentDeliberation({
      tracesPath: join(dir, "traces.jsonl"),
      conclusionsPath: join(dir, "conclusions.jsonl"),
    });
    const syntheses = ["Take the old one", "[claude-opus/synthesizer] (no response)"];
    store.storeSpeakerMemory({
      debateTopic: "Which database?",
      memoryId: "spoiled",
      turns: syntheses.map((synthesis, i) => ({
        roundNum: i + 1,
        modelResponses: {},
        synthesis,
        ratification: {},
      })),
      lastUpdated: "",
    });
    await debate(everyModelAnswers, { resumeMemoryId: "spoiled" });
    expect(gateway.asked[0].prompt).toContain("Prior synthesis to refine: Take the old one\n");
    const turns = store.recallSpeakerMemory("spoiled")?.turns;
    expect(turns?.map((t) => t.synthesis)).toEqual(["Take the old one", CONSENSUS]);
  });
});

describe("a debate in which no model answered", () => {
  it.each(["raac", "fan-out", "moderated-tribunal", "sequential"])(
    "%s: is an error, not a consensus, and nobody votes on it",
    async (orchestratorId) => {
      const result = await debate(everyModelIsDown, {}, { orchestratorId });
      expect(result).toEqual({
        status: "error",
        tool: "synapse_debate",
        error: expect.stringContaining("openai/gpt-5.3-codex"),
      });
      expect(gateway.asked.map((ask) => ask.phase)).not.toContain("RATIFY");
    },
  );
});

describe("the confidence of a debate", () => {
  it("counts a model that is down neither as a voter nor as a dissenter, and names it", async () => {
    const result = await debate((ask) => (ask.role === "critic" ? null : everyModelAnswers(ask)));
    expect(result).toMatchObject({ confidence: 1, dissent: [], didNotVote: ["gpt-o3"] });
  });

  it("comes from the votes on the consensus, not from a later round that failed", async () => {
    let round = 0;
    const result = await debate((ask) => {
      round += ask.phase === "PROPOSE" && ask.role === "architect" ? 1 : 0;
      if (round > 1) {
        return null;
      }
      return ask.phase === "RATIFY" && ask.role === "critic" ? "AMEND" : everyModelAnswers(ask);
    });
    expect(result).toMatchObject({ consensus: CONSENSUS, dissent: ["gpt-o3: amend"] });
    expect(result.confidence).toBeCloseTo(0.3 + 0.4 * (4 / 5));
    expect(result).not.toHaveProperty("didNotVote");
  });

  it("is not reported when every vote failed, and all models are named", async () => {
    const result = await debate((ask) => (ask.phase === "RATIFY" ? null : everyModelAnswers(ask)));
    expect(result).toMatchObject({ consensus: CONSENSUS, dissent: [] });
    expect(result).not.toHaveProperty("confidence");
    expect(result.didNotVote).toHaveLength(5);
  });

  it.each(["fan-out", "moderated-tribunal", "sequential"])(
    "%s has no votes, so it reports none",
    async (orchestratorId) => {
      const result = await debate(everyModelAnswers, {}, { orchestratorId });
      expect(result.consensus).toBeTruthy();
      expect(result).not.toHaveProperty("confidence");
      expect(result).not.toHaveProperty("didNotVote");
    },
  );
});

describe("a backup for a model that is down", () => {
  // The shipped models leave no provider free for a backup, so the researcher gets a fourth one.
  const own = "deepseek/deepseek-r1";
  const config = { roleModels: { researcher: own } };
  const modelsOf = (phase: string) =>
    gateway.asked.filter((ask) => ask.phase === phase).map((ask) => ask.model);

  it("speaks in the role of that model, but is another model", async () => {
    const dead = "openai/gpt-5.3-codex";
    const result = await debate(
      (ask) => (ask.model === dead ? null : everyModelAnswers(ask)),
      { depth: "quick" },
      config,
    );
    expect(modelsOf("PROPOSE").slice(0, 3)).toContain(dead);
    expect(modelsOf("PROPOSE")[3]).toBe(own);
    expect(result.rounds[0].proposals[1].position).toBe("PROPOSE of the critic");
  });

  it("merges when no other model is left", async () => {
    const result = await debate(
      (ask) => (ask.model === own ? everyModelAnswers(ask) : null),
      { depth: "quick" },
      config,
    );
    expect(result.consensus).toBe(CONSENSUS);
    expect(new Set(modelsOf("SYNTHESIZE"))).toEqual(new Set([own]));
  });
});
