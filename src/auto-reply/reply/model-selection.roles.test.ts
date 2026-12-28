import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearOrcaBiasCache } from "../../infra/orca-bias-store.js";
import { resetReserveLedgerForTest } from "../../infra/thalamus-reserve.js";
import { resetCodeMarksForTest } from "../../shared/thalamus-code-rule.js";
import { resetPhaseLedger } from "../../shared/thalamus-phase-hold.js";
import { THALAMUS_ROLE_PAIRS } from "../../shared/thalamus-role-routing.js";
import { createModelSelectionState } from "./model-selection.js";

const billing = vi.hoisted(() => ({
  available: new Set<string>(),
  windows: undefined as undefined | Record<string, unknown[]>,
  claudeExtra: false,
  /** Claude seats' five-hour use, % (the five-hour reserve reads them); undefined = no seat rows. */
  claude: undefined as undefined | number[],
}));
vi.mock("../../infra/usage-snapshot-store.js", async (original) => ({
  ...(await original<typeof import("../../infra/usage-snapshot-store.js")>()),
  getUsageSnapshot: () =>
    billing.windows || billing.claude
      ? {
          ...(billing.windows ? { windows: billing.windows } : {}),
          ...(billing.claude
            ? {
                lastSuccessfulFetch: Date.now() - 60_000,
                windowsUpdatedAt: Date.now() - 60_000,
                providers: {
                  anthropic: {
                    sevenDayUtilization: 50,
                    fiveHourUtilization: Math.max(...billing.claude),
                    accounts: billing.claude.map((five, i) => ({
                      label: `seat${i}`,
                      sevenDayUtilization: 50,
                      fiveHourUtilization: five,
                      sevenDayResetAt: Date.now() + 86_400_000,
                      fiveHourResetAt: Date.now() + 3_600_000,
                    })),
                  },
                },
              }
            : {}),
        }
      : null,
  getBillingRouteView: (provider: string) => ({
    kind: "subscription",
    availability: billing.available.has(provider) ? "available" : "unverified",
    ...(provider === "claude-code" && billing.claudeExtra
      ? { extraUsageUntilMs: Date.now() + 60_000 }
      : {}),
    headroom: provider === "openai-codex" ? 0.9 : 0.1,
  }),
}));

const FABLE = "claude-code/claude-fable-5-2";
const OPUS = "claude-code/claude-opus-5-5";
const ASTRA = "openai-codex/gpt-6.3-astra";
const SONNET = "claude-code/claude-sonnet-5-5";
const HELPER = "claude-code/claude-sonnet-5-6";
const LUNA = "openai-codex/gpt-6-luna";
const HAIKU = "claude-code/claude-haiku-5-5";
let stateDir = "";
const models = Object.fromEntries(
  [
    ...Object.values(THALAMUS_ROLE_PAIRS).flat(),
    HELPER,
    LUNA,
    HAIKU,
    FABLE,
    "openai-codex/gpt-6.2-sol",
  ].map((key) => [key, { intelligenceIndex: 60 }]),
);
const cfg: OpenClawConfig = { agents: { defaults: { models } } };
const createState = (
  sessionKey: string,
  extra?: Partial<Parameters<typeof createModelSelectionState>[0]>,
) =>
  createModelSelectionState({
    cfg,
    agentCfg: cfg.agents?.defaults,
    sessionKey,
    provider: "claude-code",
    defaultProvider: "claude-code",
    model: "claude-opus-5-5",
    defaultModel: "claude-opus-5-5",
    hasModelDirective: false,
    promptText: "List the results",
    ...extra,
  });

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "thalamus-chat-role-"));
  stateDir = dir;
  const state = join(dir, "state.json");
  writeFileSync(
    state,
    JSON.stringify({
      choices: {
        "areas:book": JSON.stringify({
          on: true,
          areas: [{ id: "work" }],
          roots: { work: "tinker:mega" },
          chats: { "agent:main:tinker:ticket": "work" },
        }),
        "loop:chains": JSON.stringify([
          { master: "a", slave: "b", masterKey: "tinker:master", slaveKey: "tinker:slave" },
        ]),
      },
    }),
  );
  vi.stubEnv("TINKER_UI_STATE", state);
  vi.stubEnv("OPENCLAW_THALAMUS_COOLING_FILE", join(dir, "cooling.json"));
  vi.stubEnv("OPENCLAW_THALAMUS_ROUTING", "on");
  vi.stubEnv("OPENCLAW_THALAMUS_DEFAULTS_FILE", join(dir, "defaults.json"));
  vi.stubEnv("OPENCLAW_THALAMUS_PEER_FIRST", "openai");
  writeFileSync(
    join(dir, "defaults.json"),
    JSON.stringify({ default: { model: FABLE }, smart: { model: FABLE } }),
  );
  vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
  billing.available = new Set(["claude-code", "openai-codex"]);
  billing.windows = undefined;
  billing.claudeExtra = false;
  billing.claude = undefined;
  // The five-hour reserve has its own cases at the end of this file; the rest test the routing without it.
  vi.stubEnv("OPENCLAW_THALAMUS_FIVEH_RESERVE", "off");
  resetReserveLedgerForTest();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetCodeMarksForTest();
});

it.each([
  ["mega", "megachat"],
  ["ticket", "worker"],
  ["master", "worker"],
  ["slave", "slave"],
] as const)("runs %s Auto on its lead then the persisted %s alternatives", async (key, role) => {
  // Role leads (2026-12-21): Astra leads every chat but the mega-chats, which run Opus here.
  const lead = role === "megachat" ? OPUS : ASTRA;
  const state = await createState(`agent:main:tinker:${key}`);
  expect(state.thalamusStrictFallback).toBe(true);
  expect(`${state.provider}/${state.model}`).toBe(lead);
  expect(
    [`${state.provider}/${state.model}`, ...(state.thalamusRoute?.chain ?? [])].sort(),
  ).toEqual(
    [
      ...new Set([lead, ...(role === "slave" ? [HELPER, ASTRA] : THALAMUS_ROLE_PAIRS[role])]),
    ].sort(),
  );
});

it("uses a verified seat, then queues costed workers when Auto cannot verify any seat", async () => {
  billing.available.delete("claude-code");
  const available = await createState("tinker:slave");
  expect(available.provider).toBe("openai-codex");
  expect(available.thalamusRoute?.chain).toEqual([]);
  billing.available.clear();
  // An unverified default cannot be used to service a worker. Mega-chat behaviour is unchanged.
  for (const key of ["tinker:slave", "tinker:mega", "tinker:master"]) {
    const none = await createState(key);
    expect(none.thalamusNoCapacity).toBe(
      key === "tinker:mega" ? undefined : key === "tinker:slave" ? "slave" : "worker",
    );
    expect(none.thalamusStrictFallback).toBeUndefined();
  }
  expect((await createState("tinker:unbound")).thalamusNoCapacity).toBeUndefined();
});

it("preserves a user pin but ignores an old automatic override", async () => {
  const override = { providerOverride: "claude-code", modelOverride: "claude-opus-5-5" };
  const pinned = await createState("tinker:slave", {
    sessionEntry: { ...override, modelOverrideSource: "user" } as never,
  });
  expect(pinned.model).toBe("claude-opus-5-5");
  expect(pinned.thalamusStrictFallback).toBeUndefined();
  const auto = await createState("tinker:slave", {
    sessionEntry: { ...override, modelOverrideSource: "auto" } as never,
  });
  expect(auto.thalamusStrictFallback).toBe(true);
});

it("runs a plain tab like a ticket, on Astra, and leaves an explicit Fable pin alone", async () => {
  setRows(3);
  const state = await createState("tinker:unbound", {
    provider: "openai-codex",
    model: "gpt-6.2-sol",
  });
  expect(`${state.provider}/${state.model}`).toBe(ASTRA);
  expect(state.thalamusRoute?.chain).not.toContain(FABLE);
  const pinned = await createState("tinker:mega", {
    sessionEntry: {
      providerOverride: "claude-code",
      modelOverride: "claude-fable-5-2",
      modelOverrideSource: "user",
    } as never,
  });
  expect(`${pinned.provider}/${pinned.model}`).toBe(FABLE);
  expect(pinned.thalamusAutoChat).toBeUndefined();
});

// 2026-12-13 (09:00/09:01): Auto follows the picker row of the bias in force, model AND effort.
const setRows = (biasIdx: number) => {
  writeFileSync(
    join(stateDir, "defaults.json"),
    JSON.stringify({
      smart: { model: ASTRA, effort: "high" },
      default: { model: OPUS, effort: "medium" },
      budget: { model: "claude-code/claude-sonnet-5-5", effort: "medium" },
    }),
  );
  writeFileSync(join(stateDir, "bias.json"), JSON.stringify({ biasIdx, ts: 1 }));
  vi.stubEnv("OPENCLAW_ORCA_BIAS_FILE", join(stateDir, "bias.json"));
  clearOrcaBiasCache();
};

it.each([
  ["mega", 6, ASTRA, "high", "smart row"],
  ["mega", 3, OPUS, "medium", "default row"],
  ["ticket", 6, ASTRA, "max", "worker share"],
  ["ticket", 3, ASTRA, "max", "worker share"],
  ["slave", 3, ASTRA, "max", "slave share"],
] as const)(
  "runs %s at bias %s on %s@%s: the row leads a mega-chat, Astra at max leads the rest",
  async (key, bias, model, effort, reason) => {
    setRows(bias);
    const state = await createState(`agent:main:tinker:${key}`, {
      promptText: "List the results",
    });
    expect(`${state.provider}/${state.model}`).toBe(model);
    expect(state.thalamusRoute?.effort).toBe(effort);
    expect(state.thalamusRoute?.reason).toContain(reason);
    expect(state.thalamusStrictFallback).toBe(true);
  },
);

it("keeps the Default row's Opus at its row effort, whatever the task asks", async () => {
  setRows(3);
  const state = await createState("agent:main:tinker:mega", {
    promptText: "Debug a concurrency regression",
  });
  expect(`${state.provider}/${state.model}`).toBe(OPUS);
  expect(state.thalamusRoute?.effort).toBe("medium");
});

it("falls back to a subscription model and says so when the row's model cannot run", async () => {
  setRows(6);
  billing.available.delete("openai-codex");
  const state = await createState("agent:main:tinker:mega");
  expect(`${state.provider}/${state.model}`).toBe(OPUS);
  expect(state.thalamusRoute?.reason).toContain("cannot run now");
  expect(state.thalamusStrictFallback).toBe(true);
});

const WEEK = 7 * 24 * 3600 * 1000;
const windows = (claude: number, gpt: number) => {
  const resetAtMs = Date.now() + WEEK / 2;
  billing.windows = {
    "claude-code": [{ label: "7-day", usedPercent: claude, resetAtMs }],
    "openai-codex": [{ label: "7-day", usedPercent: gpt, resetAtMs }],
  };
};

it("moves tickets to Opus before ChatGPT runs dry, and leaves mega-chats on the row", async () => {
  setRows(3);
  windows(70, 30);
  const ticket = await createState("agent:main:tinker:ticket");
  expect(`${ticket.provider}/${ticket.model}`).toBe(ASTRA);
  expect(ticket.thalamusRoute?.reason).toMatch(/openai 70% left.*anthropic 30% left/);
  expect((await createState("agent:main:tinker:mega")).model).toBe("claude-opus-5-5");
  windows(30, 85);
  const back = await createState("agent:main:tinker:ticket");
  expect(`${back.provider}/${back.model}`).toBe(OPUS);
  expect(back.thalamusRoute?.effort).toBe("medium");
  expect(back.thalamusRoute?.chain).toEqual([ASTRA]);
});

it("keeps a warm chat where it is when the two are close", async () => {
  setRows(3);
  resetPhaseLedger();
  windows(31, 50);
  const entry = { modelProvider: "claude-code", model: "claude-opus-5-5", totalTokens: 120_000 };
  const prompt = { promptText: "Implement the retry in src/gateway/call.ts and run vitest" };
  const at = async (endedAt: number) =>
    (
      await createState("agent:main:tinker:ticket", {
        ...prompt,
        sessionEntry: { ...entry, endedAt } as never,
      })
    ).model;
  const warm = await at(Date.now() - 60_000);
  const cold = await at(Date.now() - 3 * 3600_000);
  expect([warm, cold]).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
});

it("keeps the existing mega-chat extra grant but never spends it on a costed ticket", async () => {
  setRows(3);
  billing.available.delete("claude-code");
  billing.claudeExtra = true;
  for (const key of ["mega", "ticket"]) {
    const state = await createState(`agent:main:tinker:${key}`);
    expect(`${state.provider}/${state.model}`).toBe(ASTRA);
  }
  billing.available.delete("openai-codex");
  for (const key of ["mega", "ticket"]) {
    const paid = await createState(`agent:main:tinker:${key}`);
    if (key === "ticket") expect(paid.thalamusNoCapacity).toBe("worker");
    else expect(`${paid.provider}/${paid.model}`).toBe(OPUS);
  }
});

it("goes back to workers on Opus and slaves on Sonnet with one setting", async () => {
  vi.stubEnv("OPENCLAW_THALAMUS_QUOTA_SHARE", "off");
  setRows(3);
  windows(70, 5);
  const ticket = await createState("agent:main:tinker:ticket");
  expect(`${ticket.provider}/${ticket.model}`).toBe(OPUS);
  const slave = await createState("agent:main:tinker:slave");
  expect(`${slave.provider}/${slave.model}`).toBe(SONNET);
});

// CODE RUNS ON OPUS OR ASTRA (2026-12-21, owner order): src/shared/thalamus-code-rule.ts.
const CODE = "Implement the retry in src/gateway/call.ts and run vitest";
const SOL = "openai-codex/gpt-6.2-sol";

it("puts a slave's code on Astra with Opus behind it, and a mega-chat's code on Opus", async () => {
  const state = await createState("tinker:slave", { promptText: CODE });
  expect(`${state.provider}/${state.model}`).toBe(ASTRA);
  expect(state.thalamusRoute?.chain).toEqual([OPUS]);
  expect(state.thalamusStrictFallback).toBe(true);
  setRows(6);
  const mega = await createState("agent:main:tinker:mega", { promptText: CODE });
  expect(`${mega.provider}/${mega.model}`).toBe(OPUS);
  expect(mega.thalamusRoute?.chain).toEqual([ASTRA]);
});

it("reports an excluded Astra and rechecks the same code ticket on its next turn", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    billing.available.delete("openai-codex");
    const key = "agent:main:tinker:ticket";
    expect((await createState(key, { promptText: CODE })).provider).toBe("claude-code");
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        "excluded=openai-codex/gpt-6.3-astra (subscription capacity is unverified)",
      ),
    );
    billing.available.add("openai-codex");
    expect((await createState(key, { promptText: "continue" })).provider).toBe("openai-codex");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("code=session-mark"));
  } finally {
    log.mockRestore();
  }
});

it("makes a code turn wait only when neither Opus nor Astra can run", async () => {
  billing.available.clear();
  const state = await createState("agent:main:tinker:ticket", { promptText: CODE });
  expect(state.thalamusNoCapacity).toBe("code");
  billing.available.add("claude-code");
  const opus = await createState("agent:main:tinker:ticket", { promptText: CODE });
  expect(`${opus.provider}/${opus.model}`).toBe(OPUS);
});

it("keeps non-code work on Astra when Claude is out", async () => {
  billing.available.delete("claude-code");
  const state = await createState("agent:main:tinker:ticket", { promptText: "List the results" });
  expect(state.provider).toBe("openai-codex");
  expect(state.thalamusNoCapacity).toBeUndefined();
});

it("reads an agent's seat pin on a ticket as Auto, keeps it on a mega-chat's other work, and never touches the owner's pick", async () => {
  const pin = {
    providerOverride: "openai-codex",
    modelOverride: "gpt-6.2-sol",
    modelOverrideSource: "user",
  };
  const agentPin = { ...pin, modelOverrideBy: "agent" };
  const code = await createState("agent:main:tinker:ticket", {
    promptText: CODE,
    sessionEntry: agentPin as never,
  });
  expect(`${code.provider}/${code.model}`).toBe(ASTRA);
  expect(code.thalamusRoute?.reason).toContain(`agent pin ${SOL} read as Auto`);
  const plain = await createState("agent:main:tinker:ticket", {
    sessionEntry: {
      ...agentPin,
      providerOverride: "claude-code",
      modelOverride: "claude-opus-5-5",
    } as never,
  });
  expect(`${plain.provider}/${plain.model}`).toBe(ASTRA);
  const mine = await createState("agent:main:tinker:ticket", {
    sessionEntry: {
      ...pin,
      providerOverride: "claude-code",
      modelOverride: "claude-opus-5-5",
    } as never,
  });
  expect(mine.thalamusRoute).toBeUndefined();
  const other = await createState("agent:main:tinker:mega", {
    promptText: "List the results",
    sessionEntry: agentPin as never,
  });
  expect(`${other.provider}/${other.model}`).toBe(SOL);
  const owner = await createState("agent:main:tinker:mega", {
    promptText: CODE,
    sessionEntry: pin as never,
  });
  expect(`${owner.provider}/${owner.model}`).toBe(SOL);
  expect(owner.thalamusRoute).toBeUndefined();
});

it("keeps a ticket that did code inside the code pair for a plain continue turn", async () => {
  await createState("tinker:slave", { promptText: CODE });
  const next = await createState("tinker:slave", { promptText: "continue" });
  expect(next.thalamusRoute?.reason).toContain("slave code share");
  expect(next.thalamusRoute?.chain).toEqual([OPUS]);
});

// FIVE-HOUR RESERVE (owner request, 2026-12-24): automatic picks leave ~10 % of each Claude seat's five-hour window.
it("five-hour reserve: a ticket leaves Claude when every seat would pass 90 %, the mega-chat keeps Opus", async () => {
  vi.stubEnv("OPENCLAW_THALAMUS_FIVEH_RESERVE", "10");
  billing.claude = [95, 96];
  const ticket = await createState("agent:main:tinker:ticket");
  expect(ticket.provider).toBe("openai-codex");
  expect([
    `${ticket.provider}/${ticket.model}`,
    ...(ticket.thalamusRoute?.chain ?? []),
  ]).not.toContain(OPUS);
  const mega = await createState("agent:main:tinker:mega");
  expect(`${mega.provider}/${mega.model}`).toBe(OPUS);
});

it("five-hour reserve: with only a held Claude left the turn waits, and runs on Claude once a seat has room", async () => {
  vi.stubEnv("OPENCLAW_THALAMUS_FIVEH_RESERVE", "10");
  billing.available = new Set(["claude-code"]);
  billing.claude = [95];
  const held = await createState("agent:main:tinker:ticket");
  expect(held.thalamusNoCapacity).toBe("worker");
  billing.claude = [40]; // the window reset, or another seat freed up
  const after = await createState("agent:main:tinker:ticket");
  expect(after.thalamusNoCapacity).toBeUndefined();
  expect(after.provider).toBe("claude-code");
});

it("five-hour reserve: simultaneous starts count before the next reading shows them", async () => {
  vi.stubEnv("OPENCLAW_THALAMUS_FIVEH_RESERVE", "10");
  billing.available = new Set(["claude-code"]);
  billing.claude = [88];
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await createState(`agent:main:tinker:ticket`));
  // 88 + 1 per start: the starts at 88, 89 and 90 run; the fourth would take the seat to 91 and waits.
  expect(runs.map((r) => r.thalamusNoCapacity ?? r.provider)).toEqual([
    "claude-code",
    "claude-code",
    "claude-code",
    "worker",
  ]);
});

it("five-hour reserve: a user's own pick of Opus is never held", async () => {
  vi.stubEnv("OPENCLAW_THALAMUS_FIVEH_RESERVE", "10");
  billing.claude = [99];
  const pinned = await createState("agent:main:tinker:ticket", {
    sessionEntry: {
      providerOverride: "claude-code",
      modelOverride: "claude-opus-5-5",
      modelOverrideSource: "user",
    } as never,
  });
  expect(`${pinned.provider}/${pinned.model}`).toBe(OPUS);
  expect(pinned.thalamusNoCapacity).toBeUndefined();
});

it("limits scan fallbacks, respects a picker pin, and never downgrades a marked follow-up", async () => {
  const promptText = "Extract dates: April 4";
  const key = "agent:main:tinker:ticket";
  const scan = await createState(key, { promptText });
  expect(`${scan.provider}/${scan.model}`).toBe(LUNA);
  expect(scan.thalamusRoute?.chain).toEqual([HAIKU]);
  const pinned = await createState(key, {
    promptText,
    sessionEntry: {
      providerOverride: "claude-code",
      modelOverride: "claude-opus-5-5",
      modelOverrideSource: "user",
    } as never,
  });
  expect(pinned.thalamusStrictFallback).toBeUndefined();
  expect(pinned.model).toBe("claude-opus-5-5");
  await createState(key, { promptText: CODE });
  const marked = await createState(key, { promptText });
  expect(`${marked.provider}/${marked.model}`).toBe(ASTRA);
  expect(marked.thalamusRoute?.chain).toEqual([OPUS]);
});
