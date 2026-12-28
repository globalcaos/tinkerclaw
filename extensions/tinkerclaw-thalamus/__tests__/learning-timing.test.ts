import type { EnhancementCard } from "openclaw/plugin-sdk/fork-thalamus";
import { describe, expect, it, vi } from "vitest";
import { NOW } from "../../../src/shared/thalamus-v4.test-support.js";
import { createCardLoop } from "../src/card-loop.js";
import { parseConfig } from "../src/config.js";
import { createLearning } from "../src/learning-run.js";
import { createStageTimer, type LearningTiming } from "../src/learning-timing.js";
import { ThalamusStore, type UseRow } from "../src/store.js";

// s23 (26 Dec 2026): the learning run blocked the gateway for 20 s and nothing said which stage. These tests hold the
// stage timings to their contract: every stage named, waits without CPU, counts, and no text in the summary.

describe("the stage timer", () => {
  it("records wall and CPU per lap, wall only for a wait, and sums a stage that runs twice", () => {
    let wall = 0;
    let cpu = 0;
    const t = createStageTimer({
      dry: true,
      clock: { wall: () => wall, cpu: () => cpu, epoch: () => NOW + wall },
    });
    wall = 10;
    cpu = 8;
    t.lap("read");
    wall = 110;
    cpu = 9;
    t.lap("model", { wait: true });
    wall = 130;
    cpu = 29;
    t.lap("judge");
    wall = 200;
    cpu = 40;
    t.mark();
    wall = 260;
    cpu = 90;
    t.lap("judge");
    t.count("x", 2);
    t.count("x");
    const s = t.summary();
    expect(s).toMatchObject({
      v: 1,
      dry: true,
      startedAt: NOW,
      endedAt: NOW + 260,
      wallMs: 260,
      cpuMs: 90,
    });
    expect(s.stages).toEqual([
      { stage: "read", n: 1, wallMs: 10, cpuMs: 8, maxWallMs: 10 },
      { stage: "model", n: 1, wallMs: 100, maxWallMs: 100 },
      { stage: "judge", n: 2, wallMs: 80, cpuMs: 70, maxWallMs: 60 },
    ]);
    expect(s.counts).toEqual({ x: 3 });
  });

  it("wrap counts calls and their wall time and passes the answer through", () => {
    let wall = 0;
    const t = createStageTimer({
      dry: true,
      clock: { wall: () => wall, cpu: () => 0, epoch: () => 0 },
    });
    const f = t.wrap("rank", (a: number) => {
      wall += 5;
      return a * 2;
    });
    expect(f(2) + f(3)).toBe(10);
    expect(t.summary().counts).toEqual({ rankCalls: 2, rankMs: 10 });
  });
});

const card = (id: string, purpose: string): EnhancementCard => ({
  id,
  kind: "skill",
  name: id.split(":")[1],
  family: "other",
  purpose,
  structure: "",
  alsoServed: [],
  version: 1,
  status: "active",
  origin: "seed",
});

const SECRET = "indemnity redline zebracorn contract";

function fill() {
  const store = new ThalamusStore(":memory:");
  store.seedCards(
    [
      card("skill:a", "sorts photos by date, contract folders"),
      card("skill:b", "checks translations against the source text"),
      card("skill:c", "formats an invoice"),
    ],
    NOW,
  );
  for (let i = 0; i < 6; i++) {
    const row: UseRow = {
      taskId: `o${i}`,
      ts: NOW + i * 1000,
      session: "s",
      source: "tinker",
      private: false,
      shuffled: false,
      shown: [{ cardId: "skill:c", rank: 1, prob: 0.5 }],
      noneFits: 0.2,
      listShown: true,
      listReason: "shown",
      listSource: "jev",
      used: [{ cardId: "skill:b", onList: false, via: "skill-tool", how: "unknown" }],
      outcome: "done",
      cardVersions: {},
      questionVersion: 1,
      mode: "shadow",
    };
    store.upsertUse(row);
    store.putReplayText(`o${i}`, `${SECRET} ${i}`, NOW + i * 1000);
  }
  return store;
}

describe("a learning run's timings", () => {
  it("names every stage, counts the trigger ranking and catalogue builds, and is logged once without text", async () => {
    const store = fill();
    const seen: LearningTiming[] = [];
    const writer = { propose: vi.fn(async () => []) };
    const loop = createCardLoop({
      store: () => store,
      now: () => NOW + 100_000,
      writer,
      // The production trigger ranker (recall over the catalogue built from the cards), with no card files on disk.
      triggers: { readCard: () => undefined },
    });
    const learning = createLearning({
      cfg: () => parseConfig({ mode: "shadow", learning: { enabled: true } }),
      store: () => store,
      now: () => NOW + 100_000,
      cardLoop: () => loop,
      onTiming: (t) => seen.push(t),
    });
    const r = await learning.run({ dry: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const timing = r.report.timing!;
    expect(seen).toEqual([timing]);
    expect(timing.dry).toBe(true);
    expect(timing.endedAt).toBeGreaterThanOrEqual(timing.startedAt);
    const names = timing.stages.map((s) => s.stage);
    for (const stage of [
      "facts.read",
      "estimates",
      "rungs-refusals",
      "cards.read",
      "cards.rates",
      "cards.replay",
      "cards.writer.prepare",
      "cards.writer.wait",
      "cards.writer.judge",
      "cards.triggers.cases",
      "cards.triggers.learn",
      "cards.triggers.pins",
      "cards.calibration",
      "cards.persist",
      "cards.end",
      "persist.apply",
    ])
      expect(names).toContain(stage);
    // A model wait carries no CPU figure; a synchronous stage does.
    expect(timing.stages.find((s) => s.stage === "cards.writer.wait")!.cpuMs).toBeUndefined();
    expect(timing.stages.find((s) => s.stage === "cards.triggers.learn")!.cpuMs).toBeTypeOf(
      "number",
    );
    expect(timing.counts).toMatchObject({ uses: 6, triggerCases: 6, facts: 0 });
    expect(timing.counts.writerFirstSyncMs).toBeGreaterThanOrEqual(0);
    expect(timing.counts.triggerRankCalls).toBeGreaterThan(0);
    expect(timing.counts.triggerCatalogueBuildCalls).toBeGreaterThan(0);
    // The catalogue cache still hits: far fewer builds than ranking calls.
    expect(timing.counts.triggerCatalogueBuildCalls).toBeLessThan(timing.counts.triggerRankCalls);
    expect(timing.counts.triggerRankCallsLearn).toBeLessThanOrEqual(timing.counts.triggerRankCalls);
    // Numbers only: no task text, no task or card id.
    const json = JSON.stringify(timing);
    expect(json).not.toContain("zebracorn");
    expect(json).not.toMatch(/skill:|"o[0-9]"/);
  });

  it("lets a queued callback run between trigger rankings without changing the report", async () => {
    let calls = 0;
    let progressed = false;
    let sawProgress = false;
    const run = (slow: boolean) =>
      createCardLoop({
        store: () => fill(),
        now: () => NOW + 100_000,
        triggers: {
          rank: () => {
            if (slow && ++calls === 1) {
              setImmediate(() => {
                progressed = true;
              });
              // Simulate one expensive catalogue lookup without spinning a core.
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
            }
            if (progressed) {
              sawProgress = true;
            }
            return ["skill:a", "skill:b", "skill:c"];
          },
        },
      }).run({ dry: true });
    const expected = await run(false);
    expect(await run(true)).toEqual(expected);
    expect(calls).toBeGreaterThan(1);
    expect(sawProgress).toBe(true);
  });

  it("timing changes nothing: the card loop's report is the same with and without a timer", async () => {
    const make = () =>
      createCardLoop({
        store: () => fill(),
        now: () => NOW + 100_000,
        triggers: { readCard: () => undefined },
      });
    const without = await make().run({ dry: true });
    const withTimer = await make().run({ dry: true, timer: createStageTimer({ dry: true }) });
    expect(without?.triggers?.cases).toBe(6);
    expect(withTimer).toEqual(without);
  });

  it("a card loop that throws still leaves its time in a stage, and says it failed", async () => {
    const store = fill();
    const seen: LearningTiming[] = [];
    const learning = createLearning({
      cfg: () => parseConfig({ mode: "shadow", learning: { enabled: true } }),
      store: () => store,
      now: () => NOW,
      cardLoop: () => ({
        run: async () => {
          throw new Error("boom");
        },
      }),
      onError: () => {},
      onTiming: (t) => seen.push(t),
    });
    const r = await learning.run({ dry: true });
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].counts.cardLoopFailed).toBe(1);
    expect(seen[0].stages.map((s) => s.stage)).toContain("cards.end");
  });
});
