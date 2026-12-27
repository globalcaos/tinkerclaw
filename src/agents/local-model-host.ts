// FORK 2026-12-20. Is the computer that runs a local model answering?
// FOR: 2026-12-20 17:33 and 18:38, a chat pinned to the Spark's Qwen4 made eight attempts at a laptop that had
//      gone off the network: eight empty rows, then a generic error. Nobody answered either prompt.
// HOW: before a turn on a pinned local model, ask the host for /api/version. When it does not answer, the prompt is
//      kept (gateway/prompt-ledger.ts) and runs on the SAME model when the host is back; the chat says so.
//      2026-12-21: a chat on a local model is not moved to another model unless a person picks one. The first
//      version answered such a turn with Auto when a cloud model had answered in the chat before.
// CHANGE: OPENCLAW_LOCAL_MODEL_STAND_IN=on brings that Auto stand-in back; =off skips the probe altogether.
import fs from "node:fs/promises";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("local-model-host");

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_TRIES = 2;
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;

/** In the failure text of a run whose local host was gone; the prompt ledger keeps such a prompt. */
export const LOCAL_MODEL_HOST_DOWN_COPY = "the computer that runs this local model did not answer";

/** Also read by the prompt ledger. This gateway notice is not an answer. */
export const LOCAL_MODEL_KEPT_NOTICE =
  "The computer that runs this chat's local model does not answer. Your prompt is kept and runs by itself on the same model within about two minutes of that computer coming back. It is not sent to another model; to have it answered now, pick one.";

/** The wording extensions/ollama/src/stream.ts throws, and the user copy made from it. */
export function isLocalModelHostDownError(text: string | undefined): boolean {
  const lower = (text ?? "").toLowerCase();
  return (
    lower.includes("local model host is unreachable") || lower.includes(LOCAL_MODEL_HOST_DOWN_COPY)
  );
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  );
}

/** Base URL of a model served by Ollama on our own machines; undefined for every other model. */
export function localModelBaseUrl(
  cfg: OpenClawConfig,
  provider: string,
  model: string,
): string | undefined {
  const entry = cfg.models?.providers?.[provider];
  const row = entry?.models?.find((m) => m.id === model);
  if ((row?.api ?? entry?.api) !== "ollama") {
    return undefined;
  }
  const baseUrl = (row as { baseUrl?: string } | undefined)?.baseUrl ?? entry?.baseUrl;
  try {
    return baseUrl && isPrivateHost(new URL(baseUrl).hostname) ? baseUrl : undefined;
  } catch {
    return undefined;
  }
}

async function answers(baseUrl: string): Promise<boolean> {
  for (let i = 0; i < PROBE_TRIES; i += 1) {
    try {
      const res = await fetch(new URL("/api/version", baseUrl), {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await res.body?.cancel();
      return true;
    } catch {
      // Refused, unreachable or silent: try once more, then call it down.
    }
  }
  return false;
}

/** True when a model of another provider has answered in this chat, read from the transcript's end. */
export async function chatHasCloudReply(
  sessionFile: string | undefined,
  localProvider: string,
): Promise<boolean> {
  if (!sessionFile) {
    return false;
  }
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(sessionFile, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    for (const line of buffer.toString("utf8").split("\n")) {
      if (!line.includes('"role":"assistant"')) {
        continue;
      }
      try {
        const provider = (JSON.parse(line) as { message?: { provider?: string } }).message
          ?.provider;
        // "openclaw" rows are the gateway's own notices, not a model's answer.
        if (provider && provider !== localProvider && provider !== "openclaw") {
          return true;
        }
      } catch {
        // The first line of the tail is usually cut.
      }
    }
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
  return false;
}

export type LocalModelHostState = "up" | "stand-in" | "keep-local";

export async function resolveLocalModelHostState(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
  sessionKey?: string;
  sessionFile?: string;
}): Promise<LocalModelHostState> {
  if (process.env.OPENCLAW_LOCAL_MODEL_STAND_IN === "off") {
    return "up";
  }
  const baseUrl = localModelBaseUrl(params.cfg, params.provider, params.model);
  if (!baseUrl || (await answers(baseUrl))) {
    return "up";
  }
  const state =
    process.env.OPENCLAW_LOCAL_MODEL_STAND_IN === "on" &&
    (await chatHasCloudReply(params.sessionFile, params.provider))
      ? "stand-in"
      : "keep-local";
  log.warn(
    `[local-host] down session=${params.sessionKey ?? "(none)"} model=${params.provider}/${params.model} ` +
      `host=${new URL(baseUrl).host} decision=${state}`,
  );
  return state;
}
