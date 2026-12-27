// FORK 2026-12-17 — browser self-recovery (a call that works when the owner simply retries it is a failure the
// agent should have recovered from on its own). Pure policy for the Chrome MCP (existing-session) path: which
// failures are worth a retry, which actions may be repeated, and the one log line per failure.
//
// Evidence that shaped it (journal 2026-12-15..17, transcripts 7 days): 21 failures in 147 calls,
// 17 of them timeouts. They came in cascades on one tab: an async evaluate that never resolved held
// the chrome-devtools-mcp session (it runs one call at a time), the outer 65 s timer gave up, the
// stuck session stayed cached, and every later call on it timed out too. A manual retry worked only
// after something else happened to reset the session.

export type BrowserFailureKind =
  | "timeout" // a call or an attach ran out of time
  | "transport_closed" // the MCP subprocess, its CDP socket or the relay went away
  | "connect_failed" // could not attach: relay down, Chrome not up yet, subprocess failed to start
  | "stale_target" // the tab id no longer exists
  | "aborted" // the caller cancelled; never retried
  | "tool_error"; // the page answered with an error (bad selector, script threw): permanent

const TRANSIENT_KINDS = new Set<BrowserFailureKind>([
  "timeout",
  "transport_closed",
  "connect_failed",
]);

function messageOf(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name} ${err.message}`;
  }
  return String(err);
}

export function classifyBrowserFailure(err: unknown): BrowserFailureKind {
  const name = err instanceof Error ? err.name : "";
  const msg = messageOf(err).toLowerCase();
  if (
    name === "BrowserTabNotFoundError" ||
    /no page (found )?with id|tab not found|selected page has been closed/.test(msg)
  ) {
    return "stale_target";
  }
  if (
    name === "BrowserProfileUnavailableError" ||
    /attach failed|econnrefused|failed to fetch|not reachable|spawn .*enoent|did not expose/.test(
      msg,
    )
  ) {
    return "connect_failed";
  }
  if (/timed out|timeout/.test(msg)) {
    return "timeout";
  }
  if (
    /connection closed|not connected|transport closed|epipe|econnreset|connection reset|socket hang up|websocket closed|target closed|session closed|extension disconnected|browser disconnected|-32000/.test(
      msg,
    )
  ) {
    return "transport_closed";
  }
  if (name === "AbortError" || /\baborted\b|cancell?ed/.test(msg)) {
    return "aborted";
  }
  return "tool_error";
}

export function isTransientBrowserFailure(kind: BrowserFailureKind): boolean {
  return TRANSIENT_KINDS.has(kind);
}

// Chrome MCP tools that only read the page, or leave it in the same state when run twice. A
// failure after one of these was sent can be repeated safely. Everything else (click, fill, type,
// press_key, evaluate_script, drag, upload, navigate, new/close page, dialogs) may already have
// acted on the page, so it is reported, never repeated blind.
const REPEAT_SAFE_TOOLS = new Set([
  "list_pages",
  "take_snapshot",
  "take_screenshot",
  "list_console_messages",
  "get_console_message",
  "list_network_requests",
  "get_network_request",
  "select_page",
  "resize_page",
  "wait_for",
  "hover",
]);

export function isRepeatSafeChromeMcpTool(name: string): boolean {
  return REPEAT_SAFE_TOOLS.has(name);
}

export const BROWSER_RECOVER_MAX_ATTEMPTS = 3;
// Waits before attempt 2 and 3. Chrome restarts in 5 s (pi-chromium RestartSec) and the extension
// reconnects to the relay with a 1 s → 15 s backoff, so the last wait covers a quick restart.
export const BROWSER_RECOVER_BACKOFF_MS = [400, 2_500] as const;

export function browserRecoverDelayMs(attempt: number): number {
  return (
    BROWSER_RECOVER_BACKOFF_MS[Math.min(attempt - 1, BROWSER_RECOVER_BACKOFF_MS.length - 1)] ?? 0
  );
}

export type BrowserRecoverPhase = "attach" | "call";

export type BrowserRecoverDecision = "retry" | "give_up" | "not_repeated";

// Decides what to do with a failure. `phase` says whether the request reached the browser:
// an attach failure happened before anything was sent, so it is always safe to try again.
export function decideBrowserRecovery(params: {
  kind: BrowserFailureKind;
  phase: BrowserRecoverPhase;
  tool: string;
  repeatSafe?: boolean;
  attempt: number;
  maxAttempts?: number;
}): BrowserRecoverDecision {
  const max = params.maxAttempts ?? BROWSER_RECOVER_MAX_ATTEMPTS;
  if (!isTransientBrowserFailure(params.kind)) {
    return "give_up";
  }
  const safe =
    params.phase === "attach" ||
    params.repeatSafe === true ||
    isRepeatSafeChromeMcpTool(params.tool);
  if (!safe) {
    return "not_repeated";
  }
  return params.attempt < max ? "retry" : "give_up";
}

function quote(value: string): string {
  return JSON.stringify(value.replace(/\s+/g, " ").slice(0, 240));
}

// One line per failure and per recovery attempt. `source` names the caller so the next
// reproduction says which code path hit it.
export function formatBrowserRecoverLine(fields: {
  kind: BrowserFailureKind | "ok";
  attempt: number;
  maxAttempts?: number;
  action: string;
  source: string;
  profile?: string;
  phase?: BrowserRecoverPhase | "outer";
  outcome: string;
  delayMs?: number;
  ms?: number;
  error?: unknown;
}): string {
  const parts = [
    `[browser-recover] kind=${fields.kind}`,
    `attempt=${fields.attempt}/${fields.maxAttempts ?? BROWSER_RECOVER_MAX_ATTEMPTS}`,
    `action=${fields.action}`,
    `source=${fields.source}`,
  ];
  if (fields.profile) parts.push(`profile=${fields.profile}`);
  if (fields.phase) parts.push(`phase=${fields.phase}`);
  parts.push(`outcome=${fields.outcome}`);
  if (fields.delayMs !== undefined) parts.push(`delayMs=${fields.delayMs}`);
  if (fields.ms !== undefined) parts.push(`ms=${fields.ms}`);
  if (fields.error !== undefined) {
    parts.push(
      `err=${quote(fields.error instanceof Error ? fields.error.message : String(fields.error))}`,
    );
  }
  return parts.join(" ");
}
