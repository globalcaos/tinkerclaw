import {
  resolveGptRuntime,
  type SupplyId,
  type SupplyState,
  type ThalamusBoardLike,
} from "openclaw/plugin-sdk/fork-thalamus";
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { createLeafResolver, pacePeerLeaf, peerFirstLeaf } from "../src/leaf-resolver.js";

// The five-hour reserve (src/infra/thalamus-reserve.ts) has its own tests; these cases test routing without it.
const reserveBefore = process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
beforeAll(() => {
  process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
});
afterAll(() => {
  if (reserveBefore === undefined) delete process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
  else process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = reserveBefore;
});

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

  it("never moves a pick onto a reserved model, whichever seat is first", () => {
    const FABLE = "claude-code/claude-fable-5-2";
    const ASTRA = "openai-codex/gpt-6.3-astra";
    const both = board({ rungs: [FABLE, ASTRA] });
    expect(peerFirstLeaf(FABLE, "high", both, "openai")).toBeUndefined();
    expect(peerFirstLeaf(ASTRA, "high", both, "anthropic")).toBeUndefined();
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

describe("a peer the priced effort or the allowed list does not cover", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const withSol = (...efforts: string[]): ThalamusBoardLike => {
    const b = paced(-0.01, 0.051);
    const [sample] = b.rungs;
    return {
      ...b,
      rungs: [
        ...b.rungs.filter((r) => r.key !== SOL),
        ...efforts.map((effort) => ({ ...sample!, key: SOL, effort })),
      ],
    };
  };

  it("runs the peer at an effort the peer has: the next one down, else its lowest", () => {
    expect(pacePeerLeaf(OPUS, "high", withSol("low", "medium", "xhigh")).swap?.effort).toBe(
      "medium",
    );
    expect(pacePeerLeaf(OPUS, "high", withSol("xhigh", "max")).swap?.effort).toBe("xhigh");
    expect(peerFirstLeaf(OPUS, "high", withSol("medium"), "openai")?.effort).toBe("medium");
  });

  const resolverFor = (records: unknown[], orchestrate?: { allowedLeafProviders: string[] }) =>
    createLeafResolver({
      cfg: () =>
        parseConfig({
          mode: "enforce",
          enforce: { ownModelChoices: true },
          ...(orchestrate ? { orchestrate } : {}),
        }),
      board: () => paced(-0.01, 0.051),
      priceUnit: (() => ({
        chosen: { rung: { key: OPUS, effort: "high" }, price: 1 },
        options: [
          { rung: { key: OPUS, effort: "high" }, price: 1 },
          { rung: { key: SOL, effort: "high" }, price: 0.4 },
        ],
      })) as never,
      now: () => 1,
      record: (row) => records.push(row),
    });
  const ask = { prompt: "Write the summary of the report", site: "subagent" as const };

  it("never leaves the allowed providers, by pace or by a fixed first seat", () => {
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "");
    expect(resolverFor([]).resolve(ask)?.model).toBe(OPUS);
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "openai");
    expect(resolverFor([]).resolve(ask)?.model).toBe(OPUS);
  });

  it("records the price of the peer that runs, not of the pick it replaced", () => {
    vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "");
    const records: { model?: string; detail?: { price?: number } }[] = [];
    const both = { allowedLeafProviders: ["claude-code", "openai-codex"] };
    expect(resolverFor(records, both).resolve(ask)?.model).toBe(SOL);
    expect(records[0]).toMatchObject({ model: SOL, detail: { price: 0.4 } });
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
  it("keeps a spawned worker on Opus when the board has no live rows to share between (2026-12-21)", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    const records: { detail?: { pace?: string } }[] = [];
    const choice = resolverFor(records).resolve({
      prompt: "Write the summary of the report",
      role: "worker",
      site: "subagent",
    });
    expect(choice?.model).toBe(OPUS);
    expect(choice?.reason).toMatch(/^worker share: .*claude-opus-5-5/);
    expect(records).toHaveLength(1);
  });
  it("five-hour reserve: a held Claude is not offered to new work, but a running child's re-pick still gets it", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    vi.stubEnv("OPENCLAW_THALAMUS_FIVEH_RESERVE", "10"); // no usage snapshot here: no evidence of room
    const req = {
      prompt: "Write the summary of the report",
      role: "worker" as const,
      site: "subagent" as const,
    };
    expect(resolverFor([]).resolve(req)?.model).not.toBe(OPUS);
    expect(resolverFor([]).resolve({ ...req, reserve: false })?.model).toBe(OPUS);
  });
  it("does the same for code", () => {
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    const choice = resolverFor([]).resolve({
      prompt: "Implement the patch",
      role: "worker",
      site: "subagent",
    });
    expect(choice?.model).toBe(OPUS);
    expect(choice?.reason).toMatch(/^code share: .*claude-opus-5-5/);
  });
});
