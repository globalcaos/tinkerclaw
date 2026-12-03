import { describe, expect, it } from "vitest";
import { resolveHouseToken } from "./index.js";

// Regression (2026-11-26): a fresh `onboard --gateway-token-ref-env` stores gateway.auth.token as a
// SecretRef object. The plugin compared that object as text and every /tinker request crashed.
describe("resolveHouseToken", () => {
  it("uses a plain string token from config", () => {
    expect(resolveHouseToken("abc", "env")).toBe("abc");
  });
  it("falls back to the env var when config holds a SecretRef object", () => {
    expect(
      resolveHouseToken(
        { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_TOKEN" },
        "env-tok",
      ),
    ).toBe("env-tok");
  });
  it("is an empty string when neither is set", () => {
    expect(resolveHouseToken(undefined, undefined)).toBe("");
  });
});
