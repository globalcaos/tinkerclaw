import { describe, expect, test } from "vitest";
import { buildErrorEnvelope } from "../fork/error-envelope.js";
import {
  buildEmptyResultReplyInstruction,
  describeAnnounceOutcome,
  EMPTY_RESULT_PLACEHOLDER,
} from "./subagent-announce-outcome.js";

// FORK 2026-09-07 (the architect, on the work tab) — the incident these pin.
//
// On 2026-09-03 a video-audit subagent ran for 3 SECONDS, spent 0 tokens
// (in 0 / out 0), and returned an EMPTY string. The announce path reported
// `status: completed successfully`, substituted the literal "(no output)" for the missing
// result, and then handed the parent this instruction:
//
//   "A completed subagent task is ready for user delivery. Convert the result above into
//    your normal assistant voice and send that user-facing update now."
//
// So a task that did nothing cost a full parent turn AND was announced as a success. The
// requested video-recording audit never ran, and nothing said so.
//
// An `ok` transport status means "the child process ended without erroring". It does NOT
// mean the child produced anything. Those are different facts and must read differently.
describe("describeAnnounceOutcome", () => {
  test("an ok status with no findings is NOT reported as success", () => {
    const out = describeAnnounceOutcome({ status: "ok", rawFindings: "" });
    expect(out.producedNoOutput).toBe(true);
    expect(out.statusLabel).not.toContain("successfully");
    expect(out.statusLabel).toContain("no output");
    // The placeholder still stands in for the body, so the event stays well-formed.
    expect(out.findings).toBe(EMPTY_RESULT_PLACEHOLDER);
  });

  test("whitespace-only findings count as no output", () => {
    for (const raw of ["   ", "\n", "\t\n  \n"]) {
      const out = describeAnnounceOutcome({ status: "ok", rawFindings: raw });
      expect(out.producedNoOutput).toBe(true);
    }
  });

  test("a run that ended on an error envelope is cut, not completed (login renewal, 2026-12-21)", () => {
    const raw = "Failed to authenticate: OAuth token revoked. Log in again.";
    const out = describeAnnounceOutcome({
      status: "ok",
      rawFindings: `__ERR_ENV__:${JSON.stringify(buildErrorEnvelope({ raw }))}`,
    });
    expect(out.statusLabel).toMatch(/^cut before it finished: Turn cut: the Claude login changed/);
    expect(out.findings).toContain("Its task is not done");
    expect(out.findings).toContain(raw);
    expect(out.findings).not.toContain("__ERR_ENV__");
    // text the turn had written before the cut stays with it; a turn a person stopped was not cut by an error
    const env = buildErrorEnvelope({ raw });
    const half = describeAnnounceOutcome({
      status: "ok",
      rawFindings: `Two of four files read.__ERR_ENV__:${JSON.stringify(env)}`,
    });
    expect(half.statusLabel).toMatch(/^cut before it finished/);
    expect(half.findings).toMatch(/^Two of four files read\./);
    const stopped = describeAnnounceOutcome({
      status: "ok",
      rawFindings: `Two.__ERR_ENV__:${JSON.stringify({ ...env, category: "interrupted" })}`,
    });
    expect(stopped.statusLabel).toBe("completed successfully");
    // an answer that only quotes the marker is an answer
    const quoted = describeAnnounceOutcome({
      status: "ok",
      rawFindings: "The log says __ERR_ENV__:{",
    });
    expect(quoted.statusLabel).toBe("completed successfully");
  });

  test("a real result keeps the existing success wording untouched", () => {
    const out = describeAnnounceOutcome({ status: "ok", rawFindings: "KNOW: 3 cameras wired." });
    expect(out.producedNoOutput).toBe(false);
    expect(out.statusLabel).toBe("completed successfully");
    expect(out.findings).toBe("KNOW: 3 cameras wired.");
  });

  // The non-ok ladder is pre-existing behaviour and must not shift: those statuses already
  // tell the truth, and an empty body on top of them adds nothing.
  test("timeout, error and unknown keep their labels and are not re-branded as empty", () => {
    expect(describeAnnounceOutcome({ status: "timeout", rawFindings: "" }).statusLabel).toBe(
      "timed out",
    );
    expect(
      describeAnnounceOutcome({ status: "error", rawFindings: "", error: "boom" }).statusLabel,
    ).toBe("failed: boom");
    expect(describeAnnounceOutcome({ status: "error", rawFindings: "" }).statusLabel).toBe(
      "failed: unknown error",
    );
    expect(describeAnnounceOutcome({ status: "unknown", rawFindings: "" }).statusLabel).toBe(
      "finished with unknown status",
    );
    for (const status of ["timeout", "error", "unknown"] as const) {
      expect(describeAnnounceOutcome({ status, rawFindings: "" }).producedNoOutput).toBe(false);
    }
  });
});

describe("buildEmptyResultReplyInstruction", () => {
  test("tells the parent to report the empty result and forbids inventing one", () => {
    const instruction = buildEmptyResultReplyInstruction("subagent task");
    expect(instruction).toContain("no output");
    expect(instruction).toMatch(/do not (invent|fabricate)/i);
    // The whole defect was the parent being told to dress nothing up as an update.
    expect(instruction).not.toContain("Convert the result above into your normal assistant voice");
  });

  test("names the announce type so a cron job does not read as a subagent", () => {
    expect(buildEmptyResultReplyInstruction("cron job")).toContain("cron job");
  });
});
