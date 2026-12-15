import { describe, expect, it } from "vitest";
import { whatsmeowStartFailureHint } from "./start-failure-hint.js";

describe("whatsmeowStartFailureHint", () => {
  it("does not advise a Relink on a generic start failure of a linked store", () => {
    const hint = whatsmeowStartFailureHint(
      "whatsmeow: connection failed after 2032ms (budget 60000ms) (no diagnostic event received)",
    );
    expect(hint).not.toMatch(/Use the Relink button/);
    expect(hint).toMatch(/whatsmeow-selftest/);
  });

  it("says a Relink will not help when the client is outdated", () => {
    expect(whatsmeowStartFailureHint("qr:error err-client-outdated")).toMatch(
      /Relinking will NOT help/,
    );
  });

  it("names a network fault instead of advising a Relink", () => {
    const hint = whatsmeowStartFailureHint("dial tcp: lookup web.whatsapp.com: ENOTFOUND");
    expect(hint).toMatch(/Network fault/);
    expect(hint).not.toMatch(/Use the Relink button/);
  });
});
