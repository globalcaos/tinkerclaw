// extensions/prefrontal/exploration-gate.ts
// FORK: Exploration gate — blocks mutating tools until read-only tools have run.
// Forces agents to explore the codebase before writing code.

const READ_ONLY_TOOLS = new Set([
  // PascalCase (Claude Code / external tools)
  "Read",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "TaskGet",
  "TaskList",
  // lowercase (OpenClaw native tools)
  "read",
  "grep",
  "glob",
  "web_search",
  "web_fetch",
  "memory_search",
  "recall",
  "wiki_search",
  "wiki_get",
  "sessions_history",
  "session_status",
  "sessions_list",
  "cron",
]);
const MUTATING_TOOLS = new Set([
  // PascalCase (Claude Code / external tools)
  "Edit",
  "Write",
  "Bash",
  "NotebookEdit",
  "TaskCreate",
  "TaskUpdate",
  // lowercase (OpenClaw native tools)
  "edit",
  "write",
  "exec",
  "apply_patch",
  "sessions_send",
]);

/** Shell tools whose `command` is looked at: every other tool is judged by its name alone. */
const SHELL_TOOLS = new Set(["exec", "Bash"]);

/** The start of a quoted path, up to its closing quote: one word in which the shell runs nothing. */
const SINGLE_QUOTED = String.raw`'(?:[^'\n]|'\\'')*`;
const DOUBLE_QUOTED = String.raw`"[^"$\x60\\\n]*`;

/**
 * One read of the area's ticket tool, and nothing chained to it: the arguments allow only word characters and
 * `. : / = , -`, split by spaces or tabs, so `;`, `&`, `|`, `>`, `$( )`, quotes and newlines never match (`\s` would
 * take a newline, and a newline starts a second shell command). 2026-12-20: a mega-chat wake turn
 * opened with `openclaw-ticket.mjs read <key> 1`; the gate refused it, the model read 12 lines of the tool's source
 * only to pass, and the two extra rounds cost 11 of the turn's 16 minutes. `sweep` moves only the caller's own
 * sweep mark; `send`, `delegate`, `open`, `need add|drop`, `card step|say` and `wake` stay gated. `card stuck` only prints
 * (2026-12-21: it is the first command every stuck sweep asks for); with `--send` it writes to a root and stays gated.
 *
 * Three harmless wrappers are allowed around it, because the refused calls carry them: one `cd <folder> &&` before
 * it, `2>&1` or `2>/dev/null` after it, and one `| head` or `| tail` with a count. The folder and the tool's own path
 * may be quoted (a folder with a space). Without them the pattern matched 8
 * of the 11 ticket reads refused from 12-18 to 12-20, and missed the two newest.
 */
const TICKET_READ_COMMAND = new RegExp(
  [
    String.raw`^(?:cd[ \t]+(?:[\w./~-]+|${SINGLE_QUOTED}'|${DOUBLE_QUOTED}")[ \t]*&&[ \t]*)?`,
    // Without quotes: every character that `nodeCommand` of the mega-chat plugin leaves unquoted.
    String.raw`node[ \t]+(?:(?:[\w@%+=:,./~-]*\/)?openclaw-ticket\.mjs`,
    String.raw`|${SINGLE_QUOTED}\/openclaw-ticket\.mjs'|${DOUBLE_QUOTED}\/openclaw-ticket\.mjs")[ \t]+`,
    String.raw`(?:read|list|sweep|need[ \t]+list|report[ \t]+list|card[ \t]+(?:list|show|stuck(?!.*--send)))`,
    String.raw`(?:[ \t]+[\w.:/=,-]+)*`,
    String.raw`(?:[ \t]+2>(?:&1|\/dev\/null))?`,
    String.raw`(?:[ \t]*\|[ \t]*(?:head|tail)(?:[ \t]+-(?:[nc][ \t]*)?\d+)?)?$`,
  ].join(""),
);

function isTicketRead(toolName: string, params: unknown): boolean {
  if (!SHELL_TOOLS.has(toolName) || !params || typeof params !== "object") {
    return false;
  }
  const command = (params as { command?: unknown }).command;
  return typeof command === "string" && TICKET_READ_COMMAND.test(command.trim());
}

/**
 * A shell call that only looks at the machine, or speaks the spoken line, is not an edit: it passes without
 * counting as exploration. 2026-12-20: in a test chat on the Spark's Qwen4, 8 of 10 chat questions ("how full
 * is the disk", "when did the gateway start") opened with `df`, `systemctl show` or the `jarvis` voice line;
 * the gate refused each one, and the model read an unrelated workspace file only to pass, one round per turn.
 * One command, no `;`, `&`, `>`, `<`, `$`, backticks or newline; pipes only into the filters below.
 */
const LOOK_COMMANDS = new Set([
  "df",
  "du",
  "free",
  "echo",
  "uptime",
  "date",
  "ls",
  "stat",
  "wc",
  "ps",
  "nvidia-smi",
  "hostname",
  "uname",
  "whoami",
  "id",
  "cat",
  "head",
  "tail",
  "grep",
  "journalctl",
  "pwd",
  "lsblk",
  "ip",
  "find",
  "systemctl",
]);
const PIPE_FILTERS = new Set(["head", "tail", "sort", "uniq", "wc", "grep", "cut", "column"]);
const SYSTEMCTL_LOOKS =
  /^(?:show|status|is-active|is-enabled|is-failed|list-units|list-timers|list-unit-files)$/;
const VOICE_LINE = /^jarvis\s+"[^"`$\\]*"$/;
/** The options with which nvidia-smi only prints; the rest set a card up or write a log file. */
const NVIDIA_LOOKS =
  /^(?:-(?:[qdLlixuh]|lms)|--(?:query|display|list-gpus|format|loop|id|xml-format|unit|help|version)[\w-]*(?:=.*)?)$/;

/** Whether a stage writes a file, runs a program or changes a setting by an option of its own. */
function stageActs([cmd, ...args]: readonly string[]): boolean {
  if (cmd === "sort") {
    // -o FILE, in a cluster (-ro) or shortened (--out) too; --compress-program runs a program.
    return args.some((a) => /^-[^-]*o|^--(?:o|co)/.test(a));
  }
  if (cmd === "uniq") {
    // uniq [option…] [input [output]]: the second operand is a file it writes. -f, -s and -w take a number.
    const operands = args.filter(
      (a, i) => (a === "-" || !a.startsWith("-")) && !/^-[a-zA-Z]*[fsw]$/.test(args[i - 1] ?? ""),
    );
    return operands.length > 1;
  }
  if (cmd === "nvidia-smi") {
    return args.some((a, i) => (a.startsWith("-") ? !NVIDIA_LOOKS.test(a) : i === 0));
  }
  return false;
}

export function isLookCommand(command: string): boolean {
  const line = command.trim();
  if (VOICE_LINE.test(line)) {
    return true;
  }
  if (!line || /[;&<>$`\n\\]/.test(line.replace(/2>\/dev\/null/g, "").replace(/2>&1/g, ""))) {
    return false;
  }
  const stages = line
    .replace(/2>\/dev\/null|2>&1/g, "")
    .split("|")
    .map((p) => p.replace(/["']/g, "").trim().split(/\s+/)); // '-o' is -o to the shell
  const [first, ...filters] = stages;
  const cmd = first?.[0] ?? "";
  if (!LOOK_COMMANDS.has(cmd) || filters.some((f) => !PIPE_FILTERS.has(f[0] ?? ""))) {
    return false;
  }
  if (stages.some(stageActs)) {
    return false;
  }
  const args = first.slice(1);
  if (
    cmd === "find" &&
    args.some((a) => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)/.test(a))
  ) {
    return false;
  }
  if (cmd === "date" && args.some((a) => /^(?:-s|--set)/.test(a))) {
    return false;
  }
  if (
    cmd === "hostname" &&
    args.some((a) => !a.startsWith("-") || /^-[^-]*[bF]|^--(?:b|fi)/.test(a))
  ) {
    return false;
  }
  if (
    cmd === "journalctl" &&
    args.some((a) => /vacuum|rotate|flush|sync|relinquish|setup-keys/.test(a))
  ) {
    return false;
  }
  if (cmd === "systemctl") {
    const verb = args.find((a) => !a.startsWith("-"));
    return !!verb && SYSTEMCTL_LOOKS.test(verb);
  }
  if (cmd === "ip" && !args.some((a) => /^(?:a|addr|address|r|route|link|-br)$/.test(a))) {
    return false;
  }
  if (cmd === "ip" && args.some((a) => /^(?:add|del|delete|set|flush|change|replace)$/.test(a))) {
    return false;
  }
  return true;
}

function isShellLook(toolName: string, params: unknown): boolean {
  if (!SHELL_TOOLS.has(toolName) || !params || typeof params !== "object") {
    return false;
  }
  const command = (params as { command?: unknown }).command;
  return typeof command === "string" && isLookCommand(command);
}

export interface ExplorationGateConfig {
  enabled: boolean;
  minReadOnlyTools: number;
  exemptTriggers: string[];
  exemptSubagents: boolean;
}

export const DEFAULT_EXPLORATION_GATE_CONFIG: ExplorationGateConfig = {
  enabled: true,
  minReadOnlyTools: 1,
  exemptTriggers: ["heartbeat", "cron"],
  exemptSubagents: true,
};

export interface ExplorationGateCheckContext {
  trigger?: string;
  isSubagent?: boolean;
  /** The chat whose turn the call belongs to: only that chat's reads count. */
  sessionKey?: string;
  /** The call's arguments: an exec that only reads the ticket tool counts as a read. */
  params?: unknown;
}

export interface ExplorationGateResult {
  blocked: boolean;
  message?: string;
}

export interface ExplorationGate {
  checkTool(toolName: string, ctx?: ExplorationGateCheckContext): ExplorationGateResult;
  recordToolCall(toolName: string, sessionKey?: string, params?: unknown): void;
  /** Takes back a recorded call that was refused after all. */
  forgetToolCall(toolName: string, sessionKey?: string, params?: unknown): void;
  resetTurn(sessionKey?: string): void;
  getTurnReadOnlyCount(sessionKey?: string): number;
}

const READ_COUNTS = Symbol.for("tinkerclaw.prefrontal.explorationReads");
/** Chats remembered at once; the one that read least recently goes first. Each costs one map entry. */
const MAX_TRACKED_SESSIONS = 512;

/**
 * Read-only calls in each chat's current turn, one map per gateway process. A single counter broke on 2026-10-30:
 * every session's `llm_input` reset it (56 resets in one hour from a pilot's orchestrator and its subagents), and
 * the gateway runs register() several times, each building a new gate. A chat's read was gone within a minute, so
 * every later exec in that turn was refused, 587 times in an hour, until the model gave up.
 */
function readCounts(): Map<string, number> {
  const g = globalThis as { [READ_COUNTS]?: Map<string, number> };
  return (g[READ_COUNTS] ??= new Map<string, number>());
}

/** Test seam: forget every chat's reads. */
export function __resetExplorationGateForTest(): void {
  readCounts().clear();
}

export function createExplorationGate(config: ExplorationGateConfig): ExplorationGate {
  const counts = readCounts();
  const keyOf = (sessionKey?: string): string => sessionKey ?? "";

  function isReadOnly(toolName: string, params?: unknown): boolean {
    return READ_ONLY_TOOLS.has(toolName) || isTicketRead(toolName, params);
  }

  function isMutating(toolName: string): boolean {
    // Only block tools explicitly listed as mutating — unknown tools pass through
    return MUTATING_TOOLS.has(toolName);
  }

  function checkTool(toolName: string, ctx?: ExplorationGateCheckContext): ExplorationGateResult {
    if (!config.enabled) {
      return { blocked: false };
    }

    // Exempt triggers (heartbeat, cron)
    if (ctx?.trigger && config.exemptTriggers.includes(ctx.trigger)) {
      return { blocked: false };
    }

    // Exempt subagents (they received context from the Overseer)
    if (ctx?.isSubagent && config.exemptSubagents) {
      return { blocked: false };
    }

    // Read-only tools always pass
    if (isReadOnly(toolName, ctx?.params)) {
      return { blocked: false };
    }

    // A shell call that only looks, or speaks the spoken line, is not an edit (2026-12-20)
    if (isShellLook(toolName, ctx?.params)) {
      return { blocked: false };
    }

    // Mutating tools blocked until exploration threshold met
    if (isMutating(toolName) && getTurnReadOnlyCount(ctx?.sessionKey) < config.minReadOnlyTools) {
      return {
        blocked: true,
        message: `Exploration required: you must use at least ${config.minReadOnlyTools} read-only tool(s) (Read, Grep, Glob) before using ${toolName}. A shell read (grep, cat, sed -n) does not count: call the Read or Grep tool itself, then retry. Explore the codebase first to understand the existing code.`,
      };
    }

    return { blocked: false };
  }

  function recordToolCall(toolName: string, sessionKey?: string, params?: unknown): void {
    if (!isReadOnly(toolName, params)) {
      return;
    }
    const key = keyOf(sessionKey);
    const n = (counts.get(key) ?? 0) + 1;
    // Re-insert so the map's order runs from least to most recently read.
    counts.delete(key);
    counts.set(key, n);
    if (counts.size > MAX_TRACKED_SESSIONS) {
      const oldest = counts.keys().next().value;
      if (oldest !== undefined) {
        counts.delete(oldest);
      }
    }
  }

  function forgetToolCall(toolName: string, sessionKey?: string, params?: unknown): void {
    const n = getTurnReadOnlyCount(sessionKey);
    if (n > 0 && isReadOnly(toolName, params)) {
      counts.set(keyOf(sessionKey), n - 1);
    }
  }

  function resetTurn(sessionKey?: string): void {
    counts.delete(keyOf(sessionKey));
  }

  function getTurnReadOnlyCount(sessionKey?: string): number {
    return counts.get(keyOf(sessionKey)) ?? 0;
  }

  return { checkTool, recordToolCall, forgetToolCall, resetTurn, getTurnReadOnlyCount };
}
