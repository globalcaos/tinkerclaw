/**
 * FORK: tinkerclaw-tinker-bridge — constants.
 *
 * Purpose: central home for default values used across the bridge plugin —
 * binary path, cwd, disallowed-tools list, model catalog. Keeping these
 * isolated so empirical tweaks don't sprawl.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const PROVIDER_ID = "claude-code";
export const PROVIDER_LABEL = "Claude Code (OAuth)";
export const DEFAULT_BINARY = "claude";

/**
 * Working directory for each claude subprocess. The architect's own host keeps its agent in
 * `~/.openclaw/jarvis-workspace`; every other install uses OpenClaw's default agent workspace
 * (same rule as core's resolveDefaultAgentWorkspaceDir). Hard-coding the first path made every
 * claude-code turn on a fresh clone fail at spawn, which Node reports as `spawn systemd-run ENOENT`.
 */
export function resolveDefaultCwd(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: (p: string) => boolean = existsSync,
): string {
  const legacy = path.join(home, ".openclaw", "jarvis-workspace");
  if (exists(legacy)) {
    return legacy;
  }
  const profile = env.OPENCLAW_PROFILE?.trim();
  if (profile && profile.toLowerCase() !== "default") {
    return path.join(home, ".openclaw", `workspace-${profile}`);
  }
  return path.join(home, ".openclaw", "workspace");
}

export const DEFAULT_CWD = resolveDefaultCwd();
export const CREDENTIALS_PATH = path.join(homedir(), ".claude", ".credentials.json");

/**
 * NOT A CREDENTIAL. OpenClaw's `ModelProviderConfig` requires a non-empty
 * `apiKey` string, but this provider has no API key: authentication happens
 * entirely inside the `claude` CLI, which reads its own OAuth tokens from
 * CREDENTIALS_PATH above. This constant is the fixed placeholder we put in
 * that required field so the provider validates.
 *
 * It is a literal, readable, non-secret marker on purpose — deliberately NOT
 * obfuscated, encoded or generated, so anyone auditing this file can see at a
 * glance that no key material is embedded here. Named explicitly because a
 * bare string literal assigned to a field called `apiKey` reads to any secret
 * scanner (correctly) as a hardcoded credential.
 */
export const OAUTH_PLACEHOLDER_API_KEY = "claude-code-oauth";

/**
 * Tools we disable inside claude. Kept minimal on purpose: Jarvis needs
 * Bash/Read/Write/Edit/Grep/Glob to do real work (run `jarvis "<text>"` for
 * voice, read memory files, write notes, etc.). We disable only tools that
 * are actively harmful in an agent-loop context: Agent (subagent spawning
 * would fork claude processes), ExitPlanMode / AskUserQuestion / TodoWrite
 * (IDE-session-only UX), TaskCreate/TaskUpdate/... (Claude Code's own task
 * system, not our session's).
 *
 * If a specific tool misbehaves, add it here — but the default is PERMISSIVE:
 * Jarvis should have his full shell unless there's a specific reason not to.
 */
export const DEFAULT_DISALLOWED_TOOLS = [
  "Agent",
  "ExitPlanMode",
  "AskUserQuestion",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "TaskStop",
  "TaskOutput",
];

/** Permission mode passed to claude so it doesn't wait for human approval on tool calls. */
export const DEFAULT_PERMISSION_MODE = "bypassPermissions" as const;

/**
 * FORK 2026-06-11 (AMYGDALA v3.1): claude-cli settings file that registers the
 * amygdala pre-execution PreToolUse hook. The learned-intuition extension writes
 * this file when hook enforcement is on and deletes it when off — so its mere
 * PRESENCE is the enable signal. When present, tinker-bridge passes it via
 * `--settings`; the hook then synchronously DENIES destructive-execution AEGIS
 * rules INSIDE claude-cli, which works even under `bypassPermissions`. This
 * retracts the old "tinker-bridge tools can't be gated pre-execution" assumption.
 */
export const AMYGDALA_CC_HOOK_SETTINGS_PATH = path.join(
  homedir(),
  ".openclaw",
  "data",
  "amygdala",
  "cc-hook-settings.json",
);

/**
 * FORK 2026-09-29 (digital amygdala): the new tinkerclaw-amygdala plugin's own claude-cli
 * hook settings file, and the EFFECTIVE file it writes (the v3.1 entries merged with its own
 * in shadow mode; its own alone in enforce mode). The plugin writes both; the bridge only
 * stats them (amygdala-settings.ts) and passes ONE `--settings`. Absent = today's behaviour.
 */
export const AMYGDALA_JEV_HOOK_SETTINGS_PATH = path.join(
  homedir(),
  ".openclaw",
  "data",
  "amygdala-jev",
  "cc-hook-settings.json",
);
export const AMYGDALA_JEV_EFFECTIVE_SETTINGS_PATH = path.join(
  homedir(),
  ".openclaw",
  "data",
  "amygdala-jev",
  "cc-hook-settings.effective.json",
);

/**
 * FORK 2026-05-04: extra plugin directories the tinker-bridge passes to
 * claude-cli via `--plugin-dir`. Without this, Jarvis cannot see any of the
 * 88 skills in `~/.openclaw/workspace/skills/` (notably `outlook-hack` and
 * `teams-hack`) because claude-code only loads skills from PLUGINS, not from
 * `${cwd}/.claude/skills/`. The wrapper at the path below has a `skills`
 * symlink pointing at the workspace skills dir, giving claude-code the
 * expected `<plugin-root>/skills/<name>/SKILL.md` layout.
 *
 * If the wrapper directory doesn't exist on a host (fresh clone, different
 * deployment), claude-cli logs a warning and continues — Jarvis just sees
 * fewer skills. Safe default.
 */
export const DEFAULT_PLUGIN_DIRS = [
  path.join(homedir(), ".openclaw", "jarvis-plugins", "jarvis-skills"),
];

/**
 * FORK 2026-12-19: drop a plugin dir whose `skills` folder is the same folder as
 * `${cwd}/.claude/skills`. Claude Code now loads project skills from the cwd too, so
 * the jarvis-skills wrapper listed every workspace skill a second time (plain name +
 * `jarvis-skills:` name). With ~230 skills twice the listing overflowed its budget
 * and Claude Code dropped most descriptions. The plain copy stays: docs and recipes
 * call skills by plain name, and `skillOverrides` only reaches project skills. A
 * worker started in any other folder keeps the plugin, so it still sees its skills.
 */
const defaultRealpath = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * FORK 2026-12-19: the same wrapper also arrives through `env.CLAUDE_CODE_PLUGIN_DIRS`
 * in the user's Claude Code settings (bible tool-loop.md, 2026-10-09), so dropping the
 * `--plugin-dir` alone left the duplicate (measured: 580 skills in the worker cwd, 350
 * elsewhere). Returns that value without the entries whose `skills` folder is the cwd's
 * `.claude/skills`, or null when nothing would change.
 */
/** Only the jarvis-skills wrapper is ever dropped: another plugin may also bring hooks or agents. */
function mirrorsCwdSkills(
  dir: string,
  project: string,
  realpath: (p: string) => string | null,
): boolean {
  const d = dir.trim().replace(/[\\/]+$/, "");
  return path.basename(d) === "jarvis-skills" && realpath(path.join(d, "skills")) === project;
}

export function trimmedPluginEnv(
  value: unknown,
  cwd: string,
  realpath: (p: string) => string | null = defaultRealpath,
): string | null {
  if (typeof value !== "string" || !value) return null;
  const project = realpath(path.join(cwd, ".claude", "skills"));
  if (!project) return null;
  const parts = value.split(path.delimiter).filter((d) => d.trim());
  const kept = parts.filter((d) => !mirrorsCwdSkills(d, project, realpath));
  return kept.length === parts.length ? null : kept.join(path.delimiter);
}

/**
 * Claude Code keeps only the LAST `--settings` (measured 2026-12-19: a marker in the first
 * of two was lost), so the plugin env patch is folded into the one settings document the
 * guard already passes. Unreadable guard file: the guard wins and the patch is skipped.
 */
export function withSettingsEnv(
  args: string[],
  pluginEnv: string | null,
  readFile: (p: string) => string,
): string[] {
  if (pluginEnv === null) return args;
  const patch = { CLAUDE_CODE_PLUGIN_DIRS: pluginEnv };
  const i = args.indexOf("--settings");
  if (i < 0) return [...args, "--settings", JSON.stringify({ env: patch })];
  try {
    const doc = JSON.parse(readFile(args[i + 1])) as { env?: Record<string, string> };
    const merged = { ...doc, env: { ...doc.env, ...patch } };
    return [...args.slice(0, i), "--settings", JSON.stringify(merged), ...args.slice(i + 2)];
  } catch {
    return args;
  }
}

export function pluginDirsForCwd(
  dirs: readonly string[],
  cwd: string,
  realpath: (p: string) => string | null = defaultRealpath,
): string[] {
  const project = realpath(path.join(cwd, ".claude", "skills"));
  return dirs.filter((dir) => {
    const trimmed = dir?.trim();
    if (!trimmed) return false;
    return !project || !mirrorsCwdSkills(trimmed, project, realpath);
  });
}

// FORK (2026-04-21): per-model contextWindow. Previously catalog.ts hardcoded
// 200_000 for every model, which made pi-agent-core think Opus 4.7 had the
// old 200k window and triggered preemptive compaction on turn 0 the moment
// the bootstrap stack + main-session history loaded past 200k. Opus 4.7 and
// Sonnet 4.6 are the 1M-context variants; Opus 4.6 and Haiku 4.5 keep 200k.
//
// FORK 2026-05-05: provider-level idle timeout. pi-agent-core's
// `resolveLlmIdleTimeoutMs` only reads from `providerConfig.timeoutSeconds`
// — per-model `requestTimeoutMs` alone is ignored. claude-cli's tool work
// emits NO `stream.push` events to pi-ai (tool_use blocks would trigger
// re-execution; see FORK 2026-04-22 in stream.ts), so a long tool chain
// looks "idle" to the watchdog even though claude is actively working. With
// the default 120s a complex turn (e.g. "read outlook AND list project
// state from memory") fires the idle timer twice and surfaces
// `__ERR_ENV__:Something went wrong while processing your request` over WA.
// 10 min is generous enough for heavy turns; the model-fallback layer will
// still bail correctly on truly stuck subprocesses.
export const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

// FORK 2026-06-23 (BRIDGE FIX 2/3 — fast-fail init-only stall): a turn that
// emits NO visible text and NO thinking and only a tiny handful of init
// stream lines, then goes silent, is almost certainly stuck during claude-cli
// startup (auth handshake / spawn wedge) rather than doing real work. Rather
// than burn the full DEFAULT_REQUEST_TIMEOUT_MS (load-bearing for long tool
// chains — DO NOT lower it), the stream watchdog aborts such a turn early once
// elapsed > FAST_FAIL_INIT_SILENT_MS. The linesSeen<=FAST_FAIL_MAX_INIT_LINES
// gate is the critical non-regression: a legitimately-long heavy TOOL turn
// emits MANY stream lines while text.len stays 0, so it stays above this line
// budget and is NEVER fast-failed.
export const FAST_FAIL_INIT_SILENT_MS = 90_000;
export const FAST_FAIL_MAX_INIT_LINES = 5;

// FORK 2026-06-23 (oversized-resume guard): `claude --resume <uuid>` ingests
// the entire transcript .jsonl at startup. A fat transcript (14.5–15.3MB
// observed) wedges the brain: claude stalls parsing it, emits no stream
// events, and the idle watchdog SIGTERMs the worker before the turn begins.
// When the on-disk transcript exceeds this threshold the bridge starts a
// FRESH session instead of resuming (fail-open: any stat error falls through
// to a normal resume — a guard bug must never mute the brain). 8MB is well
// above a healthy multi-day conversation yet far below the wedge zone.
export const RESUME_MAX_TRANSCRIPT_BYTES = 8_000_000;

// Optional secondary ceiling (line count). Not currently enforced by the
// guard — byte size is the operative signal — but exported so the predicate
// can grow a line-based check without another constant churn.
export const RESUME_MAX_TRANSCRIPT_LINES = 50_000;

// FORK 2026-05-29: per-model `maxOutputTokens` — the model's real max output
// (thinking + visible text), the value tinker-bridge pins as
// CLAUDE_CODE_MAX_OUTPUT_TOKENS on the CLI and reports as the provider's
// maxTokens. NOT a round-number reflex: each is at-or-below its family's
// documented output ceiling (so it never 400s) and far above any realistic
// response, so it never truncates. Opus 4.6+, Sonnet 4.6+ and the Opus/Fable
// 5.x rows document 128K (the CLI streams, so 128K is usable); the Haiku rows
// are unverified. Bump a value here when Anthropic raises a model's output
// limit — single source of truth.
// 2026-12-17: Opus 5.5 still carried the old 32k Opus pin. At max effort three
// turns (14, 15 and 17 Dec) spent exactly 32,000 tokens thinking and stopped on
// max_tokens before any tool call, so a max-effort response is not "~15k".
// Test: defaults-output-cap.test.ts.
export const DEFAULT_MODELS = [
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-5",
    name: "Claude Opus 5",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-4-7",
    name: "Claude Opus 4.7",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    reasoning: true,
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    reasoning: true,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    reasoning: false,
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
  },
] as const;

export const MODEL_ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

/** Output-token ceiling for a model id (resolves aliases, ignores a context suffix such as `[1m]`).
 *  Falls back to a safe 32k when the model is unknown/unset. */
export function maxOutputTokensFor(modelId: string | undefined): number {
  if (!modelId) return 32_000;
  const bare = modelId.replace(/\[[^\]]*\]$/, "");
  const id = MODEL_ALIASES[bare] ?? bare;
  return DEFAULT_MODELS.find((m) => m.id === id)?.maxOutputTokens ?? 32_000;
}
