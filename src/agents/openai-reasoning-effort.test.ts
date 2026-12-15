import { describe, expect, it } from "vitest";
import {
  resolveOpenAIReasoningEffortForModel,
  resolveOpenAISupportedReasoningEfforts,
} from "./openai-reasoning-effort.js";

describe("OpenAI reasoning effort support", () => {
  it.each([
    { provider: "openai", id: "gpt-5.5" },
    { provider: "openai-codex", id: "gpt-5.5" },
  ])("preserves xhigh for $provider/$id", (model) => {
    expect(resolveOpenAISupportedReasoningEfforts(model)).toContain("xhigh");
    expect(resolveOpenAIReasoningEffortForModel({ model, effort: "xhigh" })).toBe("xhigh");
  });

  it("does not downgrade xhigh when Pi compat metadata declares it explicitly", () => {
    const model = {
      provider: "openai-codex",
      id: "gpt-5.5",
      compat: {
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      },
    };

    expect(resolveOpenAIReasoningEffortForModel({ model, effort: "xhigh" })).toBe("xhigh");
  });

  it("allows provider-native compat values when explicitly declared", () => {
    const model = {
      provider: "groq",
      id: "qwen/qwen3-32b",
      compat: {
        supportedReasoningEfforts: ["none", "default"],
        reasoningEffortMap: {
          off: "none",
          low: "default",
          medium: "default",
          high: "default",
        },
      },
    };

    expect(resolveOpenAISupportedReasoningEfforts(model)).toEqual(["none", "default"]);
    expect(
      resolveOpenAIReasoningEffortForModel({
        model,
        effort: "medium",
        fallbackMap: model.compat.reasoningEffortMap,
      }),
    ).toBe("default");
    expect(
      resolveOpenAIReasoningEffortForModel({
        model,
        effort: "off",
        fallbackMap: model.compat.reasoningEffortMap,
      }),
    ).toBe("none");
  });

  it("omits unsupported disabled reasoning instead of falling back to enabled effort", () => {
    expect(
      resolveOpenAIReasoningEffortForModel({
        model: { provider: "groq", id: "openai/gpt-oss-120b" },
        effort: "off",
      }),
    ).toBeUndefined();
  });

  it.each(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-terra"])(
    "keeps max for openai-codex/%s",
    (id) => {
      expect(
        resolveOpenAIReasoningEffortForModel({
          model: { provider: "openai-codex", id },
          effort: "max",
        }),
      ).toBe("max");
    },
  );

  it("steps max down to the next real level, never to the lowest one", () => {
    expect(
      resolveOpenAIReasoningEffortForModel({
        model: { provider: "openai-codex", id: "gpt-5.5" },
        effort: "max",
      }),
    ).toBe("xhigh");
    expect(
      resolveOpenAIReasoningEffortForModel({
        model: { provider: "openai", id: "gpt-5" },
        effort: "max",
      }),
    ).toBe("high");
    expect(
      resolveOpenAIReasoningEffortForModel({
        model: { provider: "openai", id: "gpt-5.5" },
        effort: "max",
      }),
    ).toBe("xhigh");
  });
});

describe("GPT-6 family efforts (seat probe 2026-12-13)", () => {
  it.each(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-astra"])(
    "sends max and xhigh as asked and steps a stray minimal up to low on %s",
    (id) => {
      const model = { provider: "openai-codex", id };
      expect(resolveOpenAISupportedReasoningEfforts(model)).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      expect(resolveOpenAIReasoningEffortForModel({ model, effort: "max" })).toBe("max");
      expect(resolveOpenAIReasoningEffortForModel({ model, effort: "xhigh" })).toBe("xhigh");
      expect(resolveOpenAIReasoningEffortForModel({ model, effort: "minimal" })).toBe("low");
    },
  );

  it("accepts none only where the seat did", () => {
    expect(
      resolveOpenAISupportedReasoningEfforts({ provider: "openai-codex", id: "gpt-6.1-terra" }),
    ).toContain("none");
    expect(
      resolveOpenAISupportedReasoningEfforts({ provider: "openai-codex", id: "gpt-6.3-astra" }),
    ).not.toContain("none");
  });

  it("steps a max the model lacks down to its top rung, never to the lowest", () => {
    expect(
      resolveOpenAIReasoningEffortForModel({
        model: { provider: "openai-codex", id: "gpt-5.5" },
        effort: "max",
      }),
    ).toBe("xhigh");
    expect(
      resolveOpenAIReasoningEffortForModel({
        model: { provider: "openai", id: "gpt-4.1" },
        effort: "max",
      }),
    ).toBe("high");
  });
});
