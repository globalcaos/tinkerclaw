// node --test scripts/lib/memory-preflight.test.mjs
//
// judgeMemory() decides whether a fan-out may start. Readings below are /proc/meminfo excerpts; the
// first is the state of a 16 GB host on 2026-11-21 when two fan-outs got the gateway OOM-killed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { judgeMemory } from "./memory-preflight.mjs";

const mk = (availMb, swapTotalMb, swapFreeMb) =>
  [
    `MemTotal:       ${16218 * 1024} kB`,
    `MemAvailable:   ${availMb * 1024} kB`,
    `SwapTotal:      ${swapTotalMb * 1024} kB`,
    `SwapFree:       ${swapFreeMb * 1024} kB`,
  ].join("\n");

describe("judgeMemory", () => {
  it("refuses when swap is full and RAM is low (the 2026-11-21 reading)", () => {
    const r = judgeMemory(mk(121, 6143, 0));
    assert.equal(r.ok, false);
    assert.match(r.reason, /121 MB RAM available, swap 100 % used/);
  });
  it("allows a busy host whose swap is full but RAM is free", () => {
    assert.equal(judgeMemory(mk(3127, 6143, 419)).ok, true);
  });
  it("allows low RAM while swap still has room", () => {
    assert.equal(judgeMemory(mk(900, 6143, 4000)).ok, true);
  });
  it("judges a host without swap on RAM alone", () => {
    assert.equal(judgeMemory(mk(500, 0, 0)).ok, false);
    assert.equal(judgeMemory(mk(4000, 0, 0)).ok, true);
  });
  it("never refuses when the reading is unusable", () => {
    assert.equal(judgeMemory("garbage").ok, true);
  });
});
