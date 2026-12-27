/**
 * The synapse_debate tool from its parameters to its result, with the gateway calls answered here:
 * what the caller gets when nobody answered, a thread could not be read, or no money is left.
 */
import { chmodSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({
  /** One model's reply to a prompt; a throw is a failed call. */
  reply: (_prompt: string): string => "Use a write-through cache.",
  prompts: [] as string[],
  billing: null as Record<string, unknown> | null,
}));

vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({
  callGatewayFromCli: async (method: string, _opts: unknown, params: Record<string, unknown>) => {
    switch (method) {
      case "fork.subagents.spawn": {
        const runId = String(gateway.prompts.push(String(params.task)) - 1);
        return { ok: true, childSessionKey: runId, runId };
      }
      case "agent.wait":
        return { status: "ok" };
      case "chat.history": {
        const content = gateway.reply(gateway.prompts[Number(params.sessionKey)]);
        return { messages: [{ role: "assistant", content }] };
      }
      case "agent.getBillingState":
        if (gateway.billing) {
          return gateway.billing;
        }
      // falls through: today's gateway has no such method
      default:
        throw new Error(`unknown method ${method}`);
    }
  },
}));

type Result = { consensus: string; actionItems: string[] };

async function debateTool(pluginConfig: Record<string, unknown> = {}) {
  const { default: plugin } = await import("../index.js");
  const registerTool = vi.fn();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  plugin.register({ pluginConfig, logger, registerTool } as never);
  const tool = registerTool.mock.calls[0][0]({});
  return async (params: Record<string, unknown> = {}): Promise<Result> =>
    (await tool.execute("call", { topic: "Which cache?", depth: "quick", ...params })).details;
}

/** What the tool saved on disk, oldest first. */
const saved = <T>(kind: "speaker_memory" | "debate_synthesis"): T[] =>
  readFileSync(join(homedir(), ".openclaw", "synapse", "conclusions.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; content: string })
    .filter((entry) => entry.kind === kind)
    .map((entry) => JSON.parse(entry.content) as T);

beforeEach(() => {
  vi.resetModules();
  gateway.prompts = [];
  gateway.reply = () => "Use a write-through cache.";
  gateway.billing = null;
});

describe("synapse_debate", () => {
  it.each(["raac", "fan-out"])(
    "runs no %s debate when no money is left",
    async (orchestratorId) => {
      gateway.billing = { ok: true, remainingUsd: 0, source: "metered" };
      const debate = await debateTool({ orchestratorId });
      const result = await debate();
      expect(gateway.prompts).toEqual([]);
      expect(result).toMatchObject({ confidence: 0, rounds: [] });
      expect(result.consensus).toMatch(/^No debate/);
    },
  );

  it("says that nobody answered, and does not add that to the thread it resumed", async () => {
    const debate = await debateTool();
    await debate({ resumeMemoryId: "one-good-turn" });
    gateway.reply = (prompt) => {
      if (prompt.includes("PROPOSE phase")) {
        throw new Error("model unavailable");
      }
      return "An invented plan.";
    };
    const failed = await debate({ resumeMemoryId: "one-good-turn" });
    expect(failed).toMatchObject({ status: "error", error: expect.stringMatching(/no result/) });

    // The next resume still starts from the turn that had an answer.
    gateway.prompts = [];
    gateway.reply = () => "Use a write-back cache.";
    await debate({ resumeMemoryId: "one-good-turn" });
    expect(gateway.prompts[0]).toContain("Prior synthesis to refine: Use a write-through cache.");
  });

  describe("a thread", () => {
    type Thread = { memoryId: string; turns: Array<{ roundNum: number }> };
    /** The numbers of the turns a resume would find: the newest snapshot wins. */
    const turnsOf = (thread: string) =>
      saved<Thread>("speaker_memory")
        .findLast((t) => t.memoryId === thread)
        ?.turns.map((t) => t.roundNum);

    it("keeps the turns of two debates that ran side by side", async () => {
      const debate = await debateTool();
      const resumeMemoryId = "side-by-side";
      await Promise.all([debate({ resumeMemoryId }), debate({ resumeMemoryId })]);
      expect(turnsOf(resumeMemoryId)).toEqual([1, 2]);
    });

    it("goes on counting its turns after the oldest ones are gone", async () => {
      const debate = await debateTool({ orchestratorId: "fan-out" });
      const resumeMemoryId = "long-thread";
      for (let turn = 1; turn <= 12; turn += 1) {
        await debate({ resumeMemoryId });
      }
      expect(turnsOf(resumeMemoryId)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    });
  });

  it.each([
    ["raac", "full-synapse"],
    ["sequential", "sequential"],
  ])("files a %s debate under the form that ran: %s", async (orchestratorId, architecture) => {
    const debate = await debateTool({ orchestratorId });
    await debate();
    expect(saved("debate_synthesis").at(-1)).toMatchObject({ architecture });
  });

  it("counts the cost with the prices of the model that a role was given", async () => {
    const costWith = async (roleModels: Record<string, string>) => {
      const debate = await debateTool({ orchestratorId: "fan-out", roleModels });
      await debate();
      return saved<{ totalCost: number }>("debate_synthesis").at(-1)!.totalCost;
    };
    const own = await costWith({});
    // The dearest of the builtin models in the place of a cheaper one, then a model without a known price.
    expect(await costWith({ pragmatist: "claude-code/claude-opus-5-5" })).toBeGreaterThan(
      own * 1.2,
    );
    expect(await costWith({ pragmatist: "somebody/else" })).toBeCloseTo(own, 10);
  });

  // Root reads a file whatever its mode, so the refusal cannot be staged there.
  it.skipIf(process.getuid?.() === 0)(
    "keeps the turns of a thread it could not read, and says so",
    async () => {
      const thread = "unreadable-thread";
      const file = join(homedir(), ".openclaw", "synapse", "conclusions.jsonl");
      /** The turns a resume would find: the newest snapshot wins. */
      const turns = () =>
        readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line.includes(thread))
          .map((line) => JSON.parse(JSON.parse(line).content).turns.length)
          .at(-1);
      const debate = await debateTool();
      await debate({ resumeMemoryId: thread });
      await debate({ resumeMemoryId: thread });
      expect(turns()).toBe(2);

      chmodSync(file, 0o200);
      const result = await debate({ resumeMemoryId: thread }).finally(() => chmodSync(file, 0o600));
      expect(turns()).toBe(2);
      expect(result.actionItems.join("\n")).toContain(`thread ${thread} could not be read`);
    },
  );
});
