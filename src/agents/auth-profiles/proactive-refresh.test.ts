import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startProactiveOAuthRefresh } from "./proactive-refresh.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStoreForSecretsRuntime,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "./store.js";

// Real store and real files; only the provider's answer is made up.
const WORK = "anthropic:work";
const HOME = "anthropic:home";

const login = (name: string, expiresInMin: number) => ({
  type: "oauth",
  provider: "anthropic",
  access: name,
  refresh: `refresh of ${name}`,
  expires: Date.now() + expiresInMin * 60_000,
});

describe("the refresh loop", () => {
  let state = "";
  let storePath = "";
  let loop: { stop: () => void } | undefined;

  beforeEach(() => {
    state = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-refresh-"));
    vi.stubEnv("HOME", state);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    storePath = path.join(state, "agents", "main", "agent", "auth-profiles.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
  });

  afterEach(() => {
    loop?.stop();
    clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(state, { recursive: true, force: true });
  });

  const save = (profiles: Record<string, unknown>) =>
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles }));
  const stored = () => {
    const { profiles } = JSON.parse(fs.readFileSync(storePath, "utf8"));
    return { work: profiles[WORK].access, home: profiles[HOME].access };
  };

  const credentialFile = () => path.join(state, ".openclaw", "credentials", "anthropic-work.json");
  const saveCredentialFile = (from: ReturnType<typeof login>) => {
    fs.mkdirSync(path.dirname(credentialFile()), { recursive: true });
    const claudeAiOauth = {
      accessToken: from.access,
      refreshToken: from.refresh,
      expiresAt: from.expires,
    };
    fs.writeFileSync(credentialFile(), JSON.stringify({ claudeAiOauth }));
  };
  const inCredentialFile = () =>
    JSON.parse(fs.readFileSync(credentialFile(), "utf8")).claudeAiOauth.accessToken;

  /** Runs one round of the loop; `meanwhile` happens while the provider renews that login. */
  async function round(meanwhile: Record<string, () => void> = {}): Promise<void> {
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const name = JSON.parse(init.body).refresh_token.replace("refresh of ", "");
      meanwhile[name]?.();
      return Response.json({
        access_token: `${name}, renewed`,
        refresh_token: `refresh of ${name}, renewed`,
        expires_in: 28_800,
      });
    });
    loop = startProactiveOAuthRefresh();
    // `home` is the last profile of the round.
    await vi.waitFor(() => expect(stored().home).toBe("home, renewed"), { timeout: 5000 });
  }

  it("renews a login that is about to end and leaves the others alone", async () => {
    save({ [WORK]: login("work", 300), [HOME]: login("home", 5) });
    await round();
    expect(stored()).toEqual({ work: "work", home: "home, renewed" });
  });

  it("keeps a login that was made while the provider renewed the old one of the same profile", async () => {
    const newLogin = login("new account", 480);
    save({ [WORK]: login("old account", 5), [HOME]: login("home", 5) });
    await round({
      "old account": () => {
        save({ [WORK]: newLogin, [HOME]: login("home", 5) });
        saveCredentialFile(newLogin);
      },
    });
    expect(stored().work).toBe("new account");
    expect(inCredentialFile()).toBe("new account");
  });

  it("keeps a login that another program wrote into the credential file in that time", async () => {
    save({ [WORK]: login("old account", 5), [HOME]: login("home", 5) });
    saveCredentialFile(login("old account", 5));
    await round({ "old account": () => saveCredentialFile(login("new account", 480)) });
    expect(inCredentialFile()).toBe("new account");

    // The next round takes it from there into the store.
    loop?.stop();
    loop = startProactiveOAuthRefresh();
    await vi.waitFor(() => expect(stored().work).toBe("new account"), { timeout: 5000 });
  });

  it("keeps a login that was made while the provider renewed another profile", async () => {
    save({ [WORK]: login("old account", 300), [HOME]: login("home", 5) });
    await round({
      home: () => save({ [WORK]: login("new account", 480), [HOME]: login("home", 5) }),
    });
    expect(stored().work).toBe("new account");
  });

  it("does not write an old copy from memory over a login that is newer on disk", async () => {
    save({ [WORK]: login("old account", 300), [HOME]: login("home", 5) });
    replaceRuntimeAuthProfileStoreSnapshots([{ store: loadAuthProfileStoreForSecretsRuntime() }]);
    save({ [WORK]: login("new account", 480), [HOME]: login("home", 5) });
    await round();
    expect(stored().work).toBe("new account");
  });
});
