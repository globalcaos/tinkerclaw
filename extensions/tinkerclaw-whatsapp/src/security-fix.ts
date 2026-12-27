import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { ChannelDoctorConfigMutation } from "openclaw/plugin-sdk/channel-contract";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/channel-pairing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-types";
import { resolveMergedWhatsAppAccountConfig } from "./account-config.js";

async function applyGroupAllowFromFromStore(params: {
  cfg: OpenClawConfig;
  readStoreAllowFrom: (accountId: string) => Promise<string[]>;
  changes: string[];
}): Promise<OpenClawConfig> {
  const next = structuredClone(params.cfg ?? {});
  const section = next.channels?.whatsapp as Record<string, unknown> | undefined;
  if (!section || typeof section !== "object") {
    return params.cfg;
  }

  let changed = false;
  const maybeApply = async (
    prefix: string,
    holder: Record<string, unknown>,
    accountId: string,
  ): Promise<void> => {
    if (holder.groupPolicy !== "allowlist") {
      return;
    }
    const allowFrom = Array.isArray(holder.allowFrom) ? holder.allowFrom : [];
    const groupAllowFrom = Array.isArray(holder.groupAllowFrom) ? holder.groupAllowFrom : [];
    if (allowFrom.length > 0 || groupAllowFrom.length > 0) {
      return;
    }
    // Senders are paired per account: one account's approvals never open another account's groups.
    const storeAllowFrom = await params.readStoreAllowFrom(accountId);
    if (storeAllowFrom.length === 0) {
      return;
    }
    holder.groupAllowFrom = storeAllowFrom;
    params.changes.push(`${prefix}groupAllowFrom=pairing-store`);
    changed = true;
  };

  await maybeApply("channels.whatsapp.", section, DEFAULT_ACCOUNT_ID);

  const accounts = Object.entries(section.accounts ?? {}).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      entry[1] !== null && typeof entry[1] === "object",
  );
  for (const [accountId, account] of accounts) {
    await maybeApply(`channels.whatsapp.accounts.${accountId}.`, account, accountId);
  }

  // A named account inherits what it does not set, so it would take over a list just written for the
  // default account. Give it, as its own, the list it had before.
  for (const [accountId, account] of accounts) {
    if (account.groupAllowFrom || accountId === DEFAULT_ACCOUNT_ID) {
      continue;
    }
    const before = resolveMergedWhatsAppAccountConfig({ cfg: params.cfg, accountId });
    const after = resolveMergedWhatsAppAccountConfig({ cfg: next, accountId });
    if (after.groupAllowFrom?.join(",") !== before.groupAllowFrom?.join(",")) {
      account.groupAllowFrom = before.groupAllowFrom ?? before.allowFrom ?? [];
      params.changes.push(`channels.whatsapp.accounts.${accountId}.groupAllowFrom=not inherited`);
    }
  }

  return changed ? next : params.cfg;
}

export async function applyWhatsAppSecurityConfigFixes(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<ChannelDoctorConfigMutation> {
  const changes: string[] = [];
  const config = await applyGroupAllowFromFromStore({
    cfg: params.cfg,
    readStoreAllowFrom: async (accountId) => {
      const fromStore = await readChannelAllowFromStore("whatsapp", params.env, accountId).catch(
        () => [],
      );
      return Array.from(new Set(fromStore.map((entry) => entry.trim()))).filter(Boolean);
    },
    changes,
  });
  return { config, changes };
}
