import { describe, expect, it } from "vitest";
import { compileDetectors, type DetectorSpec } from "./detect.js";
import { redactDeep, redactText, redactionMarker } from "./redact.js";

const ANTHROPIC = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";
const GITHUB = ["ghp", "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"].join("_");

describe("redactText", () => {
  it("replaces a secret with a marker that names the rule, keeping the text around it", () => {
    expect(redactText(`a ${ANTHROPIC} b`)).toBe(`a ${redactionMarker("d2-anthropic")} b`);
  });

  it("masks several secrets in one string", () => {
    expect(redactText(`${ANTHROPIC} and ${GITHUB}`)).toBe(
      `${redactionMarker("d2-anthropic")} and ${redactionMarker("d2-github-token")}`,
    );
  });

  it("counts code points, so emoji before a secret do not shift the cut", () => {
    expect(redactText(`🙂🙂 ${ANTHROPIC} 🙂`)).toBe(`🙂🙂 ${redactionMarker("d2-anthropic")} 🙂`);
    expect(redactText("🙂 password: FAKE🙂pass99 end")).toBe(
      `🙂 password: ${redactionMarker("d3-en-password-colon")} end`,
    );
  });

  it("merges partly overlapping spans into one marker, so no half of a secret survives", () => {
    const spec: DetectorSpec = {
      rules: [
        { id: "left", class: "D2", regex: "abcdef" },
        { id: "right", class: "D2", regex: "defghi" },
      ],
    };
    expect(redactText("xx abcdefghi yy", compileDetectors(spec))).toBe(
      `xx ${redactionMarker("left")} yy`,
    );
  });

  it("is idempotent: a marker is not a secret", () => {
    const once = redactText(`k=${ANTHROPIC}`);
    expect(redactText(once)).toBe(once);
  });

  it("leaves text without a secret, and a keeper handle, untouched", () => {
    expect(redactText("nothing to see")).toBe("nothing to see");
    expect(redactText("password: [[SECRET:ABCDEFGH]]")).toBe("password: [[SECRET:ABCDEFGH]]");
  });
});

describe("redactDeep", () => {
  it("masks strings at any depth and keeps the shape and the other types", () => {
    const input = {
      env: { UNKNOWN_NAME: GITHUB, TIER: "pro", LIMIT: 5, ON: true, NOTHING: null },
      list: ["x", `y ${ANTHROPIC}`, { deep: [`${GITHUB}`] }],
    };
    expect(redactDeep(input)).toEqual({
      env: {
        UNKNOWN_NAME: redactionMarker("d2-github-token"),
        TIER: "pro",
        LIMIT: 5,
        ON: true,
        NOTHING: null,
      },
      list: [
        "x",
        `y ${redactionMarker("d2-anthropic")}`,
        { deep: [redactionMarker("d2-github-token")] },
      ],
    });
  });

  it("does not change its input", () => {
    const input = { a: GITHUB };
    redactDeep(input);
    expect(input.a).toBe(GITHUB);
  });

  it("leaves no FAKE secret anywhere in the output", () => {
    const out = JSON.stringify(
      redactDeep({ a: [ANTHROPIC, { b: `x ${GITHUB}` }], c: `password is hunter2FAKE` }),
    );
    expect(out).not.toContain("FAKEFAKE");
    expect(out).not.toContain("hunter2FAKE");
  });

  it("marks, instead of dropping, a structure deeper than the limit", () => {
    let nested: unknown = GITHUB;
    for (let i = 0; i < 70; i++) {
      nested = { n: nested };
    }
    expect(JSON.stringify(redactDeep(nested))).toContain(redactionMarker("depth-limit"));
    expect(JSON.stringify(redactDeep(nested))).not.toContain("FAKEFAKE");
  });
});
