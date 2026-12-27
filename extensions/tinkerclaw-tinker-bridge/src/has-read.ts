/**
 * FORK 2026-12-23 (bug id typed-in-prompt-lost-at-restart): what came to claude, and has its model got it? The prompt ledger asks it
 * after a restart (src/infra/bridge-reattach.ts `cameIn`).
 *
 * claude writes what comes in into its own file. A prompt typed into a running turn stands there first as a `queue-operation`: it
 * waits in the process for the end of a step, and is gone with that process.
 */
import fs from "node:fs";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { findClaudeTranscript } from "./evict-seam.js";
import { getLatestResumeSessionIdByOpenclawSessionId } from "./session-map.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

type CameIn = { text: string; read: boolean };

/** A line of claude's file, as far as it tells of something that came in. */
type Line = {
  type?: string;
  timestamp?: string;
  operation?: string;
  content?: unknown;
  attachment?: { type?: string; prompt?: unknown };
  message?: { content?: unknown };
};

/** Those lines alone are worth reading: the file of a long conversation has many megabytes. */
const TELLS = /"type":"(?:queue-operation|queued_command|user)"/;

/** The words of a prompt: the output of a tool, which is a line of the user, too, has none. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : "";
  }
  return content
    .map((b: { text?: unknown }) => (typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

function readLine(line: string, since: number): CameIn[] {
  let l: Line;
  try {
    l = JSON.parse(line) as Line;
  } catch {
    return []; // a kill cut it
  }
  if (!(Date.parse(l.timestamp ?? "") >= since)) {
    return [];
  }
  if (l.type === "queue-operation") {
    return l.operation === "enqueue" ? [{ text: textOf(l.content), read: false }] : [];
  }
  const content = l.type === "user" ? l.message?.content : l.attachment?.prompt;
  return [{ text: textOf(content), read: true }];
}

/** What came to the claude of this conversation since then. Undefined when it has no file, or that cannot be read. */
export function cameIn(sessionId: string, since: number): CameIn[] | undefined {
  const claude = getLatestResumeSessionIdByOpenclawSessionId(sessionId);
  const file = claude && findClaudeTranscript(claude);
  if (!file) {
    return undefined;
  }
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    return lines.filter((l) => TELLS.test(l)).flatMap((l) => readLine(l, since));
  } catch (err) {
    log.warn(`[has-read] ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

type Registry = { pending: Map<string, unknown>; cameIn?: typeof cameIn };

/** Core cannot import a plugin: it finds the function in its registry of turns that a restart has cut. */
export function publishCameIn(): void {
  const global = globalThis as Record<symbol, Registry | undefined>;
  const registry: Registry = (global[Symbol.for("openclaw.bridgeReattach")] ??= {
    pending: new Map(),
  });
  registry.cameIn = cameIn;
}
