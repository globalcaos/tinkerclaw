import { describe, expect, it } from "vitest";
import {
  buildErrorEnvelope,
  classifyAbortCause,
  classifyRawErrorMessage,
  ERROR_ENVELOPE_CODES,
  isFailureReply,
  killCauseFromRaw,
  plainErrorText,
} from "./error-envelope.js";
import { outcomeFromEnvelope } from "./turn-outcome.js";

/**
 * FORK 2026-09-03 — SIGTERM cause attribution.
 *
 * Every tinker-bridge turn that is cut short ends the same way:
 * `worker.kill("SIGTERM")` -> `onExit` rejects -> stream.ts emits `__ERR_ENV__`.
 * Until this change `classifyRawErrorMessage` read only the SIGNAL, so a user
 * pressing Stop, an LLM idle timeout, the run deadline, budget exhaustion, a
 * `sessions_yield` and the fast-fail init-stall abort ALL rendered as
 * "Gateway restarted — I'm resuming it automatically". Nothing restarted and
 * nothing resumed; the user typed "keep going".
 *
 * These tests run against the REAL producer strings (verified on disk — see the
 * table above `classifyAbortCause`) and NOT against hand-written enum tokens.
 * That is deliberate: an earlier draft tested the parser with synthetic
 * `reason=user-abort` inputs and stayed green while three of its five
 * classifications were unreachable, because the regexes had been written against
 * invented strings. The table test below is what fails if one of those upstream
 * messages is reworded.
 */

/** The exact `AbortSignal.reason` texts, as worker.ts formats them (`name: message`). */
const REAL_ABORT_CAUSES = {
  /** reply-run-registry.ts createUserAbortError() */
  userStop: "AbortError: Reply operation aborted by user",
  /** reply-run-registry.ts abortForRestart() */
  gatewayDrain: "Error: Reply operation aborted for restart",
  /** attempt.ts makeTimeoutAbortReason() */
  runDeadline: "TimeoutError: request timed out",
  /** llm-idle-timeout.ts createTimeoutPromise() */
  idleTimeout: "Error: LLM idle timeout (300s): no response from model",
  /** attempt.ts makeBudgetAbortReason() */
  budget: "Error: budget-exhausted",
  /** attempt.ts runAbortController.abort("sessions_yield") — a bare string */
  sessionYield: "sessions_yield",
  /** stream.ts fast-fail watchdog — a literal at the call site */
  fastFail: "fast-fail-init-stall",
} as const;

const exitRaw = (cause: string, opts?: { signal?: string; code?: string; tail?: string }) =>
  `claude subprocess exited (code=${opts?.code ?? "null"} signal=${
    opts?.signal ?? "SIGTERM"
  } reason=[${cause}]) stderr=${opts?.tail ?? ""}`;

/**
 * The two claims that were false for every cause but the restart. Matched as the
 * exact promise, never as a loose keyword: the HONEST copy legitimately contains
 * the words "restarted" and "resuming" inside its negation ("Nothing restarted
 * and nothing is resuming on its own", the budget and the unrecorded cause).
 */
const FALSE_PROMISE = /gateway restarted|resuming it automatically/i;

describe("classifyAbortCause reads the REAL producer strings", () => {
  it.each([
    [REAL_ABORT_CAUSES.userStop, "user-abort"],
    [REAL_ABORT_CAUSES.gatewayDrain, "gateway-shutdown"],
    [REAL_ABORT_CAUSES.runDeadline, "run-deadline"],
    [REAL_ABORT_CAUSES.idleTimeout, "idle-timeout"],
    [REAL_ABORT_CAUSES.budget, "budget-exhausted"],
    [REAL_ABORT_CAUSES.sessionYield, "session-yield"],
    [REAL_ABORT_CAUSES.fastFail, "fast-fail-init-stall"],
    // node's default abort reason names no cause at all
    ["AbortError: This operation was aborted", "unknown"],
    ["", "unknown"],
  ])("%s -> %s", (cause, expected) => {
    expect(classifyAbortCause(cause)).toBe(expected);
  });
});

describe("a cut turn is named by its cause, not by SIGTERM", () => {
  it("a real gateway restart keeps the restart-and-resume copy", () => {
    const raw = exitRaw(REAL_ABORT_CAUSES.gatewayDrain);
    expect(classifyRawErrorMessage(raw)).toBe("tinker_bridge_sigterm");
    const env = buildErrorEnvelope({ raw });
    expect(env.headline).toBe("Gateway restarted");
    expect(env.explanation).toMatch(/resuming it automatically/);
    expect(env.fatal).toBe(false);
    expect(env.details?.killCause).toBe("gateway-shutdown");
  });

  it("a user Stop is calm and promises nothing", () => {
    const env = buildErrorEnvelope({ raw: exitRaw(REAL_ABORT_CAUSES.userStop) });
    expect(env.headline).toBe("Stopped.");
    expect(env.category).toBe("interrupted");
    expect(env.fatal).toBe(false);
    expect(env.suggestedActions).toEqual([]);
    expect(JSON.stringify(env)).not.toMatch(FALSE_PROMISE);
  });

  it("an idle timeout names the silence the producer measured", () => {
    const env = buildErrorEnvelope({ raw: exitRaw(REAL_ABORT_CAUSES.idleTimeout) });
    expect(env.headline).toBe("No response from the model for 300 s — the turn was cut");
    expect(env.suggestedActions).toEqual([]);
    expect(JSON.stringify(env)).not.toMatch(FALSE_PROMISE);
  });

  it("promises a retry ONLY when the caller says one is scheduled", () => {
    const raw = exitRaw(REAL_ABORT_CAUSES.idleTimeout);
    expect(buildErrorEnvelope({ raw }).suggestedActions).toEqual([]);
    expect(buildErrorEnvelope({ raw, retryScheduled: true }).suggestedActions?.[0]).toBe(
      "Retrying automatically",
    );
  });

  it("the run deadline, the budget and a yield each get their own honest bubble", () => {
    const deadline = buildErrorEnvelope({ raw: exitRaw(REAL_ABORT_CAUSES.runDeadline) });
    expect(deadline.headline).toBe("The turn hit its time limit");
    const budget = buildErrorEnvelope({ raw: exitRaw(REAL_ABORT_CAUSES.budget) });
    expect(budget.headline).toBe("The run hit its budget");
    const yielded = buildErrorEnvelope({ raw: exitRaw(REAL_ABORT_CAUSES.sessionYield) });
    expect(yielded.headline).toBe("Turn paused to wait for a subagent");
    for (const env of [deadline, budget, yielded]) {
      expect(JSON.stringify(env)).not.toMatch(FALSE_PROMISE);
    }
  });

  it("a fast-fail init stall says the model never started", () => {
    const raw = exitRaw(REAL_ABORT_CAUSES.fastFail);
    expect(classifyRawErrorMessage(raw)).toBe("tinker_bridge_fast_fail_init");
    const env = buildErrorEnvelope({ raw });
    expect(env.headline).toBe("The model never started replying (gateway busy)");
    expect(JSON.stringify(env)).not.toMatch(FALSE_PROMISE);
  });

  it("an unrecognised or ABSENT cause promises nothing — the regression gate", () => {
    const raws = [
      exitRaw(""),
      exitRaw("AbortError: This operation was aborted"),
      // an older bundle / a replayed transcript, with no reason= at all
      "claude subprocess exited (code=null signal=SIGTERM) stderr=",
    ];
    for (const raw of raws) {
      const env = buildErrorEnvelope({ raw });
      expect(env.headline).toBe("The turn was interrupted");
      expect(JSON.stringify(env)).not.toMatch(FALSE_PROMISE);
    }
  });

  it("reads the cause next to signal=, not one printed into the stderr tail", () => {
    const raw = exitRaw(REAL_ABORT_CAUSES.userStop, {
      tail: "a tool printed reason=[Reply operation aborted for restart]",
    });
    expect(killCauseFromRaw(raw).cause).toBe("user-abort");
    expect(buildErrorEnvelope({ raw }).headline).toBe("Stopped.");
  });

  it("SIGKILL is unaffected", () => {
    expect(classifyRawErrorMessage(exitRaw("", { signal: "SIGKILL", code: "137" }))).toBe(
      "tinker_bridge_sigkill",
    );
  });
});

// FORK 2026-12-21 — the memory-kill card promised an automatic resume (the gateway makes none) and the
// idle-timeout card denied any (an open page sends the prompt again after 3 s).
// The page decides from `recoverable`, so that flag is what each card's words are held to.
describe("every card says what really happens after it", () => {
  const PAGE = /may show an orange countdown below and send your message again/;
  const NOTHING = /nothing is (?:retrying|resuming)/i;
  const FREE_PROMISE =
    /I'm (?:retrying|resuming)|am (?:retrying|continuing)|will retry\b|automatic retry is in progress|restarting it/i;

  it.each(ERROR_ENVELOPE_CODES.filter((code) => code !== "tinker_bridge_sigterm"))("%s", (code) => {
    const env = buildErrorEnvelope({ code });
    const words = [env.headline, env.explanation, ...(env.suggestedActions ?? [])].join(" ");
    expect(words.replace("the next turn will retry compaction", "")).not.toMatch(FREE_PROMISE);
    const pageSendsAgain = outcomeFromEnvelope(env).recoverable;
    if (PAGE.test(words)) {
      expect(pageSendsAgain).toBe(true);
    } else if (NOTHING.test(words)) {
      expect(pageSendsAgain).toBe(false);
    }
  });

  it("a memory kill names the page's countdown and what to do without one", () => {
    const env = buildErrorEnvelope({ raw: exitRaw("", { signal: "SIGKILL", code: "137" }) });
    expect(env.headline).toBe("Turn interrupted to free memory");
    expect(env.explanation).toMatch(PAGE);
    expect(env.explanation).toMatch(/If you see no countdown.*send "continue"/);
    expect(env.explanation).not.toMatch(FALSE_PROMISE);
  });

  it.each([
    "overloaded",
    "network_error",
    "timeout",
    "tinker_bridge_idle_timeout",
    "tinker_bridge_run_deadline",
    "tinker_bridge_fast_fail_init",
    "tinker_bridge_sigkill",
    "tinker_bridge_silent",
  ])("%s: the page may send it again, and the card says so", (code) => {
    const env = buildErrorEnvelope({ code });
    expect(env.explanation).toMatch(PAGE);
    expect(outcomeFromEnvelope(env).recoverable).toBe(true);
  });

  it.each(["tinker_bridge_nonzero_exit", "provider_generic", "incomplete_turn"])(
    "%s: nothing retries, and the card says so",
    (code) => {
      const env = buildErrorEnvelope({ code });
      expect(env.explanation).toMatch(/Nothing is retrying\. Send "continue"/);
      expect(outcomeFromEnvelope(env).recoverable).toBe(false);
    },
  );
});

describe("rate-limit envelopes only promise a retry that exists", () => {
  const raw = "You've hit your session limit · resets 12pm (Europe/Madrid)";

  it("makes no retry promise without retryScheduledAt", () => {
    const env = buildErrorEnvelope({ raw });
    expect(env.category).toBe("rate_limit");
    expect(JSON.stringify(env.suggestedActions)).not.toMatch(
      /automatic retry|retrying automatically/i,
    );
  });

  it("names the wall-clock time when a retry IS scheduled", () => {
    const at = Date.now() + 45 * 60_000;
    const d = new Date(at);
    const expected = `Retrying automatically at ${String(d.getHours()).padStart(2, "0")}:${String(
      d.getMinutes(),
    ).padStart(2, "0")}`;
    expect(buildErrorEnvelope({ raw, retryScheduledAt: at }).suggestedActions?.[0]).toBe(expected);
  });
});

// FORK 2026-10-05 — a usage limit that resets in hours or days blocks the conversation until the
// owner acts: `fatal`, by this file's own definition. Non-fatal, the weekly limit re-armed the client
// retry ladder and one prompt was re-sent 169 times on 2026-10-03.
describe("a usage window no retry can outlast makes the envelope fatal", () => {
  it("weekly, session and 5-hour limits are fatal; a per-minute burst is not", () => {
    const weekly = buildErrorEnvelope({
      raw: "You've hit your weekly limit · resets Oct 8, 6pm (Europe/Madrid)",
    });
    expect(weekly.category).toBe("rate_limit");
    expect(weekly.fatal).toBe(true);
    expect(buildErrorEnvelope({ raw: "You've hit your session limit · resets 3pm" }).fatal).toBe(
      true,
    );
    expect(buildErrorEnvelope({ raw: "429 Too Many Requests" }).fatal).toBe(false);
  });

  it("a caller's explicit fatal still wins", () => {
    expect(
      buildErrorEnvelope({ raw: "You've hit your weekly limit · resets 6pm", fatal: false }).fatal,
    ).toBe(false);
  });
});

// FORK 2026-12-22 (bug-log `error-card-on-a-channel`)
describe("a card in words, for a chat that draws none", () => {
  it("says what happened, and what to do without a page that sends again", () => {
    expect(plainErrorText({ headline: "Stopped." })).toBe("⚠️ Stopped.");
    for (const code of ERROR_ENVELOPE_CODES) {
      const card = buildErrorEnvelope({ code });
      const text = plainErrorText(card);
      expect(text.startsWith(`⚠️ ${card.headline}\n`)).toBe(true);
      expect(text).not.toMatch(/countdown|Tinker chat/);
    }
    expect(plainErrorText(buildErrorEnvelope({ raw: "fetch failed: ECONNRESET" }))).toContain(
      'Nothing is retrying. Send "continue"',
    );
  });

  it("is known for a failure by the outcome beside it, never by its text alone", () => {
    const card = buildErrorEnvelope({ raw: "fetch failed: ECONNRESET" });
    const failed = { outcome: outcomeFromEnvelope(card) };
    const words = plainErrorText(card);
    expect(isFailureReply({}, `__ERR_ENV__:${JSON.stringify(card)}`)).toBe(true);
    expect(isFailureReply(failed, words)).toBe(true);
    expect(isFailureReply(failed, `Two of three are sent.\n\n${words}`)).toBe(false); // it answered first
    expect(isFailureReply({}, words)).toBe(false);
  });
});

describe("envelope hygiene", () => {
  it("does not invent a details object for an unrelated error", () => {
    expect(buildErrorEnvelope({ raw: "401 authentication_error" }).details).toBeUndefined();
  });

  it("merges the kill cause into caller-supplied details instead of replacing them", () => {
    const env = buildErrorEnvelope({
      raw: exitRaw(REAL_ABORT_CAUSES.userStop),
      details: { source: "agent-runner", laneDepth: 2 },
    });
    expect(env.details?.source).toBe("agent-runner");
    expect(env.details?.laneDepth).toBe(2);
    expect(env.details?.killCause).toBe("user-abort");
  });
});

describe("provider safeguard refusal (2026-10-16)", () => {
  // Real producer string, gateway journal 2026-10-16 10:39 and 10:41.
  const raw =
    "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations. Claude Code can't respond to this message with Opus 5.5.";

  it("classifies as provider_safeguard, not provider_generic", () => {
    expect(classifyRawErrorMessage(raw)).toBe("provider_safeguard");
  });

  it("builds a fatal shield card that names the provider and never claims a retry", () => {
    const env = buildErrorEnvelope({ raw });
    expect(env.category).toBe("safeguard");
    expect(env.fatal).toBe(true);
    expect(env.headline).toMatch(/Anthropic's safety filter/);
    expect(env.explanation).toMatch(/not Amygdala/);
    expect(env.explanation).not.toMatch(/I'm retrying/);
  });
});

describe("a login that was renewed under a running turn (2026-12-21)", () => {
  it("is a cut turn, in the CLI's words and in the API's, and promises no retry", () => {
    for (const raw of [
      "Failed to authenticate: OAuth token revoked. Log in again.",
      '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}',
    ]) {
      expect(classifyRawErrorMessage(raw)).toBe("auth_token_revoked");
      const env = buildErrorEnvelope({ raw });
      expect(env.category).toBe("auth");
      expect(env.fatal).toBe(true);
      expect(`${env.headline} ${env.explanation}`).not.toMatch(/retrying/);
    }
    expect(classifyRawErrorMessage("401 Invalid authentication credentials")).toBe(
      "auth_401_invalid_credentials",
    );
  });
});
