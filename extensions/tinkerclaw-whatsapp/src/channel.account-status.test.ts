import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveWhatsAppAccount } from "./accounts.js";
import { whatsappPlugin } from "./channel.js";

describe("whatsapp plugin, per account", () => {
  let root: string;
  let cfg: OpenClawConfig;

  beforeEach(async () => {
    vi.stubEnv("OPENCLAW_WHATSAPP_BACKEND", "baileys");
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-wa-status-"));
    for (const account of ["home", "work"]) {
      await fs.mkdir(path.join(root, account));
    }
    await fs.writeFile(
      path.join(root, "work", "creds.json"),
      '{"me":{"id":"15551234567@s.whatsapp.net"}}',
    );
    cfg = {
      channels: {
        whatsapp: {
          accounts: {
            home: { authDir: path.join(root, "home") },
            work: { authDir: path.join(root, "work") },
          },
        },
      },
    } as OpenClawConfig;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("asks whether this account is listening before a heartbeat", async () => {
    const deps = {
      webAuthExists: async () => true,
      hasActiveWebListener: (accountId?: string) => accountId === "work",
    };
    const ready = (accountId: string) =>
      whatsappPlugin.heartbeat?.checkReady?.({ cfg, accountId, deps });

    await expect(ready("work")).resolves.toEqual({ ok: true, reason: "ok" });
    await expect(ready("home")).resolves.toEqual({ ok: false, reason: "whatsapp-not-running" });
  });

  it("reports an account as configured only once it is linked", async () => {
    const configured = async (accountId: string) => {
      const account = resolveWhatsAppAccount({ cfg, accountId });
      return (await whatsappPlugin.status?.buildAccountSnapshot?.({ account, cfg }))?.configured;
    };

    await expect(configured("work")).resolves.toBe(true);
    await expect(configured("home")).resolves.toBe(false);
  });

  it("names the channel when it refuses an action", async () => {
    await expect(
      whatsappPlugin.actions?.handleAction?.({
        channel: "whatsapp",
        action: "pin",
        params: {},
        cfg,
      }),
    ).rejects.toThrow("Action pin is not supported for provider whatsapp.");
  });
});
