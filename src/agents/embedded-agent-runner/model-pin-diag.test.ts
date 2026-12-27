import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatModelPinLine, modelPinOrigin, readStoredPin } from "./model-pin-diag.js";

describe("modelPinOrigin", () => {
  it("names the origin from prompt keys or a transcript resume", () => {
    expect(modelPinOrigin({ continueFromTranscript: true, promptKeys: ["wake-x-1"] })).toBe(
      "resume",
    );
    expect(modelPinOrigin({ promptKeys: ["wake-agent:main:tinker:abc-179"] })).toBe("wake");
    expect(modelPinOrigin({ promptKeys: ["longjob-179-aa"] })).toBe("longjob");
    expect(modelPinOrigin({ promptKeys: ["reminder-orbis-179"] })).toBe("reminder");
    expect(modelPinOrigin({ promptKeys: ["12155c34-56f3"] })).toBe("prompt");
    expect(modelPinOrigin({})).toBe("none");
  });
});

describe("formatModelPinLine", () => {
  it("flags a queued run whose model differs from the user's pin, with no message text", () => {
    const line = formatModelPinLine({
      stage: "run",
      runId: "r1",
      sessionKey: "agent:main:tinker:test",
      origin: "wake",
      trigger: "user",
      provider: "spark-ollama",
      model: "swift-qwen4-abl:35b-a3b",
      pin: {
        providerOverride: "claude-code",
        modelOverride: "claude-opus-5-6",
        modelOverrideSource: "user",
      },
      waitedMs: 2146846,
    });
    expect(line).toBe(
      "[model-pin] stage=run runId=r1 sessionKey=agent:main:tinker:test origin=wake trigger=user" +
        " run=spark-ollama/swift-qwen4-abl:35b-a3b pin=claude-code/claude-opus-5-6 pinSource=user" +
        " match=no waitedMs=2146846",
    );
  });

  it("says match=yes on the pinned model and match=- with no pin", () => {
    const base = {
      stage: "queued" as const,
      runId: "r2",
      origin: "prompt",
      provider: "claude-code",
      model: "claude-opus-5-6",
    };
    expect(
      formatModelPinLine({
        ...base,
        pin: { providerOverride: "claude-code", modelOverride: "claude-opus-5-6" },
      }),
    ).toContain(" match=yes");
    expect(formatModelPinLine(base)).toContain("pin=- pinSource=- match=-");
  });
});

describe("readStoredPin", () => {
  it("reads the pin of a made-up session and nothing for an unknown one", () => {
    const dir = mkdtempSync(join(tmpdir(), "model-pin-"));
    const store = join(dir, "sessions.json");
    writeFileSync(
      store,
      JSON.stringify({
        "agent:main:tinker:test": {
          sessionId: "s1",
          updatedAt: 1,
          providerOverride: "claude-code",
          modelOverride: "claude-opus-5-6",
          modelOverrideSource: "user",
        },
      }),
    );
    const cfg = { session: { store } };
    expect(readStoredPin({ cfg, sessionKey: "agent:main:tinker:test" })).toEqual({
      providerOverride: "claude-code",
      modelOverride: "claude-opus-5-6",
      modelOverrideSource: "user",
    });
    expect(readStoredPin({ cfg, sessionKey: "agent:main:tinker:none" })).toBeUndefined();
    expect(readStoredPin({ sessionKey: "agent:main:tinker:test" })).toBeUndefined();
  });
});
