import {
  resolveGptRuntime,
  type SupplyId,
  type SupplyState,
  type ThalamusBoardLike,
} from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { createLeafResolver, pacePeerLeaf, peerFirstLeaf } from "../src/leaf-resolver.js";

// GPT first for workers (2026-12-08 18:27): a worker Thalamus prices on Claude runs on its GPT peer when that seat is
// open; otherwise the Claude pick stands as the fallback.

const OPUS = "claude-code/claude-opus-5-5";
const SOL = "openai-codex/gpt-6.2-sol";
const SONNET = "claude-code/claude-sonnet-5-5";
const TERRA = "openai-codex/gpt-6.1-terra";
const HAIKU = "claude-code/claude-haiku-5-5";

const board = (
  opts: { spent?: boolean; cooling?: boolean; rungs?: string[] } = {},
): ThalamusBoardLike => ({
  rungs: (opts.rungs ?? [OPUS, SOL, SONNET, TERRA, HAIKU]).flatMap((key) =>
    ["medium", "high"].map((effort) => ({
      key,
      effort,
      smart: 50,
      cost: 1,
      basis: "measured" as const,
    })),
  ),
  supplies: new Map<SupplyId, SupplyState>([
    ["openai", { id: "openai", spent: opts.spent ?? false } as unknown as SupplyState],
  ]),
  contextWindowFor: () => undefined,
  dialIdx: 3,
  ...(opts.cooling ? { cooling: new Set<SupplyId>(["openai"]) } : {}),
  builtAtMs: 0,
});

describe("peerFirstLeaf", () => {
  it("moves Opus to Sol and Sonnet to Terra at the same effort", () => {
    expect(peerFirstLeaf(OPUS, "high", board(), "openai")).toEqual({
      key: SOL,
      effort: "high",
      from: OPUS,
    });
    expect(peerFirstLeaf(SONNET, "medium", board(), "openai")).toEqual({
      key: TERRA,
      effort: "medium",
      from: SONNET,
    });
  });

  it("keeps Claude when the GPT seat is spent, cooling or off the board, and for a model with no peer", () => {
    expect(peerFirstLeaf(OPUS, "high", board({ spent: true }), "openai")).toBeUndefined();
    expect(peerFirstLeaf(OPUS, "high", board({ cooling: true }), "openai")).toBeUndefined();
    expect(peerFirstLeaf(OPUS, "high", board({ rungs: [OPUS] }), "openai")).toBeUndefined();
    expect(peerFirstLeaf(HAIKU, "medium", board(), "openai")).toBeUndefined();
  });

  it("does nothing with no first seat, or for a pick already on it", () => {
    expect(peerFirstLeaf(OPUS, "high", board(), undefined)).toBeUndefined();
    expect(peerFirstLeaf(SOL, "high", board(), "openai")).toBeUndefined();
  });
});

// OFFLOAD v2 (2026-12-08): a GPT leaf runs on the codex app-server unit as `codex/<id>` unless
// OPENCLAW_GPT_RUNTIME=embedded; the record keeps the board's key, and a Claude pick is untouched.
describe("leaf runtime for a GPT pick", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const UNIT = {
    plugins: {
      entries: {
        codex: { config: { appServer: { transport: "websocket", url: "ws://127.0.0.1:4731" } } },
      },
    },
  };
  const resolverFor = (records: unknown[], gatewayCfg: unknown = UNIT) =>
    createLeafResolver({
      cfg: () =>
        parseConfig({
          mode: "enforce",
          enforce: { ownModelChoices: true },
          orchestrate: { allowedLeafProviders: ["claude-code", "openai-codex"] },
        }),
      board: () => board(),
      priceUnit: (() => ({ chosen: { rung: { key: OPUS, effort: "high" }, price: 1 } })) as never,
      now: () => 1,
      record: (row) => records.push(row),
      gptRuntime: () => resolveGptRuntime(gatewayCfg as never),
    });

  it("hands back codex/<id> when the app-server unit is configured and records the board key", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "");
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "openai");
    const records: { model?: string }[] = [];
    const choice = resolverFor(records).resolve({
      prompt: "implement the parser",
      site: "subagent",
    });
    expect(choice).toEqual({ model: "codex/gpt-6.2-sol", thinking: "high" });
    expect(records[0]?.model).toBe(SOL);
  });

  it("keeps openai-codex/<id> when OPENCLAW_GPT_RUNTIME=embedded", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "openai");
    const choice = resolverFor([]).resolve({ prompt: "implement the parser", site: "subagent" });
    expect(choice?.model).toBe(SOL);
  });

  it("keeps openai-codex/<id> when the app-server unit is not configured", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "codex");
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "openai");
    const choice = resolverFor([], {}).resolve({
      prompt: "implement the parser",
      site: "subagent",
    });
    expect(choice?.model).toBe(SOL);
  });

  it("leaves a Claude pick exactly as picked", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "codex");
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "anthropic");
    const choice = resolverFor([]).resolve({ prompt: "implement the parser", site: "subagent" });
    expect(choice?.model).toBe(OPUS);
  });
});

// PACE (2026-12-13 13:39): with no fixed first seat, a leaf runs on its peer only when the peer's supply is further
// behind its even pace; the pace line goes to the feed either way.
const paced = (
  openai: number | undefined,
  anthropic: number | undefined,
  extra: { spent?: boolean } = {},
) => {
  const b = board({ spent: extra.spent });
  const seat = (id: SupplyId, shadow: number | undefined): SupplyState =>
    ({
      id,
      kind: "subscription",
      windows: [],
      spent: id === "openai" ? (extra.spent ?? false) : false,
      shadow: shadow ?? 0,
      ballistic: false,
      ...(shadow === undefined ? {} : { binding: { label: "7d", used: 0.5, pace: shadow } }),
    }) as SupplyState;
  return {
    ...b,
    supplies: new Map<SupplyId, SupplyState>([
      ["openai", seat("openai", openai)],
      ["anthropic", seat("anthropic", anthropic)],
    ]),
  };
};

describe("pacePeerLeaf", () => {
  it("moves to the peer whose supply is further behind its pace", () => {
    expect(pacePeerLeaf(OPUS, "high", paced(-0.01, 0.051))).toEqual({
      swap: { key: SOL, effort: "high", from: OPUS },
      pace: "anthropic +5.1 pts vs openai -1 pts",
    });
    expect(pacePeerLeaf(SOL, "high", paced(0.2, -0.05)).swap?.key).toBe(OPUS);
  });

  it("keeps the pick when its own supply is further behind, or a pace is unknown", () => {
    expect(pacePeerLeaf(OPUS, "high", paced(0.1, -0.1))).toEqual({
      pace: "anthropic -10 pts vs openai +10 pts",
    });
    expect(pacePeerLeaf(OPUS, "high", paced(-0.3, undefined)).swap).toBeUndefined();
  });

  it("never moves to a spent seat or to a model with no peer", () => {
    expect(pacePeerLeaf(OPUS, "high", paced(-0.3, 0.3, { spent: true })).swap).toBeUndefined();
    expect(pacePeerLeaf(HAIKU, "medium", paced(-0.3, 0.3))).toEqual({});
  });
});

describe("spawned worker on Auto", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const resolverFor = (records: unknown[]) =>
    createLeafResolver({
      cfg: () => parseConfig({ mode: "enforce", enforce: { ownModelChoices: true } }),
      board: () => ({ ...paced(-0.01, 0.051), roleRungs: undefined }),
      priceUnit: (() => undefined) as never,
      now: () => 1,
      record: (row) => records.push(row),
    });
  it("chooses inside the worker pair by pace and returns the pace reason", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    const records: { detail?: { pace?: string } }[] = [];
    const choice = resolverFor(records).resolve({
      prompt: "Write the summary of the report",
      role: "worker",
      site: "subagent",
    });
    expect(choice?.model).toBe(SOL);
    expect(choice?.reason).toMatch(
      /^pace: openai -1 pts vs anthropic \+5\.1 pts → openai-codex\/gpt-6\.2-sol@/,
    );
    expect(records[0]?.detail?.pace).toBe("pace: openai -1 pts vs anthropic +5.1 pts");
  });
  it("keeps the stronger model when its lead on the task is above the trade (code: Opus over Sol)", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    const choice = resolverFor([]).resolve({
      prompt: "Implement the patch",
      role: "worker",
      site: "subagent",
    });
    expect(choice?.model).toBe(OPUS);
    expect(choice?.reason).toMatch(/^pace: anthropic \+5\.1 pts vs openai -1 pts → claude-code/);
  });
});
