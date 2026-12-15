import { describe, expect, it } from "vitest";
import { pickCronAutoModel } from "./thalamus-cron-auto.js";
import type { FrontierRung } from "./thalamus-frontier.js";
import { supplyStateFrom, type SupplyId, type SupplyState } from "./thalamus-supply.js";

const H = 3600_000;
const D = 24 * H;
// 2026-12-13 11:54 Madrid, the brief's measurement.
const NOW = Date.parse("2026-12-13T10:54:00Z");

const rung = (key: string, effort: string, smart: number, cost: number): FrontierRung => ({
  key,
  effort,
  smart,
  cost,
  basis: "measured",
});

const BOARD: FrontierRung[] = [
  rung("xai/grok-4.6", "medium", 42.8, 0.5),
  rung("xai/grok-4.6", "high", 44.3, 0.7),
  rung("openai-codex/gpt-6.1-terra", "high", 42.5, 0.4),
  rung("openai-codex/gpt-6.1-terra", "xhigh", 45.3, 0.6),
  rung("claude-code/claude-sonnet-5-5", "high", 41.5, 1),
  rung("claude-code/claude-sonnet-5-5", "xhigh", 49.9, 1.6),
  rung("claude-code/claude-opus-5-5", "medium", 48.3, 2),
  rung("claude-code/claude-opus-5-5", "high", 51.8, 2.8),
  rung("openrouter/moonshotai/kimi-k3", "high", 44, 0.3),
];

function supplies(o: {
  claudeWeek: number;
  claudeReset: number;
  gptWeek: number;
  gptReset: number;
  xaiWeek: number;
  xaiReset: number;
}): Map<SupplyId, SupplyState> {
  return new Map<SupplyId, SupplyState>([
    [
      "anthropic",
      supplyStateFrom(
        "anthropic",
        [{ label: "7-day", usedPercent: o.claudeWeek, resetAtMs: o.claudeReset }],
        NOW,
      ),
    ],
    [
      "openai",
      supplyStateFrom(
        "openai",
        [{ label: "Weekly", usedPercent: o.gptWeek, resetAtMs: o.gptReset }],
        NOW,
      ),
    ],
    [
      "xai",
      supplyStateFrom(
        "xai",
        [{ label: "Weekly", usedPercent: o.xaiWeek, resetAtMs: o.xaiReset }],
        NOW,
      ),
    ],
  ]);
}

// The 11:54 board: Claude 19 % reset 12-19 06:00Z, ChatGPT 17 % reset 12-19 04:13Z, xAI spent until 12-14 12:57Z.
const MEASURED = supplies({
  claudeWeek: 19,
  claudeReset: Date.parse("2026-12-19T06:00:00Z"),
  gptWeek: 17,
  gptReset: Date.parse("2026-12-19T04:13:00Z"),
  xaiWeek: 100,
  xaiReset: Date.parse("2026-12-14T12:57:00Z"),
});

describe("pickCronAutoModel", () => {
  it("skips spent Grok and the metered supply, and gives the run to the supply furthest behind pace", () => {
    const p = pickCronAutoModel({ rungs: BOARD, supplies: MEASURED });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    // ChatGPT is 17 % used with less of its week elapsed than Claude's 19 %… so compare the measured shadows.
    const gpt = MEASURED.get("openai")!.shadow;
    const claude = MEASURED.get("anthropic")!.shadow;
    expect(p.supply).toBe(gpt <= claude ? "openai" : "anthropic");
    expect(p.referenceSmart).toBeCloseTo(44.3, 1);
    expect(p.reason).toMatch(/^cron-auto pace: /);
    expect(p.reason).toContain("xai spent");
    expect(p.reason).not.toContain("kimi");
    expect(p.rung.key).not.toContain("openrouter");
    expect(p.rung.key).not.toContain("xai/");
  });

  it("inside the winning supply takes the rung closest to the reference", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: supplies({
        claudeWeek: 60,
        claudeReset: NOW + 3 * D,
        gptWeek: 5,
        gptReset: NOW + 3 * D,
        xaiWeek: 100,
        xaiReset: NOW + D,
      }),
    });
    expect(p.ok && `${p.rung.key}@${p.rung.effort}`).toBe("openai-codex/gpt-6.1-terra@xhigh");
  });

  it("moves to Claude when ChatGPT is ahead of pace and Claude behind", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: supplies({
        claudeWeek: 5,
        claudeReset: NOW + 3 * D,
        gptWeek: 80,
        gptReset: NOW + 3 * D,
        xaiWeek: 100,
        xaiReset: NOW + D,
      }),
    });
    // Sonnet high (−2.8) is closer to 44.3 than Opus medium (+4.0); Sonnet xhigh and Opus high are outside ±4.
    expect(p.ok && `${p.rung.key}@${p.rung.effort}`).toBe("claude-code/claude-sonnet-5-5@high");
    expect(p.ok && p.reason).toMatch(/anthropic -\d+(\.\d)? pts vs openai \+/);
  });

  it("gives the run back to Grok once its week resets and it is the furthest behind", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: supplies({
        // Both ahead of an even pace (70 % used, 4 of 7 days gone); Grok's fresh week is level.
        claudeWeek: 70,
        claudeReset: NOW + 3 * D,
        gptWeek: 70,
        gptReset: NOW + 3 * D,
        xaiWeek: 0,
        xaiReset: NOW + 7 * D - H,
      }),
    });
    expect(p.ok && `${p.rung.key}@${p.rung.effort}`).toBe("xai/grok-4.6@high");
  });

  it("never runs a cooling supply", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: MEASURED,
      cooling: new Set(["openai"]),
    });
    expect(p.ok && p.supply).toBe("anthropic");
    expect(p.ok && p.reason).toContain("openai cooling");
  });

  it("refuses rather than fall back to a metered route", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: MEASURED,
      cooling: new Set(["openai", "anthropic"]),
    });
    expect(p.ok).toBe(false);
    expect(p.ok ? "" : p.reason).toMatch(/no subscription model can run now/);
  });

  it("takes the single closest rung when nothing is inside the band", () => {
    const p = pickCronAutoModel({ rungs: BOARD, supplies: MEASURED, band: 0.1 });
    expect(p.ok && p.inBand).toBe(false);
    expect(p.ok && p.reason).toContain("none in band");
  });

  it("honours another reference", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: MEASURED,
      reference: "claude-code/claude-opus-5-5@high",
      band: 1,
    });
    expect(p.ok && `${p.rung.key}@${p.rung.effort}`).toBe("claude-code/claude-opus-5-5@high");
  });

  it("skips a row the runner would step down, so the reason names the effort that runs", () => {
    const p = pickCronAutoModel({
      rungs: BOARD,
      supplies: supplies({
        claudeWeek: 60,
        claudeReset: NOW + 3 * D,
        gptWeek: 5,
        gptReset: NOW + 3 * D,
        xaiWeek: 100,
        xaiReset: NOW + D,
      }),
      supportsEffort: (_key, effort) => effort !== "xhigh",
    });
    expect(p.ok && `${p.rung.key}@${p.rung.effort}`).toBe("openai-codex/gpt-6.1-terra@high");
  });
});
