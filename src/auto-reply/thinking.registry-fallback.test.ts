import { afterEach, describe, expect, it } from "vitest";
import {
  formatThinkingLevels,
  isThinkingLevelSupported,
  resolveSupportedThinkingLevel,
} from "./thinking.js";

// No mock: this drives the REAL shared resolver that sessions-patch (stored level),
// get-reply-run and agent-command (per-turn level) all call. The plugin registry state
// lives on globalThis; these tests set it to the two shapes seen when the active
// registry cannot answer for openai-codex: empty, and a provider entry without hooks.
const STATE = Symbol.for("openclaw.pluginRegistryState");
type State = { activeRegistry?: unknown };
const globalState = globalThis as typeof globalThis & { [STATE]?: State };
const saved = globalState[STATE];

function setProviders(providers: Array<Record<string, unknown>> | null) {
  globalState[STATE] = {
    ...saved,
    activeRegistry: providers ? { providers: providers.map((provider) => ({ provider })) } : null,
  };
}

afterEach(() => {
  globalState[STATE] = saved;
});

const REGISTRY_SHAPES = [
  ["no active registry", null],
  ["registry with a hook-less openai-codex entry", [{ id: "openai-codex" }]],
] as const;

describe.each(REGISTRY_SHAPES)("openai-codex effort when %s", (_name, providers) => {
  it.each(["gpt-6.3-astra", "gpt-6-luna", "gpt-6.2-sol", "gpt-5.6-terra"])(
    "%s keeps max and xhigh (stored and per turn)",
    (model) => {
      setProviders(providers ? [...providers] : null);
      for (const level of ["max", "xhigh"] as const) {
        expect(isThinkingLevelSupported({ provider: "openai-codex", model, level })).toBe(true);
        expect(resolveSupportedThinkingLevel({ provider: "openai-codex", model, level })).toBe(
          level,
        );
      }
      expect(formatThinkingLevels("openai-codex", model, "|")).toContain("max");
    },
  );

  it("gpt-6 offers no minimal and keeps off", () => {
    setProviders(providers ? [...providers] : null);
    const model = "gpt-6.3-astra";
    expect(isThinkingLevelSupported({ provider: "openai-codex", model, level: "minimal" })).toBe(
      false,
    );
    expect(isThinkingLevelSupported({ provider: "openai-codex", model, level: "off" })).toBe(true);
  });

  it("openai and codex routes get the same gpt-6 ladder", () => {
    setProviders(providers ? [...providers] : null);
    for (const provider of ["openai", "codex"]) {
      expect(
        resolveSupportedThinkingLevel({ provider, model: "gpt-6.3-astra", level: "max" }),
      ).toBe("max");
    }
  });

  it("gpt-5.5 still clamps max below max", () => {
    setProviders(providers ? [...providers] : null);
    expect(
      resolveSupportedThinkingLevel({ provider: "openai-codex", model: "gpt-5.5", level: "max" }),
    ).not.toBe("max");
  });

  it("other providers are unchanged (base ladder, max clamps to high)", () => {
    setProviders(providers ? [...providers] : null);
    for (const [provider, model] of [
      ["anthropic", "claude-opus-4-8"],
      ["ollama", "qwen4"],
      ["google", "gemini-3-pro"],
    ]) {
      expect(resolveSupportedThinkingLevel({ provider, model, level: "max" })).toBe("high");
    }
  });
});

describe("explicit provider profile still wins", () => {
  it("a registered openai-codex profile without max clamps max", () => {
    setProviders([
      {
        id: "openai-codex",
        resolveThinkingProfile: () => ({
          levels: [{ id: "off" }, { id: "low" }, { id: "medium" }, { id: "high" }],
        }),
      },
    ]);
    expect(
      resolveSupportedThinkingLevel({
        provider: "openai-codex",
        model: "gpt-6.3-astra",
        level: "max",
      }),
    ).toBe("high");
  });
});
