import { describe, expect, it } from "vitest";
import { sparMoments, sparNote } from "../src/spar.js";

const ready = { astraReady: true, cliPath: "/x/openclaw-astra-spar.mjs" };

describe("sparMoments", () => {
  it("finds the moments a prompt opens", () => {
    expect(sparMoments("How should we design the new booking page?")).toContain("design");
    expect(sparMoments("Which approach is better, polling or webhooks?")).toContain("fork");
    expect(sparMoments("It is still not working after your fix")).toContain("stuck");
    expect(sparMoments("Review this before we merge")).toContain("review");
    expect(sparMoments("Give me ideas for a name")).toContain("ideas");
  });
  it("does not read the editor's name as a comparison", () => {
    expect(sparMoments("Open the file in VS Code and rename it")).toEqual([]);
    expect(sparMoments("polling vs webhooks for the feed")).toEqual(["fork"]);
    expect(sparMoments("polling vs. webhooks for the feed")).toEqual(["fork"]);
  });
  it("stays empty on a plain request", () => {
    expect(sparMoments("Send the PDF to Robin")).toEqual([]);
    expect(sparMoments("")).toEqual([]);
  });
});

describe("sparNote", () => {
  const turn = {
    modelId: "claude-opus-5-5",
    source: "tinker",
    trigger: "user",
    prompt: "Propose a design for the cache",
  };
  it("nudges a main-reasoner chat turn at a design moment", () => {
    const out = sparNote(turn, ready);
    expect(out?.moments[0]).toBe("design");
    expect(out?.note).toContain("--kind design");
    expect(out?.note).toContain("/x/openclaw-astra-spar.mjs");
  });
  it("never nudges Astra itself, cron turns, or when the seat is out", () => {
    expect(sparNote({ ...turn, modelId: "gpt-6.3-astra" }, ready)).toBeUndefined();
    expect(sparNote({ ...turn, source: "cron" }, ready)).toBeUndefined();
    expect(sparNote(turn, { ...ready, astraReady: false })).toBeUndefined();
    expect(sparNote({ ...turn, prompt: "Send the PDF" }, ready)).toBeUndefined();
  });
  it("quotes a script path with spaces, so the command runs as written", () => {
    const out = sparNote(turn, { ...ready, cliPath: "/opt/my tools/spar.mjs" });
    expect(out?.note).toContain("node '/opt/my tools/spar.mjs' --kind design");
    expect(sparNote(turn, ready)?.note).toContain("node /x/openclaw-astra-spar.mjs --kind design");
  });
  it("skips a notice that names who the system message is from", () => {
    for (const who of ["[System · gateway] ", "[Fri 2026-12-18 14:21 GMT+1] [System · longjob] "]) {
      const prompt = `${who}The check failed again, review the log`;
      expect(sparNote({ ...turn, prompt }, ready), who).toBeUndefined();
    }
  });
  it("skips machine notices but keeps the butler's work orders (2026-12-18)", () => {
    const restart =
      "[Fri 2026-12-18 14:21 GMT+1] [System] The gateway restart finished. It failed again before; verify it.";
    expect(sparNote({ ...turn, prompt: restart }, ready)).toBeUndefined();
    expect(
      sparNote({ ...turn, prompt: "⟦AGENT:⏳ Longjob · x⟧ ✅ finished; review the log" }, ready),
    ).toBeUndefined();
    const order = "⟦AGENT:🦞 TinkerClaw⟧ Propose a design for the cache, then build it.";
    expect(sparNote({ ...turn, prompt: order }, ready)?.moments).toContain("design");
    // The same two shapes behind a sender metadata block and a stamp (the live longjob shape).
    const sender =
      'Sender (untrusted metadata):\n```json\n{\n  "label": "longjob (webchat-ui)",\n  "id": "webchat-ui"\n}\n```\n\n';
    const stamp = "[Fri 2026-12-18 14:21 GMT+1] ";
    expect(
      sparNote(
        { ...turn, prompt: `${sender}${stamp}⟦AGENT:⏳ Longjob · x⟧ failed again, review it` },
        ready,
      ),
    ).toBeUndefined();
    expect(
      sparNote(
        { ...turn, prompt: `${sender}${stamp}⟦AGENT:🦞 TinkerClaw⟧ it failed again, review it` },
        ready,
      )?.moments.length,
    ).toBeGreaterThan(0);
  });
});
