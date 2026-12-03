import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyPath,
  compareBuilds,
  decide,
  decideFromClasses,
} from "../../scripts/gateway-restart-needed.mjs";

const SCRIPTS_DIR = path.resolve(__dirname, "../../scripts");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  }).trim();
}

function write(root: string, rel: string, text: string) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function commitAll(repo: string, msg: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
}

// A small repo with the shapes the rule cares about.
function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "restart-needed-"));
  git(repo, "init", "-q", "-b", "develop");
  write(repo, "package.json", JSON.stringify({ scripts: { build: "node scripts/build-all.mjs" } }));
  write(
    repo,
    "scripts/build-all.mjs",
    'import { x } from "./lib/build-helper.mjs";\nconst steps = [{ args: ["scripts/copy-assets.mjs"] }];\n',
  );
  write(repo, "scripts/lib/build-helper.mjs", "export const x = 1;\n");
  write(repo, "scripts/copy-assets.mjs", "// copies docs/assets-list.json\n");
  write(repo, "scripts/tool.mjs", "console.log('a tool');\n");
  write(repo, "src/index.ts", "export const a = 1;\n");
  write(
    repo,
    "src/memory/gate.ts",
    'import * as door from "../../claude-plugins/core/scripts/door.mjs";\nexport { door };\n',
  );
  write(repo, "src/index.test.ts", "it('x', () => {});\n");
  write(repo, "claude-plugins/core/scripts/door.mjs", "export const d = 1;\n");
  write(repo, "claude-plugins/core/hooks/hooks.json", "{}\n");
  write(repo, "tinker-ui/src/app.ts", "export const page = 1;\n");
  write(repo, "apps/minion/hub.py", "print(1)\n");
  write(repo, "docs/guide.md", "# guide\n");
  write(repo, "skills/demo/SKILL.md", "---\nname: demo\n---\nbody\n");
  write(repo, "extensions/keeper/keeper/daemon.py", "print(1)\n");
  write(repo, "extensions/keeper/src/index.ts", "export const k = 1;\n");
  write(repo, "README.md", "# readme\n");
  commitAll(repo, "base");
  return repo;
}

describe("gateway-restart-needed: path classes", () => {
  const ctx = { buildScripts: new Set(["scripts/build-all.mjs"]), referenced: new Map() };
  const cases: Array<[string, string, string]> = [
    ["src/gateway/server.ts", "gateway", "build-input"],
    ["src/gateway/server.test.ts", "none", "test"],
    ["extensions/foo/index.ts", "gateway", "build-input"],
    ["extensions/foo/prompts/x.md", "gateway", "build-input"],
    ["extensions/tinkerclaw-secret-keeper/keeper/keeperd.py", "none", "extension-program"],
    ["extensions/tinkerclaw-secret-keeper/install/keeper.service", "none", "extension-program"],
    ["extensions/tinkerclaw-secret-keeper/keeper/catalogue.json", "gateway", "build-input"],
    ["packages/x/index.ts", "gateway", "build-input"],
    ["package.json", "gateway", "build-input"],
    ["pnpm-lock.yaml", "gateway", "build-input"],
    ["tsconfig.core.json", "gateway", "build-input"],
    ["scripts/build-all.mjs", "gateway", "build-script"],
    ["scripts/tinker-prod-ui.mjs", "none", "script-run-as-own-process"],
    ["tinker-ui/src/app.ts", "page", "page"],
    ["tinker-ui/vite.config.ts", "page", "page"],
    ["tinker-ui/src/app.test.ts", "none", "test"],
    ["apps/minion/adapters/pi_build.py", "none", "app"],
    ["docs/reference/templates/AGENTS.md", "none", "docs-read-live"],
    ["skills/x/scripts/run.mjs", "none", "skill-read-live"],
    ["claude-plugins/tinkerclaw-core/hooks/hooks.json", "none", "chat-worker-plugin"],
    ["TINKER_UI_DESIGN_BIBLE/bug-log.md", "none", "repo-doc"],
    ["README.md", "none", "repo-doc"],
    ["test/scripts/a.test.ts", "none", "test"],
    ["Swabble/Sources/x.swift", "gateway", "unknown-path"],
    ["Dockerfile", "gateway", "unknown-path"],
  ];
  it.each(cases)("%s -> %s (%s)", (file, kind, rule) => {
    expect(classifyPath(file, { status: "M" }, ctx)).toMatchObject({ kind, rule });
  });

  it("a file gateway code imports is gateway code wherever it lives", () => {
    const referenced = new Map([["claude-plugins/core/scripts/door.mjs", "src/memory/gate.ts:1"]]);
    expect(
      classifyPath("claude-plugins/core/scripts/door.mjs", { status: "M" }, { referenced }),
    ).toEqual({
      kind: "gateway",
      rule: "imported-by-gateway",
      detail: "src/memory/gate.ts:1",
    });
  });

  it("a plugins.load.paths entry inside the repo is gateway code", () => {
    expect(
      classifyPath(
        "apps/my-plugin/index.ts",
        { status: "M" },
        { loadPathPrefixes: ["apps/my-plugin/"] },
      ),
    ).toMatchObject({ kind: "gateway", rule: "config-load-path" });
  });

  it("adding, removing or renaming a bundled skill restarts; editing one does not", () => {
    expect(classifyPath("skills/x/SKILL.md", { status: "A" }, {})).toMatchObject({
      kind: "gateway",
    });
    expect(classifyPath("skills/x/SKILL.md", { status: "D" }, {})).toMatchObject({
      kind: "gateway",
    });
    expect(
      classifyPath("skills/x/SKILL.md", { status: "M" }, { skillNameChanged: () => true }),
    ).toMatchObject({
      kind: "gateway",
      rule: "skill-renamed",
    });
    expect(
      classifyPath("skills/x/SKILL.md", { status: "M" }, { skillNameChanged: () => false }),
    ).toMatchObject({
      kind: "none",
    });
  });

  it("combines: any gateway file restarts, else any page file is page-only, else none", () => {
    const g = { file: "a", status: "M", kind: "gateway", rule: "build-input" };
    const p = { file: "b", status: "M", kind: "page", rule: "page" };
    const n = { file: "c", status: "M", kind: "none", rule: "app" };
    expect(decideFromClasses([n, p, g]).answer).toBe("restart");
    expect(decideFromClasses([n, p]).answer).toBe("page-only");
    expect(decideFromClasses([n]).answer).toBe("none");
    expect(decideFromClasses([]).answer).toBe("none");
  });
});

describe("gateway-restart-needed: decisions from git", () => {
  let repo: string;
  let base: string;
  beforeAll(() => {
    repo = makeRepo();
    base = git(repo, "rev-parse", "HEAD");
  });
  afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function change(files: Record<string, string>, msg: string): string {
    git(repo, "checkout", "-q", "--detach", base);
    for (const [rel, text] of Object.entries(files)) {
      write(repo, rel, text);
    }
    return commitAll(repo, msg);
  }

  const run = (newCommit: string) =>
    decide({ repo, oldRef: base, newRef: newCommit, loadPathPrefixes: [] });

  it("an apps/, docs/, test, program and script change needs no restart", () => {
    const c = change(
      {
        "apps/minion/hub.py": "print(2)\n",
        "docs/guide.md": "# guide 2\n",
        "src/index.test.ts": "it('y', () => {});\n",
        "extensions/keeper/keeper/daemon.py": "print(2)\n",
        "scripts/tool.mjs": "console.log('b');\n",
        "README.md": "# readme 2\n",
        "skills/demo/SKILL.md": "---\nname: demo\n---\nbody 2\n",
      },
      "none",
    );
    const r = run(c);
    expect(r.answer).toBe("none");
    expect(r.deciding.map((d: { rule: string }) => d.rule).toSorted()).toEqual(
      [
        "app",
        "docs-read-live",
        "extension-program",
        "repo-doc",
        "script-run-as-own-process",
        "skill-read-live",
        "test",
      ].toSorted(),
    );
  });

  it("a page change is page-only", () => {
    const r = run(
      change(
        { "tinker-ui/src/app.ts": "export const page = 2;\n", "docs/guide.md": "x\n" },
        "page",
      ),
    );
    expect(r.answer).toBe("page-only");
    expect(r.deciding.map((d: { file: string }) => d.file)).toEqual(["tinker-ui/src/app.ts"]);
  });

  it("a claude-plugins file the gateway imports restarts, its siblings do not", () => {
    const imported = run(
      change({ "claude-plugins/core/scripts/door.mjs": "export const d = 2;\n" }, "door"),
    );
    expect(imported.answer).toBe("restart");
    expect(imported.deciding[0]).toMatchObject({
      rule: "imported-by-gateway",
      detail: "src/memory/gate.ts:1",
    });
    const sibling = run(change({ "claude-plugins/core/hooks/hooks.json": "{ }\n" }, "hooks"));
    expect(sibling.answer).toBe("none");
  });

  it("a build script, reached through the build's imports, restarts", () => {
    expect(
      run(change({ "scripts/lib/build-helper.mjs": "export const x = 2;\n" }, "helper")).answer,
    ).toBe("restart");
    expect(run(change({ "scripts/copy-assets.mjs": "// v2\n" }, "copy")).answer).toBe("restart");
  });

  it("a source change restarts; a renamed skill restarts", () => {
    expect(run(change({ "src/index.ts": "export const a = 2;\n" }, "src")).answer).toBe("restart");
    expect(
      run(change({ "skills/demo/SKILL.md": "---\nname: demo2\n---\nbody\n" }, "rename")).answer,
    ).toBe("restart");
    expect(run(change({ "skills/new/SKILL.md": "---\nname: new\n---\n" }, "add")).answer).toBe(
      "restart",
    );
  });

  it("an unknown commit restarts", () => {
    expect(
      decide({ repo, oldRef: "0".repeat(40), newRef: base, loadPathPrefixes: [] }).answer,
    ).toBe("restart");
  });
});

describe("gateway-restart-needed: build comparison", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "restart-cmp-"));
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function tree(name: string, files: Record<string, string>) {
    const dir = path.join(root, name);
    for (const [rel, text] of Object.entries(files)) {
      write(dir, rel, text);
    }
    return dir;
  }

  it("ignores stamps, maps and node_modules, and sees any other difference", () => {
    const same = {
      "dist/index.js": "a",
      "dist/chunk-1.js": "b",
      "dist-runtime/extensions/x/index.js": "c",
    };
    const live = tree("live", {
      ...same,
      "dist/.buildstamp": '{"head":"1"}',
      "dist/build-info.json": "1",
      "dist/index.js.map": "m1",
      "dist/extensions/x/node_modules/p/index.js": "n1",
    });
    const next = tree("next", {
      ...same,
      "dist/.buildstamp": '{"head":"2"}',
      "dist/build-info.json": "2",
      "dist/index.js.map": "m2",
      "dist/extensions/x/node_modules/p/index.js": "n2",
    });
    expect(compareBuilds(live, next).total).toBe(0);
    write(next, "dist/chunk-1.js", "B");
    write(next, "dist/chunk-2.js", "new");
    const cmp = compareBuilds(live, next);
    expect(cmp.total).toBe(2);
    expect(cmp.differs).toEqual(["dist/chunk-1.js (content)", "dist/chunk-2.js (new)"]);
  });

  it("a hard-linked file is the same file", () => {
    const live = tree("live2", { "dist/a.js": "x", "dist-runtime/b.js": "y" });
    const next = path.join(root, "next2");
    fs.mkdirSync(path.join(next, "dist"), { recursive: true });
    fs.mkdirSync(path.join(next, "dist-runtime"), { recursive: true });
    fs.linkSync(path.join(live, "dist/a.js"), path.join(next, "dist/a.js"));
    fs.linkSync(path.join(live, "dist-runtime/b.js"), path.join(next, "dist-runtime/b.js"));
    const cmp = compareBuilds(live, next);
    expect(cmp).toMatchObject({ total: 0, hashed: 0 });
  });
});

// The wiring in rebuild-and-restart.sh, end to end with stub build and restart scripts.
describe("rebuild-and-restart.sh follows the answer", () => {
  let repo: string;
  let state: string;
  let calls: string;
  let base: string;

  beforeAll(() => {
    repo = makeRepo();
    base = git(repo, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
    for (const f of ["rebuild-and-restart.sh", "gateway-restart-needed.mjs"]) {
      fs.copyFileSync(path.join(SCRIPTS_DIR, f), path.join(repo, "scripts", f));
    }
    // The stub build: a worktree of develop with a dist/ like the live one and a built page.
    write(
      repo,
      "scripts/minion-build.sh",
      [
        "#!/usr/bin/env bash",
        "set -e",
        'REPO="$(cd "$(dirname "$0")/.." && pwd)"',
        'SHA="$(git -C "$REPO" rev-parse develop)"',
        'WT="$REPO/../wt-$(date +%s%N)"',
        'git -C "$REPO" worktree add -q --detach "$WT" "$SHA"',
        'mkdir -p "$WT/dist" "$WT/dist-runtime" "$WT/tinker-ui/dist/assets"',
        'cp -a "$REPO/dist/." "$WT/dist/"; cp -a "$REPO/dist-runtime/." "$WT/dist-runtime/"',
        'printf "{\\"head\\":\\"%s\\"}" "$SHA" > "$WT/dist/.buildstamp"',
        '[ -n "${STUB_GATEWAY_CHANGE:-}" ] && echo changed > "$WT/dist/chunk.js"',
        'echo "<script src=\\"assets/index-$SHA.js\\"></script>" > "$WT/tinker-ui/dist/index.html"',
        'echo page > "$WT/tinker-ui/dist/assets/index-$SHA.js"',
        'echo "keeping worktree at $WT"',
        "",
      ].join("\n"),
    );
    fs.chmodSync(path.join(repo, "scripts/minion-build.sh"), 0o755);
    write(repo, ".gitignore", "dist/\ndist-runtime/\ntinker-ui/dist/\n");
    commitAll(repo, "scripts");
    base = git(repo, "rev-parse", "HEAD");
    // The live build.
    write(repo, "dist/.buildstamp", JSON.stringify({ head: base }));
    write(repo, "dist/chunk.js", "live");
    write(repo, "dist-runtime/extensions/x/index.js", "rt");
    write(repo, "tinker-ui/dist/index.html", '<script src="assets/index-old.js"></script>');
    write(repo, "tinker-ui/dist/assets/index-old.js", "old page");
    state = fs.mkdtempSync(path.join(os.tmpdir(), "restart-state-"));
    calls = path.join(state, "restart-calls.log");
    write(
      state,
      "freeze_thaw.py",
      `import sys\nopen(${JSON.stringify(calls)}, "a").write(" ".join(sys.argv[1:]) + "\\n")\nprint("Restart queued in gateway-restart-1")\n`,
    );
  });
  afterAll(() => {
    for (const d of [repo, state]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    for (const e of fs.readdirSync(path.dirname(repo))) {
      if (e.startsWith("wt-")) {
        fs.rmSync(path.join(path.dirname(repo), e), { recursive: true, force: true });
      }
    }
  });

  function deploy(files: Record<string, string>, env: Record<string, string> = {}) {
    git(repo, "checkout", "-q", "develop");
    for (const [rel, text] of Object.entries(files)) {
      write(repo, rel, text);
    }
    commitAll(repo, "change");
    // The gateway runs the parent: each case deploys one commit.
    write(repo, "dist/.buildstamp", JSON.stringify({ head: git(repo, "rev-parse", "develop^") }));
    fs.rmSync(calls, { force: true });
    fs.rmSync(path.join(state, "tinkerclaw"), { recursive: true, force: true });
    const r = spawnSync("bash", [path.join(repo, "scripts/rebuild-and-restart.sh"), "--no-wait"], {
      encoding: "utf8",
      env: {
        ...process.env,
        XDG_STATE_HOME: state,
        TINKER_FREEZE_THAW_SCRIPT: path.join(state, "freeze_thaw.py"),
        OPENCLAW_CONFIG_PATH: path.join(state, "no-config.json"),
        ...env,
      },
    });
    const restarted = fs.existsSync(calls);
    const staged = fs.existsSync(path.join(state, "tinkerclaw/staged-build"));
    return { out: r.stdout + r.stderr, code: r.status, restarted, staged };
  }

  it("none: builds, does not stage, does not restart, records why", () => {
    const r = deploy({ "apps/minion/hub.py": "print(3)\n" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("restart decision for");
    expect(r.out).toMatch(/: none \(/u);
    expect(r.restarted).toBe(false);
    expect(r.staged).toBe(false);
    const ledger = fs.readFileSync(path.join(state, "tinkerclaw/disruptions.jsonl"), "utf8");
    expect(JSON.parse(ledger.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
      event: "gateway-restart-skipped",
      answer: "none",
    });
  });

  it("page-only: swaps the page in place, keeps the old assets, no restart", () => {
    const r = deploy({ "tinker-ui/src/app.ts": "export const page = 3;\n" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/: page-only \(/u);
    expect(r.restarted).toBe(false);
    const sha = git(repo, "rev-parse", "develop");
    expect(fs.readFileSync(path.join(repo, "tinker-ui/dist/index.html"), "utf8")).toContain(
      `index-${sha}.js`,
    );
    expect(fs.existsSync(path.join(repo, "tinker-ui/dist/assets/index-old.js"))).toBe(true);
  });

  it("restart: a gateway change stages and restarts as before", () => {
    const r = deploy({ "src/index.ts": "export const a = 3;\n" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/: restart \(/u);
    expect(r.staged).toBe(true);
    expect(r.restarted).toBe(true);
  });

  it("restart: the build check overrides a diff that says none", () => {
    const r = deploy({ "apps/minion/hub.py": "print(4)\n" }, { STUB_GATEWAY_CHANGE: "1" });
    expect(r.out).toMatch(/the diff said none, but 1 gateway build file/u);
    expect(r.restarted).toBe(true);
  });

  it("TC_RESTART_ALWAYS=1 restores the old behaviour", () => {
    const r = deploy({ "docs/guide.md": "# 5\n" }, { TC_RESTART_ALWAYS: "1" });
    expect(r.out).toMatch(/: restart \(TC_RESTART_ALWAYS=1\)/u);
    expect(r.restarted).toBe(true);
  });
});
