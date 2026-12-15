import { describe, expect, it } from "vitest";
import { validateJsonSchemaValue } from "../../../src/plugins/schema-validator.js";
import { rolePolicyFromGatewayConfig } from "../../../src/shared/thalamus-role-policy.js";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { parseConfig } from "../src/config.js";

// FORK 2026-12-13 — the role policy's guard (thalamus.rolePolicy). Default shadow, enforce only by the owner's word,
// and the gateway's own validator must accept the block (the manifest schema is additionalProperties: false).
const schema = manifest.configSchema as Parameters<typeof validateJsonSchemaValue>[0]["schema"];
const validate = (value: unknown) =>
  validateJsonSchemaValue({ schema, cacheKey: "thalamus-role-policy-test", value });

describe("thalamus.rolePolicy config", () => {
  it("defaults to shadow, new tickets only, no stamp: enforce is off by default", () => {
    expect(parseConfig({}).rolePolicy).toEqual({
      mode: "shadow",
      shadowSince: null,
      newTicketsOnly: true,
    });
    expect(parseConfig({ mode: "enforce" }).rolePolicy.mode).toBe("shadow");
  });

  it("reads the deploy stamp and the switches", () => {
    expect(
      parseConfig({
        rolePolicy: { mode: "enforce", shadowSince: 1765640000000, newTicketsOnly: false },
      }).rolePolicy,
    ).toEqual({ mode: "enforce", shadowSince: 1765640000000, newTicketsOnly: false });
  });

  it("a misspelt mode is off, a bad stamp is unset", () => {
    expect(parseConfig({ rolePolicy: { mode: "Shadow" } }).rolePolicy.mode).toBe("off");
    expect(parseConfig({ rolePolicy: { shadowSince: "now" } }).rolePolicy.shadowSince).toBeNull();
  });

  it("the plugin and the core call sites read one block the same way", () => {
    const block = { mode: "enforce", shadowSince: 42, newTicketsOnly: false };
    const gateway = {
      plugins: { entries: { "tinkerclaw-thalamus": { config: { rolePolicy: block } } } },
    };
    expect(rolePolicyFromGatewayConfig(gateway)).toEqual(
      parseConfig({ rolePolicy: block }).rolePolicy,
    );
  });

  it("the gateway validator accepts the block and refuses unknown keys or modes", () => {
    expect(
      validate({ mode: "shadow", rolePolicy: { mode: "shadow", shadowSince: 1765640000000 } }).ok,
    ).toBe(true);
    expect(validate({ rolePolicy: { mode: "enforce", newTicketsOnly: false } }).ok).toBe(true);
    expect(validate({ rolePolicy: { mode: "sometimes" } }).ok).toBe(false);
    expect(validate({ rolePolicy: { mode: "shadow", pinModel: "x" } }).ok).toBe(false);
    expect(validate({ rolePolicy: { shadowSince: -1 } }).ok).toBe(false);
  });
});
