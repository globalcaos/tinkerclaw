import { describe, expect, it } from "vitest";
import { resolveEmbeddedRunFailureSignal } from "../agents/embedded-agent-runner/failure-signal.js";
import { detectCronDenialToken, resolveCronPayloadOutcome } from "./isolated-agent/helpers.js";

describe("detectCronDenialToken", () => {
  it("matches host denial markers case-sensitively", () => {
    expect(detectCronDenialToken("SYSTEM_RUN_DENIED: approval blocked")).toBe("SYSTEM_RUN_DENIED");
    expect(detectCronDenialToken("INVALID_REQUEST: denied")).toBe("INVALID_REQUEST");
    expect(detectCronDenialToken("system_run_denied: approval blocked")).toBeUndefined();
    expect(detectCronDenialToken("invalid_request: denied")).toBeUndefined();
  });

  it("matches model-narrated denial phrases case-insensitively", () => {
    expect(detectCronDenialToken("Approval Cannot Safely Bind this runtime command")).toBe(
      "approval cannot safely bind",
    );
    expect(detectCronDenialToken("The runtime denied the operation.")).toBe("runtime denied");
    expect(detectCronDenialToken("I could not run the script.")).toBe("could not run");
    expect(detectCronDenialToken("The command did not run to completion.")).toBe("did not run");
    expect(detectCronDenialToken("The request was denied by policy.")).toBe("was denied");
  });

  it("ignores empty and non-token text", () => {
    expect(detectCronDenialToken(undefined)).toBeUndefined();
    expect(
      detectCronDenialToken("The denied claim was reviewed, then the job succeeded."),
    ).toBeUndefined();
  });
});

describe("resolveCronPayloadOutcome", () => {
  it("uses the last non-empty non-error payload as summary and output", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "first" }, { text: " " }, { text: " last " }],
    });

    expect(result.summary).toBe("last");
    expect(result.outputText).toBe("last");
    expect(result.hasFatalErrorPayload).toBe(false);
  });

  it("returns a fatal error from the last error payload when no success follows", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        {
          text: "⚠️ 🛠️ Exec failed: /bin/bash: line 1: python: command not found",
          isError: true,
        },
      ],
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toContain("command not found");
    expect(result.summary).toContain("Exec failed");
  });

  it("treats transient error payloads as non-fatal when a later success exists", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        { text: "⚠️ ✍️ Write: failed", isError: true },
        { text: "Write completed successfully.", isError: false },
      ],
    });

    expect(result.hasFatalErrorPayload).toBe(false);
    expect(result.summary).toBe("Write completed successfully.");
  });

  it("treats trailing message delivery warnings as non-fatal when final assistant text exists", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "Draft output" }, { text: "⚠️ ✉️ Message failed", isError: true }],
      finalAssistantVisibleText: "Final cron report",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.hasFatalErrorPayload).toBe(false);
    expect(result.embeddedRunError).toBeUndefined();
    expect(result.pendingPresentationWarningError).toBe("⚠️ ✉️ Message failed");
    expect(result.summary).toBe("Final cron report");
    expect(result.outputText).toBe("Final cron report");
    expect(result.deliveryPayloads).toEqual([{ text: "Final cron report" }]);
  });

  it("keeps trailing canvas warnings fatal even when earlier assistant output exists", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "Saved report to disk." }, { text: "⚠️ 🖼️ Canvas failed", isError: true }],
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.pendingPresentationWarningError).toBeUndefined();
    expect(result.embeddedRunError).toBe("⚠️ 🖼️ Canvas failed");
    expect(result.deliveryPayloads).toEqual([{ text: "⚠️ 🖼️ Canvas failed", isError: true }]);
  });

  it("keeps standalone presentation warnings fatal when there is no cron output", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "⚠️ ✉️ Message failed", isError: true }],
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("⚠️ ✉️ Message failed");
    expect(result.deliveryPayloads).toEqual([{ text: "⚠️ ✉️ Message failed", isError: true }]);
  });

  it("keeps real trailing errors fatal even when earlier assistant output exists", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "Partial result" }, { text: "model provider unreachable", isError: true }],
      finalAssistantVisibleText: "Partial result",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("model provider unreachable");
    expect(result.outputText).toBe("model provider unreachable");
    expect(result.deliveryPayloads).toEqual([
      { text: "model provider unreachable", isError: true },
    ]);
  });

  it("keeps error payloads fatal when the run also reported a run-level error", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        { text: "Model context overflow", isError: true },
        { text: "Partial assistant text before error" },
      ],
      runLevelError: { kind: "context_overflow", message: "exceeded context window" },
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toContain("Model context overflow");
    expect(result.outputText).toBe("Model context overflow");
    expect(result.deliveryPayloads).toEqual([{ text: "Model context overflow", isError: true }]);
  });

  it("treats standalone run-level errors as fatal and synthesizes delivery", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [],
      runLevelError: { kind: "provider_error", message: "model provider unreachable" },
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("cron isolated run failed: model provider unreachable");
    expect(result.summary).toBe("cron isolated run failed: model provider unreachable");
    expect(result.outputText).toBe("cron isolated run failed: model provider unreachable");
    expect(result.synthesizedText).toBe("cron isolated run failed: model provider unreachable");
    expect(result.deliveryPayload).toEqual({
      text: "cron isolated run failed: model provider unreachable",
      isError: true,
    });
    expect(result.deliveryPayloads).toEqual([
      { text: "cron isolated run failed: model provider unreachable", isError: true },
    ]);
    expect(result.deliveryPayloadHasStructuredContent).toBe(false);
  });

  it("uses string run-level errors when no error payload exists", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: " " }],
      runLevelError: "rate limit exceeded",
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("cron isolated run failed: rate limit exceeded");
    expect(result.deliveryPayloads).toEqual([
      { text: "cron isolated run failed: rate limit exceeded", isError: true },
    ]);
  });

  it("falls back to run-level error kind without exposing arbitrary objects", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "Partial assistant text before failure" }],
      runLevelError: { kind: "retry_limit", detail: { provider: "example" } },
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("cron isolated run failed: retry_limit");
    expect(result.outputText).toBe("cron isolated run failed: retry_limit");
    expect(result.deliveryPayloads).toEqual([
      { text: "cron isolated run failed: retry_limit", isError: true },
    ]);
  });

  it("uses a generic run-level error for unrecognized objects", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [],
      runLevelError: { detail: { provider: "example" } },
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("cron isolated run failed");
    expect(result.deliveryPayloads).toEqual([{ text: "cron isolated run failed", isError: true }]);
  });

  it("does not let later success clear a run-level error", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        { text: "Temporary provider failure", isError: true },
        { text: "Partial success-looking text" },
      ],
      runLevelError: "retry limit exceeded",
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("Temporary provider failure");
    expect(result.outputText).toBe("Temporary provider failure");
    expect(result.deliveryPayloads).toEqual([
      { text: "Temporary provider failure", isError: true },
    ]);
  });

  it("truncates long summaries", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "a".repeat(2001) }],
    });

    expect(result.summary ?? "").toMatch(/…$/);
  });

  it("preserves all successful deliverable payloads when no final assistant text is available", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        { text: "line 1" },
        { text: "temporary error", isError: true },
        { text: "line 2" },
      ],
    });

    expect(result.deliveryPayloads).toEqual([{ text: "line 1" }, { text: "line 2" }]);
    expect(result.deliveryPayload).toEqual({ text: "line 2" });
  });

  it("prefers finalAssistantVisibleText for text-only announce delivery", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        { text: "section 1" },
        { text: "temporary error", isError: true },
        { text: "section 2" },
      ],
      finalAssistantVisibleText: "section 1\nsection 2",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.summary).toBe("section 1\nsection 2");
    expect(result.outputText).toBe("section 1\nsection 2");
    expect(result.synthesizedText).toBe("section 1\nsection 2");
    expect(result.deliveryPayloads).toEqual([{ text: "section 1\nsection 2" }]);
    expect(result.deliveryPayload).toEqual({ text: "section 2" });
  });

  it("keeps structured-content detection scoped to the last delivery payload", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ mediaUrl: "https://example.com/report.png" }, { text: "final text" }],
      finalAssistantVisibleText: "full final report",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.deliveryPayloads).toEqual([
      { mediaUrl: "https://example.com/report.png" },
      { text: "final text" },
    ]);
    expect(result.outputText).toBe("final text");
    expect(result.synthesizedText).toBe("final text");
    expect(result.deliveryPayloadHasStructuredContent).toBe(false);
  });

  it("returns only the last error payload when all payloads are errors", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        { text: "first error", isError: true },
        { text: "last error", isError: true },
      ],
      finalAssistantVisibleText: "Recovered final answer",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.outputText).toBe("last error");
    expect(result.deliveryPayloads).toEqual([{ text: "last error", isError: true }]);
    expect(result.deliveryPayload).toEqual({ text: "last error", isError: true });
  });

  it("keeps multi-payload direct delivery when finalAssistantVisibleText is not preferred", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "Working on it..." }, { text: "Final weather summary" }],
      finalAssistantVisibleText: "Final weather summary",
    });

    expect(result.outputText).toBe("Final weather summary");
    expect(result.deliveryPayloads).toEqual([
      { text: "Working on it..." },
      { text: "Final weather summary" },
    ]);
  });

  it("promotes narrated denial markers in summary text to fatal errors", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        {
          text: "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command",
        },
      ],
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe(
      'cron classifier: denial token "SYSTEM_RUN_DENIED" detected in summary',
    );
  });

  it("promotes narrated denial markers from final assistant visible text", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "Working on it..." }],
      finalAssistantVisibleText: "I could not run the requested script.",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.outputText).toBe("I could not run the requested script.");
    expect(result.embeddedRunError).toBe(
      'cron classifier: denial token "could not run" detected in summary',
    );
  });

  it("prefers typed failure signals over denial-token fallback", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "On it, retrying now." }],
      failureSignal: {
        kind: "execution_denied",
        source: "tool",
        toolName: "exec",
        code: "SYSTEM_RUN_DENIED",
        message: "SYSTEM_RUN_DENIED: approval required",
        fatalForCron: true,
      },
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe(
      "cron classifier: execution_denied failure from exec (SYSTEM_RUN_DENIED): SYSTEM_RUN_DENIED: approval required",
    );
    expect(result.summary).toBe("SYSTEM_RUN_DENIED: approval required");
    expect(result.outputText).toBe("SYSTEM_RUN_DENIED: approval required");
    expect(result.synthesizedText).toBe("SYSTEM_RUN_DENIED: approval required");
    expect(result.deliveryPayload).toEqual({
      text: "SYSTEM_RUN_DENIED: approval required",
      isError: true,
    });
    expect(result.deliveryPayloads).toEqual([
      { text: "SYSTEM_RUN_DENIED: approval required", isError: true },
    ]);
    expect(result.deliveryPayloadHasStructuredContent).toBe(false);
  });

  it("ignores non-fatal failure signal metadata", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "ordinary success" }],
      failureSignal: {
        kind: "execution_denied",
        source: "tool",
        message: "SYSTEM_RUN_DENIED: approval required",
        fatalForCron: false,
      },
    });

    expect(result.hasFatalErrorPayload).toBe(false);
    expect(result.embeddedRunError).toBeUndefined();
  });

  it("keeps structured error payload reasons ahead of denial-token reasons", () => {
    const result = resolveCronPayloadOutcome({
      payloads: [
        {
          text: "Exec failed before SYSTEM_RUN_DENIED could be retried",
          isError: true,
        },
      ],
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toBe("Exec failed before SYSTEM_RUN_DENIED could be retried");
  });
});

describe("denial wording in cron answers", () => {
  const ordinaryAnswers = [
    "News digest: the merger request was denied by the court.",
    "Mail digest: two ferries did not run because of fog.",
    "News digest: the city could not run its night buses.",
    "Release digest: the new runtime denied old plugin formats.",
    'News digest: "We could not run the night service," the operator said.',
    "I checked the harbor page, and two ferries did not run because of fog.",
    "The appeal was denied.",
    "Mail digest: your expense report was denied, a receipt is missing.",
    "The backup did not run into any errors.",
    "Copied 14 files, nothing was denied.",
    "**News digest**\n- The council approved the budget.\n- The merger request was denied by the court.",
    "📬 Mail digest (24 December)\n1. The landlord writes that the lift did not run over the weekend.\n2. Ana: dinner on Friday",
    "Release notes for Lumen 2: themes that the runtime denied before now open again.",
  ];

  describe.each([
    {
      source: "assistant text",
      toParams: (text: string) => ({ payloads: [{ text }] }),
    },
    {
      source: "finalAssistantVisibleText",
      toParams: (text: string) => ({
        payloads: [{ text: "Working on it..." }],
        finalAssistantVisibleText: text,
        preferFinalAssistantVisibleText: true,
      }),
    },
  ])("from $source", ({ toParams }) => {
    it.each(ordinaryAnswers)("delivers an ordinary answer as a successful run: %s", (text) => {
      const result = resolveCronPayloadOutcome(toParams(text));

      expect(result.hasFatalErrorPayload).toBe(false);
      expect(result.embeddedRunError).toBeUndefined();
      expect(result.summary).toBe(text);
      expect(result.outputText).toBe(text);
      expect(result.deliveryPayloads).toEqual([{ text }]);
    });

    it("reads a wrapped line as one sentence", () => {
      const text =
        "Mail digest: after the storm on Tuesday night the two island ferries\ndid not run because of fog.";
      const result = resolveCronPayloadOutcome(toParams(text));

      expect(result.hasFatalErrorPayload).toBe(false);
      expect(result.embeddedRunError).toBeUndefined();
      expect(result.deliveryPayloads).toEqual([{ text }]);
    });

    it("reads short status lines one by one", () => {
      const text =
        "Nightly status for the home server, 24 December:\nbackup did not run\nmail check ok";
      const result = resolveCronPayloadOutcome(toParams(text));

      expect(result.hasFatalErrorPayload).toBe(true);
      expect(result.embeddedRunError).toBe(
        'cron classifier: denial token "did not run" detected in summary',
      );
      expect(result.deliveryPayloads).toEqual([{ text }]);
    });

    it.each([
      ["could not run", "I could not run `df -h` on the backup disk."],
      ["could not run", "Could not run the nightly export: the disk is full."],
      ["could not run", "News digest: the appeal was denied. I could not run the mail check."],
      ["could not run", "Error: could not run the requested script."],
      ["could not run", "The agent could not run the backup script."],
      ["could not run", "The mail sync (folder 3) could not run."],
      ["could not run", "| Backup age | could not run |"],
      ["did not run", "The command did not run to completion."],
      ["did not run", "The nightly backup did not run."],
      ["did not run", "The news digest did not run, two sources were down."],
      ["was denied", "I tried to start the export, but it was denied."],
      ["was denied", "I tried the export twice, but each attempt was denied."],
      ["was denied", "`df -h` was denied."],
      ["was denied", "The command was denied by the approval system."],
      ["was denied", "The weather lookup was denied."],
      ["was denied", "The request was denied by policy."],
      ["runtime denied", "The runtime denied the operation."],
    ])('keeps "%s" fatal when the run reports its own failure: %s', (token, text) => {
      const result = resolveCronPayloadOutcome(toParams(text));

      expect(result.hasFatalErrorPayload).toBe(true);
      expect(result.embeddedRunError).toBe(
        `cron classifier: denial token "${token}" detected in summary`,
      );
      expect(result.outputText).toBe(text);
      expect(result.deliveryPayloads).toEqual([{ text }]);
    });

    // A bridge or CLI run may report no tool error, so its words can be the only sign of a failure.
    it.each([
      ["was denied", "The request to the tide service was denied with HTTP 403."],
      ["was denied", "News digest: the request was denied (HTTP 429), so there are no headlines."],
      ["was denied", "I asked for new mail, but the request was denied by the mail server."],
      ["was denied", "Access to the photo album was denied. The slideshow is unchanged."],
      ["was denied", "Moving the old archive was denied, so it is still in place."],
      ["was denied", "**Backup**\n**Reason:** write permission on the drive was denied."],
      ["was denied", "The last step, posting the chart, was denied by the channel settings."],
      ["did not run", "## Export\n**Result:** did not run\n**Last good export:** Monday"],
      ["did not run", "The nightly backup did **not** run."],
      ["could not run", "The collector could not run after the update and stopped."],
      ["could not run", 'The shell answered "could not run", so the chart is a day old.'],
      ["runtime denied", 'The download ended with "runtime denied", so there is no chart today.'],
      ["runtime denied", "Runtime denied both the upload and the second try."],
      [
        "did not run",
        "**News digest**\n- The council approved the budget.\n- Weather: the lookup did not run",
      ],
      [
        "was denied",
        "**Mail digest**\n- Two newsletters\n- A parcel arrives on Friday\n\nMarking them as read was denied.",
      ],
      [
        "could not run",
        "News digest: the harbor festival moves to May.\n\n_The sports part is missing, its feed could not run._",
      ],
      [
        "was denied",
        "News digest: the festival moves to May. The evening edition of the paper was denied.",
      ],
      [
        "did not run",
        "**News digest**\n- The council approved the budget.\n\n**Home**\n- The upstairs sprinklers did not run last night because a valve was stuck.",
      ],
      ["did not run", "The mail digest for Thursday did not run."],
      ["was denied", "Mail for the club was denied: the address is blocked."],
      ["did not run", "News digest: the translation did not run, so two articles are in German."],
      ["did not run", "Bad news: the nightly build did not run because the branch was locked."],
      // No source named, so it may be this run's own job.
      ["did not run", "The sprinklers did not run last night because a valve was stuck."],
      ["was denied", "GitHub says the push was denied because the branch is protected."],
    ])('keeps "%s" fatal when only the words report the failure: %s', (token, text) => {
      const result = resolveCronPayloadOutcome(toParams(text));

      expect(result.hasFatalErrorPayload).toBe(true);
      expect(result.embeddedRunError).toBe(
        `cron classifier: denial token "${token}" detected in summary`,
      );
      expect(result.outputText).toBe(text);
      expect(result.deliveryPayloads).toEqual([{ text }]);
    });

    it.each(["SYSTEM_RUN_DENIED", "INVALID_REQUEST", "approval cannot safely bind"])(
      "keeps the host marker %s fatal, also in a quote",
      (marker) => {
        const result = resolveCronPayloadOutcome(toParams(`Log digest: "${marker}" was logged.`));

        expect(result.hasFatalErrorPayload).toBe(true);
        expect(result.embeddedRunError).toBe(
          `cron classifier: denial token "${marker}" detected in summary`,
        );
      },
    );
  });

  it.each(ordinaryAnswers)(
    "keeps the same words fatal in an error before a good answer: %s",
    (text) => {
      const result = resolveCronPayloadOutcome({
        payloads: [{ text, isError: true }, { text: "All checks passed." }],
      });

      expect(result.hasFatalErrorPayload).toBe(true);
      expect(result.embeddedRunError).toContain("detected in payloads[0].text");
      expect(result.deliveryPayloads).toEqual([{ text: "All checks passed." }]);
    },
  );

  it.each([
    "SYSTEM_RUN_DENIED: approval required",
    "exec denied: allowlist miss",
    "exec denied: host=gateway security=deny",
    "exec denied: Cron runs cannot wait for interactive exec approval.",
    "UNAVAILABLE: SYSTEM_RUN_DISABLED: security=deny",
  ])("does not let a good answer hide a refused command: %s", (error) => {
    const result = resolveCronPayloadOutcome({
      payloads: [{ text: "All checks passed." }],
      failureSignal: resolveEmbeddedRunFailureSignal({
        trigger: "cron",
        lastToolError: { toolName: "exec", error },
      }),
      finalAssistantVisibleText: "All checks passed.",
      preferFinalAssistantVisibleText: true,
    });

    expect(result.hasFatalErrorPayload).toBe(true);
    expect(result.embeddedRunError).toContain(error);
    expect(result.deliveryPayloads).toEqual([{ text: error, isError: true }]);
  });
});
