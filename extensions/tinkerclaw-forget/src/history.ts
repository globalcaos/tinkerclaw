/**
 * Old versions in git, and the copies git has already sent elsewhere.
 *
 * A redacted note is clean at HEAD, but every commit that once held the fact still holds it, and
 * a remote keeps whatever was pushed. Rewriting history is a separate, deliberate act (it changes
 * every later commit id and needs a force-push), so this module only counts: which commits still
 * hold it, which remotes have them. The receipt lists both as out of reach.
 *
 * `git log -S` takes the fact as an argument, so for the few seconds the search runs it is visible
 * to `ps` on this machine. `--no-renames` matters: with rename detection, one repo took 112 s;
 * without it, 11 s (measured 2026-10-25, 583 commits).
 */

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 16 << 20;

export type RepoHistory = {
  repo: string;
  /** Commits whose diff adds or removes the fact; null when the search did not finish. */
  commits: number | null;
  remotes: string[];
  error?: string;
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    // Its words are read below. LC_ALL would also change how it compares accented letters.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LANGUAGE: "en" },
  });
  return stdout;
}

type GitError = { killed?: boolean; code?: unknown; stderr?: string };

/** Git's own reason, never the error's message: that is the command line, with the fact in it. */
function reasonOf({ killed, code, stderr }: GitError): string {
  return killed
    ? `the history search did not finish in ${GIT_TIMEOUT_MS / 1000} s`
    : `git log failed: ${/^fatal: (.+)/m.exec(stderr ?? "")?.[1] ?? String(code)}`;
}

/** Where the repository around `dir` begins, or null when there is none. */
async function repoAround(dir: string): Promise<string | null> {
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim() || null;
  } catch (err) {
    // A mirror has no work tree, and git refuses the repository of another user: the search
    // finds its way in the first, and reports the second.
    const { code, stderr = "" } = err as GitError;
    return code === "ENOENT" || stderr.includes("not a git repository") ? null : dir;
  }
}

/**
 * The repos that hold any of `paths`, each with its pathspecs. A folder swept only at its top
 * level (`topGlob`, e.g. the workspace's `*.md`) becomes a glob pathspec: as "." it would make
 * git search the whole repository (60 s and still running on 28,618 commits, 2026-10-25).
 */
export async function reposOf(
  paths: ReadonlyArray<{ path: string; isFile: boolean; topGlob?: string }>,
): Promise<Map<string, string[]>> {
  const repos = new Map<string, string[]>();
  for (const p of paths) {
    const real = await realpath(p.path).catch(() => p.path); // git answers with the folder behind a link
    const top = await repoAround(p.isFile ? dirname(real) : real);
    if (!top) {
      continue;
    }
    const rel = relative(top, real);
    // git reads a plain pathspec as a pattern too, so the folder's own `[`, `*` and `?` are taken
    // literally: `notes[1]` would otherwise search `notes1` and report nothing.
    const spec = p.topGlob
      ? `:(glob)${rel ? `${rel.replace(/[\\*?[\]]/g, "\\$&")}/` : ""}${p.topGlob}`
      : rel
        ? `:(literal)${rel}`
        : ".";
    repos.set(top, [...new Set([...(repos.get(top) ?? []), spec])]);
  }
  return repos;
}

export async function searchHistory(args: {
  repos: ReadonlyMap<string, string[]>;
  literals: readonly string[];
  /** The other ways to write it (FactMatcher.posix). */
  posix: string;
}): Promise<RepoHistory[]> {
  const out: RepoHistory[] = [];
  for (const [repo, pathspecs] of args.repos) {
    const commits = new Set<string>();
    let error: string | undefined;
    // FORK 2026-12-24: last the other spellings (null), which "not present" had left out. That search takes three times
    // as long, so only where the literals are nowhere.
    for (const lit of [...args.literals, null]) {
      if (lit === null && commits.size > 0) {
        break;
      }
      try {
        const stdout = await git(repo, [
          "log",
          "--all",
          "--no-renames",
          "--regexp-ignore-case",
          "--format=%H",
          ...(lit === null ? ["--pickaxe-regex", `-S${args.posix}`] : [`-S${lit}`]),
          "--",
          ...pathspecs,
        ]);
        for (const line of stdout.split("\n")) {
          if (line.trim()) {
            commits.add(line.trim());
          }
        }
      } catch (err) {
        error = reasonOf(err as GitError);
        break;
      }
    }
    let remotes: string[] = [];
    try {
      remotes = (await git(repo, ["remote"]))
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      /* no remotes */
    }
    out.push({ repo, commits: error ? null : commits.size, remotes, error });
  }
  return out;
}
