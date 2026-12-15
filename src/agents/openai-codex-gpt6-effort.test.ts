// Wire contract for Codex gpt-6 / gpt-5.6 reasoning effort (2026-12-13).
// The ChatGPT Codex backend accepts low, medium, high, xhigh and max for every gpt-6* and
// gpt-5.6* model (probed live: HTTP 200 with the effort echoed back; `ultra` is refused with
// "Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'").
// This test drives the real outbound path the embedded runner uses for provider openai-codex:
// pi-agent-core's level (capped by pi-ai's supportsXhigh) -> the fork's Responses transport ->
// the OpenAI thinking-level payload wrapper, and reads `reasoning.effort` from the body that
// would go on the wire. A Max slider on Astra 6.3 must send max, never a silent xhigh/high.
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model, SimpleStreamOptions } from "@mariozechner/pi-ai";
import { supportsXhigh } from "@mariozechner/pi-ai";
import { streamSimpleOpenAICodexResponses } from "@mariozechner/pi-ai/openai-codex-responses";
import { describe, expect, it } from "vitest";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { createOpenAIThinkingLevelWrapper } from "./embedded-agent-runner/openai-stream-wrappers.js";
import { mapThinkingLevel } from "./embedded-agent-runner/utils.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-transport-stream.js";

const codexTestToken = [
  "eyJhbGciOiJub25lIn0",
  "eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF90ZXN0In19",
  "signature",
].join(".");

function codexModel(id: string): Model<"openai-codex-responses"> {
  return {
    api: "openai-codex-responses",
    provider: "openai-codex",
    id,
    name: id,
    input: ["text"],
    reasoning: true,
    baseUrl: "https://chatgpt.com/backend-api/codex",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 128_000,
  } as Model<"openai-codex-responses">;
}

// What pi-coding-agent hands the stream: mapThinkingLevel, then its own clamp of xhigh to high
// for models pi-ai does not know take xhigh (agent-session setThinkingLevel).
function piReasoning(model: Model<"openai-codex-responses">, level: ThinkLevel) {
  const mapped = mapThinkingLevel(level);
  if (mapped === "off") {
    return undefined;
  }
  return mapped === "xhigh" && !supportsXhigh(model) ? "high" : mapped;
}

async function wireEffort(
  modelId: string,
  level: ThinkLevel,
  base: StreamFn = createOpenAIResponsesTransportStreamFn(),
): Promise<unknown> {
  const model = codexModel(modelId);
  const streamFn = createOpenAIThinkingLevelWrapper(base, level);
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("payload was not built")), 2_000);
    const options = {
      apiKey: codexTestToken,
      cacheRetention: "none",
      transport: "sse",
      reasoning: piReasoning(model, level),
      onPayload: (payload: unknown) => {
        clearTimeout(timeout);
        const body = payload as { reasoning?: { effort?: unknown } };
        resolve(body.reasoning?.effort);
        throw new Error("stop after payload capture");
      },
    } as SimpleStreamOptions;
    const stream = streamFn(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      options,
    );
    void Promise.resolve(stream)
      .then((s) => s.result())
      .catch(() => {});
  });
}

describe("Codex gpt-6 reasoning effort on the wire", () => {
  it.each([
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
    ["xhigh", "xhigh"],
    ["max", "max"],
  ] as const)("gpt-6.3-astra slider %s sends %s", async (level, expected) => {
    expect(await wireEffort("gpt-6.3-astra", level)).toBe(expected);
  });

  it.each(["gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-terra"])("%s sends max for max", async (id) => {
    expect(await wireEffort(id, "max")).toBe("max");
  });

  it("pi-ai's own Codex stream also sends max and xhigh for gpt-6.3-astra", async () => {
    const piStream = streamSimpleOpenAICodexResponses as unknown as StreamFn;
    expect(await wireEffort("gpt-6.3-astra", "max", piStream)).toBe("max");
    expect(await wireEffort("gpt-6.3-astra", "xhigh", piStream)).toBe("xhigh");
  });

  it("gpt-5.5 keeps its old mapping: max still sends xhigh", async () => {
    expect(await wireEffort("gpt-5.5", "max")).toBe("xhigh");
    expect(await wireEffort("gpt-5.5", "xhigh")).toBe("xhigh");
  });
});
