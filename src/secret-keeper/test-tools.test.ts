import { describe, expect, it } from "vitest";
import { checkTools } from "./test-tools.js";

// Turn 09: a missing tool is a failure with a message, and a skip only when the owner asks for one.
describe("checkTools", () => {
  const env = { PATH: "/nonexistent-keeper-path" } as NodeJS.ProcessEnv;

  it("reports a missing program as a failure, not a skip", () => {
    const r = checkTools(["keeper-no-such-program"], { env });
    expect(r.missing).toEqual(["keeper-no-such-program"]);
    expect(r.skip).toBe(false);
    expect(r.message).toContain("KEEPER_ALLOW_SKIP=1");
  });

  it("skips only when KEEPER_ALLOW_SKIP=1", () => {
    const r = checkTools(["keeper-no-such-program"], { env: { ...env, KEEPER_ALLOW_SKIP: "1" } });
    expect(r.skip).toBe(true);
  });

  it("finds a program through AGE_BIN even when PATH and HOME do not have it", () => {
    const r = checkTools(["sh"], { env: { ...env, AGE_BIN: "/bin/age" } });
    expect(r.found.sh).toBe("/bin/sh");
    expect(r.missing).toEqual([]);
  });
});
