// FORK 2026-12-22 (bug-log `damaged-login-file-overwritten`): a login file with a typo, or half written by another
// program, still holds every login of a person. Real files and the real store; all logins are invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./auth-profiles/constants.js";
import { upsertAuthProfile, upsertAuthProfileWithLock } from "./auth-profiles/profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
} from "./auth-profiles/store.js";
import { markAuthProfileUsed } from "./auth-profiles/usage.js";

const key = (value: string) => ({ type: "api_key" as const, provider: "openai", key: value });
const fileWith = (...names: string[]) =>
  `${JSON.stringify({ version: 1, profiles: Object.fromEntries(names.map((n) => [`openai:${n}`, key(`key of ${n}`)])) }, null, 2)}\n`;
/** As after a slip of the hand: the last braces are gone. */
const cut = (text: string) => text.slice(0, -8);

describe("a login file that cannot be parsed", () => {
  let home = "";
  let mainFile = "";
  let secondDir = "";
  let secondFile = "";

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-damaged-logins-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
    vi.stubEnv("OPENCLAW_AGENT_DIR", undefined);
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    const dirOf = (id: string) => path.join(home, ".openclaw", "agents", id, "agent");
    secondDir = dirOf("second");
    mainFile = path.join(dirOf("main"), "auth-profiles.json");
    secondFile = path.join(secondDir, "auth-profiles.json");
    fs.mkdirSync(dirOf("main"), { recursive: true });
    fs.mkdirSync(secondDir, { recursive: true });
    fs.writeFileSync(mainFile, fileWith("main"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const names = (agentDir?: string) => Object.keys(ensureAuthProfileStore(agentDir).profiles);
  /** What the check of the login files does after a change. */
  const noticed = () => clearRuntimeAuthProfileStoreSnapshots();
  const copies = (file: string) =>
    fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".json.damaged-"));

  it("is not replaced by the main agent's logins when it is only read", () => {
    fs.writeFileSync(secondFile, cut(fileWith("own")));
    expect(names(secondDir)).toEqual(["openai:main"]);
    expect(fs.readFileSync(secondFile, "utf8")).toBe(cut(fileWith("own")));
  });

  it("gets its second half when it was read while another program still wrote it", () => {
    const whole = fileWith("own");
    const fd = fs.openSync(secondFile, "w");
    names(secondDir);
    fs.writeSync(fd, whole.slice(0, 60));
    names(secondDir);
    fs.writeSync(fd, whole.slice(60));
    fs.closeSync(fd);
    noticed();
    expect(names(secondDir)).toEqual(["openai:main", "openai:own"]);
  });

  it("takes no login from a gateway that has read it whole before, and is named in the log once", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    fs.writeFileSync(mainFile, fileWith("main", "backup"));
    names();
    fs.writeFileSync(mainFile, cut(fileWith("main")));
    noticed();
    for (let i = 0; i < 3; i++) {
      expect(names()).toEqual(["openai:main", "openai:backup"]);
    }
    expect(warn).toHaveBeenCalledTimes(1);

    fs.writeFileSync(mainFile, fileWith("main"));
    noticed();
    expect(names()).toEqual(["openai:main"]);
  });

  it("is not written by a program that does not know what was in it", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const damaged = cut(fileWith("main", "backup"));
    fs.writeFileSync(mainFile, damaged);
    const added = { profileId: "openai:new", credential: key("key of new") };
    expect(() => upsertAuthProfile(added)).toThrow(/auth-profiles\.json.*nothing was written/);
    expect(await upsertAuthProfileWithLock(added)).toBeNull();
    expect(fs.readFileSync(mainFile, "utf8")).toBe(damaged);
  });

  it("is written whole again by a gateway that knows its logins, next to a copy", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    names();
    const damaged = cut(fileWith("main", "typed by hand"));
    fs.writeFileSync(mainFile, damaged);
    noticed();
    await upsertAuthProfileWithLock({ profileId: "openai:new", credential: key("key of new") });
    expect(Object.keys(JSON.parse(fs.readFileSync(mainFile, "utf8")).profiles)).toEqual([
      "openai:main",
      "openai:new",
    ]);
    const [copy, ...more] = copies(mainFile);
    expect(more).toEqual([]);
    expect(fs.readFileSync(path.join(path.dirname(mainFile), copy), "utf8")).toBe(damaged);
  });

  // The other program goes on in the file it has opened. One that was put in its place would take that login away.
  it.each([
    ["emptied it", 0],
    ["written the first half", 60],
  ])("is left alone at the end of a turn: another program has only %s so far", async (_, half) => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const store = ensureAuthProfileStore();
    const whole = fileWith("main", "added");
    const fd = fs.openSync(mainFile, "w");
    fs.writeSync(fd, whole.slice(0, half));
    await markAuthProfileUsed({ store, profileId: "openai:main" });
    expect(names()).toEqual(["openai:main"]);
    fs.writeSync(fd, whole.slice(half));
    fs.closeSync(fd);
    noticed();
    expect(names()).toEqual(["openai:main", "openai:added"]);
    expect(ensureAuthProfileStore().usageStats?.["openai:main"]?.lastUsed).toBeGreaterThan(0);
  });

  // Older versions and people wrote it so. No part of the gateway reads it, and `openclaw doctor` converts it.
  it("is one in the old flat format too: it stays as it is until the doctor converts it", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const flat = `${JSON.stringify({ "ollama-desk": { apiKey: "key of desk" } })}\n`;
    fs.writeFileSync(secondFile, flat);
    expect(names(secondDir)).toEqual(["openai:main"]);
    expect(fs.readFileSync(secondFile, "utf8")).toBe(flat);
    const added = { profileId: "openai:new", credential: key("key of new"), agentDir: secondDir };
    expect(await upsertAuthProfileWithLock(added)).toBeNull();
    expect(fs.readFileSync(secondFile, "utf8")).toBe(flat);
  });

  it("is not what a file without logins is: those that a person took out stay out", async () => {
    names();
    fs.writeFileSync(mainFile, "{}\n");
    noticed();
    expect(names()).toEqual([]);
    fs.writeFileSync(mainFile, cut(fileWith("typed by hand")));
    noticed();
    expect(names()).toEqual([]);
    fs.writeFileSync(mainFile, "{}\n");
    await upsertAuthProfileWithLock({ profileId: "openai:new", credential: key("key of new") });
    expect(names()).toEqual(["openai:new"]);
  });

  it("takes a new login when it is empty: there is nothing to lose", async () => {
    fs.writeFileSync(mainFile, "");
    await upsertAuthProfileWithLock({ profileId: "openai:new", credential: key("key of new") });
    expect(names()).toEqual(["openai:new"]);
    expect(copies(mainFile)).toEqual([]);
  });
});
