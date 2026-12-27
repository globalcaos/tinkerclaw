import { describe, expect, it } from "vitest";
import { grantIn, onlyAllowsUpload, proofGrantCode, requestAllows } from "../src/grant-code.js";

describe("grant-code (the owner's one-click release of a held step)", () => {
  it("is JEV- and six base-36 characters, stable for one goal, different for another", () => {
    const a = proofGrantCode("0123456789abcdef");
    expect(a).toMatch(/^JEV-[0-9A-Z]{6}$/);
    expect(proofGrantCode("0123456789abcdef")).toBe(a);
    expect(proofGrantCode("fedcba9876543210")).not.toBe(a);
  });

  it("the request releases only when it says 'allow <code>' for that code", () => {
    expect(requestAllows("allow JEV-0A1B2C", "JEV-0A1B2C")).toBe(true);
    expect(requestAllows("Allow  jev-0a1b2c please", "JEV-0A1B2C")).toBe(true);
    expect(requestAllows("allow JEV-0A1B2CX", "JEV-0A1B2C")).toBe(false);
    expect(requestAllows("JEV-0A1B2C", "JEV-0A1B2C")).toBe(false);
    expect(requestAllows("don't allow this", "JEV-0A1B2C")).toBe(false);
    expect(requestAllows(null, "JEV-0A1B2C")).toBe(false);
  });

  // 2026-12-23: that stop is new, so whoever reads any `allow JEV-XXXXXX` as "carry on" must not read its Allow as one.
  it("an upload stopped only as a send has another shape, which the old one does not match", () => {
    const [old, up] = [
      proofGrantCode("0123456789abcdef"),
      proofGrantCode("0123456789abcdef", true),
    ];
    expect(up).toMatch(/^JEV-UP-[0-9A-Z]{6}$/);
    expect(`allow ${up}`).not.toMatch(/\ballow\s+JEV-[0-9A-Z]{6}\b/i);
    expect(requestAllows(`allow ${up}`, up)).toBe(true);
    expect(requestAllows(`allow ${up}`, old)).toBe(false);
    expect(requestAllows(`allow ${old}`, up)).toBe(false);
  });

  it("finds the code a prompt allows, of either shape", () => {
    expect(grantIn("please allow JEV-0A1B2C now")).toBe("JEV-0A1B2C");
    expect(grantIn("Allow jev-up-0a1b2c")).toBe("jev-up-0a1b2c");
    for (const none of ["allow AEGIS-0A1B2C", "allow JEV-UP-0A1B2CX", "JEV-0A1B2C", "", null]) {
      expect(grantIn(none)).toBeUndefined();
    }
  });

  it("tells a prompt that is only the Allow of such an upload from one that says more", () => {
    const tap = '\u{1F518} Sent by a tap on the button "Allow"\n';
    for (const only of [
      "allow JEV-UP-0A1B2C",
      `${tap}allow JEV-UP-0A1B2C\n`,
      `[Wed 2026-12-23 09:00 GMT+1] ${tap}allow JEV-UP-0A1B2C`,
      "allow JEV-UP-0A1B2C allow JEV-UP-3D4E5F",
    ]) {
      expect(onlyAllowsUpload(only)).toBe(true);
    }
    for (const more of [
      "allow JEV-0A1B2C",
      "allow JEV-UP-0A1B2C and restart the gateway",
      "yes, allow JEV-UP-0A1B2C",
      "allow JEV-UP-0A1B2C allow JEV-0A1B2C",
      "⟦AGENT:⏳ Longjob · x⟧ allow JEV-UP-0A1B2C",
      tap,
      undefined,
    ]) {
      expect(onlyAllowsUpload(more)).toBe(false);
    }
  });
});
