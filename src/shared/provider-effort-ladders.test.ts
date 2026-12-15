import { describe, expect, it } from "vitest";
import { resolveProviderEffortLadder } from "./provider-effort-ladders.js";

// These assertions are the anti-drift mechanism described at the top of
// provider-effort-ladders.ts. Each one mirrors a provider plugin's declared
// thinking profile; if a plugin changes its ladder, the corresponding case here
// should be updated IN THE SAME CHANGE, because the chart draws whatever this
// module says and a stale row becomes a picture that lies.

describe("xAI grok-4.6 has a real reasoning_effort ladder", () => {
  it("is low/medium/high/xhigh — the vendor page, not the stale plugin", () => {
    const l = resolveProviderEffortLadder("xai", "grok-4.6");
    expect(l.kind).toBe("graded");
    expect(l.levels).toEqual(["low", "medium", "high", "xhigh"]);
  });
  it("grok-4.7 shares the 4.6 ladder — catalog 2026-09-22 lists xhigh/high/medium/low", () => {
    const l = resolveProviderEffortLadder("xai", "grok-4.7");
    expect(l.kind).toBe("graded");
    expect(l.levels).toEqual(["low", "medium", "high", "xhigh"]);
  });
  it("grok-4.5 stops at high — xhigh is treated as high", () => {
    expect(resolveProviderEffortLadder("xai", "grok-4.5").levels).toEqual([
      "low",
      "medium",
      "high",
    ]);
  });
  it("older grok stays none", () => {
    expect(resolveProviderEffortLadder("xai", "grok-4").kind).toBe("none");
  });
});

describe("binary-thinking providers stay a switch except the 2026-08-27 graded models", () => {
  it("GLM-5.2 is still a switch", () => {
    expect(resolveProviderEffortLadder("zai", "glm-5.2").kind).toBe("binary");
  });
  it("GLM-5.3 is low/high/max, thinking always on", () => {
    expect(resolveProviderEffortLadder("zai", "glm-5.3").levels).toEqual(["low", "high", "max"]);
  });
  it("Kimi K3 is low/high/max, thinking always on", () => {
    expect(resolveProviderEffortLadder("moonshot", "kimi-k3").levels).toEqual([
      "low",
      "high",
      "max",
    ]);
  });
});

describe("Anthropic", () => {
  it("gives Opus 5 / Fable 5 / Sonnet 5 / Opus 4.8 / Opus 4.7 the vendor low→max ladder", () => {
    expect(resolveProviderEffortLadder("claude-code", "claude-opus-5").levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveProviderEffortLadder("claude-code", "claude-opus-4-7").levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("Sonnet 4.6 has max but not xhigh", () => {
    expect(resolveProviderEffortLadder("claude-code", "claude-sonnet-4-6").levels).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
  });
});

describe("OpenAI GPT-5.6 has max; older xhigh stays an allow-list", () => {
  it("grants xhigh to gpt-5.4", () => {
    expect(resolveProviderEffortLadder("openai", "gpt-5.4").levels).toContain("xhigh");
  });

  it("gives GPT-5.6 low→max including xhigh and max", () => {
    expect(resolveProviderEffortLadder("openai", "gpt-5.6-sol").levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});

describe("GPT-6 family: low→max, no minimal (seat probe 2026-12-13)", () => {
  const ids = [
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
  ];
  for (const provider of ["openai-codex", "openai", "codex"]) {
    it(`gives every GPT-6 model on ${provider} low·medium·high·xhigh·max`, () => {
      for (const id of ids) {
        expect(resolveProviderEffortLadder(provider, id).levels).toEqual([
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ]);
      }
    });
  }

  it("reaches GPT-6 through OpenRouter's openai/ vendor prefix", () => {
    expect(resolveProviderEffortLadder("openrouter", "openai/gpt-6.3-astra").levels).toContain(
      "max",
    );
  });

  it("does not catch a gpt-60 or a gpt-5 id", () => {
    expect(resolveProviderEffortLadder("openai-codex", "gpt-5.4").levels).not.toContain("max");
    expect(resolveProviderEffortLadder("openai-codex", "gpt-60").levels).toContain("minimal");
  });
});

describe("the re-seller's ladder wins over the lab's", () => {
  it("gives a Claude model served by Copilot the Copilot ladder", () => {
    const l = resolveProviderEffortLadder("github-copilot", "claude-opus-4.7");
    // Copilot's list has no claude entry, so no xhigh — and crucially NOT
    // Anthropic's Opus-4.7 xhigh+max ladder.
    expect(l.levels).toEqual(["minimal", "low", "medium", "high"]);
  });
});

describe("Google", () => {
  it("gives Gemini 3 Pro only low and high", () => {
    expect(resolveProviderEffortLadder("google", "gemini-3-pro").levels).toEqual(["low", "high"]);
  });

  it("never plots adaptive, because the model picks that budget itself", () => {
    for (const id of ["gemini-3-pro", "gemini-2.5-flash"]) {
      expect(resolveProviderEffortLadder("google", id).levels).not.toContain("adaptive");
    }
  });
});

describe("the catalog tail", () => {
  it("returns unknown rather than a default ladder", () => {
    const l = resolveProviderEffortLadder("openrouter", "qwen/qwen3.8-max");
    expect(l.kind).toBe("unknown");
    expect(l.levels).toEqual([]);
  });

  it("forwards an OpenRouter Kimi K3 id to Moonshot's vendor ladder", () => {
    expect(resolveProviderEffortLadder("openrouter", "moonshotai/kimi-k3").levels).toEqual([
      "low",
      "high",
      "max",
    ]);
  });
});

describe("OpenRouter forwards a named lab's vendor ladder", () => {
  it("gives an OpenRouter Claude the Anthropic effort table, not a guess", () => {
    expect(resolveProviderEffortLadder("openrouter", "anthropic/claude-opus-4-7").levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
  it("still refuses to invent a ladder for a lab we have no page for", () => {
    expect(resolveProviderEffortLadder("openrouter", "qwen/qwen3.8-max").kind).toBe("unknown");
  });
});

// FORK 2026-09-02 — point releases of the 5 class. The `(?![.\d])` lookahead is there
// so `opus-4-7` cannot swallow an `opus-4-70`, but it also blocked every POINT
// RELEASE, sending Claude Fable 5.1 to the minimal→high base. That cost it `xhigh`
// and `max` — the two rungs AA scores highest on the entire board (64.8016, 65.6529)
// — and handed it a `minimal` rung Anthropic does not expose for this class.
describe("Anthropic point releases keep their class ladder", () => {
  it("gives Claude Fable 5.1 the 5-class ladder, xhigh and max included", () => {
    const l = resolveProviderEffortLadder("anthropic", "claude-fable-5.1");
    expect(l.kind).toBe("graded");
    expect(l.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(l.levels).not.toContain("minimal");
  });

  it("resolves the same through the OpenRouter route we actually reach it on", () => {
    const l = resolveProviderEffortLadder("openrouter", "openrouter/anthropic/claude-fable-5.1");
    expect(l.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("leaves Fable 5 and the 4.6 class exactly as they were", () => {
    expect(resolveProviderEffortLadder("claude-code", "claude-fable-5").levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveProviderEffortLadder("claude-code", "claude-sonnet-4-6").levels).not.toContain(
      "xhigh",
    );
  });

  it("gives Claude Opus 5.5 the 5-class ladder, not the lookahead-blocked base", () => {
    const l = resolveProviderEffortLadder("claude-code", "claude-opus-5-5");
    expect(l.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(l.levels).not.toContain("minimal");
  });

  it("gives Claude Sonnet 5.5 the 5-class ladder, not the lookahead-blocked base", () => {
    const l = resolveProviderEffortLadder("claude-code", "claude-sonnet-5-5");
    expect(l.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(l.levels).not.toContain("minimal");
  });
});
