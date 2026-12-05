// src/infra/claude-login.ts
//
// FORK 2026-12-04 — which Claude account this machine is on now. A keeper outside the gateway, or a /login, can put
// another account under the same Claude Code login at any time. A limit belongs to the account that hit it, so both
// the cooling store and the tinker bridge have to know which one is in use.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Claude Code's own config. Under vitest only a folder the test names counts, never the operator's. */
function claudeConfigFile(): string | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (dir) {
    return join(dir, ".claude.json");
  }
  return process.env.VITEST ? undefined : join(homedir(), ".claude.json");
}

let cached: { file: string; mtimeMs: number; size: number; id: string | undefined } | undefined;

/**
 * `oauthAccount.accountUuid` (or its e-mail) from Claude Code's config, the block every switch rewrites. Undefined when
 * it cannot be read; every caller treats that as "unknown", never as "another account".
 */
export function liveClaudeLoginId(): string | undefined {
  const file = claudeConfigFile();
  if (!file) {
    return undefined;
  }
  try {
    const st = statSync(file);
    if (cached?.file === file && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.id;
    }
    const acct = (
      JSON.parse(readFileSync(file, "utf8")) as { oauthAccount?: Record<string, unknown> }
    ).oauthAccount;
    const raw = acct?.accountUuid ?? acct?.emailAddress;
    const id = typeof raw === "string" && raw ? raw : undefined;
    cached = { file, mtimeMs: st.mtimeMs, size: st.size, id };
    return id;
  } catch {
    return undefined;
  }
}
