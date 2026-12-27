import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../agents/auth-profiles/store.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import {
  asConfig,
  beginSecretsRuntimeIsolationForTest,
  endSecretsRuntimeIsolationForTest,
  type SecretsRuntimeEnvSnapshot,
} from "./runtime-auth.integration.test-helpers.js";
import {
  activateSecretsRuntimeSnapshot,
  getActiveSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "./runtime.js";

vi.unmock("../version.js");

const PROFILE = "anthropic:work";

/** FORK 2026-12-22 (bug-log `secrets-reload-old-login`): real files, real store, real snapshot code. */
describe("a login renewed after a secrets snapshot was read", () => {
  let envSnapshot: SecretsRuntimeEnvSnapshot;

  beforeEach(() => {
    envSnapshot = beginSecretsRuntimeIsolationForTest();
  });
  afterEach(() => {
    endSecretsRuntimeIsolationForTest(envSnapshot);
  });

  const agentDir = (home: string, id: string) =>
    path.join(home, ".openclaw", "agents", id, "agent");

  function login(home: string, id: string, access: string): void {
    const file = path.join(agentDir(home, id), "auth-profiles.json");
    const credential = {
      type: "oauth",
      provider: "anthropic",
      access,
      refresh: `refresh-${access}`,
      expires: Date.now() + 3_600_000,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, profiles: { [PROFILE]: credential } }));
  }

  function served(dir?: string): string | undefined {
    const profile = ensureAuthProfileStore(dir).profiles[PROFILE];
    return profile?.type === "oauth" ? profile.access : undefined;
  }

  it("is served when the snapshot is activated only now", async () => {
    await withTempHome("openclaw-secrets-fresh-", async (home) => {
      login(home, "main", "old");
      const prepared = await prepareSecretsRuntimeSnapshot({ config: asConfig({}) });
      login(home, "main", "renewed"); // while the reload waits for a secret from a command
      activateSecretsRuntimeSnapshot(prepared);
      expect(served()).toBe("renewed");
    });
  });

  it("is still served when a failed reload puts the snapshot before it back", async () => {
    await withTempHome("openclaw-secrets-fresh-", async (home) => {
      login(home, "main", "old");
      activateSecretsRuntimeSnapshot(await prepareSecretsRuntimeSnapshot({ config: asConfig({}) }));
      expect(served()).toBe("old");
      login(home, "main", "renewed");
      clearRuntimeAuthProfileStoreSnapshots(); // what the login watcher does
      const previous = getActiveSecretsRuntimeSnapshot();
      activateSecretsRuntimeSnapshot(previous!);
      expect(served()).toBe("renewed");
    });
  });

  it("is served to an agent that takes it over from the main agent", async () => {
    await withTempHome("openclaw-secrets-fresh-", async (home) => {
      login(home, "main", "old");
      fs.mkdirSync(agentDir(home, "ops"), { recursive: true });
      const config = asConfig({ agents: { list: [{ id: "main", default: true }, { id: "ops" }] } });
      const prepared = await prepareSecretsRuntimeSnapshot({ config });
      login(home, "main", "renewed");
      activateSecretsRuntimeSnapshot(prepared);
      expect(served(agentDir(home, "ops"))).toBe("renewed");
    });
  });

  // FORK 2026-12-22 (bug-log `unreadable-login-folder-stops-start`). Root may read anywhere.
  it.skipIf(process.getuid?.() === 0).each([
    ["may not be entered", (folder: string) => fs.chmodSync(folder, 0o000)],
    [
      "holds a login file that is a link to itself",
      (folder: string) =>
        fs.symlinkSync("auth-profiles.json", path.join(folder, "auth-profiles.json")),
    ],
  ])("is served although the login folder of another agent %s", async (_what, spoil) => {
    await withTempHome("openclaw-secrets-fresh-", async (home) => {
      login(home, "main", "own");
      const folder = agentDir(home, "ops");
      fs.mkdirSync(folder, { recursive: true });
      spoil(folder);
      const config = asConfig({ agents: { list: [{ id: "main", default: true }, { id: "ops" }] } });
      try {
        activateSecretsRuntimeSnapshot(await prepareSecretsRuntimeSnapshot({ config }));
        expect(served()).toBe("own");
      } finally {
        fs.chmodSync(folder, 0o700);
      }
    });
  });
});

/**
 * FORK 2026-12-22 (bug-log `secret-ref-login-loses-key`): the file has only the reference; the key was read from the
 * secret store at the start and must last until the next reload, also when that store is locked or away.
 */
describe("a login whose key is in a secret store", () => {
  let envSnapshot: SecretsRuntimeEnvSnapshot;
  let file = "";
  let secret = "";

  beforeEach(() => {
    envSnapshot = beginSecretsRuntimeIsolationForTest();
  });
  afterEach(() => {
    endSecretsRuntimeIsolationForTest(envSnapshot);
  });

  const inVault = (id: string) => ({
    type: "api_key",
    provider: "openai",
    keyRef: { source: "file", provider: "vault", id },
  });
  const write = (profiles: Record<string, unknown>) =>
    fs.writeFileSync(file, JSON.stringify({ version: 1, profiles }));
  const keyOf = (profileId: string) => {
    const profile = ensureAuthProfileStore().profiles[profileId];
    return profile?.type === "api_key" ? profile.key : undefined;
  };

  /** A gateway that has started with one such login; after that the secret store goes away. */
  async function started(run: () => Promise<void>): Promise<void> {
    await withTempHome("openclaw-secrets-ref-", async (home) => {
      file = path.join(home, ".openclaw", "agents", "main", "agent", "auth-profiles.json");
      secret = path.join(home, "vault.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(secret, JSON.stringify({ work: "key of work" }), { mode: 0o600 });
      write({ [PROFILE]: inVault("/work") });
      const config = asConfig({
        secrets: { providers: { vault: { source: "file", path: secret, mode: "json" } } },
      });
      activateSecretsRuntimeSnapshot(await prepareSecretsRuntimeSnapshot({ config }));
      fs.rmSync(secret);
      expect(keyOf(PROFILE)).toBe("key of work");
      await run();
    });
  }

  it("keeps it when another login is added to the file", async () => {
    await started(async () => {
      write({ [PROFILE]: inVault("/work"), "openai:new": { ...inVault("/new") } });
      clearRuntimeAuthProfileStoreSnapshots(); // what the check of the login files does
      expect(keyOf(PROFILE)).toBe("key of work");
      expect(keyOf("openai:new")).toBeUndefined();
    });
  });

  it("keeps it when the gateway writes the store, and the file never gets it", async () => {
    await started(async () => {
      await updateAuthProfileStoreWithLock({
        updater: (store) => {
          store.usageStats = { [PROFILE]: { lastUsed: 1 } };
          return true;
        },
      });
      expect(ensureAuthProfileStore().usageStats?.[PROFILE]?.lastUsed).toBe(1);
      expect(keyOf(PROFILE)).toBe("key of work");
      expect(fs.readFileSync(file, "utf8")).not.toContain("key of work");
    });
  });

  it("keeps it when a failed reload puts the snapshot before it back", async () => {
    await started(async () => {
      write({ [PROFILE]: inVault("/work"), "openai:new": inVault("/new") });
      activateSecretsRuntimeSnapshot(getActiveSecretsRuntimeSnapshot()!);
      expect(ensureAuthProfileStore().profiles).toHaveProperty("openai:new");
      expect(keyOf(PROFILE)).toBe("key of work");
    });
  });

  it("does not keep it for another reference", async () => {
    await started(async () => {
      write({ [PROFILE]: inVault("/home") });
      clearRuntimeAuthProfileStoreSnapshots();
      expect(keyOf(PROFILE)).toBeUndefined();
    });
  });
});
