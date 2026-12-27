/**
 * FORK: tinkerclaw-heavy-guard — the before_tool_call handler (offload v2, 2026-12-08).
 *
 * On a small gateway machine, a model's exec call that starts heavy work (a test suite or build, an ffmpeg re-encode,
 * a render, a docker build or run, LaTeX, Blender/Unreal) is refused with the exact command that runs it on a bigger
 * machine. The refusal is the tool result the model reads, so it is visible in the transcript and teaches the next
 * call; a silent rewrite would hide where the command ran.
 *
 * Kept out of index.ts so it can be tested without the plugin SDK. Sync file reads only: the rules file is re-read
 * when its mtime moves, the host registry at most every 5 s, and nothing is read for a command the rules' prefilter
 * misses (most calls). Any error lets the call run (the hook runner treats a throwing before_tool_call as a block).
 * The one exception is a Wenlow candidate (below): it waits for the Wenlow hook, bounded, and when an installed hook
 * cannot answer, the call is refused with a retry instead of running unchecked.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileRules, verdict, type HostState } from "./match.js";

export type HeavyGuardConfig = {
  rulesPath?: string;
  statePath?: string;
  offFile?: string;
  logPath?: string;
  tools?: string[];
  defaultCwd?: string;
  wenlowHook?: string;
};
export type HeavyGuardDeps = {
  log: (msg: string) => void;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  /** Runs the Wenlow hook; tests replace it. Default: `python3 -I <hook>`, JSON on stdin, killed at `timeoutMs`. */
  runHook?: (hook: string, input: string, opts: HookOpts) => Promise<HookRun>;
  /** Wait for a slot plus the check, per call (tests shorten it). Default HOOK_BUDGET_MS. */
  hookBudgetMs?: number;
};
export type HookOpts = { timeoutMs: number; env: NodeJS.ProcessEnv };
export type HookRun = {
  code: number | null;
  stderr: string;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
};
type ToolEvent = { toolName: string; params?: Record<string, unknown> };
type ToolCtx = { sessionKey?: string; toolName?: string };
type ToolResult = { block: true; blockReason: string } | undefined;

/** Tool names whose `command` is a shell command line. Which of them reach this hook is the runtime's affair. */
export const DEFAULT_TOOLS = ["exec", "bash", "shell", "local_shell", "exec_command"];
const STATE_TTL_MS = 5_000;
/**
 * The Wenlow guard (Claude's PreToolUse hook): refuses a Wenlow page render or sea-life test typed on the Pi and names
 * its Desk1 route. Its own first test is `page.mjs|sealife` on folder + command, and it only refuses a `node` start,
 * possibly behind a variable. A call that misses either starts no process.
 */
const WENLOW_MAYBE = /page\.mjs|sealife/;
/**
 * A `node` word (also inside `bash -lc '…'`), or a variable word followed by a script in the same simple command
 * (`"$N" tests/sealife/a.mjs`). A variable inside a path (`cat "$PWD/page.mjs"`) starts nothing. Linear in the text.
 */
const mayStartNode = (command: string) =>
  /\bnode\b/.test(command) ||
  command.split(/[;&|\n]/).some((s) => /\$\{?\w+\}?["']?\s/.test(s) && /\.m?js\b/.test(s));
/**
 * One candidate's wait for a slot plus its check. Codex's relay client answers by itself 25 s after its own start
 * (CODEX_NATIVE_HOOK_RELAY_DEADLINE_MS, extensions/codex/src/app-server/native-hook-relay.ts), so 12 s leaves it a wide
 * margin; the gateway's own bound for before_tool_call is 10 min.
 */
const HOOK_BUDGET_MS = 12_000;
const HOOK_MAX_RUNNING = 2;
const HOOK_MAX_WAITING = 6;
const HOOK_MAX_INPUT = 256 * 1024;
const HOOK_MAX_STDERR = 64 * 1024;
/**
 * All the hook reads from the environment: HOME, PATH, the locale and its off switch, plus `PWD`, which is set to the
 * call's own folder (never the gateway's). No gateway secret reaches its `$VAR`s.
 */
const HOOK_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TC_WENLOW_GUARD"];
/** The answer when an installed, enabled hook could not give one. It names no command. */
const retryText = (why: string) =>
  `REFUSED for now (${why}): the Wenlow guard could not check this command, so it did not run. Send the same call ` +
  "again in a few seconds. A Wenlow page render or sea-life test does not run on this machine: run it on Desk1 " +
  "with wenlow-run (see wenlow-run --help).";

/** `python3 -I <hook>` with no shell: the command line goes in as JSON data, the folder runs in the hook's own. */
function runPythonHook(hook: string, input: string, opts: HookOpts): Promise<HookRun> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", hook], {
      cwd: path.dirname(hook),
      env: opts.env,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const settle = (finish: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        finish();
      }
    };
    // Listeners before any pipe: a failed start queues `error` for the next tick, and on EMFILE/ENFILE Node returns
    // before the pipes exist. An `error` nobody listens to would take the gateway down.
    child.on("error", (err) => settle(() => reject(err)));
    child.on("close", (code, signal) => settle(() => resolve({ code, signal, stderr, timedOut })));
    const { stdin, stderr: errPipe } = child;
    if (!stdin || !errPipe) {
      // No pipes, no process. The queued `error` comes first and wins; this only bounds the wait if it never does.
      setImmediate(() => settle(() => reject(new Error("python3 started without its pipes"))));
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    errPipe.setEncoding("utf8");
    errPipe.on("data", (d: string) => {
      if (stderr.length < HOOK_MAX_STDERR) {
        stderr += d.slice(0, HOOK_MAX_STDERR - stderr.length);
      }
    });
    errPipe.on("error", () => {}); // a broken pipe still ends in `close`
    stdin.on("error", () => {}); // a hook that exits before reading: its exit code decides
    stdin.end(input);
  });
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** A session key or tool name as one bounded log word. */
const field = (v: unknown) =>
  typeof v === "string" && v ? v.replace(/[^\w:.@/+-]/g, "_").slice(0, 160) : "-";
const shellQuote = (s: string) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'"'"'`)}'`;
/** A command line from a string or an argv array; "" for anything else. */
const commandLine = (raw: unknown) =>
  typeof raw === "string"
    ? raw
    : Array.isArray(raw) && raw.every((x) => typeof x === "string")
      ? raw.map(shellQuote).join(" ")
      : "";

export function createHeavyGuard(cfg: HeavyGuardConfig, deps: HeavyGuardDeps) {
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const now = deps.now ?? Date.now;
  const expand = (p: string) =>
    p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
  const runtimeDir = env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;
  const rulesPath = expand(cfg.rulesPath ?? "~/.openclaw/heavy-rules.json");
  const statePath = expand(cfg.statePath ?? path.join(runtimeDir, "pi-gov", "state.json"));
  const offFile = expand(cfg.offFile ?? "~/.openclaw/heavy-guard.off");
  const logPath = expand(cfg.logPath ?? "~/.openclaw/logs/heavy-guard.log");
  const tools = new Set(cfg.tools?.length ? cfg.tools : DEFAULT_TOOLS);
  // Absolute once: the hook runs from its own folder, so a relative path must not be read again from there.
  const wenlowHook = path.resolve(
    expand(cfg.wenlowHook ?? "~/.openclaw/workspace/scripts/wenlow_guard.py"),
  );
  const runHook = deps.runHook ?? runPythonHook;
  const hookBudgetMs = deps.hookBudgetMs ?? HOOK_BUDGET_MS;
  let hooksRunning = 0;
  const waiting: Array<() => void> = [];
  let rules: { mtimeMs: number; compiled: ReturnType<typeof compileRules> } | null = null;
  let state: { at: number; value: HostState | undefined } | null = null;
  const said = new Set<string>();
  const once = (msg: string) => {
    if (!said.has(msg)) {
      said.add(msg);
      deps.log(msg);
    }
  };

  const loadRules = () => {
    let st: fs.Stats;
    try {
      st = fs.statSync(rulesPath);
    } catch {
      once(`no rules file at ${rulesPath}: every command runs`);
      return null;
    }
    if (!rules || rules.mtimeMs !== st.mtimeMs) {
      rules = {
        mtimeMs: st.mtimeMs,
        compiled: compileRules(JSON.parse(fs.readFileSync(rulesPath, "utf8"))),
      };
    }
    return rules.compiled;
  };
  const loadState = (): HostState | undefined => {
    if (state && now() - state.at < STATE_TTL_MS) return state.value;
    let value: HostState | undefined;
    try {
      value = JSON.parse(fs.readFileSync(statePath, "utf8")) as HostState;
    } catch {
      value = undefined; // no host registry here: heavy commands are reported, never refused
    }
    state = { at: now(), value };
    return value;
  };
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };

  const refusedLine = (line: string) => {
    deps.log(line);
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${new Date(now()).toISOString()} gateway ${line}\n`);
    } catch {
      /* the journal line above is enough */
    }
  };

  /** The heavy rules. Sync: most calls stop at the prefilter. */
  const heavy = (event: ToolEvent, ctx: ToolCtx | undefined, command: string, cwd?: string) => {
    const r = loadRules();
    if (!r || !r.pre.test(command)) {
      return undefined;
    }
    const v = verdict(r, command, cwd, loadState(), { home, now: now() / 1000, isDir });
    if (!v.refuse || !v.message) {
      return undefined;
    }
    refusedLine(
      `refused rule=${v.rule} tool=${event.toolName} session=${ctx?.sessionKey ?? "-"} cmd=${(v.hit ?? "").slice(0, 200)}`,
    );
    return { block: true as const, blockReason: v.message };
  };

  /** A slot for one hook, waiting at most `ms`; undefined when granted, else why not. Released by `release`. */
  const acquire = (ms: number): Promise<"busy" | "wait" | undefined> => {
    if (hooksRunning < HOOK_MAX_RUNNING) {
      hooksRunning += 1;
      return Promise.resolve(undefined);
    }
    if (waiting.length >= HOOK_MAX_WAITING) {
      return Promise.resolve("busy");
    }
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      const timer = setTimeout(() => {
        const i = waiting.indexOf(wake);
        if (i >= 0) {
          waiting.splice(i, 1);
        }
        resolve("wait");
      }, ms);
      waiting.push(wake);
    });
  };
  /** A finished hook hands its slot to the oldest waiter. */
  const release = () => {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      hooksRunning -= 1;
    }
  };

  /**
   * Asks the Wenlow hook with the stdin a Claude PreToolUse call gets; exit 2 refuses with its text, exit 0 leaves the
   * call to the heavy rules. Anything else (no slot, the time used up, a signal, another exit, an error) refuses with a
   * retry: an installed, enabled hook never lets a candidate through unchecked.
   */
  const wenlow = async (
    event: ToolEvent,
    ctx: ToolCtx | undefined,
    command: string,
    folder: string,
    heavyCommand: string,
    cwd: string | undefined,
  ): Promise<ToolResult> => {
    const tag = `tool=${field(event.toolName)} session=${field(ctx?.sessionKey)}`;
    const retry = (reason: string, why: string): ToolResult => {
      refusedLine(`wenlow-retry reason=${reason} ${tag}`);
      return { block: true, blockReason: retryText(why) };
    };
    if (command.length > HOOK_MAX_INPUT) {
      return retry("too-long", "too long to check");
    }
    const start = Date.now();
    const slot = await acquire(hookBudgetMs);
    if (slot) {
      return retry(slot, "the guard is busy");
    }
    const hookEnv: NodeJS.ProcessEnv = { HOME: home };
    for (const k of HOOK_ENV) {
      if (env[k] !== undefined) {
        hookEnv[k] = env[k];
      }
    }
    // The shell that runs the command has PWD = its folder; the hook expands `$PWD` from its own environment.
    hookEnv.PWD = folder;
    const input = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      cwd: folder,
    });
    const timeoutMs = Math.max(1, hookBudgetMs - (Date.now() - start));
    let run: HookRun | "late";
    try {
      // The slot stays taken until the process is gone; the caller is answered by the deadline even if it is not.
      const running = Promise.resolve().then(() =>
        runHook(wenlowHook, input, { timeoutMs, env: hookEnv }),
      );
      running.then(release, release);
      let late: ReturnType<typeof setTimeout> | undefined;
      run = await Promise.race([
        running,
        new Promise<"late">((resolve) => {
          late = setTimeout(() => resolve("late"), timeoutMs + 1_000);
        }),
      ]).finally(() => clearTimeout(late));
    } catch (err) {
      once(
        `wenlow hook error: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
      );
      return retry("error", "the guard failed");
    }
    if (run === "late" || run.timedOut) {
      return retry("timeout", "the guard timed out");
    }
    if (run.signal) {
      return retry("signal", "the guard was stopped");
    }
    if (run.code === 2) {
      refusedLine(`wenlow-refused ${tag}`);
      return { block: true, blockReason: run.stderr.trim() || "REFUSED by the Wenlow guard." };
    }
    if (run.code !== 0) {
      return retry(`exit-${run.code}`, "the guard failed");
    }
    try {
      return heavyCommand ? heavy(event, ctx, heavyCommand, cwd) : undefined;
    } catch (err) {
      once(`error, letting the call run: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  /** Sync for every call except a Wenlow candidate, which waits for the hook (bounded). */
  return function beforeToolCall(
    event: ToolEvent,
    ctx?: ToolCtx,
  ): ToolResult | Promise<ToolResult> {
    try {
      if (!tools.has(event.toolName)) {
        return undefined;
      }
      if (env.OPENCLAW_HEAVY_GUARD === "off" || fs.existsSync(offFile)) {
        return undefined;
      }
      const p = event.params ?? {};
      // The heavy rules read `command`, as before. The Wenlow hook also reads codex exec_command's `cmd`.
      const heavyCommand = commandLine(p.command);
      const command = heavyCommand || commandLine(p.cmd);
      if (!command) {
        return undefined;
      }
      // The heavy rules' folder, as before.
      const cwdRaw = str(p.workdir) ?? str(p.cwd) ?? str(cfg.defaultCwd);
      const cwd = cwdRaw ? expand(cwdRaw) : undefined;
      // The hook's folder, absolute and where exec runs it (bash-tools.exec.ts): an explicit `workdir` relative to `cwd`
      // or the native relay's `nativeCwd` (codex's session folder), else the gateway's own folder; no `workdir`: `cwd`,
      // then `nativeCwd`, then `defaultCwd`, then the gateway's. `nativeCwd` is never a folder for the heavy rules.
      const work = str(p.workdir);
      const relayed = str(p.cwd) ?? str(p.nativeCwd);
      const folder = work
        ? path.resolve(expand(relayed ?? "."), expand(work))
        : path.resolve(expand(relayed ?? str(cfg.defaultCwd) ?? "."));
      // host=node runs on another machine: the Pi's Wenlow rule is not its affair.
      if (
        str(p.host) !== "node" &&
        WENLOW_MAYBE.test(`${folder} ${command}`) &&
        mayStartNode(command) &&
        fs.existsSync(wenlowHook)
      ) {
        return wenlow(event, ctx, command, folder, heavyCommand, cwd);
      }
      return heavyCommand ? heavy(event, ctx, heavyCommand, cwd) : undefined;
    } catch (err) {
      once(`error, letting the call run: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
}
