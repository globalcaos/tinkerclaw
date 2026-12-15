type QuotaWindow = { used_percent?: number; reset_at?: number };

type CodexUsage = {
  credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string | number };
  rate_limit?: {
    limit_reached?: boolean;
    primary_window?: QuotaWindow;
    secondary_window?: QuotaWindow;
  };
};

export function codexSubscriptionEvidence(data: CodexUsage, account: string, fetchedAtMs: number) {
  const credits = data.credits;
  const rate = data.rate_limit;
  if (
    credits?.has_credits !== false ||
    credits.unlimited !== false ||
    !/^0(?:\.0+)?$/.test(String(credits.balance)) ||
    typeof rate?.limit_reached !== "boolean" ||
    !rate.primary_window
  ) {
    return;
  }
  const windows = [rate.primary_window];
  if (rate.secondary_window != null) windows.push(rate.secondary_window);
  return {
    route: "chatgpt" as const,
    account,
    fetchedAtMs,
    overageDisabled: true,
    limitReached: rate.limit_reached,
    windows: windows.map((window) => ({
      usedPercent: window.used_percent ?? Number.NaN,
      resetAtMs: typeof window.reset_at === "number" ? window.reset_at * 1000 : undefined,
    })),
  };
}
