/**
 * Tests — Upgrade 4 runtime wiring: ENGRAM sleep-consolidation cron job.
 *
 * Test target: src/cron/jobs/engram-consolidate.ts
 * Runs against a temp ENGRAM dir; seeds an event store with a 3x-failing
 * strategy and asserts the job persists the failure-state map + proposes a
 * switch + writes the manifest.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventStore } from "../../memory/engram/event-store.js";
import { loadFailureStateMap } from "../../memory/engram/failure-tracking-store.js";
import type { SleepConsolidationConfig } from "../../memory/engram/sleep-consolidation.js";
import {
  __setRunSleepConsolidationForTest,
  engramConsolidateJob,
  isUnchangedSinceConsolidated,
  runEngramConsolidate,
} from "./engram-consolidate.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engram-consolidate-job-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("engramConsolidateJob descriptor", () => {
  it("exposes a stable id, a schedule, and a run fn", () => {
    expect(engramConsolidateJob.id).toBe("engram-consolidate");
    expect(engramConsolidateJob.schedule).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
    expect(typeof engramConsolidateJob.run).toBe("function");
    expect(engramConsolidateJob.run).toBe(runEngramConsolidate);
  });
});

describe("runEngramConsolidate", () => {
  it("returns zeros when there is no events dir", async () => {
    const res = await runEngramConsolidate({ baseDir: dir });
    expect(res.sessionsProcessed).toBe(0);
    expect(res.strategySwitchesProposed).toBe(0);
  });

  it("wires the strategy-switch loop: 3 failing episodes → switch proposed + state persisted", async () => {
    const store = createEventStore({ baseDir: dir, sessionKey: "default" });
    for (let i = 0; i < 3; i++) {
      store.append({
        kind: "user_message",
        content: `merge run ${i}`,
        tokens: 10,
        turnId: i,
        sessionKey: "default",
        metadata: { tags: ["strategy:fork-sync:always-merge", "failure"], taskId: `t${i}` },
      });
    }

    const res = await runEngramConsolidate({ baseDir: dir });

    expect(res.sessionsProcessed).toBe(1);
    expect(res.strategySwitchesProposed).toBe(1);

    // Failure-state map persisted with the global consecutive count.
    const persisted = loadFailureStateMap(dir)["fork-sync:always-merge"];
    expect(persisted).toBeDefined();
    expect(persisted.consecutiveErrors).toBe(3);

    // Manifest written.
    const manifestDir = join(dir, "recipe-mutations");
    expect(existsSync(manifestDir)).toBe(true);
    expect(readdirSync(manifestDir).length).toBe(1);
  });

  it("is idempotent: a second run over the same events proposes nothing new", async () => {
    const store = createEventStore({ baseDir: dir, sessionKey: "default" });
    for (let i = 0; i < 3; i++) {
      store.append({
        kind: "user_message",
        content: `merge run ${i}`,
        tokens: 10,
        turnId: i,
        sessionKey: "default",
        metadata: { tags: ["strategy:fork-sync:always-merge", "failure"], taskId: `t${i}` },
      });
    }

    await runEngramConsolidate({ baseDir: dir });
    const second = await runEngramConsolidate({ baseDir: dir });
    // No new events → no new episodes → counter unchanged (still 3, not 6).
    expect(loadFailureStateMap(dir)["fork-sync:always-merge"].consecutiveErrors).toBe(3);
    expect(second.eventsProcessed).toBe(0);
  });
});

// --- PRODUCER-WIRING tests: the cron MUST inject every procedural-evolution lane
// into the real runSleepConsolidation call, not just strategySwitch. These assert
// the injection at the actual call site (via a spy on runSleepConsolidation) — they
// FAIL against the pre-wiring job, which only ever passed { strategySwitch }.
describe("runEngramConsolidate — producer injection into runSleepConsolidation", () => {
  afterEach(() => {
    __setRunSleepConsolidationForTest(undefined); // restore the real impl
  });

  function seedOneSession(): void {
    const store = createEventStore({ baseDir: dir, sessionKey: "default" });
    store.append({
      kind: "user_message",
      content: "do the thing",
      tokens: 10,
      turnId: 0,
      sessionKey: "default",
      metadata: { taskId: "t0" },
    });
  }

  it("injects skillExtraction (library + extractor) AND recipeEvolution (archive), not just strategySwitch", async () => {
    seedOneSession();

    let captured: SleepConsolidationConfig | undefined;
    const spy = vi.fn(async (_store, _artifact, _state, config?: SleepConsolidationConfig) => {
      captured = config;
      return {
        newEpisodes: [],
        summariesGenerated: 0,
        eventsProcessed: 0,
        durationMs: 0,
      };
    });
    __setRunSleepConsolidationForTest(spy as never);

    await runEngramConsolidate({ baseDir: dir });

    expect(spy).toHaveBeenCalled();
    expect(captured).toBeDefined();
    // U4 (was the only one wired before).
    expect(captured?.strategySwitch).toBeDefined();
    // U6 — the producer that was previously inert.
    expect(captured?.skillExtraction).toBeDefined();
    expect(captured?.skillExtraction?.library).toBeDefined();
    expect(typeof captured?.skillExtraction?.extractor).toBe("function");
    // U1 — recipe-evolution archive must be supplied.
    expect(captured?.recipeEvolution).toBeDefined();
    expect(captured?.recipeEvolution?.archive).toBeDefined();
  });

  it("does NOT inject reconciliation unless ENGRAM_RECONCILE=true (safe default = today's behavior)", async () => {
    seedOneSession();
    const prev = process.env.ENGRAM_RECONCILE;
    delete process.env.ENGRAM_RECONCILE;

    let captured: SleepConsolidationConfig | undefined;
    const spy = vi.fn(async (_store, _artifact, _state, config?: SleepConsolidationConfig) => {
      captured = config;
      return { newEpisodes: [], summariesGenerated: 0, eventsProcessed: 0, durationMs: 0 };
    });
    __setRunSleepConsolidationForTest(spy as never);

    try {
      await runEngramConsolidate({ baseDir: dir });
      expect(captured?.reconciliation).toBeUndefined();
    } finally {
      if (prev === undefined) {
        delete process.env.ENGRAM_RECONCILE;
      } else {
        process.env.ENGRAM_RECONCILE = prev;
      }
    }
  });

  it("injects reconciliation (default always-ADD reconciler + ledger) when ENGRAM_RECONCILE=true", async () => {
    seedOneSession();
    const prev = process.env.ENGRAM_RECONCILE;
    process.env.ENGRAM_RECONCILE = "true";

    let captured: SleepConsolidationConfig | undefined;
    const spy = vi.fn(async (_store, _artifact, _state, config?: SleepConsolidationConfig) => {
      captured = config;
      return { newEpisodes: [], summariesGenerated: 0, eventsProcessed: 0, durationMs: 0 };
    });
    __setRunSleepConsolidationForTest(spy as never);

    try {
      await runEngramConsolidate({ baseDir: dir });
      expect(captured?.reconciliation).toBeDefined();
      expect(captured?.reconciliation?.reconciler).toBeDefined();
      expect(captured?.reconciliation?.ledger).toBeDefined();
    } finally {
      if (prev === undefined) {
        delete process.env.ENGRAM_RECONCILE;
      } else {
        process.env.ENGRAM_RECONCILE = prev;
      }
    }
  });
});

describe("unchanged sessions are skipped (bug id engram-consolidate-blocks-loop)", () => {
  const seed = (sessionKey: string, n: number, from = 0) => {
    const store = createEventStore({ baseDir: dir, sessionKey });
    for (let i = from; i < from + n; i++) {
      store.append({
        kind: "user_message",
        content: `note ${i}`,
        tokens: 5,
        turnId: i,
        sessionKey,
        metadata: {},
      });
    }
  };
  const age = (sessionKey: string, msAgo: number) => {
    const t = new Date(Date.now() - msAgo);
    utimesSync(join(dir, "events", `${sessionKey}.jsonl`), t, t);
  };

  it("does not open a session whose file is older than its last consolidation", async () => {
    seed("old", 3);
    const first = await runEngramConsolidate({ baseDir: dir });
    expect(first.sessionsProcessed).toBe(1);
    expect(first.sessionsSkipped).toBe(0);

    age("old", 2 * 60 * 60 * 1000);
    const second = await runEngramConsolidate({ baseDir: dir });
    expect(second.sessionsSkipped).toBe(1);
    expect(second.sessionsProcessed).toBe(0);
  });

  it("saves a byte marker and reads only the new events the next night", async () => {
    seed("tail", 4);
    const first = await runEngramConsolidate({ baseDir: dir });
    expect(first.eventsProcessed).toBe(4);
    const saved = JSON.parse(readFileSync(join(dir, "consolidation-state.json"), "utf-8"));
    expect(saved.tail.lastConsolidatedMarker).toMatchObject({
      start: expect.any(Number),
      end: expect.any(Number),
      ino: expect.any(Number),
    });
    // Break the FIRST line (same length, no longer JSON). The old count()/readAll() parse every
    // line and would throw; a tail read never looks behind the marker.
    const path = join(dir, "events", "tail.jsonl");
    const text = readFileSync(path, "utf-8");
    writeFileSync(path, `#${text.slice(1)}`);
    seed("tail", 2, 4);
    const second = await runEngramConsolidate({ baseDir: dir });
    expect(second.eventsProcessed).toBe(2);
    const third = await runEngramConsolidate({ baseDir: dir });
    expect(third.eventsProcessed).toBe(0);
  });

  it("opens it again once a new event is appended", async () => {
    seed("grows", 2);
    await runEngramConsolidate({ baseDir: dir });
    age("grows", 2 * 60 * 60 * 1000);
    seed("grows", 1, 2);
    const res = await runEngramConsolidate({ baseDir: dir });
    expect(res.sessionsSkipped).toBe(0);
    expect(res.sessionsProcessed).toBe(1);
    expect(res.eventsProcessed).toBe(1);
  });

  it("stamps the pass start, so an event appended during a long pass is not skipped later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-26T04:15:00Z"));
      const store = createEventStore({ baseDir: dir, sessionKey: "long" });
      for (let i = 0; i < 3; i++) {
        store.append({
          kind: "user_message",
          content: `merge run ${i}`,
          tokens: 10,
          turnId: i,
          sessionKey: "long",
          metadata: { tags: ["strategy:fork-sync:always-merge", "failure"], taskId: `t${i}` },
        });
      }
      let summarized = 0;
      await runEngramConsolidate({
        baseDir: dir,
        config: {
          // The pass "takes" two minutes: the clock moves while it runs.
          summarizeEpisode: () => {
            summarized++;
            vi.setSystemTime(new Date("2026-12-26T04:17:00Z"));
            return "summary";
          },
        },
      });
      expect(summarized).toBeGreaterThan(0);
      // An event written 30 s into that pass: with an end-of-pass stamp (04:17) it would sit more
      // than 60 s before the stamp and be skipped for good.
      const during = new Date("2026-12-26T04:15:30Z");
      utimesSync(join(dir, "events", "long.jsonl"), during, during);
      vi.setSystemTime(new Date("2026-12-27T04:15:00Z"));
      const next = await runEngramConsolidate({ baseDir: dir });
      expect(next.sessionsSkipped).toBe(0);
      expect(next.sessionsProcessed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a call made while a run is in flight gets that run instead of a second pass", async () => {
    seed("both", 2);
    const a = runEngramConsolidate({ baseDir: dir });
    const b = runEngramConsolidate({ baseDir: dir });
    const [ra, rb] = await Promise.all([a, b]);
    expect(rb).toBe(ra);
    expect(ra.sessionsProcessed).toBe(1);
  });

  it("never skips without a stamp, without a file, or inside the margin", () => {
    seed("s", 1);
    const file = join(dir, "events", "s.jsonl");
    const now = new Date().toISOString();
    expect(isUnchangedSinceConsolidated(file, undefined)).toBe(false);
    expect(
      isUnchangedSinceConsolidated(file, {
        lastConsolidatedEventId: null,
        lastConsolidatedAt: null,
        episodeCount: 0,
      }),
    ).toBe(false);
    expect(
      isUnchangedSinceConsolidated(join(dir, "events", "missing.jsonl"), {
        lastConsolidatedEventId: "x",
        lastConsolidatedAt: now,
        episodeCount: 0,
      }),
    ).toBe(false);
    // Written 30 s before the stamp: inside the 60 s margin, so it is still opened.
    const t = new Date(Date.now() - 30_000);
    utimesSync(file, t, t);
    expect(
      isUnchangedSinceConsolidated(file, {
        lastConsolidatedEventId: "x",
        lastConsolidatedAt: now,
        episodeCount: 0,
      }),
    ).toBe(false);
  });
});
