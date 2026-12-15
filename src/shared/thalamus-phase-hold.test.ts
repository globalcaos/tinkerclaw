import { beforeEach, describe, expect, it } from "vitest";
import { phaseHold, recordPhasePick, resetPhaseLedger } from "./thalamus-phase-hold.js";

const S = { biasIdx: 3, rowKey: "claude-code/claude-opus-5-5", rowEffort: "medium" };
const NOW = 1_800_000_000_000;
const opus = {
  key: "claude-code/claude-opus-5-5",
  runtimeKey: "claude-code/claude-opus-5-5",
  effort: "medium",
};
const sol = { key: "openai-codex/gpt-6.2-sol", runtimeKey: "codex/gpt-6.2-sol", effort: "medium" };
const astra = {
  key: "openai-codex/gpt-6.3-astra",
  runtimeKey: "codex/gpt-6.3-astra",
  effort: "high",
};

const base = {
  sessionKey: "agent:main:tinker:t1",
  incumbentProvider: "codex",
  incumbentModel: "gpt-6.2-sol",
  lastRunAtMs: NOW - 60_000,
  warmTokens: 120_000,
  settings: S,
  nowMs: NOW,
};

describe("phaseHold", () => {
  beforeEach(() => {
    resetPhaseLedger();
    recordPhasePick("agent:main:tinker:t1", "codex/gpt-6.2-sol", S);
  });

  it("keeps a warm chat on its model when the settings did not change", () => {
    const r = phaseHold({ ...base, ranked: [astra, sol] });
    expect(r.held).toBe(true);
    expect(r.ranked.map((c) => c.key)).toEqual([sol.key, astra.key]);
    if (r.held) expect(r.insteadOf).toBe(astra.key);
  });

  it("matches the runtime and board names of the same ChatGPT model", () => {
    resetPhaseLedger();
    recordPhasePick("agent:main:tinker:t1", "openai-codex/gpt-6.2-sol", S);
    expect(phaseHold({ ...base, ranked: [astra, sol] }).held).toBe(true);
  });

  it("lets an owner change of bias, row model or row effort apply at once", () => {
    for (const settings of [
      { ...S, biasIdx: 5 },
      { ...S, rowKey: "openai-codex/gpt-6.3-astra" },
      { ...S, rowEffort: "high" },
    ]) {
      const r = phaseHold({ ...base, settings, ranked: [astra, sol] });
      expect(r).toMatchObject({ held: false, why: "settings-changed" });
      expect(r.ranked[0]).toBe(astra);
    }
  });

  it("re-picks when the cache is cold: 5 minutes on a ChatGPT seat, 60 on Claude Code", () => {
    expect(
      phaseHold({ ...base, lastRunAtMs: NOW - 6 * 60_000, ranked: [astra, sol] }),
    ).toMatchObject({
      held: false,
      why: "cache-cold",
    });
    recordPhasePick("agent:main:tinker:t1", "claude-code/claude-opus-5-5", S);
    const claude = { ...base, incumbentProvider: "claude-code", incumbentModel: "claude-opus-5-5" };
    expect(phaseHold({ ...claude, lastRunAtMs: NOW - 30 * 60_000, ranked: [sol, opus] }).held).toBe(
      true,
    );
    expect(
      phaseHold({ ...claude, lastRunAtMs: NOW - 61 * 60_000, ranked: [sol, opus] }),
    ).toMatchObject({
      why: "cache-cold",
    });
  });

  it("never holds a model that cannot run now", () => {
    expect(phaseHold({ ...base, ranked: [astra, opus] })).toMatchObject({
      held: false,
      why: "incumbent-cannot-run",
    });
  });

  it("stands aside on a small context, an unknown last run, a restart, a pinned last turn, or the off switch", () => {
    expect(phaseHold({ ...base, warmTokens: 4_000, ranked: [astra, sol] })).toMatchObject({
      why: "small-context",
    });
    expect(phaseHold({ ...base, lastRunAtMs: undefined, ranked: [astra, sol] })).toMatchObject({
      why: "no-last-run",
    });
    expect(
      phaseHold({ ...base, sessionKey: "agent:main:tinker:other", ranked: [astra, sol] }),
    ).toMatchObject({
      why: "no-ledger",
    });
    recordPhasePick("agent:main:tinker:t1", "claude-code/claude-opus-5-5", S);
    expect(phaseHold({ ...base, ranked: [astra, sol] })).toMatchObject({
      why: "last-turn-not-auto",
    });
    expect(phaseHold({ ...base, enabled: false, ranked: [astra, sol] })).toMatchObject({
      why: "off",
    });
  });

  it("does nothing when the pick already is the incumbent or the chat is new", () => {
    expect(phaseHold({ ...base, ranked: [sol, astra] })).toMatchObject({ why: "same-model" });
    expect(
      phaseHold({
        ...base,
        incumbentProvider: undefined,
        incumbentModel: undefined,
        ranked: [astra, sol],
      }),
    ).toMatchObject({ why: "new-chat" });
  });
});

describe("phaseHold and the v4 switch arithmetic", () => {
  beforeEach(() => resetPhaseLedger());

  it("lets a same-seat switch through when it repays the rebuild over the phase (Fable 5 to Sonnet 5.5, N* about 4.3 calls)", () => {
    recordPhasePick("agent:main:tinker:t2", "claude-code/claude-fable-5", S);
    const fable = { key: "claude-code/claude-fable-5", effort: "high" };
    const sonnet = { key: "claude-code/claude-sonnet-5-5", effort: "medium" };
    const r = phaseHold({
      ...base,
      sessionKey: "agent:main:tinker:t2",
      incumbentProvider: "claude-code",
      incumbentModel: "claude-fable-5",
      ranked: [sonnet, fable],
    });
    expect(r).toMatchObject({ held: false, why: "switch-pays" });
  });

  it("holds a same-seat move to a dearer model, which never repays the rebuild on input", () => {
    recordPhasePick("agent:main:tinker:t3", "claude-code/claude-sonnet-5-5", S);
    const r = phaseHold({
      ...base,
      sessionKey: "agent:main:tinker:t3",
      incumbentProvider: "claude-code",
      incumbentModel: "claude-sonnet-5-5",
      ranked: [opus, { key: "claude-code/claude-sonnet-5-5", effort: "medium" }],
    });
    expect(r.held).toBe(true);
  });
});
