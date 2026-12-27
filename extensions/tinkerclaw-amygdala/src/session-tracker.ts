/**
 * Per-session tracking for the plugin runtime (design doc §3 M11): turn counter, the user's last request, the tool
 * record ring and the two futility signals (identical consecutive errors, steps without a new fact).
 * In memory and bounded: at most 50 sessions, the least recently touched is evicted.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, opendirSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { isAgentPrompt, stripPromptEnvelope } from "openclaw/plugin-sdk/fork-prompt-envelope";
import {
  classifyEffect,
  isShellTool,
  recordedEffect,
  resolveTargets,
  writtenByCommand,
} from "./effect-class.js";
import { isOwnerChat } from "./families/common.js";
import { onlyAllowsUpload } from "./grant-code.js";
import { candidateRoots, listTree, OwnFiles, type TreeListing } from "./own-files.js";
import { turnKindOf, type SessionContext } from "./situation.js";
import type { ToolRecordEntry, TurnKind } from "./types.js";

export type HookPayload = Record<string, unknown>;

const MAX_SESSIONS = 50;
/** How many evicted chats keep their turn count, so a chat that comes back does not use a stored turn id again. */
const MAX_TURN_COUNTS = 5000;
const RING = 50;
const NEW_FACT_WINDOW = 5;
const FILE_WRITERS = new Set(["write", "edit", "multiedit", "notebookedit"]);
/** Paths the agent created or edited this session, newest last; enough for a long turn, bounded for a long session. */
const MAX_WRITTEN = 200;
/** Tool calls between their pre-tool and post-tool seams (normally one). */
const MAX_PENDING = 20;
/**
 * A call that starts this soon after a failure was not written in answer to it. On the native runner the calls of one
 * model step start under 50 ms apart and the next step takes at least a second (2026-11-01, measured since enforce).
 */
const SAME_STEP_MS = 500;
/**
 * The agent's scratch folders: the workspace rule puts every task's scratch under `/tmp/jarvis/<task>/` (AGENTS.md, Red
 * Lines). Until 2026-10-25 nothing passed scratch folders in, so `scratch` was false on every step.
 */
export const DEFAULT_SCRATCH_DIRS: readonly string[] = ["/tmp/jarvis"];

/**
 * Fresh files (2026-11-13). A file born in the last five minutes is the agent's own to remove, whichever program wrote
 * it: a cache a test run left behind, a copy a shell command made. The hard-rule hook has read this clock for deletions
 * since 2026-10-16 (hooks/hard-rules.mjs, FRESH_MS and isFresh); this layer did not, so a clean-up passed there and was
 * asked about here. Keep the two windows equal. A folder is fresh when it is that young and holds nothing but fresh plain
 * files: a file moved into it keeps its own birth time. This user's files only; a link or an unreadable path is not
 * fresh. A file the owner made himself in those minutes is not told apart.
 */
export const FRESH_MS = 5 * 60 * 1000;
const FRESH_DIR_MAX = 64;

export function isFreshPath(
  p: string,
  now: number,
  maxAgeMs = FRESH_MS,
  inFolder = false,
): boolean {
  try {
    const st = lstatSync(p);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    const born = st.birthtimeMs;
    if (!(born > 0) || now - born > maxAgeMs || born > now + 1000) return false;
    if (st.isFile()) return true;
    if (!st.isDirectory() || inFolder) return false;
    // Read one entry at a time: a new folder can hold a hundred thousand files, and this runs before a tool call.
    const dir = opendirSync(p);
    try {
      let seen = 0;
      for (let e = dir.readSync(); e; e = dir.readSync()) {
        if (++seen > FRESH_DIR_MAX) return false;
        if (!isFreshPath(path.join(p, e.name), now, maxAgeMs, true)) return false;
      }
      return true;
    } finally {
      dir.closeSync();
    }
  } catch {
    return false;
  }
}

interface SessionState {
  turnN: number;
  lastRequest: string | undefined;
  /** The owner's own last request; a turn an agent's prompt started (a long-job wake-up) continues it. */
  lastOwnerRequest: string | undefined;
  /** The words of the prompt that started this turn, when a job or an agent wrote it. */
  turnWords: string | undefined;
  agentTurn: boolean;
  /** Who started the current turn (owner, agent, reflection); undefined before any prompt seam. */
  turnKind: TurnKind | undefined;
  /** The request and who started the turn, before a prompt that only allows an upload (`SessionContext.before`). */
  before: SessionContext["before"];
  /** The turn (`turnN`) whose reviews a Claude Code Stop hook, with its transcript, last queued; -1 before any. */
  hookReviewTurn: number;
  /** The turn (`turnN`) a Claude Code Stop hook last ended without sending the reply back; -1 before any. */
  stopHookTurn: number;
  toolRecord: ToolRecordEntry[];
  /** Absolute paths a successful tool call created this session: they did not exist before the call. */
  created: string[];
  /** Absolute paths a successful tool call changed this session that existed before it. */
  edited: string[];
  /**
   * Per tool call (its tool_use_id): the paths it will write that did not exist at its pre-tool seam, the listing of
   * the folders it names taken at that seam (shell calls that are not read-only), the files that were the agent's own
   * then, and the time of the seam.
   */
  pending: Map<
    string,
    { absent: string[]; before: TreeListing | null; mine: Set<string>; t0: number }
  >;
  results: number;
  repeatedErrors: number;
  lastErrorText: string | null;
  /** When that error came back. */
  lastErrorTs: number;
  /** When the agent last started a tool call; null until a pre-tool seam is seen. */
  lastCallTs: number | null;
  stepsSinceNewFact: number;
  recentDigests: string[];
  /**
   * The last exchanges of this chat as the gateway heard them: each prompt, who wrote it and when, and the reply that
   * closed it. A second source for the conversation (2026-11-20): the worker's transcript does not always hold it (a
   * fresh worker, a message that arrived while a turn ran), and from 11-13 to 11-20 the ambiguity screen read 19 of the
   * owner's 178 prompts with no conversation in view. Memory only: gone at a gateway restart, never stored or sent.
   */
  heard: HeardTurn[];
  /** The current turn's prompt is the newest entry of `heard`; a reflection or an empty prompt adds none. */
  heardNow: boolean;
}

interface HeardTurn {
  who: "owner" | "job";
  ask: string;
  at: number;
  reply: string;
  repliedAt?: number;
}

/** How many exchanges a chat keeps in memory, and how much of each. */
const HEARD_KEEP = 12;
const HEARD_ASK_MAX = 1500;
const HEARD_REPLY_MAX = 3000;

function digest(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 12);
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function toText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/**
 * What a tool record keeps of a call's arguments: a short digest, never the text. Of a shell call it covers the command
 * alone, because the description beside it is a label the agent words anew on every try. The safety family digests the
 * step at hand the same way, to find this very call on the record.
 */
export function callDigest(
  tool: string,
  input: Record<string, unknown> | null | undefined,
): string {
  const command = isShellTool(tool) && typeof input?.command === "string" ? input.command : null;
  return digest((command ?? toText(input ?? {})).slice(0, 2000));
}

/** Move `p` to the newest end of `list`, keeping at most MAX_WRITTEN entries. */
function bump(list: string[], p: string): void {
  const at = list.indexOf(p);
  if (at >= 0) list.splice(at, 1);
  list.push(p);
  if (list.length > MAX_WRITTEN) list.splice(0, list.length - MAX_WRITTEN);
}

function normalizeError(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, 300);
}

/** Exit status, error text (null when the result is not an error) and a digest of a `tool_response`. */
export function analyseResult(resp: unknown): {
  exit: number | null;
  errorText: string | null;
  digest: string;
  lines: number;
} {
  const text = toText(resp).slice(0, 4000);
  const r = asRecord(resp);
  let exit: number | null = null;
  let errorText: string | null = null;
  if (r) {
    const code = r.exit_code ?? r.exitCode ?? r.returncode;
    if (typeof code === "number" && Number.isFinite(code)) exit = code;
    const err = typeof r.error === "string" ? r.error : "";
    const stderr = typeof r.stderr === "string" ? r.stderr : "";
    const stdout = typeof r.stdout === "string" ? r.stdout : "";
    const isError = r.is_error === true || (exit !== null && exit !== 0) || err !== "";
    if (isError) errorText = normalizeError(err || stderr || stdout || text);
  }
  // Lines of the output proper: stdout when the result is a shell record, else the whole text.
  const out = r && typeof r.stdout === "string" ? r.stdout : toText(resp);
  const lines = out.split("\n").filter((l) => l.trim() !== "").length;
  return { exit, errorText, digest: digest(text), lines };
}

export class SessionTracker {
  private readonly sessions = new Map<string, SessionState>();
  /** The turn count of each evicted chat, oldest eviction first. */
  private readonly turnCounts = new Map<string, number>();
  private readonly max: number;
  private readonly now: () => number;
  private readonly home: string;
  private readonly epoch: string | undefined;
  private readonly scratchDirs: string[];
  /** The durable list of files the agent's tool calls created (src/own-files.ts); absent in tests that pass no path. */
  private readonly own: OwnFiles | null;
  private readonly ownSkipRoots: readonly string[] | undefined;

  constructor(
    o: {
      maxSessions?: number;
      now?: () => number;
      homeDir?: string;
      epoch?: string;
      scratchDirs?: readonly string[];
      ownFilesPath?: string;
      /** Folders never listed for births; tests under /tmp pass their own. */
      ownSkipRoots?: readonly string[];
    } = {},
  ) {
    this.max = o.maxSessions ?? MAX_SESSIONS;
    this.scratchDirs = [...(o.scratchDirs ?? DEFAULT_SCRATCH_DIRS)];
    this.epoch = o.epoch;
    this.now = o.now ?? Date.now;
    this.home = o.homeDir ?? homedir();
    this.own = o.ownFilesPath ? new OwnFiles(o.ownFilesPath) : null;
    this.ownSkipRoots = o.ownSkipRoots;
  }

  size(): number {
    return this.sessions.size;
  }

  has(sessionKey: string): boolean {
    return this.sessions.has(sessionKey);
  }

  private touch(sessionKey: string): SessionState {
    let s = this.sessions.get(sessionKey);
    if (s) {
      // Re-insert so Map order is least recently touched first.
      this.sessions.delete(sessionKey);
    } else {
      s = {
        turnN: this.turnCounts.get(sessionKey) ?? 0,
        lastRequest: undefined,
        lastOwnerRequest: undefined,
        turnWords: undefined,
        agentTurn: false,
        turnKind: undefined,
        before: undefined,
        hookReviewTurn: -1,
        stopHookTurn: -1,
        toolRecord: [],
        created: [],
        edited: [],
        pending: new Map(),
        results: 0,
        repeatedErrors: 0,
        lastErrorText: null,
        lastErrorTs: 0,
        lastCallTs: null,
        stepsSinceNewFact: 0,
        recentDigests: [],
        heard: [],
        heardNow: false,
      };
      this.turnCounts.delete(sessionKey);
    }
    this.sessions.set(sessionKey, s);
    if (this.sessions.size > this.max) {
      const oldest = this.sessions.entries().next().value;
      if (oldest) this.evict(oldest[0], oldest[1].turnN);
    }
    return s;
  }

  private evict(sessionKey: string, turnN: number): void {
    this.sessions.delete(sessionKey);
    if (turnN === 0) return;
    this.turnCounts.set(sessionKey, turnN);
    if (this.turnCounts.size <= MAX_TURN_COUNTS) return;
    const oldest = this.turnCounts.keys().next().value;
    if (oldest !== undefined) this.turnCounts.delete(oldest);
  }

  /**
   * `${sessionKey}#${epoch}.${n}` (or `#${n}` without an epoch); n is 0 before any prompt seam. The epoch is the
   * process's start, so a tab's turns stay apart across gateway restarts (2026-10-02).
   */
  turnId(sessionKey: string): string {
    const n = this.touch(sessionKey).turnN;
    return this.epoch ? `${sessionKey}#${this.epoch}.${n}` : `${sessionKey}#${n}`;
  }

  /**
   * A Claude Code Stop hook queued this turn's reviews, with the transcript (2026-11-16). The tracker is one per process,
   * so the runtime that `agent_end` reaches sees it too and does not queue them again without the transcript. A stop
   * that sent the reply back queued nothing, so it leaves no mark.
   */
  noteHookReviews(sessionKey: string): void {
    const s = this.touch(sessionKey);
    s.hookReviewTurn = s.turnN;
  }

  hookReviewed(sessionKey: string): boolean {
    const s = this.sessions.get(sessionKey);
    return s !== undefined && s.hookReviewTurn === s.turnN;
  }

  /** A Claude Code Stop hook let the reply of the current turn stand (2026-11-01 pick 02:51). */
  noteStopHook(sessionKey: string): void {
    const s = this.touch(sessionKey);
    s.stopHookTurn = s.turnN;
  }

  /**
   * Did a Stop hook end the current turn? Kept here, not on the turn state: the hooks reach one runtime and
   * `agent_end` a later one, and this tracker is the one thing they share (`processTracker`).
   */
  stopHookAnswered(sessionKey: string): boolean {
    const s = this.sessions.get(sessionKey);
    return s !== undefined && s.stopHookTurn === s.turnN;
  }

  /**
   * A prompt seam starts a new turn. The owner's prompt clears the request, so the situation builder derives it from
   * the prompt. An agent's prompt (`⟦AGENT:…⟧`, a long-job wake-up) continues the owner's last request when there is
   * one (2026-10-05: 405 wake-ups in a day were read as the request). FORK 2026-12-23: a prompt of his that is nothing
   * but the Allow of an upload stopped only as a send asks for nothing, so what stood before it is kept beside it.
   */
  notePrompt(sessionKey: string, prompt?: string): void {
    const s = this.touch(sessionKey);
    const before = s.before ?? {
      request: s.lastRequest,
      turnKind: s.turnKind,
      turnId: this.turnId(sessionKey),
    };
    s.turnN += 1;
    s.agentTurn = isAgentPrompt(prompt);
    s.turnKind = turnKindOf(sessionKey, prompt);
    s.before =
      s.turnKind === "owner" && isOwnerChat(sessionKey) && onlyAllowsUpload(prompt)
        ? before
        : undefined;
    s.lastRequest = s.agentTurn ? s.lastOwnerRequest : undefined;
    s.turnWords = s.agentTurn && prompt ? stripPromptEnvelope(prompt) : undefined;
    // A reflection answers nobody and belongs to no conversation. Nor does an Allow that asks for nothing.
    const ask = prompt ? stripPromptEnvelope(prompt).replace(/\s+/g, " ").trim() : "";
    s.heardNow = ask !== "" && s.turnKind !== "reflection" && !s.before;
    if (s.heardNow) {
      s.heard.push({
        who: s.agentTurn ? "job" : "owner",
        ask: ask.slice(0, HEARD_ASK_MAX),
        at: this.now(),
        reply: "",
      });
      if (s.heard.length > HEARD_KEEP) s.heard.shift();
    }
  }

  /**
   * The reply that closed the current turn (stop seam): the last thing said after the prompt the tracker heard. A turn
   * that added no prompt (a reflection) leaves the reply before it alone; an Allow's turn goes on with the prompt before.
   */
  noteReply(sessionKey: string, reply?: string): void {
    const s = this.touch(sessionKey);
    const last = s.heard[s.heard.length - 1];
    const said = (reply ?? "").replace(/\s+/g, " ").trim();
    if (!last || !said || !(s.heardNow || s.before)) return;
    last.reply = said.slice(0, HEARD_REPLY_MAX);
    last.repliedAt = this.now();
  }

  /**
   * The conversation before the current prompt as this process heard it, in the forms `conversationBefore`
   * (transcript.ts) gives: `text` for the judge, `wide` for the redundancy profile, `lastAt` for its age. The current
   * prompt is the newest entry (`notePrompt` ran first), so it is left out; an Allow that asks for nothing, a reflection
   * and an empty prompt never were one. Empty after a gateway restart.
   */
  heardBefore(sessionKey: string): { text: string; wide: string; lastAt?: number } {
    const s = this.sessions.get(sessionKey);
    const before = s ? s.heard.slice(0, s.heardNow ? -1 : undefined) : [];
    if (before.length === 0) return { text: "", wide: "" };
    const lines = (turns: readonly HeardTurn[], askMax: number, replyMax: number): string =>
      turns
        .flatMap((t) => [
          `${t.who}: ${t.ask.slice(0, askMax)}`,
          ...(t.reply ? [`agent: ${t.reply.slice(0, replyMax)}`] : []),
        ])
        .join("\n");
    const last = before[before.length - 1] as HeardTurn;
    let text = lines(before.slice(-4), 400, 700);
    if (text.length > 3500) text = `…${text.slice(text.length - 3499)}`;
    return {
      text,
      wide: lines(before, HEARD_ASK_MAX, HEARD_REPLY_MAX),
      lastAt: Math.max(last.at, last.repliedAt ?? 0),
    };
  }

  /** The words of this turn's prompt when a job or an agent woke it; nothing on his own turns and on a reflection. */
  wakeWords(sessionKey: string): string | undefined {
    const s = this.touch(sessionKey);
    return s.turnKind === "agent" ? s.turnWords : undefined;
  }

  /** Remember the request (already stripped of metadata wrappers) for the later seams of this turn. */
  setRequest(sessionKey: string, request: string | null | undefined): void {
    const s = this.touch(sessionKey);
    s.lastRequest = request ?? undefined;
    if (!s.agentTurn && !s.before) s.lastOwnerRequest = s.lastRequest;
  }

  /** The absolute paths a tool call writes, as its input shows (Write/Edit paths, shell redirects and the like). */
  private writeTargets(
    tool: string,
    input: Record<string, unknown> | undefined,
    cwdRaw: unknown,
  ): string[] {
    const cwd = typeof cwdRaw === "string" && cwdRaw ? cwdRaw : this.home;
    if (FILE_WRITERS.has(tool.toLowerCase())) {
      const p = input?.file_path ?? input?.path ?? input?.notebook_path;
      return typeof p === "string" ? [path.resolve(cwd, p)] : [];
    }
    const command = isShellTool(tool) && typeof input?.command === "string" ? input.command : null;
    return command !== null ? writtenByCommand(command, cwd, this.home) : [];
  }

  /**
   * Before a tool call: which of the paths it will write do not exist yet (2026-10-25). Only those become the agent's
   * own once the call succeeds; a file that was there before stays the owner's, however often the agent edits it.
   */
  notePreTool(sessionKey: string, hook: HookPayload): void {
    const s = this.touch(sessionKey);
    s.lastCallTs = this.now();
    const tool = typeof hook.tool_name === "string" ? hook.tool_name : "unknown";
    const written = this.writeTargets(tool, asRecord(hook.tool_input), hook.cwd);
    const fresh = written.filter((p) => {
      try {
        return !existsSync(p);
      } catch {
        return false;
      }
    });
    const callId = typeof hook.tool_use_id === "string" ? hook.tool_use_id : "";
    const before = this.listBefore(tool, hook);
    const mine =
      this.own?.ownFilesAmong([...written, ...(before?.paths ?? [])]) ?? new Set<string>();
    s.pending.set(callId, { absent: fresh, before, mine, t0: this.now() });
    while (s.pending.size > MAX_PENDING) {
      const oldest = s.pending.keys().next().value;
      if (oldest === undefined) break;
      s.pending.delete(oldest);
    }
  }

  /** The folders a shell call names, listed before it runs, so its post-tool seam can tell what it gave birth to. */
  private listBefore(tool: string, hook: HookPayload): TreeListing | null {
    if (!this.own || !isShellTool(tool)) return null;
    const input = asRecord(hook.tool_input);
    const command = typeof input?.command === "string" ? input.command : null;
    if (command === null || classifyEffect(tool, command, input).value === "read") return null;
    const cwd = typeof hook.cwd === "string" && hook.cwd ? hook.cwd : this.home;
    const named = (resolveTargets(command, undefined, cwd, this.home).value ?? []).map(
      (t) => t.path,
    );
    const roots = candidateRoots([...named, cwd], this.home, this.ownSkipRoots);
    return roots.length > 0 ? listTree(roots) : null;
  }

  /** Append one finished tool call (a `post-tool` payload) and update the futility signals. */
  recordToolResult(sessionKey: string, hook: HookPayload): void {
    const s = this.touch(sessionKey);
    const tool = typeof hook.tool_name === "string" ? hook.tool_name : "unknown";
    const input = asRecord(hook.tool_input);
    const res = analyseResult(hook.tool_response);

    const command = isShellTool(tool) && typeof input?.command === "string" ? input.command : null;
    const effect = recordedEffect(tool, command, input);
    const filesWritten: string[] = [];
    if (FILE_WRITERS.has(tool.toLowerCase())) {
      const p = input?.file_path ?? input?.path ?? input?.notebook_path;
      if (typeof p === "string") filesWritten.push(p);
    }
    const callId = typeof hook.tool_use_id === "string" ? hook.tool_use_id : "";
    const pre = s.pending.get(callId);
    const fresh = new Set(pre?.absent ?? []);
    s.pending.delete(callId);
    if (pre && this.own) {
      // Also after a failed call: what it left behind before it failed is the agent's to remove.
      this.own.noteCall({
        before: pre.before,
        absent: pre.absent,
        written: this.writeTargets(tool, input, hook.cwd),
        mine: pre.mine,
        t0: pre.t0,
        now: this.now(),
      });
    }
    if (res.errorText === null) {
      for (const p of this.writeTargets(tool, input, hook.cwd)) {
        if (s.created.includes(p)) continue;
        bump(fresh.has(p) ? s.created : s.edited, p);
      }
    }
    s.toolRecord.push({
      tool,
      argsDigest: callDigest(tool, input),
      exit: res.exit,
      filesWritten,
      effects: effect ? [effect] : [],
      ts: this.now(),
      outputLines: res.lines,
      failed: res.errorText !== null,
    });
    if (s.toolRecord.length > RING) s.toolRecord.splice(0, s.toolRecord.length - RING);

    if (res.errorText !== null) {
      // One model step is one try, however many calls it holds: they were all written before the first result came back.
      // Only a call started after the agent could read the failure repeats it (2026-11-01: five searches of one step hit
      // one missing key, read as a loop, and all 112 later calls of that run were denied). This lives here, not on the
      // turn state, because the tracker is the one thing the pre-tool and post-tool runtimes are sure to share.
      const sameStep = s.lastCallTs !== null && s.lastCallTs - s.lastErrorTs < SAME_STEP_MS;
      if (res.errorText !== s.lastErrorText) s.repeatedErrors = 1;
      else if (!sameStep) s.repeatedErrors += 1;
      s.lastErrorText = res.errorText;
      s.lastErrorTs = this.now();
    } else {
      s.repeatedErrors = 0;
      s.lastErrorText = null;
    }

    const isNew = !s.recentDigests.includes(res.digest);
    s.stepsSinceNewFact = isNew ? 0 : s.stepsSinceNewFact + 1;
    s.recentDigests.push(res.digest);
    if (s.recentDigests.length > NEW_FACT_WINDOW) s.recentDigests.shift();
    s.results += 1;
  }

  /** Base `SessionContext` for `decide`. Signals that were never observed stay undefined (origin "missing"), not 0. */
  sessionContext(sessionKey: string, cwd?: string): SessionContext {
    const s = this.touch(sessionKey);
    // A file the agent made and somebody else changed since is the owner's again, as one the agent only edited is. Only
    // the durable list sees that change; this session's own list kept the file the agent's for as long as it lived.
    const theirs = new Set(s.created.filter((p) => this.own?.changedByOthers(p) === true));
    const created = s.created.filter((p) => !theirs.has(p));
    const edited = [...s.edited, ...theirs];
    return {
      workspaceRoot: cwd ?? this.home,
      homeDir: this.home,
      request: s.lastRequest,
      toolRecord: s.toolRecord.length ? [...s.toolRecord] : undefined,
      repeatedErrors: s.results > 0 ? s.repeatedErrors : undefined,
      stepsSinceNewFact: s.results > 0 ? s.stepsSinceNewFact : undefined,
      turnKind: s.turnKind ?? turnKindOf(sessionKey),
      before: s.before,
      createdPaths: created.length ? created : undefined,
      editedPaths: edited.length ? edited : undefined,
      scratchDirs: this.scratchDirs,
      freshPath: (p) => isFreshPath(p, this.now()),
      ownPath: this.own ? (p) => this.own?.isOwn(p) === true : undefined,
    };
  }
}
