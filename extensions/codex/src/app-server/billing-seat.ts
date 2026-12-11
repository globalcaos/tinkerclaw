import { createHash } from "node:crypto";
import { setBillingSeatReader } from "openclaw/plugin-sdk/fork-usage-metrics";
import type { CodexAppServerClient } from "./client.js";
import { codexAppServerStartOptionsKey, resolveCodexAppServerRuntimeOptions } from "./config.js";
import {
  getSharedCodexAppServerClient,
  isCurrentSharedCodexAppServerClient,
} from "./shared-client.js";

const READ_OPTIONS = { timeoutMs: 5_000 };

export async function readCodexBillingSeat(client: CodexAppServerClient) {
  const { account } = await client.request("account/read", { refreshToken: false }, READ_OPTIONS);
  if (account?.type === "apiKey" || account?.type === "amazonBedrock") {
    return { route: { provider: "codex", auth: "api-key" as const } };
  }
  if (account?.type !== "chatgpt" || !account.email?.trim()) return;
  const limits = await client.request("account/rateLimits/read", undefined, READ_OPTIONS);
  const main = limits?.rateLimits;
  if (!main) return;
  const buckets = [
    main,
    ...Object.values(limits.rateLimitsByLimitId ?? {}).filter((b) => b != null),
  ];
  const windows = buckets.map((bucket) =>
    [bucket.primary, bucket.secondary].filter((w) => w != null),
  );
  const id = createHash("sha256").update(account.email.trim().toLowerCase()).digest("hex");
  const credits = main.credits;
  return {
    route: { provider: "codex", auth: "oauth" as const, account: id },
    evidence: {
      route: "chatgpt" as const,
      account: id,
      fetchedAtMs: Date.now(),
      overageDisabled:
        credits?.hasCredits === false &&
        credits.unlimited === false &&
        typeof credits.balance === "string" &&
        /^0(?:\.0+)?$/.test(credits.balance),
      error: windows.some((bucket) => bucket.length === 0),
      limitReached: buckets.some((bucket) => Boolean(bucket.rateLimitReachedType)),
      windows: windows.flat().map((w) => ({
        usedPercent: w.usedPercent,
        resetAtMs: w.resetsAt == null ? undefined : w.resetsAt * 1000,
      })),
    },
  };
}

export function createCodexBillingSeatService(resolvePluginConfig: () => unknown) {
  let cached:
    | {
        client: CodexAppServerClient;
        key: string;
        observation: Awaited<ReturnType<typeof readCodexBillingSeat>>;
      }
    | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unwatch: (() => void) | undefined;
  let stopped = false;
  let pending = false;
  let revision = 0;
  const resolveStart = () =>
    resolveCodexAppServerRuntimeOptions({ pluginConfig: resolvePluginConfig() }).start;

  const refresh = async () => {
    if (stopped || pending) return;
    pending = true;
    try {
      const startOptions = resolveStart();
      if (startOptions.transport === "websocket") {
        const url = new URL(startOptions.url ?? "");
        if (
          !["ws:", "wss:"].includes(url.protocol) ||
          !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
        )
          return;
      }
      const key = codexAppServerStartOptionsKey(startOptions);
      // Probe the configured runtime without applying any auth profile or evicting active turns.
      const client = await getSharedCodexAppServerClient({
        startOptions,
        timeoutMs: 5_000,
        preserveExistingClient: true,
      });
      if (stopped) return;
      unwatch?.();
      unwatch = client.addNotificationHandler((event) => {
        if (event.method === "account/updated") {
          revision++;
          cached = undefined;
        }
      });
      const observedRevision = revision;
      const observation = await readCodexBillingSeat(client);
      if (!stopped && revision === observedRevision) cached = { client, key, observation };
    } catch {
      cached = undefined;
    } finally {
      pending = false;
    }
  };

  return {
    id: "codex-billing-seat",
    async start() {
      setBillingSeatReader("codex", (endpoint) => {
        if (!cached || !isCurrentSharedCodexAppServerClient(cached.client)) return;
        const start = resolveStart();
        if (endpoint !== start.url || cached.key !== codexAppServerStartOptionsKey(start)) return;
        return cached.observation;
      });
      await refresh();
      if (!stopped) {
        timer = setInterval(() => void refresh(), 60_000);
        timer.unref();
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      unwatch?.();
      cached = undefined;
    },
  };
}
