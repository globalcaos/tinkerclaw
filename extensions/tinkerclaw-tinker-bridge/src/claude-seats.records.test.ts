import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSeatStates, noteSeatLine, seatBlockedUntil, seatForSpawn } from "./claude-seats.js";
import { ClaudeCodeWorker } from "./worker.js";

// FORK 2026-12-22: what the bridge writes down about each seat. The module keeps its records in memory, so every test
// uses seats or logins of its own.
const H = 3_600_000;
const T0 = Date.parse("2026-12-22T09:00:00Z");
const SEAT_B = "anthropic:seat-b";

let dir: string;
let file: string;

/** One window, as an event without `unifiedWindows` names it. */
const single = (rateLimitType: "five_hour" | "seven_day", status: string, resetsAt?: number) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    rateLimitType,
    status,
    ...(resetsAt === undefined ? {} : { resetsAt: resetsAt / 1000 }),
  },
});
/** Every window of an account whose week is spent until `resetsAt`. */
const weekSpent = (resetsAt: number) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    unifiedWindows: {
      seven_day: { utilization: 1, status: "rejected", resetsAt: resetsAt / 1000 },
    },
  },
});
const loginIs = (accountUuid: string) =>
  fs.writeFileSync(
    path.join(dir, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid } }),
  );
const saved = () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-seat-records-"));
  file = path.join(dir, "claude-seats.json");
  vi.stubEnv("OPENCLAW_AGENT_DIR", dir);
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SEATS", file);
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(dir, "session-map.json"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir); // where the CLI keeps the login: a keeper may swap it for another account's
  const profiles = { [SEAT_B]: { type: "token", provider: "anthropic", token: "fixture-token" } };
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the file of the seat records", () => {
  it("keeps the last whole record of every seat when a write is cut short", () => {
    noteSeatLine("anthropic:seat-cut", weekSpent(T0 + 90 * H));
    const before = saved();
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
      write(target, (data as string).slice(0, 40), options);
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    });
    noteSeatLine("anthropic:seat-cut", single("five_hour", "rejected", T0 + H));
    vi.restoreAllMocks();
    expect(saved()).toEqual(before);
    expect(fs.readdirSync(dir).filter((name) => name.includes("claude-seats"))).toEqual([
      "claude-seats.json",
    ]);
  });
});

describe("a spent window that names no reset", () => {
  it("frees up its own length after it was reported, whatever is reported about the other one", () => {
    const seat = "anthropic:seat-windows";
    noteSeatLine(seat, single("five_hour", "rejected"), undefined, T0);
    expect(seatBlockedUntil(getSeatStates()[seat], T0)).toBe(T0 + 5 * H);
    noteSeatLine(seat, single("seven_day", "allowed", T0 + 90 * H), undefined, T0 + 2 * H);
    noteSeatLine(seat, single("seven_day", "allowed", T0 + 90 * H), undefined, T0 + 4 * H);
    expect(seatBlockedUntil(getSeatStates()[seat], T0 + 4 * H)).toBe(T0 + 5 * H);
    expect(seatBlockedUntil(getSeatStates()[seat], T0 + 5 * H)).toBeUndefined();
  });

  it("counts from its latest report when that window itself is reported again", () => {
    const seat = "anthropic:seat-again";
    noteSeatLine(seat, single("five_hour", "rejected"), undefined, T0);
    noteSeatLine(seat, single("five_hour", "rejected"), undefined, T0 + H);
    expect(seatBlockedUntil(getSeatStates()[seat], T0 + H)).toBe(T0 + 6 * H);
  });
});

describe("the primary seat, whose login a keeper can swap for another account's", () => {
  /** A worker started on the login of now; answers a way to let it print a line. */
  const workerOf = (login: string) => {
    const worker = new ClaudeCodeWorker({ sessionKey: `tinker-sp-${login}`, cwd: dir });
    const inner = worker as unknown as {
      account: { seat: string; login?: string };
      onStdoutChunk(chunk: string): void;
    };
    inner.account = { seat: "primary", login };
    return (line: object) => inner.onStdoutChunk(`${JSON.stringify(line)}\n`);
  };

  it("is open again once another account's login took the place of a spent one", () => {
    const reset = Date.now() + 90 * H;
    loginIs("uuid-spent");
    workerOf("uuid-spent")(weekSpent(reset));
    expect(seatForSpawn()).toBe(SEAT_B);

    loginIs("uuid-fresh-account");
    expect(getSeatStates().primary).toBeUndefined(); // nobody has measured this one
    expect(seatForSpawn()).toBe("primary");

    loginIs("uuid-spent"); // and back: that week is still spent
    expect(seatBlockedUntil(getSeatStates().primary, Date.now())).toBe(Math.floor(reset));
    expect(seatForSpawn()).toBe(SEAT_B);
  });

  it("is not blocked by a worker that still runs on the login before", () => {
    loginIs("uuid-before");
    const older = workerOf("uuid-before");
    loginIs("uuid-after");
    older(weekSpent(Date.now() + 90 * H));
    expect(seatForSpawn()).toBe("primary");
  });

  it("counts a record of no known login for every login that has none of its own", () => {
    noteSeatLine("primary", weekSpent(Date.now() + 90 * H)); // as an older version wrote it
    loginIs("uuid-no-record");
    expect(seatForSpawn()).toBe(SEAT_B);
    noteSeatLine("primary", single("seven_day", "allowed", Date.now() + 90 * H), "uuid-no-record");
    expect(seatForSpawn()).toBe("primary");
  });
});
