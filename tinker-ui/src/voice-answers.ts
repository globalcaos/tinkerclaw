// FORK 2026-12-03 (need: a hosted agent writes no wavs, so the lines to speak come from the answers this page receives).
// Every chat answer that ENDS on this page gives its purple lines to the queue the wav folder feeds otherwise
// (startVoicePolling in voice-in-browser.ts): the queue keeps its rules (the chat on screen, one at a time, ⏹ drops the
// rest) and asks this list instead of the gateway. History is never read here, so a load or a reload speaks nothing.
// FORK 2026-12-21 (bug id browser-voice-unfed): app.ts must hand this list to the queue whenever the browser speaks.

import { isFractalRunId } from "./fractal-run-id.js";
import { fractalParentRunOfSessionKey, replyTextOf } from "./fractal-turn.js";
import { chatTail, VOICE_MAX_AGE_MS, type VoiceFetch, type VoiceLine } from "./voice-in-browser.js";
import type { VoicePresence } from "./voice-presence.js";

type Answer = { session: string; run: string; text: string; at: number; readAs: string | null };

/** The finished answer a chat event carries, or null: not an end, not an answer, or a background reflection. */
export function finishedAnswer(
  event: unknown,
): { session: string; run: string; text: string } | null {
  const p = (event ?? {}) as Record<string, unknown>;
  const session = typeof p.sessionKey === "string" ? p.sessionKey : "";
  const run = typeof p.runId === "string" ? p.runId : "";
  if (p.state !== "final" || !session || !run) {
    return null;
  }
  if (isFractalRunId(run) || fractalParentRunOfSessionKey(session)) {
    return null;
  }
  const role = (p.message as { role?: unknown } | null | undefined)?.role;
  if (role !== undefined && role !== "assistant") {
    return null;
  }
  // A reflection written at the foot of an answer is not read either.
  const text = replyTextOf(p.message).split(/^[\s#*>]*🌿\s*FRACTAL/mu)[0] ?? "";
  return text.trim() ? { session, run, text } : null;
}

/**
 * FORK 2026-12-21: where the open chat speaks (a hosted install without areas), a visible, focused page is enough: the
 * reader may wait for a long answer without touching anything, longer than the presence gate lasts. `open` is asked each
 * time, since the areas can be switched on in an open page; the gate then holds as it does for a mega-chat.
 */
export function openChatPresence(gate: VoicePresence, open: () => boolean): VoicePresence {
  return {
    fresh: (now) => open() || gate.fresh(now),
    typing: (now) => !open() && gate.typing(now),
    presentAt: (t) => open() || gate.presentAt(t),
    presentSince: (now) => (open() ? 0 : gate.presentSince(now)),
    onChange: gate.onChange,
  };
}

const SAID_KEY = "tinker.voiceSaid"; // what this browser has said, for its other windows
const KEEP = 100;

/** A line's words as one number: two windows, and the two finals of a run, write the same line slightly apart. */
function wordsKey(text: string): string {
  let h = 5381;
  for (const c of text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")) {
    h = ((h * 33) ^ (c.codePointAt(0) ?? 0)) >>> 0;
  }
  return h.toString(36);
}

export function createAnswerLines(opts: {
  /** The purple lines an answer shows on this page, in order. */
  purple: (text: string) => string[];
  /** The speaker name `purple` goes by. The page learns it after it has loaded, so answers are read again when it changes. */
  name: () => string;
  /** The key the page knows a chat by; an event may carry its other form, and the queue compares whole keys. */
  session?: (key: string) => string;
  /** False while the voice is off: an answer that ends then is never read, not even once it is on again. */
  listening?: () => boolean;
  /** True where a new answer takes the place of the chat's older ones that have not been said yet. */
  newestOnly?: () => boolean;
}): {
  /** A chat event arrived. True when it left something to speak. */
  note: (event: unknown) => boolean;
  /** For startVoicePolling: the waiting lines, from this page and not from the gateway. */
  recent: VoiceFetch;
  /** For startVoicePolling: these lines are said here; `already` = another window of this browser said them first. */
  claim: (ids: string[]) => Promise<{ already: string[] }>;
  /** Only each chat's newest line stays (the page could not speak until now). */
  keepNewest: () => void;
} {
  const answers: Answer[] = [];
  const lines: VoiceLine[] = []; // one array for good: the queue keeps it between its looks
  const keys = new Map<string, string>(); // line id -> the key all windows share
  let seq = 0;

  const read = () => {
    const name = opts.name();
    for (const a of answers) {
      if (a.readAs === name) {
        continue;
      }
      a.readAs = name;
      for (const text of opts.purple(a.text)) {
        const key = `${chatTail(a.session)}|${a.run}|${wordsKey(text)}`;
        if (!text.trim() || [...keys.values()].includes(key)) {
          continue; // the run's second final, or the line was found under this name before
        }
        const id = `${a.at}.${++seq}`;
        keys.set(id, key);
        lines.push({ id, session: a.session, text: text.trim(), heard: false });
      }
    }
  };
  const prune = () => {
    const old = Date.now() - VOICE_MAX_AGE_MS;
    while (answers.length > KEEP || (answers[0] && answers[0].at < old)) {
      answers.shift();
    }
    while (lines.length > KEEP || (lines[0] && Number.parseInt(lines[0].id, 10) < old)) {
      keys.delete(lines.shift()!.id);
    }
  };
  const said = (): string[] => {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(SAID_KEY) ?? "[]");
      return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
    } catch {
      return [];
    }
  };
  const claimNow = (ids: string[]): { already: string[] } => {
    const before = said();
    const already = ids.filter((id) => before.includes(keys.get(id) ?? ""));
    const mine = ids
      .filter((id) => !already.includes(id))
      .flatMap((id) => {
        const key = keys.get(id);
        return key ? [key] : [];
      });
    for (const l of lines) {
      l.heard ||= ids.includes(l.id);
    }
    try {
      localStorage.setItem(SAID_KEY, JSON.stringify([...before, ...mine].slice(-2 * KEEP)));
    } catch (err) {
      console.error("[voice-answers] this browser's other windows may repeat a line", err);
    }
    return { already };
  };

  return {
    note: (event) => {
      const a = finishedAnswer(event);
      if (!a || opts.listening?.() === false) {
        return false;
      }
      prune();
      const before = seq;
      const session = opts.session?.(a.session) ?? a.session;
      answers.push({ ...a, session, at: Date.now(), readAs: null });
      read();
      if (seq > before && opts.newestOnly?.()) {
        const own = `${chatTail(session)}|${a.run}|`;
        for (const l of lines) {
          l.heard ||= l.session === session && !keys.get(l.id)?.startsWith(own);
        }
      }
      return seq > before;
    },
    recent: async () => {
      read();
      return { ok: true, json: async () => ({ lines }) };
    },
    // Two windows that both speak while the reader is away get the answer at the same moment: one at a time here.
    claim: async (ids) =>
      navigator.locks
        ? await navigator.locks.request("tinker-voice", () => claimNow(ids))
        : claimNow(ids),
    keepNewest: () => {
      read();
      const newest = new Map(lines.map((l) => [chatTail(l.session), l.id]));
      for (const l of lines) {
        l.heard ||= newest.get(chatTail(l.session)) !== l.id;
      }
    },
  };
}
