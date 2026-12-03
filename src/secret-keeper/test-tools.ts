// Secret Keeper turn 09: where the tests find the `age` programs, and what happens when they are missing.
// A proof must not skip without saying so. The test runner replaces HOME, so `~/.local/bin` alone is not enough.
// Lookup order: AGE_BIN (and age-keygen beside it), /opt/keeper/bin, PATH, then the REAL home from the passwd entry
// (os.userInfo() reads passwd, not $HOME). Missing tools FAIL the suite with a clear message, unless
// KEEPER_ALLOW_SKIP=1 is set, which turns the failure into a visible skip.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function realHome(): string | undefined {
  try {
    return os.userInfo().homedir;
  } catch {
    return undefined;
  }
}

export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = env.AGE_BIN
    ? name === "age"
      ? env.AGE_BIN
      : path.join(path.dirname(env.AGE_BIN), name)
    : undefined;
  const onPath = (env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.join(d, name));
  const home = realHome();
  const candidates = [
    fromEnv,
    path.join("/opt/keeper/bin", name),
    ...onPath,
    home ? path.join(home, ".local/bin", name) : undefined,
  ];
  return candidates.find((p): p is string => Boolean(p) && fs.existsSync(p as string));
}

export type ToolCheck = {
  /** every program found, by name */
  found: Record<string, string>;
  /** names that were not found */
  missing: string[];
  /** true only when something is missing AND KEEPER_ALLOW_SKIP=1 */
  skip: boolean;
  /** the error to throw when something is missing and skipping is not allowed */
  message: string;
};

export function checkTools(
  names: string[],
  opts: { openssl?: boolean; env?: NodeJS.ProcessEnv } = {},
): ToolCheck {
  const env = opts.env ?? process.env;
  const found: Record<string, string> = {};
  const missing: string[] = [];
  for (const n of names) {
    const p = findProgram(n, env);
    if (p) found[n] = p;
    else missing.push(n);
  }
  if (opts.openssl && spawnSync("openssl", ["version"]).status !== 0) missing.push("openssl");
  const allowed = env.KEEPER_ALLOW_SKIP === "1";
  const message =
    missing.length === 0
      ? ""
      : `secret-keeper proof cannot run: ${missing.join(", ")} not found (looked in AGE_BIN, /opt/keeper/bin, PATH, ` +
        `the real home's .local/bin). Install it or set AGE_BIN; set KEEPER_ALLOW_SKIP=1 to skip on purpose.`;
  return { found, missing, skip: missing.length > 0 && allowed, message };
}
