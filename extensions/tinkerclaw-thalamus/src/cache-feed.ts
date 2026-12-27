// The cache ledger's feed (design doc section 8; paper P§3 "cache state").
//
// WHAT THIS IS FOR. The router can only price a switch honestly if it knows how much of each conversation is warm on
// each model. The counts come from the agent-event bus: every model call publishes `stream: "call"` events with the
// provider's own `input`, `cacheRead` and `cacheWrite` (`src/infra/call-telemetry.ts`). This turns those counts into
// the pure cache ledger of `thalamus-cache-ledger.ts`, from counts and never from guesses.
//
// WHICH RUNS. A call event does not say which model made it, so a run is registered first (`noteRun`) by whoever
// knows: the shadow router for embedded runs. Claude Code turns are not registered in D1 (design doc 3.1: that lane's
// calls are seen from the bridge in D2), so their events are ignored here rather than guessed at.

import {
  applyCallUsage,
  cachePolicyFor,
  EMPTY_CACHE_LEDGER,
  pruneLedger,
  type CacheLedger,
} from "openclaw/plugin-sdk/fork-thalamus";

export type LedgerHolder = { ledger: CacheLedger };
export const newLedgerHolder = (): LedgerHolder => ({ ledger: EMPTY_CACHE_LEDGER });

export type RunModel = { conversationKey: string; modelKey: string };

export type AgentEventLike = {
  runId: string;
  stream: string;
  ts: number;
  data: Record<string, unknown>;
};

export type CallEnd = {
  runId: string;
  callIndex: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  stopReason?: string;
  modelKey: string;
  /** FORK 2026-12-13 (role ledger): the lane's `send` mark for this call, when one was seen (cc-bridge sends one). */
  startedAt?: number;
  /** The producer's own time on the `end` event, when it carried one. */
  endedAt?: number;
  /**
   * FORK 2026-12-13 (role ledger, review finding 8): the counters as measured, null where no frame of THIS call carried
   * one. Prompt parts come from the `end` frame, else from the same call's `usage` frame (cc-bridge sends them at
   * message start and may close the call with a bare `end`). The numeric fields above keep their old 0 defaults for
   * the outcome path, which must not change.
   */
  usage: {
    input: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    output: number | null;
  };
  /** The `end` frame carried none of input, cacheRead, cacheWrite: the old feed dropped such a call. */
  closeOnly: boolean;
  /** The model the producer itself named on the `end` frame, when it named one. */
  observedModel?: string;
};

/**
 * The route key of the model that answered: the one the producer named, under the run's provider. A runner may fall back to
 * another model than the routed one, and that one earned the result. A dated or suffixed name of the same model is the route.
 */
export function answeredKey(e: Pick<CallEnd, "modelKey" | "observedModel">): string {
  const seen = e.observedModel?.replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  if (!seen || seen.startsWith("<")) return e.modelKey; // none named, or a placeholder such as `<synthetic>`
  const at = e.modelKey.indexOf("/") + 1;
  const id = e.modelKey.slice(at);
  // First: the route's own id may hold a slash (`openrouter/<vendor>/<model>`), which is no provider of its own.
  if (seen === id || e.observedModel === id) return e.modelKey;
  return seen.includes("/") ? seen : `${e.modelKey.slice(0, at)}${seen}`;
}

const MAX_RUNS = 256;
const MAX_SENDS = 1024;

const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

export function createCacheFeed(o: { holder: LedgerHolder; onCallEnd?: (e: CallEnd) => void }) {
  const runs = new Map<string, RunModel>();
  // FORK 2026-12-13: call start times by run and call index, so a call's real duration is end minus send. Kept for any
  // run, registered or not, because the send can arrive before the router notes the run; bounded like the run table.
  const sends = new Map<string, number>();
  // FORK 2026-12-13: each open call's prompt counters from its `usage` frame, joined to its `end` (bounded the same way).
  const usages = new Map<string, { input?: number; cacheRead?: number; cacheWrite?: number }>();

  const endCall = (
    evt: AgentEventLike,
    run: RunModel,
    input: number | undefined,
    cacheRead: number | undefined,
    cacheWrite: number | undefined,
    closeOnly: boolean,
  ): void => {
    const callIndex = count(evt.data.callIndex) ?? -1;
    const callKey = `${evt.runId}:${callIndex}`;
    const startedAt = sends.get(callKey);
    sends.delete(callKey);
    const frame = usages.get(callKey);
    usages.delete(callKey);
    const endedAt = count(evt.data.t);
    const output = count(evt.data.output);
    const observedModel =
      typeof evt.data.model === "string" && evt.data.model.trim()
        ? evt.data.model.trim()
        : undefined;
    o.onCallEnd?.({
      runId: evt.runId,
      callIndex,
      input: input ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      output: output ?? 0,
      ...(typeof evt.data.stopReason === "string" ? { stopReason: evt.data.stopReason } : {}),
      modelKey: run.modelKey,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      usage: {
        input: input ?? frame?.input ?? null,
        cacheRead: cacheRead ?? frame?.cacheRead ?? null,
        cacheWrite: cacheWrite ?? frame?.cacheWrite ?? null,
        output: output ?? null,
      },
      closeOnly,
      ...(observedModel ? { observedModel } : {}),
    });
  };

  return {
    noteRun(runId: string, m: RunModel): void {
      runs.delete(runId);
      runs.set(runId, m);
      while (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value as string);
    },

    forgetRun(runId: string): void {
      runs.delete(runId);
    },

    /** Fold one agent event into the ledger. Anything that is not a call event with counts is ignored. */
    handle(evt: AgentEventLike): void {
      if (evt.stream !== "call") return;
      const phase = evt.data.phase;
      if (phase === "send") {
        const idx = count(evt.data.callIndex);
        if (idx === undefined) return;
        sends.set(`${evt.runId}:${idx}`, count(evt.data.t) ?? evt.ts);
        while (sends.size > MAX_SENDS) sends.delete(sends.keys().next().value as string);
        return;
      }
      if (phase !== "usage" && phase !== "end") return;
      const run = runs.get(evt.runId);
      if (!run) return;
      const input = count(evt.data.input);
      const cacheRead = count(evt.data.cacheRead);
      const cacheWrite = count(evt.data.cacheWrite);
      const closeOnly = input === undefined && cacheRead === undefined && cacheWrite === undefined;
      const callKey = `${evt.runId}:${count(evt.data.callIndex) ?? -1}`;
      if (phase === "usage") {
        if (closeOnly) return;
        usages.delete(callKey);
        usages.set(callKey, { input, cacheRead, cacheWrite });
        while (usages.size > MAX_SENDS) usages.delete(usages.keys().next().value as string);
      }
      if (closeOnly) {
        // The cache ledger and the outcome path never saw a bare `end`; only the role ledger keeps the call now.
        if (phase === "end") endCall(evt, run, undefined, undefined, undefined, true);
        return;
      }
      o.holder.ledger = applyCallUsage(
        o.holder.ledger,
        {
          conversationKey: run.conversationKey,
          modelKey: run.modelKey,
          nowMs: evt.ts,
          input: input ?? 0,
          cacheRead: cacheRead ?? 0,
          cacheWrite: cacheWrite ?? 0,
        },
        cachePolicyFor(run.modelKey),
      );
      if (phase === "end") endCall(evt, run, input, cacheRead, cacheWrite, false);
    },

    prune(nowMs: number): void {
      o.holder.ledger = pruneLedger(o.holder.ledger, nowMs);
    },

    runCount: (): number => runs.size,
  };
}

export type CacheFeed = ReturnType<typeof createCacheFeed>;
