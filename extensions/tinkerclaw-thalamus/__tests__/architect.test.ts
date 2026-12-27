import type {
  ModelChoiceSite,
  RouteSuggestion,
  ThalamusBoardLike,
} from "openclaw/plugin-sdk/fork-thalamus";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { architectNote, builderBoard, workhorses } from "../src/architect.js";
import { parseConfig } from "../src/config.js";
import { createLeafResolver } from "../src/leaf-resolver.js";

// The five-hour reserve (src/infra/thalamus-reserve.ts) has its own tests; these cases test routing without it.
const reserveBefore = process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
beforeAll(() => {
  process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
});
afterAll(() => {
  if (reserveBefore === undefined) delete process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
  else process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = reserveBefore;
});

const FABLE = "claude-code/claude-fable-5-2";
const OPUS = "claude-code/claude-opus-5-5";
const SONNET = "claude-code/claude-sonnet-5-5";

// The owner's file on 2026-12-04: smart = Fable, default = Opus, budget = Sonnet.
const stops = (biasIdx: number): RouteSuggestion | undefined =>
  biasIdx <= 2
    ? { key: SONNET, effort: "medium" }
    : biasIdx === 3
      ? { key: OPUS, effort: "medium" }
      : { key: FABLE, effort: "high" };

const board = (keys: string[], suggestion?: RouteSuggestion): ThalamusBoardLike =>
  ({
    rungs: keys.map((key) => ({ key, effort: "medium" })),
    supplies: new Map(),
    contextWindowFor: () => undefined,
    dialIdx: 5,
    ...(suggestion ? { suggestion } : {}),
    builtAtMs: 0,
  }) as unknown as ThalamusBoardLike;

describe("a helper is never priced onto the reserved model by itself", () => {
  it("drops Fable and starts from the owner's default stop when the dial's stop is Fable", () => {
    const b = builderBoard(board([FABLE, OPUS, SONNET], stops(5)), "subagent", stops);
    expect(b.rungs.map((r) => r.key)).toEqual([OPUS, SONNET]);
    expect(b.suggestion).toEqual({ key: OPUS, effort: "medium" });
  });

  it("keeps the dial's own stop when it is a workhorse", () => {
    const b = builderBoard(board([FABLE, OPUS, SONNET], stops(0)), "orchestrate-default", stops);
    expect(b.suggestion?.key).toBe(SONNET);
  });

  it("leaves a debate's board, and an install with only the reserved model, as they are", () => {
    const full = board([FABLE, OPUS], stops(5));
    expect(builderBoard(full, "round-table", stops)).toBe(full);
    const only = board([FABLE], stops(5));
    expect(builderBoard(only, "subagent", stops)).toBe(only);
  });

  it("with no stops set, starts from nothing and lets the price decide", () => {
    const b = builderBoard(board([FABLE, OPUS], stops(5)), "subagent", () => undefined);
    expect(b.suggestion).toBeUndefined();
    expect(b.rungs.map((r) => r.key)).toEqual([OPUS]);
  });

  it("the resolver hands that board to the pricing", () => {
    const seen: ThalamusBoardLike[] = [];
    const resolver = createLeafResolver({
      cfg: () => parseConfig({ mode: "enforce", enforce: { ownModelChoices: true } }),
      board: () => board([FABLE, OPUS, SONNET], stops(5)),
      priceUnit: ((_plan: unknown, _unit: unknown, _at: unknown, b: ThalamusBoardLike) => {
        seen.push(b);
        return { chosen: { rung: { key: b.suggestion?.key, effort: "medium" }, price: 1 } };
      }) as never,
      now: () => 1,
      stopModel: stops,
      record: () => {},
    });
    const sites: ModelChoiceSite[] = ["subagent", "orchestrate-default"];
    for (const site of sites) {
      // Not code work: the code rule answers that one before any pricing.
      expect(resolver.resolve({ prompt: "summarise the meeting notes", site })?.model).toBe(OPUS);
    }
    expect(seen).toHaveLength(sites.length);
    expect(seen.every((b) => b.rungs.every((r) => r.key !== FABLE))).toBe(true);
  });
});

describe("the architect brief", () => {
  const turn = { modelId: "claude-fable-5-2", source: "tinker", trigger: "user" };

  it("tells a Fable chat to design and names the owner's two builders", () => {
    const note = architectNote(turn, stops);
    expect(note).toContain("## Architect turn (Thalamus)");
    expect(note).toContain(`--model ${SONNET}`);
    expect(note).toContain(`--model ${OPUS}`);
    expect(note).not.toContain(FABLE);
  });

  it("is absent on any other model, for a helper, a cron, a channel or a heartbeat", () => {
    expect(architectNote({ ...turn, modelId: "claude-opus-5-5" }, stops)).toBeUndefined();
    expect(architectNote({ ...turn, modelId: undefined }, stops)).toBeUndefined();
    for (const source of ["subagent", "cron", "orchestrator", "channel:whatsapp"]) {
      expect(architectNote({ ...turn, source }, stops)).toBeUndefined();
    }
    expect(architectNote({ ...turn, trigger: "heartbeat" }, stops)).toBeUndefined();
  });

  it("never offers the reserved model as a builder, even when the owner set it on every stop", () => {
    const allFable = () => ({ key: FABLE });
    expect(workhorses(allFable)).toEqual([]);
    expect(architectNote(turn, allFable)).toContain("leave the model out");
  });
});
