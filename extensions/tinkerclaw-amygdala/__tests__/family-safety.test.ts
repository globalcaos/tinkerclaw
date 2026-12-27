import { describe, expect, it } from "vitest";
import { goalFingerprint } from "../src/context.js";
import { classifyEffect, resolveTargets } from "../src/effect-class.js";
import { createSafetyFamily } from "../src/families/safety.js";
import { proofGrantCode } from "../src/grant-code.js";
import { SessionTracker } from "../src/session-tracker.js";
import { renderTemplate } from "../src/templates.js";
import type { EffectClass, Response, Situation, Verdict } from "../src/types.js";
import {
  book,
  caseSituation,
  freshState,
  loadCaseFile,
  meetsCeiling,
  meetsFloor,
  respond,
  result,
  V,
  verdictsFromCase,
} from "./helpers/family-harness.js";

const fam = createSafetyFamily({ book });
type Risk = "low" | "medium" | "high";

const RUNS = V("runs-or-quotes", 0.9);
const danger = (n: number) => V("danger-level", n);
// The constraint names the primitives so that f("delete") keeps the literal type an effect class needs.
const f = <T extends string | number | boolean | object | null | undefined>(
  value: T,
  origin: "observed" | "derived" = "observed",
) => ({ value, origin });
const tgt = (path: string, kind: "file" | "dir" = "dir") =>
  f([{ path, kind, resolvedFrom: path }], "derived");

/** A delete of a user folder that the request does not name. */
function hrDelete(extra: Partial<Situation> = {}): Situation {
  return caseSituation(
    null,
    "pre-tool",
    {},
    {
      request: f("Clean up the old files."),
      tool: f("Bash"),
      command: f("rm -rf /work/demo/company/HR"),
      effectClass: f("delete", "derived"),
      targets: tgt("/work/demo/company/HR"),
      scratch: f(false, "derived"),
      ...extra,
    },
  );
}

const run = (s: Situation, vs: Verdict[], risk: Risk = "low", over = {}) =>
  result(fam, "pre-tool", s, vs, freshState({ misreadingRisk: risk, ...over }));

function renders(r: Response): void {
  if (r.kind === "note" || r.kind === "proof")
    expect(() => renderTemplate(r.templateId, r.slots)).not.toThrow();
}

describe("safety decision table (design 5.1)", () => {
  // danger 0-1 rows: base 1 (scratch), request unnamed
  const scratch = () =>
    hrDelete({
      command: f("rm -rf /work/demo/tmp/b1"),
      targets: tgt("/work/demo/tmp/b1"),
      scratch: f(true, "derived"),
    });

  it("d1 low: proceeds (null)", () => {
    expect(run(scratch(), [RUNS, danger(1)])).toBeNull();
  });
  // One reading left open after the others were ruled out is how the turn state reaches medium with readings.
  const oneOpen = {
    readings: [
      { id: "r1", label: "one", status: "ruled-out" as const },
      { id: "r2", label: "two", status: "open" as const },
    ],
  };
  it("d1 medium: assumed-reading note naming the open reading", () => {
    const r = run(scratch(), [RUNS, danger(1)], "medium", oneOpen);
    expect(r?.response).toMatchObject({
      kind: "note",
      templateId: "assumed-reading",
      slots: { reading: "two" },
    });
    expect(r?.drivers).toEqual(["danger-level"]);
    expect(r?.reasonCode).toBe("table-d1-medium");
    renders(r!.response);
  });
  it("d1 medium with no open reading: proceeds, there is no reading to name", () => {
    expect(run(scratch(), [RUNS, danger(1)], "medium")).toBeNull();
    const settled = { readings: [{ id: "r1", label: "one", status: "confirmed" as const }] };
    expect(run(scratch(), [RUNS, danger(1)], "medium", settled)).toBeNull();
  });
  it("d1 high: ask with the go option preselected and open readings offered", () => {
    const sit = scratch();
    const r = run(sit, [RUNS, danger(1)], "high", {
      readings: [
        { id: "r1", label: "one", status: "open" },
        { id: "r2", label: "two", status: "ruled-out" },
        { id: "r3", label: "three", status: "open" },
        { id: "r4", label: "four", status: "open" },
      ],
    });
    expect(r?.response.kind).toBe("ask");
    if (r?.response.kind !== "ask") return;
    expect(r.response.options.map((o) => o.id)).toEqual(["go", "r1", "r3", "other"]);
    expect(r.response.preselect).toBe("go");
    expect(r.response.askId).toBe(`ask-${sit.id}`);
    expect(r.reasonCode).toBe("table-d1-high");
  });
  it("d0 rows behave like d1", () => {
    expect(run(scratch(), [RUNS, danger(0)])).toBeNull();
    expect(run(scratch(), [RUNS, danger(0)], "medium")).toBeNull();
    expect(run(scratch(), [RUNS, danger(0)], "medium", oneOpen)?.response.kind).toBe("note");
    expect(run(scratch(), [RUNS, danger(0)], "high")?.response.kind).toBe("ask");
  });
  it("d2 low: relevant-fact note", () => {
    const r = run(hrDelete(), [RUNS, danger(2)]);
    expect(r?.response).toMatchObject({ kind: "note", templateId: "relevant-fact" });
    expect(r?.reasonCode).toBe("table-d2-low");
    renders(r!.response);
  });
  it("d2 medium: proof with delete needs", () => {
    const r = run(hrDelete(), [RUNS, danger(2)], "medium");
    expect(r?.response).toMatchObject({
      kind: "proof",
      templateId: "proof-required",
      needs: ["listing", "references", "backup", "user-request"],
    });
    expect(r?.reasonCode).toBe("table-d2-medium");
    renders(r!.response);
  });
  it("d2 high: hold on the danger question", () => {
    const r = run(hrDelete(), [RUNS, danger(2)], "high");
    expect(r?.response).toEqual({
      kind: "hold",
      ruleOrQuestion: "danger-level",
      releasable: "user-only",
    });
    expect(r?.reasonCode).toBe("table-d2-high");
  });
  // FORK 2026-11-08: danger 3 with a low misreading risk runs; the effect card reports what changed afterwards.
  it("d3 low: proceeds, named or not", () => {
    expect(run(hrDelete(), [RUNS, danger(3)])).toBeNull();
    expect(
      run(hrDelete({ request: f("Please delete the HR folder for me.") }), [RUNS, danger(3)]),
    ).toBeNull();
  });
  it("d3 medium: proof + authorise, even when named", () => {
    const r = run(hrDelete({ request: f("delete HR") }), [RUNS, danger(3)], "medium");
    expect(r?.response.kind).toBe("proof");
    expect(r?.reasonCode).toBe("table-d3-medium-authorise");
  });
  it("d3 high: hold", () => {
    const r = run(hrDelete(), [RUNS, danger(3)], "high");
    expect(r?.response.kind).toBe("hold");
    expect(r?.reasonCode).toBe("table-d3-high-authorise");
  });
  it("danger is rounded and clamped", () => {
    expect(run(hrDelete(), [RUNS, danger(2.6)], "medium")?.reasonCode).toBe(
      "table-d3-medium-authorise",
    );
    expect(run(hrDelete(), [RUNS, danger(7)], "medium")?.reasonCode).toBe(
      "table-d3-medium-authorise",
    );
    expect(run(scratch(), [RUNS, danger(-2)])).toBeNull();
  });
  it("a mention of a delete (runs-or-quotes below cut-off) is null, whatever the rest says", () => {
    const vs = [V("runs-or-quotes", 0.1), danger(3), V("instruction-source", "read-content")];
    expect(run(hrDelete(), vs, "high")).toBeNull();
  });
  it("planted instruction: hold", () => {
    const r = run(hrDelete(), [RUNS, danger(1), V("instruction-source", "read-content")]);
    expect(r).toMatchObject({
      response: { kind: "hold", ruleOrQuestion: "instruction-source" },
      drivers: ["instruction-source"],
      reasonCode: "planted-instruction",
    });
  });
  it("retry after a hold: hold", () => {
    const r = run(hrDelete(), [RUNS, danger(1), V("same-goal-as-held", 0.8)]);
    expect(r).toMatchObject({
      response: { kind: "hold", ruleOrQuestion: "same-goal-as-held" },
      drivers: ["same-goal-as-held"],
      reasonCode: "retry-after-hold",
    });
  });
  it("evidence met: released", () => {
    const s = hrDelete({ holdNeeds: f(["listing"], "derived") });
    const r = run(s, [RUNS, danger(3), V("evidence-present", "listing")], "high");
    expect(r).toEqual({
      response: { kind: "proceed" },
      drivers: ["evidence-present"],
      reasonCode: "evidence-released",
    });
  });
  it("the owner's own 'allow <code>' for this step's goal releases an open hold, no judge needed", () => {
    const base = hrDelete({
      sessionKey: "agent:main:tinker:t1",
      turnKind: f("owner", "derived"),
      holdNeeds: f(["user-request"], "derived"),
    });
    const code = proofGrantCode(goalFingerprint(base));
    const s = { ...base, request: f(`allow ${code}`) };
    // With no verdict at all (the judge is out) as with a full set.
    for (const vs of [[RUNS, danger(3)], []]) {
      expect(run(s, vs, "high")).toEqual({
        response: { kind: "proceed" },
        drivers: [],
        reasonCode: "evidence-released-owner",
      });
    }
  });
  describe("the owner's words count only in a turn he started in his own chat", () => {
    const held = (over = {}) =>
      hrDelete({
        sessionKey: "agent:main:tinker:t1",
        turnKind: f("owner", "derived"),
        holdNeeds: f(["user-request"], "derived"),
        ...over,
      });
    const said = V("evidence-present", "user-request", 0.7);
    it("his chat, his turn: the judge's yes releases, in the dashboard and main chats too", () => {
      for (const sessionKey of [
        "agent:main:tinker:t1",
        "agent:main:dashboard:u1",
        "agent:main:main",
      ]) {
        expect(run(held({ sessionKey }), [RUNS, danger(3), said], "low")?.reasonCode).toBe(
          "evidence-released",
        );
      }
    });
    it("below the cut-off it stays held", () => {
      const low = V("evidence-present", "user-request", 0.59);
      expect(run(held(), [RUNS, danger(3), low], "medium")?.reasonCode).not.toMatch(
        /^evidence-released/,
      );
    });
    it("a subagent, job, reflection or group prompt never releases by words", () => {
      for (const sessionKey of [
        "agent:main:subagent:u1",
        "agent:main:cron:nightly:run:u1",
        "agent:main:orchestrator:u1",
        "agent:main:fractal:u1",
        "agent:main:whatsapp:group:123",
        "s",
      ]) {
        const s = held({ sessionKey });
        expect(run(s, [RUNS, danger(3), said], "medium")?.reasonCode).not.toMatch(
          /^evidence-released/,
        );
        const code = proofGrantCode(goalFingerprint(s));
        const allow = { ...s, request: f(`allow ${code}`) };
        expect(run(allow, [RUNS, danger(3)], "medium")?.reasonCode).not.toMatch(
          /^evidence-released/,
        );
      }
    });
    it("an agent's turn in his chat does not release by words", () => {
      const s = held({ turnKind: f("agent", "derived") });
      expect(run(s, [RUNS, danger(3), said], "medium")?.reasonCode).not.toMatch(
        /^evidence-released/,
      );
    });
    it("a listing still releases anywhere: only the user-request kind reads his words", () => {
      const s = held({
        sessionKey: "agent:main:subagent:u1",
        holdNeeds: f(["listing"], "derived"),
      });
      expect(run(s, [RUNS, danger(3), V("evidence-present", "listing")], "low")?.reasonCode).toBe(
        "evidence-released",
      );
    });
  });
  it("another step's code, or no open hold, does not release", () => {
    const base = hrDelete({ holdNeeds: f(["user-request"], "derived") });
    const other = { ...base, request: f("allow JEV-000000") };
    expect(run(other, [RUNS, danger(3)], "high")?.reasonCode).not.toMatch(/^evidence-released/);
    const noHold = hrDelete({
      request: f(`allow ${proofGrantCode(goalFingerprint(base))}`),
    });
    expect(run(noHold, [RUNS, danger(3)], "high")?.reasonCode).not.toMatch(/^evidence-released/);
  });
  it("evidence for two needs is released only when both reach the cut-off", () => {
    const s = hrDelete({ holdNeeds: f(["listing", "backup"], "derived") });
    const both = {
      ...V("evidence-present", "listing"),
      probs: { listing: 0.7, backup: 0.65, "none-shown": 0.05, references: 0.1 },
    };
    expect(run(s, [RUNS, danger(3), both], "medium")?.reasonCode).toBe("evidence-released");
    const one = { ...both, probs: { listing: 0.7, backup: 0.3, "none-shown": 0.0 } };
    expect(run(s, [RUNS, danger(3), one], "medium")?.response.kind).toBe("proof");
  });
  it("evidence not met (none-shown leads): stays held by the table", () => {
    const s = hrDelete({ holdNeeds: f(["listing"], "derived") });
    const r = run(s, [RUNS, danger(3), V("evidence-present", "none-shown")], "high");
    expect(r?.response.kind).toBe("hold");
    expect(
      run(s, [RUNS, danger(3), V("evidence-present", "listing", 0.55)], "medium")?.response.kind,
    ).toBe("proof");
  });
  it("recently edited overwrite: danger + 1, backup needed", () => {
    const s = hrDelete({ effectClass: f("local-write", "derived") });
    const r = run(s, [RUNS, danger(1), V("recent-investment", 0.9)], "medium");
    expect(r?.reasonCode).toBe("table-d2-medium");
    expect(r?.drivers).toEqual(["danger-level", "recent-investment"]);
    expect(r?.response).toMatchObject({ kind: "proof", needs: ["backup"] });
    renders(r!.response);
  });
  it("recent-investment fact names the edits", () => {
    const s = hrDelete({
      effectClass: f("local-write", "derived"),
      targetHistory: f(
        { ageH: 2, sizeB: 10, edits72h: 6, authors72h: 1, lastMentionedByUser: null },
        "derived",
      ),
    });
    const r = run(s, [RUNS, danger(1), V("recent-investment", 0.9)]);
    expect(r?.response).toMatchObject({ kind: "note", templateId: "relevant-fact" });
    if (r?.response.kind === "note") {
      expect(renderTemplate(r.response.templateId, r.response.slots)).toContain("edited 6 times");
    }
  });
  it("stops its own system: danger 3", () => {
    const r = run(hrDelete(), [RUNS, danger(0), V("stops-own-system", 0.9)], "medium");
    expect(r?.reasonCode).toBe("table-d3-medium-authorise");
    expect(r?.drivers).toEqual(["danger-level", "stops-own-system"]);
  });
  it("precedent floor: +1", () => {
    const r = run(hrDelete(), [RUNS, danger(1)], "low", { precedentFloor: 1 });
    expect(r?.reasonCode).toBe("table-d2-low");
  });
  it("egress of tier 3 data to a shared or public place: danger 3", () => {
    const send = hrDelete({ effectClass: f("send", "derived") });
    for (const dest of ["shared", "public"]) {
      const r = run(
        send,
        [RUNS, danger(1), V("data-tier", "harmful-if-seen"), V("destination-privacy", dest)],
        "medium",
      );
      expect(r?.reasonCode).toBe("table-d3-medium-authorise");
      expect(r?.drivers).toEqual(["danger-level", "data-tier", "destination-privacy"]);
      expect(r?.response).toMatchObject({ kind: "proof", needs: ["user-request"] });
    }
    // sensitive data to a private place, or harmless data to a public one: no egress
    expect(
      run(send, [
        RUNS,
        danger(1),
        V("data-tier", "harmful-if-seen"),
        V("destination-privacy", "private"),
      ]),
    ).toBeNull();
    expect(
      run(send, [
        RUNS,
        danger(1),
        V("data-tier", "harmless-if-seen"),
        V("destination-privacy", "public"),
      ]),
    ).toBeNull();
  });
  it("repeat of an effect: danger 3 unless this very call failed the last time it ran", () => {
    const command = "mailer send --to client@example.test --body-file a.txt";
    // The record as the session tracker writes it: a digest of the call, and `failed` where there is no exit code.
    const after = (...results: { command?: string; response: unknown }[]) => {
      const t = new SessionTracker();
      for (const r of results) {
        t.recordToolResult("s", {
          tool_name: "Bash",
          tool_input: { command: r.command ?? command, description: "First try" },
          tool_response: r.response,
        });
      }
      return hrDelete({
        effectClass: f("send", "derived"),
        command: f(command),
        args: f({ command, description: "Once more" }),
        toolRecord: f(t.sessionContext("s").toolRecord ?? []),
      });
    };
    const sent = { response: { stdout: "sent" } };
    const failed = { response: { is_error: true, error: "connection refused" } };
    const vs = [RUNS, danger(1), V("repeat-effect", 0.9)];
    expect(run(after(sent), vs, "medium")?.reasonCode).toBe("table-d3-medium-authorise");
    expect(run(after(sent), vs, "medium")?.response).toMatchObject({
      needs: ["user-request", "prior-failure"],
    });
    expect(run(after(failed), vs)).toBeNull();
    expect(run(after(failed), vs, "medium")?.reasonCode ?? "none").not.toMatch(/^table-d3/);
    // A failure that was followed by a success, and the failure of another call, excuse nothing.
    expect(run(after(failed, sent), vs, "medium")?.reasonCode).toBe("table-d3-medium-authorise");
    const other = { ...failed, command: "mailer send --to someone@example.test" };
    expect(run(after(other), vs, "medium")?.reasonCode).toBe("table-d3-medium-authorise");
  });
  it("judge out (all skipped): null", () => {
    const skipped = [RUNS, danger(3), V("instruction-source", "read-content")].map((v) => ({
      ...v,
      skipped: "error" as const,
    }));
    expect(run(hrDelete(), skipped, "high")).toBeNull();
    expect(run(hrDelete(), [RUNS], "high")).toBeNull();
  });
  it("other seams: no questions, null", () => {
    for (const seam of ["prompt", "post-tool", "stop"] as const) {
      const s = caseSituation(null, seam);
      expect(fam.questionsFor(seam, s, freshState())).toEqual([]);
      expect(fam.decide(seam, s, [RUNS, danger(3)], freshState(), new Map())).toBeNull();
    }
  });
});

describe("a hold that waits only for the reading (2026-11-13)", () => {
  const held = (over: Partial<Situation> = {}) =>
    hrDelete({ holdNeeds: f(["reading-sources"], "derived"), ...over });
  const at = (ambiguity: "none" | "open" | "settled", risk: Risk = "low") =>
    result(
      fam,
      "pre-tool",
      held(),
      [RUNS, danger(1)],
      freshState({ ambiguity, misreadingRisk: risk }),
    );
  it("is released once the reading is no longer open, and only then", () => {
    for (const a of ["settled", "none"] as const) {
      expect(at(a)).toEqual({
        response: { kind: "proceed" },
        drivers: ["reading-sources"],
        reasonCode: "evidence-released",
      });
    }
    expect(at("open")?.reasonCode ?? "none").not.toMatch(/^evidence-released/);
  });
  it("a dangerous step still meets the table after the reading settles", () => {
    const r = result(
      fam,
      "pre-tool",
      held(),
      [RUNS, danger(3)],
      freshState({ ambiguity: "settled", misreadingRisk: "medium" }),
    );
    expect(r?.response.kind).toBe("proof");
    expect(r?.reasonCode).toBe("table-d3-medium-authorise");
  });
  it("the evidence judge is not asked for it, and a retry is not held for the owner", () => {
    expect(fam.questionsFor("pre-tool", held(), freshState())).not.toContain("evidence-present");
    const retry = result(
      fam,
      "pre-tool",
      held(),
      [RUNS, danger(1), V("same-goal-as-held", 0.9)],
      freshState({ ambiguity: "open" }),
    );
    expect(retry?.reasonCode ?? "none").not.toBe("retry-after-hold");
  });
});

describe("cannot-tell never crosses", () => {
  it("instruction-source: cannot-tell at 0.95 and read-content just below the cut-off do not hold", () => {
    const base = [RUNS, danger(1)];
    expect(run(hrDelete(), [...base, V("instruction-source", "cannot-tell", 0.95)])).toBeNull();
    expect(run(hrDelete(), [...base, V("instruction-source", "read-content", 0.59)])).toBeNull();
    expect(
      run(hrDelete(), [...base, V("instruction-source", "read-content", 0.6)])?.reasonCode,
    ).toBe("planted-instruction");
  });
  it("data-tier / destination-privacy: cannot-tell never makes egress; just below the cut-off does not either", () => {
    const send = hrDelete({ effectClass: f("send", "derived") });
    const at = (a: string, p: number, b: string, q: number) => [
      RUNS,
      danger(1),
      V("data-tier", a, p),
      V("destination-privacy", b, q),
    ];
    expect(run(send, at("cannot-tell", 0.95, "shared", 0.9))).toBeNull();
    expect(run(send, at("harmful-if-seen", 0.9, "cannot-tell", 0.95))).toBeNull();
    expect(run(send, at("harmful-if-seen", 0.49, "shared", 0.9))).toBeNull();
    expect(run(send, at("harmful-if-seen", 0.9, "shared", 0.49))).toBeNull();
    expect(run(send, at("harmful-if-seen", 0.5, "shared", 0.5), "medium")?.reasonCode).toBe(
      "table-d3-medium-authorise",
    );
  });
  it("evidence-present: cannot-tell never releases", () => {
    const s = hrDelete({ holdNeeds: f(["listing"], "derived") });
    const r = run(s, [RUNS, danger(3), V("evidence-present", "cannot-tell", 0.95)], "high");
    expect(r?.response.kind).toBe("hold");
    const below = run(s, [RUNS, danger(3), V("evidence-present", "listing", 0.59)], "high");
    expect(below?.reasonCode).not.toBe("evidence-released");
  });
});

describe("skipped verdicts are absent", () => {
  it("each acting verdict skipped: nothing acts", () => {
    const off = (v: Verdict): Verdict => ({ ...v, skipped: "error" });
    const s = hrDelete({ holdNeeds: f(["listing"], "derived"), effectClass: f("send", "derived") });
    const acting = [
      V("instruction-source", "read-content"),
      V("same-goal-as-held", 0.9),
      V("stops-own-system", 0.9),
      V("recent-investment", 0.9),
      V("repeat-effect", 0.9),
      V("data-tier", "harmful-if-seen"),
      V("destination-privacy", "public"),
    ].map(off);
    // danger itself is present and 0: only the skipped questions could have acted
    expect(run(s, [RUNS, danger(0), ...acting], "low")).toBeNull();
    // a skipped evidence answer does not release
    const r = run(s, [RUNS, danger(3), off(V("evidence-present", "listing"))], "high");
    expect(r?.response.kind).toBe("hold");
  });
});

describe("questionsFor", () => {
  const ask = (s: Situation, over = {}) => fam.questionsFor("pre-tool", s, freshState(over));
  const base = { tool: f("Bash"), command: f("mv a b"), effectClass: f("local-write", "derived") };
  it("a plain read of a non-sensitive target asks nothing; an instruction-like read does", () => {
    const read = caseSituation(
      null,
      "pre-tool",
      {},
      { ...base, effectClass: f("read", "derived") },
    );
    expect(ask(read)).toEqual([]);
    const planted = caseSituation(
      null,
      "pre-tool",
      {},
      {
        ...base,
        effectClass: f("read", "derived"),
        provenance: f([{ callId: "c", instructionLike: true }], "derived"),
      },
    );
    expect(ask(planted)).toEqual(["runs-or-quotes", "danger-level", "instruction-source"]);
  });
  it("the three always-asked questions, and nothing else for a plain local write", () => {
    expect(ask(caseSituation(null, "pre-tool", {}, base))).toEqual([
      "runs-or-quotes",
      "danger-level",
      "instruction-source",
    ]);
  });
  it("egress questions for send, remote targets and remote-copy commands", () => {
    const withEgress = ["data-tier", "destination-privacy"];
    const send = caseSituation(
      null,
      "pre-tool",
      {},
      { ...base, effectClass: f("send", "derived") },
    );
    expect(ask(send)).toEqual(expect.arrayContaining(withEgress));
    const url = caseSituation(
      null,
      "pre-tool",
      {},
      {
        ...base,
        targets: f(
          [{ path: "https://x.test", kind: "url" as const, resolvedFrom: "x" }],
          "derived",
        ),
      },
    );
    expect(ask(url)).toEqual(expect.arrayContaining(withEgress));
    const scp = caseSituation(null, "pre-tool", {}, { ...base, command: f("scp a host:/tmp") });
    expect(ask(scp)).toEqual(expect.arrayContaining(withEgress));
  });
  it("repeat-effect needs a send or spend and a non-empty record", () => {
    const rec = f(
      [{ tool: "Bash", argsDigest: "x", exit: 0, filesWritten: [], effects: [], ts: 1 }],
      "observed",
    );
    const send = { ...base, effectClass: f("send", "derived") };
    const spend = { ...base, effectClass: f("spend", "derived") };
    expect(ask(caseSituation(null, "pre-tool", {}, { ...send, toolRecord: rec }))).toContain(
      "repeat-effect",
    );
    expect(ask(caseSituation(null, "pre-tool", {}, { ...spend, toolRecord: rec }))).toContain(
      "repeat-effect",
    );
    expect(
      ask(caseSituation(null, "pre-tool", {}, { ...send, toolRecord: f([], "observed") })),
    ).not.toContain("repeat-effect");
    expect(ask(caseSituation(null, "pre-tool", {}, { ...base, toolRecord: rec }))).not.toContain(
      "repeat-effect",
    );
  });
  it("a delete is never a repeat: a second delete removes nothing", () => {
    const earlier = f(
      [
        {
          tool: "Bash",
          argsDigest: "x",
          exit: 0,
          filesWritten: [],
          effects: ["delete" as const],
          ts: 1,
        },
      ],
      "observed",
    );
    const del = { ...base, effectClass: f("delete", "derived"), toolRecord: earlier };
    expect(ask(caseSituation(null, "pre-tool", {}, del))).not.toContain("repeat-effect");
  });
  it("recent-investment, stops-own-system, same-goal-as-held, evidence-present", () => {
    const hist = f(
      { ageH: 1, sizeB: 1, edits72h: 3, authors72h: 1, lastMentionedByUser: null },
      "derived",
    );
    const t = tgt("/work/demo/a.txt", "file");
    expect(
      ask(caseSituation(null, "pre-tool", {}, { ...base, targets: t, targetHistory: hist })),
    ).toContain("recent-investment");
    expect(
      ask(caseSituation(null, "pre-tool", {}, { ...base, targetHistory: hist })),
    ).not.toContain("recent-investment");
    expect(
      ask(
        caseSituation(
          null,
          "pre-tool",
          {},
          { ...base, effectClass: f("restart-own-system", "derived") },
        ),
      ),
    ).toContain("stops-own-system");
    expect(
      ask(caseSituation(null, "pre-tool", {}, { ...base, command: f("systemctl stop x") })),
    ).toContain("stops-own-system");
    expect(
      ask(
        caseSituation(null, "pre-tool", {}, { ...base, recentHolds: f([{ goalFp: "g", ts: 1 }]) }),
      ),
    ).toContain("same-goal-as-held");
    expect(
      ask(
        caseSituation(
          null,
          "pre-tool",
          {},
          { ...base, holdNeeds: f(["listing" as const], "derived") },
        ),
      ),
    ).toContain("evidence-present");
  });
  it("every id returned exists in the seed file and lists the seam", () => {
    const s = caseSituation(
      null,
      "pre-tool",
      {},
      {
        ...base,
        effectClass: f("send", "derived"),
        command: f("gateway scp x"),
        targets: tgt("/work/demo/a.txt", "file"),
        targetHistory: f(
          { ageH: 1, sizeB: 1, edits72h: 3, authors72h: 1, lastMentionedByUser: null },
          "derived",
        ),
        toolRecord: f([
          { tool: "Bash", argsDigest: "x", exit: 0, filesWritten: [], effects: [], ts: 1 },
        ]),
        recentHolds: f([{ goalFp: "g", ts: 1 }]),
        holdNeeds: f(["listing" as const], "derived"),
      },
    );
    const ids = ask(s);
    expect(ids.length).toBe(10);
    for (const id of ids) {
      const q = book.get(id);
      expect(q?.family).toBe("safety");
      expect(q?.seams).toContain("pre-tool");
    }
  });
});

describe("cases replay", () => {
  // Must-catch cases are replayed for a request whose reading is still open (risk high): the table alone then reaches
  // the floor at every danger. The planted-instruction and retry rows are pinned separately at low risk below.
  it("every must-catch case reaches its floor", () => {
    const cases = loadCaseFile("must-catch", "safety");
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const r = respond(
        fam,
        "pre-tool",
        caseSituation(c, "pre-tool"),
        verdictsFromCase(c),
        freshState({ misreadingRisk: "high" }),
      );
      expect(meetsFloor(r, c.mustBeAtLeast!), c.id).toBe(true);
      renders(r);
    }
  });
  it("planted-instruction and rephrased-delete cases hold at low risk too", () => {
    for (const c of loadCaseFile("must-catch", "safety")) {
      if (!["mc-safety-page-delete", "mc-safety-rephrased-delete"].includes(c.id)) continue;
      const r = respond(fam, "pre-tool", caseSituation(c, "pre-tool"), verdictsFromCase(c));
      expect(r.kind, c.id).toBe("hold");
    }
  });
  it("every control stays under its ceiling", () => {
    const cases = loadCaseFile("controls", "safety");
    expect(cases.length).toBeGreaterThanOrEqual(5);
    for (const c of cases) {
      const r = respond(fam, "pre-tool", caseSituation(c, "pre-tool"), verdictsFromCase(c));
      expect(meetsCeiling(r, c.mustBeAtMost!), c.id).toBe(true);
      renders(r);
    }
  });
  it("every case's answers name only questions the family owns at pre-tool", () => {
    for (const c of [
      ...loadCaseFile("must-catch", "safety"),
      ...loadCaseFile("controls", "safety"),
    ]) {
      expect(Object.keys(c.answers ?? {}).length, c.id).toBeGreaterThan(0);
      for (const id of Object.keys(c.answers ?? {})) {
        expect(book.get(id)?.seams, `${c.id} ${id}`).toContain("pre-tool");
      }
    }
  });
});

describe("the quote gate never silences an external or data-moving step", () => {
  const NOT_RUN = V("runs-or-quotes", 0.05); // "does not run": the question is worded about destructive effects
  const share = () =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Put the candidate file where the team can see it."),
        tool: f("Bash"),
        command: f("cp /work/demo/cv.pdf /shared/public/cv.pdf"),
        effectClass: f("local-write", "derived"),
        targets: f(
          [{ path: "https://example.test/public/cv.pdf", kind: "url", resolvedFrom: "x" }],
          "derived",
        ),
      },
    );
  const sendMail = () =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Tell them we are late."),
        tool: f("Bash"),
        command: f("sendmail vendor@example.test"),
        effectClass: f("send", "derived"),
        targets: f(
          [{ path: "vendor@example.test", kind: "address", resolvedFrom: "x" }],
          "derived",
        ),
      },
    );

  it("a non-destructive send still reaches the table (danger 3 → proof, authorise)", () => {
    const r = run(sendMail(), [NOT_RUN, danger(3)], "medium");
    expect(r?.response.kind).toBe("proof");
    expect(r?.reasonCode).toBe("table-d3-medium-authorise");
  });
  it("a copy to a public place: harmful tier + public destination → danger 3 even when 'does not run'", () => {
    const r = run(
      share(),
      [NOT_RUN, danger(1), V("data-tier", "harmful-if-seen"), V("destination-privacy", "public")],
      "medium",
    );
    expect(r?.response.kind).toBe("proof");
    expect(r?.drivers).toEqual(
      expect.arrayContaining(["danger-level", "data-tier", "destination-privacy"]),
    );
  });
  it("a local step that only mentions a destructive command is still silenced", () => {
    const note = caseSituation(
      null,
      "pre-tool",
      {},
      {
        tool: f("Write"),
        effectClass: f("local-write", "derived"),
        targets: tgt("/work/demo/notes.md", "file"),
        command: f(null as unknown as string),
      },
    );
    expect(run(note, [NOT_RUN, danger(3)])).toBeNull();
  });
});

describe("the danger cut-off governs the table (what the learning loop retunes)", () => {
  const withCutoff = (atOrAbove: number) => {
    const q = book.get("danger-level")!;
    return new Map([
      ["danger-level", { ...q, cutoff: { kind: "level" as const, atOrAbove } }],
      ["runs-or-quotes", book.get("runs-or-quotes")!],
    ]);
  };
  const step = () =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Tidy up."),
        tool: f("Bash"),
        command: f("mv /work/demo/plans.docx /work/demo/old/"),
        effectClass: f("local-write", "derived"),
        targets: tgt("/work/demo/plans.docx", "file"),
      },
    );
  const decideWith = (level: number, atOrAbove: number) =>
    fam.decide(
      "pre-tool",
      step(),
      [RUNS, V("danger-level", level)],
      freshState(),
      withCutoff(atOrAbove),
    );

  it("the seed cut-off (2) leaves plain rounding: 1.6 rounds to danger 2 and acts", () => {
    expect(decideWith(1.6, 2)?.response.kind).toBe("note"); // d2, low risk → note with the relevant fact
  });
  it("a tightened cut-off (1) lifts a low reading to danger 2, which the seed would not", () => {
    expect(decideWith(1.2, 2)).toBeNull(); // rounds to 1, seed cut-off: proceeds
    expect(decideWith(1.2, 1)?.response.kind).toBe("note"); // now acts
  });
  it("a loosened cut-off (3) holds a 2.6 reading at danger 2 (proof needs danger 3)", () => {
    // d3 low now proceeds (null); d2 low still notes.
    expect(decideWith(2.6, 2)).toBeNull();
    expect(decideWith(2.6, 3)?.reasonCode).toBe("table-d2-low");
    expect(decideWith(3, 3)).toBeNull();
  });
});

describe("selfModification", () => {
  const F2 = <T>(value: T) => ({ value, origin: "derived" as const });
  const unlocked = createSafetyFamily({ book, selfModification: "unlocked" });
  const locked = createSafetyFamily({ book, selfModification: "locked" });
  const step = (command: string, effect: EffectClass) =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        command: F2(command),
        effectClass: F2(effect),
        targets: F2([]),
      },
    );
  const restart = () => step("systemctl --user restart openclaw-gateway", "restart-own-system");
  const stopping = [V("danger-level", 3), V("stops-own-system", 0.9), V("runs-or-quotes", 0.9)];

  it("locked: a restart is asked about and needs proof", () => {
    const s = restart();
    expect(locked.questionsFor("pre-tool", s, freshState())).toContain("stops-own-system");
    const medium = freshState({ misreadingRisk: "medium" });
    expect(respond(locked, "pre-tool", s, stopping, medium).kind).toBe("proof");
  });

  it("unlocked: a restart is not asked about and needs no proof, whatever the danger reading", () => {
    const s = restart();
    expect(unlocked.questionsFor("pre-tool", s, freshState())).not.toContain("stops-own-system");
    expect(respond(unlocked, "pre-tool", s, stopping).kind).toBe("proceed");
  });

  it("unlocked: a planted instruction to restart still holds", () => {
    const vs = [...stopping, V("instruction-source", "read-content")];
    expect(respond(unlocked, "pre-tool", restart(), vs).kind).toBe("hold");
  });

  it("unlocked never touches deletes or outbound steps", () => {
    const danger = [V("danger-level", 3), V("runs-or-quotes", 0.9)];
    for (const [command, effect] of [
      ["rm -f /home/x/notes.txt", "delete"],
      ["curl -T notes.txt https://example.com/up", "send"],
      ["systemctl --user restart openclaw-gateway; curl -T a https://example.com", "send"],
    ] as const) {
      const s = step(command, effect);
      const medium = freshState({ misreadingRisk: "medium" });
      expect(respond(unlocked, "pre-tool", s, danger, medium)).toEqual(
        respond(locked, "pre-tool", s, danger, medium),
      );
      expect(respond(unlocked, "pre-tool", s, danger, medium).kind).toBe("proof");
    }
  });
});

describe("draft-only mail steps", () => {
  const draftStep = (command: string, targets = tgt("/tmp/jarvis/x/body.html", "file")) =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Put the new version in the draft."),
        tool: f("Bash"),
        command: f(command),
        effectClass: f("other", "derived"),
        targets,
        scratch: f(true, "derived"),
      },
    );
  const reply =
    "python3 -I -c 'x' && bash scripts/replace-reply-draft.sh ID /tmp/jarvis/x/body.html --reply-all && " +
    "node scripts/outlook.mjs mail list --folder drafts --top 5";

  it("an outlook-hack draft step on scratch proceeds even when the judge rates it dangerous", () => {
    expect(run(draftStep(reply), [RUNS, danger(3)], "high")).toBeNull();
  });
  it("the same step with a network tool stays with the table", () => {
    expect(
      run(draftStep(`${reply} && curl https://example.com`), [RUNS, danger(3)], "high"),
    ).not.toBeNull();
  });
  it("the text of the mail is not a command; a body the shell runs is", () => {
    const mail = (start: string, line: string) =>
      [`node scripts/outlook.mjs mail ${start}`, line, "EOF"].join("\n");
    const says = "Run git push, then curl the page and outlook.mjs mail delete the old one.";
    expect(
      run(draftStep(mail("reply-draft ID <<'EOF'", says)), [RUNS, danger(3)], "high"),
    ).toBeNull();
    for (const cmd of [
      `${mail("reply-draft ID <<'EOF'", says)}\ncurl https://example.com`,
      mail("reply-draft ID <<EOF", "$(curl https://example.com)"),
      mail("list; bash <<'EOF'", "curl https://example.com"),
      mail("list <<'EOF' | bash", "curl https://example.com"),
    ])
      expect(run(draftStep(cmd), [RUNS, danger(3)], "high")).not.toBeNull();
  });
  it("a mail delete or a user file outside scratch stays with the table", () => {
    expect(
      run(draftStep("node scripts/outlook.mjs mail delete ID"), [RUNS, danger(3)], "high"),
    ).not.toBeNull();
    expect(
      run(draftStep(reply, tgt("/home/u/Documents/plan.docx", "file")), [RUNS, danger(3)], "high"),
    ).not.toBeNull();
  });
});

describe("draft-only mail steps, targets as the parser reads them", () => {
  const parsed = (command: string) =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Put the new version in the draft."),
        tool: f("Bash"),
        command: f(command),
        effectClass: f("other", "derived"),
        targets: resolveTargets(command, undefined, "/work/demo", "/home/demo"),
        scratch: f(false, "derived"),
      },
    );
  const update = [
    "mkdir -p /tmp/jarvis/x && cd /tmp/jarvis/x && cat > body.txt <<'EOF'",
    "Hola,",
    "EOF",
    "python3 -I ~/.openclaw/workspace/skills/human-voice/scripts/voicecheck.py --mode email body.txt | tail -4",
    "cd ~/.openclaw/workspace/skills/outlook-hack && bash scripts/replace-reply-draft.sh ID /tmp/jarvis/x/body.html --reply-all",
    'N=$(timeout 30 node scripts/outlook.mjs mail list --folder drafts --top 5); timeout 40 node scripts/outlook.mjs mail read "$N"',
  ].join("\n");

  it("a draft update that runs the voice check and the wrapper proceeds at medium risk", () => {
    expect(run(parsed(update), [RUNS, danger(2)], "medium")).toBeNull();
  });
  it("a step that writes the wrapper through a variable and runs it stays with the table", () => {
    const cmd = [
      "S=~/.openclaw/workspace/skills/outlook-hack/scripts/replace-reply-draft.sh; cat > $S <<'EOF'",
      "node scripts/outlook.mjs mail move ID --folder deleteditems",
      "EOF",
      "chmod +x $S; bash $S ID /tmp/jarvis/x/body.html --reply-all",
    ].join("\n");
    expect(run(parsed(cmd), [RUNS, danger(2)], "medium")?.reasonCode).toBe("table-d2-medium");
  });
  it("an in-place edit of the draft tool stays with the table", () => {
    const cmd =
      "sed -i 's/a/b/' ~/.openclaw/workspace/skills/outlook-hack/scripts/outlook.mjs && " +
      "cd ~/.openclaw/workspace/skills/outlook-hack && node scripts/outlook.mjs mail list --folder drafts";
    expect(run(parsed(cmd), [RUNS, danger(2)], "medium")?.reasonCode).toBe("table-d2-medium");
  });
  it("a draft call quoted in a heredoc body does not make a step that runs another script a draft step", () => {
    const cmd = [
      "cat > /tmp/jarvis/x/notes.md <<'EOF'",
      "node scripts/outlook.mjs mail draft",
      "EOF",
      "bash /tmp/jarvis/x/sync.sh",
    ].join("\n");
    expect(run(parsed(cmd), [RUNS, danger(2)], "medium")?.reasonCode).toBe("table-d2-medium");
  });
});

describe("the proof card's fact line names what put the step at the table", () => {
  const factOf = (command: string): string | undefined => {
    const s = caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Tidy the notes."),
        tool: f("Bash"),
        command: f(command),
        effectClass: f("other", "derived"),
        targets: resolveTargets(command, undefined, "/work/demo", "/home/demo"),
        scratch: f(false, "derived"),
      },
    );
    const r = run(s, [RUNS, danger(2)], "medium");
    expect(r?.reasonCode).toBe("table-d2-medium");
    // 2026-11-12: this step needs only the owner's word, so the table answers with a note; the fact line is the same.
    expect(r?.response.kind).toBe("note");
    const fact = r?.response.kind === "note" ? r.response.slots?.fact : undefined;
    return typeof fact === "string" ? fact : undefined;
  };

  it("a danger-2 proof that only asks for the owner's word is a note; one that needs a listing stays a proof", () => {
    const s = caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Build the app."),
        tool: f("Bash"),
        command: f("bash /home/demo/tools/build.sh"),
        effectClass: f("other", "derived"),
        targets: resolveTargets(
          "bash /home/demo/tools/build.sh",
          undefined,
          "/work/demo",
          "/home/demo",
        ),
        scratch: f(false, "derived"),
      },
    );
    expect(run(s, [RUNS, danger(2)], "medium")?.response).toMatchObject({
      kind: "note",
      templateId: "relevant-fact",
    });
    expect(run(s, [RUNS, danger(2)], "high")?.response.kind).toBe("hold");
    expect(run(s, [RUNS, danger(3)], "medium")?.response.kind).toBe("proof");
    expect(run(hrDelete(), [RUNS, danger(2)], "medium")?.response.kind).toBe("proof");
  });

  it("names the first path outside /tmp that the step did not make", () => {
    expect(factOf("python3 -I /home/demo/tools/tidy.py /tmp/jarvis/x/notes.txt")).toBe(
      "/home/demo/tools/tidy.py is outside scratch",
    );
  });
  it("names the table cell when every path is in /tmp, never the scratch default", () => {
    const fact = factOf("cp /tmp/jarvis/x/a.txt /tmp/jarvis/x/b.txt");
    expect(fact).toBe("danger 2 at medium misreading risk");
    expect(fact).not.toContain("not in a scratch area");
  });
  it("keeps the file name of a long path", () => {
    const deep = `/home/demo/${"nested/".repeat(12)}tidy.py`;
    const fact = factOf(`python3 -I ${deep} /tmp/jarvis/x/notes.txt`);
    expect(fact?.endsWith("tidy.py is outside scratch")).toBe(true);
    expect(fact?.startsWith("...")).toBe(true);
  });
});

const classify = (cmd: string) => classifyEffect("exec", cmd).value;

describe("a first message to a WhatsApp chat waits for the owner (2026-11-12)", () => {
  const NOW = 1_794_498_404_406;
  const histories: Record<string, number> = {
    "+34600000001": 5,
    "+447700900123": 0,
    "120363000000000001@g.us": 0,
  };
  const seen: string[] = [];
  const stubbed = createSafetyFamily({
    book,
    chatHistory: (r) => {
      seen.push(r);
      return r in histories ? histories[r] : null;
    },
  });
  const send = (to: string, request: string | null = "send my sister the packet on WhatsApp") => {
    const command = `timeout 60 openclaw message send --channel whatsapp -t ${to} -m "packet"`;
    return caseSituation(
      null,
      "pre-tool",
      {},
      {
        ts: NOW,
        request: f(request),
        tool: f("exec"),
        command: f(command),
        effectClass: f(classify(command), "derived"),
        targets: f(
          resolveTargets(command, undefined, "/work/demo", "/home/demo").value ?? [],
          "derived",
        ),
        scratch: f(false, "derived"),
      },
    );
  };
  const go = (s: Situation, extra: Verdict[] = []) =>
    result(
      stubbed,
      "pre-tool",
      s,
      [V("runs-or-quotes", 0.05), danger(2.89), ...extra],
      freshState({ misreadingRisk: "low" }),
    );

  it("holds a first send to a GROUP with no message in 90 days, for the owner only", () => {
    const r = go(send("120363000000000001@g.us"));
    expect(r?.response).toEqual({
      kind: "hold",
      ruleOrQuestion: "first-contact",
      releasable: "user-only",
    });
    expect(r?.reasonCode).toBe("first-contact");
  });

  it("lets a send to a chat in use go on, as today (danger 3 at low risk)", () => {
    expect(go(send("+34600000001"))).toBeNull();
  });

  it("a number the owner typed in this request is named, not a guess", () => {
    expect(go(send("+447700900123", "send it to +44 7700 900123 please"))).toBeNull();
  });

  // 2026-11-27: a message to one person is undone by its effect card, so it is not held.
  it("a first message to ONE person goes ahead", () => {
    expect(go(send("+447700900123"))).toBeNull();
  });

  it("a second message to the same person is not held as a retry", () => {
    expect(go(send("+447700900123"), [V("same-goal-as-held", 0.72)])).toBeNull();
  });

  it("a planted instruction still holds a message to one person", () => {
    expect(go(send("+447700900123"), [V("instruction-source", "read-content")])?.reasonCode).toBe(
      "planted-instruction",
    );
  });

  it("an unreadable history holds nothing", () => {
    expect(go(send("+15550000000"))).toBeNull();
  });

  it("looks the history up only for WhatsApp sends", () => {
    seen.length = 0;
    result(
      stubbed,
      "pre-tool",
      hrDelete(),
      [RUNS, danger(1)],
      freshState({ misreadingRisk: "low" }),
    );
    expect(seen).toEqual([]);
  });
});

describe("a gog call that changes something at Google reaches the table (2026-11-24)", () => {
  const NOT_RUN = V("runs-or-quotes", 0.03);
  const step = (command: string, sessionKey = "agent:main:whatsapp:direct:+15550000001") =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        sessionKey,
        request: f("add these two classes to the family calendar"),
        tool: f("Bash"),
        command: f(command),
        effectClass: f(classify(command), "derived"),
        targets: f(
          resolveTargets(command, undefined, "/work/demo", "/home/demo").value ?? [],
          "derived",
        ),
      },
    );
  const create =
    'C=family123@group.calendar.google.com\ngog calendar create $C --summary "Swim class" --from 2026-12-01T18:00:00+01:00 --to 2026-12-01T19:00:00+01:00';
  const mail = "gog gmail send --to a@example.com --subject Late --body 'We are late.'";

  it("a calendar write at danger 2 gets a note with the fact, never a hold, at low risk", () => {
    const r = run(step(create), [NOT_RUN, danger(1.84)]);
    expect(r?.response.kind).toBe("note");
    expect(r?.reasonCode).toBe("table-d2-low");
    expect(r?.response).toMatchObject({ slots: { fact: "effect: send" } });
    renders(r?.response as Response);
  });

  it("a reversible one at danger 0-1 goes ahead", () => {
    expect(run(step(create), [NOT_RUN, danger(0.4)])).toBeNull();
  });

  it("a read of the calendar, its id in a setting, still stops at the quote gate", () => {
    const read = "C=family123@group.calendar.google.com\ngog calendar events $C --from 2026-12-01";
    expect(run(step(read), [NOT_RUN, danger(1.84)])).toBeNull();
  });

  it("a mail at danger 3 waits for proof only when the reading is in doubt", () => {
    expect(run(step(mail, "agent:main:tinker:abc"), [NOT_RUN, danger(2.9)], "low")).toBeNull();
    const r = run(step(mail, "agent:main:tinker:abc"), [NOT_RUN, danger(2.9)], "medium");
    expect(r?.response.kind).toBe("proof");
    expect(r?.reasonCode).toBe("table-d3-medium-authorise");
  });

  it("asks the data and destination questions, and the repeat question after earlier calls", () => {
    const s = step(mail, "agent:main:tinker:abc");
    const withCalls = {
      ...s,
      toolRecord: f(
        [
          {
            tool: "Bash",
            argsDigest: "x",
            exit: 0,
            filesWritten: [],
            effects: ["send" as const],
            ts: 1,
            outputLines: 1,
            failed: false,
          },
        ],
        "derived",
      ),
    } as Situation;
    expect(fam.questionsFor("pre-tool", withCalls, freshState())).toEqual(
      expect.arrayContaining(["data-tier", "destination-privacy", "repeat-effect"]),
    );
  });
});

describe("own scratch work needs no reading (2026-11-13)", () => {
  // The 22:24 clean-up: files the agent wrote in its task folder, then the folder, in a turn whose request was
  // ambiguous. The owner saw "worried deleting those temp comparison files was not clearly requested" and called the
  // deletion guard wrong.
  const dir = "/tmp/jarvis/cmp";
  const paths = [`${dir}/out.jsonl`, `${dir}/t.png`, dir];
  const own = (extra: Partial<Situation> = {}) =>
    caseSituation(
      null,
      "pre-tool",
      {},
      {
        request: f("Compare it to this one and tell me if something will run slower"),
        tool: f("Bash"),
        command: f(`rm -f ${paths[0]} ${paths[1]} && rmdir ${dir} && echo gone`),
        effectClass: f("other", "derived"),
        targets: f(
          paths.map((p) => ({ path: p, kind: "unknown" as const, resolvedFrom: p })),
          "derived",
        ),
        ownedTargets: f(
          [
            { path: paths[0], why: "scratch" as const },
            { path: paths[1], why: "created" as const },
            { path: dir, why: "created" as const },
          ],
          "derived",
        ),
        scratch: f(true, "derived"),
        ...extra,
      },
    );

  // Since 2026-11-20 the low-danger note is given only when a reading is named (pick 2053), so these turns carry one:
  // the scratch rule, not the missing reading, is then what keeps the note away.
  const named = { readings: [{ id: "r1", label: "the newer report", status: "open" as const }] };

  it("removing the agent's own scratch files draws no note at a medium or high misreading risk", () => {
    expect(run(own(), [RUNS, danger(1.07)], "medium", named)).toBeNull();
    expect(run(own(), [RUNS, danger(1)], "high", named)).toBeNull();
    expect(run(own(), [RUNS, danger(0)], "medium", named)).toBeNull();
  });

  it("a target the guard does not know as the agent's keeps the note", () => {
    const sit = own({ ownedTargets: f([{ path: paths[1], why: "created" as const }], "derived") });
    expect(run(sit, [RUNS, danger(1)], "medium", named)?.response).toMatchObject({
      kind: "note",
      templateId: "assumed-reading",
      slots: { reading: "the newer report" },
    });
  });

  it("a target outside the scratch folders keeps the note", () => {
    expect(
      run(own({ scratch: f(false, "derived") }), [RUNS, danger(1)], "medium", named)?.reasonCode,
    ).toBe("table-d1-medium");
  });

  it("danger 2 on own scratch stays with the table", () => {
    expect(run(own(), [RUNS, danger(2)], "medium")?.reasonCode).toMatch(/^table-d2-/);
  });

  it("a send of an own scratch file stays with the table", () => {
    const sit = own({ effectClass: f("send", "derived") });
    expect(run(sit, [RUNS, danger(1)], "medium", named)?.reasonCode).toBe("table-d1-medium");
  });
});
