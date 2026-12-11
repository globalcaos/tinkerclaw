import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { THALAMUS_ROLE_PAIRS } from "../../shared/thalamus-role-routing.js";
import { createModelSelectionState } from "./model-selection.js";

const billing = vi.hoisted(() => ({ available: new Set<string>() }));
vi.mock("../../infra/usage-snapshot-store.js", async (original) => ({
  ...(await original<typeof import("../../infra/usage-snapshot-store.js")>()),
  getBillingRouteView: (provider: string) => ({
    kind: "subscription",
    availability: billing.available.has(provider) ? "available" : "unverified",
    headroom: provider === "openai-codex" ? 0.9 : 0.1,
  }),
}));

const models = Object.fromEntries(
  Object.values(THALAMUS_ROLE_PAIRS)
    .flat()
    .map((key) => [key, { intelligenceIndex: 60 }]),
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
  vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
  billing.available = new Set(["claude-code", "openai-codex"]);
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["mega", "megachat"],
  ["ticket", "worker"],
  ["master", "worker"],
  ["slave", "slave"],
] as const)("keeps %s Auto within its persisted %s pair", async (key, role) => {
  const state = await createState(`agent:main:tinker:${key}`);
  expect(state.thalamusStrictFallback).toBe(true);
  expect(
    [`${state.provider}/${state.model}`, ...(state.thalamusRoute?.chain ?? [])].sort(),
  ).toEqual([...THALAMUS_ROLE_PAIRS[role]].sort());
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
