import { beforeAll, beforeEach, expect, it } from "vitest";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedClassifyFailoverReason,
  mockedGlobalHookRunner,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let withPaidModelAdmission: typeof import("../paid-model-admission.js").withPaidModelAdmission;

beforeAll(async () => {
  ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  ({ withPaidModelAdmission } = await import("../paid-model-admission.js"));
});

beforeEach(() => {
  resetRunOverflowCompactionHarnessMocks();
  mockedGlobalHookRunner.hasHooks.mockReturnValue(false);
  mockedClassifyFailoverReason.mockReturnValue(null);
});

const CUT = { kind: "error", recoverable: true, headline: "Cut", source: "envelope" };

// bug id cut-job-filed-as-done: the worker that a restart kills ends its turn with a card in the text, and with no error.
it.each([
  ["a failure that ends like an answer", { outcome: CUT }, CUT],
  ["an answer", {}, undefined],
])("tells whether the last message is a failure: %s", async (_what, more, finalOutcome) => {
  const text = "One, two";
  mockedRunEmbeddedAttempt.mockResolvedValueOnce(
    makeAttemptResult({
      assistantTexts: [text],
      lastAssistant: {
        role: "assistant",
        stopReason: "stop",
        provider: "anthropic",
        model: "test-model",
        content: [{ type: "text", text }],
        usage: { input: 100, output: 5, totalTokens: 105 },
        ...more,
      } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
    }),
  );

  const runId = "run-final-outcome";
  const { meta } = await withPaidModelAdmission(runId, "anthropic/test-model", () =>
    runEmbeddedPiAgent({ ...overflowBaseRunParams, runId }),
  );

  expect(meta.error).toBeUndefined();
  expect(meta.finalOutcome).toEqual(finalOutcome);
});
