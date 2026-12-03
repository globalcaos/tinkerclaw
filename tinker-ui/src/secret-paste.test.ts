// FORK 2026-11-28 (Secret Keeper unit 2.6): composer warning and draft-history purge. FAKE values only.
import { describe, expect, it } from "vitest";
import { pastedSecretRule, scrubDraftHistory, secretPasteWarning } from "./secret-paste.ts";

const KEYS: Record<string, string> = {
  "d2-anthropic": "sk-ant-api03-FAKEPASTEFAKEPASTEFAKEPASTE",
  "d2-github-token": ["ghp", "FAKEPASTEFAKEPASTEFAKEPASTEFAKEPA1234"].join("_"),
  "d2-brave": "BSAFAKEPASTEBRAVEFAKEPASTEBRAVE01",
  "d2-pem-private-key":
    "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE\n-----END OPENSSH PRIVATE KEY-----",
};

describe("pastedSecretRule", () => {
  it("names the provider rule of a pasted key, also inside other text", () => {
    for (const [rule, key] of Object.entries(KEYS)) {
      expect(pastedSecretRule(`here is it: ${key} thanks`)).toBe(rule);
    }
  });
  it("stays quiet on ordinary text, short text and a password in words (D3 is not warned)", () => {
    expect(pastedSecretRule("hello, can you check the logs of the gateway?")).toBeNull();
    expect(pastedSecretRule("sk-ant")).toBeNull();
    expect(pastedSecretRule("my password is FAKEhunter2-Long")).toBeNull();
  });
});

describe("secretPasteWarning", () => {
  it("says what happens in each ingest state, in one line", () => {
    expect(secretPasteWarning("d2-anthropic", true)).toMatch(/becomes a \[\[SECRET:…\]\] handle/);
    expect(secretPasteWarning("d2-anthropic", false)).toMatch(
      /Not captured: the ingest filter is off/,
    );
    expect(secretPasteWarning("d2-github-token", null)).toMatch(/only if the ingest filter is on/);
    for (const v of [true, false, null]) {
      expect(secretPasteWarning("d2-brave", v)).not.toContain("\n");
    }
  });
});

describe("scrubDraftHistory", () => {
  it("replaces keys in stored drafts and counts the entries it changed", () => {
    const [out, n] = scrubDraftHistory([
      `use ${KEYS["d2-anthropic"]} now`,
      "nothing here",
      42,
      `${KEYS["d2-brave"]} and ${KEYS["d2-github-token"]}`,
    ]);
    expect(n).toBe(2);
    expect(out[0]).toBe("use [key removed] now");
    expect(out[1]).toBe("nothing here");
    expect(out[2]).toBe(42);
    expect(String(out[3])).not.toMatch(/FAKEPASTE/);
  });
  it("scrubs the text of the {tabId, text, ts} entries app.ts stores, and keeps the rest", () => {
    const [out, n] = scrubDraftHistory([
      { tabId: "t1", text: `k ${KEYS["d2-anthropic"]}`, ts: 5 },
      { tabId: "t2", text: "plain", ts: 6 },
    ]);
    expect(n).toBe(1);
    expect(out).toEqual([
      { tabId: "t1", text: "k [key removed]", ts: 5 },
      { tabId: "t2", text: "plain", ts: 6 },
    ]);
  });
});
