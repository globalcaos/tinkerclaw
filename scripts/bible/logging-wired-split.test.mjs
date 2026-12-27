import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "../test-invariants.mjs";
// Tests for logging.md's NOT WIRED gate (the wired split). Dependency-free; run with:
//   node --test scripts/bible/logging-wired-split.test.mjs
//
// WHY THIS EXISTS: the gate ran one git grep per catalog row and passed the runner's 30 s. It now
// runs one multi-pattern git grep. These tests run the EXACT command from logging.md's frontmatter
// against a small throwaway git repo per case: the split both ways, the double-quoted literal, the
// four roots, the exclusions, and red whenever the scan cannot be trusted.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const loggingMd = readFileSync(path.join(repoRoot, "TINKER_UI_DESIGN_BIBLE/logging.md"), "utf8");
const entry = parseFrontmatter(loggingMd).verify.find((v) =>
  (v.name ?? "").startsWith("every §4 emitter cell that says NOT WIRED"),
);
const CMD = entry?.cmd;
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const scratch = mkdtempSync(path.join(os.tmpdir(), "logging-wired-split-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let seq = 0;

const ROOT_FILLERS = {
  "src/keep.ts": "export {};\n",
  "extensions/keep.ts": "export {};\n",
  "scripts/keep.mjs": "export {};\n",
  "tinker-ui/src/keep.ts": "export {};\n",
};

function catalog(rows) {
  const lines = rows.map(
    ([name, emitter]) =>
      `| \`${name}\` | sample | ${emitter} | f | 1/min | hot | which trend does this row answer? |`,
  );
  return [
    "---",
    "file: logging.md",
    "---",
    "",
    "<!-- catalog:begin -->",
    "| Event | Kind | Emitter | Fields | Cadence | Retention | Question |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...lines,
    "<!-- catalog:end -->",
    "",
  ].join("\n");
}

/**
 * A fresh repo: the catalog, the tracked files (the four roots filled unless overridden with null),
 * then any untracked files. Returns its path.
 */
function fixture({ rows, files = {}, untracked = {} }) {
  const dir = path.join(scratch, `repo-${++seq}`);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  const all = { ...ROOT_FILLERS, ...files, "TINKER_UI_DESIGN_BIBLE/logging.md": catalog(rows) };
  for (const [rel, text] of Object.entries(all)) {
    if (text === null) continue;
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  git(dir, ["add", "-A"]);
  for (const [rel, text] of Object.entries(untracked)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const isolated = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function git(dir, args) {
  execFileSync(REAL_GIT, args, { cwd: dir, env: isolated, stdio: "pipe" });
}

/** Runs the gate's command in `dir`; `fakeGrep` swaps only the `git grep` subcommand for a script. */
function runGate(dir, fakeGrep) {
  let env = isolated;
  if (fakeGrep) {
    const bin = path.join(dir, ".fake-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = grep ]; then\n${fakeGrep}\nfi\nexec "${REAL_GIT}" "$@"\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    env = { ...isolated, PATH: `${bin}:${process.env.PATH}` };
  }
  const r = spawnSync("bash", ["-c", CMD], { cwd: dir, env, encoding: "utf8", timeout: 20_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("the gate's command is in logging.md and is one multi-pattern git grep", () => {
  assert.ok(CMD, "the NOT WIRED verify entry is missing from logging.md");
  assert.match(CMD, /"git", "grep", [^\]]*"-F", "-f", "-"/);
  assert.equal(CMD.match(/"git", "grep"/g).length, 1, "exactly one git grep, never one per row");
});

test("pass: a wired row and a NOT WIRED row agree with the code", () => {
  const dir = fixture({
    rows: [
      ["a.wired", "src/p.ts"],
      ["b.idle", "NOT WIRED — no producer yet"],
    ],
    files: { "src/p.ts": 'emitEvent("a.wired", {});\n' },
  });
  const r = runGate(dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /wired split ok: 1 of 2 rows have a producer/);
});

test("pass: two names on one line both count, in every root", () => {
  const dir = fixture({
    rows: [
      ["a.one", "src/p.ts"],
      ["a.two", "src/p.ts"],
      ["c.ext", "extensions/x"],
      ["d.ui", "tinker-ui/src"],
      ["e.script", "scripts/x"],
    ],
    files: {
      "src/p.ts": 'emit("a.one", "a.two");\n',
      "extensions/x/index.ts": 'emitEvent("c.ext");\n',
      "tinker-ui/src/app.ts": 'req("d.ui");\n',
      "scripts/report.mjs": 'emit("e.script");\n',
    },
  });
  const r = runGate(dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /wired split ok: 5 of 5/);
});

test("red: a row marked wired with no producer", () => {
  const dir = fixture({ rows: [["c.ghost", "src/nowhere.ts"]] });
  const r = runGate(dir);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /a row with no producer not marked \['c\.ghost'\]/);
});

test("red: a row marked NOT WIRED whose producer exists", () => {
  const dir = fixture({
    rows: [["d.live", "NOT WIRED"]],
    files: { "src/live.ts": 'emitEvent("d.live");\n' },
  });
  const r = runGate(dir);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /marked but a producer exists \['d\.live'\]/);
});

test("excluded files, other roots, other quoting and untracked files are not producers", () => {
  const files = {
    "src/x.test.ts": 'emit("x.only");\n',
    "src/infra/events/catalog.ts": 'name: "x.only",\n',
    "src/infra/events/saved-queries.ts": 'where name = "x.only"\n',
    "scripts/bible/check.mjs": 'grep("x.only")\n',
    "docs/x.ts": 'emit("x.only");\n',
    "test/x.ts": 'emit("x.only");\n',
    "tinker-ui/other/x.ts": 'emit("x.only");\n',
    "src/quotes.ts": "emit('x.only'); emit(x.only); emit(`x.only`); emit(\"x.only.more\");\n",
  };
  const untracked = { "src/untracked.ts": 'emit("x.only");\n' };
  const notWired = runGate(fixture({ rows: [["x.only", "NOT WIRED"]], files, untracked }));
  assert.equal(notWired.code, 0, notWired.stderr);
  assert.match(notWired.stdout, /wired split ok: 0 of 1/);
  const claimed = runGate(fixture({ rows: [["x.only", "src/x.ts"]], files, untracked }));
  assert.notEqual(claimed.code, 0);
  assert.match(claimed.stderr, /a row with no producer not marked \['x\.only'\]/);
});

test("binary files are read as text, as the per-row scan did", () => {
  const dir = fixture({
    rows: [["f.bin", "src/blob.bin"]],
    files: { "src/blob.bin": '\u0000\u0001emit("f.bin")\u0000\n' },
  });
  const r = runGate(dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /wired split ok: 1 of 1/);
});

test("red: a root missing from the checkout", () => {
  const dir = fixture({
    rows: [["b.idle", "NOT WIRED"]],
    files: { "tinker-ui/src/keep.ts": null },
  });
  const r = runGate(dir);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /roots missing from this checkout.*tinker-ui\/src/);
});

test("red: a root on disk with no tracked file", () => {
  const dir = fixture({
    rows: [["b.idle", "NOT WIRED"]],
    files: { "extensions/keep.ts": null },
    untracked: { "extensions/loose.ts": 'emit("b.idle");\n' },
  });
  const r = runGate(dir);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /roots with no tracked file.*extensions/);
});

test("red: git grep failing, warning, contradicting itself or printing what cannot be split", () => {
  const rows = [["b.idle", "NOT WIRED"]];
  const cases = [
    [
      "echo 'fatal: cannot read index' >&2; exit 128",
      /git grep could not scan .*exit 128.*cannot read index/,
    ],
    [
      "cat >/dev/null; echo 'warning: skipped a file' >&2; exit 1",
      /git grep could not scan .*skipped a file/,
    ],
    ["cat >/dev/null; printf 'src/p.ts\\000x\\n'; exit 1", /disagrees with its/],
    ["cat >/dev/null; printf 'Binary file src/p.ts matches\\n'; exit 0", /cannot be attributed/],
    ["cat >/dev/null; printf 'src/p.ts\\000\"b.idle\"'; exit 0", /disagrees with its/],
  ];
  for (const [script, expected] of cases) {
    const r = runGate(fixture({ rows }), script);
    assert.notEqual(r.code, 0, `${script} passed`);
    assert.match(r.stderr, expected, script);
  }
});

test("red: a catalog the gate cannot read", () => {
  const noRows = runGate(fixture({ rows: [] }));
  assert.notEqual(noRows.code, 0);
  assert.match(noRows.stderr, /no catalog rows between the markers/);
  const quoted = runGate(fixture({ rows: [['bad"name', "NOT WIRED"]] }));
  assert.notEqual(quoted.code, 0);
  assert.match(quoted.stderr, /cannot be searched as a double-quoted literal/);
});
