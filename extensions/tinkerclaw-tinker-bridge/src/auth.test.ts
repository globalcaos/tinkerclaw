import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkClaudeCredentials } from "./auth.js";

const HOUR = 3_600_000;

let dir: string;
let file: string;

/** The login `claude` writes when somebody logs in, valid until `expiresAt`. */
const logIn = (expiresAt: number) =>
  fs.writeFileSync(
    file,
    JSON.stringify({ claudeAiOauth: { accessToken: "fixture-access-token", expiresAt } }),
  );

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-auth-"));
  file = path.join(dir, ".credentials.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("checkClaudeCredentials", () => {
  // FORK 2026-12-22: `claude setup-token` gives a login that never writes the file.
  it("takes a token in the environment as a login, with no file", () => {
    expect(checkClaudeCredentials(file, { CLAUDE_CODE_OAUTH_TOKEN: "fixture-token" })).toEqual({
      ok: true,
      expiresAt: 0,
      source: "CLAUDE_CODE_OAUTH_TOKEN",
    });
  });

  it("does not look at an expired file when there is a token, which is what claude itself uses then", () => {
    logIn(Date.now() - HOUR);
    expect(checkClaudeCredentials(file, { CLAUDE_CODE_OAUTH_TOKEN: "fixture-token" }).ok).toBe(
      true,
    );
    expect(checkClaudeCredentials(file, {}).ok).toBe(false);
  });

  it("names both ways to log in when there is neither", () => {
    for (const env of [{}, { CLAUDE_CODE_OAUTH_TOKEN: " " }]) {
      const status = checkClaudeCredentials(file, env);
      expect(status).toMatchObject({ ok: false });
      expect((status as { reason: string }).reason).toMatch(
        /run 'claude'.*CLAUDE_CODE_OAUTH_TOKEN/,
      );
    }
  });

  it("takes the login file while it is valid", () => {
    const expiresAt = Date.now() + HOUR;
    logIn(expiresAt);
    expect(checkClaudeCredentials(file, {})).toMatchObject({ ok: true, expiresAt });
  });
});
