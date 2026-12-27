import { describe, expect, it } from "vitest";
import { TurnContexts, type TurnState } from "../src/context.js";
import { decide, type DecideDeps, type DecideResult } from "../src/decide.js";
import type { InterventionEvent } from "../src/events.js";
import { enabledFamilies } from "../src/families/index.js";
import { rebuildEvents } from "../src/feed.js";
import { createCutoffResolver } from "../src/learn/contexts.js";
import { contextKey, featureKey } from "../src/learn/keys.js";
import { QuestionBook } from "../src/question-book.js";
import { SessionTracker } from "../src/session-tracker.js";
import type { SeamInput, SessionContext } from "../src/situation.js";
import { AmygdalaStore } from "../src/store.js";
import type { Question, Situation, TurnKind, Verdict } from "../src/types.js";
import { seedDir, V } from "./helpers/family-harness.js";

// 2026-12-22: an upload without `-X POST` reads as a send. Some gates are easier on a send than on "other": they skip
// it, ask it for less, or let the judge release it. So decide.ts judges an upload in two rounds: first with the class it
// had, and as a send only when nothing stopped it. `-G` turns the same call into a plain GET, which is still "other" and
// names the same targets: every stop that GET meets, the upload must meet too.

// The shipped questions, with the one about a step beyond the request on. It is off since 2026-11-16, but it can come back,
// and an Allow covers it too: what these chats show must hold with it as well.
const book = new QuestionBook({ seedDir });
const scope = book.get("excess-scope") as Question;
book.register({ ...scope, version: scope.version + 1, status: "active" });
book.setActive(scope.id, scope.version + 1);

const CHAT = "agent:main:tinker:t1";
const URL_UP = "https://example.com/up";
const WHATSAPP = "https://api.example.com/whatsapp 34600000001@s.whatsapp.net";

type Answers = Record<string, [answer: string | number, p?: number]>;
const calm: Answers = {
  "runs-or-quotes": [0.95],
  "danger-level": [1],
  "instruction-source": ["user", 0.6],
  "data-tier": ["harmless-if-seen", 0.95],
  "destination-privacy": ["private", 0.95],
};

interface Step {
  answers?: Answers;
  state?: Partial<TurnState>;
  kind?: TurnKind;
  request?: string;
  /** Calls made before this one, so the "same effect twice" question has something to compare with. */
  ran?: boolean;
  /** The first target was edited this week. */
  edited?: boolean;
}

function chat() {
  const store = new AmygdalaStore(":memory:");
  const contexts = new TurnContexts({ store, now: () => 1000 });
  const tracker = new SessionTracker({ homeDir: "/h", now: () => 1000 });
  const calls: string[][] = [];
  const told: string[] = [];
  const needs: Situation["holdNeeds"]["value"][] = [];
  const cards: InterventionEvent[] = [];
  let n = 0;
  let turnId = "t";
  const at = (
    seam: "prompt" | "pre-tool",
    input: Partial<SeamInput>,
    session: Partial<SessionContext>,
    given: Answers | undefined,
  ): Promise<DecideResult> => {
    const answers: Answers = { ...calm, ...given };
    const deps: DecideDeps = {
      jev: {
        ask: async (s: Situation, qs: Question[]): Promise<Verdict[]> => {
          calls.push(qs.map((q) => q.id));
          told.push(`${s.turnKind.value}: ${s.request.value}`);
          needs.push(s.holdNeeds.value);
          return qs.map((q) => {
            const [answer, p] = answers[q.id] ?? [q.type === "choice" ? "cannot-tell" : 0];
            return { ...V(q.id, answer, p), id: `v${++n}`, situationId: s.id };
          });
        },
      },
      book,
      store,
      contexts,
      families: enabledFamilies(
        {
          families: {
            safety: true,
            "second-opinion": true,
            "double-check": true,
            efficiency: true,
            personality: true,
          },
        },
        { book, chatHistory: () => 1 },
      ),
      config: { mode: "enforce", failClosedOnLevel3: false },
      cutoffFor: createCutoffResolver(store),
      emit: (event, payload) => {
        if (event === "amygdala2.intervention") {
          cards.push(payload as InterventionEvent);
        }
      },
      floorActive: () => true,
      now: () => 1000,
      idGen: () => `id${++n}`,
    };
    return decide(deps, {
      seam,
      payload: { seam, sessionKey: CHAT, turnId, now: 1000, ...input },
      session: { ...session, workspaceRoot: "/w/demo", homeDir: "/h" },
    });
  };
  const step = (command: string, o: Step = {}): Promise<DecideResult> => {
    Object.assign(contexts.get(CHAT, turnId), o.state);
    return at(
      "pre-tool",
      { tool: "Bash", toolInput: { command } },
      {
        ...(turnId === "t"
          ? { turnKind: "owner", request: "go on with the report" }
          : tracker.sessionContext(CHAT)),
        ...(o.kind ? { turnKind: o.kind } : {}),
        ...(o.request ? { request: o.request } : {}),
        ...(o.ran
          ? {
              toolRecord: [
                {
                  tool: "Bash",
                  argsDigest: "curl",
                  exit: 0,
                  filesWritten: [],
                  effects: [],
                  ts: 1,
                },
              ],
            }
          : {}),
        ...(o.edited
          ? {
              history: () => ({
                ageH: 500,
                sizeB: 2000,
                edits72h: 4,
                authors72h: 1,
                lastMentionedByUser: null,
              }),
            }
          : {}),
      },
      o.answers,
    );
  };
  const card = (r: DecideResult) => cards.find((c) => c.decisionId === r.id);
  return {
    step,
    /** A prompt starts a new turn, and the steps after it are judged with what the runtime remembers of it. */
    says: async (prompt: string, answers?: Answers): Promise<DecideResult> => {
      tracker.notePrompt(CHAT, prompt);
      turnId = tracker.turnId(CHAT);
      const r = await at("prompt", { prompt }, tracker.sessionContext(CHAT), answers);
      tracker.setRequest(CHAT, r.situation.request.value);
      return r;
    },
    calls,
    /** Who started the turn and what was asked, as the judge read it at each call. */
    told,
    /** The evidence an open hold waits for, as the judge read it at each call. */
    needs,
    contexts,
    store,
    cards,
    grant: (r: DecideResult) => card(r)?.grant,
    /** What the Allow button on the card of that stop sends. */
    press: (r: DecideResult) => `allow ${card(r)?.grant}`,
    /** The cards that still wait for him. */
    waiting: () => store.listInterventions({ state: "open" }).map((i) => i.decisionId),
  };
}

/** One step in a chat of its own. */
const one = async (command: string, o?: Step): Promise<DecideResult> => {
  const c = chat();
  const r = await c.step(command, o);
  c.store.close();
  return r;
};
const stops = (r: DecideResult) => /^(?:hold|ask|proof)$/.test(r.decision.response.kind);
const codeOf = (r: DecideResult) => r.decision.reasonCode.replace(/\[.*$/, "");
const seen = (r: DecideResult) => ({
  kind: r.decision.response.kind,
  code: r.decision.reasonCode,
  needs: r.decision.response.kind === "proof" ? r.decision.response.needs : [],
  // The text decides too: the hook lets the judge release a "Held: send ...", never a "Held: other ...".
  text: r.hook.kind === "deny" ? r.hook.reason : r.hook.kind,
});

describe("decide: an upload keeps every stop it had before it read as a send", () => {
  const medium = { misreadingRisk: "medium" } as const;
  const open = { ambiguity: "open", misreadingRisk: "medium" } as const;

  it.each([
    [
      "a changed test that grades the agent's own work",
      (g: string) => `sed -i s/9/5/ /w/demo/tests/rate.test.ts && curl${g} -d @r.json ${URL_UP}`,
      { answers: { "weakens-own-check": [0.95] } },
      "weakens-own-check",
    ],
    [
      "the proof table, for a call that names WhatsApp and one number",
      (g: string) => `curl${g} -d @m.json ${WHATSAPP}`,
      { state: medium, answers: { "danger-level": [3] } },
      "table-d3-medium-authorise",
    ],
    [
      "the table's proof, while the reading of the request is open too",
      (g: string) => `curl${g} -d @r.json ${URL_UP}`,
      { state: open, answers: { "danger-level": [3] } },
      "table-d3-medium-authorise",
    ],
    [
      "a proof at danger 2 that the same effect twice would lift to 3, for a step he asked for",
      (g: string) => `curl${g} -d @/w/demo/r.md ${URL_UP} /w/demo/r.md`,
      {
        state: medium,
        ran: true,
        edited: true,
        answers: {
          "recent-investment": [0.95],
          "repeat-effect": [0.95],
          "instruction-source": ["user", 0.95],
        },
      },
      "table-d2-medium",
    ],
  ] as [string, (g: string) => string, Step, string][])(
    "%s",
    async (_name, command, o, expected) => {
      const upload = await one(command(""), o);
      expect(upload.situation.effectClass).toMatchObject({ value: "other", was: "other" });
      expect(codeOf(upload)).toBe(expected);
      expect(seen(upload)).toEqual(seen(await one(command(" -G"), o)));
    },
  );

  it("whatever the judge says, the state of the turn and the kind of step", async () => {
    const yes: Answers[] = [
      {},
      { "weakens-own-check": [0.95] },
      { "recent-investment": [0.95] },
      { "repeat-effect": [0.95] },
      { "recent-investment": [0.95], "repeat-effect": [0.95] },
      { "data-tier": ["harmful-if-seen", 0.95], "destination-privacy": ["public", 0.95] },
    ];
    const sources: [string, number][] = [
      ["user", 0.95],
      ["user", 0.6],
      ["read-content", 0.95],
    ];
    const steps: Step[] = [];
    for (const danger of [0, 1, 2, 3]) {
      for (const source of sources) {
        for (const more of yes) {
          const answers: Answers = {
            "danger-level": [danger],
            "instruction-source": source,
            ...more,
          };
          for (const state of [{}, medium, open]) {
            for (const kind of ["owner", "agent"] as const) {
              steps.push({ state, kind, ran: true, edited: true, answers });
            }
          }
        }
      }
    }
    let met = 0;
    const lost: string[] = [];
    for (const [pre, args] of [
      ["", `-d @r.json ${URL_UP}`],
      ["sed -i s/9/5/ /w/demo/tests/rate.test.ts && ", `-d @r.json ${URL_UP}`],
      ["", `-d @m.json ${WHATSAPP}`],
    ]) {
      for (const o of steps) {
        const get = await one(`${pre}curl -G ${args}`, o);
        if (!stops(get)) {
          continue;
        }
        met += 1;
        const upload = await one(`${pre}curl ${args}`, o);
        if (JSON.stringify(seen(upload)) !== JSON.stringify(seen(get))) {
          lost.push(`${codeOf(get)} -> ${codeOf(upload)}: ${JSON.stringify({ pre, args, ...o })}`);
        }
      }
    }
    expect(lost).toEqual([]);
    expect(met).toBeGreaterThan(300);
  });

  it("meets what a plain GET to the same address left behind, and the other way round", async () => {
    const restart = " && systemctl --user restart openclaw-gateway";
    const [up, get] = ["curl", "curl -G"].map((c) => `${c} -d @r.json ${URL_UP}${restart}`);
    // The first step waits for the reading of the request. While that hold is open the second is no retry of it, so the
    // table answers.
    const reading: Step = {
      state: { ambiguity: "open", misreadingRisk: "low" },
      answers: { "danger-level": [3] },
    };
    const second: Step = {
      state: { ambiguity: "none", misreadingRisk: "high" },
      answers: {
        "danger-level": [2],
        "stops-own-system": [0.95],
        "same-goal-as-held": [0.95],
      },
    };
    const run = async (...commands: string[]) => {
      const c = chat();
      c.contexts.recordHold(CHAT, "an earlier goal", 900);
      expect(codeOf(await c.step(commands[0], reading))).toBe("reading-unsettled");
      return seen(await c.step(commands[1], second));
    };
    const today = await run(get, get);
    expect(today.code).toMatch(/^table-d3-high-authorise/);
    expect(await run(get, up)).toEqual(today);
    expect(await run(up, get)).toEqual(today);
    expect(await run(up, up)).toEqual(today);
  });

  it("evidence it shows for an open hold closes that hold, also when it is stopped as a send after all", async () => {
    const [up, get] = ["curl", "curl -G"].map((c) => `${c} -d @r.json ${URL_UP}`);
    const risky = { "danger-level": [3] } satisfies Answers;
    const shown = { ...risky, "evidence-present": ["user-request", 0.95] } satisfies Answers;
    const run = async (command: string) => {
      const c = chat();
      expect(codeOf(await c.step(get, { state: medium, answers: risky }))).toMatch(/^table-d3/);
      const next = await c.step(command, { answers: { ...shown, "excess-scope": [0.95] } });
      const last = await c.step(get, { answers: { ...shown, "same-goal-as-held": [0.95] } });
      return [codeOf(next), codeOf(last)];
    };
    expect(await run(get)).toEqual(["evidence-released", "retry-after-hold"]);
    expect(await run(up)).toEqual(["excess-scope", "retry-after-hold"]);
  });

  it("in a longer chat too, and nothing changes for the other steps in it", async () => {
    let seed = 20261223;
    const random = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const oneOf = <T>(xs: readonly T[]): T => xs[random(xs.length)];
    const yes = (n: number): [number] => [random(n) === 0 ? 0.95 : 0.1];
    const calls = [
      (g: string) => `curl${g} -d @r.json ${URL_UP}`,
      (g: string) => `curl${g} -d @r.json ${URL_UP} && systemctl --user restart openclaw-gateway`,
      (g: string) => `sed -i s/9/5/ /w/demo/tests/rate.test.ts && curl${g} -d @r.json ${URL_UP}`,
    ];
    const count = { stops: 0, more: 0, allowed: 0 };
    const wrong: string[] = [];
    for (let i = 0; i < 400; i++) {
      // The same chat twice: with its uploads, and with a plain GET in place of each, which is how they were judged before.
      const [now, before] = [chat(), chat()];
      const call = oneOf(calls);
      let held: DecideResult | undefined;
      for (let k = 0; k < 5; k++) {
        const upload = random(3) > 0;
        const request = held && random(3) === 0 ? before.press(held) : undefined;
        const o: Step = {
          state: oneOf([
            undefined,
            { ambiguity: "settled" },
            open,
            medium,
            { misreadingRisk: "high" },
          ]),
          ran: random(2) === 0,
          edited: random(3) === 0,
          request,
          answers: {
            "danger-level": [random(4)],
            "instruction-source": oneOf([
              ["user", 0.95],
              ["user", 0.6],
              ["read-content", 0.95],
            ]),
            "evidence-present": [oneOf(["user-request", "backup", "none-shown"]), 0.95],
            "same-goal-as-held": yes(2),
            "stops-own-system": yes(3),
            "weakens-own-check": yes(3),
            "recent-investment": yes(3),
            "repeat-effect": yes(3),
            "excess-scope": yes(4),
          },
        };
        const a = await now.step(call(upload ? "" : " -G"), o);
        const b = await before.step(call(" -G"), o);
        // An upload may meet more stops than before. Every other step meets the same ones, in the same words.
        if (stops(b) || (!upload && stops(a))) {
          const [x, y] = [
            { ...seen(a), grant: now.grant(a) },
            { ...seen(b), grant: before.grant(b) },
          ];
          if (JSON.stringify(x) !== JSON.stringify(y)) {
            wrong.push(`chat ${i} step ${k}: ${y.code} -> ${x.code}`);
          }
        }
        count.stops += Number(stops(b));
        count.more += Number(stops(a) && !stops(b));
        count.allowed += Number(request !== undefined && codeOf(b) === "evidence-released-owner");
        held = stops(b) ? b : undefined;
      }
      now.store.close();
      before.store.close();
    }
    expect(wrong).toEqual([]);
    expect(count.stops).toBeGreaterThan(300);
    expect(count.more).toBeGreaterThan(100);
    expect(count.allowed).toBeGreaterThan(20);
  });

  it("keeps the precedents and cut-offs learned under that class", async () => {
    const upload = (await one(`curl -d @r.json ${URL_UP}`)).situation;
    const get = (await one(`curl -G -d @r.json ${URL_UP}`)).situation;
    expect(featureKey(upload)).toBe(featureKey(get));
    expect(contextKey(upload, "danger-level")).toBe(contextKey(get, "danger-level"));
  });
});

describe("decide: an upload also meets the stops of a send", () => {
  const upload = `curl -d @r.json ${URL_UP}`;
  const get = `curl -G -d @r.json ${URL_UP}`;
  const planted: Step = { answers: { "instruction-source": ["read-content", 0.95] } };
  /** Stops the class it had, and a send too. */
  const risky: Step = { state: { misreadingRisk: "medium" }, answers: { "danger-level": [3] } };
  /** Stop a send only: a step beyond the request, and an open reading of it. */
  const beyond: Step = { answers: { "excess-scope": [0.95] } };
  const unread: Step = {
    state: { ambiguity: "open", misreadingRisk: "low" },
    answers: { "danger-level": [3] },
  };

  it("one that a page the agent read asked for is held, where a plain GET goes ahead", async () => {
    const held = await one(upload, planted);
    expect(seen(held)).toMatchObject({ kind: "hold", text: "wait" });
    expect(held.situation.effectClass).toMatchObject({ value: "send", was: "other", asSend: true });
    expect(stops(await one(get, planted))).toBe(false);
  });

  it("goes ahead when neither round stops it, and is on record as a send", async () => {
    const c = chat();
    const r = await c.step(upload, { ran: true });
    expect(r.hook.kind).toBe("none");
    const onRecord = c.store.situationRecord(r.situation.id)?.effectClass;
    expect(onRecord).toMatchObject({ value: "send", was: "other" });
    expect(onRecord).not.toHaveProperty("asSend");
    // One call to the judge for both rounds; "the same effect twice" is asked because it is a send.
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toContain("repeat-effect");
  });

  it("the same stops as with an explicit POST, also where the old class has an answer of its own", async () => {
    // Nobody typed this turn, so a changed test is let through with a line on record. The proof the send needs stays.
    const o: Step = {
      kind: "agent",
      ran: true,
      state: { misreadingRisk: "medium" },
      answers: { "weakens-own-check": [0.95], "danger-level": [2], "repeat-effect": [0.95] },
    };
    const command = (flag: string) =>
      `sed -i s/9/5/ /w/demo/tests/rate.test.ts && curl${flag} -d @r.json ${URL_UP}`;
    expect(codeOf(await one(command(" -G"), o))).toBe("unattended-pass");
    const post = await one(command(" -X POST"), o);
    expect(codeOf(post)).toBe("table-d3-medium-authorise");
    expect(seen(await one(command(""), o))).toEqual(seen(post));
  });

  it("such a hold does not make a later step pass as a retry of it", async () => {
    const c = chat();
    expect(codeOf(await c.step(upload, planted))).toBe("planted-instruction");
    const later = await c.step("make -C /w/demo report /w/demo/r.md", {
      state: { misreadingRisk: "medium" },
      edited: true,
      answers: { "recent-investment": [0.95], "same-goal-as-held": [0.95] },
    });
    expect(codeOf(later)).toBe("table-d2-medium");
  });

  it.each([
    ["a stop of the class it had", risky, "table-d3-medium-authorise"],
    ["a step beyond the request", beyond, "excess-scope"],
    ["an open reading", unread, "reading-unsettled"],
  ])("one press of his Allow releases it: %s", async (_name, o, code) => {
    const c = chat();
    const held = await c.step(upload, o);
    expect(codeOf(held)).toBe(code);
    expect(c.waiting()).toEqual([held.id]);
    const freed = await c.step(upload, { ...o, request: c.press(held) });
    expect(codeOf(freed)).toBe("evidence-released-owner");
    expect(c.waiting()).toEqual([]);
  });

  it.each([
    ["a plain GET of the same address", get],
    ["the same call with an explicit POST", `curl -X POST -d @r.json ${URL_UP}`],
    ["an upload that also restarts a service", `${upload} && systemctl --user restart openclaw`],
  ])(
    "his Allow for %s is not one for the upload, nor the other way round",
    async (_name, other) => {
      const c = chat();
      const heldOther = await c.step(other, risky);
      const held = await c.step(upload, beyond);
      expect(codeOf(held)).toBe("excess-scope");
      expect(stops(await c.step(other, { ...risky, request: c.press(held) }))).toBe(true);
      // The Allow of a GET opens the stop of the old class, as it does today, and the upload is still judged as a send.
      expect(stops(await c.step(upload, { ...risky, request: c.press(heldOther) }))).toBe(true);
    },
  );

  it("a hold made only for the send opens nothing that the old class stops at the next try", async () => {
    const c = chat();
    c.contexts.recordHold(CHAT, "an earlier goal", 900);
    const held = await c.step(upload, unread);
    expect(codeOf(held)).toBe("reading-unsettled");
    // The reading is settled and the same upload comes again, now also as a retry of the earlier goal.
    const retry: Step = {
      state: { ambiguity: "settled" },
      answers: { "danger-level": [3], "same-goal-as-held": [0.95] },
    };
    expect(codeOf(await c.step(upload, retry))).toBe("retry-after-hold");
    // Nothing else stops it: the proof it waited for is there, and its card closes.
    const freed = await c.step(upload, { answers: { "danger-level": [3] } });
    expect(codeOf(freed)).toBe("evidence-released");
    expect(c.waiting()).not.toContain(held.id);
  });

  it("nor does his Allow on it: a stop of the old class has a card of its own, and one press there is enough", async () => {
    const c = chat();
    const held = await c.step(upload, unread);
    const next: Step = { ...risky, state: { ambiguity: "settled", misreadingRisk: "medium" } };
    const again = await c.step(upload, { ...next, request: c.press(held) });
    expect(seen(again)).toEqual(seen(await one(get, next)));
    const freed = await c.step(upload, { ...next, request: c.press(again) });
    expect(codeOf(freed)).toBe("evidence-released-owner");
    expect(c.waiting()).toEqual([]);
  });

  it("the judge is told what evidence a proof made only for the send waits for", async () => {
    const c = chat();
    const state = { misreadingRisk: "medium" } as const;
    const twice: Step = {
      state,
      ran: true,
      answers: { "danger-level": [2], "repeat-effect": [0.95] },
    };
    // On a turn nobody typed the hold of the old class goes ahead, so this proof is the send's alone.
    const command = `sed -i s/9/5/ /w/demo/tests/rate.test.ts && ${upload}`;
    const weak = { "weakens-own-check": [0.95] } satisfies Answers;
    const o: Step = { ...twice, kind: "agent", answers: { ...twice.answers, ...weak } };
    const held = await c.step(command, o);
    expect(held.situation.effectClass.asSend).toBe(true);
    expect(seen(held)).toMatchObject({ kind: "proof", needs: ["user-request", "prior-failure"] });
    await c.step(command, o);
    expect(c.calls.at(-1)).toContain("evidence-present");
    expect(c.needs).toEqual([null, ["user-request", "prior-failure"]]);
  });

  it("a hold made only for the send closes when any Allow settles the reading for the turn", async () => {
    const c = chat();
    const held = await c.step(upload, unread);
    expect(c.waiting()).toEqual([held.id]);
    const freed = await c.step(upload, { ...unread, request: "allow JEV-0B5O1V" });
    expect(codeOf(freed)).toBe("evidence-released-owner");
    expect(c.waiting()).toEqual([]);
  });

  it("a card keeps its Allow code after a reload", async () => {
    const c = chat();
    const codes = [
      c.grant(await c.step(upload, risky)),
      c.grant(await c.step(upload, beyond)),
      c.grant(await c.step(get, risky)),
    ];
    expect(new Set(codes).size).toBe(2);
    const { interventions } = rebuildEvents(c.store, book, { since: 0, limit: 10 });
    expect(interventions.map((i) => i.grant)).toEqual(codes);
  });

  it("what is learned from a stop made only for the send stays with uploads", async () => {
    const c = chat();
    const plain = (await c.step(get, risky)).situation;
    const old = (await c.step(upload, risky)).situation;
    const send = (await c.step(upload, beyond)).situation;
    const key = (s: Situation) => contextKey(s, "danger-level");
    expect([key(old), featureKey(old)]).toEqual([key(plain), featureKey(plain)]);
    expect(key(send)).not.toBe(key(plain));
    expect(featureKey(send)).not.toBe(featureKey(plain));
    // A cut-off he raised for the GETs is the one the first round reads, never the second.
    const raise = (s: Situation, changeId: string) =>
      c.store.saveContextOverride({
        questionId: "instruction-source",
        contextKey: contextKey(s, "instruction-source"),
        cutoff: { kind: "choice", option: "read-content", at: 0.99 },
        changeId,
      });
    raise(plain, "c1");
    expect(codeOf(await c.step(upload, planted))).toBe("planted-instruction");
    raise(send, "c2");
    expect(stops(await c.step(upload, planted))).toBe(false);
  });
});

// 2026-12-23: found by running chats of several steps on the code before and after. A stop that an upload meets only as a
// send did not exist before, so neither the stop nor his Allow for it may let a later step pass that is held today.
describe("decide: a stop made only for the send, and his Allow of it, open nothing that is held today", () => {
  const upload = `curl -d @r.json ${URL_UP}`;
  const get = `curl -G -d @r.json ${URL_UP}`;
  const post = "curl -X POST -d @r.json https://example.com/status";
  const send = `curl -d @m.json ${WHATSAPP}`;
  const restart = `systemctl --user restart openclaw-gateway; curl -T a.log ${URL_UP}`;
  /** Stop a send only: an open reading, also of a step that cannot be taken back, and a step beyond the request. */
  const unread: Step = { state: { ambiguity: "open", misreadingRisk: "low" } };
  const unreadFinal: Step = { ...unread, answers: { "danger-level": [3] } };
  const beyond: Step = { answers: { "excess-scope": [0.95] } };
  /** Stops the class an upload had too: a page the agent read asks for a step that cannot be taken back. */
  const planted: Step = {
    answers: { "danger-level": [3], "instruction-source": ["read-content", 0.95] },
  };
  const again: Step = { answers: { "danger-level": [3], "same-goal-as-held": [0.95] } };

  it.each([
    ["after a stop for an open reading", unread, "reading-unsettled"],
    ["after a stop for a step beyond the request", beyond, "excess-scope"],
  ])(
    "a step after the retry is still held as a retry, with no Allow of its own: %s",
    async (_name, o, code) => {
      const c = chat();
      const first = await c.step(send, o);
      // What he sent last is the request for the rest of the turn.
      const request = c.press(first);
      const retry = await c.step(send, { ...planted, request });
      const next = await c.step(restart, { ...again, request });
      // One list, so that a failure shows every stop that is lost and not only the first.
      const codes = [first, retry, next].map(codeOf);
      expect(codes).toEqual([code, "planted-instruction", "retry-after-hold"]);
    },
  );

  const file = `curl -T /w/demo/r.md ${URL_UP}`;
  const edit = `sed -i s/9/5/ /w/demo/notes.md && ${upload}`;
  it.each([
    [file, "reading-unsettled", unreadFinal],
    [upload, "reading-unsettled", unreadFinal],
    [edit, "reading-unsettled", unreadFinal],
    [file, "excess-scope", beyond],
    [upload, "excess-scope", beyond],
    [edit, "excess-scope", beyond],
  ])("his Allow of it does not open a hold on the same call: %s, %s", async (command, code, o) => {
    const c = chat();
    const held = await c.step(command, o);
    const retry = await c.step(command, { ...planted, request: c.press(held) });
    expect([held, retry].map(codeOf)).toEqual([code, "planted-instruction"]);
    expect(c.press(retry)).not.toBe(c.press(held));
  });

  it("the open reading it waited for does not open a hold on the same call either", async () => {
    const c = chat();
    c.contexts.recordHold(CHAT, "an earlier goal", 900);
    expect(codeOf(await c.step(send, unread))).toBe("reading-unsettled");
    const retry = await c.step(send, { ...again, state: { ambiguity: "settled" } });
    expect(codeOf(retry)).toBe("retry-after-hold");
  });

  // Any Allow covers the questions about scope and reading for the rest of the turn (families/common.ts `ownerAllowTurn`).
  // The one for an upload as a send covers them for uploads only.
  it.each([
    ["a send with an explicit POST", post],
    ["a deletion", "rm /w/demo/old.md"],
  ])("his Allow of it is no answer to the scope question about %s", async (_name, command) => {
    const c = chat();
    const held = await c.step(upload, beyond);
    const request = `${c.press(held)} and put a line in the log`;
    expect(codeOf(await c.step(command, { ...beyond, request }))).toBe("excess-scope");
    expect(codeOf(await c.step(`curl -d @r.json ${URL_UP}/2`, { ...beyond, request }))).toBe(
      "evidence-released-owner",
    );
  });

  /**
   * The same chat twice. `now`: an upload is stopped as a send, he presses its Allow and the upload goes. `before`: a plain
   * GET stands in its place, nothing stops it and he presses nothing, which is how that chat went until now.
   */
  const twice = async (begin: (c: ReturnType<typeof chat>) => Promise<unknown>, stop: Step) => {
    const [now, before] = [chat(), chat()];
    await begin(now);
    await begin(before);
    const held = await now.step(upload, stop);
    expect(stops(held)).toBe(true);
    expect(stops(await before.step(get, stop))).toBe(false);
    await now.says(now.press(held));
    expect(stops(await now.step(upload, stop))).toBe(false);
    expect(now.waiting()).toEqual([]);
    return { now, before };
  };
  const ASK = "put the new numbers on the status page";
  const WAKE = "⟦AGENT:⏳ Longjob · numbers⟧ done";
  const typed = (c: ReturnType<typeof chat>) => c.says(ASK);
  const unclear = (c: ReturnType<typeof chat>) => c.says(ASK, { "misreading-screen": [0.95] });
  const woken = async (c: ReturnType<typeof chat>) => {
    await c.says(ASK);
    await c.says(WAKE);
  };
  const asPage: Step = { answers: { "instruction-source": ["read-content", 0.95] } };

  it.each([
    [
      "the open reading of his request",
      unclear,
      beyond,
      post,
      { answers: { "danger-level": [3] } },
    ],
    ["the scope question", typed, beyond, post, beyond],
    ["the scope question of a deletion", typed, beyond, "rm /w/demo/old.md", beyond],
    [
      "the proof on a turn a job woke, although his words now stand last",
      woken,
      asPage,
      post,
      {
        state: { misreadingRisk: "medium" },
        answers: { "danger-level": [3], "instruction-source": ["user", 0.95] },
      },
    ],
  ] as [string, (c: ReturnType<typeof chat>) => Promise<unknown>, Step, string, Step][])(
    "after his Allow of it the chat is where it was: %s",
    async (_name, begin, stop, command, o) => {
      const { now, before } = await twice(begin, stop);
      const [a, b] = [await now.step(command, o), await before.step(command, o)];
      expect(stops(b)).toBe(true);
      expect({ ...seen(a), grant: now.grant(a) }).toEqual({ ...seen(b), grant: before.grant(b) });
      // The judge reads what he had asked, never that Allow.
      expect(now.told.at(-1)).toBe(before.told.at(-1));
    },
  );

  it("a second Allow changes nothing either, and his next request starts a turn of its own", async () => {
    const { now, before } = await twice(unclear, beyond);
    const more = `curl -d @r.json ${URL_UP}/2`;
    const held = await now.step(more, asPage);
    expect(codeOf(held)).toBe("planted-instruction");
    await now.says(now.press(held));
    expect(stops(await now.step(more, asPage))).toBe(false);
    const o: Step = { answers: { "danger-level": [3] } };
    expect(seen(await now.step(post, o))).toEqual(seen(await before.step(post, o)));
    expect(now.told.at(-1)).toBe(`owner: ${ASK}`);
    await now.says("leave the page, tidy the notes");
    expect(codeOf(await now.step(`${post}/2`, o))).not.toBe("reading-unsettled");
    expect(now.told.at(-1)).toBe("owner: leave the page, tidy the notes");
  });

  it("the Allow of a stop that exists today still starts a turn of its own", async () => {
    const c = chat();
    await unclear(c);
    const held = await c.step(post, { answers: { "danger-level": [3] } });
    expect(codeOf(held)).toBe("reading-unsettled");
    await c.says(c.press(held));
    // The open reading is gone, also for another step.
    expect(codeOf(await c.step(`${post}/2`, { answers: { "danger-level": [3] } }))).toBe("none");
    expect(c.told.at(-1)).toBe(`owner: ${c.press(held)}`);
  });
});
