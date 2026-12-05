// FORK 2026-11-29 (lane prompt-hooks): replay 50 owner prompts with the side runs around them, on synthetic data.
//
// Two numbers, before and after:
//   1. the before_prompt_build hooks' total per prompt (prefrontal x2, active-memory, total-recall), called for real
//      on a synthetic home at the Pi's sizes, from the tree under test;
//   2. how many side runs started their set-up while an owner turn was being prepared, and how many ran at once,
//      on a virtual clock: "before" starts each side run when it is asked for (no governor), "after" sends each
//      through the side-run governor (src/infra/side-run-governor.ts).
//
// The timeline is synthetic. Rates per owner turn come from the Pi's turn spans of 2026-11-28 22:00-24:00
// (30 owner turns; 83 jev-explain, 9 thalamus-tutor, 8 fractal, 3 title-suggest, 2 announce runs). Durations are
// round numbers near what the spans show. One 10-minute stretch has MemAvailable at 8 % (the 23:15-23:25 shape).
//
//   node_modules/.bin/tsx scripts/side-run-replay.ts --root <tree> --mode before|after [--home <dir>] [--no-hooks]
//     [--seed N] [--lease run|setup] [--max-concurrent N] [--owner-read-ms N]
// The home is generated if missing (a 12.6 MB session store, 308 recipes, a 146 MB experience log). Absolute numbers
// are the machine's; compare before with after on the same machine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const arg = (name: string, d?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const ROOT = path.resolve(arg("root", process.cwd())!);
const MODE = (arg("mode", "after") as "before" | "after") ?? "after";
const HOME = path.resolve(arg("home", path.join(os.tmpdir(), "side-run-replay-home"))!);
const WITH_HOOKS = !process.argv.includes("--no-hooks");
const TIMELINE_SEED = Number(arg("seed", "4242"));
// What a lease covers: the whole side run (the governor's rule today), or only its set-up stages (a variant to
// compare: the slot is given back at the run's first model call).
const LEASE = (arg("lease", "run") as "run" | "setup") ?? "run";
const MAX_CONCURRENT = Number(arg("max-concurrent", "1"));
const PROMPTS = 50;

// ─── deterministic randomness ──────────────────────────────────────────────────────────────────────────────
let seed = 2026_11_29;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const WORDS =
  "deploy build test review gateway session memory recipe plan email draft invoice calendar whatsapp teams outlook pdf report chart robot camera vision dataset train model fix bug refactor feature page site post publish clean disk weather trip flight hotel family".split(
    " ",
  );
const words = (n: number) =>
  Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(" ");

// ─── synthetic home ────────────────────────────────────────────────────────────────────────────────────────
function makeHome(home: string): void {
  if (fs.existsSync(path.join(home, ".ready"))) {
    return;
  }
  fs.rmSync(home, { recursive: true, force: true });
  const oc = path.join(home, ".openclaw");
  const recipe = (dir: string, slug: string) => {
    fs.mkdirSync(dir, { recursive: true });
    const tags = Array.from({ length: 6 }, () => JSON.stringify(words(1))).join(", ");
    const body = Array.from({ length: 6 }, (_, i) => `## Step ${i + 1}\n\n${words(80)}\n`).join(
      "\n",
    );
    fs.writeFileSync(
      path.join(dir, "recipe.md"),
      `---\nslug: ${slug}\ntitle: ${words(4)}\nsummary: ${words(18)}\ntags: [${tags}]\n---\n\n${body}`,
    );
  };
  for (let i = 0; i < 60; i++) {
    recipe(path.join(oc, "recipes", `overlay-${i}`), `overlay-${i}`);
  }
  for (let i = 0; i < 150; i++) {
    recipe(path.join(oc, "workspace", "kits", "bridged-skills", `skill-${i}`), `skill-${i}`);
  }
  const arch = path.join(oc, "engram", "recipe-archive");
  fs.mkdirSync(arch, { recursive: true });
  const index: Record<string, { recipeId: string; versions: number[] }> = {};
  for (let i = 0; i < 80; i++) {
    const id = `globalcaos/overlay-${i}`;
    index[id] = { recipeId: id, versions: [1, 2, 3] };
    const vdir = path.join(arch, id.replace(/[^a-zA-Z0-9._-]+/g, "_"));
    fs.mkdirSync(vdir, { recursive: true });
    for (const v of [1, 2, 3]) {
      fs.writeFileSync(
        path.join(vdir, `v${v}.json`),
        JSON.stringify({ body: words(300), fitness: { successRate: 0.3 + rnd() * 0.6 } }),
      );
    }
  }
  fs.writeFileSync(path.join(arch, "index.json"), JSON.stringify(index, null, 2));
  const sess = path.join(oc, "agents", "main", "sessions");
  fs.mkdirSync(sess, { recursive: true });
  const store: Record<string, unknown> = {};
  for (let i = 0; i < 520; i++) {
    store[i === 0 ? "agent:main:main" : `agent:main:tinker:t${i.toString(36)}`] = {
      sessionId: `sid-${i}`,
      updatedAt: Date.now() - i * 60_000,
      lastChannel: "webchat",
      systemPromptReport: {
        blocks: Array.from({ length: 55 }, () => ({ name: words(2), text: words(50) })),
      },
      skillsSnapshot: { version: 3, skills: Array.from({ length: 100 }, () => words(1)) },
    };
  }
  fs.writeFileSync(path.join(sess, "sessions.json"), JSON.stringify(store, null, 2));
  const cc = path.join(oc, "engram", "events", "cc-experience.jsonl");
  fs.mkdirSync(path.dirname(cc), { recursive: true });
  const fd = fs.openSync(cc, "w");
  for (let n = 0, size = 0; size < 146 * 1048576; ) {
    const chunk = Array.from({ length: 1000 }, () =>
      JSON.stringify({
        id: `E${n++}`,
        timestamp: "2026-11-28T20:00:00.000Z",
        turnId: n,
        sessionKey: "cc-experience",
        kind: "system_event",
        content: `learned: ${"detail ".repeat(140)}`,
        tokens: 250,
      }),
    ).join("\n");
    fs.writeSync(fd, `${chunk}\n`);
    size += chunk.length + 1;
  }
  fs.closeSync(fd);
  fs.writeFileSync(path.join(home, ".ready"), "");
}

// ─── part 1: the hooks, for real ───────────────────────────────────────────────────────────────────────────
async function replayHooks(): Promise<Record<string, unknown>> {
  const storePath = path.join(HOME, ".openclaw", "agents", "main", "sessions", "sessions.json");
  const noop = () => undefined;
  const fake = (id: string, extra: Record<string, unknown>) => {
    const hooks: Array<{ name: string; fn: Function; priority: number; plugin: string }> = [];
    const base: Record<string, unknown> = {
      id,
      name: id,
      config: {},
      pluginConfig: {},
      logger: { info: noop, warn: noop, debug: noop, error: noop },
      on: (name: string, fn: Function, o?: { priority?: number }) =>
        hooks.push({ name, fn, priority: o?.priority ?? 0, plugin: id }),
      ...extra,
    };
    return {
      hooks,
      api: new Proxy(base, {
        get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : noop),
      }),
    };
  };
  const { loadSessionStore } = await import(path.join(ROOT, "src/config/sessions/store-load.ts"));
  const { updateSessionStore } = await import(path.join(ROOT, "src/config/sessions/store.ts"));
  const all: Array<{ name: string; fn: Function; priority: number; plugin: string }> = [];
  const pf = fake("tinkerclaw-prefrontal", {});
  (
    (await import(path.join(ROOT, "extensions/tinkerclaw-prefrontal/index.ts"))).default as Function
  )(pf.api);
  all.push(...pf.hooks);
  const amConfig = { agents: ["main"], allowedChatTypes: ["direct"] };
  const cfgFile = {
    plugins: { entries: { "active-memory": { enabled: true, config: amConfig } } },
  };
  const am = fake("active-memory", {
    pluginConfig: amConfig,
    config: { session: { store: storePath } },
    runtime: {
      agent: {
        // No model in the replay: the recall answers "NONE" the way the Pi's ran (no `active-memory-` run in 2 h).
        runEmbeddedPiAgent: async () => ({ payloads: [{ text: "NONE" }] }),
        session: { resolveStorePath: () => storePath, loadSessionStore, saveSessionStore: noop },
      },
      state: { resolveStateDir: () => path.join(HOME, ".openclaw") },
      config: { current: () => cfgFile, loadConfig: () => cfgFile },
    },
  });
  (
    (await import(path.join(ROOT, "extensions/active-memory/index.ts"))).default as {
      register: Function;
    }
  ).register(am.api);
  all.push(...am.hooks);
  const tr = fake("tinkerclaw-total-recall", {});
  (
    (await import(path.join(ROOT, "extensions/tinkerclaw-total-recall/index.ts"))).default as {
      register: Function;
    }
  ).register(tr.api);
  all.push(...tr.hooks);
  const bpb = all
    .filter((h) => h.name === "before_prompt_build")
    .toSorted((a, b) => b.priority - a.priority);
  const bmr = all.filter((h) => h.name === "before_model_resolve");
  // The first owner prompt comes a little after the start, as after a restart.
  await new Promise((r) => setTimeout(r, 25_000));
  const totals: number[] = [];
  const perPlugin: Record<string, number[]> = {};
  for (let i = 0; i < PROMPTS; i++) {
    const prompt = `Please ${words(10)} and then ${words(6)}, step ${i}.`;
    const ctx = {
      sessionKey: `agent:main:tinker:t${(i % 5) + 1}`,
      sessionId: `sid-${(i % 5) + 1}`,
      runId: `owner-${i}`,
      trigger: "user",
      messageProvider: "webchat",
      agentId: "main",
    };
    for (const h of bmr) {
      await h.fn({ prompt }, ctx);
    }
    let total = 0;
    for (const h of bpb) {
      const t = performance.now();
      await h.fn({ prompt, messages: [] }, ctx);
      const ms = performance.now() - t;
      total += ms;
      (perPlugin[`${h.plugin}:${h.priority}`] ??= []).push(ms);
    }
    totals.push(total);
    // The turn writes the store, as every run does.
    await updateSessionStore(storePath, (s: Record<string, { updatedAt?: number }>) => {
      const k = `agent:main:tinker:t${(i % 500) + 10}`;
      if (s[k]) {
        s[k] = { ...s[k], updatedAt: Date.now() };
      }
    });
  }
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const sum = (xs: number[]) => ({
    mean: r1(xs.reduce((a, b) => a + b, 0) / xs.length),
    max: r1(Math.max(...xs)),
    first: r1(xs[0]),
  });
  return {
    hooksTotalPerPrompt: sum(totals),
    perPlugin: Object.fromEntries(Object.entries(perPlugin).map(([k, v]) => [k, sum(v)])),
  };
}

// ─── part 2: the side runs, on a virtual clock ─────────────────────────────────────────────────────────────
type Timer = { at: number; fn: () => void; id: number };
async function replaySideRuns(): Promise<Record<string, unknown>> {
  // A virtual clock: the governor's Date.now and setTimeout run on it.
  let now = 0;
  const timers: Timer[] = [];
  let nextId = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realDateNow = Date.now;
  (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms = 0) => {
    const t = { at: now + Math.max(1, ms), fn, id: nextId++, unref() {} };
    timers.push(t);
    return t;
  }) as unknown as typeof setTimeout;
  (globalThis as { clearTimeout: unknown }).clearTimeout = ((t: Timer | undefined) => {
    const i = t ? timers.indexOf(t) : -1;
    if (i >= 0) {
      timers.splice(i, 1);
    }
  }) as unknown as typeof clearTimeout;
  Date.now = () => now;
  const flush = () => new Promise((r) => setImmediate(r));
  const advanceTo = async (t: number) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > t) {
        break;
      }
      timers.shift();
      now = next.at;
      next.fn();
      await flush();
    }
    now = t;
    await flush();
  };

  // "before" has no governor: each side run starts when it is asked for. The tree under test may predate it.
  const gov =
    MODE === "after" ? await import(path.join(ROOT, "src/infra/side-run-governor.ts")) : undefined;
  // Pressure: MemAvailable at 8 % for 10 minutes, from minute 40.
  const short = { meminfo: "MemTotal: 16000000 kB\nMemAvailable: 1300000 kB\n" };
  const calm = { meminfo: "MemTotal: 16000000 kB\nMemAvailable: 6000000 kB\n" };
  const pressureAt = (t: number) => t >= 40 * 60_000 && t < 50 * 60_000;
  gov?.__testing.reset({
    now: () => now,
    readFiles: () => (pressureAt(now) ? short : calm),
    settings: {
      maxConcurrent: MAX_CONCURRENT,
      ...(arg("owner-read-ms") ? { ownerReadMs: Number(arg("owner-read-ms")) } : {}),
    },
  });

  // The timeline, on its own random stream (the home generation above may or may not have run).
  seed = TIMELINE_SEED;
  type Kind = "amygdala" | "thalamus-tutor" | "fractal" | "title-suggest" | "announce";
  // Set-up stages of a side run on the Pi, calm: 5-10 s (turn spans). Explainer model calls: 75 s to 4 min
  // (amygdala explain.ts notes); each caller's own clock is 180 s, which withdraws a request held that long.
  const SETUP_MS = 8_000;
  const OWN_CLOCK_MS: Partial<Record<Kind, number>> = {
    amygdala: 180_000,
    "thalamus-tutor": 180_000,
  };
  const RUN_MS: Record<Kind, number> = {
    amygdala: 75_000,
    "thalamus-tutor": 30_000,
    fractal: 60_000,
    "title-suggest": 5_000,
    announce: 20_000,
  };
  const PER_TURN: Array<[Kind, number]> = [
    ["amygdala", 83 / 30],
    ["thalamus-tutor", 9 / 30],
    ["fractal", 8 / 30],
    ["title-suggest", 3 / 30],
    ["announce", 2 / 30],
  ];
  const owners: Array<{ prepFrom: number; prepTo: number; end: number; key: string }> = [];
  const asks: Array<{ at: number; kind: Kind }> = [];
  let t = 30_000;
  for (let i = 0; i < PROMPTS; i++) {
    const prep = 8_000;
    const run = 40_000 + rnd() * 60_000;
    owners.push({
      prepFrom: t,
      prepTo: t + prep,
      end: t + prep + run,
      key: `agent:main:tinker:t${(i % 5) + 1}`,
    });
    for (const [kind, rate] of PER_TURN) {
      let n = Math.floor(rate) + (rnd() < rate - Math.floor(rate) ? 1 : 0);
      while (n-- > 0) {
        // Explainers come during the turn (a few seconds after a tool call); the rest at its end.
        const at = kind === "amygdala" ? t + prep + rnd() * run : t + prep + run + rnd() * 2_000;
        asks.push({ at, kind });
      }
    }
    // The owner reads the reply and types the next prompt: 5 s to 1 min.
    t += prep + run + 5_000 + rnd() * 55_000;
  }
  const horizon = t + 60 * 60_000;
  type Ev = { at: number; order: number; go: () => void };
  const events: Ev[] = [];
  for (const o of owners) {
    events.push({
      at: o.prepFrom,
      order: 0,
      go: () => gov?.noteOwnerTurnPreparing(o.key, "replay"),
    });
    events.push({ at: o.prepTo, order: 1, go: () => gov?.noteOwnerTurnReady(o.key) });
    events.push({ at: o.end, order: 1, go: () => gov?.noteOwnerTurnEnded(o.key) });
  }
  const started: Array<{ kind: Kind; askedAt: number; setupFrom: number; end: number }> = [];
  const dropped: Kind[] = [];
  const withdrawn: Kind[] = [];
  const start = (kind: Kind, askedAt: number, release?: () => void) => {
    const run = { kind, askedAt, setupFrom: now, end: now + SETUP_MS + RUN_MS[kind] };
    started.push(run);
    const releaseAt = LEASE === "setup" ? now + SETUP_MS : run.end;
    timers.push({ at: releaseAt, fn: () => release?.(), id: nextId++ });
  };
  for (const a of asks) {
    events.push({
      at: a.at,
      order: 2,
      go: () => {
        if (!gov) {
          return start(a.kind, a.at);
        }
        const askedAt = now;
        const clock = OWN_CLOCK_MS[a.kind];
        const ac = new AbortController();
        if (clock) {
          setTimeout(() => ac.abort(), clock);
        }
        void gov
          .acquireSideRun({ kind: a.kind, ...(clock ? { signal: ac.signal } : {}) })
          .then((lease: { release(): void } | null) => {
            if (lease) {
              start(a.kind, askedAt, () => lease.release());
            } else if (ac.signal.aborted) {
              withdrawn.push(a.kind);
            } else {
              dropped.push(a.kind);
            }
          });
      },
    });
  }
  events.sort((x, y) => x.at - y.at || x.order - y.order);
  for (const e of events) {
    await advanceTo(e.at);
    e.go();
    await flush();
  }
  await advanceTo(horizon);

  // Count.
  const overlaps = started.filter((s) =>
    owners.some((o) => s.setupFrom < o.prepTo && s.setupFrom + SETUP_MS > o.prepFrom),
  ).length;
  const edges = started.flatMap((s) => [
    [s.setupFrom, 1],
    [s.end, -1],
  ]) as Array<[number, number]>;
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let maxConcurrent = 0;
  for (const [, d] of edges) {
    maxConcurrent = Math.max(maxConcurrent, (cur += d));
  }
  const inPressure = started.filter((s) => pressureAt(s.setupFrom)).length;
  const preparationsHit = owners.filter((o) =>
    started.some((s) => s.setupFrom < o.prepTo && s.setupFrom + SETUP_MS > o.prepFrom),
  ).length;
  // Concurrent set-ups: the main-thread part.
  const setupEdges = started.flatMap((s) => [
    [s.setupFrom, 1],
    [s.setupFrom + SETUP_MS, -1],
  ]) as Array<[number, number]>;
  setupEdges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let curSetup = 0;
  let maxSetups = 0;
  for (const [, d] of setupEdges) {
    maxSetups = Math.max(maxSetups, (curSetup += d));
  }
  const waits = started.map((s) => s.setupFrom - s.askedAt);
  Date.now = realDateNow;
  (globalThis as { setTimeout: unknown }).setTimeout = realSetTimeout;
  return {
    ownerTurns: owners.length,
    sideRunsAsked: asks.length,
    sideRunsStarted: started.length,
    sideRunsDropped: dropped.length,
    sideRunsWithdrawnByOwnClock: Object.fromEntries(
      [...new Set(withdrawn)].map((k) => [k, withdrawn.filter((x) => x === k).length]),
    ),
    sideRunsNotStartedByEnd: asks.length - started.length - dropped.length - withdrawn.length,
    setupOverlappingOwnerPreparation: overlaps,
    ownerPreparationsWithASideRunSetup: preparationsHit,
    maxConcurrentSetups: maxSetups,
    maxConcurrentSideRuns: maxConcurrent,
    startedDuringMemoryPressure: inPressure,
    waitBeforeStartS: {
      mean: Math.round(waits.reduce((a, b) => a + b, 0) / Math.max(1, waits.length) / 100) / 10,
      max: Math.round(Math.max(0, ...waits) / 100) / 10,
    },
  };
}

process.env.HOME = HOME;
process.env.OPENCLAW_SIDE_RUNS = MODE === "after" ? "on" : "off";
process.env.OPENCLAW_TOTAL_RECALL_PREWARM_MS = "20000";
makeHome(HOME);
const hooks = WITH_HOOKS ? await replayHooks() : undefined;
const sideRuns = await replaySideRuns();
console.log(
  JSON.stringify(
    {
      mode: MODE,
      root: ROOT,
      seed: TIMELINE_SEED,
      lease: LEASE,
      maxConcurrent: MAX_CONCURRENT,
      hooks,
      sideRuns,
    },
    null,
    2,
  ),
);
process.exit(0);
