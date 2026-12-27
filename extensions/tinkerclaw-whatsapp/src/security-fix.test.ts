import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveWhatsAppInboundPolicy } from "./inbound-policy.js";
import { applyWhatsAppSecurityConfigFixes } from "./security-fix.js";

const root = mkdtempSync(path.join(tmpdir(), "wa-security-fix-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function pairingEnv(stores: Record<string, string[]>): Promise<NodeJS.ProcessEnv> {
  const stateDir = mkdtempSync(path.join(root, "state-"));
  const dir = path.join(stateDir, "credentials");
  await fs.mkdir(dir, { recursive: true });
  for (const [accountId, allowFrom] of Object.entries(stores)) {
    await fs.writeFile(
      path.join(dir, `whatsapp-${accountId}-allowFrom.json`),
      JSON.stringify({ version: 1, allowFrom }),
    );
  }
  return { OPENCLAW_STATE_DIR: stateDir, HOME: stateDir };
}

describe("applyWhatsAppSecurityConfigFixes", () => {
  it("fills each account's group list from that account's own pairing approvals", async () => {
    const env = await pairingEnv({ default: ["+15550000001"], work: ["+15550000002"] });
    const { config, changes } = await applyWhatsAppSecurityConfigFixes({
      env,
      cfg: {
        channels: {
          whatsapp: {
            groupPolicy: "allowlist",
            accounts: {
              work: { groupPolicy: "allowlist" },
              unpaired: { groupPolicy: "allowlist" },
              listed: { allowFrom: ["+15550000003"] },
            },
          },
        },
      } as never,
    });

    // What counts is who each account lets in, and a named account inherits from the top level.
    const letsIn = (accountId: string) =>
      resolveWhatsAppInboundPolicy({ cfg: config, accountId }).groupAllowFrom;
    expect(letsIn("default")).toEqual(["+15550000001"]);
    expect(letsIn("work")).toEqual(["+15550000002"]);
    expect(letsIn("unpaired")).toEqual([]);
    expect(letsIn("listed")).toEqual(["+15550000003"]);
    expect(changes).toEqual([
      "channels.whatsapp.groupAllowFrom=pairing-store",
      "channels.whatsapp.accounts.work.groupAllowFrom=pairing-store",
      "channels.whatsapp.accounts.unpaired.groupAllowFrom=not inherited",
      "channels.whatsapp.accounts.listed.groupAllowFrom=not inherited",
    ]);
  });

  it("still fills a paired account when the default account paired nobody", async () => {
    const env = await pairingEnv({ work: ["+15550000002"] });
    const { config } = await applyWhatsAppSecurityConfigFixes({
      env,
      cfg: {
        channels: { whatsapp: { accounts: { work: { groupPolicy: "allowlist" } } } },
      } as never,
    });
    expect(config.channels?.whatsapp?.accounts?.work?.groupAllowFrom).toEqual(["+15550000002"]);
  });
});
