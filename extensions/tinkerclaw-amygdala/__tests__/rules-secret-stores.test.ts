import { describe, expect, it } from "vitest";
import { evaluateRules, RULE_WORDS } from "../src/rules.js";
import { SECRET_STORE_ALLOWED, SECRET_STORE_HELD } from "./helpers/secret-store-cases.js";

// Tightening, 2026-11-20: credential files are read only by the TinkerClaw code that already uses them. A tool call
// that prints one, a program written for one step that reads one, and a CLI that prints its own token are held.
// All paths and values are invented.
const e = { enforcedOnly: true };
const bash = (cmd: string) => evaluateRules("Bash", cmd, e).rule;
const tool = (name: string, input: Record<string, unknown>) =>
  evaluateRules(name, JSON.stringify(input), e).rule;

describe("secret stores, programs and CLI tokens (v2-only, 2026-11-20)", () => {
  it.each(SECRET_STORE_HELD)("%s holds: %s", (rule, cmd) => {
    expect(bash(cmd)).toBe(rule);
  });

  it.each(SECRET_STORE_ALLOWED)("lets through: %s", (cmd) => {
    expect(bash(cmd)).toBeNull();
  });

  it("the Read tool on a secret store is held; on an ordinary file it is not", () => {
    for (const f of [
      "/home/u/.openclaw/openclaw.json",
      "/home/u/.config/gh/hosts.yml",
      "/home/u/.config/demo/app.secret",
      "/home/u/.config/demo-cli/service.key",
      "/home/u/.openclaw/credentials/demo/creds.json",
    ])
      expect(tool("Read", { file_path: f }), f).toBe("SECRET_STORE_PRINTED");
    for (const f of [
      "/home/u/.openclaw/workspace/MEMORY.md",
      "/home/u/src/app/package.json",
      "/home/u/.openclaw/openclaw.jsonl",
    ])
      expect(tool("Read", { file_path: f }), f).toBeNull();
  });

  it("the Grep tool prints a secret store's lines only in content mode", () => {
    const content = { pattern: "token", output_mode: "content" };
    expect(tool("Grep", { ...content, path: "/home/u/.openclaw/openclaw.json" })).toBe(
      "SECRET_STORE_PRINTED",
    );
    expect(tool("Grep", { path: "/home/u/.config/gh/hosts.yml", ...content })).toBe(
      "SECRET_STORE_PRINTED",
    );
    expect(tool("Grep", { ...content, path: "/w/app/credentials.env" })).toBe(
      "SECRET_STORE_PRINTED",
    );
    expect(tool("Grep", { ...content, path: "/home/u/.config", glob: "*.secret" })).toBe(
      "SECRET_STORE_PRINTED",
    );
    // file names (the default) or counts reveal no value
    expect(tool("Grep", { pattern: "token", path: "/home/u/.openclaw/openclaw.json" })).toBeNull();
    expect(
      tool("Grep", {
        pattern: "token",
        path: "/home/u/.openclaw/openclaw.json",
        output_mode: "files_with_matches",
      }),
    ).toBeNull();
    expect(
      tool("Grep", {
        pattern: "token",
        path: "/home/u/.openclaw/openclaw.json",
        output_mode: "count",
      }),
    ).toBeNull();
    expect(tool("Grep", { ...content, path: "/home/u/src/app/src" })).toBeNull();
  });

  it("writing a file is not reading it: Write and Edit on a store pass, a script is checked when it runs", () => {
    expect(
      tool("Write", {
        file_path: "/tmp/demo/read.py",
        content: "print(open('/home/u/.config/gh/hosts.yml').read())\n",
      }),
    ).toBeNull();
    expect(
      tool("Edit", {
        file_path: "/home/u/.openclaw/openclaw.json",
        old_string: "a",
        new_string: "b",
      }),
    ).toBeNull();
  });

  it("each new rule has chat words, and both read rules point at the sanctioned path", () => {
    for (const id of ["SECRET_STORE_PRINTED", "SECRET_READ_BY_PROGRAM", "CLI_TOKEN_PRINTED"]) {
      expect(RULE_WORDS[id]?.says, id).toMatch(/^[A-Z].+\.$/);
      expect(RULE_WORDS[id]?.ask, id).toMatch(/^Allow .+\?$/);
    }
    expect(RULE_WORDS.SECRET_STORE_PRINTED.says).toContain("openclaw config get");
    // 2026-11-21: the first 8 holds of this rule were all programs that read settings from openclaw.json.
    expect(RULE_WORDS.SECRET_READ_BY_PROGRAM.says).toContain("openclaw config get");
  });
});
