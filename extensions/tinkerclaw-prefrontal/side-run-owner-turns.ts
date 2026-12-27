/**
 * FORK 2026-11-29: tell the side-run governor when an owner turn is being prepared.
 *
 * A side run (a reflection, a tutor, an explainer) must not start while the owner's own turn is preparing: both are
 * full agent runs on the gateway's one main thread, and the owner is the one waiting. Preparation runs from the
 * earliest hook that sees the turn to its first model call:
 *   - `message_received` for a Tinker web-chat message (fires before session set-up, but carries no run id; other
 *     channels are left out because many of their messages start no run at all);
 *   - `before_model_resolve` for every embedded run (run set-up has started);
 *   - `llm_input` / `model_call_started` end it (the model is called), and `agent_end` ends it in every case;
 *   - `agent_end` of an owner turn also opens the governor's owner-reading window (the owner reads the reply and
 *     usually types the next prompt within a minute).
 * The owner may send the next message while a turn still runs. Its mark is not that turn's to end, so the end of the
 * older turn sets it again.
 * A mark that nothing ends expires on its own (`ownerTurnMaxMs`). Side runs and automated sessions are never marked.
 */
import {
  isOwnerTurn,
  noteOwnerTurnPreparing,
  noteOwnerTurnEnded,
  noteOwnerTurnReady,
  sideRunKindOfRunId,
} from "openclaw/plugin-sdk/fork-side-runs";

type Ctx = { sessionKey?: string; runId?: string; trigger?: string; channelId?: string };
type HookApi = {
  on: (
    hook: string,
    handler: (event: unknown, ctx: Ctx) => void,
    opts?: { priority?: number },
  ) => void;
};

const WEBCHAT = "webchat";

export function registerSideRunOwnerTurns(api: HookApi): void {
  /** The run each session works on. */
  const currentRun = new Map<string, string>();
  /** A newer turn marked while `run` was the current one, until that newer turn reaches its model. */
  const newerTurn = new Map<string, { run: string; source: string }>();

  const mark = (source: string) => (_event: unknown, ctx: Ctx) => {
    if (!ctx?.sessionKey || !isOwnerTurn(ctx)) {
      return;
    }
    noteOwnerTurnPreparing(ctx.sessionKey, source);
    const run = currentRun.get(ctx.sessionKey);
    if (run && run !== ctx.runId) {
      newerTurn.set(ctx.sessionKey, { run, source });
    }
    if (ctx.runId) {
      currentRun.set(ctx.sessionKey, ctx.runId);
    }
  };
  const clear = (_event: unknown, ctx: Ctx) => {
    // A side run in the owner's session (an announce) must not end the owner's mark.
    if (!ctx?.sessionKey || sideRunKindOfRunId(ctx.runId)) {
      return;
    }
    noteOwnerTurnReady(ctx.sessionKey);
    if (ctx.runId) {
      currentRun.set(ctx.sessionKey, ctx.runId);
    }
    if (newerTurn.get(ctx.sessionKey)?.run !== ctx.runId) {
      newerTurn.delete(ctx.sessionKey);
    }
  };
  api.on("message_received", (event, ctx) => {
    if (ctx?.channelId === WEBCHAT) {
      mark("message_received")(event, ctx);
    }
  });
  // Highest priority: mark before any other plugin's model-resolve work.
  api.on("before_model_resolve", mark("before_model_resolve"), { priority: 1000 });
  api.on("llm_input", clear);
  api.on("model_call_started", clear);
  api.on("agent_end", (_event, ctx) => {
    if (!ctx?.sessionKey || sideRunKindOfRunId(ctx.runId)) {
      return;
    }
    if (isOwnerTurn(ctx)) {
      noteOwnerTurnEnded(ctx.sessionKey);
    } else {
      noteOwnerTurnReady(ctx.sessionKey);
    }
    if (currentRun.get(ctx.sessionKey) === ctx.runId) {
      currentRun.delete(ctx.sessionKey);
    }
    const newer = newerTurn.get(ctx.sessionKey);
    if (newer && newer.run === ctx.runId) {
      newerTurn.delete(ctx.sessionKey);
      noteOwnerTurnPreparing(ctx.sessionKey, newer.source);
    }
  });
}
