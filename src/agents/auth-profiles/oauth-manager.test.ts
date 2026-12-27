import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureEnv } from "../../test-utils/env.js";
import { __testing as externalAuthTesting } from "./external-auth.js";
import {
  createOAuthManager,
  isSafeToAdoptBootstrapOAuthIdentity,
  isSafeToAdoptMainStoreOAuthIdentity,
  isSafeToOverwriteStoredOAuthIdentity,
  OAuthManagerRefreshError,
} from "./oauth-manager.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "./store.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

function createCredential(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider: "openai-codex",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
    ...overrides,
  };
}

const tempDirs: string[] = [];
const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"]);

beforeEach(() => {
  externalAuthTesting.setResolveExternalAuthProfilesForTest(() => []);
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(async () => {
  envSnapshot.restore();
  externalAuthTesting.resetResolveExternalAuthProfilesForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("isSafeToOverwriteStoredOAuthIdentity", () => {
  it("accepts matching account identities", () => {
    expect(
      isSafeToOverwriteStoredOAuthIdentity(
        createCredential({ accountId: "acct-123" }),
        createCredential({ access: "rotated-access", accountId: "acct-123" }),
      ),
    ).toBe(true);
  });

  it("refuses overwriting an existing identity-less credential with a different token", () => {
    expect(
      isSafeToOverwriteStoredOAuthIdentity(
        createCredential({}),
        createCredential({ access: "rotated-access", accountId: "acct-123" }),
      ),
    ).toBe(false);
  });

  it("refuses non-overlapping identity evidence", () => {
    expect(
      isSafeToOverwriteStoredOAuthIdentity(
        createCredential({ accountId: "acct-123" }),
        createCredential({ access: "rotated-access", email: "user@example.com" }),
      ),
    ).toBe(false);
  });

  it("still allows identity-less external bootstrap adoption", () => {
    const existing = createCredential({
      access: "expired-local-access",
      refresh: "expired-local-refresh",
      expires: Date.now() - 60_000,
    });
    const incoming = createCredential({
      access: "external-access",
      refresh: "external-refresh",
      expires: Date.now() + 60_000,
    });

    expect(isSafeToOverwriteStoredOAuthIdentity(existing, incoming)).toBe(false);
    expect(isSafeToAdoptBootstrapOAuthIdentity(existing, incoming)).toBe(true);
  });
});

describe("isSafeToAdoptMainStoreOAuthIdentity", () => {
  it("allows identity-less credentials to adopt from the main store", () => {
    expect(
      isSafeToAdoptMainStoreOAuthIdentity(
        createCredential({
          access: "sub-access",
          refresh: "sub-refresh",
        }),
        createCredential({
          access: "main-access",
          refresh: "main-refresh",
          accountId: "acct-main",
        }),
      ),
    ).toBe(true);
  });

  it("accepts matching account identities", () => {
    expect(
      isSafeToAdoptMainStoreOAuthIdentity(
        createCredential({ accountId: "acct-123" }),
        createCredential({ access: "main-access", refresh: "main-refresh", accountId: "acct-123" }),
      ),
    ).toBe(true);
  });
});

describe("OAuthManagerRefreshError", () => {
  it("serializes without leaking credential or store secrets", () => {
    const refreshedStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": createCredential({
          access: "store-access",
          refresh: "store-refresh",
        }),
      },
    };
    const error = new OAuthManagerRefreshError({
      credential: createCredential({ access: "error-access", refresh: "error-refresh" }),
      profileId: "openai-codex:default",
      refreshedStore,
      cause: new Error("boom"),
    });

    const serialized = JSON.stringify(error);
    expect(serialized).toContain("openai-codex");
    expect(serialized).toContain("openai-codex:default");
    expect(serialized).not.toContain("error-access");
    expect(serialized).not.toContain("error-refresh");
    expect(serialized).not.toContain("store-access");
    expect(serialized).not.toContain("store-refresh");
  });
});

describe("createOAuthManager", () => {
  it("refreshes with the adopted external oauth credential", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "oauth-manager-refresh-"));
    tempDirs.push(tempRoot);
    process.env.OPENCLAW_STATE_DIR = tempRoot;
    const mainAgentDir = path.join(tempRoot, "agents", "main", "agent");
    const agentDir = path.join(tempRoot, "agents", "sub", "agent");
    process.env.OPENCLAW_AGENT_DIR = mainAgentDir;
    process.env.PI_CODING_AGENT_DIR = mainAgentDir;
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(mainAgentDir, { recursive: true });
    const profileId = "minimax-portal:default";
    const localCredential = createCredential({
      provider: "minimax-portal",
      access: "stale-local-access",
      refresh: "stale-local-refresh",
      expires: Date.now() - 60_000,
    });
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          [profileId]: localCredential,
        },
      },
      agentDir,
      { filterExternalAuthProfiles: false },
    );

    const manager = createOAuthManager({
      buildApiKey: async (_provider, credential) => credential.access,
      refreshCredential: vi.fn(async (credential) => {
        expect(credential.refresh).toBe("external-refresh");
        return {
          access: "rotated-access",
          refresh: "rotated-refresh",
          expires: Date.now() + 60_000,
        };
      }),
      readBootstrapCredential: () =>
        createCredential({
          provider: "minimax-portal",
          access: "expired-external-access",
          refresh: "external-refresh",
          expires: Date.now() - 30_000,
        }),
      isRefreshTokenReusedError: () => false,
    });

    const result = await manager.resolveOAuthAccess({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      credential: localCredential,
      agentDir,
    });

    expect(result).toEqual({
      apiKey: "rotated-access",
      credential: expect.objectContaining({
        provider: "minimax-portal",
        access: "rotated-access",
        refresh: "rotated-refresh",
      }),
    });
  });

  it("hands a refreshed CLI-owned key to writeBackCredential", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "oauth-manager-writeback-"));
    tempDirs.push(tempRoot);
    process.env.OPENCLAW_STATE_DIR = tempRoot;
    const agentDir = path.join(tempRoot, "agents", "main", "agent");
    process.env.OPENCLAW_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await fs.mkdir(agentDir, { recursive: true });
    const profileId = "openai-codex:default";
    const expired = createCredential({ refresh: "cli-refresh", expires: Date.now() - 60_000 });
    saveAuthProfileStore({ version: 1, profiles: { [profileId]: expired } }, agentDir, {
      filterExternalAuthProfiles: false,
    });
    const writeBackCredential = vi.fn(() => true);
    const manager = createOAuthManager({
      buildApiKey: async (_provider, credential) => credential.access,
      refreshCredential: vi.fn(async () => ({
        access: "renewed-access",
        refresh: "renewed-refresh",
        expires: Date.now() + 60_000,
      })),
      readBootstrapCredential: () => null,
      isRefreshTokenReusedError: () => false,
      writeBackCredential,
    });

    const result = await manager.resolveOAuthAccess({
      store: ensureAuthProfileStore(agentDir),
      profileId,
      credential: expired,
      agentDir,
    });

    expect(result?.apiKey).toBe("renewed-access");
    expect(writeBackCredential).toHaveBeenCalledWith({
      profileId,
      credential: expect.objectContaining({ access: "renewed-access", refresh: "renewed-refresh" }),
    });
  });

  // The provider can take seconds to answer, and a person who sees a login fail logs in again just then.
  it.each(["the same profile", "another profile"])(
    "keeps a login of %s that was saved while the provider renewed the old one",
    async (which) => {
      const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "oauth-manager-relogin-"));
      tempDirs.push(agentDir);
      process.env.OPENCLAW_STATE_DIR = agentDir;
      process.env.OPENCLAW_AGENT_DIR = agentDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const save = (profiles: AuthProfileStore["profiles"]) =>
        saveAuthProfileStore({ version: 1, profiles }, agentDir);
      const renewing = createCredential({ provider: "anthropic", expires: Date.now() - 60_000 });
      const other = createCredential({ provider: "anthropic", access: "other-access" });
      const again = createCredential({
        provider: "anthropic",
        access: "login-again-access",
        refresh: "login-again-refresh",
        expires: Date.now() + 3_600_000,
      });
      const same = which === "the same profile";
      save({ "anthropic:a": renewing, "anthropic:b": other });
      const manager = createOAuthManager({
        buildApiKey: async (_provider, credential) => credential.access,
        refreshCredential: async () => {
          save({ "anthropic:a": same ? again : renewing, "anthropic:b": same ? other : again });
          return {
            access: "renewed-access",
            refresh: "renewed-refresh",
            expires: Date.now() + 60_000,
          };
        },
        readBootstrapCredential: () => null,
        isRefreshTokenReusedError: () => false,
      });

      const result = await manager.resolveOAuthAccess({
        store: ensureAuthProfileStore(agentDir),
        profileId: "anthropic:a",
        credential: renewing,
        agentDir,
      });

      expect(result?.apiKey).toBe(same ? "login-again-access" : "renewed-access");
      clearRuntimeAuthProfileStoreSnapshots();
      const { profiles } = ensureAuthProfileStore(agentDir);
      expect(profiles).toMatchObject({
        "anthropic:a": { access: same ? "login-again-access" : "renewed-access" },
        "anthropic:b": { access: same ? "other-access" : "login-again-access" },
      });
    },
  );
});

// FORK 2026-12-22 (bug-log `renewed-login-lost`): real files; only the provider's answer is made up.
describe("a login that the provider renews", () => {
  const PROFILE = "anthropic:work";
  let root = "";
  const fileOf = (agent: string) => path.join(root, "agents", agent, "agent", "auth-profiles.json");
  const write = async (agent: string, profiles: Record<string, unknown>) => {
    await fs.mkdir(path.dirname(fileOf(agent)), { recursive: true });
    await fs.writeFile(fileOf(agent), JSON.stringify({ version: 1, profiles }));
  };
  const read = async (agent: string) =>
    JSON.parse(await fs.readFile(fileOf(agent), "utf8")).profiles as AuthProfileStore["profiles"];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "oauth-manager-renewal-"));
    tempDirs.push(root);
    process.env.OPENCLAW_STATE_DIR = root;
    delete process.env.OPENCLAW_AGENT_DIR;
    delete process.env.PI_CODING_AGENT_DIR;
    await write("main", {
      [PROFILE]: createCredential({ provider: "anthropic", expires: Date.now() - 60_000 }),
    });
  });

  let asked: string[] = [];
  async function requestOf(
    agent?: string,
    meanwhile: (key: string) => Promise<void> = async () => {},
  ) {
    const agentDir = agent ? path.dirname(fileOf(agent)) : undefined;
    const store = ensureAuthProfileStore(agentDir);
    asked = [];
    const manager = createOAuthManager({
      buildApiKey: async (_provider, credential) => credential.access,
      refreshCredential: async (credential) => {
        asked.push(credential.refresh);
        // The store tells a changed file by its time, and two writes within some milliseconds have the same one.
        await new Promise((resolve) => setTimeout(resolve, 20));
        await meanwhile(credential.refresh);
        return { access: "renewed", refresh: "renewed", expires: Date.now() + 3_600_000 };
      },
      readBootstrapCredential: () => null,
      isRefreshTokenReusedError: () => false,
    });
    const credential = store.profiles[PROFILE] as OAuthCredential;
    return await manager.resolveOAuthAccess({ store, profileId: PROFILE, credential, agentDir });
  }

  it.each([
    ["taken out", {}],
    ["replaced by a setup token", { type: "token", provider: "anthropic", token: "new" }],
    ["replaced by a key", { type: "api_key", provider: "anthropic", key: "new" }],
  ])("stays as a person left it when it was %s in that time", async (_what, now) => {
    const profiles = "type" in now ? { [PROFILE]: now } : {};
    const access = await requestOf(undefined, () => write("main", profiles));
    expect(await read("main")).toEqual(profiles);
    expect(access?.apiKey).toBe("renewed"); // the request that had begun before
  });

  // The provider takes each key once: what is not saved here logs every agent out.
  it("is saved for the main agent when the agent that asked cannot write its own login file", async () => {
    await write("second", {});
    await fs.writeFile(fileOf("second"), '{ "version": 1, "profiles": { "openai:own": ');
    expect((await requestOf("second"))?.apiKey).toBe("renewed");
    expect((await read("main"))[PROFILE]).toMatchObject({ access: "renewed", refresh: "renewed" });
  });

  it("leaves the login file of the agent that asked as it is, when that is in the old flat format", async () => {
    const flat = '{ "ollama-desk": { "apiKey": "key of desk" } }';
    await write("second", {});
    await fs.writeFile(fileOf("second"), flat);
    expect((await requestOf("second"))?.apiKey).toBe("renewed");
    expect((await read("main"))[PROFILE]).toMatchObject({ access: "renewed", refresh: "renewed" });
    expect(await fs.readFile(fileOf("second"), "utf8")).toBe(flat);
  });

  const login = (access: string, minutes: number) =>
    createCredential({
      provider: "anthropic",
      access,
      refresh: access,
      expires: Date.now() + minutes * 60_000,
    });
  const token = { type: "token", provider: "anthropic", token: "new" };

  // An agent that is left with the copy whose key was used up is logged out at its next request.
  it.each([
    ["second", "main", "a setup token took its place", { [PROFILE]: token }],
    ["second", "main", "another account took its place", { [PROFILE]: login("other", 60) }],
    ["second", "main", "an older copy took its place", { [PROFILE]: login("older", -500) }],
    ["main", "second", "a setup token took its place", { [PROFILE]: token }],
    ["main", "second", "another account took its place", { [PROFILE]: login("other", 60) }],
    ["main", "second", "it was taken out", {}],
  ])("asked for by %s, it reaches %s too when %s in that time", async (asks, other, _what, now) => {
    await write("second", await read("main"));
    await requestOf(asks === "main" ? undefined : asks, () => write(asks, now));
    expect(await read(asks)).toEqual(now);
    expect((await read(other))[PROFILE]).toMatchObject({ access: "renewed", refresh: "renewed" });
  });

  // An agent with one job a day. The main agent renewed the login in between, so the key of the copy is used up.
  it.each([
    ["the main agent's, when that is the newer copy", -5, -500, "main's"],
    ["its own, when that is the newer copy", -500, -5, "second's"],
  ])("is %s, when both have run out", async (_what, ofMain, ofSecond, key) => {
    await write("main", { [PROFILE]: login("main's", ofMain) });
    await write("second", { [PROFILE]: login("second's", ofSecond) });
    expect((await requestOf("second"))?.apiKey).toBe("renewed");
    expect(asked).toEqual([key]);
    expect((await read("main"))[PROFILE]).toMatchObject({ access: "renewed" });
    expect((await read("second"))[PROFILE]).toMatchObject({ access: "renewed" });
  });

  describe("starts from the main agent's newer copy, and", () => {
    const failsWith = (reason: string) =>
      requestOf("second", async (key) => {
        if (key === "main's") {
          throw new Error(reason);
        }
      });

    beforeEach(async () => {
      await write("main", { [PROFILE]: login("main's", -5) });
      await write("second", { [PROFILE]: login("second's", -500) });
    });

    // The second agent can have been signed in by itself with the same account: its key is no copy, and may be good.
    it("goes on with the agent's own, when the provider refuses the main agent's", async () => {
      expect((await failsWith('{"error":"invalid_grant"}'))?.apiKey).toBe("renewed");
      expect(asked).toEqual(["main's", "second's"]);
      expect((await read("main"))[PROFILE]).toMatchObject({ access: "renewed" });
    });

    // It can as well be an old copy. A provider that sees a used-up key again may end the login for every agent.
    it("leaves the agent's own alone, when nothing says that the main agent's was refused", async () => {
      await expect(failsWith("fetch failed")).rejects.toThrow("fetch failed");
      expect(asked).toEqual(["main's"]);
    });
  });

  it("does not take the place of the login that a person has just made in the main agent", async () => {
    await write("second", await read("main"));
    const own = { [PROFILE]: login("of a person", 50) }; // runs out some minutes before the renewed one
    await requestOf("second", () => write("main", own));
    expect(await read("main")).toEqual(own);
    expect((await read("second"))[PROFILE]).toMatchObject({ access: "renewed" });
  });

  it("reaches an agent with an older copy too, when the main agent has no place for it", async () => {
    await write("second", { [PROFILE]: login("older", -500) });
    await write("third", {
      [PROFILE]: createCredential({ ...login("other", -500), email: "b@example.com" }),
    });
    const other = await read("third");
    await requestOf(undefined, () => write("main", { [PROFILE]: token }));
    expect((await read("second"))[PROFILE]).toMatchObject({ access: "renewed" });
    expect(await read("third")).toEqual(other); // another account's
  });

  it("reaches an agent whose folder is elsewhere, when the main agent has no place for it", async () => {
    const agentDir = path.join(root, "agents-of-mine", "second");
    const file = path.join(agentDir, "auth-profiles.json");
    const profiles = await read("main");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, profiles }));
    // As the start of the gateway does with the folder of every agent in the settings.
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store: { version: 1, profiles } }]);
    // As it does after every change of a login.
    clearRuntimeAuthProfileStoreSnapshots();
    await requestOf(undefined, () => write("main", { [PROFILE]: token }));
    expect(JSON.parse(await fs.readFile(file, "utf8")).profiles[PROFILE]).toMatchObject({
      access: "renewed",
    });
  });

  it.skipIf(process.getuid?.() === 0).each(["second", "main"])(
    "asked for by %s, it reaches a third agent when the login file of the main agent cannot be written",
    async (asks) => {
      await write("second", await read("main"));
      await write("third", await read("main"));
      const mounted = path.join(root, "mounted");
      await fs.mkdir(mounted);
      await fs.rename(fileOf("main"), path.join(mounted, "logins.json"));
      await fs.symlink(path.join(mounted, "logins.json"), fileOf("main"));
      await fs.chmod(path.join(mounted, "logins.json"), 0o400);
      await fs.chmod(mounted, 0o500);
      try {
        const request = requestOf(asks === "main" ? undefined : asks);
        await (asks === "main" ? expect(request).rejects.toThrow("EACCES") : request);
        expect((await read("third"))[PROFILE]).toMatchObject({ access: "renewed" });
      } finally {
        await fs.chmod(mounted, 0o700);
      }
    },
  );

  it("does not come back to the main agent, where it was taken out while another agent renewed its copy", async () => {
    await write("second", await read("main"));
    await requestOf("second", () => write("main", {}));
    expect(await read("main")).toEqual({});
    expect((await read("second"))[PROFILE]).toMatchObject({ access: "renewed" });
  });

  // Nothing keeps root from writing.
  it.skipIf(process.getuid?.() === 0)(
    "the main agent's fresh login serves an agent whose own folder cannot be written",
    async () => {
      await write("main", { [PROFILE]: login("fresh", 60) });
      await write("second", { [PROFILE]: login("older", -500) });
      const folder = path.dirname(fileOf("second"));
      await fs.chmod(folder, 0o500);
      try {
        expect((await requestOf("second"))?.apiKey).toBe("fresh");
      } finally {
        await fs.chmod(folder, 0o700);
      }
    },
  );
});
