import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  registerTaskRanker,
  type RankedEntry,
  type TaskRankInput,
  type TaskRanking,
} from "openclaw/plugin-sdk/fork-thalamus";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import register from "../index.js";
import { invalidateRecipeIndexCache } from "../recipe-matcher.js";

// FORK 2026-11-29: the matcher starts the run's ranking at before_model_resolve, so the Jev wait runs beside the run's
// set-up. The text the prompt-build hook adds must be the same as when it asked itself.

type Hook = (e: unknown, c: unknown) => Promise<{ prependContext?: string } | undefined>;
let home: string;
let prevHome: string | undefined;
let prevUserHome: string | undefined;
let resolveHook: Hook;
let promptHook: Hook;

const use = (cardId: string, score: number): RankedEntry => ({
  cardId,
  mode: "USE",
  source: "jev",
  score,
  modeScore: score,
  recallRank: 0,
});

beforeAll(async () => {
  prevHome = process.env.OPENCLAW_HOME;
  prevUserHome = process.env.HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), "early-ranking-"));
  process.env.OPENCLAW_HOME = home;
  process.env.HOME = home;
  vi.spyOn(os, "homedir").mockReturnValue(home);
  await fs.mkdir(path.join(home, "recipes", "trip-planner-recipe"), { recursive: true });
  await fs.writeFile(
    path.join(home, "recipes", "trip-planner-recipe", "recipe.md"),
    `---\nslug: "trip-planner-recipe"\ntitle: "Plan a family trip"\nsummary: "flights and a motorhome for the family holiday"\ntriggers: ["plan a family trip", "motorhome holiday", "family holiday flights"]\n---\n### 1. Pick dates\nbody\n### 2. Flights\nbody\n`,
  );
  invalidateRecipeIndexCache();
  const hooks: Array<{ name: string; fn: Hook; priority?: number }> = [];
  const api = createTestPluginApi({
    id: "tinkerclaw-prefrontal",
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    config: { plugins: { entries: {} } } as never,
    on: ((name: string, fn: never, opts?: { priority?: number }) =>
      void hooks.push({ name, fn, priority: opts?.priority })) as never,
  } as never);
  (api as unknown as { broadcast: unknown }).broadcast = () => {};
  register(api as never);
  resolveHook = hooks.find(
    (h) => h.name === "before_model_resolve" && h.priority === undefined,
  )!.fn;
  promptHook = hooks.find((h) => h.name === "before_prompt_build" && h.priority === 20)!.fn;
});
afterAll(async () => {
  if (prevHome === undefined) {
    delete process.env.OPENCLAW_HOME;
  } else {
    process.env.OPENCLAW_HOME = prevHome;
  }
  vi.restoreAllMocks();
  if (prevUserHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = prevUserHome;
  }
  // The catalog is published in the background and may still be writing below this folder.
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

const TRIP = "Plan a family trip with a motorhome holiday and flights to Scotland in August";
let n = 0;
const ctx = (runId: string) => ({
  sessionKey: `agent:main:tinker:early${(n += 1)}`,
  runId,
  trigger: "user",
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function slowRanker(ms: number) {
  const calls: TaskRankInput[] = [];
  const off = registerTaskRanker(async (input) => {
    calls.push(input);
    await sleep(ms);
    return {
      ranked: true,
      runId: input.runId,
      basis: "own",
      result: {
        use: [use("recipe:trip-planner-recipe", 0.92)],
        inspire: [],
        source: "jev",
        asked: 1,
        answered: 1,
        dropped: 0,
      },
    } satisfies TaskRanking;
  });
  return { calls, off };
}

describe("early ranking at model resolve", () => {
  it("adds the same text as asking at prompt build, and the prompt hook no longer waits for Jev", async () => {
    const r = slowRanker(300);
    try {
      let t = Date.now();
      const plain = await promptHook({ prompt: TRIP, messages: [] }, ctx("r-plain"));
      const plainMs = Date.now() - t;

      const c = ctx("r-early");
      await resolveHook({ prompt: TRIP }, c);
      await sleep(350); // the run's set-up stages
      t = Date.now();
      const early = await promptHook({ prompt: TRIP, messages: [] }, c);
      const earlyMs = Date.now() - t;

      expect(early).toEqual(plain);
      expect(plain?.prependContext).toContain("<recipe_advice");
      expect(r.calls.map((x) => x.runId)).toEqual(["r-plain", "r-early"]);
      expect(r.calls[1]).toMatchObject({ text: TRIP, sessionKey: c.sessionKey, trigger: "user" });
      expect(plainMs).toBeGreaterThanOrEqual(280);
      expect(earlyMs).toBeLessThan(150);
    } finally {
      r.off();
    }
  });

  it("asks again with the prompt-build prompt when it differs from the one seen at model resolve", async () => {
    const r = slowRanker(10);
    try {
      const c = ctx("r-diff");
      await resolveHook({ prompt: TRIP }, c);
      const other = `${TRIP}, and book the ferry`;
      const out = await promptHook({ prompt: other, messages: [] }, c);
      expect(r.calls.map((x) => x.text)).toEqual([TRIP, other]);
      const reference = await promptHook({ prompt: other, messages: [] }, ctx("r-diff-ref"));
      expect(out).toEqual(reference);
    } finally {
      r.off();
    }
  });

  it("does not start early for a follow-up without a subject, a subagent, a heartbeat, a slash command or a message of another agent", async () => {
    const r = slowRanker(1);
    try {
      await resolveHook({ prompt: "Go ahead with it" }, ctx("r-follow"));
      await resolveHook({ prompt: TRIP }, { ...ctx("r-sub"), sessionKey: "agent:main:subagent:x" });
      await resolveHook({ prompt: TRIP }, { ...ctx("r-hb"), trigger: "heartbeat" });
      await resolveHook({ prompt: "/compact" }, ctx("r-slash"));
      await resolveHook(
        { prompt: TRIP },
        { ...ctx("r-agent"), inputProvenanceKind: "inter_session" },
      );
      expect(r.calls).toEqual([]);
    } finally {
      r.off();
    }
  });
});
