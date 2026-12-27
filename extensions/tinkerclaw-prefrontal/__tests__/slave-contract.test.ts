import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chainRoleOf, slaveContractBlock, slaveContractFor } from "../slave-contract.js";

// The shape the page writes to ~/.openclaw/data/tinker-ui-state.json (copied from the live desk file,
// 2026-12-01): tab ids in the chain, live keys on the tabs, keys snapshotted on link.
const state = {
  tabs: [
    { id: "tab-m", sessionKey: "agent:main:tinker:mx4ghocd" },
    { id: "tab-s", sessionKey: "agent:main:tinker:mx5slave" },
  ],
  choices: {
    "loop:chains": JSON.stringify([
      { master: "tab-m", slave: "tab-s", color: 0, masterKey: "agent:main:tinker:old" },
      // a closed pair: no open tab, found by the keys it stored
      {
        master: "tab-gone",
        slave: "tab-gone2",
        color: 1,
        masterKey: "tinker:closedm",
        slaveKey: "tinker:closeds",
      },
    ]),
  },
};

describe("chainRoleOf", () => {
  it("names the master by the tab's live key, over the stored snapshot", () => {
    expect(chainRoleOf(state, "agent:main:tinker:mx4ghocd")).toEqual({
      role: "master",
      partnerKey: "agent:main:tinker:mx5slave",
    });
    expect(chainRoleOf(state, "agent:main:tinker:old")).toBeUndefined();
  });
  it("names the slave", () => {
    expect(chainRoleOf(state, "agent:main:tinker:mx5slave")?.role).toBe("slave");
  });
  it("finds a closed pair by its stored bare keys", () => {
    expect(chainRoleOf(state, "agent:main:tinker:closedm")).toEqual({
      role: "master",
      partnerKey: "agent:main:tinker:closeds",
    });
  });
  it("passes over an empty key, on the tab or in the chain", () => {
    const desk = (liveKey: string, savedKey: string) => ({
      tabs: [
        { id: "m", sessionKey: "tinker:master" },
        { id: "s", sessionKey: liveKey },
      ],
      choices: {
        "loop:chains": JSON.stringify([{ master: "m", slave: "s", slaveKey: savedKey }]),
      },
    });
    expect(chainRoleOf(desk("", "tinker:slave"), "tinker:master")).toEqual({
      role: "master",
      partnerKey: "agent:main:tinker:slave",
    });
    expect(chainRoleOf(desk(" ", ""), "tinker:master")).toBeUndefined();
  });
  it("is undefined for an unchained chat or a corrupt list", () => {
    expect(chainRoleOf(state, "agent:main:main")).toBeUndefined();
    expect(chainRoleOf({ choices: { "loop:chains": "not json" } }, "x")).toBeUndefined();
  });
});

describe("slaveContractBlock", () => {
  it("tells the master to load the skill and the slave to work in parallel", () => {
    const m = slaveContractBlock(
      { role: "master", partnerKey: "agent:main:tinker:s" },
      "/p/SKILL.md",
    );
    expect(m).toContain("MASTER");
    expect(m).toContain("Read /p/SKILL.md");
    const s = slaveContractBlock(
      { role: "slave", partnerKey: "agent:main:tinker:m" },
      "/p/SKILL.md",
    );
    expect(s).toContain("IN PARALLEL");
    expect(slaveContractBlock(undefined, "/p")).toBe("");
  });
});

describe("slaveContractFor", () => {
  it("reads the desk file, and stays silent without the skill file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slave-contract-"));
    const desk = path.join(dir, "desk.json");
    const skill = path.join(dir, "SKILL.md");
    fs.writeFileSync(desk, JSON.stringify(state));
    expect(slaveContractFor("agent:main:tinker:mx4ghocd", desk, skill)).toBe("");
    fs.writeFileSync(skill, "# skill");
    expect(slaveContractFor("agent:main:tinker:mx4ghocd", desk, skill)).toContain("MASTER");
    expect(slaveContractFor("agent:main:tinker:mx4ghocd", path.join(dir, "none.json"), skill)).toBe(
      "",
    );
    fs.rmSync(dir, { recursive: true });
  });
});
