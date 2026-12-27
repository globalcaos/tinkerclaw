import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readDiff,
  readingSteps,
  readsFilesOnly,
  touchedChecks,
} from "../../scripts/bible/touched-checks.mjs";

// FORK 2026-12-24 — a commit that rewords a line a design check looks for turns the check red. The full gate is no part
// of a merge, so 23 such reds stood on develop unseen (bug-log `design-checks-red-unseen`). This quick pass is what the
// merge tool runs, before and after a merge.

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("touched-checks: which checks only read files", () => {
  it("takes a grep and a Python read, also when a quoted phrase names a program", () => {
    expect(readsFilesOnly(`cd "$R" && grep -qF 'node --test' src/a.ts && test -f src/b.ts`)).toBe(
      true,
    );
    expect(readsFilesOnly(`python3 -c 'b=open("src/a.ts").read(); assert "git" in b'`)).toBe(true);
  });

  it("leaves test runs, programs and checks of the installed build to the full gate", () => {
    expect(readsFilesOnly("grep -q x src/a.ts && node --test scripts/a.test.mjs")).toBe(false);
    expect(readsFilesOnly("openclaw gateway call health | grep -q ok")).toBe(false);
    expect(readsFilesOnly(`python3 -c 'import subprocess; subprocess.run(["ls"])'`)).toBe(false);
    expect(readsFilesOnly("true shared-build; grep -q x dist/index.js")).toBe(false);
  });

  it("takes the reading steps of a check that also runs tests, before and after the run", () => {
    const mixed = `cd "$R" && grep -qF 'a && b' src/a.ts && node --test a.mjs && test -f src/b.ts`;
    expect(readingSteps(mixed)).toBe(`cd "$R" && grep -qF 'a && b' src/a.ts && test -f src/b.ts`);
    const guarded = `f=src/a.ts && grep -q x "$f" && { npx vitest run a || { echo red; exit 1; }; }`;
    expect(readingSteps(guarded)).toBe(`f=src/a.ts && grep -q x "$f"`);
    expect(readingSteps("grep -q x src/a.ts")).toBe("grep -q x src/a.ts");
  });

  it("takes no step when none reads a file, or when a red step need not make the check red", () => {
    expect(readingSteps(`cd "$R" && f=a.mjs && node --test "$f"`)).toBe("");
    expect(readingSteps("grep -q x src/a.ts && node a.mjs || true")).toBe("");
    expect(readingSteps("true shared-build; grep -q x dist/index.js && test -f dist/a.js")).toBe(
      "",
    );
  });
});

describe("touched-checks: which checks a diff can turn", () => {
  const change = (file: string, text: string, cameOrWent = false) => ({ file, cameOrWent, text });
  const picks = (cmd: string, ...changes: ReturnType<typeof change>[]) =>
    touchedChecks([{ page: "a.md", name: "a", cmd, reads: cmd }], changes).length === 1;

  it("picks the check whose phrase stands in a changed line of a file it names", () => {
    const cmd = "d=src && grep -qF 'const WAIT_MS = 20;' $d/watch.ts";
    expect(picks(cmd, change("src/watch.ts", "  const WAIT_MS = 20;\n"))).toBe(true);
    expect(picks(cmd, change("src/watch.ts", "  const OTHER = 1;\n"))).toBe(false);
    expect(picks(cmd, change("docs/note.md", "watch.ts had const WAIT_MS = 20;\n"))).toBe(false);
    expect(picks(cmd, change("src/stopwatch.ts", "const WAIT_MS = 20;\n"))).toBe(false);
  });

  it("reads patterns and the strings inside a Python check too", () => {
    const grepE = `grep -qE '^export function wait[A-Z]\\w+\\(' src/watch.ts`;
    expect(picks(grepE, change("src/watch.ts", "export function waitLong() {\n"))).toBe(true);
    expect(picks(grepE, change("src/watch.ts", "function waitLong() {\n"))).toBe(false);
    const python = `python3 -c 'c=open("src/watch.ts").read(); assert "id=\\"stop\\"" in c'`;
    expect(picks(python, change("src/watch.ts", `<b id="stop">\n`))).toBe(true);
    expect(picks(python, change("src/watch.ts", `<b id="go">\n`))).toBe(false);
  });

  it("picks a check about files when one came or went, and a check that is itself new", () => {
    const listed = `python3 -c 'import glob; assert not glob.glob("scripts/**/*.test.*")'`;
    expect(picks(listed, change("scripts/lib/new.test.mjs", "x\n", true))).toBe(true);
    expect(picks(listed, change("scripts/lib/new.test.mjs", "x\n"))).toBe(false);
    expect(picks("test -f src/gone.ts", change("src/gone.ts", "x\n", true))).toBe(true);
    const added = `    cmd: test -f src/a.ts\n`;
    expect(picks("test -f src/a.ts", change("TINKER_UI_DESIGN_BIBLE/a.md", added))).toBe(true);
    expect(picks("test -f src/a.ts", change("TINKER_UI_DESIGN_BIBLE/b.md", added))).toBe(false);
  });

  it("knows a new check that also runs tests by its whole line", () => {
    const cmd = "grep -q fresh src/a.ts && node --test a.mjs && test -f src/b.ts";
    const checks = [{ page: "a.md", name: "a", cmd, reads: readingSteps(cmd) }];
    const page = change("TINKER_UI_DESIGN_BIBLE/a.md", `    cmd: ${cmd}\n`);
    expect(touchedChecks(checks, [page])).toHaveLength(1);
  });
});

describe("touched-checks on a real checkout", () => {
  const checkout = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "touched-checks-"));
    tmpDirs.push(dir);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull },
      });
    const put = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    };
    const quickPass = (...args: string[]) => {
      git("add", "-A");
      const run = spawnSync(process.execPath, ["scripts/bible/touched-checks.mjs", ...args], {
        input: git("diff", "-U0", "--no-color", "--no-renames", "--cached"),
        env: { ...process.env, BIBLE_DIR: path.join(dir, "TINKER_UI_DESIGN_BIBLE") },
        encoding: "utf8",
        timeout: 30_000,
      });
      return { status: run.status, red: run.stdout.split("\n").filter(Boolean), note: run.stderr };
    };
    put(
      "TINKER_UI_DESIGN_BIBLE/a.md",
      [
        "---",
        "verify:",
        "  - name: the wait is 20 s",
        "    cmd: grep -qF 'const WAIT_S = 20;' src/watch.ts",
        "  - name: was red before",
        "    cmd: grep -qF 'never there' src/other.ts",
        "  - name: the name is 1 and its tests pass",
        "    cmd: grep -qF 'const NAME = 1;' src/watch.ts && node --test never-run-here.test.mjs",
        "---",
        "",
        "# A",
        "",
      ].join("\n"),
    );
    put("src/watch.ts", "// watch\nconst WAIT_S = 20;\nconst NAME = 1;\n");
    put("src/other.ts", "const x = 1;\n");
    put("src/notes.sql", "-- a line that starts like a diff header\nselect 1;\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "base", "--no-verify");
    return { git, put, quickPass };
  };

  it("names the check a reworded line turned red, and no check the change does not reach", () => {
    const { put, quickPass } = checkout();
    put("src/watch.ts", "// watch it\nconst WAIT_S = 20;\nconst NAME = 1;\n");
    expect(quickPass()).toMatchObject({ status: 0, red: [] });
    put("src/watch.ts", "// watch\nconst WAIT_S = 120;\nconst NAME = 1;\n");
    expect(quickPass()).toMatchObject({ status: 0, red: ["a.md: the wait is 20 s"] });
    expect(quickPass("--all").red).toEqual(["a.md: the wait is 20 s", "a.md: was red before"]);
  });

  it("names a check whose reading step went red, and runs none of its tests", () => {
    const { put, quickPass } = checkout();
    put("src/watch.ts", "// watch\nconst WAIT_S = 20;\nconst NAME = 2;\n");
    expect(quickPass()).toMatchObject({
      status: 0,
      red: ["a.md: the name is 1 and its tests pass"],
    });
  });

  it("prints no list when the time was up", () => {
    const { put, quickPass } = checkout();
    put("src/watch.ts", "// watch\nconst WAIT_S = 120;\nconst NAME = 1;\n");
    const late = quickPass("--limit-s", "0");
    expect(late).toMatchObject({ status: 3, red: [] });
    expect(late.note).toContain("time was up after 0 of 1 checks");
  });

  it("reads a diff's files and changed lines, also a removed line that starts like a header", () => {
    const { git, put } = checkout();
    put("src/notes.sql", "select 1;\n");
    put("src/new.ts", "const fresh = 1;\n");
    rmSync(path.join(tmpDirs[0], "src/other.ts"));
    git("add", "-A");
    const diff = git("diff", "-U0", "--no-color", "--no-renames", "--cached");
    expect(readDiff(diff)).toEqual([
      { file: "src/new.ts", cameOrWent: true, text: "const fresh = 1;\n" },
      {
        file: "src/notes.sql",
        cameOrWent: false,
        text: "-- a line that starts like a diff header\n",
      },
      { file: "src/other.ts", cameOrWent: true, text: "const x = 1;\n" },
    ]);
  });
});
