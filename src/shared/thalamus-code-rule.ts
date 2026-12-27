// CODE RUNS ON OPUS OR ASTRA (2026-12-21 13:53, owner order; it was Opus alone since 2026-12-17). Any unit whose work
// involves code (writing, editing, debugging, reviewing for a merge) runs on Opus or on Astra 6.3 at max thinking:
// chats and tickets doing code, spawned workers, slaves, orchestrate leaves and coding cron jobs. Not on Sol, Terra,
// Grok or Sonnet.
//
// WHAT IT IS FOR. A floor under the model that writes code. The owner stopped trusting GPT with code after a ticket's
// coding workers ran on GPT Sol and Grok; on 2026-12-21 he moved every chat but the mega-chats to Astra max and kept
// Opus as their supervisor. WHICH of the two runs a unit is the quota share's choice (thalamus-quota-share.ts): what
// each is good at, what is left in each subscription, and the time to each reset. In a mega-chat Opus leads. Claude
// extra usage is paid, so it comes after a model with subscription room. When neither can run, a code unit WAITS and
// says so.
//
// WHO IS OVERRIDDEN. Auto, pace and an AGENT's model pin. Only the owner's own pick in a chat's picker stands
// (`modelOverrideBy` is absent on it).
//
// HOW CODE IS TOLD APART. A false positive makes a unit wait when Opus is out, so weak words alone (fix, build, api,
// code) never tag a turn. A unit is code when it has a strong cue and two cues in total, names a code file, or declares
// writes to code files. A ticket chat stays code for its later turns ("continue") through a per-session mark on disk.
//
// WHAT WOULD CHANGE IT. The owner's word. Kill switch: OPENCLAW_THALAMUS_CODE_OPUS=off.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const THALAMUS_CODE_KEY = "claude-code/claude-opus-5-5";
const CODE_ASTRA_KEY = "openai-codex/gpt-6.3-astra";

/**
 * THE WAY BACK. `OPENCLAW_THALAMUS_QUOTA_SHARE=off` in the gateway's environment restores the rules of 2026-12-16 and
 * 12-17: workers lead with Opus and slaves with Sonnet while they can run, and code runs on Opus alone.
 */
export function quotaShareOn(): boolean {
  return typeof process === "undefined" || process.env.OPENCLAW_THALAMUS_QUOTA_SHARE !== "off";
}

/** The models that may do code, in pair order [claude, gpt]. Board keys. */
export function codeKeys(): readonly string[] {
  return quotaShareOn() ? [THALAMUS_CODE_KEY, CODE_ASTRA_KEY] : [THALAMUS_CODE_KEY];
}

/** The feed's switch reason and the auto-pick note kind for a mega-chat's code turn, which Opus leads. */
export const CODE_RULE_KIND = "code-opus" as const;
/** The same for a unit the quota share placed (2026-12-21): every chat but the mega-chats, workers, leaves, code jobs. */
export const QUOTA_SHARE_KIND = "quota-share" as const;

/** What a code unit is told when neither model can run. */
export function codeWaitText(why: string): string {
  return quotaShareOn()
    ? `Code waits for Opus or Astra: neither can run now (${why}). Code never runs on Sol, Terra, Grok or Sonnet`
    : `Code waits for Opus: it cannot run now (${why}). Code never runs on GPT, Grok or Sonnet`;
}

export function codeRuleOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAW_THALAMUS_CODE_OPUS !== "off";
}

const STRONG_CUE =
  /\b(typescript|javascript|python|golang|rust(?:c|up)?|refactor(?:s|ed|ing)?|compil(?:e|es|ed|ing|er)|vitest|pytest|jest|unit tests?|test suite|commit(?:s|ted)?|merg(?:e|es|ed|ing)|pull request|implement(?:s|ed|ing|ation)?|debug(?:s|ged|ging)?|stack ?trace|regex|lint(?:er|ing)?|worktree|repo(?:sitory)?|codebase|source code|dockerfile|tsc|pnpm|npm|cargo|gitlab|github|patch(?:es)?|code review)\b/gi;
const WEAK_CUE =
  /\b(code|coding|bugs?|fix(?:es|ed|ing)?|build|tests?|api|endpoint|scripts?|deploy|git|yaml|json|exception|functions?|class(?:es)?|modules?|import|branch(?:es)?|diff|edge cases?)\b/gi;
const BRANCH_NAME = /\b(?:feat|fix|chore|refactor|notes)\/[\w.-]+/gi;
const CODE_EXT =
  "ts|tsx|mts|cts|js|mjs|cjs|jsx|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|sql|vue|svelte|css|scss|lua|zig";
const CODE_FILE = new RegExp(`[\\w./~-]+\\.(?:${CODE_EXT})\\b`, "i");
const CODE_FILE_ONLY = new RegExp(`\\.(?:${CODE_EXT})$`, "i");

/** Is this unit's work code? `writes`: the files a unit declares it will write (orchestrate, ORCA). */
export function isCodeWork(
  text: string | undefined,
  opts: { writes?: readonly string[] } = {},
): boolean {
  if (opts.writes?.some((w) => CODE_FILE_ONLY.test(w.trim()))) return true;
  const t = (text ?? "").slice(0, 8000);
  if (!t.trim()) return false;
  if (CODE_FILE.test(t)) return true;
  const strong = (t.match(STRONG_CUE)?.length ?? 0) + (t.match(BRANCH_NAME)?.length ?? 0);
  if (strong === 0) return false;
  return strong + (t.match(WEAK_CUE)?.length ?? 0) >= 2;
}

/** Models that may do code: Opus, Astra 6.3, and Fable (stronger, owner-reserved). */
export function isCodeGradeKey(key: string | undefined): boolean {
  if (/(^|\/)claude-(opus|fable)-/i.test(key ?? "")) return true;
  return quotaShareOn() && /(^|\/)gpt-6\.3-astra$/i.test(key ?? "");
}

/** An AGENT's pin or `--model` that names Opus is read as Auto on worker units: agents name it out of habit. */
export function isOpusKey(key: string | undefined): boolean {
  return /(^|\/)claude-opus-/i.test(key ?? "");
}

// ── the per-session mark: a ticket that did code stays code ─────────────────────────────────────────────

/** A mark older than this is forgotten: a ticket idle for three days starts fresh. */
export const CODE_MARK_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const CODE_MARK_MAX = 2000;

export function codeMarkPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.OPENCLAW_THALAMUS_CODE_MARKS) return env.OPENCLAW_THALAMUS_CODE_MARKS;
  if (env.VITEST) return undefined;
  const state = env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  return path.join(state, "data", "thalamus-v4", "code-sessions.json");
}

const memMarks = new Map<string, number>();

function readMarks(file: string | undefined): Map<string, number> {
  if (!file) return memMarks;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return new Map(
      Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number"),
    );
  } catch {
    return new Map();
  }
}

/** Never throws: a mark that cannot be written only means a later "continue" turn is judged on its own words. */
export function markCodeSession(sessionKey: string, nowMs = Date.now()): void {
  const file = codeMarkPath();
  try {
    const marks = readMarks(file);
    for (const [k, at] of marks) if (nowMs - at > CODE_MARK_TTL_MS) marks.delete(k);
    marks.delete(sessionKey);
    marks.set(sessionKey, nowMs);
    while (marks.size > CODE_MARK_MAX) marks.delete(marks.keys().next().value as string);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(marks)));
    fs.renameSync(tmp, file);
  } catch {
    // see the doc comment
  }
}

export function codeSessionMarked(sessionKey: string | undefined, nowMs = Date.now()): boolean {
  if (!sessionKey) return false;
  const at = readMarks(codeMarkPath()).get(sessionKey);
  return at !== undefined && nowMs - at <= CODE_MARK_TTL_MS;
}

/** Tests only. */
export function resetCodeMarksForTest(): void {
  memMarks.clear();
}

/**
 * One call for a chat turn: is it code, judged by its words or by the session's mark? A turn whose words are code
 * marks the session when `sticky` (ticket chats, workers, slaves, sub-agents; not the owner's mega-chats, which
 * delegate and are judged turn by turn).
 */
export function codeTurn(params: {
  sessionKey?: string;
  promptText?: string;
  sticky: boolean;
  nowMs?: number;
}): { code: boolean; why?: "words" | "session-mark" } {
  if (!codeRuleOn()) return { code: false };
  const nowMs = params.nowMs ?? Date.now();
  if (isCodeWork(params.promptText)) {
    if (params.sticky && params.sessionKey) markCodeSession(params.sessionKey, nowMs);
    return { code: true, why: "words" };
  }
  if (params.sticky && codeSessionMarked(params.sessionKey, nowMs)) {
    return { code: true, why: "session-mark" };
  }
  return { code: false };
}
