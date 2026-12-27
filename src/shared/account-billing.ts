export type BillingKind = "subscription" | "local" | "metered" | "unknown";
export type SeatRoute = "chatgpt" | "claude-cli" | "grok-cli";

// Only the server-side credential adapters may attest these observations. A model
// name, an OAuth-looking header or a quota from a different account is not proof.
export type SeatEvidence = {
  route: SeatRoute;
  account: string;
  fetchedAtMs: number;
  windows: readonly { usedPercent: number; resetAtMs?: number }[];
  error?: boolean;
  limitReached?: boolean;
  overageDisabled: boolean;
  /** Owner-approved Claude CLI extra usage, attested by the credential adapter. */
  extraUsage?: "available" | "exhausted";
};

export function billingRoute(provider: string, model?: string): BillingKind {
  if (/kimi/i.test(model ?? "")) return "metered";
  switch (provider.trim().toLowerCase()) {
    case "openai":
    case "google":
    case "deepinfra":
    case "openrouter":
    case "moonshot":
      return "metered";
    default:
      return "unknown";
  }
}

export function classifyAccountRoute(
  input: {
    provider: string;
    model?: string;
    endpoint?: string;
    auth?: "oauth" | "api-key" | "cli-login" | "grok-login";
    account?: string;
  },
  evidence?: SeatEvidence,
): BillingKind {
  if (billingRoute(input.provider, input.model) === "metered") return "metered";
  const provider = input.provider.trim().toLowerCase();
  let endpoint: URL | undefined;
  try {
    if (input.endpoint) endpoint = new URL(input.endpoint);
  } catch {
    return "unknown";
  }
  if (provider === "ollama" && endpoint && ["127.0.0.1", "[::1]"].includes(endpoint.hostname)) {
    return "local";
  }
  const seat =
    ((provider === "openai-codex" && endpoint?.origin === "https://chatgpt.com") ||
      (provider === "codex" && !endpoint)) &&
    input.auth === "oauth"
      ? "chatgpt"
      : provider === "claude-code" && !endpoint && input.auth === "cli-login"
        ? "claude-cli"
        : provider === "xai" &&
            endpoint?.origin === "https://cli-chat-proxy.grok.com" &&
            input.auth === "grok-login"
          ? "grok-cli"
          : undefined;
  if (
    input.auth === "api-key" &&
    ["anthropic", "openai-codex", "codex", "xai"].includes(provider)
  ) {
    return "metered";
  }
  return seat && evidence?.route === seat && input.account && evidence.account === input.account
    ? "subscription"
    : "unknown";
}

export type SeatAvailability = "available" | "exhausted" | "unverified";

/**
 * With paid extra usage switched on, a window that fills does not stop: the next turn is billed. So such a seat has
 * subscription room only up to this mark, the same one the LLM vault moves a seat at (FULL in llmvaultd.py).
 */
export const PAID_OVERFLOW_FULL_PERCENT = 97;

export function seatAvailability(
  evidence: SeatEvidence | undefined,
  nowMs: number,
  maxAgeMs: number,
): SeatAvailability {
  if (
    !evidence ||
    evidence.error ||
    // Overage off, or on by the owner's grant for this account (extraUsage). On without a grant is never room.
    (!evidence.overageDisabled && evidence.extraUsage !== "available") ||
    !Number.isFinite(evidence.fetchedAtMs) ||
    evidence.fetchedAtMs > nowMs ||
    nowMs - evidence.fetchedAtMs > maxAgeMs
  )
    return "unverified";
  // Not "exhausted": the seat can still run, on paid credit, and only the caller may decide to spend that.
  if (
    !evidence.overageDisabled &&
    (evidence.limitReached ||
      evidence.windows.some((w) => w.usedPercent >= PAID_OVERFLOW_FULL_PERCENT))
  ) {
    return "unverified";
  }
  if (
    evidence.limitReached ||
    evidence.windows.some(
      (w) => w.usedPercent === 100 && (w.resetAtMs === undefined || w.resetAtMs > nowMs),
    )
  ) {
    return "exhausted";
  }
  if (
    evidence.windows.length === 0 ||
    evidence.windows.some(
      (w) =>
        !Number.isFinite(w.usedPercent) ||
        w.usedPercent < 0 ||
        w.usedPercent > 100 ||
        w.resetAtMs == null ||
        !Number.isFinite(w.resetAtMs) ||
        w.resetAtMs <= nowMs,
    )
  )
    return "unverified";
  return "available";
}
