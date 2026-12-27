/** The Python helpers that ship inside recipes, run as a recipe runs them. All data is invented. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RECIPES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "recipes");

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-scripts-"));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function write(file: string, text: string, mode = 0o600): string {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, { mode });
  return target;
}

/** Runs a recipe script with its own HOME; programs put in `<home>/bin` win over the real ones. */
function run(script: string, args: string[]) {
  return spawnSync("python3", ["-I", path.join(RECIPES, script), ...args], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${path.join(home, "bin")}:${process.env.PATH}` },
  });
}

describe("supervise-child-agent/child-activity-report.py", () => {
  const SCRIPT = "supervise-child-agent/assets/child-activity-report.py";

  it("hands --since to the child host as one word, not as shell code", () => {
    // ssh joins its arguments and gives them to the shell of the other side.
    write("bin/ssh", '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n', 0o700);
    const marker = path.join(home, "ran");
    const since = `2026-09-15; touch ${marker}`;
    const out = path.join(home, "report.html");

    const r = run(SCRIPT, ["--host", "child", "--since", since, "--out", out]);
    expect(fs.existsSync(marker)).toBe(false);
    expect(r.stderr).toContain("collect failed on child");
  });

  it("counts a reply that is stored as plain text", () => {
    const line = (o: unknown) => `${JSON.stringify(o)}\n`;
    write(
      ".claude/projects/demo/turn.jsonl",
      line({
        type: "user",
        timestamp: "2026-09-16T10:00:00.000Z",
        message: { content: "list the files" },
      }) + line({ type: "assistant", message: { model: "demo-model", content: "Two files." } }),
    );
    const data = path.join(home, "data.json");
    const out = path.join(home, "report.html");

    const args = ["--host", "local", "--since", "2026-09-15", "--out", out, "--data", data];
    const r = run(SCRIPT, args);
    expect(r.stderr).toBe("");
    expect(JSON.parse(fs.readFileSync(data, "utf8"))).toMatchObject([
      { text: "list the files", replyChars: 10, model: "demo-model" },
    ]);
  });
});

describe("visual-correspondence/render.py", () => {
  it("draws a column that has no items", () => {
    const spec = {
      title: "Plan and result",
      left: { label: "Plan", unmatched: "not built", items: [{ id: "a", name: "Alarm" }] },
      right: { label: "Result", unmatched: "not planned", items: [] },
      links: [],
    };
    const r = run("visual-correspondence/render.py", [write("spec.json", JSON.stringify(spec))]);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("Plan — not built (1):");
  });
});

describe("status-board-hover/board.py", () => {
  it("prints a bar's own text as text", () => {
    const row = { id: "A", name: "Alpha", cells: { done: { value: 40, text: "<b>4</b> of 10" } } };
    const spec = {
      columns: [{ key: "done", label: "Done", type: "bar" }],
      groups: [{ name: "Work", color: "#2e8b57", rows: [row] }],
    };
    const r = run("status-board-hover/board.py", [write("spec.json", JSON.stringify(spec))]);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("&lt;b&gt;4&lt;/b&gt; of 10");
  });
});

describe("writing/audit-paper-posts.py", () => {
  /** A WordPress that pages like the real one, behind a `curl` of our own. */
  const CURL = `#!/usr/bin/env python3
import json, os, sys, urllib.parse
q = urllib.parse.parse_qs(urllib.parse.urlparse(sys.argv[-1]).query)
size, page = int(q["per_page"][0]), int(q.get("page", ["1"])[0])
posts = json.load(open(os.path.join(os.environ["HOME"], "posts.json")))[(page - 1) * size:][:size]
print(json.dumps(posts if posts or page == 1 else {"code": "rest_post_invalid_page_number"}))
`;
  const post = (id: number, ...pdfs: string[]) => ({
    id,
    status: "publish",
    slug: `post-${id}`,
    content: { raw: pdfs.map((pdf) => `<a href="/uploads/2026/01/${pdf}">pdf</a>`).join(" ") },
  });

  function audit(papers: string[], posts: unknown[]): string {
    write("bin/curl", CURL, 0o700);
    write(".openclaw/workspace/skills/wordpress-ultimate/.env", "WP_USER=demo\n");
    write("posts.json", JSON.stringify(posts));
    for (const paper of papers) {
      write(`Documents/AI_reports/Papers/${paper}`, "# Paper\n");
    }
    const r = run("writing/audit-paper-posts.py", []);
    expect(r.stderr).toBe("");
    return r.stdout;
  }

  it("finds a post that is not on the first page", () => {
    const others = Array.from({ length: 100 }, (_, i) => post(i + 1));
    const out = audit(["J01/alpha-v1.0.md"], [...others, post(500, "alpha-v1.0.pdf")]);
    expect(out).toContain("CURRENT (1)");
    expect(out).toContain("post 500 v1.0");
  });

  it("compares a paper with the newest PDF its post links", () => {
    const pdfs = ["alpha-v1.0.pdf", "alpha-v1.1.pdf", "alpha-v1.2.pdf", "alpha-v1.10.pdf"];
    const out = audit(["J01/alpha-v1.10.md"], [post(7, ...pdfs)]);
    expect(out).toContain("STALE (0)");
    expect(out).toContain("post 7 v1.10");
  });

  it("names a paper folder it cannot compare", () => {
    expect(audit(["J02-beta/beta.md"], [])).toMatch(/NO VERSION \(1\)[^\n]*\n {2}J02-beta/);
  });
});
