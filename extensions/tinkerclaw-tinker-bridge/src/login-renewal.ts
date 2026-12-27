/**
 * FORK 2026-12-21 (bug-log.md `login-renewal-kills-running-turns`): a turn that a login renewal cut goes on by itself.
 *
 * When a Claude login is renewed, the provider voids the old access token at once. A running CLI retries for about
 * 1.5 s after the first refusal, re-reading ~/.claude/.credentials.json, and then ends its turn with "OAuth token
 * revoked". 34 turns ended that way on one host between 2026-12-17 and 12-21, each one seconds after a renewal, and
 * each was filed as a finished turn. The vault's `--watch` client closes most of that gap; this module covers the rest.
 *
 * The refused request never reached the model and the CLI process is still alive, so the same session goes on with one
 * short prompt as soon as the new key is on disk (proven against a stand-in server with CLI 2.1.353).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CREDENTIALS_PATH } from "./defaults.js";
import type { CcStreamStdoutResult, CcUsage } from "./protocol.js";

/** How long a cut turn waits for the new key. The watcher needs under a second, a missed one the next kick. */
export const LOGIN_WAIT_MS = 60_000;
const POLL_MS = 250;
/** The vault client is asked at these moments of the wait: a renewal the vault has not published yet needs a second. */
const KICK_AT_MS = [0, 5_000, 20_000, 40_000];
/** A key written this shortly before the refusal is the renewed one: the CLI gave up just before it could read it. */
const FRESH_KEY_MS = 60_000;
/** Renewals are hours apart: a turn refused more often than this has a login problem, not a renewal. */
export const MAX_LOGIN_RESUMES = 3;

export const LOGIN_RENEWED_MESSAGE =
  "[System] The Claude login on this machine was renewed while you worked, and your last request was refused before the model saw it. The new login is in place and nothing you did is lost. Continue exactly where you stopped. If a subagent or background task of yours reported a failed login, start it again.";

const REVOKED_RE = /oauth (?:access )?token (?:has been )?revoked/i;

/** The CLI ended the turn because its access token was voided. Any other login error needs a person. */
export function isRevokedLoginResult(line: CcStreamStdoutResult): boolean {
  return line.is_error === true && REVOKED_RE.test(line.result ?? "");
}

/** The CLI's own refusal line of the top-level turn, which must not stand in the chat as an answer. */
export function isRevokedLoginNotice(line: unknown): boolean {
  const l = line as { type?: unknown; api_error?: unknown; parent_tool_use_id?: unknown };
  return l?.type === "assistant" && l.api_error === "token_revoked" && !l.parent_tool_use_id;
}

/** One result for a turn that ran in two parts: the last part's answer, both parts' cost. */
export function joinResults(
  first: CcStreamStdoutResult,
  last: CcStreamStdoutResult,
): CcStreamStdoutResult {
  const sum = (a?: number, b?: number) => (a ?? 0) + (b ?? 0);
  const usage = (key: keyof CcUsage) =>
    sum(first.usage?.[key] as number | undefined, last.usage?.[key] as number | undefined);
  return {
    ...last,
    num_turns: sum(first.num_turns, last.num_turns),
    duration_ms: sum(first.duration_ms, last.duration_ms),
    usage: {
      ...last.usage,
      input_tokens: usage("input_tokens"),
      output_tokens: usage("output_tokens"),
      cache_read_input_tokens: usage("cache_read_input_tokens"),
      cache_creation_input_tokens: usage("cache_creation_input_tokens"),
    },
  };
}

type LoginKey = { id: string; writtenAt: number };

/** The key on disk as a hash, for comparing only. Never logged. */
function keyOnDisk(file: string): LoginKey | null {
  try {
    const token = (
      JSON.parse(fs.readFileSync(file, "utf8")) as { claudeAiOauth?: { accessToken?: unknown } }
    ).claudeAiOauth?.accessToken;
    if (typeof token !== "string" || !token) {
      return null;
    }
    const id = createHash("sha256").update(token).digest("hex");
    return { id, writtenAt: fs.statSync(file).mtimeMs };
  } catch {
    return null; // missing, or caught between two writes: the next poll reads it
  }
}

let vaultCall: Promise<void> | null = null;

/**
 * One fetch by this host's vault client (tinkerclaw-llm-vault), when it has one. Its exit code proves nothing (a vault
 * with no room answers 0 and leaves the refused key in place): only another key in the file counts. A renewal
 * cuts many turns at once (13 at 10:29 on 12-20) and the vault limits calls per client, so they share the call.
 */
function askVaultClient(): Promise<void> {
  vaultCall ??= fetchFromVault().finally(() => {
    vaultCall = null;
  });
  return vaultCall;
}

function fetchFromVault(): Promise<void> {
  const client = path.join(os.homedir(), ".local/share/llm-vault/llmvault-fetch.py");
  const config = path.join(os.homedir(), ".config/llm-vault/client.json");
  if (!fs.existsSync(client) || !fs.existsSync(config)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile(
      "python3",
      ["-I", client, "--config", config, "--provider", "claude"],
      { timeout: 30_000 },
      () => resolve(),
    );
  });
}

export type LoginWaitDeps = {
  credentialsPath?: string;
  askVault?: () => Promise<void>;
  waitMs?: number;
  pollMs?: number;
};

/**
 * Wait until the login file holds a key this turn has not been refused on. Resolves with that key's id, or null when
 * none came in time or the turn was stopped. `triedKeys` are the ids this turn already went on with: another refusal
 * needs yet another key, so a login that is really dead cannot loop.
 */
export async function waitForRenewedLogin(
  params: { triedKeys: ReadonlySet<string>; signal?: AbortSignal },
  deps: LoginWaitDeps = {},
): Promise<string | null> {
  const file = deps.credentialsPath ?? CREDENTIALS_PATH;
  const askVault = deps.askVault ?? askVaultClient;
  const waitMs = deps.waitMs ?? LOGIN_WAIT_MS;
  const refusedAt = Date.now();
  const atRefusal = keyOnDisk(file);
  const kicks = [...KICK_AT_MS];
  let asking = false;
  while (!params.signal?.aborted) {
    const waited = Date.now() - refusedAt;
    const key = keyOnDisk(file);
    if (
      key &&
      !params.triedKeys.has(key.id) &&
      (key.id !== atRefusal?.id || refusedAt - key.writtenAt < FRESH_KEY_MS)
    ) {
      return key.id;
    }
    if (waited >= waitMs) {
      return null;
    }
    if (!asking && kicks.length > 0 && waited >= kicks[0]) {
      kicks.shift();
      asking = true;
      void askVault().then(() => {
        asking = false;
      });
    }
    await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? POLL_MS));
  }
  return null;
}
