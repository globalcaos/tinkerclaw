import type { SupplyId, SupplyState, ThalamusBoardLike } from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { createLeafResolver } from "../src/leaf-resolver.js";

// QUOTA SHARE (owner order 2026-12-21): a helper role draws on its own pair, Opus and Astra for a worker. Astra is in
// the reserved set (it keeps the main turn's dial from drifting onto it), and that filter used to drop it from the
// role's own pair too: ordinary work got NO model while Claude cooled down, though Astra had room (gc-latent-b2
// LATER.md item 1, 2026-12-22). The four cells of that table.

const OPUS = "claude-code/claude-opus-5-5";
const ASTRA = "openai-codex/gpt-6.3-astra";
const FABLE = "claude-code/claude-fable-5-2";

const seat = (id: SupplyId): SupplyState =>
  ({
    id,
    kind: "subscription",
    windows: [],
    spent: false,
    shadow: 0,
    ballistic: false,
  }) as SupplyState;

// As on the live board: one row per effort the model offers.
const rows = (keys: string[]) =>
  keys.flatMap((key) =>
    ["medium", "high", "max"].map((effort) => ({
      key,
      effort,
      smart: 50,
      cost: 1,
      basis: "measured" as const,
    })),
  );

const board = (claudeCooling: boolean): ThalamusBoardLike => ({
  rungs: rows([OPUS, ASTRA, FABLE]),
  roleRungs: () => rows([OPUS, ASTRA]),
  supplies: new Map<SupplyId, SupplyState>([
    ["openai", seat("openai")],
    ["anthropic", seat("anthropic")],
  ]),
  contextWindowFor: () => undefined,
  dialIdx: 3,
  ...(claudeCooling ? { cooling: new Set<SupplyId>(["anthropic"]) } : {}),
  builtAtMs: 0,
});

const resolve = (claudeCooling: boolean, prompt: string) =>
  createLeafResolver({
    cfg: () => parseConfig({ mode: "enforce", enforce: { ownModelChoices: true } }),
    board: () => board(claudeCooling),
    priceUnit: (() => undefined) as never,
    now: () => 1,
    record: () => {},
  }).resolve({ prompt, role: "worker", site: "subagent" });

describe("a worker's own pair on Auto", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ordinary work while Claude has room: one of the pair", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    expect([OPUS, ASTRA]).toContain(resolve(false, "Write the summary of the report")?.model);
  });

  it("ordinary work while Claude cools down: Astra, never nothing", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    const choice = resolve(true, "Write the summary of the report");
    expect(choice?.model).toBe(ASTRA);
    expect(choice?.thinking).toBe("max");
  });

  it("code while Claude has room or cools down: Astra at max", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    for (const cooling of [false, true]) {
      const choice = resolve(cooling, "Implement the patch");
      expect(choice?.model).toBe(ASTRA);
      expect(choice?.thinking).toBe("max");
    }
  });

  it("still never offers a reserved model from outside the role's own pair", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    expect(resolve(true, "Write the summary of the report")?.model).not.toBe(FABLE);
  });
});

describe("costed leaf pairs", () => {
  afterEach(() => vi.unstubAllEnvs());
  const luna = "openai-codex/gpt-6-luna";
  const haiku = "claude-code/claude-haiku-5-5";
  const sonnet = "claude-code/claude-sonnet-5-6";
  function pick(prompt: string, cooling: boolean, extra = false, previousModel?: string) {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    const full = board(false);
    full.roleRungs = () =>
      rows([OPUS, ASTRA, luna, haiku, sonnet, FABLE]).map((r) => ({
        ...r,
        extraUsage: extra && (r.key === haiku || r.key === OPUS),
      }));
    if (cooling) full.cooling = new Set(["openai"]);
    return createLeafResolver({
      cfg: () => parseConfig({ mode: "enforce", enforce: { ownModelChoices: true } }),
      board: () => full,
      priceUnit: (() => undefined) as never,
      now: () => 1,
      record: () => {},
    }).resolve({ role: "slave", prompt, site: "subagent", reserve: false, previousModel });
  }
  it("does not invent an Opus pick when only paid overage remains for code", () => {
    expect(pick("Implement the patch", false, true)?.model).toBe(ASTRA);
    expect(pick("Implement the patch", true, false)?.model).toBe(OPUS);
    expect(pick("Implement the patch", true, true)).toBeUndefined();
  });
  it("checks cooling and included capacity before offering a mechanical task", () => {
    expect(pick("Extract dates: May 3", false)?.model).toBe(luna);
    expect(pick("Extract dates: May 3", true)?.model).toBe(haiku);
    expect(pick("Extract dates: May 3", true, true)).toBeUndefined();
    expect(pick("Summarize this: A pear is green.", true)?.model).toBe(sonnet);
    expect(pick("Retry the failed extraction", true)?.model).toBe(OPUS);
    // The original leaf declared a file write. Only its strong model survives into a re-pick.
    expect(pick("Extract dates: May 3", true, false, ASTRA)?.model).toBe(OPUS);
  });
});
