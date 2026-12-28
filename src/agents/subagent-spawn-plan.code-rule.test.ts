import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";

// The five-hour reserve (src/infra/thalamus-reserve.ts) has its own tests; these cases test routing without it.
const reserveBefore = process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
beforeAll(() => {
  process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
});
afterAll(() => {
  if (reserveBefore === undefined) delete process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
  else process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = reserveBefore;
});

const unavailable = vi.hoisted(() => ({
  paidOnly: false,
  why: undefined as string | undefined,
  only: undefined as string | undefined,
}));
vi.mock("../infra/thalamus-billing.js", () => ({
  thalamusRouteUnavailable: vi.fn(
    (_cfg: unknown, key: string, _strict: boolean, _now: number, allowExtra = false) =>
      unavailable.paidOnly && allowExtra && key.startsWith("claude-code/")
        ? undefined
        : !unavailable.only || key.includes(unavailable.only)
          ? unavailable.why
          : undefined,
  ),
}));

const owned = vi.hoisted(() => ({
  pick: undefined as undefined | { model: string; thinking?: string },
}));
vi.mock("../infra/thalamus-call-router.js", async (original) => {
  const real = await original<typeof import("../infra/thalamus-call-router.js")>();
  return {
    ...real,
    pickOwnedModel: (...args: Parameters<typeof real.pickOwnedModel>) =>
      owned.pick ?? real.pickOwnedModel(...args),
  };
});

const { resolveSubagentModelAndThinkingPlan } = await import("./subagent-spawn-plan.js");

const cfg = { session: { mainKey: "main", scope: "per-sender" } } as OpenClawConfig;
const ASTRA = "openai-codex/gpt-6.3-astra";
const OPUS = "claude-code/claude-opus-5-5";
const CODE_TASK =
  "LANE SERVER. Build extensions/tinkerclaw-llm-vault/server/llmvaultd.py and test_llmvaultd.py; commit each step.";

afterEach(() => {
  unavailable.paidOnly = false;
  unavailable.why = undefined;
  unavailable.only = undefined;
  owned.pick = undefined;
  delete process.env.OPENCLAW_THALAMUS_QUOTA_SHARE;
  delete process.env.OPENCLAW_THALAMUS_CODE_OPUS;
});

describe("code runs on Astra or Opus at spawn (2026-12-21)", () => {
  it("replaces a GPT model an agent named on a code task, and says so", () => {
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "openai-codex/gpt-6.2-sol",
      task: CODE_TASK,
      role: "worker",
    });
    expect(plan).toMatchObject({
      status: "ok",
      resolvedModel: ASTRA,
      codeRule: true,
      autoReason: expect.stringContaining("agent named openai-codex/gpt-6.2-sol"),
      initialSessionPatch: {
        model: ASTRA,
        modelOverrideSource: "auto",
        thalamusSpawnSite: "subagent",
      },
    });
  });

  it("puts a code task with no model on Astra at max", () => {
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      task: CODE_TASK,
      role: "slave",
    });
    expect(plan).toMatchObject({
      status: "ok",
      resolvedModel: ASTRA,
      thinkingOverride: "max",
    });
  });

  it("keeps Astra on a READ-ONLY advisor asked about code (2026-12-18)", () => {
    const advisor = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "codex/gpt-6.3-astra",
      task: CODE_TASK,
      allowTools: ["read", "web_search", "web_fetch", "memory_search"],
    });
    expect(advisor).toMatchObject({ status: "ok", resolvedModel: "codex/gpt-6.3-astra" });
    expect("codeRule" in advisor).toBe(false);
    // The same model with write tools is labour: a code unit, kept on Astra.
    const labour = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "codex/gpt-6.3-astra",
      task: CODE_TASK,
      allowTools: ["read", "write"],
    });
    expect(labour).toMatchObject({ status: "ok", resolvedModel: "codex/gpt-6.3-astra" });
  });

  it("reads an agent's Opus as Auto, code or not, and falls to Opus when Astra cannot run", () => {
    const spawn = (task: string) =>
      resolveSubagentModelAndThinkingPlan({
        cfg,
        targetAgentId: "main",
        modelOverride: OPUS,
        thinkingOverrideRaw: "high",
        task,
      });
    expect(spawn(CODE_TASK)).toMatchObject({ resolvedModel: ASTRA, thinkingOverride: "max" });
    expect(spawn("Write the summary of the harbour chapter")).toMatchObject({
      resolvedModel: ASTRA,
      autoReason: expect.stringContaining(`agent named ${OPUS}`),
    });
    unavailable.why = "quota is exhausted";
    unavailable.only = "astra";
    expect(spawn(CODE_TASK)).toMatchObject({ resolvedModel: OPUS, thinkingOverride: "high" });
  });

  it("five-hour reserve: a held Claude is never the fallback; the spawn waits when Astra cannot run either", () => {
    process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "10"; // no usage snapshot in this test: no evidence of room
    try {
      const spawn = (task: string) =>
        resolveSubagentModelAndThinkingPlan({
          cfg,
          targetAgentId: "main",
          modelOverride: OPUS,
          task,
        });
      expect(spawn("Write the summary of the harbour chapter")).toMatchObject({
        status: "ok",
        resolvedModel: ASTRA,
      });
      unavailable.why = "quota is exhausted";
      unavailable.only = "astra";
      expect(spawn("Write the summary of the harbour chapter")).toMatchObject({
        status: "error",
        error: expect.stringContaining("No subscription can take this now"),
      });
      expect(spawn(CODE_TASK)).toMatchObject({
        status: "error",
        error: expect.stringContaining("five-hour reserve"),
      });
    } finally {
      process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
    }
  });

  it("five-hour reserve: a Claude that Thalamus chose for a spawn naming no model is held too", () => {
    process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "10"; // no usage snapshot: no evidence of room
    try {
      owned.pick = { model: "claude-code/claude-sonnet-5-5" };
      const plan = (role?: "worker") =>
        resolveSubagentModelAndThinkingPlan({
          cfg,
          targetAgentId: "main",
          task: "Write the summary of the harbour chapter",
          ...(role ? { role } : {}),
        });
      expect(plan("worker")).toMatchObject({
        status: "error",
        error: expect.stringContaining("five-hour reserve"),
      });
      owned.pick = { model: ASTRA };
      expect(plan("worker")).toMatchObject({ status: "ok", resolvedModel: ASTRA });
    } finally {
      process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
    }
  });

  it("waits for subscription room even with an overage grant and an agent naming Opus", () => {
    unavailable.paidOnly = true;
    unavailable.why = "subscription capacity is unverified";
    for (const task of [CODE_TASK, "Write a summary of the harbour chapter"]) {
      expect(
        resolveSubagentModelAndThinkingPlan({
          cfg,
          targetAgentId: "main",
          modelOverride: OPUS,
          task,
        }),
      ).toMatchObject({
        status: "error",
        error: expect.stringContaining("when a seat has room"),
      });
    }
  });

  it("goes back to code on Opus alone with one setting", () => {
    process.env.OPENCLAW_THALAMUS_QUOTA_SHARE = "off";
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: ASTRA,
      task: CODE_TASK,
    });
    expect(plan).toMatchObject({ status: "ok", resolvedModel: OPUS, codeRule: true });
  });

  it("keeps a Fable model named on a code task", () => {
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "claude-code/claude-fable-5-2",
      task: CODE_TASK,
    });
    expect(plan).toMatchObject({ status: "ok", resolvedModel: "claude-code/claude-fable-5-2" });
    expect("codeRule" in plan).toBe(false);
  });

  it("refuses with a wait message when neither can run, never a stand-in", () => {
    unavailable.why = "quota is exhausted";
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "xai/grok-4.6",
      task: CODE_TASK,
    });
    expect(plan.status).toBe("error");
    expect("error" in plan && plan.error).toMatch(
      /^Code waits for Opus or Astra: .*quota is exhausted/,
    );
  });

  it("leaves a non-code task on the model the agent named, marked as an agent pin", () => {
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "openai-codex/gpt-6.2-sol",
      task: "Summarize this week's news about the Townsville council for the owner.",
    });
    expect(plan).toMatchObject({
      status: "ok",
      resolvedModel: "openai-codex/gpt-6.2-sol",
      initialSessionPatch: { modelOverrideSource: "user", modelOverrideBy: "agent" },
    });
  });

  it("is off with the kill switch", () => {
    process.env.OPENCLAW_THALAMUS_CODE_OPUS = "off";
    const plan = resolveSubagentModelAndThinkingPlan({
      cfg,
      targetAgentId: "main",
      modelOverride: "openai-codex/gpt-6.2-sol",
      task: CODE_TASK,
    });
    expect(plan).toMatchObject({ status: "ok", resolvedModel: "openai-codex/gpt-6.2-sol" });
  });
});
