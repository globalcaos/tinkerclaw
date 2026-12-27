import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22: EVICT up to the next worker. The seam, the fork, the session map and worker.ts start() are the real
// ones; only the process is a fake. start() resumes no transcript over RESUME_MAX_TRANSCRIPT_BYTES, it starts a fresh
// session, so a chat moved onto a fork over the limit lost the turns the eviction had just reported as kept.
//
// HOME and the session map point into a temporary folder before session-map.ts is loaded, as in
// worker.dead-resume.test.ts.

const harness = vi.hoisted(() => ({ spawns: [] as string[][] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const stream = (): EventEmitter =>
    Object.assign(new Emitter(), {
      setEncoding: () => undefined,
      write: () => true,
      end: () => undefined,
    });
  const spawn = (_file: string, args: string[]) => {
    harness.spawns.push(args);
    return Object.assign(new Emitter(), {
      pid: 4242,
      stdin: stream(),
      stdout: stream(),
      stderr: stream(),
      kill: () => true,
    });
  };
  return { ...actual, spawn };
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

const OPENCLAW_SESSION = "0c5e0000-0000-4000-8000-000000000001";
const CLAUDE_SESSION = "c1a0de00-0000-4000-8000-000000000001";
const POOL_KEY = "tinker-sp-evictfixture";

let home: string;
const saved: Record<string, string | undefined> = {};
let worker: typeof import("./worker.js");
let seam: typeof import("./evict-seam.js");
let map: typeof import("./session-map.js");
let paths: typeof import("./transcript-path.js");
let systemd: typeof import("./systemd-run.js");

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "evict-resume-"));
  for (const [key, value] of Object.entries({
    HOME: home,
    OPENCLAW_TINKER_BRIDGE_SESSION_MAP: path.join(home, "session-map.json"),
  })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  vi.resetModules();
  map = await import("./session-map.js");
  if (!map.getSessionMapPath().startsWith(home)) {
    throw new Error(`refusing to run: the session map is ${map.getSessionMapPath()}`);
  }
  worker = await import("./worker.js");
  seam = await import("./evict-seam.js");
  paths = await import("./transcript-path.js");
  systemd = await import("./systemd-run.js");
  systemd.setSystemdUnitAnswerForTest(true);
  worker.setWorkerMcpMode("stdio");
});

afterAll(() => {
  systemd.setSystemdUnitAnswerForTest(null);
  worker.setWorkerMcpMode("http");
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  harness.spawns.length = 0;
});

/** The chat's Claude Code transcript, one turn per size (characters of its answer), bound to the chat. */
function chatWithTurns(sizes: number[]): string {
  const file = paths.resolveTranscriptPath(home, CLAUDE_SESSION);
  const entries = sizes.flatMap((size, i) => [
    {
      uuid: `u${i}`,
      parentUuid: i === 0 ? null : `a${i - 1}`,
      type: "user",
      sessionId: CLAUDE_SESSION,
      message: { role: "user", content: `Ask ${i}` },
    },
    {
      uuid: `a${i}`,
      parentUuid: `u${i}`,
      type: "assistant",
      sessionId: CLAUDE_SESSION,
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(size) }] },
    },
  ]);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  map.setResumeSessionId(POOL_KEY, CLAUDE_SESSION, OPENCLAW_SESSION);
  return file;
}

const evictSeam = () =>
  seam.createEvictSeam({
    pool: () => ({ isBusyOnSession: () => false, retireIdleOnSession: () => 0 }),
  });

/** What the chat's next worker is told to resume. */
async function nextWorkerResumes(): Promise<string | undefined> {
  await new worker.ClaudeCodeWorker({
    sessionKey: POOL_KEY,
    cwd: home,
    resumeSessionId: map.getLatestResumeSessionIdByOpenclawSessionId(OPENCLAW_SESSION),
  }).start();
  const args = harness.spawns.at(-1) ?? [];
  const at = args.indexOf("--resume");
  return at < 0 ? undefined : args[at + 1];
}

describe("an evicted chat and its next worker", () => {
  it("the worker resumes the fork the chat was moved to, also when half the chat is over the limit", async () => {
    chatWithTurns([5_000_000, 5_000_000, 5_000_000, 5_000_000]);
    const res = evictSeam().evict(OPENCLAW_SESSION, 0.5);
    if (!res.ok) {
      throw new Error(res.reason);
    }
    expect(map.getResumeSessionId(POOL_KEY)).toBe(res.forkSessionId);
    expect(await nextWorkerResumes()).toBe(res.forkSessionId);
    expect(res.keptPrompts).toBe(1);
  });

  it("the chat stays where it is, with no new file, when its last turn alone is over the limit", () => {
    const file = chatWithTurns([1_000, 8_000_000]);
    expect(evictSeam().evict(OPENCLAW_SESSION, 0.5)).toMatchObject({ ok: false });
    expect(map.getResumeSessionId(POOL_KEY)).toBe(CLAUDE_SESSION);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });
});
