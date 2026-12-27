import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import { resetRoleShadowTurns } from "../../infra/thalamus-role-shadow.js";
import { THALAMUS_ROLE_PAIRS } from "../../shared/thalamus-role-routing.js";
import { createModelSelectionState } from "./model-selection.js";

// FORK 2026-12-13 — the role policy shadow at the chat call site. Same fixture as model-selection.roles.test.ts.
const billing = vi.hoisted(() => ({ available: new Set<string>() }));
// Review 11: count the catalog builds, so a shadow turn can be shown to add none.
const counts = vi.hoisted(() => ({ catalog: 0 }));
vi.mock("../../infra/thalamus-board-build.js", async (original) => {
  const mod = await original<typeof import("../../infra/thalamus-board-build.js")>();
  return {
    ...mod,
    buildThalamusCatalog: (...args: Parameters<typeof mod.buildThalamusCatalog>) => {
      counts.catalog += 1;
      return mod.buildThalamusCatalog(...args);
    },
  };
});
vi.mock("../../infra/usage-snapshot-store.js", async (original) => ({
  ...(await original<typeof import("../../infra/usage-snapshot-store.js")>()),
  getBillingRouteView: (provider: string) => ({
    kind: "subscription",
    availability: billing.available.has(provider) ? "available" : "unverified",
    headroom: provider === "openai-codex" ? 0.9 : 0.1,
  }),
}));

const FABLE = "claude-code/claude-fable-5-2";
const OPUS = "claude-code/claude-opus-5-5";
const SONNET = "claude-code/claude-sonnet-5-5";
const models = Object.fromEntries(
  [...Object.values(THALAMUS_ROLE_PAIRS).flat(), FABLE].map((key) => [
    key,
    { intelligenceIndex: 60 },
  ]),
);
const withPolicy = (rolePolicy?: Record<string, unknown>): OpenClawConfig =>
  ({
    agents: { defaults: { models } },
    ...(rolePolicy
      ? { plugins: { entries: { "tinkerclaw-thalamus": { config: { rolePolicy } } } } }
      : {}),
  }) as OpenClawConfig;
// Real keys: a Tinker key is `tinker:<Date.now() in base 36>`, so it carries the moment the chat was made.
const SINCE = Date.parse("2026-12-13T16:00:00Z");
const keyAt = (ms: number) => `agent:main:tinker:${ms.toString(36)}`;
const NEW_TICKET = keyAt(SINCE + 60_000);
const OLD_TICKET = keyAt(SINCE - 86_400_000);
const SLAVE = keyAt(SINCE + 120_000);
const LONER_MASTER = keyAt(SINCE + 180_000);
const LONER_SLAVE = keyAt(SINCE + 240_000);
const UNBOUND = keyAt(SINCE + 300_000);
const MEGA = "agent:main:tinker:mega";
const OFF = withPolicy({ mode: "off" });
const SHADOW = withPolicy({ mode: "shadow", shadowSince: SINCE });
const ENFORCE = withPolicy({ mode: "enforce", shadowSince: SINCE });
const NEW_SESSION = { sessionStartedAt: SINCE + 1 } as never;
let runSeq = 0;

const createState = (
  cfg: OpenClawConfig,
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
    sessionEntry: NEW_SESSION,
    runId: `run-${++runSeq}`,
    ...extra,
  } as Parameters<typeof createModelSelectionState>[0]);

let events: AgentEventPayload[] = [];
let stop: () => void = () => {};

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "thalamus-role-shadow-"));
  const state = join(dir, "state.json");
  writeFileSync(
    state,
    JSON.stringify({
      choices: {
        "areas:book": JSON.stringify({
          on: true,
          areas: [{ id: "work" }],
          roots: { work: "tinker:mega" },
          chats: { [NEW_TICKET]: "work", [OLD_TICKET]: "work" },
        }),
        "loop:chains": JSON.stringify([
          { master: "a", slave: "b", masterKey: NEW_TICKET, slaveKey: SLAVE },
          { master: "c", slave: "d", masterKey: LONER_MASTER, slaveKey: LONER_SLAVE },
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T17:00:00Z"));
  resetRoleShadowTurns();
  counts.catalog = 0;
  events = [];
  stop = onAgentEvent((evt) => {
    if (evt.stream === "thalamus-role") events.push(evt);
  });
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("role policy shadow at the chat call site", () => {
  it.each([
    ["the root", MEGA, 0],
    ["a new ticket", NEW_TICKET, 1],
    ["the slave of a new ticket's chain", SLAVE, 1],
    ["a chain master that is no ticket", LONER_MASTER, 0],
    ["the slave of a chain that is no ticket", LONER_SLAVE, 0],
  ] as const)("%s: shadow returns the live state byte for byte", async (_name, key, rows) => {
    const off = await createState(OFF, key);
    expect(events).toHaveLength(0);
    const shadow = await createState(SHADOW, key, { runId: "run-a" });
    expect(JSON.stringify(shadow)).toBe(JSON.stringify(off));
    expect(events).toHaveLength(rows);
    if (rows) {
      expect(events[0]!.runId).toBe("run-a");
      expect(events[0]!.data).toMatchObject({
        phase: "role-shadow",
        mode: "shadow",
        site: "chat",
        applied: false,
        live: { model: `${off.provider}/${off.model}` },
        objective: { ticketKey: NEW_TICKET, createdAt: SINCE + 60_000 },
      });
      expect(JSON.stringify(events[0])).not.toContain("List the results");
      // The same run again (a second selection for one prompt) adds no record.
      await createState(SHADOW, key, { runId: "run-a" });
      expect(events).toHaveLength(1);
    }
  });

  it("a worker ticket does not take the root's row; an executor slave takes the slave pair", async () => {
    await createState(SHADOW, NEW_TICKET, { promptText: "Plan the fix and verify it" });
    await createState(SHADOW, SLAVE);
    const [ticket, slave] = events.map((e) => e.data as Record<string, any>);
    expect(ticket).toMatchObject({ role: "worker" });
    expect(THALAMUS_ROLE_PAIRS.worker).toContain(ticket!.policy.model);
    expect(slave).toMatchObject({ role: "executor" });
    expect(THALAMUS_ROLE_PAIRS.slave).toContain(slave!.policy.model);
  });

  it("B3: an old ticket whose session was reset after the stamp is not a new ticket", async () => {
    // session.ts sets sessionStartedAt to now on every new session id: it says nothing about the ticket's age.
    await createState(SHADOW, OLD_TICKET, {
      sessionEntry: { sessionStartedAt: SINCE + 5 } as never,
    });
    expect(events).toHaveLength(0);
  });

  it("B3: newTicketsOnly=false still needs an objective", async () => {
    const ALL = withPolicy({ mode: "shadow", shadowSince: SINCE, newTicketsOnly: false });
    await createState(ALL, UNBOUND);
    await createState(ALL, MEGA);
    await createState(ALL, LONER_MASTER);
    expect(events).toHaveLength(0);
    await createState(ALL, OLD_TICKET);
    expect(events).toHaveLength(1);
  });

  it("B3: two sends of the same words are two rows with their real run ids; a replay is one", async () => {
    await createState(SHADOW, NEW_TICKET, { runId: "run-x" });
    await createState(SHADOW, NEW_TICKET, { runId: "run-y" });
    await createState(SHADOW, NEW_TICKET, { runId: "run-y" });
    expect(events.map((e) => e.runId)).toEqual(["run-x", "run-y"]);
  });

  it("B3: a turn with no run id writes no row", async () => {
    await createState(SHADOW, NEW_TICKET, { runId: undefined });
    expect(events).toHaveLength(0);
  });

  it("9: the live effort is labelled pre-directive and never claimed equal", async () => {
    await createState(SHADOW, NEW_TICKET);
    expect(events[0]!.data).toMatchObject({
      live: { effortStage: "pre-directive" },
      same: { effort: null },
    });
  });

  it("an old session, a status read and an unbound chat record nothing", async () => {
    await createState(SHADOW, SLAVE, { promptText: undefined });
    await createState(SHADOW, UNBOUND);
    await createState(withPolicy(), SLAVE);
    expect(events).toHaveLength(0);
  });

  it("a pinned chat records the pin as the policy pick and keeps it", async () => {
    const pin = {
      sessionStartedAt: SINCE + 1,
      providerOverride: "claude-code",
      modelOverride: "claude-fable-5-2",
      modelOverrideSource: "user",
    } as never;
    const off = await createState(OFF, NEW_TICKET, { sessionEntry: pin });
    const shadow = await createState(SHADOW, NEW_TICKET, { sessionEntry: pin });
    expect(JSON.stringify(shadow)).toBe(JSON.stringify(off));
    expect(`${shadow.provider}/${shadow.model}`).toBe(FABLE);
    expect(events[0]!.data).toMatchObject({
      pinned: true,
      policy: { model: FABLE },
      role: "worker",
    });
  });

  it("11: a shadow turn builds no extra catalog (live role read reused, pinned and routing-off turns skip it)", async () => {
    for (const key of [NEW_TICKET, SLAVE]) {
      counts.catalog = 0;
      await createState(OFF, key);
      const off = counts.catalog;
      counts.catalog = 0;
      await createState(SHADOW, key);
      expect(counts.catalog).toBe(off);
    }
    const pin = {
      sessionStartedAt: SINCE + 1,
      providerOverride: "claude-code",
      modelOverride: "claude-fable-5-2",
      modelOverrideSource: "user",
    } as never;
    counts.catalog = 0;
    await createState(OFF, NEW_TICKET, { sessionEntry: pin });
    const offPinned = counts.catalog;
    counts.catalog = 0;
    await createState(SHADOW, NEW_TICKET, { sessionEntry: pin });
    expect(counts.catalog).toBe(offPinned);
    vi.stubEnv("OPENCLAW_THALAMUS_ROUTING", "off");
    events = [];
    counts.catalog = 0;
    await createState(OFF, NEW_TICKET);
    const offRouting = counts.catalog;
    counts.catalog = 0;
    await createState(SHADOW, NEW_TICKET);
    expect(counts.catalog).toBe(offRouting);
    expect(events).toHaveLength(0);
  });

  it("B1: an enforce pick cached for the turn is not applied after the switch to shadow", async () => {
    const off = await createState(OFF, SLAVE, { runId: "run-b1" });
    const enforced = await createState(ENFORCE, SLAVE, { runId: "run-b1" });
    expect(THALAMUS_ROLE_PAIRS.slave).toContain(`${enforced.provider}/${enforced.model}`);
    // Same session, same run, config switched to shadow in process: the live pick, byte for byte.
    const shadow = await createState(SHADOW, SLAVE, { runId: "run-b1" });
    expect(JSON.stringify(shadow)).toBe(JSON.stringify(off));
  });

  it("enforce (off by default) keeps an executor slave inside the slave pair", async () => {
    // Role leads (2026-12-21): the live pick of a slave is Astra, the lead.
    const live = await createState(SHADOW, SLAVE);
    expect(`${live.provider}/${live.model}`).toBe("openai-codex/gpt-6.3-astra");
    const enforced = await createState(ENFORCE, SLAVE);
    expect(THALAMUS_ROLE_PAIRS.slave).toContain(`${enforced.provider}/${enforced.model}`);
    expect(enforced.thalamusRoute?.reason).toMatch(/^role policy/);
    expect(events.at(-1)!.data).toMatchObject({ mode: "enforce" });
  });
});
