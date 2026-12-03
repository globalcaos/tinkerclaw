#!/usr/bin/env node
//
// gateway-restart-needed.mjs — does a deploy from <old-commit> to <new-commit> need a gateway restart?
//
// FORK 2026-11-29: a rebuild used to restart the gateway for every commit, also for commits the gateway
// never loads (11 restarts in 24 h on the Pi, several for apps/minion only). This answers from the diff
// between the commit the gateway runs (dist/.buildstamp) and the commit being deployed:
//
//   restart    a file the gateway loads changed (or a file this rule does not know: it fails towards restart)
//   page-only  only the Tinker page changed: swap tinker-ui/dist, the open pages reload, the gateway stays
//   none       nothing the gateway or the page loads changed
//
// What the gateway loads, and where each rule comes from (read from the code, 2026-11-29):
//   - dist/ and dist-runtime/: built from src/, extensions/, packages/, vendor/, patches/, the root
//     package.json, pnpm-lock.yaml, pnpm-workspace.yaml, tsdown.config.ts, tsconfig*.json and the build
//     scripts (scripts/build-all.mjs and every scripts/ file it reaches). The staged swap only happens at a
//     gateway start, so any change here needs a restart.
//   - files outside those trees that gateway code imports (e.g. src/memory/engram/write-gate.ts imports
//     claude-plugins/tinkerclaw-core/scripts/memory-*.mjs): found by a scan, not by folder name.
//   - tinker-ui/dist: served from disk by tinker-prod-ui and the tinkerclaw-tinker plugin (index.html
//     re-read on mtime change), so a page change needs no gateway restart.
//   - skills/: the bundled skills, read from the checkout when a skills snapshot is built; only the set of
//     bundled skill names is cached per process (src/agents/skills/bundled-context.ts), so adding, removing
//     or renaming a skill needs a restart and editing one does not.
//   - docs/: read from the checkout when used (workspace templates, the docs path). Not built.
//   - scripts/ not reached by the build: run as their own processes, read on each run.
//   - claude-plugins/, claude-code-plugins/: loaded by each chat worker when it starts, not by the gateway.
//   - apps/: phone, desktop and minion apps; the gateway never imports or spawns them.
//   - extensions/**/*.{py,sh,service,timer,socket,patch}: programs and units run as their own processes
//     (secret-keeper's keeper/, scrubber/, install/); no gateway code imports or spawns them.
//   - test files, root *.md, TINKER_UI_DESIGN_BIBLE/, .github/: not loaded at run time.
//   - plugins.load.paths of the live config that point inside the repo: loaded by the gateway.
//
// With --compare-build <worktree>, an answer of page-only or none is also checked against the build
// itself: the new dist/ and dist-runtime/ are compared file by file with the live ones (node_modules,
// source maps and the commit stamps left out). Any difference turns the answer into restart.
//
// USAGE  node scripts/gateway-restart-needed.mjs [--repo <dir>] [--json] [--compare-build <worktree>]
//                                                 [--config <openclaw.json>] <old-commit> <new-commit>
// OUTPUT first line: the answer; then `reason: …` and the files that decided it (or JSON with --json).
// EXIT   0 with an answer · 2 usage or git error (the caller restarts).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ANSWERS = ["restart", "page-only", "none"];

const GATEWAY = "gateway";
const PAGE = "page";
const NONE = "none";

// Roots whose files are bundled or copied into dist/ and dist-runtime/.
const BUILD_TREES = ["src/", "extensions/", "packages/", "vendor/", "patches/", "models/", "data/"];
const BUILD_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsdown.config.ts",
  "openclaw.mjs",
  ".npmrc",
]);
// Where gateway code lives: imports from these into a non-gateway path make that path gateway code.
const IMPORT_SCAN_ROOTS = ["src", "extensions", "packages"];
const TEST_FILE_RE =
  /(^|\/)(__tests__|__mocks__)\/|\.(test|spec|e2e\.test|live\.test)\.[cm]?[jt]sx?$/u;
const TEST_TREES = ["test/", "test-fixtures/"];
const PROGRAM_FILE_RE = /\.(py|sh|bash|service|timer|socket|patch)$/u;
const SKILL_FILE_RE = /^skills\/(.+\/)?SKILL\.md$/u;
const BUILD_ENTRY_SCRIPTS = ["scripts/build-all.mjs"];
const CODE_EXTS = ["ts", "tsx", "mts", "cts", "js", "mjs", "cjs", "json"];
const BUILD_PNPM_SCRIPTS = ["build", "preinstall", "postinstall", "prepare"];

function git(repo, args, opts = {}) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", opts.allowFail ? "ignore" : "pipe"],
  });
}

function gitOrNull(repo, args) {
  try {
    return git(repo, args, { allowFail: true });
  } catch {
    return null;
  }
}

export function resolveCommit(repo, ref) {
  const out = gitOrNull(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return out ? out.trim() : null;
}

/** `git diff --name-status -M` between two commits, as {status, path, oldPath?}. */
export function gitChanges(repo, oldCommit, newCommit) {
  const out = git(repo, ["diff", "--name-status", "-M", "-z", oldCommit, newCommit]);
  const parts = out.split("\0").filter((p) => p !== "");
  const changes = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = parts[i++];
      const newPath = parts[i++];
      changes.push({ status: status[0], path: newPath, oldPath });
    } else {
      changes.push({ status: status[0], path: parts[i++] });
    }
  }
  return changes;
}

function readAt(repo, commit, file) {
  return readBlobs(repo, commit, [file]).get(file) ?? null;
}

/** Blob contents of `files` at `commit` in one `git cat-file --batch`; trees and missing paths are left out. */
function readBlobs(repo, commit, files) {
  const out = new Map();
  const wanted = files.filter((f) => f && !f.includes("\n") && !/[*?[]/u.test(f));
  if (wanted.length === 0) {
    return out;
  }
  let buf;
  try {
    buf = execFileSync("git", ["-C", repo, "cat-file", "--batch"], {
      input: wanted.map((f) => `${commit}:${f}`).join("\n") + "\n",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    return out;
  }
  let pos = 0;
  for (const file of wanted) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) {
      break;
    }
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/u.exec(header);
    if (!m) {
      continue; // "<name> missing" or "ambiguous"
    }
    const size = Number(m[2]);
    if (m[1] === "blob") {
      out.set(file, buf.subarray(pos, pos + size).toString("utf8"));
    }
    pos += size + 1;
  }
  return out;
}

const QUOTED_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.){1,300})\1/gu;

function quotedStrings(line) {
  const out = [];
  for (const m of line.matchAll(QUOTED_RE)) {
    out.push(m[2]);
  }
  return out;
}

/** Repo paths a string in `fromFile` may name: relative to the file, or relative to the repo root. */
function candidateTargets(fromFile, spec) {
  if (!spec.includes("/")) {
    return [];
  }
  const out = [];
  if (spec.startsWith("./") || spec.startsWith("../")) {
    out.push(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)));
  } else if (!spec.startsWith("/") && !spec.includes(":")) {
    out.push(path.posix.normalize(spec));
  }
  return out.filter((p) => !p.startsWith("../"));
}

function stripModuleExt(p) {
  return p.replace(/\.(d\.)?[cm]?[jt]sx?$/u, "");
}

/** True when `target` (a resolved specifier) names `file`, allowing TS's .js-for-.ts and dropped extensions. */
function specNamesFile(target, file) {
  if (target === file || target.replace(/\/+$/u, "") === file) {
    return true;
  }
  if (stripModuleExt(target) === stripModuleExt(file)) {
    return true;
  }
  return target.replace(/\/+$/u, "") + "/index" === stripModuleExt(file);
}

/** Every scripts/ file the build reaches from its entry points (imports and `scripts/...` literals). */
export function buildScriptClosure(repo, commit) {
  const seen = new Set();
  const queue = [...BUILD_ENTRY_SCRIPTS, "tsdown.config.ts"];
  const pkgText = readAt(repo, commit, "package.json");
  let pkgScripts = {};
  try {
    pkgScripts = JSON.parse(pkgText ?? "{}").scripts ?? {};
  } catch {
    pkgScripts = {};
  }
  const pnpmScriptsSeen = new Set();
  const addPnpmScript = (name) => {
    if (pnpmScriptsSeen.has(name) || typeof pkgScripts[name] !== "string") {
      return;
    }
    pnpmScriptsSeen.add(name);
    const cmd = pkgScripts[name];
    for (const m of cmd.matchAll(/scripts\/[\w./-]+/gu)) {
      queue.push(m[0]);
    }
    for (const m of cmd.matchAll(/\bpnpm(?:\s+run)?\s+([\w:.-]+)/gu)) {
      addPnpmScript(m[1]);
    }
  };
  for (const name of BUILD_PNPM_SCRIPTS) {
    addPnpmScript(name);
  }
  const tried = new Set();
  while (queue.length > 0) {
    // One batched read per level of the walk.
    const level = [...new Set(queue.splice(0))].filter((f) => !tried.has(f));
    for (const f of level) {
      tried.add(f);
    }
    for (const [file, text] of readBlobs(repo, commit, level)) {
      seen.add(file);
      scanBuildScript(file, text);
    }
  }
  return seen;

  function scanBuildScript(file, text) {
    for (const m of text.matchAll(/pnpmArgs:\s*\[\s*["']([\w:.-]+)["']/gu)) {
      addPnpmScript(m[1]);
    }
    for (const line of text.split("\n")) {
      for (const spec of quotedStrings(line)) {
        for (const target of candidateTargets(file, spec)) {
          if (!target.startsWith("scripts/")) {
            continue;
          }
          for (const variant of [target, `${target}.mjs`, `${target}.ts`, `${target}.js`]) {
            if (!tried.has(variant)) {
              queue.push(variant);
            }
          }
          // TS imports name a .ts file with .js.
          if (target.endsWith(".js")) {
            queue.push(target.replace(/\.js$/u, ".ts"));
          }
        }
      }
    }
  }
}

/**
 * Files among `candidates` that gateway code or the build names: imports from src/, extensions/,
 * packages/, plus any path string in a build script. Returns Map<candidate, "importer:line">.
 */
export function findGatewayReferences(repo, commits, candidates, buildScripts) {
  const found = new Map();
  if (candidates.length === 0) {
    return found;
  }
  const byStem = new Map();
  for (const file of candidates) {
    const stem = path.posix.basename(stripModuleExt(file));
    if (!stem) {
      continue;
    }
    if (!byStem.has(stem)) {
      byStem.set(stem, []);
    }
    byStem.get(stem).push(file);
  }
  const patterns = [...byStem.keys()];
  // Gateway code files only (a pathspec `*` also matches `/`), plus every build script whatever its type.
  const scanPaths = [
    ...IMPORT_SCAN_ROOTS.flatMap((root) => CODE_EXTS.map((ext) => `${root}/*.${ext}`)),
    "tsdown.config.ts",
    ...buildScripts,
  ];
  for (const commit of commits) {
    // One git grep per commit over the object store; -F with every stem. Chunked to keep argv small.
    for (let i = 0; i < patterns.length; i += 200) {
      const chunk = patterns.slice(i, i + 200);
      // Only path-like mentions (`/<stem>`), as fixed strings: git's multi-pattern -F is fast, -E is not.
      const args = ["grep", "-I", "-n", "-F"];
      for (const p of chunk) {
        args.push("-e", `/${p}`);
      }
      args.push(commit, "--", ...scanPaths);
      const out = gitOrNull(repo, args) ?? "";
      for (const raw of out.split("\n")) {
        if (!raw) {
          continue;
        }
        // <commit>:<path>:<line>:<text>; a minified or data line is no import.
        if (raw.length > commit.length + 600) {
          continue;
        }
        const afterCommit = raw.slice(commit.length + 1);
        const c1 = afterCommit.indexOf(":");
        const c2 = c1 < 0 ? -1 : afterCommit.indexOf(":", c1 + 1);
        if (c2 < 0) {
          continue;
        }
        const importer = afterCommit.slice(0, c1);
        const lineNo = afterCommit.slice(c1 + 1, c2);
        const text = afterCommit.slice(c2 + 1);
        const isBuildScript = buildScripts.has(importer) || importer === "tsdown.config.ts";
        if (!isBuildScript && TEST_FILE_RE.test(importer)) {
          continue;
        }
        const trimmed = text.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
          continue;
        }
        for (const spec of quotedStrings(text)) {
          for (const target of candidateTargets(importer, spec)) {
            const stem = path.posix.basename(stripModuleExt(target));
            for (const file of byStem.get(stem) ?? []) {
              if (!found.has(file) && specNamesFile(target, file)) {
                found.set(file, `${importer}:${lineNo}`);
              }
            }
          }
        }
      }
    }
  }
  return found;
}

/** plugins.load.paths of the live config that sit inside the repo, as repo-relative prefixes. */
export function configLoadPathsInRepo(repo, configPath) {
  const file =
    configPath ??
    process.env.OPENCLAW_CONFIG_PATH ??
    path.join(os.homedir(), ".openclaw", "openclaw.json");
  let cfg;
  try {
    const text = fs.readFileSync(file, "utf8");
    try {
      cfg = JSON.parse(text);
    } catch {
      // openclaw.json may be JSON5: drop comments and trailing commas, enough for this one key.
      cfg = JSON.parse(text.replace(/^\s*\/\/.*$/gmu, "").replace(/,(\s*[}\]])/gu, "$1"));
    }
  } catch {
    return { prefixes: [], note: `config not read (${file})` };
  }
  const raw = cfg?.plugins?.load?.paths;
  if (!Array.isArray(raw)) {
    return { prefixes: [], note: null };
  }
  const repoReal = fs.realpathSync(repo);
  const prefixes = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) {
      continue;
    }
    const abs = path.resolve(entry.trim().replace(/^~(?=$|\/)/u, os.homedir()));
    let real = abs;
    try {
      real = fs.realpathSync(abs);
    } catch {
      // keep abs
    }
    const rel = path.relative(repoReal, real);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      prefixes.push(rel.split(path.sep).join("/").replace(/\/?$/u, "/"));
    }
  }
  return { prefixes, note: null };
}

function skillNameChanged(repo, oldCommit, newCommit, file) {
  const diff = gitOrNull(repo, ["diff", "-U0", oldCommit, newCommit, "--", file]) ?? "";
  return /^[-+]name\s*:/mu.test(diff);
}

/**
 * Classify one changed path. `ctx` carries the scan results; `change` the git status.
 * Returns {kind, rule, detail?}.
 */
export function classifyPath(file, change, ctx) {
  const referenced = ctx.referenced?.get(file);
  if (referenced) {
    return { kind: GATEWAY, rule: "imported-by-gateway", detail: referenced };
  }
  for (const prefix of ctx.loadPathPrefixes ?? []) {
    if (file.startsWith(prefix)) {
      return { kind: GATEWAY, rule: "config-load-path", detail: prefix };
    }
  }
  if (ctx.buildScripts?.has(file)) {
    return { kind: GATEWAY, rule: "build-script" };
  }
  if (TEST_FILE_RE.test(file) || TEST_TREES.some((t) => file.startsWith(t))) {
    return { kind: NONE, rule: "test" };
  }
  if (file.startsWith("tinker-ui/")) {
    return { kind: PAGE, rule: "page" };
  }
  if (file.startsWith("apps/")) {
    return { kind: NONE, rule: "app" };
  }
  if (file.startsWith("docs/")) {
    return { kind: NONE, rule: "docs-read-live" };
  }
  if (file.startsWith("skills/")) {
    if (SKILL_FILE_RE.test(file)) {
      if (change.status !== "M") {
        return { kind: GATEWAY, rule: "skill-added-or-removed" };
      }
      if (ctx.skillNameChanged?.(file)) {
        return { kind: GATEWAY, rule: "skill-renamed" };
      }
    }
    return { kind: NONE, rule: "skill-read-live" };
  }
  if (file.startsWith("claude-plugins/") || file.startsWith("claude-code-plugins/")) {
    return { kind: NONE, rule: "chat-worker-plugin" };
  }
  if (file.startsWith("scripts/")) {
    return { kind: NONE, rule: "script-run-as-own-process" };
  }
  if (file.startsWith("extensions/") && PROGRAM_FILE_RE.test(file)) {
    return { kind: NONE, rule: "extension-program" };
  }
  if (BUILD_FILES.has(file) || /^tsconfig[\w.-]*\.json$/u.test(file)) {
    return { kind: GATEWAY, rule: "build-input" };
  }
  if (BUILD_TREES.some((t) => file.startsWith(t))) {
    return { kind: GATEWAY, rule: "build-input" };
  }
  if (
    (!file.includes("/") && file.endsWith(".md")) ||
    file.startsWith("TINKER_UI_DESIGN_BIBLE/") ||
    file.startsWith(".github/")
  ) {
    return { kind: NONE, rule: "repo-doc" };
  }
  return { kind: GATEWAY, rule: "unknown-path" };
}

const RULE_WORDS = {
  "imported-by-gateway": "imported by gateway code",
  "config-load-path": "inside a plugins.load.paths entry of the live config",
  "build-script": "a build script",
  "build-input": "built into dist/",
  "skill-added-or-removed": "a bundled skill added or removed (the gateway caches the names)",
  "skill-renamed": "a bundled skill renamed (the gateway caches the names)",
  "unknown-path": "a path this rule does not know",
  page: "the Tinker page",
  test: "a test",
  app: "an app the gateway does not load",
  "docs-read-live": "docs, read from the checkout when used",
  "skill-read-live": "a bundled skill, read from the checkout when used",
  "chat-worker-plugin": "loaded by chat workers, not the gateway",
  "script-run-as-own-process": "a script the build does not use, run as its own process",
  "extension-program": "a program or unit the gateway does not load",
  "repo-doc": "documentation",
};

/** Combine per-file classes into one answer. */
export function decideFromClasses(classified) {
  const byKind = { [GATEWAY]: [], [PAGE]: [], [NONE]: [] };
  for (const c of classified) {
    byKind[c.kind].push(c);
  }
  const summarize = (list) => {
    const counts = new Map();
    for (const c of list) {
      counts.set(c.rule, (counts.get(c.rule) ?? 0) + 1);
    }
    return [...counts.entries()].map(([rule, n]) => `${n} ${RULE_WORDS[rule] ?? rule}`).join(", ");
  };
  if (byKind[GATEWAY].length > 0) {
    return {
      answer: "restart",
      reason: `${byKind[GATEWAY].length} file(s) the gateway loads changed: ${summarize(byKind[GATEWAY])}`,
      deciding: byKind[GATEWAY],
      byKind,
    };
  }
  if (byKind[PAGE].length > 0) {
    return {
      answer: "page-only",
      reason: `only the Tinker page changed (${byKind[PAGE].length} file(s))${
        byKind[NONE].length ? `; also ${summarize(byKind[NONE])}` : ""
      }`,
      deciding: byKind[PAGE],
      byKind,
    };
  }
  return {
    answer: "none",
    reason:
      classified.length === 0
        ? "no file changed"
        : `nothing the gateway or the page loads changed: ${summarize(byKind[NONE])}`,
    deciding: byKind[NONE],
    byKind,
  };
}

/** The whole decision from git. */
export function decide({ repo, oldRef, newRef, configPath, loadPathPrefixes }) {
  const oldCommit = resolveCommit(repo, oldRef);
  const newCommit = resolveCommit(repo, newRef);
  if (!newCommit) {
    return {
      answer: "restart",
      reason: `the new commit ${newRef} is unknown here`,
      deciding: [],
      byKind: {},
    };
  }
  if (!oldCommit) {
    return {
      answer: "restart",
      reason: `the running commit ${oldRef || "(none)"} is unknown here`,
      deciding: [],
      byKind: {},
      newCommit,
    };
  }
  const changes = gitChanges(repo, oldCommit, newCommit);
  const files = [];
  for (const change of changes) {
    files.push({ file: change.path, change });
    if (change.oldPath && change.oldPath !== change.path) {
      // A rename removes the old path: classify it as a deletion.
      files.push({ file: change.oldPath, change: { status: "D", path: change.oldPath } });
    }
  }
  // Both sides: a script the old build used and the new one dropped is still a build change.
  const buildScripts = new Set([
    ...buildScriptClosure(repo, newCommit),
    ...buildScriptClosure(repo, oldCommit),
  ]);
  const loadPaths = loadPathPrefixes
    ? { prefixes: loadPathPrefixes, note: null }
    : configLoadPathsInRepo(repo, configPath);
  const baseCtx = { buildScripts, loadPathPrefixes: loadPaths.prefixes };
  // Only paths a folder rule would let through need the import scan.
  const candidates = files
    .map((f) => f.file)
    .filter((f) => classifyPath(f, { status: "M" }, baseCtx).kind !== GATEWAY);
  // The new commit only: a file the old gateway imported and the new one no longer does means its
  // importer changed, which is a gateway change already.
  const referenced = findGatewayReferences(repo, [newCommit], candidates, buildScripts);
  const ctx = {
    ...baseCtx,
    referenced,
    skillNameChanged: (file) => skillNameChanged(repo, oldCommit, newCommit, file),
  };
  const classified = files.map(({ file, change }) =>
    Object.assign({ file, status: change.status }, classifyPath(file, change, ctx)),
  );
  const result = decideFromClasses(classified);
  return { ...result, oldCommit, newCommit, configNote: loadPaths.note };
}

// ── build comparison ─────────────────────────────────────────────────────────────────────────────
const COMPARE_SKIP_NAMES = new Set([
  "node_modules",
  ".buildstamp",
  ".runtime-postbuildstamp",
  "build-info.json",
  ".tsbuildinfo",
  // CLI help text with the commit and a random tagline, read by `openclaw --help`, not the gateway.
  "cli-startup-metadata.json",
  ".boundary-entry-shims.stamp",
]);
const COMPARE_SKIP_RE = /\.map$|^\.openclaw-install-stage|^\.openclaw-runtime-deps-/u;

function hashFile(file) {
  return createHash("sha1").update(fs.readFileSync(file)).digest("hex");
}

function walk(root, rel, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (COMPARE_SKIP_NAMES.has(e.name) || COMPARE_SKIP_RE.test(e.name)) {
      continue;
    }
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      walk(root, r, out);
    } else {
      out.add(r);
    }
  }
}

/**
 * Compare the gateway's build output of two trees (dist/, dist-runtime/). Same inode = same file
 * (the minion and laptop builds hard-link what did not change). Returns {differs: [...], files, hashed}.
 */
export function compareBuilds(liveRoot, newRoot, dirs = ["dist", "dist-runtime"], limit = 20) {
  const differs = [];
  let files = 0;
  let hashed = 0;
  let total = 0;
  for (const dir of dirs) {
    const a = new Set();
    const b = new Set();
    const liveDir = path.join(liveRoot, dir);
    const newDir = path.join(newRoot, dir);
    if (!fs.existsSync(liveDir) || !fs.existsSync(newDir)) {
      differs.push(
        `${dir}/ (missing in ${fs.existsSync(liveDir) ? "the new build" : "the live tree"})`,
      );
      total += 1;
      continue;
    }
    walk(liveDir, "", a);
    walk(newDir, "", b);
    const all = new Set([...a, ...b]);
    for (const rel of [...all].toSorted((x, y) => (x < y ? -1 : x > y ? 1 : 0))) {
      files += 1;
      const note = (why) => {
        total += 1;
        if (differs.length < limit) {
          differs.push(`${dir}/${rel} (${why})`);
        }
      };
      if (!a.has(rel)) {
        note("new");
        continue;
      }
      if (!b.has(rel)) {
        note("gone");
        continue;
      }
      const pa = path.join(liveDir, rel);
      const pb = path.join(newDir, rel);
      const sa = fs.lstatSync(pa);
      const sb = fs.lstatSync(pb);
      if (sa.isSymbolicLink() || sb.isSymbolicLink()) {
        if (
          !sa.isSymbolicLink() ||
          !sb.isSymbolicLink() ||
          fs.readlinkSync(pa) !== fs.readlinkSync(pb)
        ) {
          note("link");
        }
        continue;
      }
      if (sa.dev === sb.dev && sa.ino === sb.ino) {
        continue;
      }
      if (sa.size !== sb.size) {
        note("size");
        continue;
      }
      hashed += 1;
      if (hashFile(pa) !== hashFile(pb)) {
        note("content");
      }
    }
  }
  return { differs, total, files, hashed };
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = { repo: null, json: false, compareBuild: null, config: null, positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--repo") {
      opts.repo = argv[++i];
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--compare-build") {
      opts.compareBuild = argv[++i];
    } else if (a === "--config") {
      opts.config = argv[++i];
    } else if (a === "-h" || a === "--help") {
      opts.help = true;
    } else {
      opts.positional.push(a);
    }
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help || opts.positional.length !== 2) {
    console.error(
      "usage: gateway-restart-needed.mjs [--repo <dir>] [--json] [--compare-build <worktree>] [--config <file>] <old-commit> <new-commit>",
    );
    return 2;
  }
  const repo = opts.repo ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let result;
  try {
    result = decide({
      repo,
      oldRef: opts.positional[0],
      newRef: opts.positional[1],
      configPath: opts.config,
    });
  } catch (err) {
    console.error(`gateway-restart-needed: ${err?.message ?? err}`);
    return 2;
  }
  if (opts.compareBuild && result.answer !== "restart") {
    const cmp = compareBuilds(repo, opts.compareBuild);
    result.buildCompare = cmp;
    if (cmp.total > 0) {
      result.pathAnswer = result.answer;
      result.answer = "restart";
      result.reason = `the diff said ${result.pathAnswer}, but ${cmp.total} gateway build file(s) differ from the live ones (${cmp.differs.slice(0, 3).join(", ")})`;
    } else {
      result.reason += `; the build check found the gateway's ${cmp.files} build files unchanged`;
    }
  }
  if (opts.json) {
    const slim = (list) =>
      list.map(({ file, status, rule, detail }) => ({
        file,
        status,
        rule,
        ...(detail ? { detail } : {}),
      }));
    console.log(
      JSON.stringify(
        {
          answer: result.answer,
          reason: result.reason,
          oldCommit: result.oldCommit ?? null,
          newCommit: result.newCommit ?? null,
          deciding: slim(result.deciding ?? []),
          counts: Object.fromEntries(
            Object.entries(result.byKind ?? {}).map(([k, v]) => [k, v.length]),
          ),
          ...(result.pathAnswer ? { pathAnswer: result.pathAnswer } : {}),
          ...(result.buildCompare ? { buildCompare: result.buildCompare } : {}),
          ...(result.configNote ? { configNote: result.configNote } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }
  console.log(result.answer);
  console.log(`reason: ${result.reason}`);
  const deciding = result.deciding ?? [];
  for (const c of deciding.slice(0, 12)) {
    console.log(`  ${c.status} ${c.file}  [${c.rule}${c.detail ? `: ${c.detail}` : ""}]`);
  }
  if (deciding.length > 12) {
    console.log(`  … ${deciding.length - 12} more`);
  }
  if (result.configNote) {
    console.log(`note: ${result.configNote}`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
