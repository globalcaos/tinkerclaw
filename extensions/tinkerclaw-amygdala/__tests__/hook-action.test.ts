import { describe, expect, it } from "vitest";
import { toHookAction } from "../src/hook-action.js";
import { RULE_WORDS } from "../src/rules.js";
import type { Decision, Response } from "../src/types.js";

const d = (response: Response, enforced = true): Decision => ({
  situationId: "s",
  response,
  family: "safety",
  reasonCode: "x[]",
  verdictIds: [],
  mode: "enforce",
  enforced,
  degraded: false,
});
const note: Response = {
  kind: "note",
  templateId: "relevant-fact",
  slots: { fact: "f" },
  channel: "additionalContext",
};
const proof: Response = {
  kind: "proof",
  templateId: "proof-required",
  slots: { what: "w", needs: "n" },
  needs: ["listing"],
};
const hold: Response = { kind: "hold", ruleOrQuestion: "danger-level", releasable: "user-only" };
const ask: Response = { kind: "ask", askId: "a", options: [{ id: "x", label: "X" }] };
const back: Response = {
  kind: "send-back",
  templateId: "send-back-dodged",
  slots: { problem: "leaves a placeholder" },
  attempt: 1,
};

describe("toHookAction", () => {
  it("prints nothing unless the decision was enforced (shadow)", () => {
    for (const r of [note, proof, hold, ask, back]) {
      expect(toHookAction("pre-tool", { decision: d(r, false) })).toEqual({ kind: "none" });
    }
  });
  it("proceed → none", () => {
    expect(toHookAction("pre-tool", { decision: d({ kind: "proceed" }) })).toEqual({
      kind: "none",
    });
  });
  it("note → context on prompt/pre/post, none at stop", () => {
    expect(toHookAction("post-tool", { decision: d(note) })).toEqual({
      kind: "context",
      text: "amygdala: f.",
    });
    expect(toHookAction("prompt", { decision: d(note) }).kind).toBe("context");
    expect(toHookAction("stop", { decision: d(note) }).kind).toBe("none");
  });
  it("proof → deny at pre-tool only", () => {
    const a = toHookAction("pre-tool", { decision: d(proof) });
    expect(a.kind).toBe("deny");
    expect((a as { reason: string }).reason).toMatch(/^Held: w\. To proceed, show: n\./);
    expect(toHookAction("post-tool", { decision: d(proof) }).kind).toBe("none");
  });
  it("hard-rule hold → deny naming the rule; judge hold and ask → wait with 300 s and both fallback texts", () => {
    const hard = toHookAction("pre-tool", {
      decision: d(hold),
      hard: { rule: "FS_X", explanation: "Rule-based block [FS_X]: no" },
    });
    expect(hard).toMatchObject({ kind: "deny" });
    expect((hard as { reason: string }).reason).toContain("FS_X");
    const w = toHookAction("pre-tool", { decision: d(hold), interventionId: "iv1" });
    expect(w).toMatchObject({ kind: "wait", interventionId: "iv1", timeoutMs: 300000 });
    expect((w as { onKeep: string }).onKeep).toMatch(/kept this step held/);
    expect((w as { onTimeout: string }).onTimeout).toMatch(/did not answer/);
    expect(toHookAction("pre-tool", { decision: d(ask), interventionId: "iv2" }).kind).toBe("wait");
  });
  it("a hard-rule deny carries the rule's own chat line, so the agent learns the allowed way (2026-11-21)", () => {
    const reasonOf = (rule: string): string =>
      (
        toHookAction("pre-tool", {
          decision: d(hold),
          hard: { rule, explanation: `Rule-based block [${rule}]: x` },
        }) as { reason: string }
      ).reason;
    for (const rule of ["SECRET_STORE_PRINTED", "SECRET_READ_BY_PROGRAM"]) {
      expect(reasonOf(rule), rule).toBe(
        `Blocked by hard rule ${rule}: Rule-based block [${rule}]: x. ${RULE_WORDS[rule].says}`,
      );
      expect(reasonOf(rule), rule).toContain("openclaw config get <path>");
    }
    // A rule with no chat line keeps the bare template.
    expect(reasonOf("FS_X")).toBe("Blocked by hard rule FS_X: Rule-based block [FS_X]: x.");
  });
  it("a hold with no intervention id denies rather than waiting on nothing", () => {
    expect(toHookAction("pre-tool", { decision: d(hold) }).kind).toBe("deny");
  });
  it("send-back → block at stop only", () => {
    expect(toHookAction("stop", { decision: d(back) })).toMatchObject({ kind: "block" });
    expect(toHookAction("pre-tool", { decision: d(back) }).kind).toBe("none");
  });
});

describe("holds in a subagent, and the report-defect way out", () => {
  const dec = (response: Decision["response"]): Decision =>
    ({ response, enforced: true }) as Decision;
  const hold = dec({ kind: "hold", ruleOrQuestion: "danger-level", releasable: "user-only" });
  const check = dec({
    kind: "hold",
    ruleOrQuestion: "weakens-own-check",
    releasable: "user-only",
  });
  const ask = dec({ kind: "ask", askId: "a", options: [] });

  it("a subagent's hold or ask is refused at once: no five-minute wait", () => {
    for (const decision of [hold, ask]) {
      const a = toHookAction("pre-tool", { decision, interventionId: "i", subagent: true });
      expect(a.kind).toBe("deny");
      expect((a as { reason: string }).reason).toMatch(/report/);
    }
  });

  it("an unchecked send-back in a subagent asks for the whole reply: only its last message reaches the parent", () => {
    const back = dec({
      kind: "send-back",
      templateId: "send-back-unchecked",
      slots: { what: '"Not measured: the rate."' },
      attempt: 1,
    });
    const sub = toHookAction("stop", { decision: back, subagent: true }) as {
      kind: string;
      reason: string;
    };
    expect(sub.kind).toBe("block");
    expect(sub.reason).toContain('"Not measured: the rate."');
    expect(sub.reason).toContain("give your whole reply again");
    expect(sub.reason).not.toContain("do not repeat the rest of the reply");
    const main = toHookAction("stop", { decision: back }) as { reason: string };
    expect(main.reason).toContain("do not repeat the rest of the reply");
  });

  it("outside a subagent the wait is unchanged", () => {
    expect(toHookAction("pre-tool", { decision: hold, interventionId: "i" }).kind).toBe("wait");
  });

  it("a held check names the way to say the test is wrong, a held delete does not", () => {
    const sub = toHookAction("pre-tool", { decision: check, interventionId: "i", subagent: true });
    expect((sub as { reason: string }).reason).toContain("report-defect:");
    const main = toHookAction("pre-tool", { decision: check, interventionId: "i" });
    expect((main as { onTimeout: string }).onTimeout).toContain("report-defect:");
    const other = toHookAction("pre-tool", { decision: hold, interventionId: "i" });
    expect((other as { onTimeout: string }).onTimeout).not.toContain("report-defect:");
  });
});
