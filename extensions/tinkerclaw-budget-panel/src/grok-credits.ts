type GrokCreditsConfig = {
  creditUsagePercent?: unknown;
  currentPeriod?: { type?: string; start?: string; end?: string };
  isUnifiedBillingUser?: boolean;
  monthlyLimit?: unknown;
  used?: unknown;
  productUsage?: unknown;
  onDemandCap?: { val?: unknown };
  onDemandUsed?: { val?: unknown };
  prepaidBalance?: { val?: unknown };
};

/** Read the included allowance from the credits ledger for this credential. */
export function grokCreditsUsagePercent(
  config: GrokCreditsConfig | undefined,
  nowMs: number,
): number | undefined {
  if (!config) return undefined;
  if (typeof config.creditUsagePercent === "number") return config.creditUsagePercent;

  // xAI's Grok Build client displays an omitted percentage as 0 when there is no
  // legacy balance to derive it from. For admission, limit this default to the
  // active unified weekly ledger with explicit zero overage and prepaid balances.
  const period = config.currentPeriod;
  if (
    config.creditUsagePercent === undefined &&
    config.isUnifiedBillingUser === true &&
    period?.type === "USAGE_PERIOD_TYPE_WEEKLY" &&
    Date.parse(period.start ?? "") <= nowMs &&
    Date.parse(period.end ?? "") > nowMs &&
    config.monthlyLimit === undefined &&
    config.used === undefined &&
    config.productUsage === undefined &&
    config.onDemandCap?.val === 0 &&
    config.onDemandUsed?.val === 0 &&
    config.prepaidBalance?.val === 0
  ) {
    return 0;
  }
  return undefined;
}
