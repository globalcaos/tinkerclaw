import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, "..", "openclaw.plugin.json"), "utf-8"));
const props = manifest.configSchema.properties;

describe("manifest", () => {
  it("loads by default, in shadow, with no real situation sent", () => {
    expect(manifest.id).toBe("tinkerclaw-amygdala");
    expect(manifest.enabledByDefault).toBe(true);
    expect(props.mode.default).toBe("shadow");
    expect(props.jev.properties.sendRealSituations.default).toBe(false);
  });
});

describe("parseConfig", () => {
  const cfg = parseConfig(undefined);

  it("defaults match the manifest", () => {
    expect(cfg.mode).toBe(props.mode.default);
    expect(cfg.jev.baseUrl).toBe(props.jev.properties.baseUrl.default);
    expect(cfg.jev.model).toBe(props.jev.properties.model.default);
    expect(cfg.jev.timeoutMs).toBe(props.jev.properties.timeoutMs.default);
    expect(cfg.jev.sendRealSituations).toBe(props.jev.properties.sendRealSituations.default);
    expect(cfg.failClosedOnLevel3).toBe(props.failClosedOnLevel3.default);
    expect(cfg.cost.eurPerUsd).toBe(props.cost.properties.eurPerUsd.default);
    expect(cfg.learn.capsPerWeek).toBe(props.learn.properties.capsPerWeek.default);
    expect(cfg.learn.capsPerDay).toBe(props.learn.properties.capsPerDay.default);
    expect(cfg.learn.autoLoosen).toBe(props.learn.properties.autoLoosen.default);
    expect(cfg.hooks.enabled).toBe(props.hooks.properties.enabled.default);
    const f = props.families.properties;
    expect(cfg.families.safety).toBe(f.safety.default);
    expect(cfg.families["second-opinion"]).toBe(f.secondOpinion.default);
    expect(cfg.families["double-check"]).toBe(f.doubleCheck.default);
    expect(cfg.families.efficiency).toBe(f.efficiency.default);
    expect(cfg.families.personality).toBe(f.personality.default);
  });

  it("real situations stay local and the data dir is the coexistence one by default", () => {
    expect(cfg.jev.sendRealSituations).toBe(false);
    expect(cfg.dataDir.endsWith("/.openclaw/data/amygdala-jev")).toBe(true);
  });

  it("ships no token pointer and has no config token; takes the pointer from config when the owner sets it", () => {
    expect(cfg.jev.tokenHelpUrl).toBeUndefined();
    const c = parseConfig({ jev: { apiKey: "tok", tokenHelpUrl: "https://example.test/t" } });
    expect(c.jev).not.toHaveProperty("apiKey");
    expect(c.jev.tokenHelpUrl).toBe("https://example.test/t");
    expect(parseConfig({ jev: { tokenHelpUrl: 7 } }).jev.tokenHelpUrl).toBeUndefined();
    expect(props.jev.properties).not.toHaveProperty("apiKey");
    expect(props.jev.properties.tokenHelpUrl.default).toBeUndefined();
  });

  // 2026-10-15: the pass review (what Jev let through) has its own cap, counted in turns.
  it("the pass review has its own daily cap, 150 turns by default", () => {
    expect(cfg.review.dailyCap).toBe(props.review.properties.dailyCap.default);
    expect(cfg.review.passDailyCap).toBe(150);
    expect(parseConfig({ review: { passDailyCap: 20 } }).review.passDailyCap).toBe(20);
    expect(parseConfig({ review: { passDailyCap: "many" } }).review.passDailyCap).toBe(150);
  });

  it("takes overrides and ignores wrong-typed values", () => {
    const c = parseConfig({
      mode: "enforce",
      jev: { timeoutMs: "fast", sendRealSituations: true },
      families: { efficiency: true },
    });
    expect(c.mode).toBe("enforce");
    expect(c.jev.timeoutMs).toBe(1000);
    expect(c.jev.sendRealSituations).toBe(true);
    expect(c.families.efficiency).toBe(true);
    expect(parseConfig({ mode: "loud" }).mode).toBe("shadow");
  });
});

describe("selfModification", () => {
  it("defaults to locked, reads unlocked, and treats anything else as locked", () => {
    expect(parseConfig({}).selfModification).toBe("locked");
    expect(parseConfig({ selfModification: "unlocked" }).selfModification).toBe("unlocked");
    expect(parseConfig({ selfModification: "yes" }).selfModification).toBe("locked");
  });
});

// FORK 2026-12-05: the stand-in judge (stand-in.ts).
describe("standIn", () => {
  it("defaults to on with Luna then Grok, 12 s and 30 calls an hour, and never takes a Claude model", () => {
    expect(parseConfig({}).standIn).toEqual({
      mode: "on",
      models: ["openai-codex/gpt-6-luna", "xai/grok-4.7"],
      timeoutMs: 12_000,
      hourlyCap: 30,
    });
    const c = parseConfig({
      standIn: { mode: "off", model: "xai/grok-4.6", timeoutMs: 8000, hourlyCap: 5 },
    });
    expect(c.standIn).toEqual({
      mode: "off",
      models: ["xai/grok-4.6"],
      timeoutMs: 8000,
      hourlyCap: 5,
    });
    expect(
      parseConfig({ standIn: { models: ["claude-code/claude-sonnet-5-5", "xai/grok-4.7"] } })
        .standIn.models,
    ).toEqual(["xai/grok-4.7"]);
    expect(
      parseConfig({ standIn: { model: "claude-code/claude-sonnet-5-5" } }).standIn.models,
    ).toEqual(["openai-codex/gpt-6-luna", "xai/grok-4.7"]);
    expect(parseConfig({ standIn: { mode: "maybe" } }).standIn.mode).toBe("on");
  });
});
