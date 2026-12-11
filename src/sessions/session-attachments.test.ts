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
