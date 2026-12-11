/**
 * The native-runner seam (design doc §3 M11): thin handlers that build the same hook-shaped payload the Claude Code hooks
 * send and call the runtime. Claude Code runs go through the hook scripts; this covers the gateway's own runner.
 *
 * Limits of this build, on purpose:
 *  - `context` notes cannot be delivered on this path yet (no channel back into the running turn); they are counted in
 *    status as `notesDropped`.
 *  - the end-of-turn handler records only; it never blocks (no send-back on the native path).
 *  - in shadow mode nothing here ever blocks.
 * Any error is logged and the tool call proceeds.
 */
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { HookAction } from "./hook-action.js";
import type { Runtime } from "./runtime.js";
import { runRecordOf } from "./transcript.js";

type NativeRuntime = Pick<Runtime, "decide" | "waitFor" | "mode" | "noteNotesDropped">;
type Block = { block: true; blockReason: string };

interface Ctx {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
}

/** The event's session if it names one, else a stable synthetic id for the agent. */
function sessionOf(ctx: unknown): string {
  const c = (ctx ?? {}) as Ctx;
  return c.sessionKey ?? c.sessionId ?? `native:${c.agentId ?? "main"}`;
}

/**
 * Internal one-shots (the tab namer, the slug generator, the WOULD HAVE explainer) run as `temp:*` sessions with no
 * tools and no chat. Jev skips them: on 2026-10-05 it was sending the tab namer's titles back as "unfinished", and it
 * would otherwise judge, flag and re-explain the explainer's own answers.
 */
function internal(ctx: unknown): boolean {
  return sessionOf(ctx).startsWith("temp:");
}

function lastAssistantText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown } | null;
    if (!m || m.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const text = m.content
        .map((p) => (p && typeof p === "object" ? (p as { text?: unknown }).text : undefined))
        .filter((t): t is string => typeof t === "string")
        .join("\n");
      return text || undefined;
    }
    return undefined;
  }
  return undefined;
}

async function toBlock(runtime: NativeRuntime, hook: HookAction): Promise<Block | undefined> {
  if (runtime.mode === "shadow") return undefined;
  switch (hook.kind) {
    case "deny":
      return { block: true, blockReason: hook.reason };
    case "wait": {
      const r = await runtime.waitFor(hook.interventionId, hook.timeoutMs);
      if (r.answer === "allow-once") return undefined;
      if (r.answer === "keep-held") return { block: true, blockReason: hook.onKeep };
      if (r.answer === "timeout") return { block: true, blockReason: hook.onTimeout };
      return { block: true, blockReason: r.text ?? hook.onKeep };
    }
    case "context":
      runtime.noteNotesDropped();
      return undefined;
    default:
      return undefined;
  }
}

/** A shadow decision still running after this long is logged: it no longer holds the call, so it would hang unseen. */
export const SLOW_SHADOW_DECIDE_MS = 60_000;

function recordInBackground(decision: Promise<unknown>, session: string, tool: unknown): void {
  const slow = setTimeout(() => {
    console.warn(
      `[amygdala] shadow pre-tool decision still running after ${SLOW_SHADOW_DECIDE_MS / 1000} s (session=${session} tool=${String(tool)})`,
    );
  }, SLOW_SHADOW_DECIDE_MS);
  slow.unref?.();
  decision.then(
    () => clearTimeout(slow),
    (err) => {
      clearTimeout(slow);
      console.error("[amygdala] native handler failed", err);
    },
  );
}

export function registerNativeHandlers(api: OpenClawPluginApi, runtime: NativeRuntime): void {
  api.on("before_tool_call", async (event, ctx) => {
    if (internal(ctx)) return undefined;
    const input = {
      session_id: sessionOf(ctx),
      tool_name: event.toolName,
      tool_input: event.params,
      tool_use_id: event.toolCallId,
    };
    // FORK 2026-10-22 (JarvisPi): in shadow mode the decision never changes the call (toBlock returns nothing),
    // yet the call waited for it. Twice in one chat the decision never came back, and the tool call hung until
    // the run timeout (three hours), then until the host's 10-minute hook bound named this plugin. The
    // decision is still recorded, in the background; the call goes on at once.
    if (runtime.mode === "shadow") {
      recordInBackground(runtime.decide("pre-tool", input), input.session_id, input.tool_name);
      return undefined;
    }
    try {
      // FORK 2026-12-05: the gateway's own runner awaits the whole decision, a stand-in judge's seconds included
      // (stand-in.ts), as it already awaits a hold.
      const r = await runtime.decide("pre-tool", input, undefined, undefined, {
        standIn: "inline",
      });
      return await toBlock(runtime, r.hook);
    } catch (err) {
      console.error("[amygdala] native handler failed", err);
      return undefined;
    }
  });

  api.on("after_tool_call", async (event, ctx) => {
    if (internal(ctx)) return;
    try {
      const r = await runtime.decide("post-tool", {
        session_id: sessionOf(ctx),
        tool_name: event.toolName,
        tool_input: event.params,
        tool_use_id: event.toolCallId,
        tool_response:
          event.error !== undefined ? { is_error: true, error: event.error } : event.result,
      });
      if (r.hook.kind === "context") runtime.noteNotesDropped();
    } catch (err) {
      console.error("[amygdala] native handler failed", err);
    }
  });

  api.on("agent_end", async (event, ctx) => {
    if (internal(ctx)) return;
    try {
      await runtime.decide(
        "stop",
        {
          session_id: sessionOf(ctx),
          last_assistant_message: lastAssistantText(event.messages),
        },
        undefined,
        runRecordOf(event.messages),
      );
    } catch (err) {
      console.error("[amygdala] native handler failed", err);
    }
  });
}
