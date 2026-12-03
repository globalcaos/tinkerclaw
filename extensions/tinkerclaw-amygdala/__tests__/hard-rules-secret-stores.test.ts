import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serializeRules } from "../src/rules.js";
import { SECRET_STORE_ALLOWED, SECRET_STORE_HELD } from "./helpers/secret-store-cases.js";

// 2026-11-20: the same cases through the pre-execution hook, with the whole compiled rule list. The hook also reads
// the program file a command runs with an interpreter, when that file changed in the last day.

const HOOK = join(__dirname, "..", "hooks", "hard-rules.mjs");
const dir = mkdtempSync(join(tmpdir(), "aegis-secret-"));
const policy = join(dir, "policy.json");
writeFileSync(policy, JSON.stringify({ rules: serializeRules() }));

const fresh = join(dir, "read-login.py");
writeFileSync(
  fresh,
  "from pathlib import Path\nprint((Path.home() / '.config/gh/hosts.yml').read_text())\n",
);
const freshNode = join(dir, "dump.mjs");
writeFileSync(
  freshNode,
  "import { readFileSync } from 'node:fs';\nconsole.log(readFileSync(process.env.HOME + '/.openclaw/openclaw.json', 'utf8'));\n",
);
const harmless = join(dir, "report.py");
writeFileSync(harmless, "print('hello')\n");
// A program that has not changed for days is not one the agent just wrote.
const old = join(dir, "old-tool.py");
writeFileSync(old, "print(open('/home/u/.config/gh/hosts.yml').read())\n");
const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000);
utimesSync(old, threeDaysAgo, threeDaysAgo);

function decide(tool: string, input: Record<string, unknown>, cwd?: string): "deny" | "allow" {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, ...(cwd ? { cwd } : {}) }),
    env: { ...process.env, AMYGDALA_POLICY_PATH: policy, AMYGDALA_DATA_DIR: dir },
    encoding: "utf-8",
    timeout: 15_000,
  });
  return /"permissionDecision"\s*:\s*"deny"/.test(r.stdout) ? "deny" : "allow";
}

// 2026-11-22: an installed skill or TinkerClaw's own code is the product, not a program written for one step, even
// on the day an agent edits it (an edit to the job starter held every job launch for a day).
const fakeHome = mkdtempSync(join(tmpdir(), "aegis-home-"));
const skillDir = join(fakeHome, ".claude", "skills", "demo-jobs", "scripts");
mkdirSync(skillDir, { recursive: true });
const skillProgram = join(skillDir, "starter.mjs");
writeFileSync(skillProgram, readFileSync(freshNode, "utf8"));

function decideAsHome(command: string): "deny" | "allow" {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    env: { ...process.env, HOME: fakeHome, AMYGDALA_POLICY_PATH: policy, AMYGDALA_DATA_DIR: dir },
    encoding: "utf-8",
    timeout: 15_000,
  });
  return /"permissionDecision"\s*:\s*"deny"/.test(r.stdout) ? "deny" : "allow";
}

describe("hard-rules hook: secret stores, programs and CLI tokens (2026-11-20)", () => {
  it("a freshly edited program inside an installed skill runs; the same program elsewhere is still denied", () => {
    expect(decideAsHome(`node ${skillProgram} run --id x`)).toBe("allow");
    expect(decideAsHome(`node ${freshNode}`)).toBe("deny");
  });

  it.each(SECRET_STORE_HELD)("%s is denied: %s", (_rule, command) => {
    expect(decide("Bash", { command })).toBe("deny");
  });

  it.each(SECRET_STORE_ALLOWED)("allowed: %s", (command) => {
    expect(decide("Bash", { command })).toBe("allow");
  });

  it("a program the agent just wrote that reads a credential file is denied when it runs", () => {
    expect(decide("Bash", { command: `python3 ${fresh}` })).toBe("deny");
    expect(decide("Bash", { command: `cd /tmp && node ${freshNode} | head` })).toBe("deny");
    expect(decide("Bash", { command: "python3 read-login.py" }, dir)).toBe("deny");
  });

  it("a fresh program that names no credential file runs, and so does an old one", () => {
    expect(decide("Bash", { command: `python3 ${harmless}` })).toBe("allow");
    expect(decide("Bash", { command: `python3 ${old}` })).toBe("allow");
    // reading the program is not running it
    expect(decide("Bash", { command: `cat ${fresh}` })).toBe("allow");
  });

  it("the Read and Grep tools on a secret store are denied; names-only Grep and other files are not", () => {
    expect(decide("Read", { file_path: "/home/u/.openclaw/openclaw.json" })).toBe("deny");
    expect(decide("Read", { file_path: "/home/u/.config/gh/hosts.yml" })).toBe("deny");
    expect(decide("Read", { file_path: "/home/u/.config/demo/app.secret" })).toBe("deny");
    expect(decide("Read", { file_path: "/home/u/.config/demo-cli/service.key" })).toBe("deny");
    expect(
      decide("Grep", {
        pattern: "token",
        path: "/home/u/.openclaw/openclaw.json",
        output_mode: "content",
      }),
    ).toBe("deny");
    expect(decide("Grep", { pattern: "token", path: "/home/u/.openclaw/openclaw.json" })).toBe(
      "allow",
    );
    expect(decide("Read", { file_path: "/home/u/.openclaw/workspace/MEMORY.md" })).toBe("allow");
  });

  it("writing a store or a program is not reading it", () => {
    expect(
      decide("Edit", {
        file_path: "/home/u/.openclaw/openclaw.json",
        old_string: "a",
        new_string: "b",
      }),
    ).toBe("allow");
    expect(
      decide("Write", {
        file_path: join(dir, "new.py"),
        content: "print(open('/home/u/.config/gh/hosts.yml').read())\n",
      }),
    ).toBe("allow");
  });
});
