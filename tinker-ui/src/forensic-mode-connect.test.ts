import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Bug id `forensic-mode-on-every-connect` (2026-12-24). Every page connect sent
 * `forensic.setMode {enabled:true}`, so the gateway archived a full copy of every model request to
 * ~/.openclaw/forensic-dumps: 2.4 GB/h on the Pi. The panels do not need the mode (they read the
 * per-chat store). The mode is switched on by hand only. app.ts cannot be loaded in a test, so this
 * reads its source, as amygdala-hook-feed-connect.test.ts does.
 */
describe("forensic mode on connect", () => {
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  if (!srcRoot) {
    throw new Error(`tinker-ui/src not found from ${process.cwd()}`);
  }
  const app = readFileSync(join(srcRoot, "app.ts"), "utf8").replace(/\/\/.*$/gm, "");

  it("reads the page source", () => {
    expect(app).toContain('req("sessions.subscribe"');
  });

  it("never switches forensic mode on from the page", () => {
    expect(app).not.toMatch(/forensic\.setMode["']\s*,\s*\{\s*enabled:\s*true/);
  });
});
