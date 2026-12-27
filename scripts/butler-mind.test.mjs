import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFacts, codeScript, scriptFromChoice } from "./butler-mind.mjs";

const since = 1000;
const cards = {
  cards: [
    { id: "c-old", title: "old", createdAt: 10, steps: [{ state: "done", changedAt: 20 }] },
    {
      id: "c-done",
      title: "finished one",
      createdAt: 10,
      steps: [{ state: "done", changedAt: 2000 }],
    },
    {
      id: "c-new",
      title: "new one",
      createdAt: 3000,
      steps: [{ state: "going", changedAt: 3000 }],
    },
    { id: "c-gone", title: "dismissed", createdAt: 3000, dismissedAt: 4000, steps: [] },
  ],
};
const pending = {
  items: [
    { id: "n-1", state: "open", at: 500, title: "q" },
    { id: "n-2", state: "answered", at: 9999 },
  ],
};

test("facts: finished, new and a waiting question; dismissed cards and answered items left out", () => {
  const f = buildFacts(cards, pending, since);
  assert.deepEqual(
    f.map((x) => x.kind),
    ["finished", "new", "waiting"],
  );
  assert.equal(f.find((x) => x.kind === "waiting").target.id, "n-1");
  assert.equal(f.find((x) => x.kind === "new").target.id, "c-new");
  assert.ok(!JSON.stringify(f).includes("c-gone"));
});

test("code script: a point from the floor for each of the first two facts, never the ladder", () => {
  const s = codeScript(buildFacts(cards, pending, since));
  assert.deepEqual(
    s.steps.map((x) => x.act),
    ["point", "point"],
  );
  assert.equal(codeScript([]), null);
});

test("model choice: facts by number only; unknown acts, facts or repeats are refused", () => {
  const f = buildFacts(cards, pending, since);
  const ok = scriptFromChoice(
    { steps: [{ act: "think" }, { act: "ladder", fact: 3 }, { act: "point", fact: "1" }] },
    f,
  );
  assert.equal(ok.source, "qwen");
  assert.deepEqual(ok.steps[1].target, { kind: "pending", id: "n-1" });
  assert.equal(ok.steps[1].act, "point"); // a model's ladder becomes a point from the floor
  assert.equal(scriptFromChoice({ steps: [{ act: "dance", fact: 1 }] }, f), null);
  assert.equal(scriptFromChoice({ steps: [{ act: "ladder", fact: 9 }] }, f), null);
  assert.equal(
    scriptFromChoice(
      {
        steps: [
          { act: "ladder", fact: 1 },
          { act: "point", fact: 1 },
        ],
      },
      f,
    ),
    null,
  );
  assert.equal(scriptFromChoice({ steps: [{ act: "read" }] }, f), null);
});
