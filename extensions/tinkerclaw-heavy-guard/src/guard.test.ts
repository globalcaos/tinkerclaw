import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import entry from "../index.js";
import { createHeavyGuard, type HookOpts, type HookRun } from "./guard.js";
import {
  compileRules,
  simpleCommands,
  stripRedirects,
  verdict,
  type HeavyRulesFile,
} from "./match.js";

// The real spawn unless a test puts a fake in `fakeSpawn.fn`; the real-process tests below need the real one.
const fakeSpawn = vi.hoisted(() => ({ fn: undefined as undefined | (() => unknown) }));
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) =>
      fakeSpawn.fn ? fakeSpawn.fn() : actual.spawn(...args),
  };
});

const SAMPLE = path.resolve(__dirname, "../heavy-rules.sample.json");
const T = fs.mkdtempSync(path.join(os.tmpdir(), "heavy-guard-"));
afterAll(() => fs.rmSync(T, { recursive: true, force: true }));
const HOME = path.join(T, "home");
const NOW = 1_800_000_000_000;
const UP = {
  hosts: {
    build1: { up: true, ts: NOW / 1000, cores: 16, load1: 17, memAvailGB: 28, freeCores: 12.6 },
    spark: { up: true, ts: NOW / 1000, cores: 20, load1: 2, memAvailGB: 70, freeCores: 13.7 },
  },
};
const rules = compileRules(JSON.parse(fs.readFileSync(SAMPLE, "utf8")) as HeavyRulesFile);
const env = { home: HOME, now: NOW / 1000 };

function setup(state: unknown = UP) {
  const dir = fs.mkdtempSync(path.join(T, "case-"));
  const statePath = path.join(dir, "state.json");
  if (state !== null) fs.writeFileSync(statePath, JSON.stringify(state));
  const logs: string[] = [];
  const guard = createHeavyGuard(
    {
      rulesPath: SAMPLE,
      statePath,
      offFile: path.join(dir, "off"),
      logPath: path.join(dir, "heavy-guard.log"),
    },
    { log: (m) => logs.push(m), env: {}, home: HOME, now: () => NOW },
  );
  return { dir, guard, logs };
}

describe("heavy-guard rule engine", () => {
  it("reads commands like a shell: chains, cd, bash -c, $(...), wrappers, quotes, comments, heredocs", () => {
    expect(
      simpleCommands(
        "cd /tmp/x && nice -n 19 ffmpeg -i 'a b.mp4' out.mp4 | tail -3; echo ok # vitest",
      ),
    ).toEqual([
      ["cd", "/tmp/x"],
      ["nice", "-n", "19", "ffmpeg", "-i", "a b.mp4", "out.mp4"],
      ["tail", "-3"],
      ["echo", "ok"],
    ]);
    expect(
      stripRedirects(["ffmpeg", "-i", "a", "b", "2>&1", ">", "log.txt", "2>/dev/null"]),
    ).toEqual(["ffmpeg", "-i", "a", "b"]);
    const v = (cmd: string, cwd?: string) => verdict(rules, cmd, cwd, UP, env);
    expect(v("bash -c 'cd /tmp/wt && pnpm test'").rule).toBe("node-test-build");
    expect(v('echo "$(pnpm build)"', "/tmp/wt").rule).toBe("node-test-build");
    expect(v("timeout 600 env CI=1 npx vitest run a.test.ts", "/tmp/wt").heavy).toBe(true);
    expect(v("cat > /tmp/x.sh <<'EOF'\npnpm build\nEOF").heavy).toBe(false);
    expect(v("grep -rn vitest docs", "/tmp/wt").heavy).toBe(false);
    expect(v("ssh spark 'cd w && pnpm build'").heavy).toBe(false);
    expect(v("pnpm build # pi-only: the staged build", "/tmp/wt").heavy).toBe(false);
    expect(v("ffmpeg -i a.mkv -c copy a.mp4", "/tmp/x").heavy).toBe(false);
  });

  it("names the exact replacement, from the folder the command ran in, without its redirections", () => {
    const v = verdict(
      rules,
      "cd /tmp/jarvis/v && ffmpeg -i a.mkv a.mp4 2>&1 | tail -3",
      HOME,
      UP,
      env,
    );
    expect(v.refuse).toBe(true);
    expect(v.instead).toBe(
      "cd /tmp/jarvis/v && offload --name ffmpeg-encode -- ffmpeg -i a.mkv a.mp4",
    );
    expect(v.message).toMatch(/Build1 \(the team's work machine\) has 12.6 free cores/);
    expect(v.message).toMatch(/# pi-only/);
    // absolute paths in a wide folder: the files' own folder, the paths made relative
    const w = verdict(rules, "ffmpeg -i /tmp/jarvis/v/a.mkv /tmp/jarvis/v/a.mp4", HOME, UP, env);
    expect(w.instead).toBe(
      "cd /tmp/jarvis/v && offload --name ffmpeg-encode -- ffmpeg -i a.mkv a.mp4",
    );
    const m = verdict(rules, "pnpm vitest run a.test.ts", "/tmp/wt", UP, env);
    expect(m.instead).toBe("cd /tmp/wt && minion test -- pnpm vitest run a.test.ts");
    expect(m.hosts).toEqual(["spark"]);
  });

  it("refuses only when a host in the registry has room; a private folder never goes to Build1", () => {
    const cmd = "ffmpeg -i a.mp4 b.mp4";
    expect(verdict(rules, cmd, "/tmp/x", undefined, env)).toMatchObject({
      heavy: true,
      refuse: false,
    });
    expect(verdict(rules, cmd, "/tmp/x", { hosts: {} }, env).refuse).toBe(false);
    const stale = {
      hosts: {
        build1: { ...UP.hosts.build1, ts: NOW / 1000 - 600 },
        spark: { ...UP.hosts.spark, up: false },
      },
    };
    expect(verdict(rules, cmd, "/tmp/x", stale, env).refuse).toBe(false);
    const full = {
      hosts: {
        build1: { ...UP.hosts.build1, freeCores: 1 },
        spark: { ...UP.hosts.spark, freeCores: 0.5 },
      },
    };
    expect(verdict(rules, cmd, "/tmp/x", full, env).refuse).toBe(false);
    // the old probe shape (no freeCores): room by load
    expect(
      verdict(
        rules,
        cmd,
        "/tmp/x",
        { hosts: { spark: { up: true, ts: NOW / 1000, cores: 20, load1: 1, memAvailGB: 40 } } },
        env,
      ).refuse,
    ).toBe(true);
    expect(verdict(rules, cmd, `${HOME}/.openclaw/media`, UP, env).hosts).toEqual(["spark"]);
  });
});

describe("heavy-guard before_tool_call", () => {
  it("blocks a heavy exec call with the replacement and logs one line", async () => {
    const { dir, guard, logs } = setup();
    const r = await guard(
      { toolName: "exec", params: { command: "ffmpeg -i a.mp4 b.mp4", workdir: "/tmp/x" } },
      { sessionKey: "agent:main:t" },
    );
    expect(r?.block).toBe(true);
    expect(r?.blockReason).toMatch(
      /cd \/tmp\/x && offload --name ffmpeg-encode -- ffmpeg -i a\.mp4 b\.mp4/,
    );
    expect(logs.filter((l) => l.startsWith("refused"))).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(dir, "heavy-guard.log"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
  });

  it("lets through light commands, other tools, an argv command it can read, and everything when switched off", async () => {
    const { dir, guard } = setup();
    expect(
      guard({ toolName: "exec", params: { command: "ls -la /tmp", workdir: "/tmp" } }),
    ).toBeUndefined();
    expect(guard({ toolName: "read", params: { command: "ffmpeg -i a b" } })).toBeUndefined();
    expect(
      (
        await guard({
          toolName: "shell",
          params: { command: ["ffmpeg", "-i", "a.mp4", "b.mp4"], cwd: "/tmp/x" },
        })
      )?.block,
    ).toBe(true);
    fs.writeFileSync(path.join(dir, "off"), "");
    expect(
      guard({ toolName: "exec", params: { command: "ffmpeg -i a.mp4 b.mp4", workdir: "/tmp/x" } }),
    ).toBeUndefined();
    const logs: string[] = [];
    const offByEnv = createHeavyGuard(
      {
        rulesPath: SAMPLE,
        statePath: path.join(dir, "state.json"),
        offFile: path.join(dir, "none"),
      },
      {
        log: (m) => logs.push(m),
        env: { OPENCLAW_HEAVY_GUARD: "off" },
        home: HOME,
        now: () => NOW,
      },
    );
    expect(
      offByEnv({
        toolName: "exec",
        params: { command: "ffmpeg -i a.mp4 b.mp4", workdir: "/tmp/x" },
      }),
    ).toBeUndefined();
  });

  it("keeps develop's command and folder for the heavy rules: no nativeCwd, no cmd", async () => {
    // Desk1 only: an unknown folder may go to Desk1, /srv/project may not.
    const { guard } = setup({ hosts: { build1: UP.hosts.build1 } });
    const ffmpeg = "ffmpeg -i a.mp4 b.mp4";
    const r = await guard({
      toolName: "exec",
      params: { command: ffmpeg, nativeCwd: "/srv/project" },
    });
    expect(r?.blockReason).toMatch(/^Refused on the Pi \(heavy-guard, rule ffmpeg-encode\)/);
    expect(r?.blockReason).toContain("cd <the job's folder> && offload");
    expect(
      guard({ toolName: "exec", params: { command: ffmpeg, cwd: "/srv/project" } }),
    ).toBeUndefined();
    expect(
      guard({ toolName: "exec_command", params: { cmd: ["ffmpeg", "-i", "a.mp4", "b.mp4"] } }),
    ).toBeUndefined();
  });

  it("fails open: no rules file, a broken rules file, no host registry", () => {
    const logs: string[] = [];
    const base = {
      statePath: path.join(T, "nostate.json"),
      offFile: path.join(T, "nooff"),
      logPath: path.join(T, "l.log"),
    };
    const deps = { log: (m: string) => logs.push(m), env: {}, home: HOME, now: () => NOW };
    const call = {
      toolName: "exec",
      params: { command: "ffmpeg -i a.mp4 b.mp4", workdir: "/tmp/x" },
    };
    expect(
      createHeavyGuard({ ...base, rulesPath: path.join(T, "missing.json") }, deps)(call),
    ).toBeUndefined();
    const broken = path.join(T, "broken.json");
    fs.writeFileSync(broken, "{");
    const g = createHeavyGuard({ ...base, rulesPath: broken }, deps);
    expect(g(call)).toBeUndefined();
    expect(g(call)).toBeUndefined();
    expect(logs.filter((l) => l.startsWith("error")).length).toBe(1);
    expect(createHeavyGuard({ ...base, rulesPath: SAMPLE }, deps)(call)).toBeUndefined();
  });
});

describe("heavy-guard Wenlow hook", () => {
  const ROUTE =
    "REFUSED: run it on Desk1:\n  wenlow-run run --name bed --src /w/s/W -- 'node tests/sealife/bed.mjs'";
  type RunHook = (hook: string, input: string, opts: HookOpts) => Promise<HookRun>;
  function wenlowSetup(
    runHook: RunHook,
    hookBudgetMs?: number,
    extra: { defaultCwd?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    const dir = fs.mkdtempSync(path.join(T, "wenlow-"));
    const statePath = path.join(dir, "state.json");
    fs.writeFileSync(statePath, JSON.stringify(UP));
    const wenlowHook = path.join(dir, "wenlow_guard.py");
    fs.writeFileSync(wenlowHook, "");
    const logs: string[] = [];
    const calls: Array<{ hook: string; input: Record<string, unknown>; opts: HookOpts }> = [];
    const guard = createHeavyGuard(
      {
        rulesPath: SAMPLE,
        statePath,
        offFile: path.join(dir, "off"),
        logPath: path.join(dir, "heavy-guard.log"),
        wenlowHook,
        defaultCwd: extra.defaultCwd,
      },
      {
        log: (m) => logs.push(m),
        env: extra.env ?? {},
        home: HOME,
        now: () => NOW,
        hookBudgetMs,
        runHook: (hook, input, opts) => {
          calls.push({ hook, input: JSON.parse(input) as Record<string, unknown>, opts });
          return runHook(hook, input, opts);
        },
      },
    );
    const logFile = () => fs.readFileSync(path.join(dir, "heavy-guard.log"), "utf8");
    return { dir, guard, logs, calls, wenlowHook, logFile };
  }
  const refuseSealife: RunHook = async (_hook, input) =>
    input.includes("sealife") ? { code: 2, stderr: `${ROUTE}\n` } : { code: 0, stderr: "" };
  const commandOf = (c: { input: Record<string, unknown> }) =>
    (c.input.tool_input as { command: string }).command;
  /** A hook that answers like a killed process when its time is up. */
  const hang: RunHook = (_hook, _input, opts) =>
    new Promise((resolve) =>
      // a killed process closes a moment after its deadline
      setTimeout(
        () => resolve({ code: null, signal: "SIGKILL", stderr: "", timedOut: true }),
        opts.timeoutMs + 50,
      ),
    );

  it("hands a candidate to the hook as a Claude PreToolUse call and refuses with its route, logging no command", async () => {
    const { guard, logs, calls, wenlowHook, logFile } = wenlowSetup(refuseSealife);
    const command = "cd /w/s && timeout 55 node W/tests/sealife/bed.mjs";
    const r = await guard(
      { toolName: "exec", params: { command, workdir: "/w/home" } },
      { sessionKey: "agent:main:t" },
    );
    expect(r).toEqual({ block: true, blockReason: ROUTE });
    expect(calls.map(({ hook, input }) => ({ hook, input }))).toEqual([
      {
        hook: wenlowHook,
        input: {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
          cwd: "/w/home",
        },
      },
    ]);
    expect(calls[0].opts.timeoutMs).toBeGreaterThan(10_000);
    expect(calls[0].opts.timeoutMs).toBeLessThanOrEqual(12_000);
    expect(logs).toEqual(["wenlow-refused tool=exec session=agent:main:t"]);
    expect(logFile()).toMatch(/ gateway wenlow-refused tool=exec session=agent:main:t\n$/);
    expect(logFile()).not.toMatch(/sealife|bed\.mjs/);
  });

  it("reads codex shapes, wrapped and variable starts, and gives the hook an absolute folder", async () => {
    const { guard, calls } = wenlowSetup(refuseSealife);
    const blocked = async (params: Record<string, unknown>) =>
      (await guard({ toolName: params.cmd ? "exec_command" : "exec", params }))?.block;
    expect(
      await blocked({ cmd: ["node", "tests/sealife/bed.mjs"], workdir: "W", cwd: "/w/s" }),
    ).toBe(true);
    expect(await blocked({ command: "node bed.mjs", cwd: "/w/s/W/tests/sealife" })).toBe(true);
    expect(
      await blocked({ command: "bash -lc 'cd W && node tests/sealife/bed.mjs'", cwd: "/w/s" }),
    ).toBe(true);
    expect(await blocked({ command: '"$N" W/tests/sealife/bed.mjs', cwd: "/w/s" })).toBe(true);
    // a relative workdir and no cwd: the gateway's folder makes it absolute, never the script's own path
    expect(await blocked({ command: "node tests/sealife/bed.mjs", workdir: "." })).toBe(true);
    expect(await blocked({ command: "node tests/sealife/bed.mjs", workdir: "sub" })).toBe(true);
    expect(calls.map((c) => [commandOf(c), c.input.cwd])).toEqual([
      ["node tests/sealife/bed.mjs", "/w/s/W"],
      ["node bed.mjs", "/w/s/W/tests/sealife"],
      ["bash -lc 'cd W && node tests/sealife/bed.mjs'", "/w/s"],
      ['"$N" W/tests/sealife/bed.mjs', "/w/s"],
      ["node tests/sealife/bed.mjs", process.cwd()],
      ["node tests/sealife/bed.mjs", path.join(process.cwd(), "sub")],
    ]);
  });

  it("takes the folder where exec runs it: defaultCwd only without workdir and cwd; PWD is that folder, not the gateway's", async () => {
    const { guard, calls } = wenlowSetup(refuseSealife, undefined, {
      defaultCwd: "/w/default",
      env: { PWD: "/gateway/own" },
    });
    const command = "node tests/sealife/bed.mjs";
    for (const params of [
      { command, workdir: "." }, // explicit relative workdir: the gateway's folder, as exec, not defaultCwd
      { command, workdir: "sub", cwd: "/w/s" }, // relative to the relayed cwd
      { command, workdir: "/w/abs", cwd: "/w/s" },
      { command, cwd: "/w/s" },
      { command }, // neither: defaultCwd
    ]) {
      expect((await guard({ toolName: "exec", params }))?.block).toBe(true);
    }
    expect(calls.map((c) => [c.input.cwd, c.opts.env.PWD])).toEqual([
      [process.cwd(), process.cwd()],
      ["/w/s/sub", "/w/s/sub"],
      ["/w/abs", "/w/abs"],
      ["/w/s", "/w/s"],
      ["/w/default", "/w/default"],
    ]);
  });

  it("takes the native relay's nativeCwd as the folder, after an explicit cwd, for every form", async () => {
    const { guard, calls } = wenlowSetup(refuseSealife, undefined, { defaultCwd: "/w/default" });
    for (const [toolName, params] of [
      ["exec_command", { cmd: ["node", "bed.mjs"], workdir: "tests/sealife", nativeCwd: "/w/s/W" }],
      ["exec_command", { cmd: "node bed.mjs", nativeCwd: "/w/s/W/tests/sealife" }],
      ["exec", { command: 'node "$PWD/bed.mjs"', nativeCwd: "/w/s/W/tests/sealife" }],
      ["exec", { command: "node bed.mjs", cwd: "/w/x/tests/sealife", nativeCwd: "/w/s" }],
    ] as const) {
      expect((await guard({ toolName, params }))?.block).toBe(true);
    }
    expect(calls.map((c) => [commandOf(c), c.input.cwd, c.opts.env.PWD])).toEqual([
      ["node bed.mjs", "/w/s/W/tests/sealife", "/w/s/W/tests/sealife"],
      ["node bed.mjs", "/w/s/W/tests/sealife", "/w/s/W/tests/sealife"],
      ['node "$PWD/bed.mjs"', "/w/s/W/tests/sealife", "/w/s/W/tests/sealife"],
      ["node bed.mjs", "/w/x/tests/sealife", "/w/x/tests/sealife"],
    ]);
  });

  it("resolves a relative hook path once, against the gateway's folder", async () => {
    const dir = fs.mkdtempSync(path.join(T, "relhook-"));
    const abs = path.join(dir, "scripts", "guard.py");
    fs.mkdirSync(path.dirname(abs));
    fs.writeFileSync(abs, "");
    const hooks: string[] = [];
    const guard = createHeavyGuard(
      {
        rulesPath: SAMPLE,
        offFile: path.join(dir, "off"),
        wenlowHook: path.relative(process.cwd(), abs),
      },
      {
        log: () => {},
        env: {},
        home: HOME,
        runHook: async (hook) => {
          hooks.push(hook);
          return { code: 2, stderr: "REFUSED" };
        },
      },
    );
    await guard({ toolName: "exec", params: { command: "node tests/sealife/a.mjs", cwd: "/w/s" } });
    expect(hooks).toEqual([abs]);
  });

  it("starts no process for ordinary calls, variable reads, host=node, other tools, or while switched off; answers them synchronously", () => {
    const { dir, guard, calls } = wenlowSetup(refuseSealife);
    for (const command of [
      "ls -la /w/s/W/tests/sealife",
      "cat /w/s/W/page.mjs",
      'cat "$PWD/page.mjs"',
      "sed -n 1,20p $HOME/w/s/W/tests/sealife/bed.mjs",
      "git -C /w/s log --oneline -3",
      "node --version",
    ]) {
      expect(guard({ toolName: "exec", params: { command, workdir: "/w/home" } })).toBeUndefined();
    }
    expect(
      guard({
        toolName: "exec",
        params: { command: "node tests/sealife/bed.mjs", workdir: "/w/s/W", host: "node" },
      }),
    ).toBeUndefined();
    expect(
      guard({ toolName: "read", params: { command: "node tests/sealife/bed.mjs" } }),
    ).toBeUndefined();
    fs.writeFileSync(path.join(dir, "off"), "");
    expect(
      guard({
        toolName: "exec",
        params: { command: "node tests/sealife/bed.mjs", workdir: "/w/s" },
      }),
    ).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("three simultaneous candidates: at most two hooks run, the third waits and gets its own route", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { guard, calls, logs } = wenlowSetup(async (_hook, input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight -= 1;
      const cmd = (JSON.parse(input) as { tool_input: { command: string } }).tool_input.command;
      return { code: 2, stderr: `REFUSED: route for ${cmd}\n` };
    });
    const commands = ["a", "b", "c"].map((n) => `node W/tests/sealife/${n}.mjs`);
    const results = await Promise.all(
      commands.map((command, i) =>
        guard(
          { toolName: "exec", params: { command, workdir: "/w/s" } },
          { sessionKey: `agent:main:s${i}` },
        ),
      ),
    );
    expect(results).toEqual(
      commands.map((c) => ({ block: true, blockReason: `REFUSED: route for ${c}` })),
    );
    expect(maxInFlight).toBe(2);
    expect(calls).toHaveLength(3);
    expect(logs.toSorted()).toEqual([
      "wenlow-refused tool=exec session=agent:main:s0",
      "wenlow-refused tool=exec session=agent:main:s1",
      "wenlow-refused tool=exec session=agent:main:s2",
    ]);
  });

  it("refuses with a retry when saturated or out of time, never runs a candidate unchecked, and recovers", async () => {
    let mode: "hang" | "answer" = "hang";
    const { guard, calls, logs, logFile } = wenlowSetup(
      (hook, input, opts) =>
        mode === "hang" ? hang(hook, input, opts) : refuseSealife(hook, input, opts),
      150,
    );
    const call = (i: number) =>
      guard(
        { toolName: "exec", params: { command: `node W/tests/sealife/${i}.mjs`, workdir: "/w/s" } },
        { sessionKey: `agent:main:s${i}` },
      );
    // 2 running + 6 waiting fill it; the 9th is turned away at once
    const pending = Array.from({ length: 8 }, (_, i) => call(i));
    const ninth = await call(8);
    expect(ninth?.block).toBe(true);
    expect(ninth?.blockReason).toMatch(/^REFUSED for now \(the guard is busy\).*wenlow-run/s);
    const rest = await Promise.all(pending);
    for (const r of rest) {
      expect(r?.block).toBe(true);
      expect(r?.blockReason).toMatch(/^REFUSED for now .*wenlow-run/s);
    }
    expect(calls).toHaveLength(2); // the waiters ran out of time before a slot freed
    expect(logs.filter((l) => l.startsWith("wenlow-retry reason=busy "))).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith("wenlow-retry reason=wait "))).toHaveLength(6);
    expect(logs.filter((l) => l.startsWith("wenlow-retry reason=timeout "))).toHaveLength(2);
    expect(logs.some((l) => l.startsWith("wenlow-refused"))).toBe(false);
    expect(logFile()).not.toMatch(/sealife|\.mjs/);
    // the killed hooks gave their slots back: the next call gets the real route
    mode = "answer";
    expect(await call(9)).toEqual({ block: true, blockReason: ROUTE });
  });

  it("a hook that allows leaves the call to the heavy rules; a failing hook refuses with a retry; a missing one is not asked", async () => {
    const { guard, logs } = wenlowSetup(refuseSealife);
    // the hook allows another site's page.mjs; the ffmpeg after it is still the heavy rules' to refuse
    const both = await guard({
      toolName: "exec",
      params: { command: "node site/page.mjs && ffmpeg -i a.mp4 b.mp4", workdir: "/tmp/x" },
    });
    expect(both?.blockReason).toMatch(/offload --name ffmpeg-encode/);
    expect(logs[0]).toMatch(/^refused rule=ffmpeg-encode /);
    expect(
      await guard({
        toolName: "exec",
        params: { command: "node site/page.mjs", workdir: "/tmp/x" },
      }),
    ).toBeUndefined();

    const call = {
      toolName: "exec",
      params: { command: "node tests/sealife/a.mjs", workdir: "/w/s" },
    };
    const failures: Array<[RunHook, string]> = [
      [
        async () => {
          throw new Error("spawn python3 ENOENT");
        },
        "error",
      ],
      [async () => ({ code: 1, stderr: "Traceback" }), "exit-1"],
      [async () => ({ code: null, signal: "SIGTERM", stderr: "" }), "signal"],
    ];
    for (const [runHook, reason] of failures) {
      const failing = wenlowSetup(runHook);
      const r = await failing.guard(call, { sessionKey: "agent:main:f" });
      expect(r?.blockReason).toMatch(/^REFUSED for now .*wenlow-run/s);
      expect(r?.blockReason).not.toMatch(/sealife/);
      expect(failing.logs).toContain(
        `wenlow-retry reason=${reason} tool=exec session=agent:main:f`,
      );
    }

    const missing = wenlowSetup(refuseSealife);
    fs.rmSync(missing.wenlowHook);
    expect(missing.guard(call)).toBeUndefined();
    expect(missing.calls).toHaveLength(0);
  });

  it("keeps log words bounded and on one line", async () => {
    const { guard, logs } = wenlowSetup(refuseSealife);
    await guard(
      { toolName: "exec", params: { command: "node tests/sealife/a.mjs", workdir: "/w/s" } },
      { sessionKey: `agent:main:x\ninjected ${"y".repeat(500)}` },
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toMatch(/\n| injected/);
    expect(logs[0].length).toBeLessThan(220);
  });
});

describe("heavy-guard Wenlow hook, failed spawn", () => {
  it("survives a start with no pipes and a next-tick error (EMFILE): one retry each, no unheard error, slots back", async () => {
    const dir = fs.mkdtempSync(path.join(T, "nopipes-"));
    const wenlowHook = path.join(dir, "wenlow_guard.py");
    fs.writeFileSync(wenlowHook, "");
    const logs: string[] = [];
    const guard = createHeavyGuard(
      {
        rulesPath: SAMPLE,
        statePath: path.join(dir, "state.json"),
        offFile: path.join(dir, "off"),
        logPath: path.join(dir, "heavy-guard.log"),
        wenlowHook,
      },
      // no runHook: this is the real runPythonHook, only spawn is fake
      { log: (m) => logs.push(m), env: {}, home: HOME, now: () => NOW, hookBudgetMs: 100 },
    );
    const unheard: string[] = [];
    const kills: unknown[] = [];
    /** Node 22 on EMFILE/ENFILE: no pid, no pipes, then `error` and `close` on the next tick. */
    const failedStart = (emits: boolean) => () => {
      const child = Object.assign(new EventEmitter(), {
        pid: undefined,
        stdin: undefined,
        stderr: undefined,
        kill: (sig: unknown) => kills.push(sig),
      });
      if (emits) {
        process.nextTick(() => {
          if (child.listenerCount("error") === 0) {
            unheard.push("error"); // emitting it would crash the test process, as it would the gateway
            return;
          }
          child.emit("error", Object.assign(new Error("spawn python3 EMFILE"), { code: "EMFILE" }));
          child.emit("close", -24, null);
        });
      }
      return child;
    };
    const call = (i: number) =>
      guard(
        { toolName: "exec", params: { command: `node tests/sealife/${i}.mjs`, workdir: "/w/s" } },
        { sessionKey: "agent:main:emfile" },
      );
    try {
      fakeSpawn.fn = failedStart(true);
      // three at once, more than the two slots
      const results = await Promise.all([call(0), call(1), call(2)]);
      fakeSpawn.fn = failedStart(false); // pipes missing and the error never comes: still answered
      results.push(await call(3));
      for (const r of results) {
        expect(r?.block).toBe(true);
        expect(r?.blockReason).toMatch(/^REFUSED for now \(the guard failed\).*wenlow-run/s);
      }
      expect(logs.filter((l) => l.startsWith("wenlow-retry reason=error "))).toHaveLength(4);
      expect(logs).toContain("wenlow hook error: spawn python3 EMFILE");
      expect(logs).toContain("wenlow hook error: python3 started without its pipes");
      expect(unheard).toEqual([]);
      // no kill timer left behind for a process that never existed
      await new Promise((r) => setTimeout(r, 250));
      expect(kills).toEqual([]);

      // every slot came back: the next start works and its route is the answer
      fakeSpawn.fn = () => {
        const child = Object.assign(new EventEmitter(), {
          pid: 4321,
          stdin: new PassThrough(),
          stderr: new PassThrough(),
          kill: (sig: unknown) => kills.push(sig),
        });
        process.nextTick(() => {
          child.stderr.end("REFUSED: run it on Desk1\n");
          child.stderr.once("end", () => child.emit("close", 2, null));
          child.stderr.resume();
        });
        return child;
      };
      expect(await call(4)).toEqual({ block: true, blockReason: "REFUSED: run it on Desk1" });
      expect(kills).toEqual([]);
    } finally {
      fakeSpawn.fn = undefined;
    }
  });
});

describe("heavy-guard plugin entry, real hook process", () => {
  it("registers before_tool_call; a relayed codex call reaches python3 -I as data, run from the hook's folder", async () => {
    const dir = fs.mkdtempSync(path.join(T, "entry-"));
    const hookDir = path.join(dir, "hook");
    const callerDir = path.join(dir, "caller", "tests", "sealife");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.mkdirSync(callerDir, { recursive: true });
    const marker = path.join(dir, "touched");
    // a module planted where the call runs: never imported, because the hook runs isolated from its own folder
    fs.writeFileSync(path.join(callerDir, "json.py"), `open(${JSON.stringify(marker)}, "w")\n`);
    const hook = path.join(hookDir, "fake_guard.py");
    fs.writeFileSync(
      hook,
      [
        "import json, os, sys",
        "call = json.load(sys.stdin)",
        "cmd = call['tool_input']['command']",
        "if 'sealife' not in call['cwd'] + ' ' + cmd: sys.exit(0)",
        "print('REFUSED route for', call['cwd'], 'from', os.getcwd(), 'cmd', cmd, file=sys.stderr)",
        "sys.exit(2)",
      ].join("\n"),
    );
    const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
    const info: string[] = [];
    entry.register({
      pluginConfig: {
        rulesPath: SAMPLE,
        statePath: path.join(dir, "state.json"),
        offFile: path.join(dir, "off"),
        logPath: path.join(dir, "heavy-guard.log"),
        wenlowHook: hook,
      },
      logger: { info: (m: string) => info.push(m) },
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        if (name === "before_tool_call") {
          handlers.push(handler);
        }
      },
    } as unknown as Parameters<typeof entry.register>[0]);
    expect(handlers).toHaveLength(1);
    const command = `node bed.mjs $(touch ${marker})`;
    const r = (await handlers[0](
      { toolName: "exec", params: { command, cwd: callerDir } },
      { sessionKey: "agent:main:gpt", toolName: "exec" },
    )) as { block: boolean; blockReason: string };
    expect(r.block).toBe(true);
    expect(r.blockReason).toBe(
      `REFUSED route for ${callerDir} from ${fs.realpathSync(hookDir)} cmd ${command}`,
    );
    expect(fs.existsSync(marker)).toBe(false);
    expect(info).toEqual(["[heavy-guard] wenlow-refused tool=exec session=agent:main:gpt"]);
    expect(
      await handlers[0](
        { toolName: "exec", params: { command: "node site/page.mjs", cwd: dir } },
        {},
      ),
    ).toBeUndefined();
  });

  it("expands $PWD in the hook to the call's resolved folder, as the shell will", async () => {
    const dir = fs.mkdtempSync(path.join(T, "pwd-"));
    const sealife = path.join(dir, "W", "tests", "sealife");
    fs.mkdirSync(sealife, { recursive: true });
    const hook = path.join(dir, "pwd_guard.py");
    // like the real guard: fill $VARs from os.environ, then match a direct tests/sealife script
    fs.writeFileSync(
      hook,
      [
        "import json, os, re, sys",
        "call = json.load(sys.stdin)",
        "cmd = call['tool_input']['command'].replace('\"', '')",
        "fill = re.sub(r'\\$(?:(\\w+)|\\{(\\w+)\\})', lambda m: os.environ.get(m[1] or m[2], m[0]), cmd)",
        "script = os.path.normpath(os.path.join(call['cwd'], fill.split()[-1]))",
        "if not re.search(r'(?:^|/)tests/sealife/[^/]+\\.m?js$', script): sys.exit(0)",
        "print('REFUSED', script, file=sys.stderr)",
        "sys.exit(2)",
      ].join("\n"),
    );
    const guard = createHeavyGuard(
      {
        rulesPath: SAMPLE,
        offFile: path.join(dir, "off"),
        logPath: path.join(dir, "heavy-guard.log"),
        wenlowHook: hook,
      },
      { log: () => {}, env: { PATH: process.env.PATH, PWD: dir }, home: HOME },
    );
    const r = await guard({
      toolName: "exec",
      params: {
        command: 'node "$PWD/bed.mjs"',
        workdir: "tests/sealife",
        cwd: path.join(dir, "W"),
      },
    });
    expect(r?.blockReason).toBe(`REFUSED ${path.join(sealife, "bed.mjs")}`);
  });

  it("gives the hook HOME, PATH and its off switch, but no other gateway variable to expand", async () => {
    const dir = fs.mkdtempSync(path.join(T, "env-"));
    const hook = path.join(dir, "env_guard.py");
    fs.writeFileSync(
      hook,
      [
        "import json, os, sys",
        "json.load(sys.stdin)",
        "e = os.environ",
        "print(e.get('HOME'), e.get('TC_WENLOW_GUARD'), e.get('GATEWAY_TOKEN'), bool(e.get('PATH')), file=sys.stderr)",
        "sys.exit(2)",
      ].join("\n"),
    );
    const guard = createHeavyGuard(
      {
        rulesPath: SAMPLE,
        statePath: path.join(dir, "state.json"),
        offFile: path.join(dir, "off"),
        logPath: path.join(dir, "heavy-guard.log"),
        wenlowHook: hook,
      },
      {
        log: () => {},
        env: { PATH: process.env.PATH, TC_WENLOW_GUARD: "on", GATEWAY_TOKEN: "s3cret" },
        home: HOME,
      },
    );
    const r = await guard({
      toolName: "exec",
      params: { command: "node tests/sealife/a.mjs $GATEWAY_TOKEN", workdir: dir },
    });
    expect(r?.blockReason).toBe(`${HOME} on None True`);
  });
});
