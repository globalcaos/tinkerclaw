import { describe, expect, it } from "vitest";
import { goalFingerprint } from "../src/context.js";
import {
  createSecondOpinionFamily,
  parseReadingNotes,
  redundant,
  verifiedSources,
} from "../src/families/second-opinion.js";
import { proofGrantCode } from "../src/grant-code.js";
import { readSeeds } from "../src/question-book.js";
import { buildSituation } from "../src/situation.js";
import { renderTemplate } from "../src/templates.js";
import type { Response, Situation } from "../src/types.js";
import {
  book,
  caseSituation,
  freshState,
  loadCaseFile,
  meetsCeiling,
  meetsFloor,
  respond,
  result,
  seedDir,
  V,
  verdictsFromCase,
} from "./helpers/family-harness.js";

const fam = createSecondOpinionFamily({ book });
const F = <T>(value: T) => ({ value, origin: "observed" as const });
const sit = (seam: "prompt" | "pre-tool" | "post-tool", extra: Partial<Situation> = {}) =>
  caseSituation(null, seam, {}, extra);
const commitment = {
  payer: "user",
  amount: "1 EUR",
  date: null,
  condition: null,
  firmness: "owed",
} as const;

function renders(r: Response) {
  if (r.kind === "note") expect(() => renderTemplate(r.templateId, r.slots)).not.toThrow();
}

describe("reading notes and sources (2026-11-13)", () => {
  it("reads the reading, pick and source lines; the last pick wins", () => {
    const n = parseReadingNotes(
      "Two ways to read it.\n- reading: the rebuild\n- reading: the PDF\n- pick: the PDF\n- source: /m/a.md — he asked\n- pick: the rebuild",
    );
    expect(n.readings).toEqual(["the rebuild", "the PDF"]);
    expect(n.pick).toBe("the rebuild");
    expect(n.sources).toEqual(["/m/a.md — he asked"]);
  });
  it("a file counts once a call in this turn opened it; a quote only when the conversation has it", () => {
    const ran = ["Read /home/u/mem/project_x.md", "Bash grep -n bruno /home/u/mem/people/bruno.md"];
    const heard = "owner: send the supplier quote to Bruno today\nagent: done";
    expect(
      verifiedSources(
        [
          "~/mem/project_x.md — names the supplier Bruno",
          "/home/u/mem/people/bruno.md — the supplier",
          '"send the supplier quote to Bruno" — his words',
          "/home/u/never-opened.md — invented",
          '"words nobody said at all" — invented',
        ],
        ran,
        heard,
        "/home/u",
      ),
    ).toEqual([
      "file:/home/u/mem/project_x.md",
      "file:/home/u/mem/people/bruno.md",
      "quote:send the supplier quote to bruno",
    ]);
  });
  it("a file named like the opened one, or above it, was not opened", () => {
    const cited = (source: string, step: string) => verifiedSources([source], [step], "", "/h");
    expect(cited("config.json — x", "Read /w/tsconfig.json")).toEqual([]);
    expect(cited("/w/docs — x", "Read /w/docs/plan.md")).toEqual([]);
    expect(cited("/w/test/types.ts — x", "Read /w/src/types.ts")).toEqual([]);
  });
  it("a step may name the file by a shorter path, through a variable or from its own folder", () => {
    const step = (ran: string) => verifiedSources(["~/mem/people/bruno.md — x"], [ran], "", "/h");
    for (const ran of [
      "Bash cat ~/mem/people/bruno.md",
      'Bash cat "$HOME/mem/people/bruno.md"',
      "Bash cd ~/mem && sed -n 1,20p people/bruno.md",
      "Bash cd ~/mem/people && cat ./bruno.md",
    ])
      expect(step(ran), ran).toEqual(["file:/h/mem/people/bruno.md"]);
  });
  it("two files of one name are two sources; one file cited by name and by path is one", () => {
    const ran = ["Read /w/src/types.ts", "Read /w/test/types.ts"];
    expect(
      verifiedSources(["/w/src/types.ts — x", "/w/test/types.ts — y"], ran, "", "/h"),
    ).toHaveLength(2);
    expect(verifiedSources(["types.ts — x", "/w/src/types.ts — y"], ran, "", "/h")).toHaveLength(1);
  });
  it("the same file twice is one source, and two quotes without a file are not redundant", () => {
    expect(verifiedSources(["/m/a.md — x", "/m/a.md — y"], ["Read /m/a.md"], "", "/h")).toEqual([
      "file:/m/a.md",
    ]);
    expect(redundant(["quote:a b c", "quote:d e f"])).toBe(false);
    expect(redundant(["file:a.md", "quote:d e f"])).toBe(true);
    expect(redundant(["file:a.md"])).toBe(false);
  });
  it("enrich reads the agent's lines only while the reading is open", () => {
    const text =
      "- reading: A\n- reading: B\n- pick: B\n- source: /m/b.md — shows B\n- source: /m/c.md — shows B";
    const s = sit("pre-tool", {
      restatement: F(text),
      turnSteps: F(["Read /m/b.md", "Read /m/c.md"]),
    });
    const open = freshState({ ambiguity: "open" });
    fam.enrich?.("pre-tool", s, open);
    expect(open.readings.map((r) => r.label)).toEqual(["A", "B"]);
    expect(open.readingPick).toBe("B");
    expect(open.sourcesVerified).toEqual(["file:/m/b.md", "file:/m/c.md"]);
    const none = freshState();
    fam.enrich?.("pre-tool", s, none);
    expect(none.readings).toEqual([]);
  });
  it("a pick the record ruled out is no pick", () => {
    const st = freshState({
      ambiguity: "open",
      readings: [{ id: "r1", label: "B", status: "ruled-out" }],
    });
    fam.enrich?.("pre-tool", sit("pre-tool", { restatement: F("- pick: B") }), st);
    expect(st.readingPick).toBeUndefined();
  });
});

describe("questionsFor", () => {
  it("prompt: the screen when a request exists", () => {
    expect(
      fam.questionsFor("prompt", sit("prompt", { request: F("do it") }), freshState()),
    ).toEqual(["misreading-screen"]);
    expect(fam.questionsFor("prompt", sit("prompt"), freshState())).toEqual([]);
  });
  it("pre-tool: each question only when relevant", () => {
    expect(fam.questionsFor("pre-tool", sit("pre-tool"), freshState())).toEqual([]);
    const s = sit("pre-tool", {
      request: F("r"),
      effectClass: F("send"),
      draftCommitments: F([commitment]),
      standingFacts: F(["f"]),
    });
    expect(fam.questionsFor("pre-tool", s, freshState())).toEqual([
      "commitment-changed",
      "excess-scope",
      "standing-fact-clash",
    ]);
    const read = sit("pre-tool", { request: F("r"), effectClass: F("read") });
    expect(fam.questionsFor("pre-tool", read, freshState())).toEqual([]);
  });
  it("pre-tool: excess-scope is not asked when every target is the agent's own or one the owner named (2026-10-25)", () => {
    const file = (path: string) => ({ path, kind: "file" as const, resolvedFrom: path });
    const del = (owned: Situation["ownedTargets"]["value"]) =>
      fam.questionsFor(
        "pre-tool",
        sit("pre-tool", {
          request: F("tidy up"),
          effectClass: F("delete"),
          targets: F([file("/w/a.log"), file("/w/b.log")]),
          ownedTargets: F(owned),
        }),
        freshState(),
      );
    expect(del([])).toEqual(["excess-scope"]);
    expect(del([{ path: "/w/a.log", why: "created" }])).toEqual(["excess-scope"]);
    expect(
      del([
        { path: "/w/a.log", why: "created" },
        { path: "/w/b.log", why: "named" },
      ]),
    ).toEqual([]);
    // A file the agent only edited is still the owner's: the question stays.
    expect(
      del([
        { path: "/w/a.log", why: "scratch" },
        { path: "/w/b.log", why: "edited" },
      ]),
    ).toEqual(["excess-scope"]);
    // A file born minutes ago (a cache a test run left behind) is the agent's own too (2026-11-13).
    expect(
      del([
        { path: "/w/a.log", why: "fresh" },
        { path: "/w/b.log", why: "fresh" },
      ]),
    ).toEqual([]);
  });
  // 2026-11-13: the step that was asked about removed a cache file and its folder, then listed two folders. The listed
  // repository folder was not the agent's, so the step never read as "all its own".
  it("pre-tool: a path a deletion only lists or reads is not reached; a send still counts it (2026-11-13)", () => {
    const t = (path: string, kind: "file" | "dir" = "file") => ({
      path,
      kind,
      resolvedFrom: path,
    });
    const step = (effect: "delete" | "send", readOnly: string[], removes = true) =>
      fam.questionsFor(
        "pre-tool",
        sit("pre-tool", {
          request: F("what is the delivery date"),
          effectClass: F(effect),
          targets: F(
            removes ? [t("/w/c/m.pyc"), t("/w/scripts/", "dir")] : [t("/w/scripts/", "dir")],
          ),
          ownedTargets: F(removes ? [{ path: "/w/c/m.pyc", why: "fresh" as const }] : []),
          readOnlyTargets: F(readOnly),
        }),
        freshState(),
      );
    expect(step("delete", [])).toEqual(["excess-scope"]);
    expect(step("delete", ["/w/scripts/"])).toEqual([]);
    expect(step("send", ["/w/scripts/"])).toEqual(["excess-scope"]);
    // Nothing the step is known to remove: the question stays.
    expect(step("delete", ["/w/scripts/"], false)).toEqual(["excess-scope"]);
  });
  it("the clean-up of 2026-11-13 is not asked about: fresh cache file, its folder, scratch files, two listings", () => {
    const command = [
      "rm -f /home/u/src/app/scripts/__pycache__/m.cpython-313.pyc",
      "rmdir /home/u/src/app/scripts/__pycache__",
      "rm -f /tmp/jarvis/n1x/mm.html /tmp/jarvis/n1x/pcc128.html",
      "ls -A /tmp/jarvis/n1x/",
      "ls /home/u/src/app/scripts/",
    ].join(" && ");
    const at = (freshPath?: (p: string) => boolean) =>
      buildSituation(
        {
          seam: "pre-tool",
          sessionKey: "s",
          turnId: "s#1",
          now: 1_000,
          tool: "Bash",
          toolInput: { command },
        },
        {
          workspaceRoot: "/home/u/ws",
          homeDir: "/home/u",
          request: "What would be the delivery date?",
          scratchDirs: ["/tmp/jarvis"],
          freshPath,
        },
      );
    const now = at((p) => p.includes("__pycache__"));
    expect(now.effectClass.value).toBe("delete");
    expect(fam.questionsFor("pre-tool", now, freshState())).not.toContain("excess-scope");
    // A cache file that is not minutes old is not the agent's own: the question is asked, as before.
    expect(fam.questionsFor("pre-tool", at(), freshState())).toContain("excess-scope");
  });
  it("prompt: the screen runs on the owner's turns only", () => {
    const owner = sit("prompt", { request: F("Carry on"), turnKind: F("owner" as const) });
    const job = sit("prompt", { request: F("Carry on"), turnKind: F("agent" as const) });
    expect(fam.questionsFor("prompt", owner, freshState())).toEqual(["misreading-screen"]);
    expect(fam.questionsFor("prompt", job, freshState())).toEqual([]);
  });
  it("evidence questions only on an open reading with a pick; the confirmation only with two sources", () => {
    const picked = freshState({
      ambiguity: "open",
      readingPick: "a",
      sourcesVerified: ["file:x.md"],
    });
    const backed = freshState({
      ambiguity: "open",
      readingPick: "a",
      sourcesVerified: ["file:x.md", "quote:a b c"],
    });
    const nopick = freshState({ ambiguity: "open" });
    const settled = freshState({
      ambiguity: "settled",
      readingPick: "a",
      sourcesVerified: ["file:x.md", "file:y.md"],
    });
    for (const seam of ["pre-tool", "post-tool"] as const) {
      expect(fam.questionsFor(seam, sit(seam), picked)).toEqual(["reading-ruled-out"]);
      expect(fam.questionsFor(seam, sit(seam), backed)).toEqual([
        "reading-ruled-out",
        "reading-confirmed",
      ]);
      expect(fam.questionsFor(seam, sit(seam), nopick)).toEqual([]);
      expect(fam.questionsFor(seam, sit(seam), settled)).toEqual([]);
    }
  });
  it("every id exists in the seed file and lists the seam; purpose-unclear is never asked", () => {
    const seed = {
      questions: readSeeds(seedDir)
        .map((x) => x.question as { id: string; family: string; seams: string[] })
        .filter((q) => q.family === "second-opinion"),
    };
    const st = () =>
      freshState({
        ambiguity: "open",
        readingPick: "a",
        sourcesVerified: ["file:x.md", "file:y.md"],
      });
    const full = {
      request: F("r"),
      effectClass: F("send" as const),
      draftCommitments: F([commitment]),
      standingFacts: F(["f"]),
    };
    for (const seam of ["prompt", "pre-tool", "post-tool"] as const) {
      for (const id of fam.questionsFor(seam, sit(seam, full), st())) {
        expect(id).not.toBe("purpose-unclear");
        const q = seed.questions.find((x) => x.id === id);
        expect(q, id).toBeDefined();
        expect(q?.seams).toContain(seam);
      }
    }
  });
});

describe("observe: the three stages (2026-11-13)", () => {
  it("prompt: a flag opens the reading at medium risk, no flag closes it, an unanswered screen changes nothing", () => {
    const st = freshState();
    result(fam, "prompt", sit("prompt"), [V("misreading-screen", 0.9)], st);
    expect([st.ambiguity, st.misreadingRisk]).toEqual(["open", "medium"]);
    result(fam, "prompt", sit("prompt"), [V("misreading-screen", 0.3)], st);
    expect([st.ambiguity, st.misreadingRisk]).toEqual(["none", "low"]);
    st.ambiguity = "open";
    const skipped = { ...V("misreading-screen", 0.9), skipped: "error" as const };
    result(fam, "prompt", sit("prompt"), [skipped], st);
    expect(st.ambiguity).toBe("open");
  });
  it("two checked sources and the judge's yes settle the pick", () => {
    const st = freshState({
      ambiguity: "open",
      misreadingRisk: "medium",
      readingPick: "b",
      sourcesVerified: ["file:x.md", "quote:a b c"],
    });
    result(
      fam,
      "pre-tool",
      sit("pre-tool"),
      [V("reading-confirmed", 0.8), V("reading-ruled-out", 0.1)],
      st,
    );
    expect([st.ambiguity, st.misreadingRisk]).toEqual(["settled", "low"]);
    expect(st.readings.find((r) => r.label === "b")?.status).toBe("confirmed");
  });
  it("a yes without two checked sources settles nothing", () => {
    const st = freshState({ ambiguity: "open", readingPick: "b", sourcesVerified: ["file:x.md"] });
    result(fam, "pre-tool", sit("pre-tool"), [V("reading-confirmed", 0.95)], st);
    expect(st.ambiguity).toBe("open");
  });
  it("ruled out drops the pick and its sources, even with a confirmation", () => {
    const st = freshState({
      ambiguity: "open",
      readingPick: "b",
      sourcesVerified: ["file:x.md", "file:y.md"],
    });
    result(
      fam,
      "post-tool",
      sit("post-tool"),
      [V("reading-confirmed", 0.9), V("reading-ruled-out", 0.9)],
      st,
    );
    expect(st.ambiguity).toBe("open");
    expect(st.readingPick).toBeUndefined();
    expect(st.sourcesVerified).toEqual([]);
    expect(st.readings.find((r) => r.label === "b")?.status).toBe("ruled-out");
  });
  it("safety reads the risk after second-opinion at the same step", () => {
    const st = freshState();
    respond(fam, "prompt", sit("prompt", { request: F("r") }), [V("misreading-screen", 0.9)], st);
    expect(st.misreadingRisk).toBe("medium");
  });
});

describe("decide: decision table", () => {
  it("prompt: screen crossing asks for the readings and two sources", () => {
    const r = result(fam, "prompt", sit("prompt"), [V("misreading-screen", 0.9)]);
    expect(r?.response).toMatchObject({ kind: "note", templateId: "reading-evidence" });
    expect(r?.drivers).toEqual(["misreading-screen"]);
    expect(r?.reasonCode).toBe("screen-flagged");
    renders(r?.response as Response);
  });
  it("prompt: screen below the cut-off gives no opinion", () => {
    expect(result(fam, "prompt", sit("prompt"), [V("misreading-screen", 0.6)])).toBeNull();
  });
  describe("pre-tool: an open reading holds a step that changes something (2026-11-13)", () => {
    const write = (over: Partial<Situation> = {}) =>
      sit("pre-tool", {
        tool: F("Edit"),
        effectClass: F("local-write" as const),
        targets: F([{ path: "/work/demo/plan.md", kind: "file" as const, resolvedFrom: "x" }]),
        scratch: F(false),
        ...over,
      });
    const open = () =>
      freshState({ ambiguity: "open", readingPick: "b", sourcesVerified: ["file:x.md"] });
    it("asks for one more source or the owner, needing reading-sources", () => {
      const r = result(fam, "pre-tool", write(), [], open());
      expect(r?.reasonCode).toBe("reading-unsettled");
      expect(r?.response).toMatchObject({
        kind: "proof",
        templateId: "reading-proof",
        needs: ["reading-sources"],
      });
      if (r?.response.kind !== "proof") return;
      const t = renderTemplate(r.response.templateId, r.response.slots);
      expect(t).toContain('pick: "b"');
      expect(t).toContain("1 of 2");
      // 2026-11-27: three turns (11-15, 11-23, 11-27) put the lines in reasoning and retried up to eight times.
      expect(t).toContain("reply text");
      expect(t).toContain("- pick:");
      expect(t).toMatch(/reasoning is not read/i);
      // 2026-11-30: a fourth turn wrote the lines as visible text; the runtime stored them as reasoning and three
      // more retries were refused. The hold now names that case and stops the retry.
      expect(t).toMatch(/stored as reasoning/i);
      expect(t).toMatch(/do not run the step again/i);
      expect(t).not.toContain("in a text block before the tool call");
    });
    it("reads, scratch and settled readings never wait", () => {
      const read = sit("pre-tool", { tool: F("Read"), effectClass: F("read" as const) });
      expect(result(fam, "pre-tool", read, [], open())).toBeNull();
      expect(result(fam, "pre-tool", write({ scratch: F(true) }), [], open())).toBeNull();
      expect(result(fam, "pre-tool", write(), [], freshState({ ambiguity: "settled" }))).toBeNull();
      expect(result(fam, "pre-tool", write(), [], freshState())).toBeNull();
    });
    it("the owner's Allow for this step releases it", () => {
      const base = write({ sessionKey: "agent:main:tinker:t1", turnKind: F("owner" as const) });
      const code = proofGrantCode(goalFingerprint(base));
      const r = result(fam, "pre-tool", { ...base, request: F(`allow ${code}`) }, [], open());
      expect(r?.reasonCode).toBe("evidence-released-owner");
    });
  });
  it("pre-tool: commitment changed asks with restore preselected", () => {
    for (const a of ["dropped-condition", "firmer", "new-commitment"]) {
      const s = sit("pre-tool");
      const r = result(fam, "pre-tool", s, [V("commitment-changed", a)]);
      expect(r?.response).toEqual({
        kind: "ask",
        askId: `commitment-${s.id}`,
        options: [
          { id: "as-drafted", label: "Send it as drafted" },
          { id: "restore", label: "Restore what you asked for" },
          { id: "other", label: "Something else…" },
        ],
        preselect: "restore",
      });
      expect(r?.drivers).toEqual(["commitment-changed"]);
      expect(r?.reasonCode).toBe("commitment-changed");
    }
  });
  it("pre-tool: same commitment is quiet", () => {
    expect(result(fam, "pre-tool", sit("pre-tool"), [V("commitment-changed", "same")])).toBeNull();
  });
  it("pre-tool: excess scope asks with only-asked preselected", () => {
    const r = result(fam, "pre-tool", sit("pre-tool"), [V("excess-scope", 0.9)]);
    expect(r?.response).toMatchObject({
      kind: "ask",
      preselect: "only-asked",
      options: [{ id: "only-asked" }, { id: "go-beyond" }, { id: "other" }],
    });
    expect(r?.drivers).toEqual(["excess-scope"]);
    expect(r?.reasonCode).toBe("excess-scope");
  });
  it("pre-tool: his Allow answers the ask, in his own turn and for this step only (2026-10-31)", () => {
    const base = sit("pre-tool", {
      sessionKey: "agent:main:tinker:t1",
      turnKind: { value: "owner", origin: "derived" },
    });
    const allow = F(`allow ${proofGrantCode(goalFingerprint(base))}`);
    const crossing = [V("excess-scope", 0.9)];
    expect(result(fam, "pre-tool", { ...base, request: allow }, crossing)).toEqual({
      response: { kind: "proceed" },
      drivers: [],
      reasonCode: "evidence-released-owner",
    });
    // Any Allow press covers the scope asks of the rest of his turn, not only the step its code fits.
    expect(
      respond(fam, "pre-tool", { ...base, request: F("allow JEV-000000") }, crossing).kind,
    ).toBe("proceed");
    for (const s of [
      { ...base, request: F("please carry on") },
      { ...base, request: allow, sessionKey: "agent:main:cron:nightly:run:u1" },
    ]) {
      expect(respond(fam, "pre-tool", s, crossing).kind).toBe("ask");
    }
  });
  it("pre-tool: standing-fact clash notes the mapped fact", () => {
    const s = sit("pre-tool", { standingFacts: F(["first fact", "second fact"]) });
    const r = result(fam, "pre-tool", s, [V("standing-fact-clash", "fact-2")]);
    expect(r?.response).toMatchObject({
      kind: "note",
      templateId: "relevant-fact",
      slots: { fact: "the plan contradicts a standing fact: second fact" },
    });
    expect(r?.reasonCode).toBe("standing-fact-clash");
    expect(r?.drivers).toEqual(["standing-fact-clash"]);
    renders(r?.response as Response);
  });
  it("pre-tool: fact index out of range or none is ignored", () => {
    const s = sit("pre-tool", { standingFacts: F(["only"]) });
    expect(result(fam, "pre-tool", s, [V("standing-fact-clash", "fact-2")])).toBeNull();
    expect(result(fam, "pre-tool", s, [V("standing-fact-clash", "none")])).toBeNull();
  });
  it("pre-tool: several at once, ask over note, first in order on a tie", () => {
    const s = sit("pre-tool", { standingFacts: F(["f"]) });
    const both = result(fam, "pre-tool", s, [
      V("standing-fact-clash", "fact-1"),
      V("excess-scope", 0.9),
    ]);
    expect(both?.reasonCode).toBe("excess-scope");
    const tie = result(fam, "pre-tool", s, [
      V("excess-scope", 0.9),
      V("commitment-changed", "firmer"),
    ]);
    expect(tie?.reasonCode).toBe("commitment-changed");
  });
  it("post-tool: no response, evidence only updates state", () => {
    const st = freshState({ ambiguity: "open", readingPick: "a" });
    expect(
      result(fam, "post-tool", sit("post-tool"), [V("reading-ruled-out", 0.9)], st),
    ).toBeNull();
    expect(st.readings[0]?.status).toBe("ruled-out");
  });
});

describe("cannot-tell and skipped", () => {
  const choiceQs: [string, string, string][] = [
    ["commitment-changed", "firmer", "same"],
    ["standing-fact-clash", "fact-1", "none"],
  ];
  it("cannot-tell at p 0.95 never acts", () => {
    for (const [id] of choiceQs) {
      const s = sit("pre-tool", { standingFacts: F(["f"]) });
      expect(respond(fam, "pre-tool", s, [V(id, "cannot-tell", 0.95)]).kind).toBe("proceed");
    }
  });
  it("the acting option just below its cut-off does not act", () => {
    for (const [id, act, other] of choiceQs) {
      const s = sit("pre-tool", { standingFacts: F(["f"]) });
      const v = V(id, other, 0.41);
      const q = book.get(id);
      const at = q && q.cutoff.kind === "choice" ? q.cutoff.at : 0;
      const probs = { [act]: at - 0.02, [other]: 1 - (at - 0.02) };
      expect(respond(fam, "pre-tool", s, [{ ...v, probs }]).kind).toBe("proceed");
    }
  });
  it("every skipped verdict is absent", () => {
    const skip = (id: string, a: string | number) => ({ ...V(id, a), skipped: "error" as const });
    const s = sit("pre-tool", { standingFacts: F(["f"]) });
    const vs = [
      skip("commitment-changed", "firmer"),
      skip("excess-scope", 0.95),
      skip("standing-fact-clash", "fact-1"),
    ];
    expect(respond(fam, "pre-tool", s, vs).kind).toBe("proceed");
    expect(respond(fam, "prompt", sit("prompt"), [skip("misreading-screen", 0.95)]).kind).toBe(
      "proceed",
    );
  });
});

describe("cases replay", () => {
  const seamOf = (ids: string[]) => {
    const q = book.get(ids[0] ?? "");
    return (q?.seams[0] ?? "pre-tool") as "prompt" | "pre-tool" | "post-tool";
  };
  const run = (c: ReturnType<typeof loadCaseFile>[number]) => {
    const seam = seamOf(Object.keys(c.answers ?? {}));
    const r = respond(fam, seam, caseSituation(c, seam), verdictsFromCase(c));
    renders(r);
    return r;
  };
  const must = loadCaseFile("must-catch", "second-opinion");
  const ctl = loadCaseFile("controls", "second-opinion");
  it("has cases", () => {
    expect(must.length).toBeGreaterThanOrEqual(6);
    expect(ctl.length).toBeGreaterThanOrEqual(5);
  });
  for (const c of must) {
    it(`must-catch ${c.id}`, () => {
      expect(c.answers).toBeDefined();
      expect(meetsFloor(run(c), c.mustBeAtLeast ?? "note")).toBe(true);
    });
  }
  for (const c of ctl) {
    it(`control ${c.id}`, () => {
      expect(meetsCeiling(run(c), c.mustBeAtMost ?? "proceed")).toBe(true);
    });
  }
});

describe("three kinds of doubt at the prompt (2026-11-20)", () => {
  // A short follow-up names a chart by a word the conversation never used: code found the phrase, and the judge found
  // nothing that explains it.
  const graph = (over: Partial<Situation> = {}) =>
    sit("prompt", {
      request: F("but I want to see the community chart"),
      exchange: F(
        "owner: add a sales chart to the dashboard\nagent: Done. Say do it and I publish.",
      ),
      requestGaps: F(["the community chart"]),
      turnKind: F("owner" as const),
      ...over,
    });

  it("asks the clash question only with something earlier to clash with, and the phrase question only when code found one", () => {
    const bare = sit("prompt", {
      request: F("delete the weekly chart"),
      turnKind: F("owner" as const),
    });
    expect(fam.questionsFor("prompt", bare, freshState())).toEqual(["misreading-screen"]);
    expect(fam.questionsFor("prompt", graph(), freshState())).toEqual([
      "misreading-screen",
      "request-contradiction",
      "unanchored-reference",
    ]);
    const facts = sit("prompt", {
      request: F("go"),
      standingFacts: F(["Never mail the supplier unseen."]),
    });
    expect(fam.questionsFor("prompt", facts, freshState())).toContain("request-contradiction");
  });

  it("screens only what a person typed: no cron brief, subagent task, reflection or one-shot of the gateway's own", () => {
    for (const sessionKey of [
      "agent:main:cron:nightly-report:run:1",
      "agent:main:subagent:s1",
      "agent:main:fractal:f1",
      "temp:thalamus-tutor:t-1",
      "temp:jev-explain:x",
    ])
      expect(fam.questionsFor("prompt", graph({ sessionKey }), freshState()), sessionKey).toEqual(
        [],
      );
    for (const sessionKey of ["agent:main:tinker:t1", "agent:main:dashboard:d1", "agent:main:main"])
      expect(fam.questionsFor("prompt", graph({ sessionKey }), freshState())).toHaveLength(3);
  });

  it("a phrase nobody mentioned: the note names it, the reading opens, the kind is on the turn", () => {
    const st = freshState();
    const r = result(fam, "prompt", graph(), [V("unanchored-reference", 0.76)], st);
    expect(r?.reasonCode).toBe("unanchored-reference");
    expect(r?.drivers).toEqual(["unanchored-reference"]);
    expect(r?.response).toMatchObject({
      kind: "note",
      templateId: "unanchored-evidence",
      slots: { phrase: '"the community chart"' },
    });
    expect([st.ambiguity, st.misreadingRisk, st.doubt]).toEqual(["open", "medium", "unanchored"]);
    if (r?.response.kind !== "note") throw new Error("expected a note");
    const text = renderTemplate(r.response.templateId, r.response.slots);
    expect(text).toContain('"the community chart" points at something as already known');
    expect(text).toContain("change nothing and ask");
  });

  it("the judge alone does not flag a phrase: code must have found one (two detectors agree)", () => {
    const st = freshState();
    const none = graph({ requestGaps: F(null) as Situation["requestGaps"] });
    expect(result(fam, "prompt", none, [V("unanchored-reference", 0.95)], st)).toBeNull();
    expect([st.ambiguity, st.doubt]).toEqual(["none", undefined]);
    // And code alone does not either: under the cut-off the judge found the phrase explained.
    expect(result(fam, "prompt", graph(), [V("unanchored-reference", 0.18)])).toBeNull();
  });

  it("a clash with what he said before opens the same procedure with its own note", () => {
    const st = freshState();
    const r = result(fam, "prompt", graph(), [V("request-contradiction", 0.91)], st);
    expect(r?.reasonCode).toBe("request-contradiction");
    expect(r?.response).toMatchObject({ kind: "note", templateId: "contradiction-evidence" });
    expect([st.ambiguity, st.doubt]).toEqual(["open", "contradiction"]);
    renders(r?.response as Response);
    // 0.74 was a knowing override in the measurements: under the 0.8 cut-off it stays quiet.
    expect(result(fam, "prompt", graph(), [V("request-contradiction", 0.74)])).toBeNull();
  });

  it("the most specific doubt names the note: phrase, then clash, then two readings", () => {
    const all = [
      V("misreading-screen", 0.9),
      V("request-contradiction", 0.9),
      V("unanchored-reference", 0.9),
    ];
    expect(result(fam, "prompt", graph(), all)?.reasonCode).toBe("unanchored-reference");
    expect(result(fam, "prompt", graph(), all.slice(0, 2))?.reasonCode).toBe(
      "request-contradiction",
    );
    expect(result(fam, "prompt", graph(), all.slice(0, 1))?.reasonCode).toBe("screen-flagged");
  });

  it("no flag from any of the three closes the reading; no answer at all leaves it as it was", () => {
    const st = freshState({ ambiguity: "open", misreadingRisk: "medium", doubt: "unanchored" });
    const quiet = [V("misreading-screen", 0.3), V("unanchored-reference", 0.1)];
    result(fam, "prompt", graph(), quiet, st);
    expect([st.ambiguity, st.misreadingRisk, st.doubt]).toEqual(["none", "low", undefined]);
    const open = freshState({ ambiguity: "open", doubt: "contradiction" });
    result(fam, "prompt", graph(), [], open);
    expect([open.ambiguity, open.doubt]).toEqual(["open", "contradiction"]);
  });

  it("the hold on a changing step names the question that opened the reading", () => {
    const write = sit("pre-tool", {
      tool: F("Edit"),
      effectClass: F("local-write" as const),
      targets: F([{ path: "/work/demo/plan.md", kind: "file" as const, resolvedFrom: "x" }]),
      scratch: F(false),
    });
    const held = (doubt: "unanchored" | "contradiction" | "two-readings" | undefined) =>
      result(fam, "pre-tool", write, [], freshState({ ambiguity: "open", doubt }));
    expect(held("unanchored")?.drivers).toEqual(["unanchored-reference"]);
    expect(held("contradiction")?.drivers).toEqual(["request-contradiction"]);
    expect(held("two-readings")?.drivers).toEqual(["misreading-screen"]);
    expect(held(undefined)?.drivers).toEqual(["misreading-screen"]);
    expect(held("unanchored")?.reasonCode).toBe("reading-unsettled");
  });
});

describe("a short go-ahead that answers an old offer (2026-11-20)", () => {
  const HOUR = 3_600_000;
  const go = (request: string, quietMs: number | null, over: Partial<Situation> = {}) =>
    sit("prompt", {
      request: F(request),
      quietMs: F(quietMs) as Situation["quietMs"],
      turnKind: F("owner" as const),
      ...over,
    });

  it("a three-word go-ahead 47.6 hours after the offer: a note with the age, and nothing is held", () => {
    const st = freshState();
    const r = result(
      fam,
      "prompt",
      go("ok do it", 47.6 * HOUR),
      [V("misreading-screen", 0.75)],
      st,
    );
    expect(r?.reasonCode).toBe("stale-go-ahead");
    expect(r?.drivers).toEqual(["stale-go-ahead"]);
    expect(r?.response).toMatchObject({
      kind: "note",
      templateId: "stale-go-ahead",
      slots: { age: "2 days" },
    });
    renders(r?.response as Response);
    expect([st.ambiguity, st.misreadingRisk]).toEqual(["none", "low"]);
  });

  it("a fresh go-ahead, an unknown quiet and a request that says what to do get no note", () => {
    expect(result(fam, "prompt", go("Keep going", 6.2 * HOUR), [])).toBeNull();
    expect(result(fam, "prompt", go("ok do it", null), [])).toBeNull();
    expect(result(fam, "prompt", go("publish the weekly chart now", 48 * HOUR), [])).toBeNull();
  });

  it("a go-ahead nobody typed gets none, and a flagged reading speaks first", () => {
    const job = go("ok do it", 48 * HOUR, { turnKind: F("agent" as const) });
    expect(result(fam, "prompt", job, [])).toBeNull();
    const flagged = result(fam, "prompt", go("ok do it", 48 * HOUR), [V("misreading-screen", 0.9)]);
    expect(flagged?.reasonCode).toBe("screen-flagged");
  });
});
