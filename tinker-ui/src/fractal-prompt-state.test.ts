import { describe, expect, it } from "vitest";
import {
  FRACTAL_REFIRE_MAX_AGE_MS,
  fractalAnchorFor,
  fractalRestartLabel,
  fractalStateLineHtml,
  parseFractalPromptStates,
  shouldRefireLost,
} from "./fractal-prompt-state.js";

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const clock = (ms: number) => `T${ms}`;

describe("parseFractalPromptStates", () => {
  it("keeps the four states and drops anything malformed", () => {
    const m = parseFractalPromptStates({
      states: {
        a: { state: "own", restart: { resentAt: 5, junk: "x" } },
        b: {
          state: "covered",
          parentRunId: "p",
          via: "steered",
          sessionKey: "agent:main:tinker:x",
        },
        c: { state: "waiting", since: 9 },
        d: { state: "gate-skip", reasons: ["short", 3] },
        e: { state: "covered" },
        f: { state: "mystery" },
        g: "nope",
      },
    });
    expect([...m.keys()]).toEqual(["a", "b", "c", "d"]);
    expect(m.get("a")).toEqual({ state: "own", restart: { resentAt: 5 } });
    expect(m.get("b")).toEqual({
      state: "covered",
      parentRunId: "p",
      via: "steered",
      sessionKey: "agent:main:tinker:x",
    });
    expect(m.get("d")).toEqual({ state: "gate-skip", reasons: ["short"] });
    expect(parseFractalPromptStates(null).size).toBe(0);
  });
});

describe("fractalStateLineHtml", () => {
  it("covered: names the task Fractal, its time, and points down to it with a jump link", () => {
    const html = fractalStateLineHtml({
      state: { state: "covered", parentRunId: "p3", via: "task" },
      anchor: { key: "p3", at: 100, index: 9 },
      index: 2,
      esc,
      clock,
    });
    expect(html).toContain('data-fractal-jump="p3"');
    expect(html).toContain("🌿 in the task Fractal under T100 ↓");
  });

  it("covered by the turn it was steered into, above it: points up", () => {
    const html = fractalStateLineHtml({
      state: { state: "covered", parentRunId: "h", via: "steered" },
      anchor: { key: "h", at: 50, index: 1 },
      index: 4,
      esc,
      clock,
    });
    expect(html).toContain("🌿 in the Fractal of the turn it joined under T50 ↑");
  });

  it("covered with the card not in view still says where it is", () => {
    expect(
      fractalStateLineHtml({
        state: { state: "covered", parentRunId: "p", via: "task" },
        anchor: null,
        index: 0,
        esc,
      }),
    ).toContain("🌿 in the task Fractal (not in view)");
  });

  it("waiting and gate-skip are one quiet line each", () => {
    expect(
      fractalStateLineHtml({ state: { state: "waiting", since: 7 }, index: 0, esc, clock }),
    ).toContain("🌿 waits for the task to end");
    const gate = fractalStateLineHtml({
      state: { state: "gate-skip", reasons: ["short turn", "no friction"] },
      index: 0,
      esc,
    });
    expect(gate).toContain("🌿 gate: no reason to reflect");
    expect(gate).toContain('title="short turn; no friction"');
  });

  it("own: nothing (the card is drawn), unless it was lost with no card yet", () => {
    expect(fractalStateLineHtml({ state: { state: "own" }, index: 0, esc })).toBe("");
    expect(
      fractalStateLineHtml({
        state: { state: "own", restart: { lostAt: 1 } },
        index: 0,
        esc,
        now: 2,
      }),
    ).toContain("🌿 lost to a gateway restart, firing it again");
  });
});

describe("fractalRestartLabel and shouldRefireLost", () => {
  it("says what a restart did, newest act first", () => {
    expect(fractalRestartLabel(undefined)).toBeNull();
    expect(fractalRestartLabel({ interruptedAt: 1 }, clock)).toBe("cut by a gateway restart at T1");
    expect(fractalRestartLabel({ resentAt: 2 }, clock)).toBe(
      "cut by a gateway restart, sent again at T2",
    );
    expect(fractalRestartLabel({ lostAt: 3 }, clock, 4)).toBe(
      "lost to a gateway restart, firing it again",
    );
    // Past the refire window nothing fires it again, so the label stops saying so.
    expect(fractalRestartLabel({ lostAt: 3 }, clock, 4 + FRACTAL_REFIRE_MAX_AGE_MS)).toBe(
      "lost to a gateway restart at T3",
    );
    expect(fractalRestartLabel({ lostAt: 3, refiredAt: 4 }, clock)).toBe(
      "lost to a gateway restart, fired again at T4",
    );
  });

  it("fires a lost Fractal again once, and not when it is too old", () => {
    expect(shouldRefireLost({ lostAt: 1_000 }, 2_000)).toBe(true);
    expect(shouldRefireLost({ lostAt: 1_000, refiredAt: 1_500 }, 2_000)).toBe(false);
    expect(shouldRefireLost({ lostAt: 1_000 }, 1_001 + FRACTAL_REFIRE_MAX_AGE_MS)).toBe(false);
    expect(shouldRefireLost({ resentAt: 1_000 }, 2_000)).toBe(false);
  });
});

describe("fractalAnchorFor", () => {
  const rows = [
    { keys: ["p1"], parent: "f9", at: 1, index: 0 },
    { keys: ["p2", "bubble-2"], at: 2, index: 3 },
    { keys: ["p3"], parent: "f9", at: 3, index: 5 },
  ];
  it("is the prompt whose run it is, when that prompt is in view", () => {
    expect(fractalAnchorFor("p2", rows)).toEqual({ key: "p2", at: 2, index: 3 });
  });
  it("is the newest covered prompt when the run is no bubble (a follow-up run)", () => {
    expect(fractalAnchorFor("f9", rows)).toEqual({ key: "p3", at: 3, index: 5 });
  });
  it("is nothing when no row names it", () => {
    expect(fractalAnchorFor("zz", rows)).toBeNull();
  });
});
