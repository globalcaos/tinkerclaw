import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reposOf, searchHistory } from "./history.js";

const FACT = "600111222";
let repo: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd: repo,
    stdio: "pipe",
  });

/** Commits one note that holds the fact, in `folder` of the repo. */
function commitNote(folder: string, name = "note.md") {
  mkdirSync(join(repo, folder), { recursive: true });
  writeFileSync(join(repo, folder, name), `the number is ${FACT}\n`);
  git("add", "-A");
  git("commit", "-qm", `note in ${folder}`);
}

async function commitsUnder(path: string, topGlob?: string): Promise<number | null> {
  const repos = await reposOf([{ path: join(repo, path), isFile: false, topGlob }]);
  expect([...repos.keys()]).toEqual([repo]);
  const [found] = await searchHistory({ repos, literals: [FACT], posix: FACT });
  return found.commits;
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "forget-history-")));
  git("init", "-q");
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("searchHistory", () => {
  it.each(["notes[1]", "notes*", "what?"])("searches the folder %s itself", async (folder) => {
    commitNote(folder);
    expect(await commitsUnder(folder)).toBe(1);
    expect(await commitsUnder(folder, "*.md")).toBe(1);
  });

  it("does not search the folders a bracket would match as a pattern", async () => {
    mkdirSync(join(repo, "notes[12]"));
    commitNote("notes1");
    commitNote("notes2");
    expect(await commitsUnder("notes[12]")).toBe(0);
    expect(await commitsUnder("notes[12]", "*.md")).toBe(0);
  });

  it("keeps the top-level filter to the folder's own files", async () => {
    commitNote("ws");
    commitNote("ws/deeper");
    commitNote("ws", "data.json");
    expect(await commitsUnder("ws", "*.md")).toBe(1);
    expect(await commitsUnder("ws")).toBe(3);
  });
});
