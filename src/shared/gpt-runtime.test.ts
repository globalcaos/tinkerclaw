// FORK 2026-12-08 (offload v2, lane G): the flag that moves a routed GPT turn to the codex app-server.
import { describe, expect, it } from "vitest";
import {
  gptRuntimeTwinKey,
  resolveGptRuntime,
  toGptBoardKey,
  toGptRuntimeKey,
  toGptRuntimeProvider,
} from "./gpt-runtime.js";

const UNIT = {
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { appServer: { transport: "websocket", url: "ws://127.0.0.1:4731" } },
      },
    },
  },
};

describe("OPENCLAW_GPT_RUNTIME", () => {
  it("is codex with the app-server unit configured, unless embedded is asked for", () => {
    expect(resolveGptRuntime(UNIT, {})).toBe("codex");
    expect(resolveGptRuntime(UNIT, { OPENCLAW_GPT_RUNTIME: "" })).toBe("codex");
    expect(resolveGptRuntime(UNIT, { OPENCLAW_GPT_RUNTIME: "codex" })).toBe("codex");
    expect(resolveGptRuntime(UNIT, { OPENCLAW_GPT_RUNTIME: " Embedded " })).toBe("embedded");
    expect(resolveGptRuntime(UNIT, { OPENCLAW_GPT_RUNTIME: "pi" })).toBe("codex");
  });

  // Review 2026-12-08: without the unit, codex would spawn the managed binary inside the gateway (stdio), which
  // may not serve the routed model, and every GPT turn would fall through to Claude.
  it("is embedded whenever the app-server unit is not configured, whatever the env says", () => {
    const env = { OPENCLAW_GPT_RUNTIME: "codex" };
    expect(resolveGptRuntime(undefined, env)).toBe("embedded");
    expect(resolveGptRuntime({}, env)).toBe("embedded");
    expect(resolveGptRuntime({ plugins: { entries: { codex: { enabled: true } } } }, env)).toBe(
      "embedded",
    );
    expect(
      resolveGptRuntime(
        { plugins: { entries: { codex: { config: { appServer: { transport: "stdio" } } } } } },
        env,
      ),
    ).toBe("embedded");
    expect(
      resolveGptRuntime(
        { plugins: { entries: { codex: { config: { appServer: { transport: "websocket" } } } } } },
        env,
      ),
    ).toBe("embedded");
    expect(
      resolveGptRuntime(
        { plugins: { entries: { codex: { ...UNIT.plugins.entries.codex, enabled: false } } } },
        env,
      ),
    ).toBe("embedded");
    expect(resolveGptRuntime({ ...UNIT, plugins: { ...UNIT.plugins, enabled: false } }, env)).toBe(
      "embedded",
    );
  });

  it("codex renames a ChatGPT-seat key to codex/<id>, same model id", () => {
    expect(toGptRuntimeKey("openai-codex/gpt-6.2-sol", "codex")).toBe("codex/gpt-6.2-sol");
    expect(toGptRuntimeKey("openai-codex/gpt-6.2-astra", "codex")).toBe("codex/gpt-6.2-astra");
    expect(toGptRuntimeProvider("openai-codex", "codex")).toBe("codex");
  });

  it("embedded keeps openai-codex/<id>", () => {
    expect(toGptRuntimeKey("openai-codex/gpt-6.1-terra", "embedded")).toBe(
      "openai-codex/gpt-6.1-terra",
    );
    expect(toGptRuntimeProvider("openai-codex", "embedded")).toBe("openai-codex");
  });

  it("never touches any other key", () => {
    for (const key of [
      "claude-code/claude-opus-5-5",
      "openai/gpt-6.2-sol",
      "codex/gpt-6.2-sol",
      "xai/grok-4.6",
      "openai-codex",
      "openai-codex/",
    ]) {
      expect(toGptRuntimeKey(key, "codex")).toBe(key);
    }
    expect(toGptRuntimeProvider("claude-code", "codex")).toBe("claude-code");
  });

  it("maps back to the board key and finds the twin both ways", () => {
    expect(toGptBoardKey("codex/gpt-6.2-sol")).toBe("openai-codex/gpt-6.2-sol");
    expect(toGptBoardKey("openai-codex/gpt-6.2-sol")).toBe("openai-codex/gpt-6.2-sol");
    expect(toGptBoardKey("claude-code/claude-opus-5-5")).toBe("claude-code/claude-opus-5-5");
    expect(gptRuntimeTwinKey("openai-codex/gpt-6.2-sol")).toBe("codex/gpt-6.2-sol");
    expect(gptRuntimeTwinKey("codex/gpt-6.2-sol")).toBe("openai-codex/gpt-6.2-sol");
    expect(gptRuntimeTwinKey("claude-code/claude-opus-5-5")).toBeUndefined();
  });
});
