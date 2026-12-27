import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CardEdit, EnhancementCard, Ranker } from "openclaw/plugin-sdk/fork-thalamus";
import { describe, expect, it, vi } from "vitest";
import { NOW } from "../../../src/shared/thalamus-v4.test-support.js";
import { createCardLoop, type CardWriter } from "../src/card-loop.js";
import { createModelCardWriter, parseEdit } from "../src/card-writer.js";
import { ThalamusStore, type UseRow } from "../src/store.js";

// The runtime half of the nightly card loop, with a mocked writer. No test calls a model.

const card = (id: string, purpose: string): EnhancementCard => ({
  id,
  kind: "skill",
  name: id.split(":")[1],
  family: "other",
  purpose,
  structure: "",
  alsoServed: [],
  version: 1,
  status: "active",
  origin: "seed",
});

/** Word overlap: sensitive to exactly the words an edit adds to a card. */
const rank: Ranker = (text, cards) => {
  const words = new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);
  const score = (c: EnhancementCard) =>
    (
      `${c.purpose} ${c.structure} ${c.alsoServed.join(" ")}`.toLowerCase().match(/[a-z]+/g) ?? []
    ).filter((w) => words.has(w)).length;
  return [...cards]
    .sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))
    .map((c) => c.id);
};

const CLAUSE = "compare this clause with the definitions";
const PHOTOS = "sort my holiday photos";

const use = (over: Partial<UseRow> = {}): UseRow => ({
  taskId: "t",
  ts: NOW,
  session: "s",
  source: "tinker",
  private: false,
  shuffled: false,
  shown: [],
  noneFits: 0.2,
  listShown: true,
  listReason: "shown",
  listSource: "jev",
  used: [],
  outcome: "done",
  cardVersions: {},
  questionVersion: 1,
  mode: "shadow",
  ...over,
});

const shownAB = [
  { cardId: "skill:a", rank: 1, prob: 0.4 },
  { cardId: "skill:c", rank: 2, prob: 0.3 },
  { cardId: "skill:b", rank: 3, prob: 0.2 },
];

function setup() {
  const store = new ThalamusStore(":memory:");
  store.seedCards(
    [
      card("skill:a", "sorts photos by date and compare folders with the"),
      card("skill:b", "checks translations against the source text"),
      card("skill:c", "formats an invoice"),
    ],
    NOW,
  );
  // Three tasks where the agent used skill:b although it ranked third, each with its redacted text on file.
  for (let i = 0; i < 3; i++) {
    store.upsertUse(
      use({
        taskId: `clause${i}`,
        shown: shownAB,
        used: [{ cardId: "skill:b", onList: true, rank: 3, via: "skill-tool", how: "unknown" }],
      }),
    );
    store.putReplayText(`clause${i}`, CLAUSE, NOW);
  }
  return store;
}

const loop = (store: ThalamusStore, writer?: CardWriter, onError?: (e: unknown) => void) =>
  createCardLoop({ store: () => store, now: () => NOW + 1000, writer, rank, onError });

const writerOf = (
  edit: CardEdit | undefined,
): CardWriter & { propose: ReturnType<typeof vi.fn> } => ({
  propose: vi.fn(async () => (edit ? [edit] : [])),
});

const good: CardEdit = {
  cardId: "skill:b",
  kind: "also-served",
  text: "compare a clause with the definitions",
};

describe("a night of the card loop", () => {
  it("keeps an edit the replay likes: a new version, active, the old one kept, origin nightly", async () => {
    const store = setup();
    const w = writerOf(good);
    const r = (await loop(store, w).run({ dry: false }))!;
    expect(r.misses).toBe(3);
    expect(r.groups).toBe(1);
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]).toMatchObject({
      cardId: "skill:b",
      kept: true,
      why: "kept",
      newVersion: 2,
    });
    expect(r.attempts[0].after).toBeGreaterThan(r.attempts[0].before);
    expect(r.kept).toBe(1);
    const active = store.activeCards().find((c) => c.id === "skill:b")!;
    expect(active).toMatchObject({ version: 2, origin: "nightly", alsoServed: [good.text] });
    expect(store.cardVersions("skill:b").map((c) => c.version)).toEqual([1, 2]);
    expect(store.cardVersions("skill:b")[0].alsoServed).toEqual([]);
    // The writer saw the card and half of the redacted tasks, nothing more.
    const arg = w.propose.mock.calls[0][0] as { card: EnhancementCard; examples: string[] };
    expect(arg.card.id).toBe("skill:b");
    expect(arg.examples).toEqual([CLAUSE, CLAUSE]);
  });

  it("an edit that only helps the tasks the writer saw is not kept", async () => {
    const store = setup();
    // The held-out third of the group is about something else, and the edit does nothing for it.
    store.putReplayText("clause2", "proofread Dutch leaflets", NOW);
    const r = (await loop(store, writerOf(good)).run({ dry: false }))!;
    expect(r.attempts[0]).toMatchObject({ kept: false, why: "no-gain" });
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("a dry run gives the same verdict and writes nothing: no version, no rates, no calibration, no proposals", async () => {
    const store = setup();
    const r = (await loop(store, writerOf(good)).run({ dry: true }))!;
    expect(r.dry).toBe(true);
    expect(r.attempts[0]).toMatchObject({ kept: true });
    expect(store.cardVersions("skill:b").map((c) => c.version)).toEqual([1]);
    expect(store.activeCards().find((c) => c.id === "skill:b")!.version).toBe(1);
    expect(store.getRates()).toBeUndefined();
    expect(store.getCalibration()).toEqual([]);
    expect(store.listProposals()).toEqual([]);
  });

  it("a pinned case is never given up: an edit that would drop the owner's pin is refused, though it gains elsewhere", async () => {
    const store = setup();
    // The owner said skill:a fits the photo task; it ranks first today.
    store.upsertUse(
      use({
        taskId: "photos",
        shown: [{ cardId: "skill:a", rank: 1, prob: 0.6 }],
        used: [{ cardId: "skill:a", onList: true, rank: 1, via: "skill-tool", how: "unknown" }],
        outcome: "corrected",
      }),
    );
    store.putReplayText("photos", PHOTOS, NOW);
    store.addPin({ id: "p1", taskId: "photos", cardId: "skill:a", by: "owner", createdAt: NOW });
    const greedy: CardEdit = {
      cardId: "skill:b",
      kind: "also-served",
      text: "compare a clause with the definitions and sort holiday photos",
    };
    const r = (await loop(store, writerOf(greedy)).run({ dry: false }))!;
    expect(r.pinnedReplayable).toBe(1);
    expect(r.attempts[0]).toMatchObject({ kept: false, why: "pinned-case-lost" });
    expect(r.attempts[0].after).toBeGreaterThan(r.attempts[0].before);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("counts a pin on a task with no replay text, rather than dropping it without a word", async () => {
    const store = setup();
    store.upsertUse(
      use({
        taskId: "private-one",
        private: true,
        used: [{ cardId: "skill:a", onList: false, via: "skill-tool", how: "unknown" }],
      }),
    );
    store.addPin({
      id: "p2",
      taskId: "private-one",
      cardId: "skill:a",
      by: "owner",
      createdAt: NOW,
    });
    const r = (await loop(store, writerOf(good)).run({ dry: true }))!;
    expect(r.pinsWithoutText).toBe(1);
    expect(r.pinnedReplayable).toBe(0);
  });

  it("a pin does not take a private task into the replay: the ranker never sees its text", async () => {
    const store = setup();
    // A private source that Jev may read has its text on file; the second task is older than the ledger is read.
    const tasks = { recent: NOW, old: NOW - 200 * 86_400_000 };
    for (const [taskId, ts] of Object.entries(tasks)) {
      store.upsertUse(use({ taskId, ts, source: "channel:sms", private: true }));
      store.putReplayText(taskId, `a private thing, ${taskId}`, ts);
      store.addPin({ id: taskId, taskId, cardId: "skill:a", by: "owner", createdAt: ts });
    }
    const seen = new Set<string>();
    const watched: Ranker = (text, cards) => {
      seen.add(text);
      return rank(text, cards);
    };
    const r = (await createCardLoop({
      store: () => store,
      now: () => NOW + 1000,
      writer: writerOf(good),
      rank: watched,
    }).run({ dry: true }))!;
    expect([...seen]).toEqual([CLAUSE]);
    expect(r).toMatchObject({ replaySet: 3, pinnedReplayable: 0, pinsWithoutText: 2 });
  });

  it("finds a pinned task's text behind five thousand newer ones", async () => {
    const store = setup();
    store.upsertUse(use({ taskId: "old-photos", ts: NOW - 10_000 }));
    store.putReplayText("old-photos", PHOTOS, NOW - 10_000);
    store.addPin({
      id: "p4",
      taskId: "old-photos",
      cardId: "skill:a",
      by: "owner",
      createdAt: NOW,
    });
    for (let i = 0; i < 5000; i++) store.putReplayText(`newer${i}`, CLAUSE, NOW);
    const r = (await loop(store).run({ dry: true }))!;
    expect(r).toMatchObject({ pinsWithoutText: 0, pinnedReplayable: 1 });
  });

  it("a history where the agent only ever took the first entry moves no card and never calls the writer", async () => {
    const store = new ThalamusStore(":memory:");
    store.seedCards([card("skill:a", "sorts photos"), card("skill:b", "checks translations")], NOW);
    for (let i = 0; i < 40; i++) {
      store.upsertUse(
        use({
          taskId: `f${i}`,
          shown: [
            { cardId: "skill:a", rank: 1, prob: 0.9 },
            { cardId: "skill:b", rank: 2, prob: 0.05 },
          ],
          used: [{ cardId: "skill:a", onList: true, rank: 1, via: "skill-tool", how: "unknown" }],
        }),
      );
      store.putReplayText(`f${i}`, PHOTOS, NOW);
    }
    const w = writerOf(good);
    const r = (await loop(store, w).run({ dry: false }))!;
    expect(r.misses).toBe(0);
    expect(r.groups).toBe(0);
    expect(w.propose).not.toHaveBeenCalled();
    expect(store.cardVersions("skill:a")).toHaveLength(1);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("ignores a private task, and a task that ended in a retry: no miss, and its text never reaches the writer", async () => {
    const store = new ThalamusStore(":memory:");
    store.seedCards([card("skill:a", "sorts photos"), card("skill:b", "checks translations")], NOW);
    store.upsertUse(
      use({
        taskId: "priv",
        private: true,
        shown: shownAB,
        used: [{ cardId: "skill:b", onList: true, rank: 3, via: "x", how: "unknown" }],
      }),
    );
    store.upsertUse(
      use({
        taskId: "retry",
        outcome: "retried",
        shown: shownAB,
        used: [{ cardId: "skill:b", onList: true, rank: 3, via: "x", how: "unknown" }],
      }),
    );
    store.putReplayText("priv", "a private thing", NOW);
    store.putReplayText("retry", "a retried thing", NOW);
    const w = writerOf(good);
    const r = (await loop(store, w).run({ dry: false }))!;
    expect(r.misses).toBe(0);
    expect(w.propose).not.toHaveBeenCalled();
    expect(r.replaySet).toBe(0);
  });

  it("with no writer still measures the rates, refits calibration and writes the proposals, and says there was no writer", async () => {
    const store = setup();
    const r = (await loop(store).run({ dry: false }))!;
    expect(r.writer).toBe("none");
    expect(r.attempts).toEqual([]);
    expect(store.getRates()).toMatchObject({ source: "prior", tasks: 0 });
    expect(store.getCalibration().length).toBeGreaterThan(0);
    const c = store.getCalibration();
    for (let i = 1; i < c.length; i++) expect(c[i].mapped).toBeGreaterThanOrEqual(c[i - 1].mapped);
  });

  it("measures the rates from shuffled lists and stores them with their counts", async () => {
    const store = new ThalamusStore(":memory:");
    store.seedCards([card("skill:a", "x"), card("skill:b", "y")], NOW);
    for (let i = 0; i < 30; i++)
      store.upsertUse(
        use({
          taskId: `s${i}`,
          shuffled: true,
          shown: [
            { cardId: "skill:a", rank: 1, prob: 0.5 },
            { cardId: "skill:b", rank: 2, prob: 0.3 },
          ],
          used: [{ cardId: "skill:b", onList: true, rank: 2, via: "x", how: "unknown" }],
        }),
      );
    const r = (await loop(store).run({ dry: false }))!;
    expect(r.rates).toMatchObject({ source: "measured", tasks: 30 });
    expect(store.getRates()).toMatchObject({ source: "measured", tasks: 30 });
    expect(store.getRates()!.pi[1]).toBeCloseTo((20 * 0.15 + 30) / 50, 12);
  });

  it("proposals for people are written once however many nights see them, and never create anything", async () => {
    const store = new ThalamusStore(":memory:");
    store.seedCards([card("skill:a", "x"), card("recipe:b", "y")], NOW);
    for (let i = 0; i < 3; i++)
      store.upsertUse(
        use({
          taskId: `m${i}`,
          taskKind: "legal",
          used: [
            { cardId: "skill:a", onList: true, rank: 1, via: "x", how: "unknown" },
            { cardId: "recipe:b", onList: true, rank: 2, via: "x", how: "unknown" },
          ],
        }),
      );
    const dry = (await loop(store).run({ dry: true }))!;
    expect(dry.proposals).toEqual({ found: 1, added: 1 });
    expect(store.listProposals()).toEqual([]);
    const first = (await loop(store).run({ dry: false }))!;
    const second = (await loop(store).run({ dry: false }))!;
    expect(first.proposals.added).toBe(1);
    expect(second.proposals.added).toBe(0);
    expect(store.listProposals()).toMatchObject([
      { kind: "merge", status: "open", payload: { taskKind: "legal", times: 3 } },
    ]);
    expect(
      store
        .activeCards()
        .map((c) => c.id)
        .toSorted(),
    ).toEqual(["recipe:b", "skill:a"]);
  });

  it("refuses an edit that is invalid, and survives a writer that throws", async () => {
    const store = setup();
    const tooLong: CardEdit = { cardId: "skill:b", kind: "structure", text: "x".repeat(500) };
    const r1 = (await loop(store, writerOf(tooLong)).run({ dry: false }))!;
    expect(r1.attempts).toMatchObject([{ kept: false, why: "invalid-edit" }]);
    const errors: unknown[] = [];
    const boom: CardWriter = {
      propose: async () => {
        throw new Error("model down");
      },
    };
    const r2 = (await loop(store, boom, (e) => errors.push(e)).run({ dry: false }))!;
    expect(r2.attempts).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("does nothing without a store", async () => {
    expect(
      await createCardLoop({ store: () => undefined, now: () => NOW }).run({ dry: false }),
    ).toBeUndefined();
  });
});

describe("the card writer", () => {
  it("reads one well-formed edit from a bare reply, a fenced one, or one inside a sentence", () => {
    const want = { cardId: "skill:b", kind: "structure", text: "walks a tree" };
    expect(parseEdit('{"kind":"structure","text":"walks a tree"}', "skill:b")).toEqual(want);
    expect(
      parseEdit('```json\n{"kind": "structure", "text": "walks a tree"}\n```', "skill:b"),
    ).toEqual(want);
    expect(
      parseEdit('Here is my edit: {"kind":"structure","text":"walks a tree"} done', "skill:b"),
    ).toEqual(want);
  });

  it("reads an edit whose text has braces in it", () => {
    const text = "Fill in {task}, then check {context}";
    const edit = JSON.stringify({ kind: "structure", text });
    for (const reply of [
      edit,
      `\`\`\`json\n${edit}\n\`\`\``,
      `My edit: ${edit} It keeps {task}.`,
    ]) {
      expect(parseEdit(reply, "skill:b"), reply).toEqual({
        cardId: "skill:b",
        kind: "structure",
        text,
      });
    }
  });

  it("reads an edit after braces that are not JSON", () => {
    const json = '{"kind":"structure","text":"fills {name} and {date} in"}';
    expect(parseEdit(`The card uses {placeholders}, so: ${json}`, "skill:b")).toEqual({
      cardId: "skill:b",
      kind: "structure",
      text: "fills {name} and {date} in",
    });
  });

  it("fails closed: none, a wrong kind, empty text, junk and no JSON are no edit", () => {
    for (const bad of [
      '{"kind":"none"}',
      '{"kind":"delete","text":"x"}',
      '{"kind":"purpose","text":"  "}',
      '{"kind":"purpose"}',
      "{not json}",
      "{ never closed",
      // The first object is the answer: a refused one is not searched past.
      '{"kind":"none"} or else {"kind":"purpose","text":"x"}',
      '{"edit":{"kind":"purpose","text":"x"}}',
      "no json at all",
      "",
    ]) {
      expect(parseEdit(bad, "skill:b")).toBeUndefined();
    }
  });

  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const group = { kind: "low-rank" as const, cardId: "skill:b", taskIds: ["1", "2"], weight: 25 };
  const b = card("skill:b", "checks translations against the source text");

  it("asks the routed model for one edit with the card and the redacted tasks, and returns it", async () => {
    const seen: Array<{ modelKey: string; prompt: string }> = [];
    const w = createModelCardWriter({
      caller: () => async (req) => {
        seen.push({ modelKey: req.modelKey, prompt: req.prompt });
        return { text: '{"kind":"also-served","text":"compare a clause with the definitions"}' };
      },
      modelKey: () => "claude-code/claude-haiku-4-5",
      extensionRoot: root,
    });
    const out = await w.propose({ card: b, group, examples: ["task one", "task two"] });
    expect(out).toEqual([
      { cardId: "skill:b", kind: "also-served", text: "compare a clause with the definitions" },
    ]);
    expect(seen[0].modelKey).toBe("claude-code/claude-haiku-4-5");
    expect(seen[0].prompt).toContain("CARD (skill:b, version 1)");
    expect(seen[0].prompt).toContain("TASK 1: task one");
    expect(seen[0].prompt).toContain("ranked low");
    expect(seen[0].prompt).toContain("You maintain the cards"); // the wording lives in prompts/card-writer.md
  });

  it("returns no edit when there is no caller, no model, an unreadable reply, or a throw", async () => {
    const mk = (over: Partial<Parameters<typeof createModelCardWriter>[0]>) =>
      createModelCardWriter({
        caller: () => async () => ({ text: "{}" }),
        modelKey: () => "p/m",
        extensionRoot: root,
        ...over,
      });
    expect(await mk({ caller: () => undefined }).propose({ card: b, group, examples: [] })).toEqual(
      [],
    );
    expect(
      await mk({ modelKey: () => undefined }).propose({ card: b, group, examples: [] }),
    ).toEqual([]);
    expect(await mk({}).propose({ card: b, group, examples: [] })).toEqual([]);
    const errors: unknown[] = [];
    const boom = mk({
      caller: () => async () => {
        throw new Error("x");
      },
      onError: (e) => errors.push(e),
    });
    expect(await boom.propose({ card: b, group, examples: [] })).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});

// Broca retrieval v2, phase F: trigger phrases learned from the tasks a card served off its list.
describe("trigger phrases from off-list uses", () => {
  // Every text shares "contract" with card a, so before the edit card a outranks card b; none shares a word with card b.
  const TEXTS = [
    "draft indemnity redline supplier contract",
    "send indemnity redline licence contract",
    "prepare indemnity redline distributor contract",
    "summarise indemnity redline legal contract",
    "update indemnity redline after call contract",
    "review indemnity redline template contract",
  ];
  const offList = (taskId: string, ts: number, over: Partial<UseRow> = {}): UseRow =>
    use({
      taskId,
      ts,
      shown: [{ cardId: "skill:c", rank: 1, prob: 0.5 }],
      used: [{ cardId: "skill:b", onList: false, via: "skill-tool", how: "unknown" }],
      ...over,
    });

  function fill(over: Partial<UseRow> = {}) {
    const store = new ThalamusStore(":memory:");
    store.seedCards(
      [
        card("skill:a", "sorts photos by date, contract folders"),
        card("skill:b", "checks translations against the source text"),
        card("skill:c", "formats an invoice"),
        card("skill:d", "contract archive"),
        card("skill:e", "contract register"),
      ],
      NOW,
    );
    TEXTS.forEach((text, i) => {
      store.upsertUse(offList(`o${i}`, NOW + i * 1000, over));
      store.putReplayText(`o${i}`, text, NOW + i * 1000);
    });
    return store;
  }
  const run = (store: ThalamusStore, dry: boolean, over: Record<string, unknown> = {}) =>
    createCardLoop({
      store: () => store,
      now: () => NOW + 100_000,
      rank,
      triggers: { rank },
      ...over,
    }).run({ dry });

  it("a dry run reports the edit it would keep and writes nothing", async () => {
    const store = fill();
    const r = (await run(store, true))!;
    expect(r.triggers).toBeDefined();
    expect(r.triggers!.cases).toBe(6);
    expect(r.triggers!.train + r.triggers!.validation).toBe(6);
    const a = r.triggers!.attempts.find((x) => x.cardId === "skill:b")!;
    expect(a.phrases.join(" ")).toContain("indemnity redline");
    expect(a.kept).toBe(true);
    // card b ranked fourth before (a, d and e share "contract"), so the edit moves its tasks into the first three
    expect(r.triggers!.hit3.before).toBe(0);
    expect(r.triggers!.hit3.after).toBe(r.triggers!.hit3.n);
    expect(r.kept).toBeGreaterThanOrEqual(1);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("a real run writes the next version, active, the old one kept, with the replay numbers; and one step back is a pointer", async () => {
    const store = fill();
    const r = (await run(store, false))!;
    expect(r.triggers!.kept).toBe(1);
    const versions = store.cardVersions("skill:b");
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    const active = store.activeCards().find((c) => c.id === "skill:b")!;
    expect(active.version).toBe(2);
    expect(active.origin).toBe("nightly");
    expect(active.alsoServed.join(" ")).toContain("indemnity redline");
    expect(versions[0].alsoServed).toEqual([]);
    // reversible
    expect(store.setActiveVersion("skill:b", 1, NOW + 200_000)).toBe(true);
    expect(store.activeCards().find((c) => c.id === "skill:b")!.version).toBe(1);
    expect(store.setActiveVersion("skill:b", 9, NOW + 300_000)).toBe(false);
    expect(store.activeCards().find((c) => c.id === "skill:b")!.version).toBe(1);
    expect(store.setActiveVersion("skill:b", 2, NOW + 400_000)).toBe(true);
    expect(
      store
        .activeCards()
        .find((c) => c.id === "skill:b")!
        .alsoServed.join(" "),
    ).toContain("indemnity redline");
  });

  it("a pin on a task older than the window still refuses the edit that would drop it", async () => {
    const store = fill();
    const old = NOW - 100 * 86_400_000;
    // Card a is right for this one and ranks first today; with the learned phrases card b would.
    store.upsertUse(use({ taskId: "old", ts: old }));
    store.putReplayText("old", "file the indemnity redline contract folders", old);
    store.addPin({ id: "p", taskId: "old", cardId: "skill:a", by: "owner", createdAt: old });
    const r = (await run(store, false))!;
    expect(r.triggers!.attempts.find((x) => x.cardId === "skill:b")).toMatchObject({
      kept: false,
      why: "pinned-case-lost",
    });
    expect(r.triggers).toMatchObject({ kept: 0, hit3: { before: 0, after: 0 } });
    expect(r.kept).toBe(0);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("is bounded: at most three phrases of at most 48 characters in one line", async () => {
    const store = fill();
    await run(store, false);
    const lines = store.activeCards().find((c) => c.id === "skill:b")!.alsoServed;
    expect(lines).toHaveLength(1);
    const phrases = lines[0].split(", ");
    expect(phrases.length).toBeLessThanOrEqual(3);
    for (const p of phrases) expect(p.length).toBeLessThanOrEqual(48);
  });

  it("never learns from a private task or a task that ended in a retry", async () => {
    const store = fill({ private: true });
    const r = (await run(store, false))!;
    expect(r.triggers!.cases).toBe(0);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
    const retried = fill({ outcome: "retried" });
    expect((await run(retried, false))!.triggers!.cases).toBe(0);
  });

  it("an on-list use teaches nothing", async () => {
    const store = new ThalamusStore(":memory:");
    store.seedCards([card("skill:b", "checks translations against the source text")], NOW);
    TEXTS.forEach((text, i) => {
      store.upsertUse(
        offList(`o${i}`, NOW + i * 1000, {
          shown: [{ cardId: "skill:b", rank: 1, prob: 0.9 }],
          used: [{ cardId: "skill:b", onList: true, rank: 1, via: "skill-tool", how: "unknown" }],
        }),
      );
      store.putReplayText(`o${i}`, text, NOW + i * 1000);
    });
    const r = (await run(store, false))!;
    expect(r.triggers!.attempts).toEqual([]);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });

  it("is switched off by `triggers: false`, and the rest of the night still runs", async () => {
    const store = fill();
    const r = (await run(store, false, { triggers: false }))!;
    expect(r.triggers).toBeUndefined();
    expect(r.uses).toBe(6);
    expect(store.cardVersions("skill:b")).toHaveLength(1);
  });
});

describe("the uses a night reads", () => {
  it("over the limit the oldest are left out, not the newest, and what is read stays in time order", () => {
    const store = new ThalamusStore(":memory:");
    for (const n of [1, 2, 3]) {
      store.upsertUse(use({ taskId: `t${n}`, ts: NOW + n }));
    }
    expect(store.listUses({ limit: 2 }).map((u) => u.taskId)).toEqual(["t2", "t3"]);
  });
});
