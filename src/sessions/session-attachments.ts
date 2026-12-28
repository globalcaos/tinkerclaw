import fs from "node:fs";
import { diagnosticSessionStates } from "../logging/diagnostic-session-state.js";

// "queued" is RETAINED but NO LONGER EMITTED (FORK 2026-08-28 — see listSessionAttachments).
// It stays in the union because `sessions.attachmentStop` still branches on it
// (src/gateway/server-methods/session-attachments.ts). Dropping the member here would not
// delete that branch, it would turn a live `kind === "queued"` comparison into a
// no-overlap typecheck error. Retire the consumer first, then this member.
export type SessionAttachmentKind = "run" | "queued" | "process";

export type SessionAttachment = {
  id: string; // stable + unique within one listing
  kind: SessionAttachmentKind;
  label: string; // short: "turn running", "cli agent"
  detail?: string; // optional 2nd line, e.g. truncated cmdline
  startedAt?: number; // epoch ms when knowable
  ageMs: number;
  pid?: number; // only for kind==="process"
  stoppable: boolean; // false when visible but must not be signalled
};

// `unit` is the systemd unit the process runs in (last segment of /proc/<pid>/cgroup), when known.
export type ProcessProbe = { pid: number; cmdline: string; startedAt?: number; unit?: string };

const MAX_ATTACHMENTS = 50;
const DETAIL_MAX_CHARS = 160;
// /proc/<pid>/stat starttime is in kernel clock ticks. The real rate is
// sysconf(_SC_CLK_TCK), which Node does not expose; USER_HZ is 100 on Linux
// x86_64 (every target we ship to), so we hard-code 100 rather than shell out.
const CLOCK_TICKS_PER_SECOND = 100;
const MAX_ANCESTOR_WALK = 64;

function statFieldsAfterComm(pid: number | string): string[] | undefined {
  // /proc/<pid>/stat is "pid (comm) state ppid ...". comm may itself contain
  // spaces or ")", so split after the LAST ")": index 0 is field 3 (state),
  // index 1 is field 4 (ppid), index 19 is field 22 (starttime).
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close < 0) {
      return undefined;
    }
    return raw
      .slice(close + 1)
      .trim()
      .split(/\s+/);
  } catch {
    return undefined;
  }
}

function readBootTimeMs(): number | undefined {
  try {
    for (const line of fs.readFileSync("/proc/stat", "utf8").split("\n")) {
      if (line.startsWith("btime ")) {
        const seconds = Number(line.slice("btime ".length).trim());
        return Number.isFinite(seconds) ? seconds * 1000 : undefined;
      }
    }
  } catch {
    // fall through: startedAt simply stays unknown
  }
  return undefined;
}

export function readLinuxProcesses(): ProcessProbe[] {
  if (process.platform !== "linux") {
    return [];
  }
  try {
    const bootTimeMs = readBootTimeMs();
    const probes: ProcessProbe[] = [];
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      try {
        const cmdline = fs
          .readFileSync(`/proc/${entry}/cmdline`, "utf8")
          .split("\0")
          .filter(Boolean)
          .join(" ")
          .trim();
        if (!cmdline) {
          // kernel threads expose an empty cmdline; nothing attaches from there
          continue;
        }
        let startedAt: number | undefined;
        if (bootTimeMs !== undefined) {
          const startTicks = Number(statFieldsAfterComm(entry)?.[19]);
          if (Number.isFinite(startTicks)) {
            startedAt = bootTimeMs + (startTicks / CLOCK_TICKS_PER_SECOND) * 1000;
          }
        }
        let unit: string | undefined;
        try {
          unit = fs.readFileSync(`/proc/${entry}/cgroup`, "utf8").trim().split("/").pop();
        } catch {
          // no cgroup file: the row just keeps its generic label
        }
        probes.push({ pid: Number(entry), cmdline, startedAt, unit });
      } catch {
        // pid exited mid-scan or is unreadable: skip silently by design
      }
    }
    return probes;
  } catch {
    return [];
  }
}

/*
 * FORK 2026-12-08 (offload v2, lane H; bug-log `attachments-poll-proc-scan-freeze`) — the scan above
 * ran on the gateway's one event loop for every `sessions.attachments` call: readdir of /proc, then
 * cmdline, stat and cgroup of EVERY pid (3,300 on the Pi, 3,000 of them kernel threads), 60-840 ms
 * synchronous per call on the loaded Pi (p50 118 ms, 337 calls 20:00-21:30 on 2026-12-08), polled
 * every 5 s by each open page. A cmdline read waits for the target's memory lock, so a process deep
 * in swap holds the whole gateway. The scanner below does the same reads ASYNC (libuv's pool, a few
 * at a time, never the loop), skips the pids it already knows are kernel threads (an empty cmdline;
 * re-checked every KTHREAD_RECHECK_MS), reads stat and cgroup only for the processes that match, and
 * lets concurrent callers share one table for SCAN_TABLE_TTL_MS. A Stop never reads the shared
 * table: it asks for a fresh scan (`fresh`), so the pid it signals comes from a read inside its own
 * call, as before. Skipping a known kernel thread can only HIDE a process whose pid was reused within
 * the recheck window, never put a wrong pid on a row.
 */
export const SCAN_TABLE_TTL_MS = 2_000;
export const KTHREAD_RECHECK_MS = 60_000;
const SCAN_CONCURRENCY = 8;

export type ProcReader = {
  readdir: (dir: string) => Promise<string[]>;
  readFile: (file: string) => Promise<string>;
};

const defaultProcReader: ProcReader = {
  readdir: (dir) => fs.promises.readdir(dir),
  readFile: (file) => fs.promises.readFile(file, "utf8"),
};

async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function cmdlineText(raw: string): string {
  return raw.split("\0").filter(Boolean).join(" ").trim();
}

/*
 * FORK 2026-12-28 (phone hour: 378 polls, 85 over 1 s, 41 over 3 s, 0 rows on the worst) — where a
 * slow list spent its time. Counts and milliseconds only: no pid, cmdline, key or id. Filled by
 * `scan` when the caller passes one; the gateway prints it on its slow-only `[attachments-wait]`.
 *   source     own = this call read /proc; inflight = joined another caller's read in progress;
 *              table = served the shared table; fresh = a Stop's own read; skip = nothing scanned
 *   waitMs     elapsed time around this call's await for the table (its own read, or the one it
 *              joined). It includes time the resolved promise waited in the event-loop queue.
 *   tableAgeMs age of the table it got, measured when that await resumed (a joined read can be old)
 *   readMs     elapsed time of the read that built the table (whoever started it), queueing included
 *   listed / skipped / cmdlineReads  pids in /proc, known kernel threads skipped, cmdlines read
 *   slowestMs / over1s  the single slowest cmdline await (elapsed, queueing included), and how many
 *              took 1 s or more. Measured only when the caller that STARTED the read passed a trace;
 *              a call that joined or was served an untimed read leaves both undefined (not 0).
 *   matches / detailMs  matching rows, and the elapsed stat+cgroup phase for them (0 = no matches)
 *   doneAt     clock when the scan returned, so the caller can measure what came after it
 * A call without a trace makes no extra clock reads: a Stop's fresh scan stays as cheap as before.
 */
export type ScanTrace = {
  source?: "own" | "inflight" | "table" | "fresh" | "skip";
  waitMs?: number;
  tableAgeMs?: number;
  readMs?: number;
  listed?: number;
  skipped?: number;
  cmdlineReads?: number;
  slowestMs?: number;
  over1s?: number;
  matches?: number;
  detailMs?: number;
  doneAt?: number;
};

type TableRead = {
  rows: Array<{ pid: number; cmdline: string }>;
  readMs: number;
  listed: number;
  skipped: number;
  cmdlineReads: number;
  /** Undefined when the read was not timed (its starter passed no trace). */
  slowestMs?: number;
  over1s?: number;
};

export type ProcessScanner = {
  /** The processes whose cmdline contains one of `needles`, with startedAt and unit. */
  scan: (
    needles: readonly string[],
    opts?: { fresh?: boolean; trace?: ScanTrace },
  ) => Promise<ProcessProbe[]>;
  /** Reads made since creation (tests and the bench). */
  stats: () => { scans: number; cmdlineReads: number; detailReads: number; shared: number };
};

export function createProcessScanner(
  opts: {
    reader?: ProcReader;
    now?: () => number;
    platform?: NodeJS.Platform;
    ttlMs?: number;
    kthreadRecheckMs?: number;
  } = {},
): ProcessScanner {
  const reader = opts.reader ?? defaultProcReader;
  const now = opts.now ?? (() => Date.now());
  const platform = opts.platform ?? process.platform;
  const ttlMs = opts.ttlMs ?? SCAN_TABLE_TTL_MS;
  const recheckMs = opts.kthreadRecheckMs ?? KTHREAD_RECHECK_MS;
  const kthreads = new Set<number>();
  let kthreadsCheckedAt = 0;
  let table: ({ at: number } & TableRead) | null = null;
  let inFlight: { at: number; run: Promise<TableRead> } | null = null;
  const stats = { scans: 0, cmdlineReads: 0, detailReads: 0, shared: 0 };

  // `timed`: clock each cmdline read (two clock reads per pid). Only when the starter traces.
  const readTable = async (timed: boolean): Promise<TableRead> => {
    stats.scans += 1;
    const read: TableRead = {
      rows: [],
      readMs: 0,
      listed: 0,
      skipped: 0,
      cmdlineReads: 0,
      ...(timed ? { slowestMs: 0, over1s: 0 } : {}),
    };
    const readStart = now();
    let entries: string[];
    try {
      entries = await reader.readdir("/proc");
    } catch {
      read.readMs = now() - readStart;
      return read;
    }
    const startedAt = now();
    const recheck = startedAt - kthreadsCheckedAt >= recheckMs;
    if (recheck) {
      kthreads.clear();
      kthreadsCheckedAt = startedAt;
    }
    const listed = new Set<number>();
    const toRead: number[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      const pid = Number(entry);
      listed.add(pid);
      if (!kthreads.has(pid)) {
        toRead.push(pid);
      }
    }
    for (const pid of kthreads) {
      if (!listed.has(pid)) {
        kthreads.delete(pid);
      }
    }
    read.listed = listed.size;
    read.skipped = listed.size - toRead.length;
    const rows = read.rows;
    await eachLimited(toRead, SCAN_CONCURRENCY, async (pid) => {
      stats.cmdlineReads += 1;
      read.cmdlineReads += 1;
      const readAt = timed ? now() : 0;
      try {
        const cmdline = cmdlineText(await reader.readFile(`/proc/${pid}/cmdline`));
        if (cmdline) {
          rows.push({ pid, cmdline });
        } else {
          // kernel threads expose an empty cmdline; nothing attaches from there
          kthreads.add(pid);
        }
      } catch {
        // pid exited mid-scan or is unreadable: skip silently by design
      } finally {
        if (timed) {
          const tookMs = now() - readAt;
          read.slowestMs = Math.max(read.slowestMs ?? 0, tookMs);
          if (tookMs >= 1000) {
            read.over1s = (read.over1s ?? 0) + 1;
          }
        }
      }
    });
    read.readMs = now() - readStart;
    return read;
  };

  const tableFor = async (
    fresh: boolean,
    timed: boolean,
  ): Promise<{ source: "own" | "inflight" | "table" | "fresh"; at: number; read: TableRead }> => {
    if (!fresh && table && now() - table.at < ttlMs) {
      stats.shared += 1;
      return { source: "table", at: table.at, read: table };
    }
    if (!fresh && inFlight) {
      stats.shared += 1;
      const joined = inFlight;
      return { source: "inflight", at: joined.at, read: await joined.run };
    }
    const at = now();
    const run = readTable(timed);
    const mine = { at, run };
    if (!fresh) {
      inFlight = mine;
    }
    try {
      const read = await run;
      if (!table || at >= table.at) {
        table = { at, ...read };
      }
      return { source: fresh ? "fresh" : "own", at, read };
    } finally {
      if (inFlight === mine) {
        inFlight = null;
      }
    }
  };

  return {
    stats: () => ({ ...stats }),
    scan: async (needles, scanOpts) => {
      const trace = scanOpts?.trace;
      if (platform !== "linux" || needles.length === 0) {
        if (trace) {
          trace.source = "skip";
          trace.doneAt = now();
        }
        return [];
      }
      const waitStart = trace ? now() : 0;
      const got = await tableFor(scanOpts?.fresh === true, trace !== undefined);
      const matches = got.read.rows.filter((row) =>
        needles.some((needle) => row.cmdline.includes(needle)),
      );
      if (trace) {
        const t = now();
        trace.source = got.source;
        trace.waitMs = t - waitStart;
        trace.tableAgeMs = t - got.at;
        trace.readMs = got.read.readMs;
        trace.listed = got.read.listed;
        trace.skipped = got.read.skipped;
        trace.cmdlineReads = got.read.cmdlineReads;
        trace.slowestMs = got.read.slowestMs;
        trace.over1s = got.read.over1s;
        trace.matches = matches.length;
        trace.detailMs = 0;
        trace.doneAt = t;
      }
      if (matches.length === 0) {
        return [];
      }
      const detailStart = trace ? now() : 0;
      let bootTimeMs: number | undefined;
      try {
        bootTimeMs = parseBootTimeMs(await reader.readFile("/proc/stat"));
      } catch {
        bootTimeMs = undefined;
      }
      const probes: ProcessProbe[] = [];
      await eachLimited(matches, SCAN_CONCURRENCY, async ({ pid, cmdline }) => {
        stats.detailReads += 1;
        let startedAt: number | undefined;
        if (bootTimeMs !== undefined) {
          try {
            const startTicks = Number(
              statFieldsOf(await reader.readFile(`/proc/${pid}/stat`))?.[19],
            );
            if (Number.isFinite(startTicks)) {
              startedAt = bootTimeMs + (startTicks / CLOCK_TICKS_PER_SECOND) * 1000;
            }
          } catch {
            // exited since the table was read: startedAt stays unknown
          }
        }
        let unit: string | undefined;
        try {
          unit = (await reader.readFile(`/proc/${pid}/cgroup`)).trim().split("/").pop();
        } catch {
          // no cgroup file: the row just keeps its generic label
        }
        probes.push({ pid, cmdline, startedAt, unit });
      });
      if (trace) {
        trace.doneAt = now();
        trace.detailMs = trace.doneAt - detailStart;
      }
      return probes.toSorted((a, b) => a.pid - b.pid);
    },
  };
}

function parseBootTimeMs(procStat: string): number | undefined {
  for (const line of procStat.split("\n")) {
    if (line.startsWith("btime ")) {
      const seconds = Number(line.slice("btime ".length).trim());
      return Number.isFinite(seconds) ? seconds * 1000 : undefined;
    }
  }
  return undefined;
}

function statFieldsOf(raw: string): string[] | undefined {
  const close = raw.lastIndexOf(")");
  if (close < 0) {
    return undefined;
  }
  return raw
    .slice(close + 1)
    .trim()
    .split(/\s+/);
}

/** The gateway's one scanner: its kernel-thread memory and shared table live as long as the process. */
export const sessionProcessScanner: ProcessScanner = createProcessScanner();

function collectAncestorPids(): Set<number> {
  // Signalling our own ancestry (shell, terminal, service manager) would tear
  // down the caller itself, so those pids are filtered out entirely.
  const ancestors = new Set<number>();
  let pid = process.pid;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK; depth += 1) {
    const ppid = Number(statFieldsAfterComm(pid)?.[1]);
    if (!Number.isFinite(ppid) || ppid <= 0 || ancestors.has(ppid)) {
      break;
    }
    ancestors.add(ppid);
    pid = ppid;
  }
  return ancestors;
}

// FORK 2026-10-02: a process that only MENTIONS the chat key can live in its own systemd service (a
// review page that wakes this chat on Send, a wake-on-finish watcher). Two Stop clicks meant for a
// stuck turn also killed a trip page, because its row read "attached process". Name the service
// so a Stop is a choice; what Stop does is unchanged. Our own worker units and the gateway keep the
// generic label.
function serviceName(unit: string | undefined): string | undefined {
  if (!unit || !unit.endsWith(".service")) {
    return undefined;
  }
  const name = unit.slice(0, -".service".length);
  if (name.startsWith("tinkerclaw-worker-") || name === "openclaw-gateway") {
    return undefined;
  }
  return name;
}

export function listSessionAttachments(params: {
  sessionId?: string;
  sessionKey?: string;
  now?: number;
  readProcesses?: () => ProcessProbe[];
}): SessionAttachment[] {
  const now = params.now ?? Date.now();
  const needles = attachmentNeedles(params);
  let probes: ProcessProbe[] = [];
  if (needles.length > 0) {
    try {
      probes = (params.readProcesses ?? readLinuxProcesses)();
    } catch {
      probes = [];
    }
  }
  return [...runAttachments(params, now), ...processAttachments(probes, needles, now)].slice(
    0,
    MAX_ATTACHMENTS,
  );
}

/**
 * FORK 2026-12-08 (offload v2, lane H): `listSessionAttachments` with the /proc scan off the event
 * loop (createProcessScanner above). Same rows, same order, same safety filter. `fresh` skips the
 * scanner's shared table: a Stop passes it.
 */
export async function listSessionAttachmentsAsync(params: {
  sessionId?: string;
  sessionKey?: string;
  now?: number;
  fresh?: boolean;
  scanner?: ProcessScanner;
  /** Filled with the scan's phase counts and times (FORK 2026-12-28); never contents or ids. */
  trace?: ScanTrace;
}): Promise<SessionAttachment[]> {
  const now = params.now ?? Date.now();
  const needles = attachmentNeedles(params);
  let probes: ProcessProbe[] = [];
  if (needles.length > 0) {
    try {
      probes = await (params.scanner ?? sessionProcessScanner).scan(needles, {
        fresh: params.fresh,
        trace: params.trace,
      });
    } catch {
      probes = [];
    }
  }
  return [...runAttachments(params, now), ...processAttachments(probes, needles, now)].slice(
    0,
    MAX_ATTACHMENTS,
  );
}

function attachmentNeedles(params: { sessionId?: string; sessionKey?: string }): string[] {
  return [params.sessionId, params.sessionKey].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function runAttachments(
  params: { sessionId?: string; sessionKey?: string },
  now: number,
): SessionAttachment[] {
  const runs: SessionAttachment[] = [];

  // Deliberately NOT getDiagnosticSessionState(): a lookup there CREATES an
  // entry as a side effect, and discovery must never mutate what it observes.
  for (const [key, state] of diagnosticSessionStates.entries()) {
    const matchesKey =
      params.sessionKey !== undefined &&
      (key === params.sessionKey || state.sessionKey === params.sessionKey);
    const matchesId = params.sessionId !== undefined && state.sessionId === params.sessionId;
    if (!matchesKey && !matchesId) {
      continue;
    }
    const sessionKey = state.sessionKey ?? key;
    if (state.state === "processing") {
      runs.push({
        id: `run:${sessionKey}`,
        kind: "run",
        label: "turn running",
        startedAt: state.lastActivity,
        ageMs: Math.max(0, now - state.lastActivity),
        stoppable: true,
      });
    }
    // FORK 2026-08-28: two redundant mechanisms tracked a queued prompt, and a prompt showed as
    // queued right after sending while it was the one being processed.
    //
    // There WAS a `state.queueDepth > 0` row here, emitting kind "queued". It is gone, on
    // purpose. ONE FACT, ONE OWNER: the browser already draws the deferred prompt it is
    // holding, from state only it can be sure of. `queueDepth` is a TRANSPORT fact about a
    // server-side backlog — a different thing that happened to render as the same sentence.
    // Two producers painting into one strip meant a single prompt was described twice, and the
    // user read the second description as a claim about the prompt they had just sent. See the
    // 2026-08-23 note in src/logging/diagnostic.ts, where "turn running" and "1 prompt queued"
    // were shown side by side. The counter fix landed there narrowed the window; it could not
    // make one prompt stop being two rows.
    //
    // Side benefit: this retires the row's "Clear" button, which delegated to a session-wide
    // `chat.abort`. "Clear" is offered precisely because clearing a not-yet-started prompt
    // destroys nothing — but the abort it ran would have killed the IN-FLIGHT turn.
    //
    // The strip now emits only what ONLY it can know: the run row and the process rows.
  }
  return runs;
}

function processAttachments(
  probes: readonly ProcessProbe[],
  needles: readonly string[],
  now: number,
): SessionAttachment[] {
  const processes: SessionAttachment[] = [];
  if (needles.length > 0) {
    const ancestors = probes.length > 0 ? collectAncestorPids() : new Set<number>();
    for (const probe of probes) {
      if (!needles.some((needle) => probe.cmdline.includes(needle))) {
        continue;
      }
      // SAFETY: never emit (let alone mark stoppable) ourselves, init, our own
      // ancestry, or the gateway; signalling any of them takes the system down.
      if (probe.pid === process.pid || probe.pid === 1 || ancestors.has(probe.pid)) {
        continue;
      }
      if (probe.cmdline.includes("gateway --port")) {
        continue;
      }
      processes.push({
        id: `process:${probe.pid}`,
        kind: "process",
        label: serviceName(probe.unit)
          ? `service ${serviceName(probe.unit)}`
          : probe.cmdline.includes("openclaw")
            ? "cli agent"
            : "attached process",
        detail: probe.cmdline.slice(0, DETAIL_MAX_CHARS),
        startedAt: probe.startedAt,
        ageMs: probe.startedAt !== undefined ? Math.max(0, now - probe.startedAt) : 0,
        pid: probe.pid,
        stoppable: true,
      });
    }
    processes.sort((a, b) => (a.startedAt ?? now) - (b.startedAt ?? now));
  }
  return processes;
}
