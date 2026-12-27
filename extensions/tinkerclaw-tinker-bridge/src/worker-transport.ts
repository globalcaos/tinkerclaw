/**
 * FORK 2026-09-30 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b) — the FILE transport: a claude worker
 * whose stdio outlive the gateway, so a restart can freeze it at an API-call boundary and the next
 * boot can adopt it, replay its turn and thaw it. No prompt, and nothing is asked again.
 *
 * The pipe transport (`systemd-run --pipe`) proxies the worker's stdio through a client process in
 * the GATEWAY's cgroup, so a gateway stop cuts them and the CLI dies mid-turn. Here the unit owns
 * its stdio:
 *   - stdin  is a FIFO the worker opens read-write, so it never sees EOF when the gateway goes;
 *   - stdout/stderr are files the worker appends to and the gateway tails;
 *   - `exit` holds the CLI's exit status, written by the unit's shell when claude ends;
 *   - `meta.json` holds what a new gateway needs to adopt it (session, CLI session, where the
 *     current turn's output starts).
 * All of it lives in `$XDG_RUNTIME_DIR/tinkerclaw-workers/<unit>/` (tmpfs, private to the user).
 *
 * Probed on this host 2026-09-30 (systemd 249, cgroup v2): `systemctl --user freeze/thaw` works on
 * a transient worker unit; a FIFO the unit holds read-write stays open across writers coming and
 * going, and input written while frozen is delivered on thaw.
 *
 * Switch: plugin config `transport` ("pipe" | "file"), env TINKERCLAW_BRIDGE_TRANSPORT wins; the
 * default stays "pipe" until the file transport has been verified live.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import type { ClaudeAccount } from "./claude-seats.js";
import { type CcStreamStdoutLine, parseStreamJsonLine } from "./protocol.js";
import type { WorkerOwner } from "./worker-owner.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

export type BridgeTransport = "pipe" | "file";

let transport: BridgeTransport = "pipe";

export function resolveBridgeTransport(configured: unknown): BridgeTransport {
  const env = process.env.TINKERCLAW_BRIDGE_TRANSPORT?.trim().toLowerCase();
  const raw = env || (typeof configured === "string" ? configured.trim().toLowerCase() : "");
  return raw === "file" ? "file" : "pipe";
}

export function setBridgeTransport(t: BridgeTransport): void {
  transport = t;
}

export function getBridgeTransport(): BridgeTransport {
  return transport;
}

/**
 * The unit's shell. `exec 0<>` opens the FIFO read-write (never blocks, never EOF). claude is NOT
 * exec'd: the shell outlives it to record the exit status. The TERM/INT/HUP trap is a handler, not
 * an ignore, so claude still gets the default action (an ignored signal would be inherited).
 *
 * FORK 2026-12-08 (bug-log `worker-tc-rpc-never-armed`): first it exports each secret the bridge
 * left in the worker dir (`secret.<NAME>`, 0600, writeWorkerSecretFiles) and deletes the file, so a
 * token reaches claude's environment without riding `--setenv`, where it would sit in the unit's
 * properties and in the transient unit file for the life of the worker.
 */
export const WORKER_SHELL =
  'trap "true" TERM INT HUP; ' +
  takeSecrets("$TC_WORKER_DIR") +
  'exec 0<>"$TC_WORKER_DIR/in" 1>>"$TC_WORKER_DIR/out" 2>>"$TC_WORKER_DIR/err"; ' +
  '"$@"; code=$?; printf "%s" "$code" > "$TC_WORKER_DIR/exit.tmp"; mv -f "$TC_WORKER_DIR/exit.tmp" "$TC_WORKER_DIR/exit"; exit "$code"';

/**
 * FORK 2026-12-22: the same for a worker on pipes, whose first argument is the folder. Nothing else needs a shell there, so
 * it takes the folder away and becomes claude.
 */
export const PIPE_WORKER_SHELL = `d=$1; shift; ${takeSecrets("$d")}rmdir "$d"; unset d; exec "$@"`;

/** Export each `secret.<NAME>` of a folder and delete it. */
function takeSecrets(dir: string): string {
  return `for f in "${dir}"/secret.*; do [ -f "$f" ] || continue; n=\${f##*/secret.}; v=$(cat "$f") && export "$n=$v"; rm -f "$f"; done; unset f n v; `;
}

/** Worker env variables that carry a credential: a unit gets them by file, never on a command line. */
export const WORKER_SECRET_ENV_KEYS = [
  "TC_MCP_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENCLAW_GATEWAY_TOKEN",
] as const;

const SECRET_FILE_PREFIX = "secret.";
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Move each of `keys` that `env` carries into `<dir>/secret.<NAME>` (0600, in the worker's private
 * tmpfs dir) and out of `env`. Returns the names moved. A value that cannot be written (or holds a
 * newline, which `$(cat)` would cut) stays in `env` and is named in `failed`: the worker is then not started
 * (worker.ts, FORK 2026-12-24), so it never goes on a command line instead.
 */
export function writeWorkerSecretFiles(
  dir: string,
  env: NodeJS.ProcessEnv,
  keys: readonly string[] = WORKER_SECRET_ENV_KEYS,
): { moved: string[]; failed: string[] } {
  const moved: string[] = [];
  const failed: string[] = [];
  for (const key of keys) {
    const value = env[key];
    if (typeof value !== "string" || !value || !SECRET_NAME.test(key)) {
      continue;
    }
    if (/[\r\n\0]/.test(value)) {
      failed.push(key);
      continue;
    }
    const file = path.join(dir, `${SECRET_FILE_PREFIX}${key}`);
    try {
      fs.writeFileSync(file, value, { mode: 0o600, flag: "w" });
      fs.chmodSync(file, 0o600);
      delete env[key];
      moved.push(key);
    } catch {
      // What was written before it failed must not stay: the shell would export it over the whole value.
      fs.rmSync(file, { force: true });
      failed.push(key);
    }
  }
  return { moved, failed };
}

export function workersRoot(): string {
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  return runtime
    ? path.join(runtime, "tinkerclaw-workers")
    : path.join(os.tmpdir(), `tinkerclaw-workers-${process.getuid?.() ?? "u"}`);
}

export function workerDirFor(unit: string): string {
  return path.join(workersRoot(), unit);
}

/**
 * FORK 2026-12-22: without XDG_RUNTIME_DIR the root has a known name in the shared temp folder, and whoever makes it first
 * owns it: they could swap a worker's files, or name any unit of this user in a `meta.json`. Throws when others can write
 * to the root and could have made it.
 */
export function assertPrivateRoot(root: string): void {
  const uid = process.getuid?.();
  const isPrivate = (dir: string) => {
    const stat = fs.lstatSync(dir);
    const ours = uid === undefined || (stat.uid === uid && (stat.mode & 0o022) === 0);
    return stat.isDirectory() && ours;
  };
  if (!isPrivate(path.dirname(root)) && !isPrivate(root)) {
    throw new Error(
      `the folder of the Claude workers is not private to this user: ${root}. Remove it, or set XDG_RUNTIME_DIR`,
    );
  }
}

/** A worker's own folder. Throws when it cannot be private. */
export function makeWorkerDir(unit: string): string {
  const root = workersRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  assertPrivateRoot(root);
  const dir = workerDirFor(unit);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ── meta ─────────────────────────────────────────────────────────────────────────────────────────

export type WorkerTurnMeta = {
  /** Byte offset in `out` where this turn's output begins: the replay starts here. */
  startOffset: number;
  startedAt: number;
};

/** A turn the CLI started on its own: the id its wake carries, and where its output starts in `out`. */
export type WorkerOwnTurnMeta = { id: string; startOffset: number; startedAt: number };

export type WorkerMeta = {
  version: 1;
  unit: string;
  /** The pool key (`tinker-sp-…`). */
  sessionKey: string;
  openclawSessionKey?: string;
  openclawSessionId?: string;
  /** FORK 2026-12-22: the conversation the gateway itself put in its place (worker-pool.ts conversationGoesOn). */
  nextConversation?: string;
  cliSessionId?: string;
  model?: string;
  thinkLevel?: string;
  /** FORK 2026-12-22: the process that drives it now; absent when an older version started it. */
  owner?: WorkerOwner;
  /** FORK 2026-12-22 (bug id stop-lost-at-restart): its gateway has told it to end. No other one goes on with it. */
  toldToGo?: true;
  /** The Claude account the process was started on (FORK 2026-12-22); absent when an older version started it. */
  claudeAccount?: ClaudeAccount;
  /** FORK 2026-12-22: the gateway endpoint it was given for its tools (servedEndpointId); absent: none, or not known. */
  toolsEndpoint?: string;
  cwd: string;
  systemPromptFile?: string | null;
  createdAt: number;
  /** FORK 2026-12-22: the model it runs takes a think level while it runs. `model` is the one asked for, not always that one. */
  adaptiveEffort?: boolean;
  /** FORK 2026-12-22: turns the CLI started on its own that no run has taken yet, oldest first. */
  ownTurns?: WorkerOwnTurnMeta[];
  /** FORK 2026-12-22: where the last turn ended in `out`. An adopted worker is read from here on. */
  idleFrom?: number;
  /** FORK 2026-12-22: the CLI's live background jobs: id, description, first seen. */
  backgroundTasks?: [string, { description: string; startedAt: number }][];
  /** The turn in flight, or null between turns. */
  turn: WorkerTurnMeta | null;
  /** Set while a restart holds the unit frozen. */
  frozenAt?: number | null;
};

export function readWorkerMeta(dir: string): WorkerMeta | null {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as WorkerMeta;
    return meta?.version === 1 &&
      typeof meta.unit === "string" &&
      typeof meta.sessionKey === "string"
      ? meta
      : null;
  } catch {
    return null;
  }
}

export function writeWorkerMeta(dir: string, meta: WorkerMeta): void {
  try {
    const tmp = path.join(dir, "meta.json.tmp");
    fs.writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, "meta.json"));
  } catch {
    // a missing meta only costs the reattach: the next boot then treats the unit as a stray
  }
}

/** Make the worker's dir, FIFO and empty output files. Throws when the FIFO cannot be made. */
export function prepareWorkerDir(unit: string): string {
  const dir = makeWorkerDir(unit);
  const fifo = path.join(dir, "in");
  const made = spawnSync("mkfifo", ["-m", "600", fifo], { stdio: "ignore" });
  if (made.status !== 0 || !fs.statSync(fifo).isFIFO()) {
    throw new Error(`could not create the worker stdin FIFO at ${fifo}`);
  }
  fs.writeFileSync(path.join(dir, "out"), "", { flag: "a", mode: 0o600 });
  fs.writeFileSync(path.join(dir, "err"), "", { flag: "a", mode: 0o600 });
  return dir;
}

export function removeWorkerDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // tmpfs: gone at logout anyway
  }
}

/** A shell exit status as (code, signal): 128+n is "killed by signal n". */
export function exitStatusToCodeSignal(status: number | null): {
  code: number | null;
  signal: NodeJS.Signals | null;
} {
  if (status === null || !Number.isFinite(status)) {
    return { code: null, signal: null };
  }
  if (status > 128) {
    const n = status - 128;
    const name = Object.entries(os.constants.signals).find(([, v]) => v === n)?.[0];
    if (name) {
      return { code: null, signal: name as NodeJS.Signals };
    }
  }
  return { code: status, signal: null };
}

// ── units ────────────────────────────────────────────────────────────────────────────────────────

export type UnitCommand = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

export const systemctlUser: UnitCommand = (args) =>
  new Promise((resolve) => {
    try {
      execFile("systemctl", ["--user", ...args], { timeout: 15_000 }, (err, stdout) =>
        resolve({ ok: !err, stdout: String(stdout ?? "") }),
      );
    } catch {
      // Node throws at once when the child cannot be started (no memory for it): that is no answer either.
      resolve({ ok: false, stdout: "" });
    }
  });

/**
 * End claude in the unit of a worker on pipes. FORK 2026-12-23 (bug-log `stop-does-not-reach-claude`): the gateway's child is
 * `systemd-run` there, which passes no signal on. Told to go, it went alone, and claude did the rest of its turn, with every
 * tool of it, unseen. So the unit gets the signal, and the client ends with it. `atOnce` (the gateway goes): it is not waited for.
 */
export async function signalPipeUnit(
  unit: string,
  client: { kill(signal: NodeJS.Signals): unknown; once(event: "exit", then: () => void): unknown },
  signal: NodeJS.Signals,
  opts: { atOnce?: boolean; run?: UnitCommand } = {},
): Promise<void> {
  const run = opts.run ?? systemctlUser;
  const tell = () => run(["kill", `--signal=${signal}`, unit]);
  const told = tell();
  if (!opts.atOnce && (await told).ok) {
    return;
  }
  // No such unit yet, or no answer: the client goes by itself, and a unit that systemd has started for it meanwhile goes after it.
  client.once("exit", () => void tell());
  try {
    client.kill(signal);
  } catch {
    /* it has gone */
  }
}

// ── the kernel's freezer ─────────────────────────────────────────────────────────────────────────
//
// FORK 2026-10-18 (TINKER_UI_DESIGN_BIBLE/bug-log.md `freeze-stuck-freezing`). systemd learns that a
// freeze or a thaw has finished through an inotify watch on the unit's `cgroup.events`. With the
// user's inotify budget spent it cannot add that watch ("Failed to add control inotify watch
// descriptor"): the kernel freezes the unit, systemd keeps `FreezerState=freezing` for good, and
// systemd 249 refuses every later freeze or thaw of it as still in progress (`unit_freezer_action`
// → -EALREADY). Live 2026-10-18: a chat's turn frozen by a restart drain was adopted, its thaw was
// refused in silence, and the run waited out its 600 s idle timeout. So the kernel's `cgroup.freeze`
// is the truth, systemd is asked first, and writing the file is the fallback (a user unit's cgroup
// is delegated to the user).

/** Where cgroup v2 is mounted. Tests point it at a temp dir and never touch the host's. */
export function cgroupRoot(): string {
  return process.env.TINKERCLAW_CGROUP_ROOT?.trim() || "/sys/fs/cgroup";
}

/** What the kernel was asked: frozen (true), running (false), or null with no file to read. */
export function readCgroupFreeze(controlGroup: string | undefined): boolean | null {
  if (!controlGroup?.startsWith("/")) {
    return null;
  }
  try {
    const v = fs.readFileSync(path.join(cgroupRoot(), controlGroup, "cgroup.freeze"), "utf8");
    return v.trim() === "1" ? true : v.trim() === "0" ? false : null;
  } catch {
    return null;
  }
}

function writeCgroupFreeze(controlGroup: string, frozen: boolean): boolean {
  try {
    fs.writeFileSync(path.join(cgroupRoot(), controlGroup, "cgroup.freeze"), frozen ? "1" : "0");
  } catch {
    return false;
  }
  return readCgroupFreeze(controlGroup) === frozen;
}

async function controlGroupOf(unit: string, run: UnitCommand): Promise<string | undefined> {
  const r = await run(["show", "-p", "ControlGroup", "--value", unit]);
  const cg = r.stdout.trim();
  return r.ok && cg.startsWith("/") ? cg : undefined;
}

/**
 * Freeze a unit. True when the kernel holds it (with no cgroup file to read: when systemd said so).
 * A systemctl that timed out waiting for a confirmation systemd could not see usually left the
 * cgroup frozen: the unit IS held, and calling it "could not freeze" is what let the next gateway
 * adopt it without knowing.
 */
export async function freezeUnit(unit: string, run: UnitCommand = systemctlUser): Promise<boolean> {
  const r = await run(["freeze", unit]);
  const cg = await controlGroupOf(unit, run);
  const asked = readCgroupFreeze(cg);
  if (asked === null) {
    return r.ok;
  }
  if (asked) {
    if (!r.ok) {
      log.warn(`[freezer] systemd did not confirm the freeze of ${unit}; its cgroup is frozen`);
    }
    return true;
  }
  const ok = writeCgroupFreeze(cg as string, true);
  log.warn(
    `[freezer] systemd ${r.ok ? "reported" : "refused"} the freeze of ${unit} but its cgroup was not frozen; wrote cgroup.freeze=1: ${ok ? "frozen" : "FAILED"}`,
  );
  return ok;
}

/** Thaw a unit. True when the kernel no longer holds it (no cgroup file: when systemd said so). */
export async function thawUnit(unit: string, run: UnitCommand = systemctlUser): Promise<boolean> {
  const r = await run(["thaw", unit]);
  const cg = await controlGroupOf(unit, run);
  const asked = readCgroupFreeze(cg);
  if (asked === null) {
    return r.ok;
  }
  if (!asked) {
    return true;
  }
  const ok = writeCgroupFreeze(cg as string, false);
  log.warn(
    `[freezer] systemd ${r.ok ? "reported" : "refused"} the thaw of ${unit} but its cgroup was still frozen; wrote cgroup.freeze=0: ${ok ? "thawed" : "FAILED"}`,
  );
  return ok;
}

/** `stopping`: on its way out but still there, so neither usable nor gone (FORK 2026-12-22). */
export type UnitState = { active: boolean; frozen: boolean; stopping?: true };

/**
 * The state of one unit, or null when systemctl could not tell: the call failed or timed out, or its
 * answer names no ActiveState. FORK 2026-12-22: null is "unknown", never "gone"; an empty answer
 * used to read as inactive, and the adoption scan then deleted a live worker's files.
 */
export async function readUnitState(
  unit: string,
  run: UnitCommand = systemctlUser,
): Promise<UnitState | null> {
  const r = await run([
    "show",
    "-p",
    "ActiveState",
    "-p",
    "FreezerState",
    "-p",
    "ControlGroup",
    unit,
  ]);
  return r.ok && /^ActiveState=\S/m.test(r.stdout) ? parseUnitState(r.stdout) : null;
}

/**
 * The state of several units from ONE `systemctl show`, which prints one block per unit in the
 * order given, blocks separated by a blank line. Null when the call failed or the blocks do not
 * line up: an unknown answer, never a "gone" one.
 *
 * Why one call: every spawn forks the gateway, and a fork copies its page tables, so the cost grows
 * with the gateway's memory. One call per worker (18 workers, every 10 s, gateway at 10.8 GB) took
 * 27% of the main thread in a CPU profile on 2026-10-09.
 */
export async function readUnitStates(
  units: string[],
  run: UnitCommand = systemctlUser,
): Promise<Map<string, UnitState> | null> {
  if (units.length === 0) {
    return new Map();
  }
  const r = await run([
    "show",
    "-p",
    "ActiveState",
    "-p",
    "FreezerState",
    "-p",
    "ControlGroup",
    ...units,
  ]);
  if (!r.ok) {
    return null;
  }
  const blocks = r.stdout.trim().split(/\n\s*\n/);
  if (blocks.length !== units.length) {
    return null;
  }
  return new Map(units.map((unit, i) => [unit, parseUnitState(blocks[i])]));
}

function parseUnitState(stdout: string): UnitState {
  const props = Object.fromEntries(
    stdout
      .split("\n")
      .map((l) => l.split("="))
      .filter((kv) => kv.length === 2),
  ) as Record<string, string>;
  const activeState = props.ActiveState ?? "";
  // The kernel's word first: FreezerState stops updating when systemd cannot watch the cgroup.
  const asked = readCgroupFreeze(props.ControlGroup);
  return {
    active: activeState === "active" || activeState === "activating" || activeState === "reloading",
    ...(activeState === "deactivating" ? { stopping: true as const } : {}),
    frozen: asked ?? (props.FreezerState === "frozen" || props.FreezerState === "freezing"),
  };
}

// ── tails ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Follow an append-only file from a byte offset. Reads are synchronous: the files are on tmpfs,
 * and a synchronous read can never race a second reader of the same offset.
 */
export class FileTail {
  private fd: number | null = null;
  private watcher: fs.FSWatcher | null = null;
  private readonly buf = Buffer.allocUnsafe(64 * 1024);

  constructor(
    private readonly file: string,
    public offset: number,
    private readonly sink: (chunk: Buffer) => void,
  ) {}

  start(): void {
    if (this.fd !== null) {
      return;
    }
    this.fd = fs.openSync(this.file, "r");
    try {
      this.watcher = fs.watch(this.file, () => this.pump());
      this.watcher.on("error", () => undefined);
    } catch {
      // the channel's poll still pumps
    }
    this.pump();
  }

  get started(): boolean {
    return this.fd !== null;
  }

  /** Read everything written so far. */
  pump(): void {
    if (this.fd === null) {
      return;
    }
    for (;;) {
      let n = 0;
      try {
        n = fs.readSync(this.fd, this.buf, 0, this.buf.length, this.offset);
      } catch {
        return;
      }
      if (n <= 0) {
        return;
      }
      this.offset += n;
      this.sink(Buffer.from(this.buf.subarray(0, n)));
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // already closed
      }
      this.fd = null;
    }
  }
}

// ── stdin ────────────────────────────────────────────────────────────────────────────────────────

const STDIN_RETRY_MS = 20;

/**
 * The worker's FIFO, written without ever blocking the gateway. FORK 2026-12-22: a pipe holds 64 KiB, so the end of a
 * long prompt waits here while the worker is busy, frozen or still starting. A net.Socket dropped it when the gateway
 * let go of the worker, whose CLI then had half a JSON line. What waits is also in the worker's folder (keepRest), and
 * the next gateway sends it before anything else.
 */
class FifoStdin extends EventEmitter {
  private readonly fd: number;
  private readonly restFile: string;
  private rest: Buffer;
  /** The `rest` that `in.rest` holds; null when there is no such file. */
  private onDisk: Buffer | null;
  private keepFailed = false;
  private retry: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(dir: string) {
    super();
    this.restFile = path.join(dir, "in.rest");
    this.onDisk = fs.existsSync(this.restFile) ? fs.readFileSync(this.restFile) : null;
    this.rest = this.onDisk ?? Buffer.alloc(0);
    // O_RDWR: never blocks on a FIFO and never sees EPIPE; the unit's exit is watched instead.
    this.fd = fs.openSync(path.join(dir, "in"), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    this.flush();
  }

  write(text: string): void {
    if (this.closed) {
      throw new Error("the worker's stdin is closed");
    }
    this.rest = Buffer.concat([this.rest, Buffer.from(text)]);
    this.flush();
  }

  /** Give the kernel what it takes now, and try again until it has everything. */
  private flush(): void {
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    while (!this.closed && this.rest.length > 0) {
      let taken: number;
      try {
        taken = fs.writeSync(this.fd, this.rest);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EAGAIN") {
          this.keepRest(); // now, not only in detach(): a gateway that is killed never gets there
          this.retry = setTimeout(() => this.flush(), STDIN_RETRY_MS);
          this.retry.unref?.();
        } else {
          this.rest = Buffer.alloc(0);
          process.nextTick(() => this.emit("error", err)); // as a stream does: never out of write()
        }
        return;
      }
      this.rest = this.rest.subarray(taken);
      if (this.onDisk) {
        this.onDisk = null; // the worker has a part of it now: sent again, it would be twice there
        fs.rmSync(this.restFile, { force: true });
      }
    }
  }

  /** What the worker has not taken yet, on disk for the next gateway. */
  private keepRest(): void {
    if (this.rest === this.onDisk) {
      return;
    }
    try {
      fs.writeFileSync(`${this.restFile}.tmp`, this.rest, { mode: 0o600 });
      fs.renameSync(`${this.restFile}.tmp`, this.restFile);
      this.onDisk = this.rest;
      this.keepFailed = false;
    } catch (err) {
      if (!this.keepFailed) {
        this.keepFailed = true; // said once: it is tried again with every flush
        log.warn(
          `[transport] ${this.rest.length} bytes the worker has not read are lost at a restart: ${this.restFile}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    fs.closeSync(this.fd);
  }
}

// ── the channel ──────────────────────────────────────────────────────────────────────────────────

const POLL_MS = 250;
const UNIT_CHECK_MS = 10_000;

/**
 * The file transport, shaped like the ChildProcess the pipe transport hands the worker: `stdin`,
 * `stdout`, `stderr`, `kill()`, and an `exit` event. The worker's line handling is the same for both.
 */
export class FileChannel extends EventEmitter {
  readonly stdin: FifoStdin;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid: number | undefined = undefined;
  private readonly outTail: FileTail;
  private readonly errTail: FileTail;
  private poll: NodeJS.Timeout | null = null;
  private inactiveChecks = 0;
  private finished = false;
  private detached = false;
  frozen = false;
  /** Set once the worker has ended; settles when its `exit` has been reported (FORK 2026-12-22). */
  ending: Promise<void> | null = null;
  /**
   * FORK 2026-12-22: the worker has ended and the answer of its turn is in its files, which no run has read. The exit, which
   * takes the files away, waits for that run or for a kill.
   */
  private heldExit: { status: number | null } | null = null;
  /** FORK 2026-12-22 (bug id failed-stop-not-repeated): a signal systemd did not take; the unit check sends it again. */
  private refused: NodeJS.Signals | null = null;
  /** The last freeze asked for. Whoever thaws waits for it first, or it comes after the thaw (FORK 2026-12-22). */
  freezing: Promise<unknown> | null = null;

  private constructor(
    readonly unit: string,
    readonly dir: string,
    stdoutFrom: number | null,
    stderrFrom: number,
    private readonly run: UnitCommand,
    /** Where the output of a turn starts that waits for its run; null when none does. */
    private untakenFrom: number | null = null,
  ) {
    super();
    this.stdin = new FifoStdin(dir);
    this.outTail = new FileTail(path.join(dir, "out"), stdoutFrom ?? 0, (b) =>
      this.stdout.write(b),
    );
    this.errTail = new FileTail(path.join(dir, "err"), stderrFrom, (b) => this.stderr.write(b));
    this.errTail.start();
    if (stdoutFrom !== null) {
      this.outTail.start();
    }
    this.poll = setInterval(() => this.tick(), POLL_MS);
    this.poll.unref?.();
    FileChannel.watched.add(this);
    if (!FileChannel.unitTimer) {
      FileChannel.unitTimer = setInterval(() => void FileChannel.checkUnits(), UNIT_CHECK_MS);
      FileChannel.unitTimer.unref?.();
    }
  }

  // One unit check for every attached channel, not one per channel: see readUnitStates.
  private static readonly watched = new Set<FileChannel>();
  private static unitTimer: NodeJS.Timeout | null = null;
  private static checking = false;

  /** One round of unit checks (the shared timer's job; tests call it directly). */
  static async checkUnits(): Promise<void> {
    // A round still waiting on a slow systemctl is not stacked under the next one.
    if (FileChannel.checking) {
      return;
    }
    FileChannel.checking = true;
    try {
      const byRun = new Map<UnitCommand, FileChannel[]>();
      for (const ch of FileChannel.watched) {
        byRun.set(ch.run, [...(byRun.get(ch.run) ?? []), ch]);
      }
      for (const [run, chans] of byRun) {
        const states = await readUnitStates(
          chans.map((ch) => ch.unit),
          run,
        );
        for (const ch of chans) {
          const state = states?.get(ch.unit);
          if (state) {
            ch.applyUnitState(state);
          }
        }
      }
    } finally {
      FileChannel.checking = false;
    }
  }

  /** Start a unit on the file transport and attach to it. `argv` is systemd-run's argv. */
  static async spawn(params: {
    unit: string;
    dir: string;
    argv: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    run?: UnitCommand;
  }): Promise<FileChannel> {
    await new Promise<void>((resolve, reject) => {
      let stderr = "";
      const child = spawn("systemd-run", params.argv, {
        cwd: params.cwd,
        env: params.env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c: string) => {
        stderr += c;
      });
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0
          ? resolve()
          : reject(new Error(`systemd-run exited ${code}: ${stderr.trim().slice(0, 500)}`)),
      );
    });
    // Both from their start: the unit already runs, and what it has printed so far may be its last words.
    return new FileChannel(params.unit, params.dir, 0, 0, params.run ?? systemctlUser);
  }

  /**
   * Attach to a unit an earlier gateway started. `stdoutFrom` null leaves stdout closed until
   * `startStdout` (an adopted turn is replayed only once a run is there to take it).
   */
  static attach(
    unit: string,
    dir: string,
    stdoutFrom: number | null,
    run: UnitCommand = systemctlUser,
    untakenFrom: number | null = null,
  ): FileChannel {
    const stderrFrom = fileSize(path.join(dir, "err"));
    return new FileChannel(unit, dir, stdoutFrom, stderrFrom, run, untakenFrom);
  }

  /** Current size of the output file: where a turn that starts now begins. */
  outSize(): number {
    return fileSize(path.join(this.dir, "out"));
  }

  /** Read what the worker has written up to this moment, without waiting for the poll (FORK 2026-12-22). */
  readNow(): void {
    this.outTail.pump();
  }

  /** Stream stdout from `offset` (the replay of an adopted turn). */
  startStdout(offset: number): void {
    if (this.outTail.started) {
      return;
    }
    this.untakenFrom = null;
    this.outTail.offset = offset;
    this.outTail.start();
    this.reportHeldExit();
  }

  private reportHeldExit(): boolean {
    const held = this.heldExit;
    this.heldExit = null;
    this.untakenFrom = null;
    if (held) {
      this.finish(held.status);
    }
    return held !== null;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.finished || this.detached) {
      return false;
    }
    if (this.heldExit) {
      return this.reportHeldExit();
    }
    this.untakenFrom = null; // nobody wants its answer any more, so its exit waits for no run
    void this.sendKill(signal);
    return true;
  }

  private async sendKill(signal: NodeJS.Signals): Promise<void> {
    await this.freezing;
    // FORK 2026-12-22 (bug id stop-lost-at-restart): SIGKILL is the one signal a frozen cgroup does not hold back. Thawed for a
    // softer end, the worker would go on until the signal is there, with the tool call that a Stop was meant to prevent.
    const sent = this.frozen ? "SIGKILL" : signal;
    const { ok } = await this.run(["kill", `--signal=${sent}`, this.unit]);
    this.refused = ok ? null : signal;
    if (ok && sent === "SIGKILL" && fs.existsSync(this.dir)) {
      // FORK 2026-12-23 (bug id stop-blocks-the-chat): its shell went too and writes no `exit`. The next prompt waits for that.
      noteUnitGone(this.dir);
    }
  }

  freeze(): Promise<boolean> {
    const done = (async () => {
      const ok = await freezeUnit(this.unit, this.run);
      this.frozen = this.frozen || ok;
      return ok;
    })();
    this.freezing = done.catch(() => undefined);
    return done;
  }

  async thaw(): Promise<boolean> {
    const ok = await thawUnit(this.unit, this.run);
    if (ok) {
      this.frozen = false;
    }
    return ok;
  }

  /** Let go of the unit without stopping it: the gateway is going, the worker stays for the next. */
  detach(): void {
    if (this.finished || this.detached) {
      return;
    }
    this.detached = true;
    this.stopWatching();
    this.stdin.close();
  }

  private tick(): void {
    this.outTail.pump();
    this.errTail.pump();
    if (fs.existsSync(path.join(this.dir, "exit"))) {
      this.finish(readExitStatus(this.dir));
    }
  }

  private applyUnitState(state: UnitState): void {
    if (this.finished || this.detached) {
      return;
    }
    if (this.refused && state.active) {
      log.warn(`[transport] systemd did not take the stop of ${this.unit}; asking again`);
      void this.sendKill(this.refused);
    }
    // Two misses in a row: a unit killed whole (the OOM killer, a manual stop of the unit) leaves no
    // exit file, and one miss can be a unit that is still starting. One still stopping is no miss.
    this.inactiveChecks = state.active || state.stopping ? 0 : this.inactiveChecks + 1;
    if (this.inactiveChecks >= 2) {
      this.finish(null);
    }
  }

  private finish(status: number | null): void {
    if (this.finished || this.detached || this.heldExit) {
      return;
    }
    if (this.untakenFrom !== null && readTurnOutput(this.dir, this.untakenFrom)) {
      this.heldExit = { status };
      log.info(`[transport] ${this.unit} ended; the answer it wrote waits for its run`);
      return;
    }
    this.finished = true;
    let exitReported = () => {};
    this.ending = new Promise((resolve) => {
      exitReported = resolve;
    });
    // Everything the worker wrote reaches the line reader BEFORE the exit: a `result` line in the
    // file must settle its turn, not be beaten by the exit that follows it.
    this.outTail.pump();
    this.errTail.pump();
    this.stopWatching();
    this.stdin.close();
    const { code, signal } = exitStatusToCodeSignal(status);
    let pending = 2;
    let emitted = false;
    const emitExit = () => {
      if (emitted) {
        return;
      }
      emitted = true;
      removeWorkerDir(this.dir);
      this.emit("exit", code, signal);
      exitReported();
    };
    const onEnd = () => {
      pending -= 1;
      if (pending === 0) {
        emitExit();
      }
    };
    this.stdout.once("end", onEnd);
    this.stderr.once("end", onEnd);
    this.stdout.end();
    this.stderr.end();
    // A stream nobody reads never ends; the exit must not wait for it.
    setTimeout(emitExit, 500).unref?.();
  }

  private stopWatching(): void {
    if (this.poll) {
      clearInterval(this.poll);
      this.poll = null;
    }
    FileChannel.watched.delete(this);
    if (FileChannel.watched.size === 0 && FileChannel.unitTimer) {
      clearInterval(FileChannel.unitTimer);
      FileChannel.unitTimer = null;
    }
    this.outTail.stop();
    this.errTail.stop();
  }
}

/**
 * FORK 2026-12-22: the finished turn whose output starts at `from` in the worker's `out`: its lines up to its `result`, and
 * where it ends. Null when that `result` is not there.
 */
export function readTurnOutput(
  dir: string,
  from: number,
): { lines: CcStreamStdoutLine[]; end: number } | null {
  let out: Buffer;
  try {
    out = fs.readFileSync(path.join(dir, "out"));
  } catch {
    return null;
  }
  const lines: CcStreamStdoutLine[] = [];
  let at = from;
  for (let end = out.indexOf(10, at); end >= 0; end = out.indexOf(10, at)) {
    const line = parseStreamJsonLine(out.toString("utf8", at, end));
    at = end + 1;
    if (line) {
      lines.push(line);
    }
    if (line?.type === "result") {
      return { lines, end: at };
    }
  }
  return null;
}

/** Bytes the worker in `dir` has written to stdout so far. */
export function workerOutSize(dir: string): number {
  return fileSize(path.join(dir, "out"));
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * FORK 2026-12-22 (bug id finished-answer-erased-at-exit): systemd says that the unit is gone. One killed whole wrote no `exit`,
 * and its channel would take it for running until the second unit check: a prompt sent in those 20 s was never read.
 */
export function noteUnitGone(dir: string): void {
  const file = path.join(dir, "exit");
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, "", { mode: 0o600 }); // no status: readExitStatus gives null
  }
}

function readExitStatus(dir: string): number | null {
  try {
    const n = Number.parseInt(fs.readFileSync(path.join(dir, "exit"), "utf8").trim(), 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// ── ownership (an in-process restart keeps this process's workers) ───────────────────────────────

const OWNED_KEY = Symbol.for("openclaw.bridgeOwnedUnits");

/** Units a live worker of THIS process drives; a boot scan never adopts them twice. */
export function ownedUnits(): Set<string> {
  const g = globalThis as Record<symbol, Set<string> | undefined>;
  let s = g[OWNED_KEY];
  if (!s) {
    s = new Set();
    g[OWNED_KEY] = s;
  }
  return s;
}
