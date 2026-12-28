import { beforeEach, describe, expect, it } from "vitest";
import {
  getDiagnosticSessionState,
  resetDiagnosticSessionStateForTest,
} from "../logging/diagnostic-session-state.js";
import {
  createProcessScanner,
  listSessionAttachments,
  listSessionAttachmentsAsync,
  type ProcessProbe,
  type ProcReader,
  type ScanTrace,
} from "./session-attachments.js";

const SESSION_ID = "315076d6-1111-2222-3333-444455556666";
const NOW = 1_755_000_000_000;

function fakeProcesses(...probes: ProcessProbe[]): () => ProcessProbe[] {
  return () => probes;
}

beforeEach(() => {
  resetDiagnosticSessionStateForTest();
});

describe("listSessionAttachments", () => {
  it("finds a matching cli process, stoppable, with age from now", () => {
    const attachments = listSessionAttachments({
      sessionId: SESSION_ID,
      now: NOW,
      readProcesses: fakeProcesses({
        pid: 54_321,
        cmdline: `openclaw agent --session-id ${SESSION_ID}`,
        startedAt: NOW - 60_000,
      }),
    });
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      id: "process:54321",
      kind: "process",
      label: "cli agent",
      pid: 54_321,
      stoppable: true,
      startedAt: NOW - 60_000,
      ageMs: 60_000,
    });
  });

  it("labels a non-openclaw match as attached process and truncates detail to 160 chars", () => {
    const attachments = listSessionAttachments({
      sessionId: SESSION_ID,
      now: NOW,
      readProcesses: fakeProcesses({
        pid: 60_001,
        cmdline: `node worker.js --session ${SESSION_ID} ${"x".repeat(300)}`,
      }),
    });
    expect(attachments[0]?.label).toBe("attached process");
    expect(attachments[0]?.detail).toHaveLength(160);
  });

  it("excludes the gateway process even when its cmdline matches", () => {
    const attachments = listSessionAttachments({
      sessionId: SESSION_ID,
      now: NOW,
      readProcesses: fakeProcesses({
        pid: 60_002,
        cmdline: `openclaw gateway --port 18789 ${SESSION_ID}`,
      }),
    });
    expect(attachments).toEqual([]);
  });

  it("excludes the current process and pid 1", () => {
    const attachments = listSessionAttachments({
      sessionId: SESSION_ID,
      now: NOW,
      readProcesses: fakeProcesses(
        { pid: process.pid, cmdline: `openclaw agent --session-id ${SESSION_ID}` },
        { pid: 1, cmdline: `init ${SESSION_ID}` },
      ),
    });
    expect(attachments).toEqual([]);
  });

  it("emits a run row for a processing session", () => {
    const state = getDiagnosticSessionState({
      sessionKey: "agent:main:main",
      sessionId: SESSION_ID,
    });
    state.state = "processing";
    state.lastActivity = NOW - 5_000;
    const attachments = listSessionAttachments({
      sessionKey: "agent:main:main",
      now: NOW,
      readProcesses: fakeProcesses(),
    });
    expect(attachments).toEqual([
      {
        id: "run:agent:main:main",
        kind: "run",
        label: "turn running",
        startedAt: NOW - 5_000,
        ageMs: 5_000,
        stoppable: true,
      },
    ]);
  });

  // FORK 2026-08-28: the strip deliberately no longer mirrors `queueDepth`. These two tests
  // replace the former "emits a queued row with a singular/plural label" pair — the behaviour
  // they asserted is the bug (one prompt described twice), so the assertion is inverted rather
  // than deleted: a silent absence would let the row come back without a test going red.
  it("emits NO queued row, however deep the server-side queue is", () => {
    const state = getDiagnosticSessionState({ sessionKey: "agent:main:main" });
    state.queueDepth = 3;
    state.lastActivity = NOW - 1_000;
    const attachments = listSessionAttachments({
      sessionKey: "agent:main:main",
      now: NOW,
      readProcesses: fakeProcesses(),
    });
    expect(attachments).toEqual([]);
  });

  it("leaves the run row and the process rows untouched while queueDepth is non-zero", () => {
    const state = getDiagnosticSessionState({
      sessionKey: "agent:main:main",
      sessionId: SESSION_ID,
    });
    state.state = "processing";
    state.queueDepth = 2;
    state.lastActivity = NOW - 5_000;
    const attachments = listSessionAttachments({
      sessionId: SESSION_ID,
      sessionKey: "agent:main:main",
      now: NOW,
      readProcesses: fakeProcesses(
        {
          pid: 60_003,
          cmdline: `openclaw agent --session-id ${SESSION_ID}`,
          startedAt: NOW - 10_000,
        },
        {
          pid: 60_004,
          cmdline: `openclaw agent --session-id ${SESSION_ID}`,
          startedAt: NOW - 90_000,
        },
      ),
    });
    expect(attachments.map((a) => a.kind)).toEqual(["run", "process", "process"]);
    expect(attachments.some((a) => a.kind === "queued")).toBe(false);
    expect(attachments[0]).toMatchObject({
      id: "run:agent:main:main",
      label: "turn running",
      startedAt: NOW - 5_000,
      ageMs: 5_000,
      stoppable: true,
    });
    // processes still oldest-first
    expect(attachments[1]?.pid).toBe(60_004);
    expect(attachments[2]?.pid).toBe(60_003);
  });

  it("names the systemd service of a match that lives in its own service, keeping Stop as is", () => {
    const rows = listSessionAttachments({
      sessionKey: "agent:main:tinker:abc",
      now: NOW,
      readProcesses: fakeProcesses(
        {
          pid: 4100,
          cmdline: "python3 review_site.py serve --session agent:main:tinker:abc",
          unit: "trip-review-usa.service",
        },
        {
          pid: 4200,
          cmdline: "bash -c sleep 9 # agent:main:tinker:abc",
          unit: "tinkerclaw-worker-77-x.service",
        },
      ),
    });
    const byPid = Object.fromEntries(rows.map((r) => [r.pid, r]));
    expect(byPid[4100]?.label).toBe("service trip-review-usa");
    expect(byPid[4100]?.stoppable).toBe(true);
    expect(byPid[4200]?.label).toBe("attached process");
  });

  it("returns an empty list when nothing matches", () => {
    const attachments = listSessionAttachments({
      sessionId: "no-such-session",
      now: NOW,
      readProcesses: fakeProcesses({
        pid: 60_005,
        cmdline: "openclaw agent --session-id something-else",
      }),
    });
    expect(attachments).toEqual([]);
  });
});

// FORK 2026-12-08 (offload v2, lane H; bug-log `attachments-poll-proc-scan-freeze`): the /proc scan
// off the event loop. A fake /proc counts every read, so the test proves which reads are skipped.
type FakeProc = { cmdline: string; startTicks?: number; cgroup?: string };

function fakeProc(table: Map<number, FakeProc>): ProcReader & { reads: string[]; dirs: number } {
  const reads: string[] = [];
  const reader = {
    reads,
    dirs: 0,
    readdir: async () => {
      reader.dirs += 1;
      return ["self", "stat", ...[...table.keys()].map(String)];
    },
    readFile: async (file: string) => {
      reads.push(file);
      if (file === "/proc/stat") {
        return `cpu 1 2 3\nbtime ${(NOW - 3_600_000) / 1000}\n`;
      }
      const m = /^\/proc\/(\d+)\/(cmdline|stat|cgroup)$/.exec(file);
      const proc = m ? table.get(Number(m[1])) : undefined;
      if (!m || !proc) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      if (m[2] === "cmdline") {
        return proc.cmdline.split(" ").join("\0") + (proc.cmdline ? "\0" : "");
      }
      if (m[2] === "stat") {
        const fields = Array.from({ length: 30 }, (_, i) =>
          i === 19 ? (proc.startTicks ?? 0) : 0,
        );
        return `${m[1]} (comm with ) paren) S ${fields.slice(1).join(" ")}`;
      }
      return proc.cgroup ?? "0::/user.slice/app.slice/x.service\n";
    },
  };
  return reader;
}

describe("createProcessScanner", () => {
  const KEY = "agent:main:tinker:abc";

  function table(): Map<number, FakeProc> {
    return new Map<number, FakeProc>([
      [2, { cmdline: "" }],
      [3, { cmdline: "" }],
      [4, { cmdline: "" }],
      [700, { cmdline: "sshd: listener" }],
      [701, { cmdline: `node watcher.mjs ${KEY}`, startTicks: 100, cgroup: "0::/a/wof.service\n" }],
    ]);
  }

  it("reads cmdline for every pid once, then skips the kernel threads it learned", async () => {
    let clock = NOW;
    const proc = fakeProc(table());
    const scanner = createProcessScanner({ reader: proc, now: () => clock, platform: "linux" });
    const first = await scanner.scan([KEY], { fresh: true });
    expect(first.map((p) => p.pid)).toEqual([701]);
    expect(proc.reads.filter((f) => f.endsWith("/cmdline"))).toHaveLength(5);
    proc.reads.length = 0;
    clock += 10_000;
    await scanner.scan([KEY], { fresh: true });
    // only the two user processes; pids 2-4 are known kernel threads
    expect(proc.reads.filter((f) => f.endsWith("/cmdline")).toSorted()).toEqual([
      "/proc/700/cmdline",
      "/proc/701/cmdline",
    ]);
  });

  it("reads stat and cgroup only for the processes that match", async () => {
    const proc = fakeProc(table());
    const scanner = createProcessScanner({ reader: proc, now: () => NOW, platform: "linux" });
    const [probe] = await scanner.scan([KEY], { fresh: true });
    expect(proc.reads).not.toContain("/proc/700/stat");
    expect(proc.reads).not.toContain("/proc/700/cgroup");
    expect(probe).toEqual({
      pid: 701,
      cmdline: `node watcher.mjs ${KEY}`,
      startedAt: NOW - 3_600_000 + 1_000,
      unit: "wof.service",
    });
  });

  it("shares one table between callers for the TTL; a fresh call always reads", async () => {
    let clock = NOW;
    const proc = fakeProc(table());
    const scanner = createProcessScanner({ reader: proc, now: () => clock, platform: "linux" });
    await Promise.all([scanner.scan([KEY]), scanner.scan([KEY]), scanner.scan(["other"])]);
    expect(proc.dirs).toBe(1);
    clock += 1_000;
    await scanner.scan([KEY]);
    expect(proc.dirs).toBe(1);
    await scanner.scan([KEY], { fresh: true });
    expect(proc.dirs).toBe(2);
    clock += 2_500;
    await scanner.scan([KEY]);
    expect(proc.dirs).toBe(3);
  });

  it("sees a process born after the shared table once the TTL is over", async () => {
    let clock = NOW;
    const t = table();
    const proc = fakeProc(t);
    const scanner = createProcessScanner({ reader: proc, now: () => clock, platform: "linux" });
    expect(await scanner.scan(["late-job"])).toEqual([]);
    t.set(900, { cmdline: "python3 late-job.py" });
    clock += 2_001;
    expect((await scanner.scan(["late-job"])).map((p) => p.pid)).toEqual([900]);
  });

  it("re-reads a kernel thread's pid once it left the list and came back as a process", async () => {
    let clock = NOW;
    const t = table();
    const proc = fakeProc(t);
    const scanner = createProcessScanner({ reader: proc, now: () => clock, platform: "linux" });
    await scanner.scan([KEY], { fresh: true });
    t.delete(3);
    clock += 1;
    await scanner.scan([KEY], { fresh: true });
    t.set(3, { cmdline: `bash -c run ${KEY}` });
    clock += 1;
    const found = await scanner.scan([KEY], { fresh: true });
    expect(found.map((p) => p.pid)).toEqual([3, 701]);
  });

  it("re-checks every known kernel thread after the recheck interval", async () => {
    let clock = NOW;
    const proc = fakeProc(table());
    const scanner = createProcessScanner({
      reader: proc,
      now: () => clock,
      platform: "linux",
      kthreadRecheckMs: 60_000,
    });
    await scanner.scan([KEY], { fresh: true });
    proc.reads.length = 0;
    clock += 60_000;
    await scanner.scan([KEY], { fresh: true });
    expect(proc.reads.filter((f) => f.endsWith("/cmdline"))).toHaveLength(5);
  });

  // FORK 2026-12-28 (phone hour: 41 lists over 3 s, the worst with 0 rows): the trace tells a slow
  // cmdline read from a wait on another caller's read and from a stale shared table.
  it("traces where a slow list spent its time, with counts only", async () => {
    let clock = NOW;
    const proc = fakeProc(table());
    const slow: ProcReader = {
      readdir: proc.readdir,
      readFile: async (file) => {
        const text = await proc.readFile(file);
        if (file === "/proc/700/cmdline") {
          // a process deep in swap holds its cmdline read; the other reads finish first
          await new Promise((resolve) => setImmediate(resolve));
          clock += 1_500;
        }
        return text;
      },
    };
    const scanner = createProcessScanner({ reader: slow, now: () => clock, platform: "linux" });
    const own: ScanTrace = {};
    const joined: ScanTrace = {};
    await Promise.all([
      scanner.scan(["nobody"], { trace: own }),
      scanner.scan(["nobody"], { trace: joined }),
    ]);
    expect(own).toMatchObject({
      source: "own",
      listed: 5,
      skipped: 0,
      cmdlineReads: 5,
      over1s: 1,
      matches: 0,
      detailMs: 0,
    });
    expect(own.slowestMs).toBeGreaterThanOrEqual(1_500);
    expect(own.waitMs).toBeGreaterThanOrEqual(1_500);
    expect(joined.source).toBe("inflight");
    expect(joined.readMs).toBe(own.readMs);
    expect(joined.waitMs).toBeGreaterThanOrEqual(1_500);

    // the table's age counts from when its read STARTED: a 1.5 s read leaves 0.5 s of sharing
    clock += 200;
    const shared: ScanTrace = {};
    await scanner.scan([KEY], { trace: shared });
    expect(shared).toMatchObject({ source: "table", waitMs: 0, tableAgeMs: 1_700, matches: 1 });

    const stop: ScanTrace = {};
    const rows = await scanner.scan([KEY], { fresh: true, trace: stop });
    expect(rows.map((p) => p.pid)).toEqual([701]);
    expect(stop).toMatchObject({ source: "fresh", skipped: 3, cmdlineReads: 2, matches: 1 });
    expect(stop.doneAt).toBe(clock);
    // nothing but numbers and the source word: no pid, cmdline or key can reach the log
    for (const value of Object.values(stop)) {
      expect(typeof value === "number" || value === "fresh").toBe(true);
    }
  });

  it("times cmdline reads only for a traced starter; a join on an untimed read reports unknown", async () => {
    let clock = NOW;
    let clockReads = 0;
    const proc = fakeProc(table());
    const scanner = createProcessScanner({
      reader: proc,
      now: () => {
        clockReads += 1;
        return clock;
      },
      platform: "linux",
    });

    // a Stop: fresh, no trace. Its clock reads do not grow with the pids it reads.
    clockReads = 0;
    await scanner.scan([KEY], { fresh: true });
    const untracedReads = clockReads;
    clockReads = 0;
    await scanner.scan([KEY], { fresh: true });
    expect(clockReads).toBe(untracedReads); // same pids, same few reads
    const before = scanner.stats().cmdlineReads;
    clockReads = 0;
    await scanner.scan([KEY], { fresh: true, trace: {} });
    const cmdlines = scanner.stats().cmdlineReads - before;
    expect(cmdlines).toBeGreaterThan(0);
    expect(clockReads - untracedReads).toBeGreaterThanOrEqual(2 * cmdlines);

    // an untraced caller starts the shared read; a traced list joins it
    clock += 10_000;
    const joined: ScanTrace = {};
    await Promise.all([scanner.scan(["nobody"]), scanner.scan(["nobody"], { trace: joined })]);
    expect(joined.source).toBe("inflight");
    expect(joined.cmdlineReads).toBeGreaterThan(0);
    expect(joined.slowestMs).toBeUndefined();
    expect(joined.over1s).toBeUndefined();
    // served from that untimed table: still unknown, not 0
    const served: ScanTrace = {};
    await scanner.scan(["nobody"], { trace: served });
    expect(served.source).toBe("table");
    expect(served.slowestMs).toBeUndefined();
    expect(served.over1s).toBeUndefined();
  });

  it("re-reads a slow process's cmdline on every expired table, so each list pays it again", async () => {
    let clock = NOW;
    const proc = fakeProc(table());
    let slowReads = 0;
    const slow: ProcReader = {
      readdir: proc.readdir,
      readFile: async (file) => {
        const text = await proc.readFile(file);
        if (file === "/proc/700/cmdline") {
          slowReads += 1;
          await new Promise((resolve) => setImmediate(resolve));
          clock += 1_500;
        }
        return text;
      },
    };
    const scanner = createProcessScanner({ reader: slow, now: () => clock, platform: "linux" });
    const traces: ScanTrace[] = [];
    for (let poll = 0; poll < 3; poll += 1) {
      const trace: ScanTrace = {};
      await scanner.scan(["nobody"], { trace });
      traces.push(trace);
      clock += 5_000; // the page polls every 5 s, past the 2 s table
    }
    // the cmdline is not cached: an exec can change it under the same pid and start time
    expect(slowReads).toBe(3);
    expect(traces.map((t) => [t.source, t.over1s, t.matches])).toEqual([
      ["own", 1, 0],
      ["own", 1, 0],
      ["own", 1, 0],
    ]);
  });

  it("returns nothing off Linux and reads nothing", async () => {
    const proc = fakeProc(table());
    const scanner = createProcessScanner({ reader: proc, platform: "darwin" });
    expect(await scanner.scan([KEY])).toEqual([]);
    expect(proc.dirs).toBe(0);
  });
});

describe("listSessionAttachmentsAsync", () => {
  it("serves the rows the synchronous lister serves for the same processes", async () => {
    const t = new Map<number, FakeProc>([
      [2, { cmdline: "" }],
      [
        60_010,
        {
          cmdline: `openclaw agent --session-id ${SESSION_ID}`,
          startTicks: 500,
          cgroup: "0::/user.slice/user-1000.slice/session-3.scope\n",
        },
      ],
      [
        60_011,
        {
          cmdline: `python3 serve.py ${SESSION_ID}`,
          startTicks: 200,
          cgroup: "0::/a/trip.service",
        },
      ],
      [60_012, { cmdline: `openclaw gateway --port 18789 ${SESSION_ID}` }],
      [process.pid, { cmdline: `node ${SESSION_ID}` }],
      [60_013, { cmdline: "unrelated" }],
    ]);
    const proc = fakeProc(t);
    const scanner = createProcessScanner({ reader: proc, now: () => NOW, platform: "linux" });
    const probes = await scanner.scan([SESSION_ID], { fresh: true });
    const viaSync = listSessionAttachments({
      sessionId: SESSION_ID,
      now: NOW,
      readProcesses: () => probes,
    });
    const viaAsync = await listSessionAttachmentsAsync({
      sessionId: SESSION_ID,
      now: NOW,
      scanner,
      fresh: true,
    });
    expect(viaAsync).toEqual(viaSync);
    expect(viaAsync.map((a) => [a.pid, a.label])).toEqual([
      [60_011, "service trip"],
      [60_010, "cli agent"],
    ]);
  });
});
