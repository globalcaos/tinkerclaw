/**
 * A request that names a place the work does not live in (2026-11-25).
 *
 * What it is for: a request names where something should go ("open a PR on GitLab", "push it to Bitbucket"). When the
 * repository in question has no remote on that host, and its remotes are all on another one, the name is a likely
 * slip: dictation, habit, a second forge the owner also uses. The words then carry one meaning and the evidence another,
 * and the agent should notice before it builds anything on the named host.
 *
 * How it was derived: an owner asked for a clone's change to come back "as a PR into GitLab". The repository the clone
 * runs, its upstream, the request skill that clones use and the nightly check that reads their requests all live on
 * GitHub; "PR" is GitHub's word (GitLab says merge request). The agent took the host literally and built a private
 * GitLab inbox, a deploy key and a poller. A day later the owner asked why it was GitLab at all, and the work was undone.
 *
 * What it does not do: decide. It only lists the clashes; the judge question `named-place-clash` is then asked whether
 * the conversation explains them (a new project the owner wants created there, a mirror he asked for). Only then does the
 * reading procedure open: readings, a pick, two sources, nothing changed until it settles.
 *
 * What would change it: verdicts on `named-place-clash`. A host whose name keeps flagging as noise leaves `FORGES`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

/** Code hosts a request can name, with the words that name them and the URL that marks a remote there. */
export const FORGES: readonly { id: string; words: RegExp; url: RegExp }[] = [
  { id: "github", words: /\bgit\s?hub\b/i, url: /github\.com[:/]/i },
  { id: "gitlab", words: /\bgit\s?lab\b/i, url: /gitlab\.com[:/]|^gitlab[\w.-]*:/i },
  { id: "bitbucket", words: /\bbit\s?bucket\b/i, url: /bitbucket\.org[:/]/i },
  { id: "codeberg", words: /\bcodeberg\b/i, url: /codeberg\.org[:/]/i },
  { id: "sourcehut", words: /\bsource\s?hut\b|\bsr\.ht\b/i, url: /sr\.ht[:/]/i },
];

/** The remote URLs in a checkout's `.git/config`. A linked worktree's `.git` file points at the main one. */
export function remoteUrls(root: string): string[] {
  try {
    let git = path.join(root, ".git");
    if (!existsSync(git)) return [];
    if (!existsSync(path.join(git, "config"))) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"));
      if (!m) return [];
      git = path.resolve(root, m[1].trim(), "..", "..");
    }
    const cfg = readFileSync(path.join(git, "config"), "utf8");
    return [...cfg.matchAll(/^\s*url\s*=\s*(\S+)/gm)].map((m) => m[1]);
  } catch {
    return [];
  }
}

/** Checkouts under `<home>/src` whose folder name the text names as a word ("sprintpaper", "tinkerclaw"). */
export function namedCheckouts(text: string, home: string): string[] {
  const src = path.join(home, "src");
  let names: string[];
  try {
    names = readdirSync(src);
  } catch {
    return [];
  }
  const lower = text.toLowerCase();
  return names
    .filter((n) => n.length >= 4 && !/^\./.test(n))
    .filter((n) =>
      new RegExp(
        `(?<![\\w-])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`,
      ).test(lower),
    )
    .map((n) => path.join(src, n));
}

export interface PlaceClash {
  /** The host the request names. */
  named: string;
  /** The repository (folder name) in view, and the hosts its remotes are on. */
  repo: string;
  livesOn: string[];
}

/**
 * The hosts the request names that no repository in view has a remote on, while one of them has remotes elsewhere.
 * `repos` are the checkouts in view: the agent's own and those the request or conversation names. A repository with a
 * remote on the named host, anywhere among them, clears the name: the request can mean that one.
 */
export function placeClashes(request: string, repos: readonly string[]): PlaceClash[] {
  const named = FORGES.filter((f) => f.words.test(request));
  if (named.length === 0) return [];
  const seen = repos
    .map((r) => ({ repo: path.basename(r), urls: remoteUrls(r) }))
    .filter((r) => r.urls.length > 0);
  if (seen.length === 0) return [];
  const hostsOf = (urls: string[]): string[] =>
    FORGES.filter((f) => urls.some((u) => f.url.test(u))).map((f) => f.id);
  const out: PlaceClash[] = [];
  for (const f of named) {
    if (seen.some((r) => hostsOf(r.urls).includes(f.id))) continue;
    const other = seen.find((r) => hostsOf(r.urls).length > 0);
    if (other) out.push({ named: f.id, repo: other.repo, livesOn: hostsOf(other.urls) });
  }
  return out;
}

/** One line per clash, the form the judge and the note read: `gitlab (tinkerclaw lives on github)`. */
export function clashLines(clashes: readonly PlaceClash[]): string[] {
  return clashes.map((c) => `${c.named} (${c.repo} lives on ${c.livesOn.join(", ")})`);
}
