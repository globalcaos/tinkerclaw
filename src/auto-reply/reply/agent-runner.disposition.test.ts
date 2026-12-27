import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateContext } from "../templating.js";
import { armLedgerHandover, disarmLedgerHandover } from "./ledger-handover.js";
import type { QueueSettings } from "./queue.js";
import { createMockFollowupRun, createMockTypingController } from "./test-helpers.js";

// TINKER_UI_DESIGN_BIBLE/prompt-queue.md §7 step G2 — "report the disposition".
//
// CONTROL (recorded before the change): on the pre-G2 tree `GetReplyOptions` has no
// `onPromptDisposition`, so this file fails to type-check, and at runtime the four cases that
// expect a report fail (4 failed | 1 passed). The "reports NOTHING" case passes on both trees by
// construction: it pins the refusal half, that a false enqueue never claims a placement.

type SteerOpts = {
  onDeliveryLost?: (texts: string[], combined: string) => void;
  onDelivered?: (combined: string, mode?: string) => void;
};

const queueEmbeddedPiMessageMock = vi.fn(
  (_sessionId: string | undefined, _text: string, _opts?: SteerOpts) => false,
);
const enqueueFollowupRunMock = vi.fn((..._args: unknown[]) => true);
const createFollowupRunnerMock = vi.fn((..._args: unknown[]) => vi.fn(async () => undefined));

vi.mock("../../agents/embedded-agent-runner/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent-runner/runs.js")>()),
  queueEmbeddedPiMessage: (sessionId: string | undefined, text: string, opts?: SteerOpts) =>
    queueEmbeddedPiMessageMock(sessionId, text, opts),
}));

vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: (...args: unknown[]) => enqueueFollowupRunMock(...args),
}));

vi.mock("./followup-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./followup-runner.js")>()),
  createFollowupRunner: (...args: unknown[]) => createFollowupRunnerMock(...args),
}));

let runReplyAgent: typeof import("./agent-runner.js").runReplyAgent;

function makeParams(
  overrides: Partial<Parameters<typeof runReplyAgent>[0]> = {},
): Parameters<typeof runReplyAgent>[0] {
  return {
    commandBody: "hello",
    followupRun: createMockFollowupRun({ prompt: "hello", messageId: "idem-1" }),
    queueKey: "agent:main:tinker:t1",
    resolvedQueue: { mode: "steer-backlog" } as QueueSettings,
    shouldSteer: false,
    shouldFollowup: false,
    // Every disposition branch below is reachable only while a turn is already running.
    isActive: true,
    // Keep the ordinary liveness re-check from finalizing the follow-up queue inside the test.
    isRunActive: () => true,
    isStreaming: false,
    typing: createMockTypingController(),
    sessionCtx: {
      Provider: "webchat",
      Surface: "webchat",
      AccountId: "default",
      MessageSid: "idem-1",
    } as unknown as TemplateContext,
    defaultModel: "anthropic/claude",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
    ...overrides,
  };
}

describe("runReplyAgent reports the prompt disposition (prompt-queue.md G2 / PQ-8)", () => {
  beforeAll(async () => {
    ({ runReplyAgent } = await import("./agent-runner.js"));
  });

  beforeEach(() => {
    vi.resetAllMocks();
    queueEmbeddedPiMessageMock.mockReturnValue(false);
    enqueueFollowupRunMock.mockReturnValue(true);
    createFollowupRunnerMock.mockImplementation(() => vi.fn(async () => undefined));
  });

  it("reports 'steered', and what the running turn is given, when that accepts the prompt", async () => {
    queueEmbeddedPiMessageMock.mockReturnValue(true);
    const onPromptDisposition = vi.fn();

    const result = await runReplyAgent(
      makeParams({ shouldSteer: true, opts: { onPromptDisposition } }),
    );

    expect(result).toBeUndefined();
    expect(onPromptDisposition.mock.calls).toEqual([["steered", "hello"]]);
  });

  it.each([
    ["wake-on-finish", "wake-agent:main:tinker:work-123", true, "backlogged"],
    ["wake-on-finish", "wake-agent:main:tinker:work-123-r1", true, "backlogged"],
    ["Tinker UI", "typed-1", true, "steered"],
    ["wake-on-finish", "wake-agent:main:tinker:work-123", false, "steered"],
  ] as const)(
    "routes %s %s (ticket: %s) as %s during an active reply",
    async (sender, id, ticket, disposition) => {
      queueEmbeddedPiMessageMock.mockReturnValue(true);
      const onPromptDisposition = vi.fn();
      const line = "⟦AGENT:Garden⟧ turn finished, continue";
      const prompt = ticket ? `${line}\n⟦FROM⟧ agent:main:tinker:work` : line;
      const followupRun = createMockFollowupRun({ prompt, messageId: id });
      const params = makeParams({
        shouldSteer: true,
        shouldFollowup: true,
        followupRun,
        opts: { onPromptDisposition },
      });
      Object.assign(params.sessionCtx, { SenderName: sender, MessageSid: id, RawBody: prompt });
      await runReplyAgent(params);
      expect(onPromptDisposition.mock.calls.map(([d]) => d)).toEqual([disposition]);
      if (disposition === "backlogged") {
        expect(queueEmbeddedPiMessageMock).not.toHaveBeenCalled();
        expect(enqueueFollowupRunMock).toHaveBeenCalledTimes(1);
        expect(enqueueFollowupRunMock.mock.calls[0]?.[1]).toBe(followupRun);
      } else {
        expect(enqueueFollowupRunMock).not.toHaveBeenCalled();
      }
    },
  );

  // 2026-12-24 (s17 review round 3, item 1b): a wake the prompt ledger hands over as itself is armed
  // (ledger-handover.ts). In a `steer` or `steer-backlog` chat with a turn running it must wait for a turn of its
  // own: queued, never steered into the running turn. Unarmed, the same key steers as before.
  describe("an armed ledger handover during an active run", () => {
    const HANDOVER = "wake-agent:main:tinker:mxxe6ked-17980852";
    afterEach(() => disarmLedgerHandover(HANDOVER));

    it.each([
      ["steer", false],
      ["steer-backlog", true],
    ] as const)(
      "in `%s` mode it is queued, never steered, and reported backlogged",
      async (mode, shouldFollowup) => {
        armLedgerHandover(HANDOVER);
        // The running turn would accept it: only the guard keeps it out.
        queueEmbeddedPiMessageMock.mockReturnValue(true);
        const onPromptDisposition = vi.fn();
        const followupRun = createMockFollowupRun({
          prompt: "ticket 1 finished",
          messageId: HANDOVER,
        });
        const params = makeParams({
          resolvedQueue: { mode } as QueueSettings,
          shouldSteer: true,
          shouldFollowup,
          followupRun,
          opts: { onPromptDisposition },
        });
        Object.assign(params.sessionCtx, { MessageSid: HANDOVER });

        const result = await runReplyAgent(params);

        expect(result).toBeUndefined();
        expect(queueEmbeddedPiMessageMock).not.toHaveBeenCalled();
        expect(enqueueFollowupRunMock).toHaveBeenCalledTimes(1);
        expect(enqueueFollowupRunMock.mock.calls[0]?.[1]).toBe(followupRun);
        expect(onPromptDisposition.mock.calls).toEqual([["backlogged"]]);
      },
    );

    it.each([
      ["steer", false],
      ["steer-backlog", true],
    ] as const)("unarmed, the same key in `%s` mode steers", async (mode, shouldFollowup) => {
      queueEmbeddedPiMessageMock.mockReturnValue(true);
      const onPromptDisposition = vi.fn();
      const params = makeParams({
        resolvedQueue: { mode } as QueueSettings,
        shouldSteer: true,
        shouldFollowup,
        followupRun: createMockFollowupRun({ prompt: "ticket 1 finished", messageId: HANDOVER }),
        opts: { onPromptDisposition },
      });
      Object.assign(params.sessionCtx, { MessageSid: HANDOVER });

      await runReplyAgent(params);

      expect(queueEmbeddedPiMessageMock).toHaveBeenCalledTimes(1);
      expect(enqueueFollowupRunMock).not.toHaveBeenCalled();
      // A steer says which words it gave the turn (ee11d92094e), as the steer cases above expect.
      expect(onPromptDisposition.mock.calls).toEqual([["steered", "ticket 1 finished"]]);
    });
  });

  it("corrects to 'backlogged' when the steer delivery is lost and a follow-up is really queued", async () => {
    let steerOpts: SteerOpts | undefined;
    queueEmbeddedPiMessageMock.mockImplementation((_sessionId, _text, opts) => {
      steerOpts = opts;
      return true;
    });
    const onPromptDisposition = vi.fn();

    await runReplyAgent(makeParams({ shouldSteer: true, opts: { onPromptDisposition } }));
    expect(onPromptDisposition.mock.calls).toEqual([["steered", "hello"]]);

    // flushSteerBuffer runs behind a debounce timer in production; fire the registered fallback
    // directly so the correction is asserted without depending on that timing.
    steerOpts?.onDeliveryLost?.(["hello"], "hello");

    expect(enqueueFollowupRunMock).toHaveBeenCalledTimes(1);
    expect(onPromptDisposition.mock.calls).toEqual([["steered", "hello"], ["backlogged"]]);
  });

  it("reports 'backlogged' when the prompt is really queued behind the running turn", async () => {
    const onPromptDisposition = vi.fn();

    const result = await runReplyAgent(
      makeParams({ shouldFollowup: true, opts: { onPromptDisposition } }),
    );

    expect(result).toBeUndefined();
    expect(enqueueFollowupRunMock).toHaveBeenCalledTimes(1);
    expect(onPromptDisposition.mock.calls).toEqual([["backlogged"]]);
  });

  it("reports NOTHING when the enqueue is refused — an authoritative wrong answer is worse than none", async () => {
    // enqueueFollowupRun returns false for a message-id dedupe hit, for an item already in the
    // queue, and for a full queue under dropPolicy "new". Only the last actually discards the
    // prompt, and the boolean cannot tell them apart, so nothing may be claimed.
    enqueueFollowupRunMock.mockReturnValue(false);
    const onPromptDisposition = vi.fn();

    const result = await runReplyAgent(
      makeParams({ shouldFollowup: true, opts: { onPromptDisposition } }),
    );

    expect(result).toBeUndefined();
    expect(enqueueFollowupRunMock).toHaveBeenCalledTimes(1);
    expect(onPromptDisposition).not.toHaveBeenCalled();
  });

  it.each([
    ["steered into", { shouldSteer: true }],
    ["queued behind", { shouldFollowup: true }],
  ])("a prompt stopped before its turn began is not %s the next one's turn", async (_, how) => {
    queueEmbeddedPiMessageMock.mockReturnValue(true);
    const typing = createMockTypingController();
    const onPromptDisposition = vi.fn();
    const opts = { abortSignal: AbortSignal.abort(), onPromptDisposition };

    expect(await runReplyAgent(makeParams({ ...how, typing, opts }))).toBeUndefined();

    expect(queueEmbeddedPiMessageMock).not.toHaveBeenCalled();
    expect(enqueueFollowupRunMock).not.toHaveBeenCalled();
    expect(onPromptDisposition).not.toHaveBeenCalled();
    expect(typing.cleanup).toHaveBeenCalled();
  });

  it("reports 'dropped' when the queue policy refuses the turn outright", async () => {
    const onPromptDisposition = vi.fn();

    const result = await runReplyAgent(
      makeParams({ opts: { isHeartbeat: true, onPromptDisposition } }),
    );

    expect(result).toBeUndefined();
    expect(enqueueFollowupRunMock).not.toHaveBeenCalled();
    expect(onPromptDisposition.mock.calls).toEqual([["dropped"]]);
  });
});
