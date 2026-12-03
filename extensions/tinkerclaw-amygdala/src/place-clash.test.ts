// A request that names a code host the repository in view does not live on (2026-11-25).
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clashLines, namedCheckouts, placeClashes } from "./place-clash.js";

const home = mkdtempSync(join(tmpdir(), "place-clash-"));
function repo(name: string, ...urls: string[]): string {
  const dir = join(home, "src", name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(
    join(dir, ".git", "config"),
    urls.map((u, i) => `[remote "r${i}"]\n\turl = ${u}\n`).join(""),
  );
  return dir;
}
const agent = repo(
  "agentclaw",
  "https://github.com/owner/agentclaw.git",
  "https://github.com/up/agentclaw.git",
);
const notes = repo("notesbook", "https://gitlab.com/owner/notesbook.git");

describe("placeClashes", () => {
  it("flags a host the repository in view has no remote on", () => {
    const c = placeClashes("send me a PR of the clone's change into gitlab", [agent]);
    expect(clashLines(c)).toEqual(["gitlab (agentclaw lives on github)"]);
  });
  it("stays quiet when the named host is where the repository lives", () => {
    expect(placeClashes("open a PR on GitHub", [agent])).toEqual([]);
  });
  it("stays quiet when another repository in view lives on the named host", () => {
    expect(placeClashes("push notesbook to GitLab", [agent, notes])).toEqual([]);
  });
  it("stays quiet with no host named, or no repository with remotes", () => {
    expect(placeClashes("send me a PR", [agent])).toEqual([]);
    expect(placeClashes("push it to gitlab", [])).toEqual([]);
  });
});

describe("namedCheckouts", () => {
  it("finds checkouts the text names as a word", () => {
    expect(namedCheckouts("push notesbook to GitLab", home)).toEqual([notes]);
    expect(namedCheckouts("the notesbooks are fine", home)).toEqual([]);
  });
});
