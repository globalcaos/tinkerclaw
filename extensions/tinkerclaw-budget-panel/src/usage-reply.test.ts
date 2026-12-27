/**
 * FORK 2026-12-22: what `budget.usage` answers when a source is missing, refused or slow.
 *
 * Calls the registered method of the real plugin on a home folder of its own: the sign-ins are in a
 * temp auth store, the usage files in a temp workspace. Only the network and the clock are fake.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureRateLimitHeaders,
  updateRateLimitSnapshot,
} from "../../../src/agents/anthropic-ratelimit-store.js";
import { isCandidateAllowed } from "../../../src/agents/billing-gate.js";
import { deriveQuotaPressure } from "../../../src/agents/effort-allocator.js";
import { providerQuotaExhaustion } from "../../../src/agents/quota-aware-auto-model.js";
import { outlooksFrom } from "../../../src/infra/thalamus-outlook.js";
import { getUsageSnapshot, setUsageSnapshot } from "../../../src/infra/usage-snapshot-store.js";
import { fanOutSupply, supplyStates } from "../../../src/shared/thalamus-supply.js";
import register from "../index.js";
import { VAULT_DIR } from "./claude-accounts.js";
import { BudgetTracker } from "./tracker.js";

type Reply = Record<string, any>;
type Handler = (arg: {
  params: Record<string, unknown>;
  respond: (ok: boolean, result?: Reply, error?: { message: string }) => void;
}) => unknown;

const NOW = Date.parse("2026-12-22T12:00:00Z");
const WEEK_RESET = "2026-12-26T09:00:00Z";
const ANTHROPIC_USAGE = "https://api.anthropic.com/api/oauth/usage";

let home: string;

function write(file: string, value: unknown): void {
  mkdirSync(dirname(join(home, file)), { recursive: true });
  writeFileSync(join(home, file), JSON.stringify(value));
}
const writeUsageFile = (name: string, value: unknown) =>
  write(`.openclaw/workspace/memory/${name}-usage.json`, value);

/** One sign-in per name, stored the way `openclaw models auth` stores a pasted token. */
function signIn(...names: string[]): void {
  storeLogins(names, {});
}
/** The same sign-ins, past their end: the gateway has no token for them. */
function expireLogin(...names: string[]): void {
  storeLogins(names, { expires: 1 });
}
function storeLogins(names: string[], extra: { expires?: number }): void {
  write(".openclaw/agents/main/agent/auth-profiles.json", {
    version: 1,
    profiles: Object.fromEntries(
      names.map((n) => [
        `anthropic:${n}`,
        { type: "token", provider: "anthropic", token: `fake-token-of-${n}`, ...extra },
      ]),
    ),
  });
}

/** Every URL answers 503 unless `answers` has something for it. */
function stubNetwork(answers: Record<string, (url: URL) => Response | Promise<Response>> = {}) {
  const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
    const hit = Object.keys(answers).find((u) => String(url).startsWith(u));
    return hit ? await answers[hit](new URL(url)) : new Response("", { status: 503 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The same fake clock on a machine `hours` ahead of UTC. `TZ` has no effect in a worker thread. */
function setZone(hours: number): void {
  const Clock = Date;
  const shift = hours * 3_600_000;
  vi.stubGlobal(
    "Date",
    class extends Clock {
      constructor(...args: unknown[]) {
        // More than one argument is a local time.
        super(
          ...((args.length > 1 ? [Clock.UTC(...(args as [number, number])) - shift] : args) as [
            number,
          ]),
        );
      }
      override getFullYear() {
        return new Clock(this.getTime() + shift).getUTCFullYear();
      }
      override getMonth() {
        return new Clock(this.getTime() + shift).getUTCMonth();
      }
    },
  );
}

/** What the last `start()` registered. */
let methods: Map<string, Handler>;
let tools: { name: string; execute: () => Promise<Reply> }[];
let routes: Map<string, (req: unknown, res: unknown) => unknown>;

/** Starts the plugin on a fake api and returns its `budget.usage`. */
function start(): (params?: Record<string, unknown>) => Promise<Reply> {
  methods = new Map();
  tools = [];
  routes = new Map();
  const api = {
    config: {},
    pluginConfig: undefined,
    log: { info: () => {} },
    registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
    registerHttpRoute: (r: { path: string; handler: (req: unknown, res: unknown) => unknown }) =>
      routes.set(r.path, r.handler),
    registerTool: (make: () => (typeof tools)[number]) => tools.push(make()),
  };
  register(api as unknown as Parameters<typeof register>[0]);
  return (params) => call("budget.usage", params);
}
/** Calls one of the registered methods. */
function call(method: string, params: Record<string, unknown> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    void methods.get(method)!({
      params,
      respond: (ok, result, error) => (ok ? resolve(result!) : reject(new Error(error?.message))),
    });
  });
}

/** May a chat on `primary` go on with a paid model? */
const gate = (primary = "anthropic/claude-opus-5") =>
  isCandidateAllowed("google/gemini-3-pro", primary, {
    "google/gemini-3-pro": { billing: "metered", monthlyCapUsd: 20 },
  }).reason;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "budget-usage-"));
  vi.stubEnv("HOME", home);
  vi.useFakeTimers({
    now: NOW,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  setUsageSnapshot(null);
  stubNetwork();
});

afterEach(() => {
  vi.unstubAllGlobals(); // before the timers: `setZone` stands on the fake Date
  vi.useRealTimers();
  vi.unstubAllEnvs();
  updateRateLimitSnapshot({ claim: "", ts: 0 }); // as good as none
  rmSync(home, { recursive: true, force: true });
  rmSync(VAULT_DIR, { recursive: true, force: true });
});

describe("budget.usage: Claude windows nobody could read", () => {
  it("sends no window at all when every source failed, never 0 %", async () => {
    const usage = start();
    const { claude } = await usage();
    expect(claude).toMatchObject({ mode: "subscription", plan: "max" });
    expect(claude.limits).toBeUndefined();
  });

  it("does not fill in windows a usage file does not have", async () => {
    writeUsageFile("claude", { fetchedAt: "2026-12-22T11:00:00Z", plan: "pro" });
    const usage = start();
    const { claude } = await usage();
    expect(claude).toMatchObject({ plan: "pro" });
    expect(claude.limits).toBeUndefined();
  });

  it("leaves out the week a live report does not have, and keeps the window it has", async () => {
    signIn("noweek");
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        Response.json({ five_hour: { utilization: 20, resets_at: null }, seven_day: null }),
    });
    const usage = start();
    const { claude, claudeProfiles } = await usage();
    expect(claude.limits.five_hour.utilization).toBe(20);
    expect(claude.limits.seven_day).toBeUndefined();
    expect(claudeProfiles.noweek.limits.seven_day).toBeUndefined();
  });

  it("takes no window from a rate-limit header that did not come back", async () => {
    captureRateLimitHeaders(new Headers({ "anthropic-ratelimit-unified-7d-utilization": "0.34" }));
    const usage = start();
    const { claude } = await usage();
    expect(claude.limits.seven_day.utilization).toBe(34);
    expect(claude.limits.five_hour).toBeUndefined();
  });

  it("reads a header as the fraction it states, and 0 in it as a reading", async () => {
    captureRateLimitHeaders(
      new Headers({
        "anthropic-ratelimit-unified-5h-utilization": "0.973",
        "anthropic-ratelimit-unified-7d-utilization": "0",
      }),
    );
    const usage = start();
    const { claude } = await usage();
    expect(claude.limits.five_hour).toEqual({ utilization: 97.3, resets_at: null });
    expect(claude.limits.seven_day).toEqual({ utilization: 0, resets_at: null });
  });

  it("does not show the headers of the last answer as the windows of now an hour later", async () => {
    captureRateLimitHeaders(new Headers({ "anthropic-ratelimit-unified-5h-utilization": "0.97" }));
    const usage = start();
    expect((await usage()).claude.limits.five_hour.utilization).toBe(97);
    await minutes(61);
    expect((await usage()).claude.limits).toBeUndefined();
  });

  it("CONTROL: a week read as 0 % is a reading and stays", async () => {
    signIn("freshweek");
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        Response.json({ five_hour: null, seven_day: { utilization: 0, resets_at: WEEK_RESET } }),
    });
    const usage = start();
    const { claude } = await usage();
    expect(claude.limits.seven_day).toEqual({ utilization: 0, resets_at: WEEK_RESET });
    expect(claude.limits.five_hour).toBeUndefined();
  });
});

const reading = (used: number) =>
  Response.json({ five_hour: null, seven_day: { utilization: used, resets_at: WEEK_RESET } });
const week = (reply: Reply) => reply.claude.limits?.seven_day?.utilization;
/** What the seat keeper has just read: per account, the percentage of its week that is used. */
function keeperReads(used: Record<string, number>): void {
  const row = (percent: number) => ({
    utilization: percent / 100,
    resetsAt: Date.parse(WEEK_RESET) / 1000,
    at: Date.now() / 1000,
  });
  for (const account of Object.keys(used)) {
    mkdirSync(join(VAULT_DIR, account), { recursive: true });
  }
  writeFileSync(
    join(VAULT_DIR, "readings.json"),
    JSON.stringify(Object.fromEntries(Object.entries(used).map(([a, n]) => [a, row(n)]))),
  );
}
/** Lets time pass; the plugin polls every 10 minutes and reads a report again after 30. */
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

describe("budget.usage with forceRefresh", () => {
  it("answers with what the refresh found, not with the snapshot from before", async () => {
    signIn("forced");
    let used = 40;
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(used) });
    const usage = start();
    expect(week(await usage())).toBe(40);
    used = 55;
    expect(week(await usage({ forceRefresh: true }))).toBe(55);
  });

  it("reads again when a poll from before the call is still running", async () => {
    signIn("relogin");
    let finishFirst!: (r: Response) => void;
    const first = new Promise<Response>((resolve) => (finishFirst = resolve));
    const answers = [first, reading(55)];
    stubNetwork({ [ANTHROPIC_USAGE]: () => answers.shift()! });
    const usage = start();
    const forced = [usage({ forceRefresh: true }), usage({ forceRefresh: true })];
    await vi.advanceTimersByTimeAsync(1_000);
    finishFirst(reading(40));
    // Both callers share the second read: a third one has no answer here.
    expect((await Promise.all(forced)).map(week)).toEqual([55, 55]);
  });

  it("keeps the last number when the forced read is refused", async () => {
    signIn("refused");
    let refuse = false;
    stubNetwork({
      [ANTHROPIC_USAGE]: () => (refuse ? new Response("", { status: 429 }) : reading(40)),
    });
    const usage = start();
    await usage();
    refuse = true;
    expect(week(await usage({ forceRefresh: true }))).toBe(40);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(week(await usage())).toBe(40);
  });

  it("answers with the last snapshot after 10 s when the new read hangs", async () => {
    signIn("hanging");
    let hang = false;
    stubNetwork({
      [ANTHROPIC_USAGE]: () => (hang ? new Promise<Response>(() => {}) : reading(40)),
    });
    const usage = start();
    await usage();
    hang = true;
    const forced = usage({ forceRefresh: true }).then(week);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.race([forced, Promise.resolve("still waiting")])).toBe(40);
    // A call that does not ask for a fresh read never waits for one.
    expect(week(await usage())).toBe(40);
  });
});

describe("budget.usage: what OpenAI cost this month", () => {
  const spent = { "2026-11-30": 100, "2026-12-01": 1, "2026-12-02": 2 };

  // Each its own clock: a cost answer is reused for 30 minutes.
  it.each([
    { place: "9 h ahead of UTC", hours: 9, now: "2026-12-03T12:00:00Z" },
    { place: "8 h behind UTC", hours: -8, now: "2026-12-04T12:00:00Z" },
  ])("starts at the first UTC day on a machine $place", async ({ hours, now }) => {
    vi.stubEnv("OPENAI_ADMIN_API_KEY", "fake-admin-key");
    vi.setSystemTime(now);
    setZone(hours);
    expect(new Date(2026, 11, 1).getTime()).toBe(Date.UTC(2026, 11, 1, -hours)); // it is in force
    let from = 0;
    stubNetwork({
      "https://api.openai.com/v1/organization/costs": (url) => {
        from = Number(url.searchParams.get("start_time")) * 1000;
        // One bucket per UTC day; the day that holds `start_time` is the first.
        const days = Object.entries(spent).filter(([day]) => Date.parse(day) + 86_400_000 > from);
        return Response.json({
          data: days.map(([day, value]) => ({
            start_time_iso: `${day}T00:00:00+00:00`,
            results: [{ amount: { value } }],
          })),
        });
      },
    });
    const { openaiCosts } = await start()();
    expect(openaiCosts.monthSpend).toBe(3);
    expect(new Date(from).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("budget.usage: ChatGPT windows", () => {
  /** What the page shows and what the router reads, per window. */
  async function bothViews(models: Record<string, unknown>) {
    writeUsageFile("chatgpt", { fetchedAt: "2026-12-22T11:55:00Z", models });
    const { chatgpt } = await start()();
    const windows = getUsageSnapshot()?.windows?.["openai-codex"] ?? [];
    return {
      shown: Object.entries<Reply>(chatgpt.models).map(([label, w]) => [label, w.utilization_pct]),
      routed: windows.map((w) => [w.label, w.usedPercent]),
    };
  }

  it("shows the share the file states when it has no request counters", async () => {
    const { shown, routed } = await bothViews({
      "5h": { rate_limits: { limit_requests: "200", remaining_requests: "150" } },
      Weekly: { utilization_pct: 80, resets_at: WEEK_RESET },
    });
    expect(shown).toEqual([
      ["5h", 25],
      ["Weekly", 80],
    ]);
    expect(shown).toEqual(routed);
  });

  it("does not call a window without any figure unused", async () => {
    const { shown, routed } = await bothViews({
      "5h": { status: "ok", utilization_pct: null },
      Weekly: { status: "ok", utilization_pct: 80 },
    });
    expect(shown).toEqual([
      ["5h", undefined],
      ["Weekly", 80],
    ]);
    expect(routed).toEqual([["Weekly", 80]]);
  });
});

describe("budget.usage: a login that gives no token", () => {
  it("keeps the last number, for the page and for the router", async () => {
    signIn("blip");
    writeUsageFile("chatgpt", { models: { Weekly: { utilization_pct: 5 } } }); // so a poll publishes
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    const usage = start();
    expect(week(await usage())).toBe(40);
    expireLogin("blip");
    await minutes(35);
    expect(week(await usage())).toBe(40);
    expect(getUsageSnapshot()?.windows?.anthropic).toContainEqual(
      expect.objectContaining({ label: "7-day", usedPercent: 40 }),
    );
    // For the billing gate a kept number is no new reading: the last one was taken at 20 minutes.
    expect(getUsageSnapshot()?.lastSuccessfulFetch).toBeLessThanOrEqual(NOW + 20 * 60_000);
  });

  it("shows what the seat keeper read of the account since then", async () => {
    const account = "first@example.com";
    signIn("seat");
    write(".claude.json", { oauthAccount: { emailAddress: account } });
    write(".claude/.credentials.json", { claudeAiOauth: { accessToken: "fake-token-of-seat" } });
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    const usage = start();
    expect(await usage()).toMatchObject({ claude: { account } });
    expireLogin("seat");
    // The keeper's folder is named when the module loads, in the home of the whole test file.
    expect(VAULT_DIR.startsWith(process.env.OPENCLAW_TEST_HOME!)).toBe(true);
    try {
      mkdirSync(join(VAULT_DIR, account), { recursive: true });
      const at = NOW / 1000 + 25 * 60;
      const seen = { utilization: 0.62, resetsAt: Date.parse(WEEK_RESET) / 1000, at };
      writeFileSync(join(VAULT_DIR, "readings.json"), JSON.stringify({ [account]: seen }));
      await minutes(35);
      const { claude } = await usage();
      expect(claude.limits.seven_day.utilization).toBe(62);
      expect(claude.notes.seven_day).toMatch(/^read \d\d:\d\d$/);
      expect(claude.fetchedAt).toBeUndefined(); // the time of the report that was not shown
    } finally {
      rmSync(VAULT_DIR, { recursive: true, force: true });
    }
  });

  it("says no data once that number is over an hour old", async () => {
    signIn("dead");
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    const usage = start();
    await usage();
    expireLogin("dead");
    await minutes(55);
    expect(week(await usage())).toBe(40);
    await minutes(10);
    expect((await usage()).claude.limits).toBeUndefined();
  });

  it("reads again soon after the login is back", async () => {
    signIn("back");
    let used = 40;
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(used) });
    const usage = start();
    await usage();
    expireLogin("back");
    await minutes(31);
    signIn("back");
    used = 55;
    await minutes(10);
    expect(week(await usage())).toBe(55);
  });
});

describe("budget.usage: a login the provider refuses", () => {
  // Each its own name: the reports live as long as the module.
  it.each([
    ["401, it was revoked", "r401", () => new Response("", { status: 401 })],
    ["429, it asked too often", "r429", () => new Response("", { status: 429 })],
    ["503, the provider is down", "r503", () => new Response("", { status: 503 })],
    ["no network", "offline", () => Promise.reject(new TypeError("fetch failed"))],
  ])("keeps its number for an hour under the time it was read (%s)", async (_why, name, refuse) => {
    signIn(name);
    let refused = false;
    stubNetwork({ [ANTHROPIC_USAGE]: () => (refused ? refuse() : reading(40)) });
    const usage = start();
    expect(week(await usage())).toBe(40);
    refused = true;
    await minutes(50);
    const kept = await usage();
    expect(week(kept)).toBe(40);
    expect(kept.claude.fetchedAt).toBe(new Date(NOW).toISOString());
    await minutes(15);
    expect((await usage()).claude.limits).toBeUndefined();
  });

  it("shuts the gate for paid models once nobody could read the week for an hour", async () => {
    signIn("gate");
    let refused = false;
    stubNetwork({
      [ANTHROPIC_USAGE]: () => (refused ? new Response("", { status: 429 }) : reading(85)),
    });
    await start()();
    expect(gate()).toBe("budget_ok"); // 85 % of the week is gone
    refused = true;
    await minutes(95);
    expect(gate()).toBe("usage_data_unavailable");
  });

  /** As in life, where an answer comes a moment after its poll. */
  const later = async (answer: Response) => {
    await new Promise((r) => setTimeout(r, 300));
    return answer;
  };

  it("does not shut the gate when a single question was refused", async () => {
    signIn("one429");
    let asked = 0;
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        later(++asked === 2 ? new Response("", { status: 429 }) : reading(85)),
    });
    start();
    for (let minute = 1; minute <= 120; minute++) {
      await minutes(1);
      expect([minute, gate()]).toEqual([minute, "budget_ok"]);
    }
  });

  it("has its number at the next poll when it was refused twice right after the start", async () => {
    signIn("start429");
    let asked = 0;
    stubNetwork({
      [ANTHROPIC_USAGE]: () => later(++asked < 3 ? new Response("", { status: 429 }) : reading(40)),
    });
    const usage = start();
    await minutes(11);
    expect(asked).toBe(2);
    await minutes(10);
    expect(week(await usage())).toBe(40);
  });

  it("is asked once although the gateway registers the plugin several times in one start", async () => {
    signIn("together");
    let asked = 0;
    stubNetwork({
      [ANTHROPIC_USAGE]: () => later(++asked > 1 ? new Response("", { status: 429 }) : reading(40)),
    });
    start();
    start();
    const usage = start();
    await minutes(0.1);
    expect(week(await usage())).toBe(40);
    expect(asked).toBe(1);
  });

  it("does not take away what a forced read has found when it refuses a slow question from before", async () => {
    signIn("late429");
    let asked = 0;
    const slowNo = () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(new Response("", { status: 429 })), 90_000);
      });
    stubNetwork({ [ANTHROPIC_USAGE]: () => (++asked === 1 ? slowNo() : reading(55)) });
    const usage = start();
    await minutes(1.1); // the poll at the start is past its minute
    expect(week(await usage({ forceRefresh: true }))).toBe(55);
    await minutes(1);
    await usage(); // the page asks after every turn, and that starts a poll
    await minutes(0.1);
    expect(week(await usage())).toBe(55);
  });

  it("CONTROL: is asked once more within the hour when it said 429, not at every poll", async () => {
    signIn("paced");
    let refused = false;
    const network = stubNetwork({
      [ANTHROPIC_USAGE]: () => (refused ? new Response("", { status: 429 }) : reading(40)),
    });
    const asked = () =>
      network.mock.calls.filter(([url]) => String(url).startsWith(ANTHROPIC_USAGE)).length;
    await start()();
    refused = true;
    await minutes(55);
    expect(asked()).toBe(3); // at 0, at 30 and at 50 minutes: the last poll before its number is too old
  });
});

describe("a window that has ended, or that nobody read", () => {
  const claude = () => supplyStates(getUsageSnapshot()?.windows, Date.now()).get("anthropic");

  it("is not shown at its old share and does not keep the router away from Claude", async () => {
    signIn("ended");
    // The provider goes on answering with the ended window until somebody uses Claude again.
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        Response.json({
          five_hour: { utilization: 100, resets_at: "2026-12-22T12:05:00Z" },
          seven_day: { utilization: 30, resets_at: WEEK_RESET },
          limits: [
            {
              kind: "weekly_scoped",
              scope: { model: { display_name: "Fable" } },
              percent: 100,
              resets_at: "2026-12-22T12:05:00Z",
            },
          ],
        }),
    });
    const usage = start();
    const before = (await usage()).claude.limits;
    expect(before).toMatchObject({ five_hour: { utilization: 100 }, scoped: { fable: {} } });
    expect(claude()?.spent).toBe(true);
    await minutes(5);
    const after = (await usage()).claude.limits;
    expect(after.five_hour).toBeUndefined();
    expect(after.scoped).toEqual({});
    expect(after.seven_day.utilization).toBe(30);
    expect(claude()?.spent).toBe(false);
  });

  it("is no week of 0 % for the router, and no reading for the billing gate", async () => {
    signIn("noweek-routed");
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        Response.json({ five_hour: { utilization: 20, resets_at: null }, seven_day: null }),
    });
    vi.setSystemTime("2026-12-23T07:00:00Z"); // a time no other test reads anything at
    await start()();
    // The 5-hour window is there: a fan-out reads from it that Claude has a short clock.
    expect(getUsageSnapshot()?.windows?.anthropic).toEqual([
      { label: "5-hour", usedPercent: 20, resetAtMs: undefined },
    ]);
    expect(gate()).toBe("usage_data_unavailable");
  });

  it("is no week of 0 % either when its share is no finite number", async () => {
    signIn("endless-week");
    // JSON knows no Infinity, but a number too large for a double is read as one.
    const body = `{"five_hour":{"utilization":20},"seven_day":{"utilization":1e999,"resets_at":"${WEEK_RESET}"}}`;
    stubNetwork({ [ANTHROPIC_USAGE]: () => new Response(body) });
    vi.setSystemTime("2026-12-23T09:00:00Z"); // a time no other test reads anything at
    const { claude } = await start()();
    expect(getUsageSnapshot()?.windows?.anthropic).toEqual([
      { label: "5-hour", usedPercent: 20, resetAtMs: undefined },
    ]);
    expect(getUsageSnapshot()?.providers.anthropic).toBeUndefined();
    expect(gate()).toBe("usage_data_unavailable");
    expect(claude.limits.seven_day).toBeUndefined();
  });

  it("leaves a chat on another provider its paid fallback: Claude was read, only nobody uses it", async () => {
    signIn("idle");
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        Response.json({
          five_hour: null,
          seven_day: { utilization: 85, resets_at: "2026-12-22T12:30:00Z" },
        }),
    });
    start();
    await minutes(5);
    expect([gate(), gate("openai-codex/gpt-6")]).toEqual(["budget_ok", "budget_ok"]);
    await minutes(150);
    expect([gate(), gate("openai-codex/gpt-6")]).toEqual(["usage_data_unavailable", "budget_ok"]);
  });

  it("is not the subscription with all its room for a fan-out", async () => {
    signIn("noweek-fanout");
    writeUsageFile("chatgpt", {
      fetchedAt: new Date(NOW).toISOString(),
      models: { Weekly: { utilization_pct: 40, resets_at: WEEK_RESET } },
    });
    stubNetwork({
      [ANTHROPIC_USAGE]: () => Response.json({ five_hour: null, seven_day: null }),
    });
    await start()();
    expect(claude()).toBeUndefined();
    expect(fanOutSupply(supplyStates(getUsageSnapshot()?.windows, NOW))?.id).toBe("openai");
  });
});

describe("a quota nobody could read", () => {
  it("is no Gemini day of 0 % when Google refuses the count", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    write("google.json", {
      client_email: "panel@example.com",
      project_id: "example",
      private_key: privateKey,
    });
    vi.stubEnv("BUDGET_PANEL_GOOGLE_SA_FILE", join(home, "google.json"));
    writeUsageFile("gemini", { models: { flash: { rate_limits: { rpd: 1500, rpm: 15 } } } });
    let count: () => Response = () => new Response("", { status: 403 });
    stubNetwork({
      "https://oauth2.googleapis.com/token": () => Response.json({ access_token: "fake" }),
      "https://monitoring.googleapis.com/": () => count(),
    });
    const usage = start();
    expect((await usage()).gemini).toBeNull();
    expect(getUsageSnapshot()?.windows?.google).toBeUndefined();
    // The same query, answered: a day without a request is a reading.
    count = () => Response.json({});
    await minutes(10);
    expect((await usage()).gemini).toMatchObject({ rpd_used: 0, rpd_limit: 1500 });
    expect(getUsageSnapshot()?.windows?.google).toEqual([{ label: "daily", usedPercent: 0 }]);
  });

  it("is no Copilot pool of 0 % when GitHub sends no figure for it", async () => {
    write(".openclaw/agents/main/agent/auth-profiles.json", {
      version: 1,
      profiles: {
        "github-copilot:github": { type: "token", provider: "github-copilot", token: "fake" },
      },
    });
    stubNetwork({
      "https://api.github.com/copilot_internal/user": () =>
        Response.json({
          copilot_plan: "free",
          quota_snapshots: {
            premium_interactions: { percent_remaining: null },
            chat: { percent_remaining: 80 },
          },
        }),
    });
    const { copilot } = await start()();
    expect(copilot).toMatchObject({ premium_used_pct: null, chat_used_pct: 20 });
    expect(getUsageSnapshot()?.windows?.["github-copilot"]).toEqual([
      { label: "monthly-chat", usedPercent: 20 },
    ]);
  });
});

describe("a reading that is over an hour old", () => {
  const full = { utilization_pct: 100, resets_at: WEEK_RESET };

  it("of ChatGPT is shown with its time, and is nothing to route by", async () => {
    const fetchedAt = new Date(NOW - 2 * 3_600_000).toISOString();
    writeUsageFile("chatgpt", { fetchedAt, models: { Weekly: full } });
    const { chatgpt } = await start()();
    expect(chatgpt).toMatchObject({ fetchedAt, models: { Weekly: { utilization_pct: 100 } } });
    expect(getUsageSnapshot()?.windows?.["openai-codex"]).toBeUndefined();
  });

  it("of a Claude login that died no longer sets the effort of the agents", async () => {
    const chatgpt = () =>
      writeUsageFile("chatgpt", {
        fetchedAt: new Date(Date.now()).toISOString(),
        models: { Weekly: { utilization_pct: 40, resets_at: WEEK_RESET } },
      });
    const pressure = () => deriveQuotaPressure(Date.now()).pressure;
    signIn("died");
    let refused = false;
    stubNetwork({
      [ANTHROPIC_USAGE]: () => (refused ? new Response("", { status: 401 }) : reading(20)),
    });
    chatgpt();
    await start()();
    expect(pressure()).toBeLessThan(-0.2); // much of the week is left
    refused = true;
    await minutes(55);
    expect(pressure()).toBeLessThan(-0.2);
    chatgpt(); // goes on answering
    await minutes(20);
    expect(getUsageSnapshot()?.windows).toHaveProperty("openai-codex");
    expect(pressure()).toBeCloseTo(0);
    // What the seat keeper reads of the account in use is still a reading.
    write(".claude.json", { oauthAccount: { emailAddress: "first@example.com" } });
    keeperReads({ "first@example.com": 10 });
    await minutes(10);
    expect(pressure()).toBeLessThan(-0.2);
    expect(getUsageSnapshot()?.providers.anthropic).toMatchObject({ sevenDayUtilization: 10 });
  });

  it("does not stay with the router when it is the only one there is", async () => {
    writeUsageFile("chatgpt", { fetchedAt: new Date(NOW).toISOString(), models: { Weekly: full } });
    await start()();
    const windows = () => getUsageSnapshot()?.windows?.["openai-codex"];
    expect(windows()).toHaveLength(1);
    await minutes(65);
    expect(windows()).toHaveLength(1); // one empty poll wipes nothing
    await minutes(60);
    expect(windows()).toBeUndefined();
  });
});

describe("a ChatGPT file that nobody writes any more", () => {
  /** The file as the last read left it. */
  const written = (extra: object = {}) =>
    writeUsageFile("chatgpt", {
      fetchedAt: new Date(Date.now()).toISOString(),
      models: { Weekly: { utilization_pct: 65, resets_at: WEEK_RESET } },
      ...extra,
    });
  /** How much the router believes is left of ChatGPT's week, against the time that is left. */
  const outlook = () => outlooksFrom(getUsageSnapshot(), Date.now()).get("openai")?.ratio;

  it("is one reading for the router, and no new one at each poll", async () => {
    signIn("goes-on"); // Claude goes on answering, so every poll publishes
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    written();
    const usage = start();
    const known: number[] = [];
    for (let minute = 5; minute <= 180; minute += 10) {
      await minutes(minute === 5 ? 5 : 10);
      expect(getUsageSnapshot()?.windowsUpdatedAt).toBeGreaterThan(Date.now() - 10 * 60_000);
      if (outlook() !== undefined) {
        known.push(minute);
      }
    }
    // Seen by the polls at 0, 10, 20 and 30 minutes; the one at 40 leaves it out.
    expect(known).toEqual([5, 15, 25, 35]);
    // The page goes on showing it, with its time.
    expect((await usage()).chatgpt).toMatchObject({
      fetchedAt: new Date(NOW).toISOString(),
      models: { Weekly: { utilization_pct: 65 } },
    });
    written();
    await minutes(10);
    expect(outlook()).toBeGreaterThan(0);
  });

  it("is no reading while every read fails and only renews its time", async () => {
    signIn("goes-on-too");
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    written();
    const usage = start();
    await minutes(1);
    expect(outlook()).toBeGreaterThan(0);
    const failed = { api_key_status: "error", error: "fetch failed" };
    for (let minute = 10; minute <= 120; minute += 10) {
      written(failed);
      await minutes(10);
      expect([minute, outlook()]).toEqual([minute, undefined]);
    }
    expect((await usage()).chatgpt).toMatchObject({
      ...failed,
      models: { Weekly: { utilization_pct: 65 } },
    });
  });
});

describe("what the router is told of Claude while another account waits in reserve", () => {
  const IN_USE = "first@example.com";
  const RESERVE = "second@example.org";
  const spent = () =>
    providerQuotaExhaustion(getUsageSnapshot() ?? undefined, "anthropic", Date.now());
  beforeEach(() => {
    signIn("pair");
    write(".claude.json", { oauthAccount: { emailAddress: IN_USE } });
  });

  it("opens no paid model once the week of the account in use is over: it has all its room", async () => {
    // The provider repeats the week that is over until somebody uses the account again.
    const seven_day = { utilization: 30, resets_at: "2026-12-22T12:30:00Z" };
    stubNetwork({ [ANTHROPIC_USAGE]: () => Response.json({ five_hour: null, seven_day }) });
    keeperReads({ [RESERVE]: 85 });
    await start()();
    expect(gate()).toBe("primary_has_headroom");
    await minutes(35);
    keeperReads({ [RESERVE]: 85 });
    await minutes(10);
    expect(gate()).toBe("usage_data_unavailable");
  });

  it("does not call Claude spent for the reserve alone: nobody has read the account in use", async () => {
    stubNetwork({
      [ANTHROPIC_USAGE]: () => Response.json({ five_hour: null, seven_day: null }),
    });
    keeperReads({ [RESERVE]: 100 });
    await start()();
    expect(spent()).toBeNull();
    keeperReads({ [RESERVE]: 100, [IN_USE]: 100 });
    await minutes(10);
    expect(spent()).toMatchObject({ label: "7-day" });
  });

  it("counts the account in use too when the keeper has read the reserve only", async () => {
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    keeperReads({ [RESERVE]: 100 });
    await start()();
    expect(getUsageSnapshot()?.providers.anthropic?.accounts).toHaveLength(2);
    expect(spent()).toBeNull();
    keeperReads({ [RESERVE]: 100, [IN_USE]: 41 });
    await minutes(10);
    expect(getUsageSnapshot()?.providers.anthropic?.accounts).toHaveLength(2); // once each
  });
});

describe("a poll that takes longer than its minute", () => {
  /** The usage API answers after `ms`; undefined: never. */
  const slow = (ms: number | undefined) =>
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        new Promise<Response>((resolve) => {
          if (ms !== undefined) {
            setTimeout(() => resolve(reading(40)), ms);
          }
        }),
    });
  const asked = (network: ReturnType<typeof stubNetwork>) =>
    network.mock.calls.filter(([url]) => String(url).startsWith(ANTHROPIC_USAGE)).length;

  it("still gives its result, and no second one starts beside it", async () => {
    signIn("overrun");
    const network = slow(150_000);
    const usage = start();
    await minutes(2); // past its minute, still at work
    const early = usage();
    await minutes(0.2); // a first call waits 10 s at most
    expect((await early).claude.limits).toBeUndefined();
    expect(asked(network)).toBe(1);
    await minutes(1);
    expect(asked(network)).toBe(1);
    expect(week(await usage())).toBe(40);
    expect(getUsageSnapshot()?.windows?.anthropic).toContainEqual(
      expect.objectContaining({ label: "7-day", usedPercent: 40 }),
    );
  });

  it("holds up the next ones for ten minutes at most when it never ends", async () => {
    signIn("wedged");
    slow(undefined);
    const usage = start();
    await minutes(9);
    const network = stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    await minutes(0.5);
    expect(asked(network)).toBe(0);
    await minutes(11);
    expect(week(await usage())).toBe(40);
  });

  it("does not hold up a read somebody asks for", async () => {
    signIn("wedged-forced");
    slow(undefined);
    const usage = start();
    await minutes(2);
    stubNetwork({ [ANTHROPIC_USAGE]: () => reading(55) });
    expect(week(await usage({ forceRefresh: true }))).toBe(55);
  });
});

describe("what an agent and the page /budget are told", () => {
  const status = async (): Promise<Reply> => {
    const { content } = await tools.find((t) => t.name === "budget_check")!.execute();
    return JSON.parse(content[0].text);
  };
  const page = async (from = "127.0.0.1", headers = {}): Promise<string> => {
    let html = "";
    await routes.get("/budget")!(
      { socket: { remoteAddress: from }, headers },
      { writeHead: () => {}, end: (s: string) => (html = s) },
    );
    return html;
  };
  const row = (reply: Reply, name: string) =>
    reply.providers.find((p: Reply) => p.name.startsWith(name));

  it("is the share the panel shows, by the fuller of the two windows", async () => {
    signIn("told");
    stubNetwork({
      [ANTHROPIC_USAGE]: () =>
        Response.json({
          five_hour: { utilization: 12, resets_at: null },
          seven_day: { utilization: 97, resets_at: WEEK_RESET },
        }),
    });
    start();
    const claude = { pct: 97, used: "7d 97%, 5h 12%", remaining: "3%" };
    expect(row(await status(), "Claude")).toMatchObject(claude);
    expect(row(await call("budget.status"), "Claude")).toMatchObject(claude);
    expect(await page()).toMatch(/Claude[^]*97\.0%/);
    // The page asks for no login.
    expect(await page("192.0.2.7")).not.toContain("97");
    for (const header of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
      expect(await page("127.0.0.1", { [header]: "for=192.0.2.7" }), header).not.toContain("97");
    }
  });

  it("asks no provider again, although the page loads itself every 30 seconds", async () => {
    signIn("told-again");
    const network = stubNetwork({ [ANTHROPIC_USAGE]: () => reading(40) });
    start();
    expect(row(await status(), "Claude")).toMatchObject({ pct: 40 });
    const calls = network.mock.calls.length;
    await minutes(4);
    await status();
    await page();
    await minutes(0.1);
    expect(network.mock.calls).toHaveLength(calls);
  });

  it("says from when a number is, once it is not the one of now", async () => {
    vi.setSystemTime("2026-12-24T07:00:00Z"); // past what another test read
    const limits = { seven_day: { utilization: 11, resets_at: WEEK_RESET } };
    writeUsageFile("claude", { fetchedAt: "2026-12-19T07:00:00Z", limits });
    start();
    expect(row(await status(), "Claude").used).toMatch(/^7d 11% \(as of \w{3} \d\d:\d\d\)$/);
    expect(await page()).toMatch(/7d 11% \(as of /);

    // Read less than an hour ago: no time. Each figure read on its own: each with its time.
    const told = (claude: object) =>
      row(new BudgetTracker(home).getStatus({ claude: { limits, ...claude } }), "Claude").used;
    expect(told({ fetchedAt: "2026-12-24T06:30:00Z" })).toBe("7d 11%");
    const both = { ...limits, five_hour: { utilization: 3 } };
    const notes = { seven_day: "read 06:10", five_hour: "as of 05:50" };
    expect(told({ limits: both, notes })).toBe("7d 11% (read 06:10), 5h 3% (as of 05:50)");
  });

  it("is Gemini's day of requests, when Google counted it", () => {
    const { providers } = new BudgetTracker(home).getStatus({
      gemini: { rpd_used: 300, rpd_limit: 1500 },
    });
    const day = { pct: 20, used: "300", remaining: "1200", unit: "requests" };
    expect(row({ providers }, "Gemini")).toMatchObject(day);
  });

  it("is `no data` for a provider nobody read, never 0 % used", async () => {
    vi.setSystemTime("2026-12-24T07:00:00Z"); // past what another test read
    start();
    const reply = await status();
    expect(reply.providers).toHaveLength(3);
    for (const provider of reply.providers) {
      expect(provider).toMatchObject({ pct: null, used: "no data" });
    }
    expect(reply.totalPct).toBeNull();
    const html = await page();
    expect(html).toContain("no data");
    expect(html).not.toMatch(/\d%<\/span>|NaN|null/);
  });

  it("leaves a flat fee out of the money total", async () => {
    writeUsageFile("claude", { mode: "subscription", tier: "Max", monthly_fee: 100 });
    writeUsageFile("manus", { credits_used: 100, credits_budget: 400 });
    start();
    const reply = await status();
    expect(row(reply, "Claude")).toMatchObject({ pct: null, used: "Flat", remaining: "$100/mo" });
    expect(row(reply, "Manus")).toMatchObject({ pct: 25 });
    expect(reply.totalPct).toBe(25);
  });

  it("is what the workspace of this gateway holds, not the default one", () => {
    writeUsageFile("claude", { mode: "api", cost_used: 1, cost_budget: 100 });
    write("elsewhere/memory/claude-usage.json", { mode: "api", cost_used: 10, cost_budget: 40 });
    const { providers } = new BudgetTracker(join(home, "elsewhere")).getStatus();
    expect(row({ providers }, "Claude")).toMatchObject({ pct: 25 });
  });
});
