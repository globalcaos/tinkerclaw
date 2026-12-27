import {
  readClaudeCliCredentialsCached,
  readCodexCliCredentialsCached,
  readMiniMaxCliCredentialsCached,
  writeCodexCliCredentials,
} from "../cli-credentials.js";
import {
  CLAUDE_CLI_PROFILE_ID,
  EXTERNAL_CLI_SYNC_TTL_MS,
  MINIMAX_CLI_PROFILE_ID,
  OPENAI_CODEX_DEFAULT_PROFILE_ID,
} from "./constants.js";
import { log } from "./constants.js";
import {
  areOAuthCredentialsEquivalent,
  hasUsableOAuthCredential,
  isSafeToAdoptBootstrapOAuthIdentity,
  isSafeToOverwriteStoredOAuthIdentity,
  shouldBootstrapFromExternalCliCredential,
  shouldReplaceStoredOAuthCredential,
} from "./oauth-shared.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

export {
  areOAuthCredentialsEquivalent,
  hasUsableOAuthCredential,
  isSafeToAdoptBootstrapOAuthIdentity,
  isSafeToOverwriteStoredOAuthIdentity,
  shouldBootstrapFromExternalCliCredential,
  shouldReplaceStoredOAuthCredential,
} from "./oauth-shared.js";

export type ExternalCliResolvedProfile = {
  profileId: string;
  credential: OAuthCredential;
};

type ExternalCliSyncProvider = {
  profileId: string;
  provider: string;
  readCredentials: () => OAuthCredential | null;
  // bootstrapOnly providers adopt the external CLI credential only to
  // seed an empty slot; once a local OAuth credential exists for the
  // profile, the local refresh token is treated as canonical and the
  // CLI state must not replace or shadow it. Codex requires this to
  // avoid clobbering a locally refreshed token with stale CLI state.
  bootstrapOnly?: boolean;
  // FORK 2026-11-28: cliOwned providers keep ONE copy of the login,
  // in the CLI's own file. The gateway always uses that copy, writes a
  // refreshed key back into it, and never keeps or refreshes a copy of its
  // own. Two refreshers on one refresh chain made OpenAI revoke the Codex
  // login twice in November 2026; a stale local copy then shadowed the
  // working CLI login for a week.
  cliOwned?: boolean;
  writeCredentials?: (credential: OAuthCredential) => boolean;
};

function normalizeAuthIdentityToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeAuthEmailToken(value: string | undefined): string | undefined {
  return normalizeAuthIdentityToken(value)?.toLowerCase();
}

// Keep this gate aligned with the canonical identity-copy rule in oauth.ts.
export function isSafeToUseExternalCliCredential(
  existing: OAuthCredential | undefined,
  imported: OAuthCredential,
): boolean {
  if (!existing) {
    return true;
  }
  if (existing.provider !== imported.provider) {
    return false;
  }

  const existingAccountId = normalizeAuthIdentityToken(existing.accountId);
  const importedAccountId = normalizeAuthIdentityToken(imported.accountId);
  const existingEmail = normalizeAuthEmailToken(existing.email);
  const importedEmail = normalizeAuthEmailToken(imported.email);

  if (existingAccountId !== undefined && importedAccountId !== undefined) {
    return existingAccountId === importedAccountId;
  }
  if (existingEmail !== undefined && importedEmail !== undefined) {
    return existingEmail === importedEmail;
  }

  const existingHasIdentity = existingAccountId !== undefined || existingEmail !== undefined;
  if (existingHasIdentity) {
    return false;
  }
  return true;
}

const EXTERNAL_CLI_SYNC_PROVIDERS: ExternalCliSyncProvider[] = [
  {
    profileId: OPENAI_CODEX_DEFAULT_PROFILE_ID,
    provider: "openai-codex",
    readCredentials: () => readCodexCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS }),
    cliOwned: true,
    writeCredentials: (credential) => writeCodexCliCredentials(credential),
  },
  {
    profileId: CLAUDE_CLI_PROFILE_ID,
    provider: "claude-cli",
    readCredentials: () => {
      const credential = readClaudeCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS });
      // FORK 2026-12-17: since the LLM vault (Oyster) renews the Claude login, the login file on a
      // fetching host holds an access token with no refresh token, which parses as `token`. Dropping
      // it left the profile on an expired copy, so the budget panel read no seat and Thalamus held
      // every code unit as unverified. Carry it with an empty refresh: the gateway cannot renew it,
      // the vault rewrites the file before it expires and the next read picks that up.
      if (credential?.type === "token") {
        return {
          type: "oauth",
          provider: "claude-cli",
          access: credential.token,
          refresh: "",
          expires: credential.expires,
        };
      }
      if (credential?.type !== "oauth") {
        return null;
      }
      return { ...credential, provider: "claude-cli" };
    },
  },
  {
    profileId: MINIMAX_CLI_PROFILE_ID,
    provider: "minimax-portal",
    readCredentials: () => readMiniMaxCliCredentialsCached({ ttlMs: EXTERNAL_CLI_SYNC_TTL_MS }),
  },
];

function resolveExternalCliSyncProvider(params: {
  profileId: string;
  credential?: OAuthCredential;
}): ExternalCliSyncProvider | null {
  const provider = EXTERNAL_CLI_SYNC_PROVIDERS.find(
    (entry) => entry.profileId === params.profileId,
  );
  if (!provider) {
    return null;
  }
  if (params.credential && provider.provider !== params.credential.provider) {
    return null;
  }
  return provider;
}

export function readExternalCliBootstrapCredential(params: {
  profileId: string;
  credential: OAuthCredential;
}): OAuthCredential | null {
  const provider = resolveExternalCliSyncProvider(params);
  if (!provider) {
    return null;
  }
  // bootstrapOnly providers must not replace an existing local credential
  // during runtime refresh. The oauth-manager only calls this hook when a
  // local credential is already present, so returning null here keeps the
  // locally stored refresh token canonical.
  if (provider.bootstrapOnly) {
    return null;
  }
  return provider.readCredentials();
}

/** The CLI-owned login for this profile, or null when the profile is not CLI-owned. */
export function readCliOwnedCredential(params: {
  profileId: string;
  provider: string;
}): OAuthCredential | null {
  const provider = EXTERNAL_CLI_SYNC_PROVIDERS.find(
    (entry) => entry.profileId === params.profileId && entry.provider === params.provider,
  );
  if (!provider?.cliOwned) {
    return null;
  }
  return provider.readCredentials();
}

export function isCliOwnedProfile(profileId: string, provider: string): boolean {
  return EXTERNAL_CLI_SYNC_PROVIDERS.some(
    (entry) => entry.cliOwned && entry.profileId === profileId && entry.provider === provider,
  );
}

/** Write a refreshed CLI-owned login back into the CLI's file. False when not CLI-owned or the write failed. */
export function writeCliOwnedCredential(params: {
  profileId: string;
  credential: OAuthCredential;
}): boolean {
  const provider = EXTERNAL_CLI_SYNC_PROVIDERS.find(
    (entry) =>
      entry.cliOwned &&
      entry.profileId === params.profileId &&
      entry.provider === params.credential.provider,
  );
  if (!provider?.writeCredentials) {
    return false;
  }
  return provider.writeCredentials(params.credential);
}

export const readManagedExternalCliCredential = readExternalCliBootstrapCredential;

export function resolveExternalCliAuthProfiles(
  store: AuthProfileStore,
): ExternalCliResolvedProfile[] {
  const profiles: ExternalCliResolvedProfile[] = [];
  const now = Date.now();
  for (const providerConfig of EXTERNAL_CLI_SYNC_PROVIDERS) {
    const creds = providerConfig.readCredentials();
    if (!creds) {
      continue;
    }
    const existing = store.profiles[providerConfig.profileId];
    const existingOAuth =
      existing?.type === "oauth" && existing.provider === providerConfig.provider
        ? existing
        : undefined;
    if (existing && !existingOAuth) {
      log.debug("kept explicit local auth over external cli bootstrap", {
        profileId: providerConfig.profileId,
        provider: providerConfig.provider,
        localType: existing.type,
        localProvider: existing.provider,
      });
      continue;
    }
    if (providerConfig.cliOwned) {
      // The CLI's file is the only copy: use it even over a usable-looking
      // local entry (a revoked key keeps its expiry date).
      profiles.push({ profileId: providerConfig.profileId, credential: creds });
      continue;
    }
    // FORK 2026-12-18: a login with no refresh token on either side is the vault's (Oyster renews it
    // and rewrites the CLI file). The gateway cannot renew it, so the file is its one owner: a new
    // token there replaces the copy held here. Keeping the "still usable" old copy left the budget
    // panel's usage report unmatched to the file after each vault renewal, so claude-code read as
    // unverified and Thalamus held code units for hours while the seat had room.
    if (existingOAuth && !existingOAuth.refresh && !creds.refresh) {
      if (creds.access !== existingOAuth.access) {
        profiles.push({ profileId: providerConfig.profileId, credential: creds });
      }
      continue;
    }
    const localUsable = hasUsableOAuthCredential(existingOAuth, now);
    // bootstrapOnly exists so a *working* locally-refreshed token is not
    // clobbered by stale CLI state. An expired stored login is not working —
    // `codex login` on a renewed/new plan must be allowed to replace it.
    if (providerConfig.bootstrapOnly && existingOAuth && localUsable) {
      log.debug("kept usable local oauth over external cli bootstrap-only provider", {
        profileId: providerConfig.profileId,
        provider: providerConfig.provider,
      });
      continue;
    }
    // Identity gates only protect a usable local credential. Cancelled Team
    // → new Plus is a different chatgpt_account_id; refusing that after the
    // stored token is dead leaves OpenClaw on the cancelled plan forever.
    if (localUsable && existingOAuth && !isSafeToUseExternalCliCredential(existingOAuth, creds)) {
      log.warn("refused external cli oauth bootstrap: identity mismatch", {
        profileId: providerConfig.profileId,
        provider: providerConfig.provider,
      });
      continue;
    }
    if (
      localUsable &&
      existingOAuth &&
      !isSafeToAdoptBootstrapOAuthIdentity(existingOAuth, creds) &&
      !areOAuthCredentialsEquivalent(existingOAuth, creds)
    ) {
      log.warn("refused external cli oauth bootstrap: identity mismatch or missing binding", {
        profileId: providerConfig.profileId,
        provider: providerConfig.provider,
      });
      continue;
    }
    if (
      !shouldBootstrapFromExternalCliCredential({
        existing: existingOAuth,
        imported: creds,
        now,
      })
    ) {
      if (existingOAuth) {
        log.debug("kept usable local oauth over external cli bootstrap", {
          profileId: providerConfig.profileId,
          provider: providerConfig.provider,
          localExpires: existingOAuth.expires,
          externalExpires: creds.expires,
        });
      }
      continue;
    }
    log.debug("used external cli oauth bootstrap because local oauth was missing or unusable", {
      profileId: providerConfig.profileId,
      provider: providerConfig.provider,
      localExpires: existingOAuth?.expires,
      externalExpires: creds.expires,
    });
    profiles.push({
      profileId: providerConfig.profileId,
      credential: creds,
    });
  }
  return profiles;
}
