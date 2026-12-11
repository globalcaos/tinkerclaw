// Live grading of finished runs (2026-12-11, owner order after the GPT audit).
//
// WHAT THIS IS FOR. Every outcome row used to say `done`: 26,247 GPT calls from 12-08 to 12-11 were all scored a
// success, while a read of the transcripts found 491 failed GPT turns (empty answers, "it is live" with nothing to show,
// the owner sending the same order again). The nightly learning run counts a win only for `done`, so it could not tell
// a good model from a bad one. This module marks a run failed the moment it can be seen:
//   - empty: the run ended with no answer text at all, or ended on an error;
//   - claim: its answer says the work is done, live, fixed or sent, and the run made no tool call;
//   - repeat: the owner's NEXT prompt in the same chat repeats or corrects the work (his own words only).
// Empty and claim mark the run's calls `retry`; repeat marks them `corrected`. Both stop counting as wins.
//
// HONEST ABOUT WHAT IT CANNOT SEE. Some harnesses (the Claude worker bridge, the codex app server) may not send text or
// tool events to this bus. "No text seen" only counts against a model family once THIS process has seen that family
// send text; "no tool call seen" likewise. Until then the run is not graded on that rule. Runs expected to be silent
// (heartbeats, crons, temp runs) are never graded: only Tinker chats, tickets and sub-agents are.

import type { CorrectionRead } from "./correction-capture.js";

export type RunEnd = {
  runId: string;
  sessionKey: string;
  ended: "end" | "error";
  /** The models that answered the run's calls (`provider/model`). */
  models: string[];
  /** Last non-empty answer text, "" when none was seen. */
  finalText: string;
  toolCalls: number;
};

export type Verdict = { outcome: "retry" | "corrected"; reason: string };

/** Only chats a person reads, and the agents they spawn. Heartbeats, crons and temp runs may end silently by design. */
export function gradable(sessionKey: string | undefined): sessionKey is string {
  return !!sessionKey && (sessionKey.includes(":tinker:") || sessionKey.includes(":subagent:"));
}

export const familyOf = (model: string): string => model.split("/")[0] ?? model;

/** "It is live", "I fixed", "merged into develop", "sent", "verified". Plain claims of finished work. */
const CLAIM =
  /\b(?:(?:is|are|now|already)\s+(?:live|deployed|fixed|merged|shipped|working|done)|(?:i|i've|i have|we've|we have)\s+(?:fixed|deployed|merged|shipped|sent|verified|published|installed|restarted)|merged into develop|(?:ja|ya)\s+(?:està|está)\s+(?:fet|hecho|en marxa|en marcha))\b/i;

export function gradeEnd(
  e: RunEnd,
  trust: { text: ReadonlySet<string>; tools: ReadonlySet<string> },
): Verdict | null {
  if (e.ended === "error") return { outcome: "retry", reason: "ended-on-error" };
  const fams = e.models.map(familyOf);
  const textTrusted = fams.length > 0 && fams.every((f) => trust.text.has(f));
  if (!e.finalText.trim()) {
    return textTrusted ? { outcome: "retry", reason: "empty-final" } : null;
  }
  const toolsTrusted = fams.length > 0 && fams.every((f) => trust.tools.has(f));
  if (toolsTrusted && e.toolCalls === 0 && CLAIM.test(e.finalText)) {
    return { outcome: "retry", reason: "claim-without-tool-call" };
  }
  return null;
}

/** The owner says it is still wrong, not there, or not answered. Each line is a common way an owner says the work is still wrong. */
const REPEAT: readonly RegExp[] = [
  /\bstill (?:not|doesn'?t|don'?t|can'?t|isn'?t|aren'?t|no|the same|broken|wrong|says|shows)\b/,
  /\bi (?:still )?(?:don'?t|do not|can'?t|cannot) (?:see|hear|find)\b/,
  /\bnot (?:live|working|fixed|there|visible)\b/,
  /\b(?:no|didn'?t get (?:a|any)|got no) (?:reply|answer|response)\b/,
  /\byou (?:did not|didn'?t) (?:do|reply|answer|send|finish)\b/,
  /\bsame (?:thing|problem|error|issue) again\b/,
  /\bit (?:worked|was working) before\b/,
  /\bwhy (?:did you )?stop\b/,
];

const tokens = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 2),
  );

/** Share of words two prompts have in common (Jaccard). */
export function overlap(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (x.size === 0 || y.size === 0) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both += 1;
  return both / (x.size + y.size - both);
}

/** Same order sent again: at least this share of shared words, within this time of the earlier one. */
export const REPEAT_OVERLAP = 0.7;
export const REPEAT_WINDOW_MS = 2 * 60 * 60_000;

/**
 * Does this owner prompt repeat or correct the previous run of the chat? `read` is the correction reader's answer for
 * the same words (a class rule, a corrective naming, or a weak cue such as "again", "nope", "I told you").
 */
export function ownerRepeat(
  words: string,
  read: CorrectionRead | undefined,
  prev: { words: string; ts: number } | undefined,
  now: number,
): string | null {
  const w = words.toLowerCase();
  if (!w.trim()) return null;
  if (read && (read.corrective || read.ambiguous || read.classes.length > 0)) {
    return `owner-correction:${read.classes[0] ?? (read.corrective ? "corrective" : "cue")}`;
  }
  if (REPEAT.some((r) => r.test(w))) return "owner-says-still-wrong";
  if (prev && now - prev.ts <= REPEAT_WINDOW_MS && overlap(words, prev.words) >= REPEAT_OVERLAP) {
    return "owner-sent-same-order";
  }
  return null;
}

// ─── the tracker ────────────────────────────────────────────────────────────────────────────────

export type LiveGraderDeps = {
  /** The answering models of a run, read once its last call is recorded. */
  modelsOf: (runId: string) => string[];
  /** Marks the run's calls; returns how many rows changed. */
  mark: (runId: string, outcome: Verdict["outcome"]) => number;
  log: (line: string) => void;
  now: () => number;
  /** Lets the last call's outcome row land before the run is graded. */
  later: (fn: () => void) => void;
};

export function createLiveGrader(d: LiveGraderDeps) {
  const text = new Map<string, string>();
  const tools = new Map<string, number>();
  const trust = { text: new Set<string>(), tools: new Set<string>() };
  /** Per chat: the last graded run and the owner's last words. */
  const lastRun = new Map<string, { runId: string; ts: number; models: string[] }>();
  const lastWords = new Map<string, { words: string; ts: number }>();

  const apply = (runId: string, sessionKey: string, models: string[], v: Verdict) => {
    const n = d.mark(runId, v.outcome);
    d.log(
      `[thalamus] live-grade run=${runId} session=${sessionKey} model=${models.join(",") || "?"} verdict=failed outcome=${v.outcome} reason=${v.reason} marked=${n}`,
    );
  };

  return {
    onAssistantText(runId: string, t: unknown): void {
      if (typeof t === "string" && t.trim()) text.set(runId, t);
    },
    onToolStart(runId: string): void {
      tools.set(runId, (tools.get(runId) ?? 0) + 1);
    },
    onEnd(runId: string, sessionKey: string | undefined, ended: "end" | "error"): void {
      const finalText = text.get(runId) ?? "";
      const toolCalls = tools.get(runId) ?? 0;
      text.delete(runId);
      tools.delete(runId);
      if (!gradable(sessionKey)) return;
      d.later(() => {
        const models = d.modelsOf(runId);
        // What a family has been seen to send is evidence that its silence means silence.
        if (finalText.trim()) for (const m of models) trust.text.add(familyOf(m));
        if (toolCalls > 0) for (const m of models) trust.tools.add(familyOf(m));
        lastRun.set(sessionKey, { runId, ts: d.now(), models });
        const v = gradeEnd({ runId, sessionKey, ended, models, finalText, toolCalls }, trust);
        if (v) apply(runId, sessionKey, models, v);
      });
    },
    /** One owner prompt in a chat: may mark the chat's previous run `corrected`. */
    onOwnerPrompt(sessionKey: string, words: string, read: CorrectionRead | undefined): void {
      if (!gradable(sessionKey)) return;
      const now = d.now();
      const prev = lastRun.get(sessionKey);
      const why = ownerRepeat(words, read, lastWords.get(sessionKey), now);
      lastWords.set(sessionKey, { words, ts: now });
      if (!why || !prev || now - prev.ts > REPEAT_WINDOW_MS) return;
      lastRun.delete(sessionKey);
      apply(prev.runId, sessionKey, prev.models, { outcome: "corrected", reason: why });
    },
    /** For tests and the status card. */
    trusted: () => ({ text: [...trust.text], tools: [...trust.tools] }),
  };
}
