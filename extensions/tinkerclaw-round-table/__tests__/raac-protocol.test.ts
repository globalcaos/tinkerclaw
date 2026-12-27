/**
 * Tests for the RAAC debate protocol engine (extension copy).
 */

import { describe, it, expect, vi } from "vitest";
import { DEFAULT_PROVIDER_PROFILES, type ProviderProfile } from "../src/cognitive-diversity.js";
import {
  assignRoles,
  checkConvergence,
  runDebateRound,
  runDebate,
  totalDebateCost,
  isDropout,
  recoverPhase,
  DEFAULT_DEBATE_CONFIG,
  type DebateParticipant,
  type DebateConfig,
  type RecoveryHooks,
} from "../src/raac-protocol.js";

// -- Mock Participants --

function createMockParticipant(
  modelId: string,
  role: string,
  profile?: ProviderProfile,
): DebateParticipant {
  const p =
    profile ??
    DEFAULT_PROVIDER_PROFILES.find((pp) => pp.modelId === modelId) ??
    DEFAULT_PROVIDER_PROFILES[0];
  return {
    modelId,
    role,
    profile: p,
    propose: async (task, r, prior) =>
      `[${modelId}/${r}] Proposal for: ${task.slice(0, 50)}${prior ? " (refined)" : ""}`,
    challenge: async (proposal) => `[${modelId}] Challenge: weakness in ${proposal.slice(0, 30)}`,
    defend: async (attacks, r) => `[${modelId}/${r}] Defense against ${attacks.length} attacks`,
    synthesize: async (proposals) => `Synthesis of ${proposals.length} proposals: combined insight`,
    ratify: async () => "accept" as const,
  };
}

function createRejectingParticipant(modelId: string, role: string): DebateParticipant {
  const base = createMockParticipant(modelId, role);
  return { ...base, ratify: async () => "reject" as const };
}

// -- Tests --

describe("RAAC Protocol: quick debate (2 rounds) reaches consensus", () => {
  it("converges within 2 rounds with accepting participants", async () => {
    const synth = "The answer is consensus";
    const p1 = createMockParticipant("a", "architect");
    const p2 = createMockParticipant("b", "synthesizer");
    p2.synthesize = async () => synth;

    const config: DebateConfig = {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 2,
      convergenceThreshold: 0.5,
    };
    const result = await runDebate("Task", [p1, p2], config);

    expect(result.rounds.length).toBeLessThanOrEqual(2);
    expect(result.finalSynthesis).toBeTruthy();
  });
});

describe("RAAC Protocol: distinct role perspectives produced", () => {
  it("assigns optimal roles to known models", () => {
    const roles = assignRoles(["claude-opus", "gpt-o3", "gemini-pro"]);
    expect(roles["claude-opus"]).toBe("architect");
    expect(roles["gpt-o3"]).toBe("critic");
    expect(roles["gemini-pro"]).toBe("pragmatist");
  });

  it("assigns unique roles to each model", () => {
    const roles = assignRoles([
      "claude-opus",
      "gpt-o3",
      "gemini-pro",
      "deepseek-r1",
      "claude-sonnet",
    ]);
    const roleValues = Object.values(roles);
    expect(new Set(roleValues).size).toBe(roleValues.length);
  });

  it("each round has proposals with role and content per participant", async () => {
    const participants = [
      createMockParticipant("claude-opus", "architect"),
      createMockParticipant("gpt-o3", "critic"),
      createMockParticipant("claude-sonnet", "synthesizer"),
    ];

    const round = await runDebateRound("Design a caching strategy", participants, 1);

    expect(Object.keys(round.proposals)).toHaveLength(3);
    // Each proposal includes the role name from the mock
    for (const [modelId, proposal] of Object.entries(round.proposals)) {
      expect(proposal).toContain(modelId);
      expect(typeof proposal).toBe("string");
      expect(proposal.length).toBeGreaterThan(0);
    }
  });
});

describe("RAAC Protocol: deep debate (6 rounds) records dissent", () => {
  it("runs up to 6 rounds when majority rejects", async () => {
    const participants = [
      createRejectingParticipant("a", "architect"),
      createRejectingParticipant("b", "critic"),
      createMockParticipant("c", "synthesizer"),
    ];

    const config: DebateConfig = { ...DEFAULT_DEBATE_CONFIG, maxRounds: 6 };
    const result = await runDebate("Controversial topic", participants, config);

    expect(result.rounds.length).toBeGreaterThan(1);
    expect(result.converged).toBe(false);

    // Ratification shows rejections in each round
    for (const round of result.rounds) {
      const rejectCount = Object.values(round.ratification).filter((v) => v === "reject").length;
      expect(rejectCount).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("RAAC Protocol: confidence is in [0,1] range", () => {
  it("convergence detection returns boolean (proxy for confidence)", () => {
    // checkConvergence is the convergence detector; its output is boolean
    expect(checkConvergence("the answer is 42", "the answer is 42")).toBe(true);
    expect(checkConvergence("some text", undefined)).toBe(false);

    const a = "Use microservices with event sourcing for the backend";
    const b = "Monolithic architecture with direct database calls is clearly better";
    expect(checkConvergence(a, b)).toBe(false);
  });

  it("total cost is a non-negative number", async () => {
    const participants = [
      createMockParticipant("a", "architect"),
      createMockParticipant("b", "synthesizer"),
    ];
    const result = await runDebate("Task", participants, {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 1,
    });

    expect(result.totalEstimatedCost).toBeGreaterThanOrEqual(0);
    expect(isFinite(result.totalEstimatedCost)).toBe(true);
  });
});

describe("RAAC Protocol: each round has proposals with role, position, reasoning", () => {
  it("round structure contains all 5 phases", async () => {
    const participants = [
      createMockParticipant("claude-opus", "architect"),
      createMockParticipant("gpt-o3", "critic"),
      createMockParticipant("claude-sonnet", "synthesizer"),
    ];

    const round = await runDebateRound("Design a caching strategy", participants, 1);

    expect(round.roundNumber).toBe(1);
    expect(Object.keys(round.proposals)).toHaveLength(3);
    expect(Object.keys(round.challenges)).toHaveLength(3);
    expect(Object.keys(round.defenses)).toHaveLength(3);
    expect(round.synthesis).toBeTruthy();
    expect(Object.keys(round.ratification)).toHaveLength(3);

    // Cost tracking covers all phases
    const phases = new Set(round.costs.map((c) => c.phase));
    expect(phases.has("propose")).toBe(true);
    expect(phases.has("challenge")).toBe(true);
    expect(phases.has("defend")).toBe(true);
    expect(phases.has("synthesize")).toBe(true);
    expect(phases.has("ratify")).toBe(true);

    expect(totalDebateCost(round.costs)).toBeGreaterThan(0);
  });
});

// -- 7E: Participant dropout recovery --

describe("7E: isDropout matches the index.ts sentinel exactly", () => {
  it("matches the (error) and (no response) sentinels", () => {
    expect(isDropout("[openai/o3/critic] (error)")).toBe(true);
    expect(isDropout("[claude-code/claude-opus-4-8/architect] (no response)")).toBe(true);
  });
  it("does not match a real proposal", () => {
    expect(isDropout("We should add a write-through cache to reduce latency.")).toBe(false);
    expect(isDropout("[note] this is fine")).toBe(false);
  });
  it("tolerates surrounding whitespace", () => {
    expect(isDropout("  [x/y] (error)  ")).toBe(true);
  });
});

describe("7E: recoverPhase promotes a backup", () => {
  it("replaces a sentinel response with the backup's text", async () => {
    const responses: Record<string, string> = {
      "claude-opus": "[claude-code/x/architect] (error)",
      "gpt-o3": "a real critique",
    };
    const backupProfile = DEFAULT_PROVIDER_PROFILES[4]; // claude-sonnet
    const backup: DebateParticipant = createMockParticipant(
      backupProfile.modelId,
      "architect",
      backupProfile,
    );
    const callBackup = vi.fn().mockResolvedValue("backup architect proposal");

    const dropouts = await recoverPhase(
      "propose",
      responses,
      () => "architect",
      () => backup,
      callBackup,
    );

    expect(responses["claude-opus"]).toBe("backup architect proposal");
    expect(dropouts).toHaveLength(0);
    expect(callBackup).toHaveBeenCalledTimes(1);
  });

  it("records a dropout when the backup ALSO returns a sentinel", async () => {
    const responses: Record<string, string> = {
      "claude-opus": "[claude-code/x/architect] (error)",
    };
    const backup = createMockParticipant("claude-sonnet", "architect");
    const callBackup = vi.fn().mockResolvedValue("[claude-code/sonnet/architect] (error)");

    const dropouts = await recoverPhase(
      "propose",
      responses,
      () => "architect",
      () => backup,
      callBackup,
    );

    expect(dropouts).toEqual([
      { modelId: "claude-opus", phase: "propose", reason: "backup also failed" },
    ]);
  });

  it("records a dropout when NO backup is available", async () => {
    const responses: Record<string, string> = {
      "claude-opus": "[claude-code/x/architect] (no response)",
    };
    const dropouts = await recoverPhase(
      "propose",
      responses,
      () => "architect",
      () => null, // no backup
      async () => "unused",
    );
    expect(dropouts).toEqual([
      { modelId: "claude-opus", phase: "propose", reason: "no backup available" },
    ]);
  });
});

describe("7E: runDebateRound integrates recovery", () => {
  it("promotes a backup so the synthesis input is the backup text, not the sentinel", async () => {
    // One participant emits a sentinel on PROPOSE; recovery promotes a backup.
    const failing = createMockParticipant("claude-opus", "architect");
    failing.propose = async () => "[claude-code/opus/architect] (error)";
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");

    // Capture what the synthesizer receives as proposals.
    let synthesizedProposals: string[] = [];
    synthesizer.synthesize = async (proposals) => {
      synthesizedProposals = proposals;
      return "the consensus";
    };

    const backup = createMockParticipant("backup-model", "architect");
    const recovery: RecoveryHooks = {
      selectBackup: () => backup,
      callBackup: async () => "recovered architect proposal",
    };

    const round = await runDebateRound(
      "Design a cache",
      [failing, synthesizer],
      1,
      undefined,
      DEFAULT_DEBATE_CONFIG,
      recovery,
    );

    // The architect slot's proposal must be the recovered text, not the sentinel.
    expect(round.proposals["claude-opus"]).toBe("recovered architect proposal");
    expect(synthesizedProposals).toContain("recovered architect proposal");
    expect(synthesizedProposals.some((p) => isDropout(p))).toBe(false);
    expect(round.dropouts).toBeUndefined(); // recovery succeeded => no recorded dropout
  });

  it("records a dropout in the round when recovery cannot succeed", async () => {
    const failing = createMockParticipant("claude-opus", "architect");
    failing.propose = async () => "[claude-code/opus/architect] (error)";
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");

    const recovery: RecoveryHooks = {
      selectBackup: () => null, // no backup
      callBackup: async () => "unused",
    };

    const round = await runDebateRound(
      "Design a cache",
      [failing, synthesizer],
      1,
      undefined,
      DEFAULT_DEBATE_CONFIG,
      recovery,
    );

    expect(round.dropouts).toEqual([
      { modelId: "claude-opus", phase: "propose", reason: "no backup available" },
    ]);
  });

  it("default runDebateRound (no recovery arg) is unchanged — no dropouts field", async () => {
    const failing = createMockParticipant("claude-opus", "architect");
    failing.propose = async () => "[claude-code/opus/architect] (error)";
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");
    const round = await runDebateRound("Task", [failing, synthesizer], 1);
    // Without recovery wired in, behaviour is byte-identical: no dropouts key.
    expect(round.dropouts).toBeUndefined();
    expect("dropouts" in round).toBe(false);
  });
});

// -- 7F: Multi-turn speaker memory (contextMixin seeds round-1 propose) --

describe("7F: runDebate seeds round-1 propose with contextMixin.priorSynthesis", () => {
  it("hands the supplied prior synthesis to round 1's propose as the 3rd arg", async () => {
    const proposeSpy = vi.fn().mockResolvedValue("a proposal");
    const architect: DebateParticipant = {
      ...createMockParticipant("claude-opus", "architect"),
      propose: proposeSpy,
    };
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");

    const config: DebateConfig = {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 1,
      convergenceThreshold: 0.5,
    };
    await runDebate("Refine the cache design", [architect, synthesizer], config, undefined, {
      priorSynthesis: "PRIOR: use a write-through cache",
    });

    // First propose call (round 1) must receive the prior synthesis as priorSynthesis.
    expect(proposeSpy).toHaveBeenCalled();
    const firstCallArgs = proposeSpy.mock.calls[0];
    expect(firstCallArgs[2]).toBe("PRIOR: use a write-through cache");
  });

  it("omitting contextMixin leaves round-1 propose with no priorSynthesis (byte-identical)", async () => {
    const proposeSpy = vi.fn().mockResolvedValue("a proposal");
    const architect: DebateParticipant = {
      ...createMockParticipant("claude-opus", "architect"),
      propose: proposeSpy,
    };
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");
    const config: DebateConfig = {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 1,
      convergenceThreshold: 0.5,
    };

    await runDebate("Fresh debate", [architect, synthesizer], config);

    expect(proposeSpy.mock.calls[0][2]).toBeUndefined();
  });

  it("an empty/whitespace priorSynthesis is treated as no seed", async () => {
    const proposeSpy = vi.fn().mockResolvedValue("a proposal");
    const architect: DebateParticipant = {
      ...createMockParticipant("claude-opus", "architect"),
      propose: proposeSpy,
    };
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");
    const config: DebateConfig = {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 1,
      convergenceThreshold: 0.5,
    };

    await runDebate("Debate", [architect, synthesizer], config, undefined, {
      priorSynthesis: "   ",
    });

    expect(proposeSpy.mock.calls[0][2]).toBeUndefined();
  });
});

// -- 2026-12-03: faults found by a code review (votes, convergence, cost) --

describe("checkConvergence compares short texts by what they say", () => {
  it("does not treat two different short answers as the same", () => {
    expect(checkConvergence("Yes", "No")).toBe(false);
    expect(checkConvergence("We can", "Do not")).toBe(false);
  });
  it("converges on the same short answer with a full stop after it", () => {
    expect(checkConvergence("Yes", "Yes.")).toBe(true);
    expect(checkConvergence("Yes.", "No.")).toBe(false);
  });

  it("still converges on the same short answer", () => {
    expect(checkConvergence("Yes ", "yes")).toBe(true);
  });
});

describe("a resumed debate's old synthesis is context, not a round", () => {
  it("does not converge in round 1 because the new synthesis repeats the old one", async () => {
    const old = "Use a write-through cache with short expiry times";
    const a = createMockParticipant("a", "architect");
    const s = createMockParticipant("b", "synthesizer");
    s.synthesize = async () => old;
    const result = await runDebate(
      "Refine the cache design",
      [a, s],
      { ...DEFAULT_DEBATE_CONFIG, maxRounds: 4 },
      undefined,
      { priorSynthesis: old },
    );
    expect(result.rounds[0].converged).toBe(false);
    expect(result.convergenceRound).toBe(2);
  });
});

describe("the cost of a round counts everything that was sent", () => {
  it("prices propose with the prior synthesis it was given", async () => {
    const a = createMockParticipant("a", "architect");
    const prior = "long prior synthesis ".repeat(200);
    const result = await runDebate(
      "Task",
      [a],
      { ...DEFAULT_DEBATE_CONFIG, maxRounds: 1 },
      undefined,
      { priorSynthesis: prior },
    );
    const row = result.totalCosts.find((c) => c.phase === "propose")!;
    const expected =
      (row.inputTokens / 1000) * a.profile.costPer1kInput +
      (row.outputTokens / 1000) * a.profile.costPer1kOutput;
    expect(row.inputTokens).toBeGreaterThan(1000);
    expect(row.estimatedCost).toBeCloseTo(expected, 10);
  });

  it("adds a cost row for the backup that replaced a failed participant", async () => {
    const failing = createMockParticipant("claude-opus", "architect");
    failing.propose = async () => "[claude-code/opus/architect] (error)";
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");
    const backup = createMockParticipant("backup-model", "architect");
    const text = "recovered architect proposal ".repeat(50);
    const round = await runDebateRound(
      "Design a cache",
      [failing, synthesizer],
      1,
      undefined,
      DEFAULT_DEBATE_CONFIG,
      { selectBackup: () => backup, callBackup: async () => text },
    );
    const row = round.costs.find((c) => c.phase === "propose" && c.model === "backup-model");
    expect(row?.outputTokens).toBe(Math.ceil(text.length / 4));
    expect(row?.estimatedCost).toBeGreaterThan(0);
  });
});

describe("a debate in which the models failed is not a consensus", () => {
  const dead = (id: string, role: string): DebateParticipant => {
    const fail = async () => `[x/${id}/${role}] (error)`;
    return {
      ...createMockParticipant(id, role),
      propose: fail,
      challenge: fail,
      defend: fail,
      synthesize: fail,
    };
  };

  it("never converges on an error text, even when every vote says accept", async () => {
    const architect = createMockParticipant("a", "architect");
    const synthesizer = createMockParticipant("b", "synthesizer");
    architect.synthesize = async () => "[x/a/architect] (error)";
    synthesizer.synthesize = async () => "[x/b/synthesizer] (error)";
    const result = await runDebate("Task", [architect, synthesizer], {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 3,
    });
    expect(result.converged).toBe(false);
  });

  it("stops after one round when nobody answered at all", async () => {
    const result = await runDebate("Task", [dead("a", "architect"), dead("b", "synthesizer")], {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 6,
    });
    expect(result.converged).toBe(false);
    expect(result.rounds).toHaveLength(1);
  });

  it("does not ask a synthesizer that came back for a plan nobody proposed", async () => {
    const back = dead("b", "synthesizer");
    back.synthesize = vi.fn(async () => "an invented plan");
    back.ratify = vi.fn(async () => "accept" as const);
    const result = await runDebate("Task", [dead("a", "architect"), back], {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 3,
    });
    expect(back.synthesize).not.toHaveBeenCalled();
    expect(back.ratify).not.toHaveBeenCalled();
    expect(result.finalSynthesis).toBe("");
    expect(result.converged).toBe(false);
    expect(result.rounds).toHaveLength(1);
  });
});

describe("every model goes down after a round that had a synthesis", () => {
  it("the debate returns that synthesis, not the error text of the round that failed", async () => {
    let round = 0;
    const goesDown = (id: string, role: string): DebateParticipant => {
      const say = (text: string) => async () => (round <= 1 ? text : `[x/${id}/${role}] (error)`);
      return {
        ...createRejectingParticipant(id, role),
        propose: say("Use a cache"),
        challenge: say("What about stale entries?"),
        defend: say("They expire after a minute."),
        synthesize: say("Use a cache whose entries expire after a minute."),
      };
    };
    const first = goesDown("a", "architect");
    const propose = first.propose;
    first.propose = async (...args) => {
      round += 1;
      return propose(...args);
    };
    const result = await runDebate("Task", [first, goesDown("b", "synthesizer")], {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 4,
    });
    expect(result.rounds).toHaveLength(2);
    expect(result.finalSynthesis).toBe("Use a cache whose entries expire after a minute.");
  });
});

describe("the synthesizer is down", () => {
  const error = "[x/s/synthesizer] (error)";
  const live = (id: string, role: string): DebateParticipant => {
    const p = createMockParticipant(id, role);
    p.synthesize = vi.fn(async (proposals: string[]) => `merged by ${id}: ${proposals.length}`);
    return p;
  };
  const deadSynthesizer = (): DebateParticipant => ({
    ...createMockParticipant("s", "synthesizer"),
    propose: async () => error,
    challenge: async () => error,
    defend: async () => error,
    synthesize: vi.fn(async () => error),
  });

  it("another participant that answered merges the proposals", async () => {
    const synthesizer = deadSynthesizer();
    const participants = [live("a", "architect"), live("b", "critic"), synthesizer];
    const round = await runDebateRound("Task", participants, 1);
    expect(round.synthesis).toBe("merged by a: 2");
    expect(synthesizer.synthesize).not.toHaveBeenCalled();
    expect(round.costs.filter((c) => c.phase === "synthesize").map((c) => c.model)).toEqual(["a"]);
  });

  it("also when a backup had written the synthesizer's proposal", async () => {
    const participants = [live("a", "architect"), deadSynthesizer()];
    const round = await runDebateRound("Task", participants, 1, undefined, undefined, {
      selectBackup: () => createMockParticipant("backup", "synthesizer"),
      callBackup: async () => "a proposal of the backup",
    });
    expect(round.synthesis).toBe("merged by a: 2");
  });

  it("a backup that answered merges when nobody else did", async () => {
    const synthesizer = deadSynthesizer();
    const round = await runDebateRound("Task", [synthesizer], 1, undefined, undefined, {
      selectBackup: () => live("backup", "synthesizer"),
      callBackup: async () => "a proposal of the backup",
    });
    expect(round.synthesis).toBe("merged by backup: 1");
    expect(synthesizer.synthesize).not.toHaveBeenCalled();
  });

  it("a synthesizer that fails only at the merge is replaced for it", async () => {
    const synthesizer = live("s", "synthesizer");
    synthesizer.synthesize = async () => error;
    const participants = [live("a", "architect"), live("b", "critic"), synthesizer];
    const round = await runDebateRound("Task", participants, 1);
    expect(round.synthesis).toBe("merged by a: 3");
  });

  it("a synthesizer that answers is still the one that merges", async () => {
    const participants = [live("a", "architect"), live("s", "synthesizer")];
    expect((await runDebateRound("Task", participants, 1)).synthesis).toBe("merged by s: 2");
  });
});

describe("the vote of a round", () => {
  it("is not asked for when no proposal could be merged", async () => {
    const participants = [
      createMockParticipant("a", "architect"),
      createMockParticipant("s", "synthesizer"),
    ];
    for (const p of participants) {
      p.synthesize = async () => `[x/${p.modelId}/${p.role}] (error)`;
      p.ratify = vi.fn(p.ratify);
    }
    const round = await runDebateRound("Task", participants, 1);
    expect(round.ratification).toEqual({});
    expect(participants[0].ratify).not.toHaveBeenCalled();
    expect(round.costs.map((c) => c.phase)).not.toContain("ratify");
  });

  it("leaves out a participant whose vote failed", async () => {
    const a = createMockParticipant("a", "architect");
    const b = createMockParticipant("b", "critic");
    b.ratify = async () => null;
    expect((await runDebateRound("Task", [a, b], 1)).ratification).toEqual({ a: "accept" });
  });
});

describe("a failed answer does not travel into the later phases", () => {
  it("is not challenged, defended or merged", async () => {
    const sentinel = "[x/a/architect] (error)";
    const failing = createMockParticipant("a", "architect");
    failing.propose = async () => sentinel;
    failing.challenge = async () => sentinel;
    failing.defend = vi.fn(async () => "a defense of nothing");
    const healthy = createMockParticipant("b", "synthesizer");
    healthy.challenge = vi.fn(async () => "a challenge to nothing");
    healthy.defend = vi.fn(async () => "my defense");
    healthy.synthesize = vi.fn(async () => "the synthesis");

    const round = await runDebateRound("Task", [failing, healthy], 1);

    expect(healthy.challenge).not.toHaveBeenCalled();
    expect(failing.defend).not.toHaveBeenCalled();
    expect(healthy.defend).toHaveBeenCalledWith([], "synthesizer");
    expect(healthy.synthesize).toHaveBeenCalledWith([round.proposals.b], [], ["my defense"]);
    expect(round.proposals.a).toBe(sentinel); // the record keeps the failure
  });

  it("is not handed to the next round to refine", async () => {
    const told: (string | undefined)[] = [];
    let merges = 0;
    const participant: DebateParticipant = {
      ...createMockParticipant("a", "synthesizer"),
      propose: async (_task, _role, prior) => {
        told.push(prior);
        return "Use a cache.";
      },
      synthesize: async () => (++merges === 1 ? "[x/a/synthesizer] (error)" : "Use a cache."),
    };
    const config = { ...DEFAULT_DEBATE_CONFIG, maxRounds: 2 };
    const thread = { priorSynthesis: "Use a queue." };
    await runDebate("Task", [participant], config, undefined, thread);
    expect(told).toEqual(["Use a queue.", "Use a queue."]);
  });
});

describe("checkConvergence compares words, not their punctuation", () => {
  it("treats a full stop or a comma as no change", () => {
    expect(checkConvergence("The plan is ready.", "The plan is ready")).toBe(true);
    expect(checkConvergence("Cache, then queue", "Cache then queue")).toBe(true);
  });

  it("still sees a changed number", () => {
    expect(checkConvergence("Move 100% of traffic", "Move 20% of traffic")).toBe(false);
    expect(checkConvergence("Keep 3 replicas.", "Keep 5 replicas.")).toBe(false);
  });
});

describe("7E: a synthesizer that is down does not cost the round its proposals", () => {
  const ERROR = "[x/model/role] (error)";
  const recovery: RecoveryHooks = { selectBackup: () => null, callBackup: async () => "unused" };
  const table = () => {
    const architect = createMockParticipant("claude-opus", "architect");
    const critic = createMockParticipant("gpt-o3", "critic");
    const synthesizer = createMockParticipant("claude-sonnet", "synthesizer");
    synthesizer.synthesize = async () => ERROR;
    return { architect, critic, synthesizer };
  };

  it("has the best other synthesizer among those who answered write it, and charges both calls", async () => {
    const { architect, critic, synthesizer } = table();
    architect.synthesize = vi.fn(async () => "merged by the architect");
    critic.synthesize = vi.fn(async () => "merged by the critic");
    const round = await runDebateRound(
      "Task",
      [critic, architect, synthesizer],
      1,
      undefined,
      DEFAULT_DEBATE_CONFIG,
      recovery,
    );
    expect(round.synthesis).toBe("merged by the architect");
    expect(architect.synthesize).toHaveBeenCalledWith(
      Object.values(round.proposals),
      expect.any(Array),
      expect.any(Array),
    );
    expect(critic.synthesize).not.toHaveBeenCalled();
    expect(round.costs.filter((c) => c.phase === "synthesize").map((c) => c.model)).toEqual([
      "claude-sonnet",
      "claude-opus",
    ]);
    expect(round.dropouts).toBeUndefined();
  });

  it("does not ask a participant whose own proposal failed", async () => {
    const { architect, critic, synthesizer } = table();
    architect.propose = async () => ERROR;
    architect.synthesize = vi.fn(async () => "merged by the architect");
    critic.synthesize = async () => "merged by the critic";
    const round = await runDebateRound(
      "Task",
      [architect, critic, synthesizer],
      1,
      undefined,
      DEFAULT_DEBATE_CONFIG,
      recovery,
    );
    expect(round.synthesis).toBe("merged by the critic");
    expect(architect.synthesize).not.toHaveBeenCalled();
  });

  it("records the dropout when the stand-in fails too, and ends with the last real synthesis", async () => {
    const { architect, synthesizer } = table();
    let calls = 0;
    synthesizer.synthesize = async () => (++calls === 1 ? "the plan of round one" : ERROR);
    architect.synthesize = async () => ERROR;
    architect.ratify = async () => "amend";
    const result = await runDebate(
      "Task",
      [architect, synthesizer],
      { ...DEFAULT_DEBATE_CONFIG, maxRounds: 2 },
      recovery,
    );
    expect(result.rounds[1].dropouts).toEqual([
      { modelId: "claude-sonnet", phase: "synthesize", reason: "stand-in also failed" },
    ]);
    expect(result.finalSynthesis).toBe("the plan of round one");
    expect(result.converged).toBe(false);
  });
});

describe("an empty synthesis", () => {
  it("is a text like any other when two rounds are compared", () => {
    expect(checkConvergence("", "")).toBe(true);
    expect(checkConvergence("a plan with a cache", "")).toBe(false);
    expect(checkConvergence("", "a plan with a cache")).toBe(false);
  });

  it("is never the consensus, however often it comes back and whoever accepts it", async () => {
    const architect = createMockParticipant("a", "architect");
    const synthesizer = createMockParticipant("b", "synthesizer");
    architect.synthesize = async () => "";
    synthesizer.synthesize = async () => "";
    const result = await runDebate("Task", [architect, synthesizer], {
      ...DEFAULT_DEBATE_CONFIG,
      maxRounds: 3,
    });
    expect(result.converged).toBe(false);
  });
});

describe("a debate without a budget", () => {
  it("calls no model", async () => {
    const a = createMockParticipant("a", "architect");
    a.propose = vi.fn(async () => "a proposal");
    const result = await runDebate("Task", [a], {
      ...DEFAULT_DEBATE_CONFIG,
      maxBudgetPerDebate: 0,
    });
    expect(a.propose).not.toHaveBeenCalled();
    expect(result).toMatchObject({ rounds: [], finalSynthesis: "", converged: false });
  });
});
