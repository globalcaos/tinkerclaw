/**
 * FORK 2026-11-21 — the tinkerclaw-core session guards (claude-plugins/tinkerclaw-core/scripts/session-guard).
 * Claude Code hooks that refuse git and shell commands which sweep, discard or misattribute work in a tree
 * several sessions share, record which session edited which file, nudge toward ORCA, and send back a turn
 * that ends on a bare sign-off. They are bash + python3 and each ships a shell test of its own in
 * __tests__; this runs every one of them so the vitest suite catches a regression.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const GUARD_TESTS = path.resolve(
  __dirname,
  "../../claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__",
);
const TESTS = fs
  .readdirSync(GUARD_TESTS)
  .filter((f) => f.endsWith(".sh"))
  .toSorted();

describe("tinkerclaw-core session guards", () => {
  it("ships its shell tests", () => {
    expect(TESTS.length).toBeGreaterThanOrEqual(8);
  });

  for (const file of TESTS) {
    it(`${file} passes`, () => {
      const env = { ...process.env };
      // The guards read the session and the plan client from the environment: a test run from inside a
      // Claude Code session or a chat worker must not inherit them.
      delete env.TC_RPC;
      delete env.GUARD_TC_RPC;
      delete env.CLAUDE_CODE_SESSION_ID;
      delete env.CLAUDE_SESSION_ID;
      delete env.OPENCLAW_STATE_DIR;
      let out = "";
      try {
        out = execFileSync("bash", [path.join(GUARD_TESTS, file)], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 120_000,
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; status?: number };
        throw new Error(`${file} exited ${e.status}:\n${e.stdout ?? ""}${e.stderr ?? ""}`, {
          cause: err,
        });
      }
      expect(out).not.toMatch(/^\s*FAIL\b/m);
    });
  }
});
