import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetLimitResumeTimersForTest,
  LIMIT_RESUME_BOOT_SETTLE_MS,
  LIMIT_RESUME_DELAY_MS,
  LIMIT_RESUME_MESSAGE,
  loadGatewayCall,
  promptAfter,
  promptedSinceOnDisk,
  planLimitResume,
  readLimitResumes,
  REROUTE_DELAY_MS,
  rerouteMessage,
  rearmLimitResumes,
  scheduleLimitResume,
  SEAT_REROUTE_MESSAGE,
  SEAT_SWITCH_CHECK_MS,
  SEAT_SWITCH_LONG_TRIES,
  SEAT_SWITCH_MESSAGE,
  SEAT_SWITCH_TRIES,
  setLimitResumeDeps,
} from "./limit-resume.js";

// FORK 2026-10-09 — the wake after a Claude usage limit. Texts are the CLI's own, copied from the
// gateway log (30 days, 2026-10-09): session 8:30pm / 11:50am / 5am, weekly 8am and "Oct 8, 6pm",
// and the monthly-spend line that names the weekly reset.

const CHAT = "agent:main:tinker:muwizxjp";
const SESSION_830PM = "You've hit your session limit · resets 8:30pm (Europe/Madrid)";
const WEEKLY_8AM = "You've hit your weekly limit · resets 8am (Europe/Madrid)";
const WEEKLY_DATED = "You've hit your weekly limit · resets Oct 8, 6pm (Europe/Madrid)";
const MONTHLY_SPEND =
  "You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message · your weekly limit resets Oct 1, 6pm (Europe/Madrid)";

const at = (iso: string) => Date.parse(iso);

describe("planLimitResume: when the wake fires", () => {
  it("8:30pm the same evening (the 2026-10-09 19:37 incident)", () => {
    const plan = planLimitResume({
      sessionKey: CHAT,
      raw: SESSION_830PM,
      now: at("2026-10-09T17:37:19Z"),
    });
    expect(plan?.resetAt).toBe(at("2026-10-09T18:30:00Z"));
    expect(plan?.fireAt).toBe(at("2026-10-09T18:32:00Z"));
    expect(plan?.errorAt).toBe(at("2026-10-09T17:37:19Z"));
  });

  it("8am rolls to the next morning when it is already past 8am", () => {
    const plan = planLimitResume({
      sessionKey: CHAT,
      raw: WEEKLY_8AM,
      now: at("2026-10-09T21:10:00Z"),
    });
    expect(plan?.resetAt).toBe(at("2026-10-10T06:00:00Z"));
    expect(plan?.fireAt).toBe(at("2026-10-10T06:02:00Z"));
  });

  it("an explicit date: Oct 8, 6pm", () => {
    const plan = planLimitResume({
      sessionKey: CHAT,
      raw: WEEKLY_DATED,
      now: at("2026-10-06T12:00:00Z"),
    });
    expect(plan?.resetAt).toBe(at("2026-10-08T16:00:00Z"));
  });

  it("the monthly-spend line wakes at the weekly reset it names", () => {
    const plan = planLimitResume({
      sessionKey: CHAT,
      raw: MONTHLY_SPEND,
      now: at("2026-09-29T10:00:00Z"),
    });
    expect(plan?.resetAt).toBe(at("2026-10-01T16:00:00Z"));
  });

  it("an explicit date after the October clock change reads winter time", () => {
    const plan = planLimitResume({
      sessionKey: CHAT,
      raw: "You've hit your weekly limit · resets Oct 26, 9am (Europe/Madrid)",
      now: at("2026-10-24T12:00:00Z"),
    });
    expect(plan?.resetAt).toBe(at("2026-10-26T08:00:00Z"));
  });

  it("nothing for a dated reset already behind us (it would mean next year)", () => {
    expect(
      planLimitResume({ sessionKey: CHAT, raw: MONTHLY_SPEND, now: at("2026-10-09T17:00:00Z") }),
    ).toBeNull();
  });

  it("nothing outside a Tinker tab: subagent, Fractal turn, channel", () => {
    const now = at("2026-10-09T17:37:19Z");
    for (const sessionKey of [
      "agent:main:subagent:fda3d5df-815f-4bd1-b248-4b8c955d5ce2",
      "agent:main:fractal:990b593d-13d8-4265-bcbb-09625ee1e5cb",
      "agent:main:whatsapp:direct:+34600000000",
      undefined,
    ]) {
      expect(planLimitResume({ sessionKey, raw: SESSION_830PM, now })).toBeNull();
    }
  });

  it("nothing for an error that is not a usage limit, even if it mentions a reset", () => {
    const now = at("2026-10-09T17:37:19Z");
    expect(
      planLimitResume({ sessionKey: CHAT, raw: "API Error: 500 Internal server error", now }),
    ).toBeNull();
    expect(
      planLimitResume({ sessionKey: CHAT, raw: "Connection reset at 8:30pm by peer", now }),
    ).toBeNull();
  });
});

describe("promptAfter: did anything prompt the chat after the error", () => {
  const line = (role: string, text: string, iso: string) =>
    JSON.stringify({
      type: "message",
      timestamp: iso,
      message: { role, content: [{ type: "text", text }], timestamp: Date.parse(iso) },
    });
  const errorAt = at("2026-10-09T17:37:19Z");
  const before = line(
    "user",
    "[Fri 2026-10-09 19:30 GMT+2] Nearly done then?",
    "2026-10-09T17:31:01Z",
  );

  it("yes for his own prompt after the error", () => {
    const t = [
      before,
      line("user", "[Fri 2026-10-09 20:52 GMT+2] keep going", "2026-10-09T18:53:00Z"),
    ];
    expect(promptAfter(t.join("\n"), errorAt)).toBe(true);
  });

  it("yes for an agent's wake or a gateway [System] resume after the error: the chat moved on", () => {
    const wake = line(
      "user",
      "[Fri 2026-10-09 20:31 GMT+2] ⟦AGENT:⏳ Longjob · x⟧ done",
      "2026-10-09T18:31:00Z",
    );
    const resume = line(
      "user",
      "[System] The machine was shut down or rebooted …",
      "2026-10-09T18:41:00Z",
    );
    expect(promptAfter([before, wake].join("\n"), errorAt)).toBe(true);
    expect(promptAfter([before, resume].join("\n"), errorAt)).toBe(true);
  });

  it("no for a prompt before the error, an assistant line, a custom record, a broken line", () => {
    const t = [
      before,
      line("assistant", "__ERR_ENV__:{}", "2026-10-09T17:37:19Z"),
      line("assistant", "hello", "2026-10-09T18:42:00Z"),
      JSON.stringify({ type: "custom", customType: "openclaw.restart-notice", data: {} }),
      "not json at all {",
    ].join("\n");
    expect(promptAfter(t, errorAt)).toBe(false);
  });
});

describe("the wake: one per chat, persisted, skipped when the chat moved on, re-armed at boot", () => {
  let dir: string;
  let sent: Array<{ sessionKey: string; message: string; idempotencyKey: string }>;
  let prompted: boolean;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "limit-resume-"));
    process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME = path.join(dir, "limit-resume.json");
    sent = [];
    prompted = false;
    setLimitResumeDeps({
      send: async (req) => {
        sent.push(req);
      },
      promptedSince: () => prompted,
    });
    vi.useFakeTimers({ now: at("2026-10-09T17:37:19Z") });
  });

  afterEach(() => {
    __resetLimitResumeTimersForTest();
    setLimitResumeDeps(null);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    delete process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fires once at reset + 2 min, as a blue agent bubble, and clears the record", async () => {
    const plan = scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    expect(plan?.fireAt).toBe(at("2026-10-09T18:32:00Z"));
    expect(readLimitResumes()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:00Z") - Date.now() - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].sessionKey).toBe(CHAT);
    expect(sent[0].message).toBe(LIMIT_RESUME_MESSAGE);
    expect(sent[0].message.startsWith("⟦AGENT:⏰ Limit reset⟧")).toBe(true);
    expect(readLimitResumes()).toEqual([]);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(sent).toHaveLength(1);
  });

  it("keeps one pending wake per chat: a second error replaces the first", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    await vi.advanceTimersByTimeAsync(60_000);
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    const other = "agent:main:tinker:mtba8duf";
    scheduleLimitResume({ sessionKey: other, raw: SESSION_830PM });
    expect(
      readLimitResumes()
        .map((w) => w.sessionKey)
        .toSorted(),
    ).toEqual([CHAT, other].toSorted());

    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(sent.map((s) => s.sessionKey).toSorted()).toEqual([CHAT, other].toSorted());
  });

  it("skips the wake when a prompt reached that chat after the error", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    prompted = true;
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(sent).toEqual([]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("survives a gateway restart: timers gone, the record on disk is re-armed at boot", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    __resetLimitResumeTimersForTest(); // the process died; only the file is left
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(rearmLimitResumes()).toBe(1);
    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:00Z") - Date.now());
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toBe(LIMIT_RESUME_MESSAGE);
  });

  // FORK 2026-12-22 (bug id wake-lost-on-a-full-disk)
  it.each([
    ["the disk is full", "writeFileSync", "ENOSPC"],
    ["no file can be opened", "readFileSync", "EMFILE"],
  ] as const)("comes a little later when %s in its minute", async (_, call, code) => {
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    const real = fs[call] as (...args: unknown[]) => unknown;
    const broken = vi.spyOn(fs, call).mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes("limit-resume.json")) {
        throw Object.assign(new Error(`${code}: not now`), { code });
      }
      return real(...args) as never;
    });
    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:30Z") - Date.now());
    expect(sent).toEqual([]);
    broken.mockRestore();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(sent.map((s) => s.message)).toEqual([LIMIT_RESUME_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  // FORK 2026-12-22 (bug id wakes-shared-by-gateways): a second gateway of one user (`--profile`) has a state folder of its own.
  it("is kept in the state folder of its gateway, where no other one finds it", async () => {
    delete process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME;
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(dir, "main"));
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    __resetLimitResumeTimersForTest();
    expect(fs.existsSync(path.join(dir, "main", "tinker-bridge", "limit-resume.json"))).toBe(true);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(dir, "rescue"));
    expect(rearmLimitResumes()).toBe(0);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(dir, "main"));
    expect(rearmLimitResumes()).toBe(1);
  });

  // Until 2026-12-22 the file of every gateway lay in the home folder.
  it("is found in the home folder after the update, by the gateway that has the chat", async () => {
    delete process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME;
    const home = vi.spyOn(os, "homedir").mockReturnValue(dir);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(dir, ".openclaw"));
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    __resetLimitResumeTimersForTest();
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(dir, "work"));
    const elsewhere = rearmLimitResumes();
    const sessions = path.join(dir, "work", "agents", "main", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, "sessions.json"),
      JSON.stringify({ [CHAT]: { sessionId: "s-1", updatedAt: Date.now() } }),
    );
    const here = rearmLimitResumes();
    home.mockRestore();
    expect([elsewhere, here]).toEqual([0, 1]);

    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:30Z") - Date.now());
    expect(sent.map((s) => s.sessionKey)).toEqual([CHAT]);
  });

  it("a wake that fell due while the gateway was down fires just after boot", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    __resetLimitResumeTimersForTest();
    vi.setSystemTime(at("2026-10-09T18:50:00Z")); // 18 min overdue
    expect(rearmLimitResumes()).toBe(1);
    await vi.advanceTimersByTimeAsync(LIMIT_RESUME_BOOT_SETTLE_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
  });

  it("drops a wake that is hours stale at boot instead of sending it", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    __resetLimitResumeTimersForTest();
    vi.setSystemTime(at("2026-10-10T08:00:00Z")); // laptop was off overnight
    expect(rearmLimitResumes()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sent).toEqual([]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("retries a failed send and stops at the first success", async () => {
    let calls = 0;
    setLimitResumeDeps({
      send: async (req) => {
        calls += 1;
        if (calls === 1) {
          throw new Error("gateway busy");
        }
        sent.push(req);
      },
      promptedSince: () => false,
    });
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:00Z") - Date.now() + 20_000);
    expect(calls).toBe(2);
    expect(sent).toHaveLength(1);
  });

  // FORK 2026-12-22 — the chat can move on while a wake is under way, not only before it.
  it("sends no second attempt once a prompt reached the chat after the first one failed", async () => {
    let calls = 0;
    setLimitResumeDeps({
      send: async () => {
        calls += 1;
        throw new Error("gateway busy");
      },
      promptedSince: () => prompted,
    });
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:00Z") - Date.now());
    expect(calls).toBe(1);
    prompted = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toBe(1);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a transcript that cannot be read at that moment costs one attempt, not the wake", async () => {
    let reads = 0;
    setLimitResumeDeps({
      send: async (req) => {
        sent.push(req);
      },
      promptedSince: () => {
        reads += 1;
        if (reads === 1) {
          throw new Error("fixture: the store is being written");
        }
        return false;
      },
    });
    scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM });
    await vi.advanceTimersByTimeAsync(at("2026-10-09T18:32:00Z") - Date.now() + 20_000);
    expect(sent.map((s) => s.message)).toEqual([LIMIT_RESUME_MESSAGE]);
  });

  it("arms nothing for a non-limit error", () => {
    expect(scheduleLimitResume({ sessionKey: CHAT, raw: "API Error: 500" })).toBeNull();
    expect(readLimitResumes()).toEqual([]);
    expect(LIMIT_RESUME_DELAY_MS).toBe(120_000);
  });
});

// Two gateways on one machine (a profile, OPENCLAW_STATE_DIR) hold different chats under the same keys: a wake one of
// them armed must neither fire in the other nor be removed by it.
describe("the wake file belongs to one gateway", () => {
  const dirs: string[] = [];
  const useStateDir = (name: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `limit-resume-${name}-`));
    dirs.push(dir);
    process.env.OPENCLAW_STATE_DIR = dir;
    return dir;
  };

  afterEach(() => {
    __resetLimitResumeTimersForTest();
    delete process.env.OPENCLAW_STATE_DIR;
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a wake in the state directory of the gateway that armed it", () => {
    const now = at("2026-10-09T17:37:19Z");
    const first = useStateDir("first");
    expect(scheduleLimitResume({ sessionKey: CHAT, raw: SESSION_830PM, now })).not.toBeNull();
    expect(fs.existsSync(path.join(first, "tinker-bridge", "limit-resume.json"))).toBe(true);

    useStateDir("second");
    expect(readLimitResumes()).toEqual([]);
    expect(rearmLimitResumes(now)).toBe(0);

    process.env.OPENCLAW_STATE_DIR = first;
    expect(readLimitResumes().map((w) => w.sessionKey)).toEqual([CHAT]);
  });
});

describe("promptedSinceOnDisk: the chat's transcript, found through the session store", () => {
  const userLine = (text: string, iso: string) =>
    JSON.stringify({
      type: "message",
      timestamp: iso,
      message: { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(iso) },
    });
  let stateDir: string;
  let transcript: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "limit-resume-state-"));
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    // The file name differs from the session id on purpose: transcripts rotate, the entry says where.
    transcript = path.join(sessionsDir, "rotated-file.jsonl");
    fs.writeFileSync(
      path.join(sessionsDir, "sessions.json"),
      JSON.stringify({ [CHAT]: { sessionId: "abc", sessionFile: transcript, updatedAt: 1 } }),
    );
    fs.writeFileSync(
      transcript,
      `${userLine("[Fri 2026-10-09 19:30 GMT+2] Nearly done then?", "2026-10-09T17:31:01Z")}\n`,
    );
    process.env.OPENCLAW_STATE_DIR = stateDir;
  });

  afterEach(() => {
    delete process.env.OPENCLAW_STATE_DIR;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const errorAt = at("2026-10-09T17:37:19Z");

  it("no while his last prompt is the one before the error", async () => {
    await expect(promptedSinceOnDisk(CHAT, errorAt)).resolves.toBe(false);
  });

  it("yes once he typed in that chat after the error", async () => {
    fs.appendFileSync(
      transcript,
      `${userLine("[Fri 2026-10-09 20:52 GMT+2] keep going", "2026-10-09T18:53:00Z")}\n`,
    );
    await expect(promptedSinceOnDisk(CHAT, errorAt)).resolves.toBe(true);
  });

  // FORK 2026-12-22: /clear keeps the chat's key and gives it an empty transcript, only a header with the time.
  const header = (iso: string, more: Record<string, unknown> = {}) =>
    `${JSON.stringify({ type: "session", version: 3, id: "abc", timestamp: iso, cwd: "/tmp", ...more })}\n`;

  it("yes once the chat was cleared after the error: the new conversation has nothing to continue", async () => {
    fs.writeFileSync(transcript, header("2026-10-09T17:45:00.000Z"));
    await expect(promptedSinceOnDisk(CHAT, errorAt)).resolves.toBe(true);
  });

  it("CONTROL: no for a conversation that began before the error, or that a compaction moved to a new file", async () => {
    const before = fs.readFileSync(transcript, "utf8");
    fs.writeFileSync(transcript, header("2026-10-09T17:30:00.000Z") + before);
    await expect(promptedSinceOnDisk(CHAT, errorAt)).resolves.toBe(false);
    const parentSession = path.join(path.dirname(transcript), "before-the-compaction.jsonl");
    fs.writeFileSync(transcript, header("2026-10-09T17:45:00.000Z", { parentSession }) + before);
    await expect(promptedSinceOnDisk(CHAT, errorAt)).resolves.toBe(false);
  });

  it("no for a chat the store does not know", async () => {
    await expect(promptedSinceOnDisk("agent:main:tinker:unknown", errorAt)).resolves.toBe(false);
  });
});

// FORK 2026-11-13 — the CLI's Fable-limit line closes one model for days and leaves Opus open on the same seat.
describe("a limit on one model reroutes the chat at once", () => {
  const FABLE = "You've hit your Fable limit · resets Nov 19, 5pm (Europe/Madrid)";
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "reroute-"));
    process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME = path.join(dir, "limit-resume.json");
    process.env.OPENCLAW_THALAMUS_COOLING_FILE = path.join(dir, "cooling.json");
    vi.stubEnv("CLAUDE_CONFIG_DIR", ""); // no known account: the limit is filed under the plain key
    __resetLimitResumeTimersForTest();
  });
  afterEach(() => {
    __resetLimitResumeTimersForTest();
    setLimitResumeDeps(null);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    delete process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME;
    delete process.env.OPENCLAW_THALAMUS_COOLING_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("cools Fable alone until its stated reset and wakes the chat seconds later, with the reroute text", () => {
    const now = at("2026-11-13T19:29:15Z");
    const plan = scheduleLimitResume({ sessionKey: CHAT, raw: FABLE, now });
    expect(plan).toMatchObject({ reroute: "fable", errorAt: now, fireAt: now + REROUTE_DELAY_MS });
    const cooling = JSON.parse(fs.readFileSync(path.join(dir, "cooling.json"), "utf8"));
    expect(Object.keys(cooling)).toEqual(["model:fable"]);
    expect(cooling["model:fable"]).toMatchObject({
      until: at("2026-11-19T16:00:00Z"),
      stated: true,
      reason: "rate_limit",
    });
    expect(readLimitResumes()).toHaveLength(1);
    expect(rerouteMessage("fable")).toContain("The Fable limit stopped your last turn");
  });

  /** The wakes sent, with the prompts of a person among them: a wake is a prompt too. */
  const watchSends = () => {
    vi.useFakeTimers();
    vi.setSystemTime(at("2026-11-13T19:29:15Z"));
    const prompts: Array<{ at: number; text: string }> = [];
    const prompt = (text: string) => prompts.push({ at: Date.now(), text });
    setLimitResumeDeps({
      send: async (req) => void prompt(req.message),
      promptedSince: (_key, sinceMs) => prompts.some((p) => p.at > sinceMs),
    });
    return {
      prompt,
      wakes: () => prompts.map((p) => p.text).filter((t) => t.startsWith("⟦AGENT")),
    };
  };

  it("wakes a chat once in ten minutes, and never a channel, a subagent or a fractal turn", async () => {
    const { wakes } = watchSends();
    expect(scheduleLimitResume({ sessionKey: CHAT, raw: FABLE })).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes()).toEqual([rerouteMessage("fable")]);
    // The woken turn hits the same wall, on a tab pinned to that model.
    expect(scheduleLimitResume({ sessionKey: CHAT, raw: FABLE })).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(scheduleLimitResume({ sessionKey: CHAT, raw: FABLE })).not.toBeNull();
    // The chat's own calls above wrote the cooling file; without it, only the next call can.
    const coolingFile = path.join(dir, "cooling.json");
    fs.rmSync(coolingFile);
    expect(scheduleLimitResume({ sessionKey: "agent:main:subagent:abc", raw: FABLE })).toBeNull();
    // ...but the cooling is written for them too: the next auto turn anywhere skips Fable.
    expect(Object.keys(JSON.parse(fs.readFileSync(coolingFile, "utf8")))).toEqual(["model:fable"]);
  });

  it("a prompt that hits the same limit before the wake goes is the one the wake continues", async () => {
    const { prompt, wakes } = watchSends();
    scheduleLimitResume({ sessionKey: CHAT, raw: FABLE });
    await vi.advanceTimersByTimeAsync(2_000);
    prompt("And the second file too");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(scheduleLimitResume({ sessionKey: CHAT, raw: FABLE })).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes()).toEqual([rerouteMessage("fable")]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a seat-wide limit still waits for its reset as before", () => {
    const plan = scheduleLimitResume({
      sessionKey: CHAT,
      raw: SESSION_830PM,
      now: at("2026-10-09T17:37:19Z"),
    });
    expect(plan?.reroute).toBeUndefined();
    expect(plan?.fireAt).toBe(at("2026-10-09T18:32:00Z"));
  });
});

// FORK 2026-12-04 — a 5-hour cap on one account (18:48, "resets 8:50pm") left every chat waiting while another
// account had room. Now the keeper is asked at once and the chat wakes as soon as the login has moved.
describe("a seat-wide limit asks the seat keeper and wakes the chat on the new account", () => {
  const FIVE_HOUR = "You've hit your 5-hour limit · resets 8:50pm (Europe/Madrid)";
  const ERROR_AT = at("2026-12-04T17:48:42Z");
  let dir: string;
  let sent: Array<{ sessionKey: string; message: string; idempotencyKey: string }>;
  let prompted: boolean;
  let unreadable: number;
  let login: string | undefined;
  let keeper: boolean;
  let asked: number;
  let claudeOpen: boolean;
  let pinned: boolean;
  const cooling = (): Record<string, { until: number; account?: string }> =>
    fs.existsSync(path.join(dir, "cooling.json"))
      ? JSON.parse(fs.readFileSync(path.join(dir, "cooling.json"), "utf8"))
      : {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-switch-"));
    process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME = path.join(dir, "limit-resume.json");
    process.env.OPENCLAW_THALAMUS_COOLING_FILE = path.join(dir, "cooling.json");
    claudeOpen = true;
    pinned = true;
    sent = [];
    prompted = false;
    unreadable = 0;
    login = "uuid-first";
    keeper = true;
    asked = 0;
    setLimitResumeDeps({
      send: async (req) => {
        sent.push(req);
      },
      promptedSince: () => {
        if (unreadable-- > 0) {
          throw new Error("fixture: the store is being written");
        }
        return prompted;
      },
      liveLogin: () => login,
      askKeeper: () => {
        asked++;
        return keeper;
      },
      claudeOpen: async () => claudeOpen,
      pinned: async () => pinned,
    });
    vi.useFakeTimers({ now: ERROR_AT });
  });

  afterEach(() => {
    __resetLimitResumeTimersForTest();
    setLimitResumeDeps(null);
    vi.useRealTimers();
    delete process.env.OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME;
    delete process.env.OPENCLAW_THALAMUS_COOLING_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("asks the keeper and wakes the chat at the first check that finds another account", async () => {
    const plan = scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    expect(asked).toBe(1);
    expect(plan).toMatchObject({
      fireAt: ERROR_AT + SEAT_SWITCH_CHECK_MS,
      resetAt: at("2026-12-04T19:50:00Z"),
      seatSwitch: { from: "uuid-first", tries: 1 },
    });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toBe(SEAT_SWITCH_MESSAGE);
    expect(sent[0].message.startsWith("⟦AGENT:🔀 Account switched⟧")).toBe(true);
    expect(readLimitResumes()).toEqual([]);
  });

  it("checks again while the login stays, and wakes on the check that sees the move", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    await vi.advanceTimersByTimeAsync(2 * SEAT_SWITCH_CHECK_MS);
    expect(sent).toEqual([]);
    expect(readLimitResumes()[0].seatSwitch?.tries).toBe(3);
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
  });

  // FORK 2026-12-22 (bug id wake-lost-on-a-full-disk)
  it("takes a look again a little later when it could not write down the next one", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    const real = fs.writeFileSync as (...args: unknown[]) => unknown;
    const full = vi.spyOn(fs, "writeFileSync").mockImplementation((...args: unknown[]) => {
      if (String(args[1]).includes('"seatSwitch"')) {
        throw new Error("ENOSPC: not now"); // an empty list still fits
      }
      return real(...args) as never;
    });
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    full.mockRestore();
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a chat pinned by hand still wakes when the vault moves the login at its next 10-minute reading", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(sent).toEqual([]);
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("no account with room, a chat pinned by hand: the plain wake waits for the reset", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_LONG_TRIES * SEAT_SWITCH_CHECK_MS);
    expect(sent).toEqual([]);
    const [record] = readLimitResumes();
    expect(record.seatSwitch).toBeUndefined();
    expect(record.fireAt).toBe(at("2026-12-04T19:52:00Z"));
    await vi.advanceTimersByTimeAsync(at("2026-12-04T19:52:00Z") - Date.now());
    expect(sent.map((s) => s.message)).toEqual([LIMIT_RESUME_MESSAGE]);
  });

  it("files the limit with the account that hit it and the reset it states", () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    expect(cooling()["anthropic@uuid-first"]).toMatchObject({
      until: at("2026-12-04T19:50:00Z"),
      account: "uuid-first",
    });
  });

  it("a turn that outlived the switch wakes in seconds, and its limit is filed on the old account", async () => {
    login = "uuid-second";
    const plan = scheduleLimitResume({
      sessionKey: CHAT,
      raw: FIVE_HOUR,
      login: "uuid-first",
    });
    expect(asked).toBe(0);
    expect(cooling()["anthropic@uuid-first"].account).toBe("uuid-first");
    expect(plan?.fireAt).toBe(ERROR_AT + REROUTE_DELAY_MS);
    await vi.advanceTimersByTimeAsync(REROUTE_DELAY_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
  });

  it("after the move it waits for a usage reading of the new account, then wakes once", async () => {
    claudeOpen = false;
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent).toEqual([]);
    expect(readLimitResumes()[0].seatSwitch?.movedAt).toBe(ERROR_AT + SEAT_SWITCH_CHECK_MS);
    claudeOpen = true;
    await vi.advanceTimersByTimeAsync(REROUTE_DELAY_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
  });

  it("no account with room, a chat on Auto: on to another supply once, then it waits for the reset", async () => {
    pinned = false;
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_TRIES * SEAT_SWITCH_CHECK_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_REROUTE_MESSAGE]);
    expect(cooling()["anthropic@uuid-first"].until).toBe(at("2026-12-04T19:50:00Z"));
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_LONG_TRIES * SEAT_SWITCH_CHECK_MS);
    expect(sent).toHaveLength(1);
    expect(readLimitResumes()[0].fireAt).toBe(at("2026-12-04T19:52:00Z"));
  });

  it("an install with no keeper waits for the reset exactly as before", () => {
    keeper = false;
    const plan = scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    expect(asked).toBe(1);
    expect(plan?.seatSwitch).toBeUndefined();
    expect(plan?.fireAt).toBe(at("2026-12-04T19:52:00Z"));
  });

  it("a worker lane asks the keeper too, but no wake is armed for it", () => {
    expect(
      scheduleLimitResume({ sessionKey: "agent:main:subagent:abc", raw: FIVE_HOUR }),
    ).toBeNull();
    expect(asked).toBe(1);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a prompt after the error ends it: no wake and no further check", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    prompted = true;
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent).toEqual([]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a check that cannot read the chat costs nothing: the switch is still found", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    unreadable = 1;
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
  });

  // FORK 2026-12-22 — a check's own time is seconds after the error; the wake it stands for is due at the reset.
  const WEEKLY = "You've hit your weekly limit · resets Dec 8, 6pm (Europe/Madrid)";

  it("a gateway that was off overnight still looks for the switch, and wakes the chat on the new account", async () => {
    const plan = scheduleLimitResume({ sessionKey: CHAT, raw: WEEKLY });
    expect(plan?.seatSwitch).toBeDefined();
    __resetLimitResumeTimersForTest(); // the process died; only the file is left
    vi.setSystemTime(ERROR_AT + 10 * 60 * 60_000);
    login = "uuid-second";
    expect(rearmLimitResumes()).toBe(1);
    await vi.advanceTimersByTimeAsync(LIMIT_RESUME_BOOT_SETTLE_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a check found at boot after its reset wakes the chat just after boot, as a plain wake does", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    __resetLimitResumeTimersForTest();
    vi.setSystemTime(at("2026-12-05T00:30:00Z")); // 6 h 41 min after the check, 4 h 38 min after the wake was due
    expect(rearmLimitResumes()).toBe(1);
    await vi.advanceTimersByTimeAsync(LIMIT_RESUME_BOOT_SETTLE_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.map((s) => s.message)).toEqual([LIMIT_RESUME_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("drops a check at boot once its reset is hours behind, as a plain wake", async () => {
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    __resetLimitResumeTimersForTest();
    vi.setSystemTime(at("2026-12-05T02:00:00Z"));
    expect(rearmLimitResumes()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(sent).toEqual([]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("the checks end with the reset: a limit hit seconds before it wakes the chat 2 minutes after it", async () => {
    vi.setSystemTime(at("2026-12-04T19:49:50Z"));
    const plan = scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    expect(plan).toMatchObject({ resetAt: at("2026-12-04T19:50:00Z"), seatSwitch: { tries: 1 } });
    await vi.advanceTimersByTimeAsync(at("2026-12-04T19:52:00Z") - Date.now() - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent.map((s) => s.message)).toEqual([LIMIT_RESUME_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  // FORK 2026-12-22 — the login has moved, but no usage reading shows room on the new account.
  const LONG_WATCH_MS = SEAT_SWITCH_LONG_TRIES * SEAT_SWITCH_CHECK_MS;

  it("the new account is full too, a chat pinned by hand: it is told nothing, and the plain wake waits for the reset", async () => {
    claudeOpen = false;
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS + LONG_WATCH_MS);
    expect(sent).toEqual([]);
    const [record] = readLimitResumes();
    expect(record.seatSwitch).toBeUndefined();
    expect(record.fireAt).toBe(at("2026-12-04T19:52:00Z"));
    await vi.advanceTimersByTimeAsync(at("2026-12-04T19:52:00Z") - Date.now());
    expect(sent.map((s) => s.message)).toEqual([LIMIT_RESUME_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("the new account is full too, a chat on Auto: on to another supply", async () => {
    pinned = false;
    claudeOpen = false;
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS + LONG_WATCH_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_REROUTE_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("room that comes at the vault's next reading, ten minutes after the move, still wakes a pinned chat", async () => {
    claudeOpen = false;
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS + 10 * 60_000);
    expect(sent).toEqual([]);
    login = "uuid-third";
    claudeOpen = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it.each([
    ["on Auto", false, SEAT_SWITCH_TRIES],
    ["pinned by hand", true, SEAT_SWITCH_LONG_TRIES],
  ])(
    "a move seen at the last look still waits for the new account's reading (a chat %s)",
    async (_what, handPicked, looks) => {
      pinned = handPicked;
      claudeOpen = false; // the first answer after a move is the old account's
      scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
      await vi.advanceTimersByTimeAsync((looks - 1) * SEAT_SWITCH_CHECK_MS);
      expect(readLimitResumes()[0].seatSwitch?.tries).toBe(looks);
      login = "uuid-second";
      await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
      expect(sent).toEqual([]);
      claudeOpen = true;
      await vi.advanceTimersByTimeAsync(REROUTE_DELAY_MS);
      expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
    },
  );

  it.each([0, 1, 10, 11, 12, 13, 34, 35, 36, 37])(
    "without room anywhere every chat gets one wake that says so, whenever the login moves (after %i looks)",
    async (looks) => {
      const AUTO = "agent:main:tinker:mtba8duf";
      let readings = 0;
      setLimitResumeDeps({
        send: async (req) => {
          sent.push(req);
        },
        promptedSince: () => false,
        liveLogin: () => login,
        askKeeper: () => true,
        claudeOpen: async () => {
          readings += 1;
          return false;
        },
        pinned: async (sessionKey) => sessionKey === CHAT,
      });
      scheduleLimitResume({ sessionKey: CHAT, raw: WEEKLY });
      scheduleLimitResume({ sessionKey: AUTO, raw: WEEKLY });
      await vi.advanceTimersByTimeAsync(looks * SEAT_SWITCH_CHECK_MS);
      login = "uuid-second";
      await vi.advanceTimersByTimeAsync(2 * LONG_WATCH_MS);
      const looked = readings;
      expect(looked).toBeLessThanOrEqual(SEAT_SWITCH_TRIES + SEAT_SWITCH_LONG_TRIES);
      await vi.advanceTimersByTimeAsync(at("2026-12-08T17:02:00Z") - Date.now());
      expect(readings).toBe(looked);
      expect(sent.map((s) => [s.sessionKey, s.message])).toEqual([
        [AUTO, SEAT_REROUTE_MESSAGE],
        [CHAT, LIMIT_RESUME_MESSAGE],
      ]);
      expect(readLimitResumes()).toEqual([]);
    },
  );

  // FORK 2026-12-22 — a look can wait 30 seconds for the usage reading, and the chat goes on meanwhile.
  const lookThatWaits = () => {
    let answer: (open: boolean) => void = () => undefined;
    let waiting = false;
    let promptAt = Number.POSITIVE_INFINITY;
    setLimitResumeDeps({
      send: async (req) => {
        sent.push(req);
      },
      promptedSince: (_key, since) => promptAt > since && Date.now() >= promptAt,
      liveLogin: () => login,
      askKeeper: () => keeper,
      claudeOpen: () => {
        if (waiting) {
          return Promise.resolve(claudeOpen);
        }
        waiting = true;
        return new Promise<boolean>((resolve) => {
          answer = resolve;
        });
      },
      pinned: async () => pinned,
    });
    return {
      isWaiting: () => waiting,
      prompt: () => {
        promptAt = Date.now();
      },
      answer: (open: boolean) => answer(open),
    };
  };

  it("sends no wake when a prompt reached the chat while the look waited for the usage reading", async () => {
    const look = lookThatWaits();
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(look.isWaiting()).toBe(true);
    look.prompt();
    look.answer(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sent).toEqual([]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a look that ends late leaves the wake of a newer limit alone", async () => {
    const look = lookThatWaits();
    scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR });
    login = "uuid-second";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(look.isWaiting()).toBe(true);
    // A new prompt runs into the limit of the second account too, and stores its own wake.
    look.prompt();
    await vi.advanceTimersByTimeAsync(5_000);
    const newer = scheduleLimitResume({ sessionKey: CHAT, raw: FIVE_HOUR, login: "uuid-second" });
    look.answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(readLimitResumes()).toEqual([newer]);
    login = "uuid-third";
    await vi.advanceTimersByTimeAsync(SEAT_SWITCH_CHECK_MS);
    expect(sent.map((s) => s.message)).toEqual([SEAT_SWITCH_MESSAGE]);
    expect(readLimitResumes()).toEqual([]);
  });

  it("a model's own cap (Fable) is a reroute, not an account switch", () => {
    process.env.OPENCLAW_THALAMUS_COOLING_FILE = path.join(dir, "cooling.json");
    try {
      const plan = scheduleLimitResume({
        sessionKey: CHAT,
        raw: "You've hit your Fable limit · resets Dec 10, 5pm (Europe/Madrid)",
      });
      expect(plan?.reroute).toBe("fable");
      expect(asked).toBe(0);
    } finally {
      delete process.env.OPENCLAW_THALAMUS_COOLING_FILE;
    }
  });
});

// Every test above sends through its own function, so a client that did not exist passed them all for weeks.
it("the gateway client the wake is sent through is really there", async () => {
  expect(typeof (await loadGatewayCall())).toBe("function");
});
