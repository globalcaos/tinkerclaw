// Turn 20 (secret keeper): amygdala decisions wrote a command's first 200 characters raw, so a pasted Amazon
// authorization code sat in clear in amygdala-decisions.jsonl. FAKE values only.
import { describe, expect, it } from "vitest";
import { safeTarget } from "./index.js";

const CODE = "FAKEcodeABCDEFGHIJKLMNOP";

describe("safeTarget", () => {
  it("redacts a secret in a command before cutting it to 200 characters", () => {
    const out = safeTarget(`curl 'https://x.example/cb?authorization_code=${CODE}&state=1'`);
    expect(out).not.toContain(CODE);
    expect(out).toContain("<redacted:d2-amazon-oa2-code>");
  });

  it("finds a key that the 200-character cut would have split", () => {
    const cmd = "x".repeat(170) + ` authorization_code=${CODE}`;
    expect(String(cmd).slice(0, 200)).toContain(CODE.slice(0, 10)); // the old cut kept a half key
    expect(safeTarget(cmd)).not.toContain(CODE.slice(0, 10));
    expect(safeTarget(cmd).length).toBeLessThanOrEqual(200);
  });

  it("keeps an ordinary command as it is", () => {
    expect(safeTarget("ls -la /tmp")).toBe("ls -la /tmp");
  });
});
