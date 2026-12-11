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
 */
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
};
export type HeavyGuardDeps = {
  log: (msg: string) => void;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
};
type ToolEvent = { toolName: string; params?: Record<string, unknown> };
type ToolCtx = { sessionKey?: string; toolName?: string };
type ToolResult = { block: true; blockReason: string } | undefined;

/** Tool names whose `command` is a shell command line. Which of them reach this hook is the runtime's affair. */
export const DEFAULT_TOOLS = ["exec", "bash", "shell", "local_shell", "exec_command"];
const STATE_TTL_MS = 5_000;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const shellQuote = (s: string) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'"'"'`)}'`;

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

  return function beforeToolCall(event: ToolEvent, ctx?: ToolCtx): ToolResult {
    try {
      if (!tools.has(event.toolName)) return undefined;
      if (env.OPENCLAW_HEAVY_GUARD === "off" || fs.existsSync(offFile)) return undefined;
      const p = event.params ?? {};
      const raw = p.command;
      const command =
        typeof raw === "string"
          ? raw
          : Array.isArray(raw) && raw.every((x) => typeof x === "string")
            ? raw.map(shellQuote).join(" ")
            : "";
      if (!command) return undefined;
      const r = loadRules();
      if (!r || !r.pre.test(command)) return undefined;
      const cwd = str(p.workdir) ?? str(p.cwd) ?? str(cfg.defaultCwd);
      const v = verdict(r, command, cwd ? expand(cwd) : undefined, loadState(), {
        home,
        now: now() / 1000,
        isDir,
      });
      if (!v.refuse || !v.message) return undefined;
      const line = `refused rule=${v.rule} tool=${event.toolName} session=${ctx?.sessionKey ?? "-"} cmd=${(v.hit ?? "").slice(0, 200)}`;
      deps.log(line);
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.appendFileSync(logPath, `${new Date(now()).toISOString()} gateway ${line}\n`);
      } catch {
        /* the journal line above is enough */
      }
      return { block: true, blockReason: v.message };
    } catch (err) {
      once(`error, letting the call run: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
}
