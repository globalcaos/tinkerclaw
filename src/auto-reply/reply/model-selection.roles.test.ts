import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearOrcaBiasCache } from "../../infra/orca-bias-store.js";
import { resetPhaseLedger } from "../../shared/thalamus-phase-hold.js";
import { THALAMUS_ROLE_PAIRS } from "../../shared/thalamus-role-routing.js";
import { createModelSelectionState } from "./model-selection.js";

const billing = vi.hoisted(() => ({
  available: new Set<string>(),
  windows: undefined as undefined | Record<string, unknown[]>,
}));
vi.mock("../../infra/usage-snapshot-store.js", async (original) => ({
  ...(await original<typeof import("../../infra/usage-snapshot-store.js")>()),
  getUsageSnapshot: () => (billing.windows ? { windows: billing.windows } : null),
  getBillingRouteView: (provider: string) => ({
    kind: "subscription",
    availability: billing.available.has(provider) ? "available" : "unverified",
    headroom: provider === "openai-codex" ? 0.9 : 0.1,
  }),
}));

const FABLE = "claude-code/claude-fable-5-2";
const OPUS = "claude-code/claude-opus-5-5";
const ASTRA = "openai-codex/gpt-6.3-astra";
let stateDir = "";
const models = Object.fromEntries(
  [...Object.values(THALAMUS_ROLE_PAIRS).flat(), FABLE].map((key) => [
    key,
    { intelligenceIndex: 60 },
  ]),
);
const cfg: OpenClawConfig = { agents: { defaults: { models } } };
const createState = (
  sessionKey: string,
  extra?: Partial<Parameters<typeof createModelSelectionState>[0]>,
) =>
  createModelSelectionState({
    cfg,
    agentCfg: cfg.agents?.defaults,
    sessionKey,
    provider: "claude-code",
    defaultProvider: "claude-code",
    model: "claude-opus-5-5",
    defaultModel: "claude-opus-5-5",
    hasModelDirective: false,
    promptText: "List the results",
    ...extra,
  });

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "thalamus-chat-role-"));
  stateDir = dir;
  const state = join(dir, "state.json");
  writeFileSync(
    state,
    JSON.stringify({
      choices: {
        "areas:book": JSON.stringify({
          on: true,
          areas: [{ id: "work" }],
          roots: { work: "tinker:mega" },
          chats: { "agent:main:tinker:ticket": "work" },
        }),
        "loop:chains": JSON.stringify([
          { master: "a", slave: "b", masterKey: "tinker:master", slaveKey: "tinker:slave" },
        ]),
      },
    }),
  );
  vi.stubEnv("TINKER_UI_STATE", state);
  vi.stubEnv("OPENCLAW_THALAMUS_COOLING_FILE", join(dir, "cooling.json"));
  vi.stubEnv("OPENCLAW_THALAMUS_ROUTING", "on");
  vi.stubEnv("OPENCLAW_THALAMUS_DEFAULTS_FILE", join(dir, "defaults.json"));
  vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "openai");
  writeFileSync(
    join(dir, "defaults.json"),
    JSON.stringify({ default: { model: FABLE }, smart: { model: FABLE } }),
  );
  vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
  billing.available = new Set(["claude-code", "openai-codex"]);
  billing.windows = undefined;
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["mega", "megachat"],
  ["ticket", "worker"],
  ["master", "worker"],
  ["slave", "slave"],
] as const)("runs %s Auto on Opus then the persisted %s alternatives", async (key, role) => {
  const state = await createState(`agent:main:tinker:${key}`);
  expect(state.thalamusStrictFallback).toBe(true);
  expect(`${state.provider}/${state.model}`).toBe(OPUS);
  expect(
    [`${state.provider}/${state.model}`, ...(state.thalamusRoute?.chain ?? [])].sort(),
  ).toEqual([...new Set([OPUS, ...THALAMUS_ROLE_PAIRS[role]])].sort());
});

it("uses a single verified seat and falls through to ordinary Auto if neither seat is verified", async () => {
  billing.available.delete("claude-code");
  const available = await createState("tinker:slave");
  expect(available.provider).toBe("openai-codex");
  expect(available.thalamusRoute?.chain).toEqual([]);
  billing.available.clear();
  // A role pair is a preference, never a dead end: with no pair model available the chat takes the
  // ordinary Auto path (GPT, then Claude, then Grok) instead of ending the turn with a refusal.
  for (const key of ["tinker:slave", "tinker:mega", "tinker:master"]) {
    const none = await createState(key);
    expect(none.thalamusNoCapacity).toBeUndefined();
    expect(none.thalamusStrictFallback).toBeUndefined();
  }
  expect((await createState("tinker:unbound")).thalamusNoCapacity).toBeUndefined();
});

it("preserves a user pin but ignores an old automatic override", async () => {
  const override = { providerOverride: "claude-code", modelOverride: "claude-opus-5-5" };
  const pinned = await createState("tinker:slave", {
    sessionEntry: { ...override, modelOverrideSource: "user" } as never,
  });
  expect(pinned.model).toBe("claude-opus-5-5");
  expect(pinned.thalamusStrictFallback).toBeUndefined();
  const auto = await createState("tinker:slave", {
    sessionEntry: { ...override, modelOverrideSource: "auto" } as never,
  });
  expect(auto.thalamusStrictFallback).toBe(true);
});

it("prefers eligible Opus on ordinary Auto and leaves an explicit Fable pin alone", async () => {
  const state = await createState("tinker:unbound", {
    provider: "openai-codex",
    model: "gpt-6.2-sol",
  });
  expect(`${state.provider}/${state.model}`).toBe(OPUS);
  expect(state.thalamusRoute?.chain).not.toContain(FABLE);
  const pinned = await createState("tinker:mega", {
    sessionEntry: {
      providerOverride: "claude-code",
      modelOverride: "claude-fable-5-2",
      modelOverrideSource: "user",
    } as never,
  });
  expect(`${pinned.provider}/${pinned.model}`).toBe(FABLE);
  expect(pinned.thalamusAutoChat).toBeUndefined();
});

// 2026-12-13 (the architect 09:00/09:01): Auto follows the picker row of the bias in force, model AND effort.
const setRows = (biasIdx: number) => {
  writeFileSync(
    join(stateDir, "defaults.json"),
    JSON.stringify({
      smart: { model: ASTRA, effort: "high" },
      default: { model: OPUS, effort: "medium" },
      budget: { model: "claude-code/claude-sonnet-5-5", effort: "medium" },
    }),
  );
  writeFileSync(join(stateDir, "bias.json"), JSON.stringify({ biasIdx, ts: 1 }));
  vi.stubEnv("OPENCLAW_ORCA_BIAS_FILE", join(stateDir, "bias.json"));
  clearOrcaBiasCache();
};

it.each(["mega", "ticket", "slave"])(
  "runs %s Auto on the Smart row's model and effort",
  async (key) => {
    setRows(6);
    const state = await createState(`agent:main:tinker:${key}`, {
      promptText: "List the results",
    });
    expect(`${state.provider}/${state.model}`).toBe(ASTRA);
    expect(state.thalamusRoute?.effort).toBe("high");
    expect(state.thalamusRoute?.reason).toContain("smart row");
    expect(state.thalamusStrictFallback).toBe(true);
  },
);

it("keeps the Default row's Opus at its row effort, whatever the task asks", async () => {
  setRows(3);
  const state = await createState("agent:main:tinker:mega", {
    promptText: "Debug a concurrency regression",
  });
  expect(`${state.provider}/${state.model}`).toBe(OPUS);
  expect(state.thalamusRoute?.effort).toBe("medium");
});

it("falls back to a subscription model and says so when the row's model cannot run", async () => {
  setRows(6);
  billing.available.delete("openai-codex");
  const state = await createState("agent:main:tinker:mega");
  expect(`${state.provider}/${state.model}`).toBe(OPUS);
  expect(state.thalamusRoute?.reason).toContain("cannot run now");
  expect(state.thalamusStrictFallback).toBe(true);
});

// 2026-12-13 13:39: ticket chats choose inside the worker pair by supply pace; mega-chats and chain masters keep the row.
it("runs a ticket on the pair member furthest behind its pace, and leaves the mega-chat and master on the row", async () => {
  setRows(3);
  const week = 7 * 24 * 3600 * 1000;
  const resetAtMs = Date.now() + week / 2;
  billing.windows = {
    "claude-code": [{ label: "7-day", usedPercent: 70, resetAtMs }],
    "openai-codex": [{ label: "7-day", usedPercent: 30, resetAtMs }],
  };
  const ticket = await createState("agent:main:tinker:ticket");
  expect(`${ticket.provider}/${ticket.model}`).toBe("openai-codex/gpt-6.2-sol");
  expect(ticket.thalamusRoute?.reason).toMatch(/^pace: openai -20 pts vs anthropic \+20 pts → /);
  for (const key of ["mega", "master"]) {
    const state = await createState(`agent:main:tinker:${key}`);
    expect(`${state.provider}/${state.model}`).toBe(OPUS);
    expect(state.thalamusRoute?.reason).toContain("default row");
  }
});

it("keeps a warm worker chat on its model when the row model comes back mid-phase, and re-picks once cold", async () => {
  resetPhaseLedger();
  billing.available.delete("claude-code");
  const first = await createState("agent:main:tinker:ticket");
  expect(first.provider).toBe("openai-codex");
  billing.available.add("claude-code");
  const ranOn = { modelProvider: first.provider, model: first.model, totalTokens: 120_000 };
  const warm = await createState("agent:main:tinker:ticket", {
    sessionEntry: { ...ranOn, endedAt: Date.now() - 60_000 } as never,
  });
  expect(`${warm.provider}/${warm.model}`).toBe(`${first.provider}/${first.model}`);
  expect(warm.thalamusRoute?.reason).toContain("phase continues");
  const cold = await createState("agent:main:tinker:ticket", {
    sessionEntry: { ...ranOn, endedAt: Date.now() - 10 * 60_000 } as never,
  });
  expect(`${cold.provider}/${cold.model}`).toBe(OPUS);
});
