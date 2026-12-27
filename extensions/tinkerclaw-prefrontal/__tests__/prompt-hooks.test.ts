import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownerWords } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrefrontalFeatureFlags } from "../feature-flags.js";
import { invalidateRecipeIndexCache } from "../recipe-matcher.js";
import { registerPlugin, useTempHome } from "./plugin.test-harness.js";

// What the plugin adds to one turn, read through its real before_prompt_build hooks.

let temp: ReturnType<typeof useTempHome>;
beforeAll(() => {
  temp = useTempHome();
  // Two recipes that fit "zorblat quimper" equally well, so a match on it is an ambiguous one.
  for (const slug of ["quimper-by-hand", "quimper-by-machine"]) {
    const dir = path.join(temp.home, "recipes", slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "recipe.md"),
      `---\nslug: "${slug}"\ntitle: "Zorblat quimper"\nsummary: "a zorblat quimper"\ntriggers: ["zorblat quimper"]\n---\n### 1. Cut\nbody\n### 2. Fold\nbody\n`,
    );
  }
  invalidateRecipeIndexCache();
});
afterAll(() => temp.restore());

const MAIN = { sessionKey: "agent:main:main", trigger: "user" };
const TAB = { sessionKey: "agent:main:tinker:a", trigger: "user" };
const flagsOf = (plugin: ReturnType<typeof registerPlugin>) =>
  plugin.call<PrefrontalFeatureFlags>("prefrontal.flags");

/** A prompt as the gateway hands it over: the delivery stamp in front, the reflection doctrine behind. */
const delivered = (words: string) =>
  `[Thu 2026-12-17 10:15 GMT+1] ${words}\n\n---\n\n⟦FRACTAL-DOCTRINE⟧\nLook at security, migrate what is old, get a second opinion.`;

describe("debate order", () => {
  const RISKY = delivered("Migrate the orders database to the new server");
  const ON = { featureFlags: { corfTrigger: true } };

  it("is off unless the operator asks for it, and the flags say so", async () => {
    const plugin = registerPlugin();
    expect((await flagsOf(plugin)).corfTrigger).toBe(false);
    expect((await plugin.prompt(RISKY, MAIN)).prependContext).not.toContain("<corf_debate>");
  });

  it.each([
    ["featureFlags.corfTrigger", ON],
    ["corf.enabled", { corf: { enabled: true } }],
  ])("opens a high-stakes turn of the main chat or a tab with %s", async (_name, config) => {
    const plugin = registerPlugin({ config });
    expect((await flagsOf(plugin)).corfTrigger).toBe(true);
    for (const chat of [MAIN, TAB]) {
      const { prependContext, prependSystemContext } = await plugin.prompt(RISKY, chat);
      expect(prependContext).toMatch(/<corf_debate>\n[\s\S]+\n<\/corf_debate>/);
      expect(prependContext).toContain("**Task:** Migrate the orders database to the new server\n");
      expect(prependSystemContext).not.toContain("Round-Table");
    }
  });

  it("knows no other spelling of the flag, and corf.enabled can switch it off again", async () => {
    for (const config of [{ featureFlags: { corf: true } }, { ...ON, corf: { enabled: false } }]) {
      const plugin = registerPlugin({ config });
      expect((await flagsOf(plugin)).corfTrigger).toBe(false);
      expect((await plugin.prompt(RISKY, TAB)).prependContext ?? "").not.toContain("<corf_debate>");
    }
  });

  it("leaves every other turn alone", async () => {
    const plugin = registerPlugin({ config: ON });
    const turns: Array<[string, Record<string, string>]> = [
      // An ordinary request: the risky words stand only in the text the gateway appended.
      [delivered("Add a button to the login page"), TAB],
      [delivered("Write to the secretary about the reproduction of the poster"), TAB],
      ["/compact keep the migration notes and the security review", TAB],
      // Nobody asked: a notice, another agent, a job, a heartbeat, a subagent.
      ["[System] The security scan finished, 3 findings in production", TAB],
      ["⟦AGENT:helper⟧ Migrate the orders database to the new server", TAB],
      [RISKY, { ...TAB, inputProvenanceKind: "internal_system" }],
      [RISKY, { ...MAIN, trigger: "cron" }],
      [RISKY, { ...MAIN, trigger: "heartbeat" }],
      [RISKY, { sessionKey: "agent:main:subagent:x", trigger: "user" }],
    ];
    for (const [prompt, ctx] of turns) {
      expect((await plugin.prompt(prompt, ctx)).prependContext ?? "").not.toContain("corf_debate");
    }
  });

  it("quotes only the start of a long request", async () => {
    const plugin = registerPlugin({ config: ON });
    const { prependContext } = await plugin.prompt(
      delivered(`Migrate this list: ${"one more row, ".repeat(2000)}`),
      TAB,
    );
    const block = prependContext?.match(/<corf_debate>[\s\S]*<\/corf_debate>/)?.[0] ?? "";
    expect(block).toContain("**Task:** Migrate this list: one more row,");
    expect(block.length).toBeLessThan(1500);
  });
});

describe("effort guidance", () => {
  const OFF = { featureFlags: { effortRouting: false } };
  const NO_RECIPE = delivered("Knit a blue scarf with a zigzag border and count the yarn it takes");
  const TWO_ASKS = delivered(
    "Fix the crash in the parser. Also write the notes for the next release",
  );
  // A chat of its own per prompt: a plan seeded by an earlier one would end the recipe match early.
  let chats = 0;
  const newMain = () => ({ sessionKey: `agent:test${++chats}:main`, trigger: "user" });

  it("is added to a turn of the main chat unless that turn is trivial", async () => {
    const plugin = registerPlugin();
    const { prependContext } = await plugin.prompt(TWO_ASKS, newMain());
    expect(prependContext).toContain("<effort_adaptation");
    expect(prependContext).toContain("<branch_decompose");
    expect((await plugin.prompt(delivered("thanks"), newMain())).prependContext).toBeUndefined();
  });

  it("is gone with the flag off", async () => {
    const plugin = registerPlugin({ config: OFF });
    expect((await flagsOf(plugin)).effortRouting).toBe(false);
    for (const prompt of [TWO_ASKS, NO_RECIPE]) {
      const { prependContext, prependSystemContext } = await plugin.prompt(prompt, newMain());
      expect(`${prependContext}${prependSystemContext}`).not.toMatch(
        /<effort_adaptation|<branch_decompose/,
      );
    }
  });

  it.each([
    ["on", {}],
    ["off", OFF],
  ])("the notes about recipes skip trivial turns only, with the flag %s", async (_flag, config) => {
    const plugin = registerPlugin({ config });
    expect((await plugin.prompt(NO_RECIPE, newMain())).prependContext).toContain("<recipe_gap>");
    const ambiguous = await plugin.prompt(
      delivered("Implement the zorblat quimper for the workshop and document how it is used"),
      newMain(),
    );
    expect(ambiguous.prependContext).toContain("<recipe_low_confidence>");
    expect((await plugin.prompt(delivered("thanks"), newMain())).prependContext).toBeUndefined();
  });
});

describe("forcing questions", () => {
  const COMPLEX = delivered("Refactor the date helpers and move their callers over");
  const SIMPLE = delivered("What time is it?");
  const SUBAGENT = { sessionKey: "agent:main:subagent:x", trigger: "user" };
  const QUESTIONS = "What is the SIMPLEST solution";
  const all = (parts: { prependContext?: string; prependSystemContext?: string }) =>
    `${parts.prependSystemContext}\n${parts.prependContext}`;

  it("stand right in front of a complex request, in a tag of their own", async () => {
    const plugin = registerPlugin();
    for (const chat of [MAIN, TAB, { sessionKey: "agent:main:mail:direct:x", trigger: "user" }]) {
      const { prependContext, prependSystemContext } = await plugin.prompt(COMPLEX, chat);
      expect(prependSystemContext).not.toContain(QUESTIONS);
      expect(prependContext).toMatch(
        /<forcing_questions>\n[^<]*SIMPLEST solution[^<]*\n<\/forcing_questions>$/,
      );
    }
  });

  it("are not asked before a simple request", async () => {
    const plugin = registerPlugin();
    for (const prompt of [SIMPLE, delivered("What is a debugger?"), delivered("thanks")]) {
      expect(all(await plugin.prompt(prompt, TAB))).not.toContain(QUESTIONS);
    }
  });

  it("do not change the system text from one request to the next", async () => {
    const plugin = registerPlugin();
    const complex = await plugin.prompt(COMPLEX, TAB);
    expect((await plugin.prompt(SIMPLE, TAB)).prependSystemContext).toBe(
      complex.prependSystemContext,
    );
  });

  it("skip a command and whatever no person asked for", async () => {
    const plugin = registerPlugin();
    expect(
      (await plugin.prompt("/compact: keep how we refactor it", TAB)).prependContext,
    ).toBeUndefined();
    const turns: Array<[string, Record<string, string>]> = [
      ["[System] The gateway restarted. Resume: refactor the date helpers.", TAB],
      ["⟦AGENT:helper⟧ The job to refactor the date helpers has finished", TAB],
      [COMPLEX, { ...MAIN, trigger: "cron" }],
      [COMPLEX, { ...MAIN, trigger: "heartbeat" }],
    ];
    for (const [prompt, ctx] of turns) {
      expect(all(await plugin.prompt(prompt, ctx))).not.toContain(QUESTIONS);
    }
  });

  it("stay in the system text of a subagent, whose first message does not hold its task", async () => {
    const plugin = registerPlugin();
    const { prependContext, prependSystemContext } = await plugin.prompt(
      "[Subagent Context] You are running as a subagent (depth 1/2).\n\nBegin. Your assigned task is in the system prompt under **Your Role**; execute it to completion.",
      SUBAGENT,
    );
    expect(prependSystemContext).toContain(QUESTIONS);
    expect(prependContext).toBeUndefined();
  });

  it.each([
    ["featureFlags.forcingQuestions", { featureFlags: { forcingQuestions: false } }],
    ["forcingQuestions.enabled", { forcingQuestions: { enabled: false } }],
  ])("are gone with %s off", async (_name, config) => {
    const plugin = registerPlugin({ config });
    for (const chat of [TAB, SUBAGENT]) {
      expect(all(await plugin.prompt(COMPLEX, chat))).not.toContain(QUESTIONS);
    }
  });
});

it("a stored turn still reads as the person's words", async () => {
  const plugin = registerPlugin({ config: { featureFlags: { corfTrigger: true } } });
  const words = "Migrate the date helpers and move their callers over";
  const { prependContext } = await plugin.prompt(delivered(words), TAB);
  expect(prependContext).toMatch(
    /^<corf_debate>[^<]+<\/corf_debate>\s+<forcing_questions>[^<]+<\/forcing_questions>$/,
  );
  // A plugin of priority 0 (here the humor note) opens the turn; what follows up to the stamp is cut with it.
  const stored = `## Humor: the purple line only\nNo joke now.\n\n${prependContext}\n\n${delivered(words)}`;
  expect(ownerWords(stored)).toBe(words);
  // Without such a plugin these blocks open the turn themselves, in the main chat behind the effort note.
  for (const chat of [TAB, MAIN]) {
    const own = (await plugin.prompt(delivered(words), chat)).prependContext;
    expect(ownerWords(`${own}\n\n${delivered(words)}`)).toBe(words);
  }
});
