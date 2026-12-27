/**
 * The quota poll as the panel sees it: the real plugin entry, a scripted `fetch`, and
 * `budget.usage` as the reader. A vendor that fails or answers late must not be published as
 * "nothing used", and must not be asked twice at the same time.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getBillingRouteView, setUsageSnapshot } from "openclaw/plugin-sdk/fork-usage-metrics";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import register, { setGoogleServiceAccountFile } from "../index.js";
import { readReports, VAULT_DIR } from "./claude-accounts.js";

// The real one still runs. Wrapped, it shows what the panel published last.
vi.mock("openclaw/plugin-sdk/fork-usage-metrics", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("openclaw/plugin-sdk/fork-usage-metrics")>();
  return { ...sdk, setUsageSnapshot: vi.fn(sdk.setUsageSnapshot) };
});
const published = () => vi.mocked(setUsageSnapshot).mock.lastCall?.[0];

const MIN = 60_000;
const GOOGLE_TOKEN = "oauth2.googleapis.com";
type Handler = (arg: {
  params: Record<string, unknown>;
  respond: (ok: boolean, result?: unknown, error?: unknown) => void;
}) => unknown;
type UsageReply = {
  gemini: { rpm_used: number; rpm_limit: number; rpd_used: number; rpd_limit: number } | null;
  openaiCosts?: { monthSpend: number; dailyBreakdown: Array<{ date: string; amount: number }> };
  copilot?: { premium_used_pct?: number | null; chat_used_pct?: number | null };
  chatgpt: { models: Record<string, { utilization_pct: number }> };
  claude: {
    account?: string;
    fetchedAt?: string;
    limits: { seven_day: { utilization: number } };
  };
};

let home: string;
let logs: string[];
/** Per host: how it answers. Anything not named is down. */
let hosts: Record<string, (url: string, init?: RequestInit) => Promise<Response> | Response>;
let asked: string[];
// The plugin's vendor caches live as long as the process, so every test starts a day later.
let clock = Date.parse("2026-12-01T12:00:00Z");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const askedCount = (host: string) => asked.filter((h) => h === host).length;

/** Lets promise chains and real file reads finish without moving the fake clock. */
async function settle() {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

function start(pluginConfig: Record<string, unknown> = {}) {
  const methods = new Map<string, Handler>();
  register({
    config: {},
    pluginConfig,
    log: { info: (line: string) => logs.push(line) },
    registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
    registerHttpRoute: () => {},
    registerTool: () => {},
  } as never);
  return async (
    params: Record<string, unknown> = {},
    method = "budget.usage",
  ): Promise<UsageReply> => {
    let reply: UsageReply | undefined;
    void methods.get(method)!({
      params,
      respond: (ok, result, error) => {
        if (!ok) {
          throw new Error(JSON.stringify(error));
        }
        reply = result as UsageReply;
      },
    });
    await settle();
    // Nothing published yet: the call waits up to 10 s for the first poll.
    if (!reply) {
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
    }
    if (!reply) {
      throw new Error("budget.usage did not answer");
    }
    return reply;
  };
}

beforeEach(() => {
  clock += 24 * 60 * MIN;
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: clock,
  });
  home = mkdtempSync(path.join(tmpdir(), "budget-poll-"));
  mkdirSync(path.join(home, ".openclaw", "workspace", "memory"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
  vi.stubEnv("OPENAI_ADMIN_API_KEY", "");
  vi.stubEnv("BUDGET_PANEL_GOOGLE_SA_FILE", "");
  logs = [];
  asked = [];
  hosts = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const { hostname } = new URL(String(input));
      asked.push(hostname);
      return (await hosts[hostname]?.(String(input), init)) ?? new Response("", { status: 503 });
    }),
  );
});

afterEach(() => {
  setGoogleServiceAccountFile(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** The gateway's own login store, holding invented tokens: profile id → its provider and token. */
function logins(profiles: Record<string, { provider: string; token: string }>) {
  const dir = path.join(home, ".openclaw", "agents", "main", "agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: Object.fromEntries(
        Object.entries(profiles).map(([id, login]) => [id, { type: "token", ...login }]),
      ),
    }),
  );
}

const sentLogin = (init?: RequestInit) => new Headers(init?.headers).get("authorization");

/** A Gemini setup with a generated key; the token is granted unless a test says otherwise. */
function configureGemini(): Record<string, unknown> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = path.join(home, "service-account.json");
  writeFileSync(
    file,
    JSON.stringify({
      client_email: "poller@example.iam.gserviceaccount.com",
      project_id: "example-project",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  );
  writeFileSync(
    path.join(home, ".openclaw", "workspace", "memory", "gemini-usage.json"),
    JSON.stringify({ models: { "gemini-pro": { rate_limits: { rpd: 1000, rpm: 15 } } } }),
  );
  hosts[GOOGLE_TOKEN] = () => json({ access_token: "example-token" });
  return { googleServiceAccountFile: file };
}

describe("Gemini quota", () => {
  const MONITORING = "monitoring.googleapis.com";
  const requests = (count: number) =>
    json({ timeSeries: [{ points: [{ value: { int64Value: String(count) } }] }] });

  it("reports the counted requests", async () => {
    const config = configureGemini();
    hosts[MONITORING] = () => requests(250);

    const usage = await start(config)();
    expect(usage.gemini).toMatchObject({ rpd_used: 250, rpd_limit: 1000 });
  });

  it.each([403, 429, 503])(
    "has no reading, rather than nothing used, when monitoring answers HTTP %i",
    async (status) => {
      const config = configureGemini();
      hosts[MONITORING] = () => new Response("", { status });

      const usage = await start(config)();
      expect(askedCount(MONITORING)).toBeGreaterThan(0);
      // 0 used of 1000 reads as free headroom.
      expect(usage.gemini).toBeNull();
      expect(logs.some((line) => line.includes("Gemini") && line.includes(String(status)))).toBe(
        true,
      );
    },
  );

  it("asks again on the next poll after a failed one", async () => {
    const config = configureGemini();
    hosts[MONITORING] = () => new Response("", { status: 503 });
    const read = start(config);
    await read();

    hosts[MONITORING] = () => requests(400);
    await read(); // answers from the last snapshot and starts the next poll
    await settle();
    expect((await read()).gemini).toMatchObject({ rpd_used: 400, rpd_limit: 1000 });
  });
});

describe("Anthropic usage", () => {
  const ANTHROPIC = "api.anthropic.com";

  it("asks with the configured Anthropic logins and with no other vendor's", async () => {
    logins({
      "anthropic:work": { provider: "anthropic", token: "example-anthropic-login" },
      "openai:work": { provider: "openai", token: "example-openai-login" },
    });
    const sent: Array<string | null> = [];
    hosts[ANTHROPIC] = (_url, init) => {
      sent.push(sentLogin(init));
      return json({ seven_day: { utilization: 10, resets_at: null } });
    };

    await start({ anthropicProfiles: ["openai:work", "anthropic:work"] })();
    expect(sent).toEqual(["Bearer example-anthropic-login"]);
    expect(logs.some((line) => line.includes("openai:work"))).toBe(true);
  });

  it.each([429, 503])(
    "keeps a report's own time when a later read gets HTTP %i",
    async (status) => {
      logins({ "anthropic:work": { provider: "anthropic", token: "example-anthropic-login" } });
      hosts[ANTHROPIC] = () => json({ seven_day: { utilization: 10, resets_at: null } });
      const read = start();
      await read();

      hosts[ANTHROPIC] = () => new Response("", { status });
      await vi.advanceTimersByTimeAsync(45 * MIN);
      await settle();
      expect(askedCount(ANTHROPIC)).toBeGreaterThan(1);
      // The billing gate reads this as "how old is the usage data" and closes after an hour.
      expect(published()?.lastSuccessfulFetch).toBe(clock);
      const { claude } = await read();
      expect(claude.limits.seven_day.utilization).toBe(10);
      expect(claude.fetchedAt).toBe(new Date(clock).toISOString());
    },
  );

  it("answers a forced refresh with what it just read, or the last report when that takes long", async () => {
    logins({ "anthropic:work": { provider: "anthropic", token: "example-anthropic-login" } });
    const week = (utilization: number) => json({ seven_day: { utilization, resets_at: null } });
    hosts[ANTHROPIC] = () => week(97);
    const read = start();
    await read();

    hosts[ANTHROPIC] = () => week(2);
    const fresh = await read({ forceRefresh: true });
    expect(fresh.claude.limits.seven_day.utilization).toBe(2);

    hosts[ANTHROPIC] = () => new Promise(() => {});
    const waited = await read({ forceRefresh: true });
    expect(waited.claude.limits.seven_day.utilization).toBe(2);
  });

  /** Claude Code signs in to an account, and the gateway holds the same login. */
  const signIn = (email: string, token: string) => {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: token } }),
    );
    writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: email } }),
    );
    logins({ "anthropic:work": { provider: "anthropic", token } });
  };
  const week = (utilization: number) => () => json({ seven_day: { utilization, resets_at: null } });
  const storedReports = () =>
    readReports(path.join(home, ".openclaw", "budget-panel", "claude-accounts.json"));
  /** The poll writes the report in the background, under the file's lock. */
  const untilStored = (expected: Record<string, unknown>) =>
    vi.waitFor(() => expect(storedReports()).toMatchObject(expected));

  it("keeps the account's report although no page asked for it", async () => {
    signIn("first@acme.example", "example-first-login");
    hosts[ANTHROPIC] = week(97);
    start();
    await vi.advanceTimersByTimeAsync(MIN);
    await settle();
    await untilStored({ "first@acme.example": { limits: { seven_day: { utilization: 97 } } } });
  });

  it("does not put the new account's name on the last account's numbers", async () => {
    signIn("first@acme.example", "example-first-login");
    hosts[ANTHROPIC] = week(97);
    const read = start();
    expect((await read()).claude.account).toBe("first@acme.example");

    // The next poll has read the second account's week and still waits for another vendor.
    signIn("second@other.example", "example-second-login");
    hosts[ANTHROPIC] = week(2);
    vi.stubEnv("OPENAI_ADMIN_API_KEY", "example-admin-key");
    hosts["api.openai.com"] = () => new Promise(() => {});
    await read();
    const { claude } = await read();
    expect(claude.limits.seven_day.utilization).toBe(97);
    expect(claude.account).toBeUndefined();
    await untilStored({
      "first@acme.example": { limits: { seven_day: { utilization: 97 } } },
      "second@other.example": { limits: { seven_day: { utilization: 2 } } },
    });
  });

  it("does not offer a seat that filled up after the last usage report", async () => {
    // With one of these set, Claude Code does not run on its login, and the reader says nothing.
    for (const name of [
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
    ]) {
      vi.stubEnv(name, "");
    }
    const weekEnds = clock + 3 * 24 * 60 * MIN;
    signIn("first@acme.example", "example-first-login");
    logins({ "anthropic:claude-cli": { provider: "claude-cli", token: "example-first-login" } });
    hosts[ANTHROPIC] = () =>
      json({
        seven_day: { utilization: 60, resets_at: new Date(weekEnds).toISOString() },
        extra_usage: { is_enabled: false },
      });
    await start()();
    expect(getBillingRouteView("claude-code").availability).toBe("available");

    // Five minutes later the seat keeper reads the same seat as full. Its folder is fixed when the
    // module loads: it must be in the test run's own home, never in a real one.
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(VAULT_DIR.startsWith(tmpdir())).toBe(true);
    onTestFinished(() => rmSync(VAULT_DIR, { recursive: true, force: true }));
    mkdirSync(VAULT_DIR, { recursive: true });
    const seconds = (ms: number) => Math.floor(ms / 1000);
    const full = { utilization: 1, status: "rejected", at: seconds(Date.now()) };
    writeFileSync(
      path.join(VAULT_DIR, "readings.json"),
      JSON.stringify({ "first@acme.example": { ...full, resetsAt: seconds(weekEnds) } }),
    );
    expect(getBillingRouteView("claude-code").availability).toBe("exhausted");
  });
});

describe("usage files", () => {
  const usageFile = (name: string, data: unknown) =>
    writeFileSync(
      path.join(home, ".openclaw", "workspace", "memory", `${name}-usage.json`),
      JSON.stringify(data),
    );

  it("shows ChatGPT's own percentage when the file has no request counters", async () => {
    usageFile("chatgpt", {
      models: {
        Weekly: { utilization_pct: 90 },
        "5h": { utilization_pct: 90, rate_limits: { limit_requests: 10, remaining_requests: 6 } },
      },
    });
    const { models } = (await start()()).chatgpt;
    expect(models.Weekly.utilization_pct).toBe(90);
    expect(models["5h"].utilization_pct).toBe(40);
  });

  it("win over a number set by hand, and the answer to it says so", async () => {
    usageFile("manus", { credits_used: 100, credits_budget: 500 });
    const ask = start();
    const setByHand = (provider: string) => ask({ provider, used: 400 }, "budget.update");
    expect(await setByHand("manus")).toMatchObject({ updated: false });
    expect(await setByHand("gemini")).toMatchObject({ updated: true });
  });
});

describe("OpenAI costs", () => {
  it("counts from the first of the month in UTC and dates every day", async () => {
    vi.stubEnv("OPENAI_ADMIN_API_KEY", "example-admin-key");
    const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;
    const today = new Date(clock).toISOString().slice(0, 10);
    const starts: string[] = [];
    hosts["api.openai.com"] = (url) => {
      starts.push(new URL(url).searchParams.get("start_time") ?? "");
      return json({
        data: [{ start_time: day(today), results: [{ amount: { value: 1.5, currency: "usd" } }] }],
      });
    };

    const { openaiCosts } = await start()();
    expect(starts).toEqual([String(day(`${today.slice(0, 7)}-01`))]);
    expect(openaiCosts).toEqual({
      monthSpend: 1.5,
      dailyBreakdown: [{ date: today, amount: 1.5 }],
    });
  });
});

describe("Copilot quota", () => {
  const signIn = (token: string) =>
    logins({ "github-copilot:github": { provider: "github-copilot", token } });
  const left = (premium: number | undefined, chat: number | undefined) =>
    json({
      quota_snapshots: {
        premium_interactions: { percent_remaining: premium },
        chat: { percent_remaining: chat },
      },
    });

  it("publishes no figure for a pool GitHub gave none for", async () => {
    signIn("example-github-login");
    hosts["api.github.com"] = () => left(undefined, 88);

    const { copilot } = await start()();
    expect(copilot?.chat_used_pct).toBe(12);
    expect(copilot?.premium_used_pct).toBeNull();
    expect(published()?.windows?.["github-copilot"]).toEqual([
      { label: "monthly-chat", usedPercent: 12 },
    ]);
  });

  it("asks again when the login has changed", async () => {
    signIn("example-github-login");
    hosts["api.github.com"] = () => left(0, 0);
    const read = start();
    expect((await read()).copilot?.premium_used_pct).toBe(100);

    signIn("example-github-login-of-another-account");
    hosts["api.github.com"] = () => left(75, 100);
    await read(); // answers from the last snapshot and starts the next poll
    expect((await read()).copilot?.premium_used_pct).toBe(25);
  });
});

describe("a poll that outlives its deadline", () => {
  const COSTS = "api.openai.com";
  let answers: Array<(res: Response) => void>;

  beforeEach(() => {
    answers = [];
    vi.stubEnv("OPENAI_ADMIN_API_KEY", "example-admin-key");
    hosts[COSTS] = () => new Promise<Response>((resolve) => answers.push(resolve));
  });
  const costs = (value: number) =>
    json({ data: [{ start_time_iso: "2026-12-01", results: [{ amount: { value } }] }] });

  it("is published when it does finish, whatever happens to the next poll", async () => {
    const config = configureGemini();
    hosts[GOOGLE_TOKEN] = () => new Response("", { status: 503 });
    const read = start(config);
    await vi.advanceTimersByTimeAsync(MIN);
    await settle();
    expect(logs.some((line) => line.includes("exceeded 60000ms"))).toBe(true);

    answers[0](costs(7));
    await settle();
    hosts[GOOGLE_TOKEN] = () => new Promise<Response>(() => {}); // the next poll never finishes
    expect((await read()).openaiCosts).toMatchObject({ monthSpend: 7 });
  });

  it("is joined by the next refresh instead of fetched a second time", async () => {
    const read = start();
    await vi.advanceTimersByTimeAsync(MIN);
    await settle();
    expect((await read()).openaiCosts).toBeUndefined();
    expect(askedCount(COSTS)).toBe(1);

    answers[0](costs(9));
    await settle();
    expect((await read()).openaiCosts).toMatchObject({ monthSpend: 9 });
    expect(askedCount(COSTS)).toBe(1);
  });

  it("is given up when it never finishes, so the timer's next poll starts fresh", async () => {
    const read = start();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await settle();
    expect(askedCount(COSTS)).toBe(2);

    answers[1](costs(11));
    await settle();
    answers[0](costs(3)); // the poll that was given up ends after all
    await settle();
    expect((await read()).openaiCosts).toMatchObject({ monthSpend: 11 });
  });
});
