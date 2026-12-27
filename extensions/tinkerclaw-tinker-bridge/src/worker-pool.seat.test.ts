import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug id seat-fallback-not-seen). The pool asks for a Claude account ("seat") and the worker reads its token when
// it starts. With no token to read it starts on the primary login, and the pool went on believing it was on the account it had
// asked for: the chat stayed on the primary login, spent or not, after the token had come back. Real pool, worker and auth store;
// the subprocess is a stand-in.

type FakeStream = EventEmitter & { writes: string[] };
type FakeChild = EventEmitter & {
  env: NodeJS.ProcessEnv;
  signals: string[];
  stdin: FakeStream;
  stdout: FakeStream;
  stderr: FakeStream;
};

const harness = vi.hoisted(() => ({ children: [] as FakeChild[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const stream = (): FakeStream => {
    const writes: string[] = [];
    return Object.assign(new Emitter(), {
      writes,
      setEncoding: () => undefined,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
      end: () => undefined,
    });
  };
  return {
    ...actual,
    spawn: (file: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const signals: string[] = [];
      const child: FakeChild = Object.assign(new Emitter(), {
        env: options.env,
        pid: 4242,
        signals,
        stdin: stream(),
        stdout: stream(),
        stderr: stream(),
        kill: (signal: string) => {
          signals.push(signal);
          return true;
        },
      });
      harness.children.push(child);
      if (file === "systemd-run") {
        setImmediate(() => child.emit("exit", 0, null)); // the unit is started
      }
      return child;
    },
  };
});

vi.mock("./moral-code-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./moral-code-delivery.js")>()),
  resolveCorePluginDir: () => "/nonexistent/tinkerclaw-core-fixture",
  readMaterializedMoralCode: () => "",
}));

vi.mock("./prompt-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt-loader.js")>()),
  loadPromptFile: () => "",
}));

vi.mock("./worker-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-mcp.js")>()),
  workerMcpForSpawn: async () => ({ ok: false, reason: "test" }),
}));

import { getSeatStates, noteSeatLine, seatToken } from "./claude-seats.js";
import { adoptLeftoverWorkers } from "./restart-reattach.js";
import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { SessionWorkerPool } from "./worker-pool.js";
import {
  readWorkerMeta,
  setBridgeTransport,
  type UnitCommand,
  workerDirFor,
  workersRoot,
  writeWorkerMeta,
} from "./worker-transport.js";

const SEAT_B = "anthropic:seat-b";
const KEY = "tinker-sp-seat";
const TOKEN_VAR = "TEST_SEAT_B_TOKEN";
const MINUTE = 60_000;
const START = Date.parse("2026-12-22T09:00:00Z");

let dir: string;

/** What Claude Code prints when the 5-hour window of its account is spent, or open. */
const windowLine = (status: "rejected" | "allowed") => {
  const resetsAt = (START + 4 * 60 * MINUTE) / 1000;
  const five_hour = { utilization: status === "rejected" ? 1 : 0, status, resetsAt };
  return { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour } } };
};
const primaryWindow = (status: "rejected" | "allowed") =>
  noteSeatLine("primary", windowLine(status));

const loginIs = (accountUuid: string) =>
  fs.writeFileSync(
    path.join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid } }),
  );
const params = () => ({ sessionKey: KEY, cwd: dir, model: "claude-sonnet-4-6" });

/** One prompt of the chat, answered. */
async function turn(pool: SessionWorkerPool, userText: string): Promise<FakeChild> {
  const worker = pool.getOrCreate(params());
  const answer = worker.send({ userText });
  const asked = (child: FakeChild | undefined) =>
    child?.stdin.writes.some((line) => line.includes(userText)) === true;
  await vi.waitFor(() => expect(asked(harness.children.at(-1))).toBe(true));
  const child = harness.children.at(-1) as FakeChild;
  const result = { type: "result", subtype: "success", session_id: "s", is_error: false };
  child.stdout.emit("data", `${JSON.stringify({ ...result, result: "ok" })}\n`);
  await answer;
  return child;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-seat-"));
  vi.stubEnv("OPENCLAW_AGENT_DIR", dir);
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SEATS", path.join(dir, "claude-seats.json"));
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(dir, "session-map.json"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  vi.stubEnv("XDG_RUNTIME_DIR", dir);
  vi.stubEnv(TOKEN_VAR, undefined);
  const tokenRef = { source: "env", provider: "default", id: TOKEN_VAR };
  const profiles = { [SEAT_B]: { type: "token", provider: "anthropic", tokenRef } };
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }));
  loginIs("uuid-primary");
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  setSystemdUnitAnswerForTest(false); // a direct child: its env is the one given to spawn()
  harness.children.length = 0;
  primaryWindow("rejected"); // so that the pool wants seat-b
});

afterEach(async () => {
  vi.stubEnv(TOKEN_VAR, "seat-b-token-fixture");
  await seatToken(SEAT_B); // readable again, for whoever comes next
  primaryWindow("allowed");
  noteSeatLine(SEAT_B, windowLine("allowed"));
  setSystemdUnitAnswerForTest(null);
  setBridgeTransport("pipe");
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a worker whose account could not be used at its start", () => {
  it("moves to that account once its token can be read again", async () => {
    const pool = new SessionWorkerPool({ sweepIntervalMs: 0 });
    const first = await turn(pool, "one");
    expect(first.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined(); // the primary login
    vi.stubEnv(TOKEN_VAR, "seat-b-token-fixture");
    vi.setSystemTime(START + 6 * MINUTE);

    const second = await turn(pool, "two");

    expect(second.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("seat-b-token-fixture");
    expect(first.signals).toEqual(["SIGTERM"]);
    await turn(pool, "three");
    expect(harness.children).toHaveLength(2); // and stays there
  });

  it("is not started again for every prompt while the token cannot be read", async () => {
    const pool = new SessionWorkerPool({ sweepIntervalMs: 0 });
    for (const minutes of [0, 1, 2, 4]) {
      vi.setSystemTime(START + minutes * MINUTE);
      await turn(pool, `prompt ${minutes}`);
    }
    expect(harness.children).toHaveLength(1);
  });

  it("is on the primary login's account, also for the pool", async () => {
    const pool = new SessionWorkerPool({ sweepIntervalMs: 0 });
    await turn(pool, "one");
    expect(pool.loginOf(KEY)).toBe("uuid-primary");
  });
});

describe("a worker the last gateway left", () => {
  const systemctl: UnitCommand = async (args) => ({
    ok: true,
    stdout: args[0] === "show" ? "ActiveState=active\nFreezerState=running\n" : "",
  });

  /** Start a worker on the file transport, let go of it, and return its unit. */
  async function left(): Promise<string> {
    setSystemdUnitAnswerForTest(true);
    setBridgeTransport("file");
    const gateway = new SessionWorkerPool({ sweepIntervalMs: 0 });
    await gateway.getOrCreate(params()).start();
    gateway.killAll(); // detaches: the unit runs on
    return fs.readdirSync(workersRoot())[0];
  }

  /** The next gateway. */
  async function adopt(): Promise<SessionWorkerPool> {
    const gateway = new SessionWorkerPool({ sweepIntervalMs: 0 });
    const report = await adoptLeftoverWorkers(gateway, { run: systemctl });
    expect(report.adopted).toBe(1);
    return gateway;
  }

  it("counts from the account it was started on when the login moved while no gateway ran", async () => {
    primaryWindow("allowed");
    await left();
    loginIs("uuid-other");
    const pool = await adopt();
    const adopted = pool.get(KEY);
    expect(pool.loginOf(KEY)).toBe("uuid-primary"); // a limit it hits is that account's
    expect(pool.getOrCreate(params()) === adopted).toBe(false); // it still holds the old account's token
    pool.killAll();
  });

  it("stays on its seat, and what it reports is that seat's", async () => {
    vi.stubEnv(TOKEN_VAR, "seat-b-token-fixture");
    const unit = await left();
    const pool = await adopt();
    const adopted = pool.get(KEY);
    expect(pool.getOrCreate(params()) === adopted).toBe(true); // no new process on the same seat
    primaryWindow("allowed");
    fs.appendFileSync(
      path.join(workerDirFor(unit), "out"),
      `${JSON.stringify(windowLine("rejected"))}\n`,
    );
    await vi.waitFor(() => expect(getSeatStates()[SEAT_B]?.fiveHour?.status).toBe("rejected"));
    expect(getSeatStates().primary?.fiveHour?.status).toBe("allowed");
    pool.killAll();
  });

  it("CONTROL: one of an older version counts from the account at its adoption, as before", async () => {
    primaryWindow("allowed");
    const workerDir = workerDirFor(await left());
    const { claudeAccount: _none, ...older } = readWorkerMeta(workerDir) as NonNullable<
      ReturnType<typeof readWorkerMeta>
    >;
    writeWorkerMeta(workerDir, older);
    const pool = await adopt();
    const adopted = pool.get(KEY);
    expect(pool.getOrCreate(params()) === adopted).toBe(true);
    loginIs("uuid-other");
    expect(pool.loginOf(KEY)).toBe("uuid-primary");
    expect(pool.getOrCreate(params()) === adopted).toBe(false);
    pool.killAll();
  });
});
