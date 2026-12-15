import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deriveWhatsAppState, trackWhatsAppState } from "./status-state.js";

describe("whatsapp channel state", () => {
  it("names the state", () => {
    expect(deriveWhatsAppState({ linked: true, running: true, connected: true })).toBe("connected");
    expect(deriveWhatsAppState({ linked: false, running: false, connected: false })).toBe(
      "needs-relink",
    );
    expect(
      deriveWhatsAppState({
        linked: true,
        running: false,
        connected: false,
        lastError: "qr:error err-client-outdated",
      }),
    ).toBe("client-outdated");
    expect(deriveWhatsAppState({ linked: true, running: true, connected: false })).toBe(
      "connecting",
    );
    expect(deriveWhatsAppState({ linked: true, running: false, connected: false })).toBe(
      "disconnected",
    );
  });

  it("keeps since-when and the last real error across calls (a gateway restart)", () => {
    const authDir = path.join(mkdtempSync(path.join(os.tmpdir(), "wa-state-")), "default");
    const base = { authDir, accountId: "default", running: false, connected: false };
    const a = trackWhatsAppState({ ...base, linked: true, lastError: "boom", now: 1000 });
    expect(a).toMatchObject({ state: "disconnected", stateSince: 1000, lastRealError: "boom" });
    const b = trackWhatsAppState({ ...base, linked: true, lastError: null, now: 5000 });
    expect(b).toMatchObject({ stateSince: 1000, lastRealError: "boom", lastRealErrorAt: 1000 });
    const c = trackWhatsAppState({ ...base, linked: false, lastError: "not linked", now: 9000 });
    expect(c).toMatchObject({ state: "needs-relink", stateSince: 9000, lastRealError: "boom" });
  });
});
