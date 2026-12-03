import { describe, expect, it, vi } from "vitest";

const detector = vi.hoisted(() => ({ fail: false }));

vi.mock("../secret-keeper/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secret-keeper/api.js")>();
  return {
    ...actual,
    redactText: (value: string) => {
      if (detector.fail) {
        throw new Error("detector pass failed on purpose");
      }
      return actual.redactText(value);
    },
  };
});

import {
  finishDetectorPass,
  redactSensitivePayloadString,
  sanitizeDiagnosticPayload,
  sanitizeDiagnosticPayloadWithoutDetector,
} from "./payload-redaction.js";

// Planted fakes (FAKE marker). A provider key and a context password: neither is an Authorization header, a JWT
// or a cookie pair, so only the detector pass can mask them.
const FAKE_ANTHROPIC = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";
const FAKE_GITHUB = ["ghp", "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"].join("_");

describe("sanitizeDiagnosticPayload with the secret-detector pass", () => {
  it("masks a provider key in a tool result, a prompt and a nested argument, whatever the field is called", () => {
    const out = sanitizeDiagnosticPayload({
      result: `the key is ${FAKE_ANTHROPIC} ok`,
      messages: [{ role: "user", content: [{ type: "text", text: `use ${FAKE_GITHUB}` }] }],
      args: { command: `curl -s -d note=${FAKE_ANTHROPIC} host`, harmless: "nothing here" },
    });
    const json = JSON.stringify(out);
    expect(json).not.toContain("FAKEFAKE");
    expect(json).toContain("<redacted:d2-anthropic>");
    expect(json).toContain("<redacted:d2-github-token>");
    expect(json).toContain("nothing here");
  });

  it("masks a password given in words", () => {
    const out = JSON.stringify(
      sanitizeDiagnosticPayload({ text: "the password is hunter2FAKE for now" }),
    );
    expect(out).not.toContain("hunter2FAKE");
  });

  it("keeps the existing behaviour: Authorization, JWT and cookie pairs, credential fields", () => {
    const out = sanitizeDiagnosticPayload({
      header: "Authorization: Bearer abcdefghijklmnop0123",
      apiKey: "dropped-field",
      note: "plain",
    }) as Record<string, unknown>;
    expect(out.header).toBe("Authorization: Bearer <redacted>");
    expect(out).not.toHaveProperty("apiKey");
    expect(out.note).toBe("plain");
  });

  it("does not change text without a secret", () => {
    expect(redactSensitivePayloadString("just a sentence with the word token in it")).toBe(
      "just a sentence with the word token in it",
    );
  });

  it("marks the string, never leaves it raw, when the detector pass fails", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      detector.fail = true;
      expect(redactSensitivePayloadString(`k ${FAKE_ANTHROPIC}`)).toBe(
        "<redacted:detector-failed>",
      );
      expect(error).toHaveBeenCalled();
    } finally {
      detector.fail = false;
      error.mockRestore();
    }
  });
});

describe("the two halves of the sanitizer", () => {
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;
  const sample = {
    result: `the key is ${FAKE_ANTHROPIC} ok`,
    messages: [{ role: "user", content: [{ type: "text", text: `use ${FAKE_GITHUB}` }] }],
    header: "Authorization: Bearer abcdefghijklmnop0123",
    cookie: "session=abcdefghijklmnop0123456789; theme=dark",
    jwt: "eyJhbGciOiJIUzI1NiJ9abc.eyJzdWIiOiIxMjM0NTY3ODkwIn0abc.abcdefghijklmnopq",
    apiKey: "dropped-field",
    headers: [{ name: "Authorization", value: "kept-out-by-name" }],
    image: { type: "image", mimeType: "image/png", data: "QUJD".repeat(64) },
    circular,
    count: 3,
    flag: true,
    nothing: null,
    note: "plain",
  };

  it("the first half alone leaves the provider key; the second half masks it", () => {
    const first = JSON.stringify(sanitizeDiagnosticPayloadWithoutDetector(sample));
    expect(first).toContain("FAKEFAKE");
    expect(first).not.toContain("abcdefghijklmnop0123456789");
    expect(JSON.stringify(finishDetectorPass(JSON.parse(first)))).not.toContain("FAKEFAKE");
  });

  it("the two halves together equal sanitizeDiagnosticPayload", () => {
    const together = finishDetectorPass(sanitizeDiagnosticPayloadWithoutDetector(sample));
    expect(together).toEqual(sanitizeDiagnosticPayload(sample));
  });

  it("the first half returns a copy: changing the input later does not change it", () => {
    const input = { list: ["a"], text: "before" };
    const out = sanitizeDiagnosticPayloadWithoutDetector(input) as typeof input;
    input.list.push("b");
    input.text = "after";
    expect(out).toEqual({ list: ["a"], text: "before" });
  });
});
