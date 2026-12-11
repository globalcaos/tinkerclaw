import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createHeavyGuard } from "./guard.js";
import {
  compileRules,
  simpleCommands,
  stripRedirects,
  verdict,
  type HeavyRulesFile,
} from "./match.js";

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
  it("blocks a heavy exec call with the replacement and logs one line", () => {
    const { dir, guard, logs } = setup();
    const r = guard(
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

  it("lets through light commands, other tools, an argv command it can read, and everything when switched off", () => {
    const { dir, guard } = setup();
    expect(
      guard({ toolName: "exec", params: { command: "ls -la /tmp", workdir: "/tmp" } }),
    ).toBeUndefined();
    expect(guard({ toolName: "read", params: { command: "ffmpeg -i a b" } })).toBeUndefined();
    expect(
      guard({
        toolName: "shell",
        params: { command: ["ffmpeg", "-i", "a.mp4", "b.mp4"], cwd: "/tmp/x" },
      })?.block,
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
