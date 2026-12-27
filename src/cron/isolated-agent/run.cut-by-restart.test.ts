import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildErrorEnvelope, plainErrorText } from "../../fork/error-envelope.js";
import { outcomeFromEnvelope } from "../../fork/turn-outcome.js";
import {
  clearGatewayShutdownState,
  noteGatewayStart,
  markGatewayShuttingDown,
} from "../../gateway/gateway-shutdown-state.js";
import { __testing as bridgeReattach, stopBridgeHeldTurn } from "../../infra/bridge-reattach.js";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import {
  dispatchCronDeliveryMock,
  loadRunCronIsolatedAgentTurn,
  resolveConfiguredModelRefMock,
  resolveCronPayloadOutcomeMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const ended = (meta: object, text: string, ...more: object[]) => ({
  result: {
    payloads: [{ text }, ...more],
    meta: { agentMeta: { usage: { input: 1, output: 1 } }, ...meta },
  },
  provider: "claude-code",
  model: "test-model",
  attempts: [],
});
/** As core ends a run from outside: no error, and what was written so far. */
const aborted = () => ended({ aborted: true }, "Half an answer");
const failed = () => ended({ error: { kind: "provider_error", message: "claude has gone" } }, "");
/** As the bridge ends the turn of a claude that the stop has killed: like an answer. */
const killed = (words: (card: ReturnType<typeof buildErrorEnvelope>) => string) => {
  const card = buildErrorEnvelope({
    raw: "claude subprocess exited (code=null signal=SIGTERM reason=[gateway shutdown])",
  });
  return ended({ finalOutcome: outcomeFromEnvelope(card) }, `Half an answer\n\n${words(card)}`);
};

// bug id cut-job-filed-as-done
describe("a job's run that ends while the gateway goes down", () => {
  setupRunCronIsolatedAgentTurnSuite();
  beforeEach(() => {
    // The model of the harness is paid by the token, and a job with such a model is refused before it runs.
    resolveConfiguredModelRefMock.mockReturnValue({ provider: "claude-code", model: "test-model" });
  });
  afterEach(() => {
    clearGatewayShutdownState();
    bridgeReattach.reset();
  });

  it.each([
    ["is aborted", async () => aborted()],
    ["comes back with an error", async () => failed()],
    [
      "ends in the words of a failure",
      async () => ended({}, "Half an answer", { text: "Claude has gone.", isError: true }),
    ],
    [
      "ends like an answer, with a card",
      async () => killed((card) => `__ERR_ENV__:${JSON.stringify(card)}`),
    ],
    ["ends like an answer, in words", async () => killed(plainErrorText)],
    [
      "throws",
      async () => {
        throw new Error("claude has gone");
      },
    ],
  ])("has been cut when it %s", async (_how, run) => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(run);

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(result).toMatchObject({ status: "error", cutByRestart: true });
  });

  // bug id cut-run-ends-after-the-next-start
  it.each([
    ["is aborted", aborted],
    ["comes back with an error", failed],
  ])(
    "has been cut when it %s after the next gateway in this process has begun",
    async (_how, end) => {
      markGatewayShuttingDown();
      runWithModelFallbackMock.mockImplementationOnce(async () => {
        noteGatewayStart();
        return end();
      });

      const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

      expect(result).toMatchObject({ status: "error", cutByRestart: true });
      expect(dispatchCronDeliveryMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["what an aborted run had written", aborted],
    ["the failure of a run that is done once more", failed],
    ["the words in which the bridge tells that its claude is gone", () => killed(plainErrorText)],
  ])("does not deliver %s", async (_what, end) => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => end());

    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(dispatchCronDeliveryMock).not.toHaveBeenCalled();
  });

  it("has not been cut when it has answered", async () => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => ended({}, "The report"));

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(result.status).toBe("ok");
    expect(result.cutByRestart).toBeUndefined();
  });

  it("has not been cut when it has answered, and the answer tells of a refusal", async () => {
    const real = await vi.importActual<typeof import("./helpers.js")>("./helpers.js"); // the stand-in knows no such words
    resolveCronPayloadOutcomeMock.mockImplementation(real.resolveCronPayloadOutcome);
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () =>
      ended({}, "The nightly backup did not run: the disk is full."),
    );

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(result.cutByRestart).toBeUndefined();
    expect(dispatchCronDeliveryMock).toHaveBeenCalledTimes(1);
  });

  it("has not been cut when it has answered, and only the answer was not delivered", async () => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => ended({}, "The report"));
    dispatchCronDeliveryMock.mockImplementationOnce(({ withRunSession }) => ({
      result: withRunSession({ status: "error", error: "chat not found", deliveryAttempted: true }),
      delivered: false,
      deliveryAttempted: true,
    }));

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(result).toMatchObject({ status: "error", error: "chat not found" });
    expect(result.cutByRestart).toBeUndefined();
  });

  const oneShot = () => {
    const schedule = { kind: "at", at: "2026-12-23T16:00:00.000Z" };
    return makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob({ schedule }) });
  };

  it("has not been cut when a one-shot fails: only its failure is tried again", async () => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => failed());

    expect((await runCronIsolatedAgentTurn(oneShot())).cutByRestart).toBeUndefined();
    expect(dispatchCronDeliveryMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is aborted", aborted],
    ["loses its claude and ends like an answer", () => killed(plainErrorText)],
  ])("has been cut when a one-shot %s: it does not count as done", async (_how, end) => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => end());

    const result = await runCronIsolatedAgentTurn(oneShot());

    expect(result).toMatchObject({ status: "error", cutByRestart: true });
  });

  it.each([
    ["the job's chat, the only one in the list", (key: string) => key.split(":run:")[0]],
    ["the run's own chat", (key: string) => key],
  ])("has not been cut when the user has stopped it in %s", async (_where, chatOf) => {
    const { sessionKey = "" } = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => {
      stopBridgeHeldTurn(chatOf(sessionKey), "runs");
      return aborted();
    });

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(sessionKey).toContain(":run:");
    expect(result.cutByRestart).toBeUndefined();
  });

  it("has not been cut in a chat of the job's own choice: recovery goes on with it there", async () => {
    markGatewayShuttingDown();
    runWithModelFallbackMock.mockImplementationOnce(async () => aborted());

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ sessionKey: "garden" }),
    );

    expect(result.cutByRestart).toBeUndefined();
  });

  it("has not been cut when no restart is under way", async () => {
    runWithModelFallbackMock.mockImplementationOnce(async () => {
      throw new Error("the provider is down");
    });

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    expect(result).toMatchObject({ status: "error", error: "Error: the provider is down" });
    expect(result.cutByRestart).toBeUndefined();
  });
});
