// The one door from the live-voice service to the mega-chat ticket CLI.
//
// Only the read calls the brief needs and the two actions a confirmed voice turn may run are allowed.
// `sweep` is refused on purpose: it moves the butler's own read watermark (SPEC.md). execFile, no shell.
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CLI = path.join(
  os.homedir(),
  "src/tinkerclaw/dist/extensions/tinkerclaw-megachat/cli/openclaw-ticket.mjs",
);

export function cliPath(env = process.env) {
  return env.LIVE_VOICE_TICKET_CLI || DEFAULT_CLI;
}

/** The argument lists this service may run, and nothing else. */
export function allowedArgs(args) {
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) return false;
  const [a, b] = args;
  if (a === "list") return args.length === 2 && b === "--json";
  if (a === "card" || a === "need")
    return args.length === 3 && b === "list" && args[2] === "--json";
  if (a === "read") return args.length === 3 && /^\d{1,2}$/.test(args[2]);
  if (a === "stop") return args.length === 2;
  if (a === "send") return args.length === 5 && args[3] === "--ask";
  return false;
}

/**
 * Run the ticket CLI as the mega-chat `root` (TC_SESSION_KEY). Resolves {code, stdout, stderr}; never rejects
 * for a non-zero exit, so callers decide what a failure means.
 */
export function runTicket(
  args,
  root,
  { cli = cliPath(), timeoutMs = 20_000, env = process.env } = {},
) {
  if (!allowedArgs(args)) return Promise.reject(new Error(`ticket call not allowed: ${args?.[0]}`));
  if (typeof root !== "string" || !root.startsWith("agent:")) {
    return Promise.reject(new Error("ticket call needs a mega-chat root key"));
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...env, TC_SESSION_KEY: root }, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}
