import { describe, expect, it } from "vitest";
import { detectAgentMessage, detectSystemNotice, stripRecallPack } from "./system-notice.js";

// The exact string src/agents/main-session-restart-recovery.ts injects (buildResumeMessage).
const REAL_RESUME =
  "[System] The gateway restarted and interrupted your previous turn. Resume it, and make the resume legible to the user:\n" +
  "1. ORIENT FIRST — post one short message stating where you are picking up.\n" +
  "2. RECOVER CONTEXT — read any half-written artifacts.\n" +
  "3. CONTINUE as if nothing happened.";

describe("detectSystemNotice", () => {
  it("recognises the real post-restart wake-up as a restart-resume", () => {
    const n = detectSystemNotice(REAL_RESUME);
    expect(n?.kind).toBe("restart-resume");
    expect(n?.headline).toBe(
      "The gateway restarted and interrupted your previous turn. Resume it, and make the resume legible to the user:",
    );
    expect(n?.detail).toContain("1. ORIENT FIRST");
    expect(n?.detail).toContain("3. CONTINUE");
    // the prefix must not survive into what a human reads
    expect(n?.headline).not.toContain("[System]");
  });

  it("recognises the legacy prefrontal wording too", () => {
    const n = detectSystemNotice(
      "[System] Gateway restarted at 09:41 — resume from your current plan state.",
    );
    expect(n?.kind).toBe("restart-resume");
    expect(n?.detail).toBe("");
  });

  it("labels any other injected system prompt as generic, not as a restart", () => {
    const n = detectSystemNotice("[System] Your auth profile was rotated.");
    expect(n?.kind).toBe("system");
    expect(n?.headline).toBe("Your auth profile was rotated.");
  });

  it("leaves a human message alone even when it talks about restarts", () => {
    expect(detectSystemNotice("restart the gateway and resume please")).toBeNull();
    expect(detectSystemNotice("the gateway restarted and interrupted my turn")).toBeNull();
  });

  it("does not fire on a near-miss prefix — the bracket form must be exact", () => {
    expect(detectSystemNotice("[Systemd] unit failed")).toBeNull();
    expect(detectSystemNotice("System] stray")).toBeNull();
    expect(detectSystemNotice("(System) note")).toBeNull();
    expect(detectSystemNotice("[system] lowercase")).toBeNull();
  });

  it("tolerates leading whitespace, and refuses an empty body", () => {
    expect(detectSystemNotice("\n  [System] Something happened.")?.headline).toBe(
      "Something happened.",
    );
    expect(detectSystemNotice("[System]")).toBeNull();
    expect(detectSystemNotice("[System]    ")).toBeNull();
  });

  it("refuses non-strings", () => {
    expect(detectSystemNotice(undefined)).toBeNull();
    expect(detectSystemNotice(null)).toBeNull();
    expect(detectSystemNotice(42)).toBeNull();
  });
});

// the architect 2026-10-03, about a restart resume that reached his chat behind Thalamus's advice and drew as his bubble:
// "If it was an agent that introduced it ... it should be properly presented as such, with the identity of the
// agent, and in blue".
const ADVICE =
  "These enhancements may fit this task, most likely first. It is advice: take one, take another, or take none.\n" +
  "1. recipe Finish a branch, 99%: The definition of done (/x/finish-branch.md)\n" +
  "None of these may fit; use your own judgment.\n\n";

describe("detectSystemNotice: who sent it, past a delivery stamp and Thalamus advice", () => {
  it("the 10-02 18:20 resume: advice, then a delivery stamp, then [System]", () => {
    const n = detectSystemNotice(
      `${ADVICE}[Fri 2026-10-02 18:19 GMT+2] [System] The gateway restarted and interrupted your previous turn. Resume it.\n1. ORIENT FIRST`,
    );
    expect(n).toMatchObject({ kind: "restart-resume", who: "the gateway · restart recovery" });
    expect(n!.headline).toBe(
      "The gateway restarted and interrupted your previous turn. Resume it.",
    );
    expect(n!.advice).toContain("Finish a branch");
  });

  it("names the gateway's other notes, a producer's own [System · name], and a bare [System]", () => {
    expect(
      detectSystemNotice("[System] The gateway restart you requested at 16:29 finished.")!.who,
    ).toBe("the gateway-restart skill");
    expect(
      detectSystemNotice("[System] Your previous turn was interrupted by a gateway reload.")!.who,
    ).toBe("the gateway · subagent recovery");
    expect(detectSystemNotice("[System · longjob] build-42 finished")).toMatchObject({
      who: "longjob",
      headline: "build-42 finished",
    });
    expect(detectSystemNotice("[Thu 2026-10-01 16:31 GMT+2] [System] continue")!.who).toBe(
      "the system",
    );
  });

  it("his own words stay his, with advice or a stamp in front", () => {
    expect(
      detectSystemNotice(`${ADVICE}[Sat 2026-10-03 08:32 GMT+2] Where does this come from?`),
    ).toBeNull();
    expect(
      detectSystemNotice("[Sat 2026-10-03 08:32 GMT+2] I typed [System] in a sentence"),
    ).toBeNull();
  });
});

describe("detectAgentMessage", () => {
  it("another agent's message names that agent", () => {
    const m = detectAgentMessage(
      '<cross-session-message from="uds:/run/user/1000/cc-socks/1.sock" from-name="jarvis-workspace-05">\nrun phase F\nthen report\n</cross-session-message>',
    );
    expect(m).toMatchObject({
      who: "jarvis-workspace-05",
      headline: "run phase F",
      detail: "then report",
    });
  });
  it("anything else is not an agent message", () => {
    expect(detectAgentMessage("How is Amygdala going?")).toBeNull();
    expect(detectAgentMessage("[System] x")).toBeNull();
  });
});

describe("detectSystemNotice: behind total-recall's retrieval pack", () => {
  // 2026-10-13 bug: a big green prompt showed that the user never typed. The 15:36 restart report was stored like this.
  const pack =
    "## Retrieved Memory Context\n\n## Retrieved Context\n[2026-10-13T12:24:31] [agent_message] Miro quines fotos…\n\n" +
    '## Humor: the purple line only\n\n- "Each one gets its own lane now." → unobserved\n\n';
  it("finds the [System] restart report and names the skill", () => {
    const n = detectSystemNotice(
      pack +
        "[Tue 2026-10-13 15:36 GMT+2] [System] The gateway restart you requested at 15:35 finished at 15:36.",
    );
    expect(n).not.toBeNull();
    expect(n!.who).toBe("the gateway-restart skill");
    expect(n!.headline).toMatch(/^The gateway restart you requested/);
  });
  it("leaves a typed message behind the pack as a typed message", () => {
    expect(
      detectSystemNotice(pack + "[Tue 2026-10-13 20:56 GMT+2] I see a big green prompt"),
    ).toBeNull();
  });
});

describe("stripRecallPack: both pack heads, typed text untouched", () => {
  // 2026-10-13 census: chat 90ac52f8 stored two agent prompts behind the memory-bank head.
  const bank =
    "## From the Shared Memory Bank\n\n(memory files and notes every session shares, synced from disk)\n\n" +
    "## Retrieved Context\n[2026-10-10T05:39:33] [system_event] # AMYGDALA v2\n\n";
  it("cuts the memory-bank head to the stamp, so ⟦AGENT⟧ leads", () => {
    expect(
      stripRecallPack(bank + "[Tue 2026-10-13 20:58 GMT+2] ⟦AGENT⟧ CLI committed 4f7f12c1."),
    ).toBe("⟦AGENT⟧ CLI committed 4f7f12c1.");
  });
  it("finds [System] behind the memory-bank head", () => {
    expect(
      detectSystemNotice(
        bank + "[Tue 2026-10-13 15:36 GMT+2] [System] The gateway restart you requested at 15:35.",
      )!.who,
    ).toBe("the gateway-restart skill");
  });
  it("leaves text without a pack head alone", () => {
    const typed = "## From my notes\n[Tue 2026-10-13 20:56 GMT+2] hello";
    expect(stripRecallPack(typed)).toBe(typed);
  });
});

it("attributes a replayed crash envelope after a stamped recall pack to the gateway", () => {
  const prompt =
    "## Retrieved Memory Context\n\nHidden context\n" +
    '[Wed 2026-12-09 00:23 GMT+1] __ERR_ENV__:{"kind":"error","headline":"The assistant process crashed"}';
  expect(detectSystemNotice(prompt)).toMatchObject({
    who: "the gateway",
    headline: "The assistant process crashed",
    detail: "",
  });
  expect(detectSystemNotice("I saw __ERR_ENV__: in the log")).toBeNull();
});

// FORK 2026-12-13 (recall line): the cut is the seam rule now (recall-line.ts), so cron turns and nested packs cut too.
describe("stripRecallPack: the seam rule", () => {
  const pack =
    "## Retrieved Memory Context\n\n[2026-12-06T07:37:17] [agent_message] The fern bed was watered.\n" +
    "[2026-12-12T04:40:49] [user_message] ## Retrieved Memory Context\n" +
    "[Fri 2026-12-11 08:00 GMT+1] an old prompt quoted in memory\n\n" +
    '## Humor: the purple line only\n\n- "The kettle sings." → unobserved\n\n';
  it("cuts at the last stamp, not the quoted one", () => {
    expect(stripRecallPack(pack + "[Sat 2026-12-12 20:43 GMT+1] where are the tyres?")).toBe(
      "where are the tyres?",
    );
  });
  it("keeps a cron mark as the rest", () => {
    const cron = "[cron:0f3c2a9e-1b2d-4c5e-8f70-a1b2c3d4e5f6 Fern check] Look at the ferns.";
    expect(stripRecallPack(pack + cron)).toBe(cron);
  });
  it("is empty when nothing follows the pack", () => {
    expect(stripRecallPack("## From the Shared Memory Bank\n\n(notes)\n")).toBe("");
  });
});
