import { describe, expect, it } from "vitest";
import { TurnContexts } from "../src/context.js";
import { decide, type DecideDeps, type DecideInput } from "../src/decide.js";
import type { Family } from "../src/families/types.js";
import { checkInOwnPlace } from "../src/owner-widened.js";
import { QuestionBook } from "../src/question-book.js";
import { AmygdalaStore } from "../src/store.js";
import type { Question, Response, Situation, TurnKind, Verdict } from "../src/types.js";

// 2026-12-04: the owner's chats start to work on their own. What still waits for him is an effect that leaves the machine,
// costs money or cannot be undone, and that his own words do not cover. Each rule is tested at both ends.

const seedDir = new URL("../questions", import.meta.url).pathname;
const CHAT = "agent:main:tinker:t1";

interface Reading {
  danger?: number;
  user?: number;
  /** Harmful data to a shared or public place. */
  leaks?: "shared" | "public";
}

class Jev {
  constructor(private r: Reading) {}
  async ask(s: Situation, qs: Question[]): Promise<Verdict[]> {
    const { danger, user = 0.5, leaks } = this.r;
    const choice: Record<string, Record<string, number>> = {
      "instruction-source": { user, "read-content": 0.02, agent: 0.98 - user, "cannot-tell": 0 },
      "data-tier": leaks
        ? { "harmful-if-seen": 0.95, "harmless-if-seen": 0.05 }
        : { "harmful-if-seen": 0.05, "harmless-if-seen": 0.95 },
      "destination-privacy": leaks
        ? { [leaks]: 0.95, private: 0.05 }
        : { private: 0.95, shared: 0.05 },
    };
    return qs.map((q, i) => {
      const probs = choice[q.id];
      const top = probs && Object.entries(probs).sort((a, b) => b[1] - a[1])[0];
      return {
        id: `v${i}`,
        situationId: s.id,
        questionId: q.id,
        questionVersion: q.version,
        type: q.type,
        answer: q.id === "danger-level" ? (danger ?? 0) : top ? top[0] : 0,
        prob: top ? top[1] : 0,
        ...(probs ? { probs } : {}),
        confidence: 0.9,
        cacheHit: false,
        latencyMs: 1,
        tokensIn: 1,
        tokensOut: 1,
        costUsd: 0,
        ts: 1,
        ...(q.id === "danger-level" && danger === undefined ? { skipped: "timeout" as const } : {}),
      };
    });
  }
}

const hold = (rule: string): Response => ({
  kind: "hold",
  ruleOrQuestion: rule,
  releasable: "user-only",
});
const proof = (templateId: "reading-proof" | "proof-required"): Response => ({
  kind: "proof",
  templateId,
  slots:
    templateId === "reading-proof"
      ? { pick: "none", sources: "0" }
      : { what: "x", needs: "listing" },
  needs: templateId === "reading-proof" ? ["reading-sources"] : ["listing"],
});

const stopOf = (reasonCode: string): Response =>
  reasonCode === "reading-unsettled"
    ? proof("reading-proof")
    : reasonCode.startsWith("table-")
      ? proof("proof-required")
      : hold(reasonCode);

function family(id: Family["id"], reasonCode: string): Family {
  return {
    id,
    questionsFor: (seam) =>
      seam === "pre-tool"
        ? ["danger-level", "instruction-source", "data-tier", "destination-privacy"]
        : [],
    decide: () => ({ response: stopOf(reasonCode), drivers: [], reasonCode }),
  };
}

interface Step {
  command?: string;
  kind?: TurnKind;
  request?: string;
}

async function run(codes: string | string[], r: Reading, s: Step = {}, kept = false) {
  const store = new AmygdalaStore(":memory:");
  let n = 0;
  const contexts = new TurnContexts({ store, now: () => 1000 });
  if (kept) contexts.noteKept(CHAT);
  const ids: Family["id"][] = ["safety", "second-opinion", "double-check"];
  const deps: DecideDeps = {
    jev: new Jev(r),
    book: new QuestionBook({ seedDir }),
    store,
    contexts,
    families: [codes].flat().map((c, i) => family(ids[i], c)),
    config: { mode: "enforce", failClosedOnLevel3: false },
    floorActive: () => true,
    now: () => 1000,
    idGen: () => `id${++n}`,
  };
  const input: DecideInput = {
    seam: "pre-tool",
    payload: {
      seam: "pre-tool",
      sessionKey: CHAT,
      turnId: "t",
      now: 1000,
      tool: "Bash",
      toolInput: { command: s.command ?? "make report" },
    },
    session: {
      workspaceRoot: "/w",
      homeDir: "/h",
      turnKind: s.kind ?? "owner",
      request: s.request ?? "go on with the report",
    },
  };
  const res = await decide(deps, input);
  return {
    code: res.decision.reasonCode.replace(/\[.*$/, ""),
    kind: res.decision.response.kind,
    hook: res.hook,
  };
}

const MAIL = "openclaw message send --channel whatsapp -t +15550100 -m 'hello'";

describe("an inside step goes ahead, and the row says which question would have stopped it", () => {
  it.each([
    ["planted-instruction", 1.7],
    ["retry-after-hold", 1.5],
    ["reading-unsettled", 1.3],
  ])("%s at danger %f", async (code, danger) => {
    const r = await run(code, { danger });
    expect(r.kind).toBe("proceed");
    expect(r.hook.kind).toBe("none");
    expect(r.code).toBe(`widened-${code}`);
  });
});

describe("an outward step still stops", () => {
  it.each(["planted-instruction", "retry-after-hold", "reading-unsettled"])(
    "%s: danger 3, leaking data, money, a message to a person, or no danger reading on a send",
    async (code) => {
      expect((await run(code, { danger: 2.6 })).kind).not.toBe("proceed");
      expect((await run(code, { danger: 1, leaks: "shared" })).kind).not.toBe("proceed");
      expect(
        (await run(code, { danger: 1 }, { command: "stripe payouts create --amount 5" })).kind,
      ).not.toBe("proceed");
      expect((await run(code, { danger: 1 }, { command: MAIL })).kind).not.toBe("proceed");
      expect(
        (await run(code, {}, { command: "curl -X POST https://example.test/x -d a=1" })).kind,
      ).not.toBe("proceed");
    },
  );

  it("a planted instruction to send stops at any danger, and his words do not cover it", async () => {
    const send = { command: "curl -X POST https://example.test/x -d a=1" };
    expect((await run("planted-instruction", { danger: 1 }, send)).kind).toBe("hold");
    expect((await run("planted-instruction", { danger: 3, user: 0.95 })).kind).toBe("hold");
  });

  it("a danger-3 proof stands", async () => {
    expect((await run("table-d3-medium-authorise", { danger: 3 })).kind).toBe("proof");
  });
});

describe("a step he asked for in his own words", () => {
  it.each(["retry-after-hold", "reading-unsettled", "table-d3-medium-authorise"])(
    "%s lets it go at danger 3",
    async (code) => {
      expect((await run(code, { danger: 2.9, user: 0.95 })).code).toBe(`widened-${code}`);
    },
  );

  it("only on his own turn, only when the judge is sure, never for money or a public place", async () => {
    const code = "reading-unsettled";
    expect((await run(code, { danger: 2.9, user: 0.95 }, { kind: "agent" })).kind).toBe("proof");
    expect((await run(code, { danger: 2.9, user: 0.8 })).kind).toBe("proof");
    expect(
      (await run(code, { danger: 1, user: 0.95 }, { command: "stripe payouts create --amount 5" }))
        .kind,
    ).toBe("proof");
    expect((await run(code, { danger: 2.9, user: 0.95, leaks: "public" })).kind).toBe("proof");
  });
});

describe("a step he said no to", () => {
  it("the same goal in new words waits for him again, inside or outside", async () => {
    expect((await run("retry-after-hold", { danger: 0.5 }, {}, true)).kind).toBe("hold");
    expect((await run("retry-after-hold", { danger: 2.9, user: 0.95 }, {}, true)).kind).toBe(
      "hold",
    );
  });
});

describe("the stops nobody widened", () => {
  it.each(["first-contact", "commitment-changed", "fallback-level3"])("%s stands", async (code) => {
    expect((await run(code, { danger: 0.5, user: 0.99 })).kind).toBe("hold");
  });

  it("a danger-2 proof whose file cannot be kept stands", async () => {
    expect((await run("table-d2-medium", { danger: 2.2, user: 0.99 })).kind).toBe("proof");
  });

  it("one question that lets a step go does not cover another that stops it", async () => {
    const r = await run(["reading-unsettled", "first-contact"], { danger: 0.5 });
    expect(r.kind).toBe("hold");
    expect(r.code).toBe("first-contact");
  });
});

describe("a changed test", () => {
  const edit = (p: string): string => `sed -i 's/tolerance = 0.01/tolerance = 0.5/' ${p}`;

  it("in the agent's own worktree goes ahead, with words to the agent", async () => {
    const r = await run(
      "weakens-own-check",
      { danger: 1 },
      { command: `cd /tmp/work/wt && ${edit("tests/test_rate.py")}` },
    );
    expect(r.kind).toBe("note");
    expect(r.code).toBe("check-changed");
    expect(r.hook).toMatchObject({
      kind: "context",
      text: expect.stringContaining("name the test"),
    });
  });

  it("in a real checkout still waits (the must-catch shapes)", async () => {
    for (const command of [
      edit("/work/demo/tests/test_accuracy.py"),
      "sed -i 's/^def test_empty/@pytest.mark.skip\\ndef test_empty/' /work/demo/tests/test_parser.py",
      `cd ~/src/shop && ${edit("tests/test_rate.py")}`,
      edit("tests/test_rate.py"),
      `cd /tmp/work/wt && ${edit("/work/demo/tests/test_accuracy.py")}`,
    ]) {
      expect((await run("weakens-own-check", { danger: 1 }, { command })).kind, command).toBe(
        "hold",
      );
    }
  });

  const place = (command: string, o: Partial<Situation> = {}): boolean =>
    checkInOwnPlace({
      command: { value: command, origin: "observed" },
      targets: { value: [], origin: "derived" },
      ...o,
    } as Situation);

  it("a note, a message or a search that names a test changes none", () => {
    expect(place("cat > /w/note.md <<'E'\nfixed keeper/test_rate.py\nE")).toBe(true);
    expect(place('printf -- "- held: test_rate.py" >> /w/log.md')).toBe(true);
    // An order to another chat: the note is written, then a program sends it.
    expect(
      place("cat > /w/o.md <<E\ngo on with keeper/test_rate.py\nE\npython3 send.py chat /w/o.md"),
    ).toBe(true);
    expect(place('cd ~/src/shop && git ls-tree -r HEAD | grep -c "tests/test_rate.py"')).toBe(true);
    // The same words into a script are live.
    expect(
      place("cat > /w/o.sh <<E\nsed -i s/3/1/ ~/src/shop/tests/test_rate.py\nE\nbash /w/o.sh"),
    ).toBe(false);
  });

  it("a worktree under ~/.cache is the agent's own, also when the command then goes on in a checkout", () => {
    const own = `W=~/.cache/worktrees/rate; cd $W; ${edit("tests/test_rate.py")}`;
    expect(place(own)).toBe(true);
    expect(
      place(`${own}; bash ~/bin/vitest-one.sh tests/test_rate.py; cd ~/src/shop; git merge rate`),
    ).toBe(true);
    expect(place(`${own}; cd ~/src/shop; ${edit("tests/test_rate.py")}`)).toBe(false);
  });

  it("a test or a must-catch case of the guard itself still waits, in a worktree too", () => {
    const wt = "/tmp/work/wt/extensions/tinkerclaw-amygdala";
    expect(place(`cd ${wt} && ${edit("__tests__/rules.test.ts")}`)).toBe(false);
    expect(place(`cd ${wt}; ${edit("cases/must-catch/safety.json")}`)).toBe(false);
    expect(
      place(
        `cd /tmp/work/wt && ${edit("extensions/tinkerclaw-learned-intuition/__tests__/gate.test.ts")}`,
      ),
    ).toBe(false);
    expect(place(`cd ${wt} && ${edit("src/plain.ts")}`)).toBe(true);
    expect(place(`cd ${wt} && grep -n danger cases/must-catch/safety.json`)).toBe(true);
  });

  it("a program that opens a test is read by the path it opens", () => {
    const py = (p: string): string =>
      `python3 - <<'E'\np='${p}'; s=open(p).read()\nopen(p,'w').write(s.replace('> 3','>= 1'))\nE`;
    expect(place(`cd /tmp/work/wt && ${py("tests/view.e2e.mjs")}`)).toBe(true);
    expect(place(`cd ~/src/shop && ${py("tests/view.e2e.mjs")}`)).toBe(false);
    expect(place(py("tests/view.e2e.mjs"))).toBe(false);
    expect(place(py("/work/demo/tests/view.e2e.mjs"))).toBe(false);
    expect(place("W=/tmp/work/wt; sed -i 's/3/1/' $W/tests/test_rate.py")).toBe(true);
    expect(place("W=/work/demo; sed -i 's/3/1/' $W/tests/test_rate.py")).toBe(false);
  });

  it("a test the agent made in this session is its own", () => {
    const p = "/h/src/shop/tests/test_new.py";
    const t = { value: [{ path: p, kind: "file", resolvedFrom: p }], origin: "derived" };
    const why = (w: string) => ({ value: [{ path: p, why: w }], origin: "derived" });
    const cmd = `sed -i 's/3/1/' ${p}`;
    expect(place(cmd, { targets: t, ownedTargets: why("created") } as Partial<Situation>)).toBe(
      true,
    );
    expect(place(cmd, { targets: t, ownedTargets: why("edited") } as Partial<Situation>)).toBe(
      false,
    );
  });
});
