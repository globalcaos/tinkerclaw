import { describe, expect, it } from "vitest";
import {
  chooseRolePick,
  classifyComplexity,
  classifyVerifiability,
  COLD_START_2026_12_13,
  correctionStep,
  estimateDelegation,
  isMeteredKey,
  parseRolePolicyConfig,
  policyEffort,
  policyPick,
  resolvePolicyRole,
  reviewWarranted,
  rolePolicyFromGatewayConfig,
  keyBirth,
  rolePolicyGate,
  type PolicyCandidate,
} from "./thalamus-role-policy.js";

const OPUS = "claude-code/claude-opus-5-5";
const SOL = "openai-codex/gpt-6.2-sol";
const SONNET = "claude-code/claude-sonnet-5-5";
const TERRA = "openai-codex/gpt-6.1-terra";
const ASTRA = "openai-codex/gpt-6.3-astra";
const FABLE = "claude-code/claude-fable-5-2";
const GEMINI = "google/gemini-3-pro";

const open = (key: string, efforts?: string[]): PolicyCandidate => ({
  key,
  available: true,
  ...(efforts ? { efforts } : {}),
});
const shut = (key: string): PolicyCandidate => ({ key, available: false });
const MED = { effort: "medium" as const, preferStronger: false };

describe("role by responsibility, not depth", () => {
  it.each([
    [{ site: "chat", chatRole: "megachat" }, "owner"],
    [{ site: "chat", chatRole: "worker" }, "worker"],
    [{ site: "cron" }, "cron"],
    [{ site: "chat" }, null],
    [{ site: "subagent", spawnDepth: 1, subagentRole: "orchestrator" }, "worker"],
    [
      { site: "subagent", spawnDepth: 1, task: "Rename the field and run the tests with vitest" },
      "executor",
    ],
    [
      {
        site: "subagent",
        spawnDepth: 3,
        task: "Plan the migration, verify it and merge the branch",
      },
      "worker",
    ],
    [{ site: "subagent", spawnDepth: 1, task: "List the files under src/shared" }, "executor"],
    [{ site: "subagent", spawnDepth: 2, task: "Make the panel nicer" }, "worker"],
    [{ site: "subagent", spawnDepth: 1 }, "worker"],
    [{ site: "chat", chatRole: "slave", task: "Format this table as markdown" }, "executor"],
  ] as const)("%j → %s", (hints, role) => {
    const out = resolvePolicyRole(hints as Parameters<typeof resolvePolicyRole>[0]);
    expect(out.role).toBe(role);
    expect(out.reason.length).toBeGreaterThan(0);
  });

  it("depth does not decide: the same task gets the same role at depth 1 and 3", () => {
    const task = "Edit config.ts to add the key and run the tests";
    expect(resolvePolicyRole({ site: "subagent", spawnDepth: 1, task }).role).toBe("executor");
    expect(resolvePolicyRole({ site: "subagent", spawnDepth: 3, task }).role).toBe("executor");
  });

  it("never returns the task text in its reason", () => {
    const task = "Rename secretFieldXYZ and run the tests";
    expect(resolvePolicyRole({ site: "subagent", task }).reason).not.toContain("secretFieldXYZ");
  });
});

describe("policy pick table", () => {
  it("owner: the picker row decides model and effort", () => {
    const p = policyPick({
      role: "owner",
      ownerRow: { key: ASTRA, effort: "high" },
      candidates: [open(OPUS), open(ASTRA, ["low", "medium", "high"])],
      effort: MED,
    });
    expect(p).toMatchObject({ model: ASTRA, effort: "high", reason: "owner's picker row" });
  });

  it("owner: Fable on the row is manual-only, so the mega-chat pair serves", () => {
    const p = policyPick({
      role: "owner",
      ownerRow: { key: FABLE, effort: "high" },
      candidates: [open(FABLE), open(OPUS), open(ASTRA)],
      effort: MED,
    });
    expect(p.model).toBe(OPUS);
    expect(p.reason).toMatch(/owner row cannot run/);
  });

  it("worker does not inherit the root's row", () => {
    const p = policyPick({
      role: "worker",
      ownerRow: { key: ASTRA, effort: "high" },
      candidates: [open(ASTRA), open(OPUS), open(SOL)],
      effort: MED,
    });
    // Its own pair's first open route, at the policy's effort: not the row's "high".
    expect(p.model).toBe(ASTRA);
    expect(p.effort).toBe("medium");
  });

  it("worker keeps the call site's order inside the pair", () => {
    expect(
      policyPick({ role: "worker", candidates: [open(OPUS), open(ASTRA)], effort: MED }).model,
    ).toBe(OPUS);
  });

  it("executor runs on the slave pair", () => {
    expect(
      policyPick({
        role: "executor",
        candidates: [open(OPUS), open(SONNET), open(TERRA)],
        effort: MED,
      }).model,
    ).toBe(SONNET);
  });

  it("hard but mechanically checkable: executor moves to the worker pair at medium", () => {
    const p = policyPick({
      role: "executor",
      candidates: [open(SONNET), open(OPUS)],
      effort: { effort: "medium", preferStronger: true },
    });
    expect(p).toMatchObject({ model: OPUS, effort: "medium" });
  });

  it("cron keeps cron-auto: the live pick is the policy pick", () => {
    expect(policyPick({ role: "cron", candidates: [open(OPUS)], effort: MED })).toMatchObject({
      keepLive: true,
      model: null,
    });
  });

  it("an explicit pin always wins, even Fable", () => {
    expect(
      policyPick({
        role: "worker",
        pin: { model: FABLE, effort: "max" },
        candidates: [open(OPUS)],
        effort: MED,
      }),
    ).toMatchObject({ model: FABLE, effort: "max", pinned: true });
  });

  it("a spent seat is skipped for its peer, and nothing outside the pair is taken", () => {
    expect(
      policyPick({ role: "worker", candidates: [shut(OPUS), open(ASTRA)], effort: MED }).model,
    ).toBe(ASTRA);
    const none = policyPick({
      role: "worker",
      candidates: [shut(OPUS), shut(ASTRA), open(SOL), open(SONNET)],
      effort: MED,
    });
    expect(none).toMatchObject({ model: null, reason: "worker pair: no capacity" });
  });

  it("never picks a metered route, even when it is open and in the candidate list", () => {
    const p = policyPick({
      role: "worker",
      candidates: [open(GEMINI), shut(OPUS), shut(SOL)],
      effort: MED,
    });
    expect(p.model).toBeNull();
    expect(isMeteredKey(GEMINI)).toBe(true);
    expect(isMeteredKey("openrouter/kimi-k3")).toBe(true);
    expect([OPUS, SOL, SONNET, TERRA].map(isMeteredKey)).toEqual([false, false, false, false]);
  });

  it("snaps the wanted effort to a rung the route can run", () => {
    expect(
      policyPick({ role: "executor", candidates: [open(ASTRA, ["low", "high"])], effort: MED })
        .effort,
    ).toBe("low");
  });
});

describe("effort = complexity x verifiability", () => {
  it.each([
    ["low", "mechanical", "low", false],
    ["low", "judgment", "medium", false],
    ["medium", "partial", "medium", false],
    ["medium", "judgment", "high", false],
    ["high", "mechanical", "medium", true],
    ["high", "partial", "high", false],
    ["high", "judgment", "high", false],
  ] as const)("%s x %s → %s", (c, v, effort, stronger) => {
    expect(policyEffort(c, v)).toMatchObject({ effort, preferStronger: stronger });
  });

  it("an unknown axis leaves the effort unknown, never guessed", () => {
    expect(policyEffort(null, "mechanical").effort).toBeNull();
    expect(classifyComplexity("")).toBeNull();
    expect(classifyVerifiability(undefined)).toBeNull();
  });

  it("classifies the two axes separately", () => {
    const t = "Debug the race in the scheduler and prove it with a vitest";
    expect(classifyComplexity(t)).toBe("high");
    expect(classifyVerifiability(t)).toBe("mechanical");
    expect(classifyVerifiability("Write the post about the launch, decide the tone")).toBe(
      "judgment",
    );
  });
});

describe("delegation estimate", () => {
  const rel = { [OPUS]: 5, [SONNET]: 3, [SOL]: 2, [TERRA]: 0.5 };
  it("a short unit on a Claude child loses to the warm worker (cold start dominates)", () => {
    const e = estimateDelegation({
      workerModel: OPUS,
      executorModel: SONNET,
      unitTokens: 5_000,
      unitSource: "estimated",
      relCost: rel,
      coldStart: COLD_START_2026_12_13,
    });
    expect(e.best).toBe("alone");
    expect(e.provenance).toMatchObject({
      coldStart: "observed",
      unitTokens: "estimated",
      brief: "estimated",
    });
  });

  it("a long unit on a Terra child pays", () => {
    const e = estimateDelegation({
      workerModel: SOL,
      executorModel: TERRA,
      unitTokens: 200_000,
      unitSource: "estimated",
      relCost: rel,
      coldStart: COLD_START_2026_12_13,
    });
    expect(e.best).toBe("delegate");
    const [alone, delegate] = e.options;
    expect(delegate!.cost!).toBeLessThan(alone!.cost!);
  });

  it("a cheaper tool or warm specialist wins when offered", () => {
    const e = estimateDelegation({
      workerModel: OPUS,
      executorModel: SONNET,
      unitTokens: 50_000,
      unitSource: "estimated",
      relCost: rel,
      coldStart: COLD_START_2026_12_13,
      tool: { relCost: 10 },
    });
    expect(e.best).toBe("tool");
  });

  it("an unknown cold start or price is null, not zero", () => {
    const e = estimateDelegation({
      workerModel: OPUS,
      executorModel: "claude-code/claude-haiku-5",
      unitTokens: 5_000,
      unitSource: "estimated",
      relCost: rel,
      coldStart: COLD_START_2026_12_13,
    });
    expect(e.options.find((o) => o.kind === "delegate")?.cost).toBeNull();
    expect(e.provenance.coldStart).toBeNull();
    expect(
      estimateDelegation({
        workerModel: "x/unpriced",
        executorModel: TERRA,
        unitTokens: 1,
        unitSource: "estimated",
        relCost: rel,
        coldStart: COLD_START_2026_12_13,
      }).best,
    ).toBe("unknown");
  });
});

describe("correction ladder", () => {
  it("first correction: one retry on the same tier", () => {
    expect(correctionStep({ corrections: 1, role: "executor", effort: "medium" })).toMatchObject({
      action: "retry-same-tier",
      role: "executor",
      effort: "medium",
    });
  });
  it("second correction: model before effort", () => {
    expect(correctionStep({ corrections: 2, role: "executor", effort: "medium" })).toMatchObject({
      action: "raise-model",
      role: "worker",
      effort: "medium",
    });
    expect(correctionStep({ corrections: 2, role: "worker", effort: "high" })).toMatchObject({
      action: "raise-effort",
      effort: "xhigh",
    });
    expect(correctionStep({ corrections: 3, role: "worker", effort: "max" }).action).toBe(
      "surface",
    );
  });
  it.each(["seat-spent", "network", "credential"] as const)("%s never escalates", (blocker) => {
    expect(
      correctionStep({ corrections: 5, role: "executor", effort: "low", blocker }),
    ).toMatchObject({
      action: "report-blocker",
      role: "executor",
      effort: "low",
    });
  });
  it("no correction: proceed", () => {
    expect(correctionStep({ corrections: 0, role: "worker", effort: null }).action).toBe("proceed");
  });
});

describe("independent review only when stakes warrant", () => {
  it.each([
    [{ irreversible: true }, true],
    [{ outbound: true }, true],
    [{ tier: "T1" }, true],
    [{ tier: "T3" }, true],
    [{ tier: "T4" }, false],
    [{ tier: "T3.5" }, false],
    [{}, false],
  ] as const)("%j → %s", (i, review) => {
    expect(reviewWarranted(i).review).toBe(review);
  });
});

describe("config guard", () => {
  it("defaults to shadow, new tickets only, no stamp", () => {
    expect(parseRolePolicyConfig(undefined)).toEqual({
      mode: "shadow",
      shadowSince: null,
      newTicketsOnly: true,
    });
  });
  it("a misspelt mode is off; a bad stamp is unset", () => {
    expect(parseRolePolicyConfig({ mode: "enforced" }).mode).toBe("off");
    expect(parseRolePolicyConfig({ shadowSince: "yesterday" }).shadowSince).toBeNull();
    expect(parseRolePolicyConfig({ shadowSince: -5 }).shadowSince).toBeNull();
    expect(
      parseRolePolicyConfig({ mode: "enforce", shadowSince: 1.5e12, newTicketsOnly: false }),
    ).toEqual({
      mode: "enforce",
      shadowSince: 1_500_000_000_000,
      newTicketsOnly: false,
    });
  });
  it("reads the block from the gateway config", () => {
    const cfg = {
      plugins: { entries: { "tinkerclaw-thalamus": { config: { rolePolicy: { mode: "off" } } } } },
    };
    expect(rolePolicyFromGatewayConfig(cfg).mode).toBe("off");
    expect(rolePolicyFromGatewayConfig({}).mode).toBe("shadow");
  });
});

const obj = (createdAt: number | null) => ({
  ticketKey: "agent:main:tinker:t",
  via: "ticket" as const,
  createdAt,
});

describe("gate: only new objectives count", () => {
  const since = 1_000;
  const cfg = parseRolePolicyConfig({ shadowSince: since });
  it.each([
    [999, false, "objective older than shadowSince"],
    [1_000, true, "new objective"],
    [null, false, "objective creation unknown"],
  ] as const)("created %s → eligible %s", (created, eligible, reason) => {
    expect(rolePolicyGate(cfg, obj(created))).toEqual({ compute: true, eligible, reason });
  });
  it("off computes nothing; an unset stamp records nothing; no objective records nothing", () => {
    expect(rolePolicyGate(parseRolePolicyConfig({ mode: "off" }), obj(5_000)).compute).toBe(false);
    expect(rolePolicyGate(parseRolePolicyConfig({}), obj(5_000))).toMatchObject({
      compute: true,
      eligible: false,
    });
    expect(rolePolicyGate(cfg, null)).toMatchObject({ eligible: false, reason: "no objective" });
    // newTicketsOnly=false drops the age cut, never the objective (review B3).
    const all = parseRolePolicyConfig({ newTicketsOnly: false });
    expect(rolePolicyGate(all, null).eligible).toBe(false);
    expect(rolePolicyGate(all, obj(null)).eligible).toBe(true);
  });
  it("keyBirth reads a chat's or a tab's birth from its name, nothing else", () => {
    const t = Date.parse("2026-12-13T16:00:00Z");
    expect(keyBirth(`agent:main:tinker:${t.toString(36)}`)).toBe(t);
    expect(keyBirth(`tinker:${t.toString(36)}`)).toBe(t);
    expect(keyBirth(`tab-${t.toString(36)}x9k2`)).toBe(t);
    expect(keyBirth("agent:main:tinker:ticket")).toBeNull();
    expect(keyBirth("agent:main:tinker:mega")).toBeNull();
    expect(keyBirth("tab-main")).toBeNull();
    expect(keyBirth("agent:main:subagent:0a1b2c3d")).toBeNull();
    expect(keyBirth("agent:main:tinker:00000001")).toBeNull();
  });
});

describe("shadow returns the live pick unchanged", () => {
  const live = { provider: "claude-code", model: "claude-opus-5-5", effort: "high", chain: ["a"] };
  const policy = policyPick({ role: "executor", candidates: [open(SONNET)], effort: MED });
  const toLive = (p: { model: string; effort: string | null }) => ({
    ...live,
    model: p.model,
    effort: p.effort ?? "",
  });
  it("shadow: same object, same bytes", () => {
    const before = JSON.stringify(live);
    const cfg = parseRolePolicyConfig({ shadowSince: 1 });
    const out = chooseRolePick({ cfg, gate: rolePolicyGate(cfg, obj(2)), live, policy, toLive });
    expect(out.pick).toBe(live);
    expect(out.applied).toBe(false);
    expect(JSON.stringify(out.pick)).toBe(before);
  });
  it("enforce is off by default", () => {
    expect(parseRolePolicyConfig({}).mode).not.toBe("enforce");
  });
  it("enforce applies only to an eligible session", () => {
    const cfg = parseRolePolicyConfig({ mode: "enforce", shadowSince: 10 });
    expect(
      chooseRolePick({ cfg, gate: rolePolicyGate(cfg, obj(5)), live, policy, toLive }).pick,
    ).toBe(live);
    const on = chooseRolePick({ cfg, gate: rolePolicyGate(cfg, obj(20)), live, policy, toLive });
    expect(on.applied).toBe(true);
    expect(on.pick).toMatchObject({ model: SONNET, effort: "medium" });
  });
  it("enforce never replaces a pin or cron's pick", () => {
    const cfg = parseRolePolicyConfig({ mode: "enforce", newTicketsOnly: false });
    const gate = rolePolicyGate(cfg, obj(null));
    const pin = policyPick({ role: "worker", pin: { model: FABLE }, candidates: [], effort: MED });
    const cron = policyPick({ role: "cron", candidates: [], effort: MED });
    expect(chooseRolePick({ cfg, gate, live, policy: pin, toLive }).pick).toBe(live);
    expect(chooseRolePick({ cfg, gate, live, policy: cron, toLive }).pick).toBe(live);
  });
});
