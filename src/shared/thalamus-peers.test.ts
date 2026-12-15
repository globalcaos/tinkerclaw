import { describe, expect, it } from "vitest";
import { isReservedKey, peerOf, type FrontierRung } from "./thalamus-frontier.js";
import { choosePeer, thalamusPlan } from "./thalamus-plan.js";
import {
  supplyStateFrom,
  type SupplyId,
  type SupplyState,
  type SupplyWindowInput,
} from "./thalamus-supply.js";

// 2026-12-08: Sol takes Opus's tier and Astra takes Fable's. The ChatGPT seat is Pro 500, a flat
// fee like the Claude seats, so the stop's suggestion may run on its peer: the seat with more room against its pace
// takes a new chat, a running chat stays on its seat, and a suggestion its seat cannot run goes to the peer.

const NOW = 1_796_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const OPUS = "claude-code/claude-opus-5-5";
const SOL = "openai-codex/gpt-6.2-sol";
const FABLE = "claude-code/claude-fable-5-2";
// 2026-12-12: the Astra side is 6.3 (the owner, 20:10); Auto must never plan 6.2.
const ASTRA = "openai-codex/gpt-6.3-astra";

const win = (label: string, usedPercent: number, resetInMs: number): SupplyWindowInput => ({
  label,
  usedPercent,
  resetAtMs: NOW + resetInMs,
});

/** Claude at `claudeUsed` % of a week half gone; ChatGPT at `gptUsed` % of a week just started. */
const seats = (claudeUsed: number, gptUsed: number): Map<SupplyId, SupplyState> =>
  new Map<SupplyId, SupplyState>([
    ["anthropic", supplyStateFrom("anthropic", [win("7-day", claudeUsed, 3.5 * DAY)], NOW)],
    ["openai", supplyStateFrom("openai", [win("Weekly", gptUsed, 6.9 * DAY)], NOW)],
  ]);

const both = new Set([OPUS, SOL]);

describe("peers (2026-12-08)", () => {
  it("pairs Opus with Sol and Fable with Astra, both ways; Astra is reserved like Fable", () => {
    expect(peerOf(OPUS)).toBe(SOL);
    expect(peerOf(SOL)).toBe(OPUS);
    expect(peerOf(FABLE)).toBe(ASTRA);
    expect(peerOf("claude-code/claude-sonnet-5-5")).toBe("openai-codex/gpt-6.1-terra");
    expect(peerOf("claude-code/claude-haiku-5-5")).toBeUndefined();
    expect(isReservedKey(ASTRA)).toBe(true);
    expect(isReservedKey(SOL)).toBe(false);
  });

  it("a new chat goes to the seat with more room against its pace", () => {
    const s = seats(80, 2);
    expect(s.get("anthropic")!.shadow).toBeGreaterThan(s.get("openai")!.shadow + 0.1);
    expect(choosePeer({ suggestion: { key: OPUS }, pricedKeys: both, supplies: s })).toEqual({
      from: OPUS,
      to: SOL,
      why: "more-room",
    });
  });

  it("two seats near the same pace keep the suggestion", () => {
    expect(
      choosePeer({ suggestion: { key: OPUS }, pricedKeys: both, supplies: seats(50, 2) }),
    ).toBeUndefined();
  });

  it("a running chat stays on its seat either way", () => {
    const s = seats(80, 2);
    expect(
      choosePeer({ suggestion: { key: OPUS }, pricedKeys: both, supplies: s, incumbentKey: OPUS }),
    ).toBeUndefined();
    expect(
      choosePeer({
        suggestion: { key: OPUS },
        pricedKeys: both,
        supplies: seats(10, 90),
        incumbentKey: SOL,
      }),
    ).toEqual({ from: OPUS, to: SOL, why: "incumbent" });
  });

  it("a suggestion its seat cannot run goes to the peer; a peer off the board changes nothing", () => {
    expect(
      choosePeer({
        suggestion: { key: OPUS },
        pricedKeys: new Set([SOL]),
        supplies: seats(10, 2),
        incumbentKey: OPUS,
      }),
    ).toEqual({ from: OPUS, to: SOL, why: "unavailable" });
    expect(
      choosePeer({
        suggestion: { key: OPUS },
        pricedKeys: new Set([OPUS]),
        supplies: seats(99, 0),
      }),
    ).toBeUndefined();
  });

  it("an unknown or spent peer seat never wins on room", () => {
    const s = new Map<SupplyId, SupplyState>([
      ["anthropic", supplyStateFrom("anthropic", [win("7-day", 80, 3.5 * DAY)], NOW)],
    ]);
    expect(
      choosePeer({ suggestion: { key: OPUS }, pricedKeys: both, supplies: s }),
    ).toBeUndefined();
    const spent = seats(80, 100);
    expect(
      choosePeer({ suggestion: { key: OPUS }, pricedKeys: both, supplies: spent }),
    ).toBeUndefined();
  });

  it("the plan runs Sol for an Opus suggestion when Claude is ahead of its pace, and says why", () => {
    const rungs: FrontierRung[] = [
      { key: OPUS, effort: "medium", smart: 48, cost: 0.5, basis: "measured" },
      { key: SOL, effort: "medium", smart: 52, cost: 0.4, basis: "measured" },
    ];
    const plan = thalamusPlan({
      rungs,
      supplies: seats(80, 2),
      biasIdx: 3,
      domain: "general",
      suggestion: { key: OPUS, effort: "medium" },
      nowMs: NOW,
    });
    expect(plan?.primary.key).toBe(SOL);
    expect(plan?.peer).toEqual({ from: OPUS, to: SOL, why: "more-room" });
    expect(plan?.reason).toContain(`peer ${SOL} for ${OPUS}`);
  });
});

describe("GPT first (2026-12-08 18:27)", () => {
  it("the OpenAI side runs whenever it is on the board, whatever the pace, and a chat on Claude moves", () => {
    for (const s of [seats(50, 2), seats(10, 90)]) {
      expect(
        choosePeer({
          suggestion: { key: OPUS },
          pricedKeys: both,
          supplies: s,
          incumbentKey: OPUS,
          first: "openai",
        }),
      ).toEqual({ from: OPUS, to: SOL, why: "first" });
    }
  });

  it("a suggestion already on the first seat stays; a first seat that cannot run it falls back to Claude", () => {
    expect(
      choosePeer({
        suggestion: { key: SOL },
        pricedKeys: both,
        supplies: seats(10, 2),
        first: "openai",
      }),
    ).toBeUndefined();
    expect(
      choosePeer({
        suggestion: { key: SOL },
        pricedKeys: new Set([OPUS]),
        supplies: seats(10, 100),
        first: "openai",
      }),
    ).toEqual({ from: SOL, to: OPUS, why: "unavailable" });
    expect(
      choosePeer({
        suggestion: { key: OPUS },
        pricedKeys: new Set([OPUS]),
        supplies: seats(10, 100),
        first: "openai",
      }),
    ).toBeUndefined();
  });

  const rungs: FrontierRung[] = [
    { key: OPUS, effort: "medium", smart: 56, cost: 0.4, basis: "measured" },
    { key: SOL, effort: "medium", smart: 52, cost: 0.5, basis: "measured" },
  ];

  it("the plan runs Sol even when Opus would win the board, and keeps Opus in the recovery chain", () => {
    const plan = thalamusPlan({
      rungs,
      supplies: seats(10, 2),
      biasIdx: 3,
      domain: "general",
      peerFirst: "openai",
      nowMs: NOW,
    });
    expect(plan?.primary.key).toBe(SOL);
    expect(plan?.chain.map((r) => r.key)).toContain(OPUS);
  });

  it("with the OpenAI seat spent the plan runs Claude", () => {
    const plan = thalamusPlan({
      rungs,
      supplies: seats(10, 100),
      biasIdx: 3,
      domain: "general",
      suggestion: { key: OPUS, effort: "medium" },
      peerFirst: "openai",
      nowMs: NOW,
    });
    expect(plan?.primary.key).toBe(OPUS);
  });
});
