import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, siteSymbol } from "./auth-routing-model-choices.mjs";
// Tests for the declared-pin rule of the model-choice rank check. Dependency-free; run with:
//   node --test scripts/bible/auth-routing-model-choices.test.mjs
//
// WHY THIS EXISTS: on 2026-12-21 the owner kept Opus 5.5 as the default with Opus 5.6 ranked first.
// The check had no way to say "on purpose", so on 2026-12-26 a worker moved 46 sites to 5.6 to turn it
// green. A site may now stay behind only through a pin in auth-routing-model-pins.json, and these
// tests hold the three ways a pin must still go red.

const best = {
  opus: { id: "claude-opus-5-6", rank: 1 },
  sonnet: { id: "claude-sonnet-5-6", rank: 6 },
};
const site = "extensions/x/kit.md:model.name";
const choice = (id, over = {}) => ({
  site,
  label: "extensions/x/kit.md:23 (model.name)",
  id,
  line: "opus",
  ...over,
});
const pin = (over = {}) => ({
  site,
  model: "claude-opus-5-5",
  decidedBy: "owner",
  decidedOn: "2026-12-21",
  ticket: "mxxv7247",
  reason: "5.5 stays the house default",
  review: "2027-01-31",
  ...over,
});
const today = "2026-12-26";

test("red: an undeclared site behind the rank table", () => {
  const { problems, pinned } = evaluate([choice("claude-opus-5-5")], best, [], today);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no pin declares extensions\/x\/kit\.md:model\.name/);
  assert.deepEqual(pinned, []);
});

test("red: a pin on another site does not cover this one", () => {
  const { problems } = evaluate(
    [choice("claude-opus-5-5")],
    best,
    [pin({ site: "other.ts:X" })],
    today,
  );
  assert.ok(problems.some((p) => /no pin declares extensions\/x\/kit\.md:model\.name/.test(p)));
  assert.ok(problems.some((p) => /pin other\.ts:X: the site names no Claude model now/.test(p)));
});

test("red: a declared site whose value differs from its pin", () => {
  for (const id of ["claude-opus-5-0", "claude-opus-5-6"]) {
    const { problems, pinned } = evaluate([choice(id)], best, [pin()], today);
    assert.equal(problems.length, 1, id);
    assert.match(problems[0], new RegExp(`names ${id}, but its pin says claude-opus-5-5`), id);
    assert.deepEqual(pinned, [], id);
  }
});

test("red: an expired review date", () => {
  const { problems, pinned } = evaluate(
    [choice("claude-opus-5-5")],
    best,
    [pin({ review: "2026-12-25" })],
    today,
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /its pin \(owner, 2026-12-21, mxxv7247\) expired on 2026-12-25/);
  assert.deepEqual(pinned, []);
});

test("green: a declared, matching, unexpired site, through its review day", () => {
  for (const review of ["2027-01-31", today]) {
    const { problems, pinned } = evaluate(
      [choice("claude-opus-5-5")],
      best,
      [pin({ review })],
      today,
    );
    assert.deepEqual(problems, [], review);
    assert.equal(pinned.length, 1, review);
    assert.match(pinned[0], /claude-opus-5-5 pinned \(owner, 2026-12-21, mxxv7247\)/);
  }
});

test("green: a site on the best-ranked model needs no pin", () => {
  assert.deepEqual(evaluate([choice("claude-opus-5-6")], best, [], today), {
    problems: [],
    pinned: [],
  });
});

test("red: a pin missing a field, or one site shared by two lines", () => {
  const { reason, ...noReason } = pin();
  assert.ok(reason);
  const missing = evaluate([choice("claude-opus-5-5")], best, [noReason], today).problems;
  assert.ok(missing.some((p) => /missing reason/.test(p)));
  assert.ok(
    !missing.some((p) => /no pin declares/.test(p)),
    "the broken pin is named once, not twice",
  );
  const two = [
    choice("claude-opus-5-5"),
    choice("claude-opus-5-5", { label: "extensions/x/kit.md:40 (model.name)" }),
  ];
  assert.ok(
    evaluate(two, best, [pin()], today).problems.some((p) => /2 lines share this site/.test(p)),
  );
});

test("site symbols: keys with their blocks, or the heading of a prose line", () => {
  const ts = [
    "export const DEFAULT_PREFRONTAL_CONFIG: PrefrontalConfig = {",
    '  model: "claude-code/claude-opus-5-5",',
    "  effortRouting: {",
    '    minimal: ["claude-code/claude-haiku-5-5"],',
    "    // a comment",
    '    maximum: ["claude-code/claude-opus-5-5"],',
    "  },",
    "};",
    'const FALLBACK_MODEL = "claude-code/claude-sonnet-5-5";',
  ];
  assert.equal(siteSymbol(ts, 1), "DEFAULT_PREFRONTAL_CONFIG.model");
  assert.equal(siteSymbol(ts, 5), "DEFAULT_PREFRONTAL_CONFIG.effortRouting.maximum");
  assert.equal(siteSymbol(ts, 8), "FALLBACK_MODEL");
  const json = [
    "{",
    '  "payload": {',
    '    "thinking": "high",',
    '    "fallbacks": ["claude-code/claude-opus-5-5"]',
    "  }",
    "}",
  ];
  assert.equal(siteSymbol(json, 3), "payload.fallbacks");
  const kit = [
    "---",
    "model:",
    '  provider: "anthropic"',
    '  name: "claude-opus-5-5"',
    "---",
    "# Kit",
    "Uses claude-opus-5-5.",
  ];
  assert.equal(siteSymbol(kit, 3, true), "model.name");
  assert.equal(siteSymbol(kit, 6, true), "§ Kit");
  const prose = [
    "## Orchestration",
    "text",
    "### Model × effort heuristic",
    "",
    "Run claude-opus-5-5 here: yes.",
  ];
  assert.equal(siteSymbol(prose, 4, true), "§ Model × effort heuristic");
});
