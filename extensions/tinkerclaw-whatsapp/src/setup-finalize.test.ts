import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectWhatsAppLinked } from "./setup-finalize.js";

describe("detectWhatsAppLinked", () => {
  let authDir: string;
  let cfg: OpenClawConfig;

  beforeEach(async () => {
    vi.stubEnv("OPENCLAW_WHATSAPP_BACKEND", "baileys");
    authDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-wa-linked-"));
    cfg = { channels: { whatsapp: { accounts: { work: { authDir } } } } } as OpenClawConfig;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(authDir, { recursive: true, force: true });
  });

  it.each([
    ["an empty creds.json", "", false],
    ["a cut-off creds.json", '{"me":', false],
    ["a complete creds.json", '{"me":{"id":"15551234567@s.whatsapp.net"}}', true],
  ])("with %s", async (_label, creds, linked) => {
    await fs.writeFile(path.join(authDir, "creds.json"), creds);

    await expect(detectWhatsAppLinked(cfg, "work")).resolves.toBe(linked);
  });

  it("recognizes a session of the whatsmeow backend, which has no creds.json", async () => {
    vi.stubEnv("OPENCLAW_WHATSAPP_BACKEND", "whatsmeow");
    await fs.writeFile(path.join(authDir, "whatsmeow.db"), Buffer.alloc(16_384));

    await expect(detectWhatsAppLinked(cfg, "work")).resolves.toBe(true);
  });
});
