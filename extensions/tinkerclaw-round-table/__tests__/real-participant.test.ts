import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, expect, vi } from "vitest";
import { DEFAULT_PROVIDER_PROFILES } from "../src/cognitive-diversity.js";
import {
  buildPhasePrompt,
  createRealParticipant,
  modelForRole,
  normalizeVote,
  THALAMUS_LEAF_RESOLVER_SLOT,
  thalamusRoleModel,
  validateRoleModels,
} from "../src/real-participant.js";

describe("modelForRole — cross-provider mapping (F2)", () => {
  it("maps each profile role to its concrete configured cross-provider ref", () => {
    expect(modelForRole("architect")).toBe("claude-code/claude-opus-5-5");
    expect(modelForRole("critic")).toBe("openai/gpt-5.3-codex");
    expect(modelForRole("pragmatist")).toBe("google/gemini-3.1-pro-preview");
    expect(modelForRole("researcher")).toBe("openai/o3");
    expect(modelForRole("synthesizer")).toBe("claude-code/claude-sonnet-5-5");
  });
  it("defaults span three distinct vendors (genuine cognitive diversity, not Claude-only)", () => {
    // 7B re-scoped: this now asserts the *defaults* span 3 vendors (overrides exist).
    const vendors = new Set(
      ["architect", "critic", "pragmatist", "researcher", "synthesizer"].map(
        (r) => modelForRole(r).split("/")[0],
      ),
    );
    expect(vendors.has("claude-code")).toBe(true);
    expect(vendors.has("openai")).toBe(true);
    expect(vendors.has("google")).toBe(true);
    expect(vendors.size).toBe(3);
  });
  it("falls back to the synthesizer ref for an unknown role", () => {
    expect(modelForRole("nonsense")).toBe("claude-code/claude-sonnet-5-5");
  });
});

describe("modelForRole — 7B per-role overrides", () => {
  it("roleModels override beats the builtin ROLE_MODEL", () => {
    expect(modelForRole("architect", { architect: "google/gemini-3.1-pro-preview" })).toBe(
      "google/gemini-3.1-pro-preview",
    );
  });
  it("an unset role in overrides falls through to the builtin ROLE_MODEL", () => {
    // partial override only touches architect; critic stays on its default
    const overrides = { architect: "x/y" };
    expect(modelForRole("critic", overrides)).toBe("openai/gpt-5.3-codex");
  });
  it("an unknown override role still falls back to FALLBACK_MODEL", () => {
    expect(modelForRole("nonsense", { architect: "x/y" })).toBe("claude-code/claude-sonnet-5-5");
  });
  it("an empty-string override is ignored (treated as unset)", () => {
    expect(modelForRole("architect", { architect: "  " })).toBe("claude-code/claude-opus-5-5");
  });
});

describe("validateRoleModels — 7B substitution detection", () => {
  it("flags an unavailable ref with a stubbed resolver", async () => {
    // Resolver says everything BUT the architect override is available.
    const resolveAvailable = (ref: string) => ref !== "vendorX/unobtainium";
    const subs = await validateRoleModels(
      [{ role: "architect" }, { role: "critic" }],
      resolveAvailable,
      { architect: "vendorX/unobtainium" },
    );
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      role: "architect",
      requested: "vendorX/unobtainium",
      fellBackTo: "claude-code/claude-sonnet-5-5",
    });
  });
  it("returns no substitutions when every ref resolves", async () => {
    const subs = await validateRoleModels([{ role: "architect" }, { role: "critic" }], () => true);
    expect(subs).toEqual([]);
  });
});

describe("buildPhasePrompt", () => {
  it("frames a propose prompt with the role, task, and strengths", () => {
    const p = DEFAULT_PROVIDER_PROFILES[0]; // architect, strengths ["reasoning","nuance","safety"]
    const prompt = buildPhasePrompt("propose", p, {
      task: "Should we add a result cache?",
      role: "architect",
    });
    expect(prompt).toContain("architect");
    expect(prompt).toContain("Should we add a result cache?");
    expect(prompt).toContain("reasoning"); // a strength of the architect profile (:139)
    expect(prompt).toContain("PROPOSE");
  });
  it("includes prior synthesis when supplied to propose", () => {
    const p = DEFAULT_PROVIDER_PROFILES[0];
    const prompt = buildPhasePrompt("propose", p, {
      task: "X",
      role: "architect",
      priorSynthesis: "prior consensus text",
    });
    expect(prompt).toContain("prior consensus text");
  });
  it("frames a ratify prompt asking for a single-word verdict", () => {
    const p = DEFAULT_PROVIDER_PROFILES[1];
    const prompt = buildPhasePrompt("ratify", p, { synthesis: "the synthesis", role: "critic" });
    expect(prompt).toMatch(/accept.*reject.*amend/is);
  });
});

describe("normalizeVote", () => {
  it("returns the first explicit keyword", () => {
    expect(normalizeVote("I would REJECT this because ...")).toBe("reject");
    expect(normalizeVote("AMEND: tweak step 2")).toBe("amend");
  });
  it("defaults to accept when ambiguous (consensus-biased, matches prior simulated behavior)", () => {
    expect(normalizeVote("hmm, interesting")).toBe("accept");
  });
  it("reads whole words, so a refusal is not an accept", () => {
    expect(normalizeVote("This is unacceptable, I reject it.")).toBe("reject");
    expect(normalizeVote("This is unacceptable.")).toBe("reject");
    expect(normalizeVote("I cannot accept this plan.")).toBe("reject");
    expect(normalizeVote("I do not accept it. Amend step 2.")).toBe("reject");
  });
  it.each([
    "I don't accept this.",
    "We can’t accept it as written.",
    "I am not able to accept the plan.",
    "Unable to accept this synthesis.",
    "I'm never going to accept that.",
    "I don't think that I can accept it.",
    "I cannot in good conscience accept it.",
    "I am not in a position to accept it.",
  ])("hears the refusal in: %s", (text) => {
    expect(normalizeVote(text)).toBe("reject");
  });
  it.each([
    "Not perfect, but I accept.",
    "I'm not opposed to accepting it.",
    "I do not object and accept it.",
  ])("hears the yes in: %s", (text) => {
    expect(normalizeVote(text)).toBe("accept");
  });
  it("takes the vote line over words in the reasoning", () => {
    expect(normalizeVote("**REJECT**\nI would accept it with a budget.")).toBe("reject");
    expect(normalizeVote("\nVote: AMEND\nI accept most of it.")).toBe("amend");
    expect(normalizeVote("ACCEPT\nNobody should reject this.")).toBe("accept");
  });
  it("takes the vote over a noun that starts like one", () => {
    expect(normalizeVote("Both rejections were answered: ACCEPT")).toBe("accept");
    expect(normalizeVote("With the amendment made, I accept.")).toBe("accept");
    expect(normalizeVote("Acceptance is premature. REJECT")).toBe("reject");
    expect(normalizeVote("Acceptable in parts, but rejected as a whole.")).toBe("reject");
  });
  it("still hears a noun when there is no vote word", () => {
    expect(normalizeVote("Amendment: add a rollback step")).toBe("amend");
    expect(normalizeVote("REJECTION")).toBe("reject");
  });
  it("does not count a failed call as a vote", () => {
    expect(normalizeVote("[openai/o3/critic] (error)")).toBeNull();
    expect(normalizeVote("[openai/o3/critic] (no response)")).toBeNull();
  });
});

describe("createRealParticipant", () => {
  it("propose calls the injected model with the cross-provider ref and built prompt", async () => {
    const callModel = vi.fn().mockResolvedValue("opus says: cache it");
    const part = createRealParticipant(DEFAULT_PROVIDER_PROFILES[0], { callModel }); // architect
    const out = await part.propose("task X", "architect");
    expect(callModel).toHaveBeenCalledTimes(1);
    const [{ model, prompt }] = callModel.mock.calls[0];
    expect(model).toBe("claude-code/claude-opus-5-5"); // architect → opus-5-5 (F2)
    expect(prompt).toContain("task X");
    expect(out).toBe("opus says: cache it");
  });
  it("critic participant routes to the OpenAI ref (cross-provider, not Claude)", async () => {
    const callModel = vi.fn().mockResolvedValue("gpt critique");
    const part = createRealParticipant(DEFAULT_PROVIDER_PROFILES[1], { callModel }); // critic
    await part.challenge("a proposal", "critic");
    expect(callModel.mock.calls[0][0].model).toBe("openai/gpt-5.3-codex");
  });
  it("ratify normalizes free-form model output to a vote enum", async () => {
    const callModel = vi.fn().mockResolvedValue("I would REJECT this because ...");
    const part = createRealParticipant(DEFAULT_PROVIDER_PROFILES[1], { callModel });
    expect(await part.ratify("syn")).toBe("reject");
  });
  it("ratify defaults to accept when output is ambiguous", async () => {
    const callModel = vi.fn().mockResolvedValue("hmm, interesting");
    const part = createRealParticipant(DEFAULT_PROVIDER_PROFILES[1], { callModel });
    expect(await part.ratify("syn")).toBe("accept");
  });
  it("7B: routes the overridden ref into callModel", async () => {
    const callModel = vi.fn().mockResolvedValue("gemini says: cache it");
    const part = createRealParticipant(
      DEFAULT_PROVIDER_PROFILES[0], // architect (default opus)
      { callModel },
      { architect: "google/gemini-3.1-pro-preview" },
    );
    await part.propose("task X", "architect");
    expect(callModel.mock.calls[0][0].model).toBe("google/gemini-3.1-pro-preview");
  });
  it("7B: a role with no override still uses the builtin default ref", async () => {
    const callModel = vi.fn().mockResolvedValue("gpt critique");
    const part = createRealParticipant(
      DEFAULT_PROVIDER_PROFILES[1], // critic
      { callModel },
      { architect: "google/gemini-3.1-pro-preview" }, // only architect overridden
    );
    await part.challenge("a proposal", "critic");
    expect(callModel.mock.calls[0][0].model).toBe("openai/gpt-5.3-codex");
  });
});

describe("thalamusRoleModel — Thalamus owns the Claude roles when it is working", () => {
  const SLOT = Symbol.for(THALAMUS_LEAF_RESOLVER_SLOT);
  const g = globalThis as Record<symbol, unknown>;
  afterEach(() => {
    delete g[SLOT];
  });
  const sites: unknown[] = [];
  const own = (model: unknown) => {
    sites.length = 0;
    g[SLOT] = {
      resolve: (r: { site?: unknown }) => {
        sites.push(r.site);
        return { model };
      },
    };
  };

  it("keeps the role's model with no resolver, an empty answer, a throw, or a non-claude-code answer", () => {
    const args = { role: "architect", model: modelForRole("architect"), prompt: "p" };
    expect(thalamusRoleModel(args)).toBe("claude-code/claude-opus-5-5");
    for (const answer of [undefined, "", "openai/gpt-5.3-codex", 7]) {
      own(answer);
      expect(thalamusRoleModel(args)).toBe("claude-code/claude-opus-5-5");
    }
    g[SLOT] = {
      resolve: () => {
        throw new Error("boom");
      },
    };
    expect(thalamusRoleModel(args)).toBe("claude-code/claude-opus-5-5");
  });

  it("takes Thalamus's claude-code pick for a Claude role on its builtin model, asking as the round-table site", () => {
    own("claude-code/claude-haiku-4-5");
    expect(
      thalamusRoleModel({ role: "synthesizer", model: modelForRole("synthesizer"), prompt: "p" }),
    ).toBe("claude-code/claude-haiku-4-5");
    expect(sites).toEqual(["round-table"]);
  });

  it("never asks for another vendor's role or for a role overridden on purpose", () => {
    own("claude-code/claude-haiku-4-5");
    expect(thalamusRoleModel({ role: "critic", model: modelForRole("critic"), prompt: "p" })).toBe(
      "openai/gpt-5.3-codex",
    );
    const overrides = { architect: "claude-code/claude-fable-5-1" };
    expect(
      thalamusRoleModel({
        role: "architect",
        model: modelForRole("architect", overrides),
        prompt: "p",
        overrides,
      }),
    ).toBe("claude-code/claude-fable-5-1");
    expect(sites).toEqual([]);
  });

  it("reads the same slot key as core", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const core = readFileSync(join(here, "../../../src/infra/thalamus-call-router.ts"), "utf8");
    expect(core).toContain(`LEAF_RESOLVER_SLOT = "${THALAMUS_LEAF_RESOLVER_SLOT}"`);
  });
});
