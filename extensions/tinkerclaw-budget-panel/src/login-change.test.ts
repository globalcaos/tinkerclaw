/**
 * FORK 2026-12-24: whose numbers the panel gives out once Claude Code is signed in to another account.
 *
 * The gateway reads that login again every 15 minutes, so for a while its usage report is still the
 * one of the account before. The plugin and the gateway's login reader are the real ones, on a home
 * folder of their own; the network and the clock are fake.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureRateLimitHeaders,
  updateRateLimitSnapshot,
} from "../../../src/agents/anthropic-ratelimit-store.js";
import { isCandidateAllowed } from "../../../src/agents/billing-gate.js";
import { getUsageSnapshot, setUsageSnapshot } from "../../../src/infra/usage-snapshot-store.js";
import register from "../index.js";
import { readReports, stamp, VAULT_DIR } from "./claude-accounts.js";

// The provider plugins pass this login's token on as it is, and take half a minute to load.
vi.mock("../../../src/plugins/provider-runtime.runtime.js", () => ({
  formatProviderAuthProfileApiKeyWithPlugin: async (params: { context: { access: string } }) =>
    params.context.access,
  refreshProviderOAuthCredentialWithPlugin: async () => null,
}));

type Reply = Record<string, any>;
type Handler = (arg: {
  params: Record<string, unknown>;
  respond: (ok: boolean, result?: Reply, error?: { message: string }) => void;
}) => unknown;

const DAY = 24 * 3_600_000;
const BEFORE = "first@example.com";
const AFTER = "the-second@example.org";
const ANTHROPIC_USAGE = "https://api.anthropic.com/api/oauth/usage";
const COPILOT_USAGE = "https://api.github.com/copilot_internal/user";

let home: string;
// What the plugin has read lives as long as the process, so every test starts a day later.
let clock = Date.parse("2027-01-04T12:00:00Z");
/** The share of its week each account has used, as the provider answers it. */
let used: Record<string, number>;
/** What GitHub answers; without it there is no Copilot reading. */
let copilot: (() => Response | Promise<Response>) | undefined;

const weekEnd = (account: string) => clock + (account === BEFORE ? 2 : 5) * DAY;
const tokenOf = (account: string) => `fake-token-of-${account}`;

function write(file: string, value: unknown): void {
  mkdirSync(dirname(join(home, file)), { recursive: true });
  writeFileSync(join(home, file), JSON.stringify(value));
}
const writeUsageFile = (name: string, value: object) =>
  write(`.openclaw/workspace/memory/${name}-usage.json`, {
    fetchedAt: new Date().toISOString(),
    ...value,
  });
/** The login file of Claude Code. The gateway keeps a copy of it as `anthropic:claude-cli`. */
const writeLogin = (accessToken: string) =>
  write(".claude/.credentials.json", { claudeAiOauth: { accessToken, expiresAt: clock + DAY } });
/** Claude Code signs in: from now on this is the account in use. */
function signInTo(account: string): void {
  writeLogin(tokenOf(account));
  write(".claude.json", { oauthAccount: { emailAddress: account } });
}
/** Logins the gateway holds itself, stored the way `openclaw models auth` stores a pasted token. */
const storeLogins = (profiles: Record<string, string>) =>
  write(".openclaw/agents/main/agent/auth-profiles.json", {
    version: 1,
    profiles: Object.fromEntries(
      Object.entries(profiles).map(([id, token]) => [
        id,
        { type: "token", provider: id.split(":")[0], token },
      ]),
    ),
  });
/** What the seat keeper has just read: per account, the percentage of its week that is used. */
function keeperReads(percent: Record<string, number>): void {
  const row = (account: string) => ({
    utilization: percent[account] / 100,
    resetsAt: weekEnd(account) / 1000,
    at: Date.now() / 1000,
  });
  for (const account of Object.keys(percent)) {
    mkdirSync(join(VAULT_DIR, account), { recursive: true });
  }
  writeFileSync(
    join(VAULT_DIR, "readings.json"),
    JSON.stringify(Object.fromEntries(Object.keys(percent).map((a) => [a, row(a)]))),
  );
}

/** Starts the plugin on a fake api and returns its `budget.usage`. */
function start(): () => Promise<Reply> {
  const methods = new Map<string, Handler>();
  const api = {
    config: {},
    pluginConfig: undefined,
    log: { info: () => {} },
    registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
    registerHttpRoute: () => {},
    registerTool: () => {},
  };
  register(api as unknown as Parameters<typeof register>[0]);
  return () =>
    new Promise((resolve, reject) => {
      void methods.get("budget.usage")!({
        params: {},
        respond: (ok, result, error) => (ok ? resolve(result!) : reject(new Error(error?.message))),
      });
    });
}

/** Lets time pass; the plugin polls every 10 minutes and reads a report again after 30. */
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
/** An account's report as the poll filed it: in the background since lane B10, under the file's lock. */
const filed = (account: string) =>
  readReports(join(resolveStateDir(), "budget-panel", "claude-accounts.json"))[account];
const week = (reply: Reply) => reply.claude.limits?.seven_day?.utilization;
/** What the router and the effort of the agents go by. */
const routed = () => {
  const { windows, providers } = getUsageSnapshot() ?? {};
  return {
    window: windows?.anthropic?.find((w) => w.label === "7-day")?.usedPercent,
    week: providers?.anthropic?.sevenDayUtilization,
  };
};
const NOTHING = { window: undefined, week: undefined };
/** May a chat on Claude go on with a paid model? */
const gate = () =>
  isCandidateAllowed("google/gemini-3-pro", "anthropic/claude-opus-5", {
    "google/gemini-3-pro": { billing: "metered", monthlyCapUsd: 20 },
  }).reason;

beforeEach(() => {
  clock += DAY;
  used = { [BEFORE]: 91, [AFTER]: 12 };
  copilot = undefined;
  home = mkdtempSync(join(tmpdir(), "budget-login-"));
  vi.stubEnv("HOME", home);
  vi.useFakeTimers({
    now: clock,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  setUsageSnapshot(null);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url) === COPILOT_USAGE && copilot) {
        return await copilot();
      }
      const login = new Headers(init?.headers).get("authorization") ?? "";
      const account = Object.keys(used).find((a) => login.startsWith(`Bearer ${tokenOf(a)}`));
      if (String(url) !== ANTHROPIC_USAGE || !account) {
        return new Response("", { status: 503 });
      }
      const seven_day = {
        utilization: used[account],
        resets_at: new Date(weekEnd(account)).toISOString(),
      };
      return Response.json({ five_hour: null, seven_day });
    }),
  );
});

afterEach(async () => {
  // With no account known nothing is refused: a refetch still waiting runs, and arms no other one.
  rmSync(join(home, ".claude.json"), { force: true });
  await minutes(3);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  updateRateLimitSnapshot({ claim: "", ts: 0 }); // as good as none
  rmSync(home, { recursive: true, force: true });
  rmSync(VAULT_DIR, { recursive: true, force: true });
});

describe("once Claude Code is signed in to another account", () => {
  it.each([
    { others: "no other provider answers", alive: false },
    { others: "another provider goes on answering", alive: true },
  ])("routes by no number of the account before ($others)", async ({ alive }) => {
    if (alive) {
      storeLogins({ "github-copilot:github": "fake" });
      copilot = () =>
        Response.json({ quota_snapshots: { premium_interactions: { percent_remaining: 80 } } });
    }
    signInTo(BEFORE);
    start();
    await minutes(5);
    expect(routed()).toEqual({ window: 91, week: 91 });
    expect(gate()).toBe("budget_ok"); // hardly any of its week is left
    signInTo(AFTER);
    await minutes(5); // the poll at 10 minutes still has the login from before
    expect(routed()).toEqual(NOTHING);
    expect(gate()).toBe("usage_data_unavailable");
    await minutes(4);
    expect(routed()).toEqual(NOTHING);
    // The gateway reads the login again after 15 minutes, and the panel does not wait for its poll at 20.
    await minutes(4);
    expect(routed()).toEqual({ window: 12, week: 12 });
    expect(gate()).toBe("primary_has_headroom");
  });

  it("shows no number of the account before, from the first look on", async () => {
    signInTo(BEFORE);
    const usage = start();
    expect(week(await usage())).toBe(91);
    await minutes(5);
    signInTo(AFTER);
    for (let minute = 5; minute < 15; minute++) {
      const { claude, claudeProfiles } = await usage();
      expect([minute, claude.limits, claudeProfiles]).toEqual([minute, undefined, {}]);
      await minutes(1);
    }
    await minutes(3);
    const reply = await usage();
    expect(week(reply)).toBe(12);
    expect(reply.claude.account).toBe(AFTER);
  });

  it("takes neither the headers of an earlier call nor the usage file for the new account's", async () => {
    signInTo(BEFORE);
    captureRateLimitHeaders(new Headers({ "anthropic-ratelimit-unified-7d-utilization": "0.91" }));
    const resets_at = new Date(weekEnd(BEFORE)).toISOString();
    writeUsageFile("claude", { limits: { seven_day: { utilization: 91, resets_at } } });
    const usage = start();
    expect(week(await usage())).toBe(91);
    signInTo(AFTER);
    delete used[AFTER]; // its report cannot be read
    for (const minute of [0, 10, 40]) {
      vi.setSystemTime(clock + minute * 60_000);
      await usage();
      await minutes(0.1);
      expect([minute, (await usage()).claude.limits]).toEqual([minute, undefined]);
    }
  });

  it("goes by what the seat keeper has read of the new account meanwhile", async () => {
    signInTo(BEFORE);
    const usage = start();
    await usage();
    signInTo(AFTER);
    keeperReads({ [AFTER]: 30 });
    await minutes(10);
    expect(routed()).toEqual({ window: undefined, week: 30 });
    expect(gate()).toBe("primary_has_headroom");
    const { claude } = await usage();
    expect(claude).toMatchObject({ account: AFTER, limits: { seven_day: { utilization: 30 } } });
  });

  it("does not route by it either when its week tells whose report it is", async () => {
    signInTo(BEFORE);
    start();
    await minutes(5);
    signInTo(AFTER);
    keeperReads({ [BEFORE]: 91 });
    await minutes(5);
    expect(routed()).toEqual(NOTHING);
    expect(gate()).toBe("usage_data_unavailable");
  });

  it("does not publish a report whose login changed while another provider was still asked", async () => {
    storeLogins({ "github-copilot:github": "fake" });
    let answer!: (r: Response) => void;
    copilot = () => new Promise<Response>((resolve) => (answer = resolve));
    signInTo(BEFORE);
    start();
    await minutes(0.1);
    signInTo(AFTER);
    answer(Response.json({ quota_snapshots: { chat: { percent_remaining: 80 } } }));
    await minutes(0.1);
    expect(getUsageSnapshot()?.windows).toHaveProperty("github-copilot");
    expect(routed()).toEqual(NOTHING);
  });

  it("does not take over a report from before any account was known", async () => {
    writeLogin(tokenOf(BEFORE));
    const usage = start();
    expect(week(await usage())).toBe(91);
    signInTo(AFTER);
    expect((await usage()).claude.limits).toBeUndefined();
    await minutes(10);
    expect(routed()).toEqual(NOTHING);
    expect((await usage()).claude.limits).toBeUndefined();
    await minutes(8);
    expect(week(await usage())).toBe(12); // it is not kept for its half hour either
  });
});

describe("a report goes on counting", () => {
  it("for its hour, under the time it was read, when the same account only has a new token", async () => {
    signInTo(BEFORE);
    const usage = start();
    await minutes(25);
    writeLogin(`${tokenOf(BEFORE)}-renewed`);
    used[BEFORE] = 93;
    await minutes(9); // read again at 30, and the gateway still has the token from before
    await vi.waitFor(() => expect(filed(BEFORE)?.fetchedAt).toBe(clock));
    expect(routed()).toEqual({ window: 91, week: 91 });
    expect(getUsageSnapshot()?.lastSuccessfulFetch).toBe(clock);
    expect((await usage()).claude).toMatchObject({
      account: BEFORE,
      limits: { seven_day: { utilization: 91 } },
      notes: { seven_day: `as of ${stamp(clock, Date.now())}` },
    });
    await minutes(11);
    expect(week(await usage())).toBe(93);
  });

  it("CONTROL: when its week is the one of the account in use, whatever its token", async () => {
    storeLogins({ "anthropic:claude-cli": `${tokenOf(BEFORE)}-older` });
    signInTo(BEFORE);
    keeperReads({ [BEFORE]: 90 });
    const { claude } = await start()();
    expect(claude).toMatchObject({ account: BEFORE, limits: { seven_day: { utilization: 91 } } });
    expect(routed()).toEqual({ window: 91, week: 91 });
  });

  it("CONTROL: when it is the one of a login with a token of its own", async () => {
    storeLogins({ "anthropic:own": `${tokenOf(BEFORE)}-of-its-own` });
    signInTo(AFTER);
    const { claudeProfiles } = await start()();
    expect(claudeProfiles.own.limits.seven_day.utilization).toBe(91);
    expect(claudeProfiles["claude-cli"].limits.seven_day.utilization).toBe(12);
    expect(getUsageSnapshot()?.providers.anthropic?.accounts).toHaveLength(2);
  });

  it("CONTROL: on a Mac, where the login is in the Keychain and no report has a name", async () => {
    signInTo(BEFORE);
    delete used[BEFORE];
    const usage = start(); // reads the login, but its first question gets no answer
    await minutes(1);
    used[BEFORE] = 91;
    writeLogin("left over in the file");
    const { platform } = process;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      await minutes(9); // the gateway still has its copy, so nothing asks the Keychain here
      expect(routed()).toEqual({ window: 91, week: 91 });
      expect(week(await usage())).toBe(91);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });
});
