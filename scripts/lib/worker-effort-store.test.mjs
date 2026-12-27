// node --test scripts/lib/worker-effort-store.test.mjs
//
// The page server's record of each chat's last reported effort (lib/worker-effort-store.mjs): the level rule is
// the page's own (tinker-ui tickets-rail.ts effortOfStreamEvent), and only the newest reading per chat stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { effortReading, noteReading } from "./worker-effort-store.mjs";

test("the effort a run asked for wins over its thinking level", () => {
  assert.deepEqual(
    effortReading({ model: "claude-opus-5-5", effort: "high", thinkLevel: "medium" }),
    {
      level: "high",
      model: "claude-opus-5-5",
    },
  );
});

test("a thinking level counts, and off only when it is pinned", () => {
  assert.deepEqual(effortReading({ model: "gpt-6.3-astra", thinkLevel: "max" }), {
    level: "max",
    model: "gpt-6.3-astra",
  });
  assert.equal(effortReading({ model: "m", thinkLevel: "off" }), null);
  assert.deepEqual(effortReading({ model: "m", thinkLevel: "off", thinkSource: "pin" }), {
    level: "off",
    model: "m",
  });
  assert.equal(effortReading({ model: "m" }), null);
  assert.equal(effortReading(null), null);
});

test("only the newest reading per chat stays, and a change is reported", () => {
  const map = new Map();
  assert.equal(noteReading(map, "a", { level: "high", model: "x" }, 1), true);
  assert.equal(noteReading(map, "a", { level: "high", model: "x" }, 2), false);
  assert.equal(noteReading(map, "a", { level: "max", model: "x" }, 3), true);
  assert.deepEqual(map.get("a"), { level: "max", model: "x", at: 3 });
  assert.equal(map.size, 1);
});
