import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAreaView } from "../gateway/tab-chain-contract.js";
import type { PolicyCandidate } from "../shared/thalamus-role-policy.js";
import {
  objectiveForChat,
  objectiveForSpawn,
  resetRoleShadowTurns,
  roleShadowTurnKey,
  runRoleShadow,
  type RoleShadowInput,
} from "./thalamus-role-shadow.js";

const OPUS = "claude-code/claude-opus-5-5";
const SOL = "openai-codex/gpt-6.2-sol";
const SONNET = "claude-code/claude-sonnet-5-5";
const TERRA = "openai-codex/gpt-6.1-terra";
const TASK = "Rename the field secretFieldXYZ and run the tests with vitest";

const policyCfg = (rolePolicy: Record<string, unknown>) => ({
  plugins: { entries: { "tinkerclaw-thalamus": { config: { rolePolicy } } } },
});
const all = (pair: string): PolicyCandidate[] =>
  ({
    megachat: [OPUS, "openai-codex/gpt-6.3-astra"],
    worker: [OPUS, SOL],
    slave: [SONNET, TERRA],
  })[pair]!.map((key) => ({ key, available: true }));

function input(over: Partial<RoleShadowInput> = {}): RoleShadowInput {
  return {
    cfg: policyCfg({ shadowSince: 1_000 }),
    site: "subagent",
    sessionKey: "agent:main:subagent:x",
    objective: () => ({ ticketKey: "agent:main:tinker:t", via: "spawn", createdAt: 2_000 }),
    turnKey: "run-1",
    runId: "run-1",
    hints: () => ({ site: "subagent", spawnDepth: 1, task: TASK }),
    pin: null,
    candidatesFor: (pair) => all(pair),
    live: { model: OPUS, effort: "high", effortStage: "final" },
    effortApplies: true,
    ...over,
  };
}

beforeEach(() => resetRoleShadowTurns());

describe("runRoleShadow", () => {
  it("off computes nothing: no hints, no candidates, no record", () => {
    const emit = vi.fn();
    const hints = vi.fn();
    const candidatesFor = vi.fn();
    const out = runRoleShadow(input({ cfg: policyCfg({ mode: "off" }), hints, candidatesFor }), {
      emit,
    });
    expect(out).toMatchObject({ recorded: false, policy: null, apply: null });
    expect(hints).not.toHaveBeenCalled();
    expect(candidatesFor).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("B3: records only turns of an objective created at or after shadowSince", () => {
    const emit = vi.fn();
    const hints = vi.fn(() => ({ site: "subagent" as const, spawnDepth: 1, task: TASK }));
    const candidatesFor = vi.fn(all);
    const at = (createdAt: number | null) => () => ({
      ticketKey: "agent:main:tinker:t",
      via: "ticket" as const,
      createdAt,
    });
    const run = (over: Partial<RoleShadowInput>) =>
      runRoleShadow(input({ hints, candidatesFor, ...over }), { emit }).recorded;
    expect(run({ objective: at(999) })).toBe(false);
    expect(run({ objective: at(null) })).toBe(false);
    expect(run({ objective: () => null })).toBe(false);
    // newTicketsOnly=false drops the age cut, never the objective.
    const ALL = policyCfg({ shadowSince: 1_000, newTicketsOnly: false });
    expect(run({ cfg: ALL, objective: () => null })).toBe(false);
    expect(hints).not.toHaveBeenCalled();
    expect(candidatesFor).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(run({ cfg: ALL, objective: at(999) })).toBe(true);
    expect(emit.mock.calls[0]![0].data.objective).toEqual({
      ticketKey: "agent:main:tinker:t",
      via: "ticket",
      createdAt: 999,
    });
  });

  it("11: the cheap checks run before the objective is read", () => {
    const objective = vi.fn(() => null);
    runRoleShadow(input({ cfg: policyCfg({ mode: "off", shadowSince: 1 }), objective }), {
      emit: vi.fn(),
    });
    runRoleShadow(input({ cfg: policyCfg({}), objective }), { emit: vi.fn() });
    expect(objective).not.toHaveBeenCalled();
  });

  it("B3: no run id, no row; distinct run ids are distinct rows", () => {
    const emit = vi.fn();
    const objective = vi.fn(input().objective);
    runRoleShadow(input({ runId: undefined, turnKey: "fp", objective }), { emit });
    expect(emit).not.toHaveBeenCalled();
    // 11: in shadow such a turn is not even read.
    expect(objective).not.toHaveBeenCalled();
    runRoleShadow(input({ runId: "r1", turnKey: "r1" }), { emit });
    runRoleShadow(input({ runId: "r2", turnKey: "r2" }), { emit });
    expect(emit.mock.calls.map((c) => c[0].runId)).toEqual(["r1", "r2"]);
  });

  it("9: an effort read before the final resolution is labelled and never claimed equal", () => {
    const emit = vi.fn();
    runRoleShadow(
      input({ live: { model: SONNET, effort: "medium", effortStage: "pre-directive" } }),
      { emit },
    );
    expect(emit.mock.calls[0]![0].data).toMatchObject({
      live: { model: SONNET, effort: "medium", effortStage: "pre-directive" },
      same: { model: true, effort: null },
    });
  });

  it("9: applied says what the call site really changes", () => {
    const ENF = policyCfg({ mode: "enforce", shadowSince: 1_000 });
    const data = (over: Partial<RoleShadowInput>) => {
      const emit = vi.fn();
      resetRoleShadowTurns();
      runRoleShadow(input({ cfg: ENF, ...over }), { emit });
      return emit.mock.calls[0]![0].data;
    };
    // Same model, other effort, and the site can set it.
    const live = { model: SONNET, effort: "high", effortStage: "final" as const };
    expect(data({ live })).toMatchObject({
      applied: true,
      appliedModel: false,
      appliedEffort: true,
    });
    // Same model, other effort, but a pin later decides the effort: unknown, not applied.
    expect(data({ live, effortApplies: null })).toMatchObject({
      applied: false,
      appliedModel: false,
      appliedEffort: null,
    });
    expect(data({ live, effortApplies: false })).toMatchObject({
      applied: false,
      appliedEffort: false,
    });
    // Same model, same effort: nothing changes.
    expect(data({ live: { ...live, effort: "medium" } })).toMatchObject({
      applied: false,
      appliedModel: false,
      appliedEffort: false,
    });
    // Other model.
    expect(data({})).toMatchObject({ applied: true, appliedModel: true });
    // Shadow never says applied.
    expect(data({ cfg: policyCfg({ shadowSince: 1_000 }) })).toMatchObject({
      applied: false,
      appliedModel: false,
      appliedEffort: false,
    });
  });

  it("shadow records both picks once and hands nothing back to apply", () => {
    const emit = vi.fn();
    const out = runRoleShadow(input(), { emit, now: () => 42 });
    expect(out.recorded).toBe(true);
    expect(out.apply).toBeNull();
    expect(emit).toHaveBeenCalledTimes(1);
    const evt = emit.mock.calls[0]![0];
    expect(evt).toMatchObject({
      runId: "run-1",
      sessionKey: "agent:main:subagent:x",
      stream: "thalamus-role",
      data: {
        phase: "role-shadow",
        mode: "shadow",
        site: "subagent",
        role: "executor",
        policy: { model: SONNET, effort: "medium" },
        live: { model: OPUS, effort: "high", effortStage: "final" },
        same: { model: false, effort: false },
        applied: false,
        pinned: false,
        axes: { complexity: "medium", verifiability: "mechanical" },
        objective: { ticketKey: "agent:main:tinker:t", via: "spawn", createdAt: 2_000 },
        shadowSince: 1_000,
        spawnDepth: 1,
        t: 42,
      },
    });
    expect(JSON.stringify(evt)).not.toContain("secretFieldXYZ");
  });

  it("one record per turn per session", () => {
    const emit = vi.fn();
    const first = runRoleShadow(input(), { emit });
    const again = runRoleShadow(input(), { emit });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(again.recorded).toBe(false);
    // A repeat in shadow reuses nothing: no pick is cached (review B1), and there is nothing to apply.
    expect(first.policy).not.toBeNull();
    expect(again).toMatchObject({ policy: null, apply: null });
    runRoleShadow(input({ turnKey: "run-2", runId: "run-2" }), { emit });
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("a worker carries a delegation estimate with its provenance", () => {
    const emit = vi.fn();
    runRoleShadow(
      input({
        hints: () => ({
          site: "subagent",
          spawnDepth: 2,
          task: "Plan the change, verify it, merge it",
        }),
      }),
      { emit },
    );
    const d = emit.mock.calls[0]![0].data;
    expect(d.role).toBe("worker");
    expect(d.policy.model).toBe(OPUS);
    expect(d.delegation?.provenance).toMatchObject({
      coldStart: "observed",
      unitTokens: "estimated",
    });
  });

  it("enforce hands the policy pick back with its candidate", () => {
    const out = runRoleShadow(input({ cfg: policyCfg({ mode: "enforce", shadowSince: 1_000 }) }), {
      emit: vi.fn(),
    });
    expect(out.apply).toMatchObject({
      model: SONNET,
      effort: "medium",
      candidate: { key: SONNET },
    });
  });

  it("a pin is the policy pick and is never replaced, even in enforce", () => {
    const emit = vi.fn();
    const candidatesFor = vi.fn(all);
    const out = runRoleShadow(
      input({
        cfg: policyCfg({ mode: "enforce", shadowSince: 1_000 }),
        pin: { model: "claude-code/claude-fable-5-2", effort: "max" },
        candidatesFor,
      }),
      { emit },
    );
    expect(out.apply).toBeNull();
    expect(candidatesFor).not.toHaveBeenCalled();
    expect(emit.mock.calls[0]![0].data).toMatchObject({
      pinned: true,
      reason: "explicit pin wins",
    });
  });

  it("a session with no role records nothing", () => {
    const emit = vi.fn();
    runRoleShadow(input({ site: "chat", hints: () => ({ site: "chat", task: TASK }) }), { emit });
    expect(emit).not.toHaveBeenCalled();
  });

  it("never throws into the turn", () => {
    const emit = vi.fn();
    const out = runRoleShadow(
      input({
        candidatesFor: () => {
          throw new Error("board broke");
        },
      }),
      { emit },
    );
    expect(out).toMatchObject({ recorded: false, apply: null });
    expect(emit).not.toHaveBeenCalled();
  });

  it("B1: a cached enforce pick never applies after a switch to shadow, a new pin or off", () => {
    const emit = vi.fn();
    const ENF = policyCfg({ mode: "enforce", shadowSince: 1_000 });
    expect(runRoleShadow(input({ cfg: ENF }), { emit }).apply).not.toBeNull();
    // Same session, same turn: the mode and the pin are read fresh, the routing result is never reused.
    const pin = { model: OPUS, effort: null };
    expect(
      runRoleShadow(input({ cfg: policyCfg({ mode: "shadow", shadowSince: 1_000 }), pin }), {
        emit,
      }).apply,
    ).toBeNull();
    expect(
      runRoleShadow(input({ cfg: policyCfg({ mode: "shadow", shadowSince: 1_000 }) }), { emit })
        .apply,
    ).toBeNull();
    expect(runRoleShadow(input({ cfg: ENF, pin }), { emit }).apply).toBeNull();
    expect(runRoleShadow(input({ cfg: policyCfg({ mode: "off" }) }), { emit }).apply).toBeNull();
    // Still one record for the turn.
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("B1: enforce re-reads availability on a repeat of the same turn", () => {
    const emit = vi.fn();
    const ENF = policyCfg({ mode: "enforce", shadowSince: 1_000 });
    expect(runRoleShadow(input({ cfg: ENF }), { emit }).apply?.model).toBe(SONNET);
    const spent = (pair: string) =>
      all(pair).map((c) => (c.key === SONNET ? { ...c, available: false } : c));
    expect(runRoleShadow(input({ cfg: ENF, candidatesFor: spent }), { emit }).apply?.model).toBe(
      TERRA,
    );
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("B3: a chat's objective is its own ticket, or the ticket that masters its chain", () => {
    const SINCE = Date.parse("2026-12-13T16:00:00Z");
    const keyAt = (ms: number) => `agent:main:tinker:${ms.toString(36)}`;
    const TICKET = keyAt(SINCE + 10);
    const SLAVE = keyAt(SINCE + 20);
    const LONER = keyAt(SINCE + 30);
    const view = resolveAreaView(
      {
        choices: {
          "areas:book": JSON.stringify({
            on: true,
            areas: [{ id: "work" }],
            roots: { work: "tinker:mega" },
            chats: { [TICKET]: "work" },
          }),
        },
        // The ticket's tab is older than its key: a /clear gave the tab a fresh key, the tab id kept its birth.
        tabs: [{ id: `tab-${(SINCE - 5_000).toString(36)}ab12`, sessionKey: TICKET }],
      },
      undefined,
    );
    const chains = [
      { master: { tabId: "a", sessionKey: TICKET }, slave: { tabId: "b", sessionKey: SLAVE } },
      {
        master: { tabId: "c", sessionKey: LONER },
        slave: { tabId: "d", sessionKey: keyAt(SINCE + 40) },
      },
    ];
    const desk = { view, chains };
    expect(objectiveForChat(desk, TICKET)).toEqual({
      ticketKey: TICKET,
      via: "ticket",
      createdAt: SINCE - 5_000,
    });
    expect(objectiveForChat(desk, SLAVE)).toMatchObject({ ticketKey: TICKET, via: "chain-slave" });
    expect(objectiveForChat(desk, LONER)).toBeNull();
    expect(objectiveForChat(desk, "agent:main:tinker:mega")).toBeNull();
    expect(objectiveForChat({ view: null, chains: [] }, TICKET)).toBeNull();
    // A ticket with no readable stamp has an unknown age, never a guessed one.
    const named = resolveAreaView(
      {
        choices: {
          "areas:book": JSON.stringify({
            on: true,
            areas: [{ id: "work" }],
            roots: { work: "tinker:mega" },
            chats: { "agent:main:tinker:ticket": "work" },
          }),
        },
      },
      undefined,
    );
    expect(objectiveForChat({ view: named, chains: [] }, "agent:main:tinker:ticket")).toMatchObject(
      {
        createdAt: null,
      },
    );
    // A spawn walks up its spawners to the chat that owns it; a headless spawn has no objective.
    const store: Record<string, { spawnedBy?: string; parentSessionKey?: string }> = {
      "agent:main:subagent:one": { spawnedBy: TICKET },
      "agent:main:subagent:two": { spawnedBy: "agent:main:subagent:one" },
      "agent:main:subagent:loop": { spawnedBy: "agent:main:subagent:loop" },
    };
    expect(objectiveForSpawn(desk, store, "agent:main:subagent:two")).toMatchObject({
      ticketKey: TICKET,
      via: "spawn",
    });
    expect(objectiveForSpawn(desk, store, undefined)).toBeNull();
    expect(objectiveForSpawn(desk, store, "agent:main:subagent:loop")).toBeNull();
    expect(objectiveForSpawn(desk, store, "agent:main:orchestrator")).toBeNull();
  });

  it("the turn key is a fingerprint, not the text", () => {
    const k = roleShadowTurnKey(TASK);
    expect(k).not.toContain("secret");
    expect(k).toBe(roleShadowTurnKey(TASK));
    expect(k).not.toBe(roleShadowTurnKey(`${TASK}.`));
  });
});
