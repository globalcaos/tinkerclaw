import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const recipe = (rel: string) => fileURLToPath(new URL(`../recipes/${rel}`, import.meta.url));

/** The scripts are run by a worker on a POSIX host; Windows has neither the interpreter name nor file modes. */
const posix = process.platform !== "win32";

describe.skipIf(!posix)("recipe python scripts", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-py-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const python = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("python3", args, {
      encoding: "utf8",
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
      timeout: 30_000,
    });

  /** Runs a shipped script after `prelude`, which can replace the network or the clock. */
  const pythonWith = (prelude: string, args: string[]) =>
    python([
      "-c",
      `${prelude}\nimport runpy, sys\nsys.argv = sys.argv[1:]\nrunpy.run_path(sys.argv[0], run_name="__main__")\n`,
      ...args,
    ]);

  const write = (rel: string, content: string | Buffer) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  describe("visual-correspondence/render.py", () => {
    const side = (label: string, names: string[]) => ({
      label,
      unmatched: `no partner in ${label}`,
      items: names.map((name) => ({ id: name, name })),
    });
    const render = (left: string[], right: string[], links: Array<Record<string, string>> = []) =>
      python([
        recipe("visual-correspondence/render.py"),
        write(
          "spec.json",
          JSON.stringify({
            title: "Coverage",
            left: side("Requirements", left),
            right: side("Tests", right),
            links,
          }),
        ),
      ]);

    it.each([
      ["right", ["R-1"], [], "R-1"],
      ["left", [], ["T-1"], "T-1"],
    ])("draws the diagram when the %s side is empty", (_side, left, right, name) => {
      const run = render(left, right);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(name);
      expect(run.stdout).toContain("no partner in");
    });

    it("names every link that points at an unknown item, and draws nothing", () => {
      const run = render(
        ["R-1", "R-2"],
        ["T-1"],
        [
          { from: "R-1", to: "T-1" },
          { from: "R-2", to: "T-9" },
          { from: "R-8", to: "T-1" },
        ],
      );
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).not.toContain("Traceback");
      expect(run.stderr).toContain("R-2 -> T-9");
      expect(run.stderr).toContain("R-8 -> T-1");
      expect(run.stderr).not.toContain("R-1 -> T-1");
    });
  });

  describe("movie-radar/build.py", () => {
    interface Release {
      imdb: string;
      seeders: number;
      name: string;
    }
    /** `top` and `hot` are the two torrent lists, `yts` the other site's; IMDb fails for a request with `noImdb`. */
    interface Net {
      top?: Release[];
      hot?: Release[];
      yts?: Array<Record<string, unknown>>;
      noImdb?: string;
    }
    const release = (n: number, seeders: number, kind = "2160p.WEB-DL"): Release => ({
      imdb: `tt${String(n).padStart(7, "0")}`,
      seeders,
      name: `Sample.Film.${n}.2026.${kind}`,
    });
    const radar = (net: Net, ...more: string[]) => {
      const out = path.join(dir, "renders", "radar");
      const run = pythonWith(
        `
import io, json, re, urllib.error, urllib.request
net = json.loads(r"""${JSON.stringify(net)}""")
def reply(req, timeout=None):
    url = req.full_url
    if "apibay.org" in url:
        body = net.get("hot" if "48h_" in url else "top", [])
    elif "graphql.imdb.com" in url:
        asked = re.findall(r"tt\\d+", req.data.decode())
        if net.get("noImdb") in asked:
            raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)
        body = {"data": {"titles": [{"id": i, "titleText": {"text": "Film " + i[-3:]},
                                     "ratingsSummary": {"aggregateRating": 7.1, "voteCount": 5000}} for i in asked]}}
    elif "justwatch" in url:
        body = {"data": {"popularTitles": {"edges": []}}}
    else:
        body = {"data": {"movies": net.get("yts", [])}}
    return io.BytesIO(json.dumps(body).encode())
urllib.request.urlopen = reply
`,
        [recipe("movie-radar/build.py"), "--out", out, "--have", "", "--pages", "1", ...more],
      );
      const json = (name: string) => JSON.parse(fs.readFileSync(path.join(out, name), "utf-8"));
      return { run, out, json };
    };

    it("writes diff.json on the first run, when the output folder does not exist yet", () => {
      const { run, out, json } = radar({ top: [release(1, 50)], hot: [release(1, 50)] });
      expect(run.status, run.stderr).toBe(0);
      expect(fs.readdirSync(out).toSorted()).toEqual([
        "block.html",
        "data.json",
        "diff.json",
        "preview.html",
      ]);
      expect(json("diff.json").torrent_only).toEqual([["Film 001", 0, 1]]);
    });

    it("keeps a cinema recording out of the grid when only the 48-hour list has it", () => {
      const { run, json } = radar({ top: [release(1, 50)], hot: [release(2, 400, "HDCAM")] });
      expect(run.status, run.stderr).toBe(0);
      expect(json("data.json").map((r: { title: string }) => r.title)).toEqual(["Film 001"]);
      expect(json("diff.json").cam).toEqual([["Film 002", 400]]);
    });

    it("counts the seeders of a film that only the 48-hour list has once", () => {
      const { run, out, json } = radar({ top: [release(1, 170)], hot: [release(2, 90)] });
      expect(run.status, run.stderr).toBe(0);
      expect(json("data.json").map((r: { title: string }) => r.title)).toEqual([
        "Film 001",
        "Film 002",
      ]);
      const page = fs.readFileSync(path.join(out, "block.html"), "utf-8");
      expect(page).toContain("#1 · 170<");
      expect(page).toContain("#2 · 90<");
    });

    it("goes on with the other films when IMDb refuses one request", () => {
      const top = Array.from({ length: 51 }, (_, i) => release(i + 1, 1000 - i));
      const { run, json } = radar({ top, noImdb: "tt0000051" });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).toContain("imdb");
      expect(json("data.json")[0].title).toBe("Film 001");
    });

    const recent = { imdb_code: "tt0000099", title: "Film 099", year: new Date().getFullYear() };

    it("still shows the torrent grid when IMDb refuses the list to compare it with", () => {
      const { run, json } = radar({ top: [release(1, 50)], yts: [recent], noImdb: "tt0000099" });
      expect(run.status, run.stderr).toBe(0);
      expect(json("data.json").map((r: { title: string }) => r.title)).toEqual(["Film 001"]);
    });

    it.each([
      ["cross", { top: [release(1, 50)], noImdb: "tt0000001" }],
      ["imdb", { yts: [recent], noImdb: "tt0000099" }],
    ])("says so and stops when IMDb answers nothing at all (mode %s)", (mode, net) => {
      const { run } = radar(net, "--mode", mode);
      expect(run.status).toBe(1);
      expect(run.stderr).not.toContain("Traceback");
      expect(run.stderr).toContain("IMDb");
    });
  });

  describe("supervise-child-agent/child-activity-report.py", () => {
    const TYPED = "the door code is sample-pass-1234";
    /** One stored line: a turn of the CLI bridge, or an entry of a gateway transcript. */
    const cli = (timestamp: unknown, content: string) =>
      JSON.stringify({ type: "user", timestamp, message: { content } });
    const cliReply = (tools: number) =>
      JSON.stringify({
        type: "assistant",
        message: {
          model: "m",
          content: Array.from({ length: tools }, () => ({ type: "tool_use" })),
        },
      });
    const gateway = (id: string, timestamp: unknown, content: string) =>
      JSON.stringify({ type: "message", id, timestamp, message: { role: "user", content } });
    const gatewayReply = (tools: number) =>
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: Array.from({ length: tools }, () => ({ type: "toolCall" })),
        },
      });
    const turnFile = (name: string, ...lines: string[]) =>
      write(`.claude/projects/p/${name}`, `${lines.join("\n")}\n`);
    const sessionFile = (name: string, ...lines: string[]) =>
      write(`.openclaw/agents/main/sessions/${name}`, `${lines.join("\n")}\n`);
    /** The usual umask of a shared host: a new file is readable by every account. */
    const report = (data: string, ...more: string[]) => {
      const args = ["--host", "local", "--since", "2026-01-01", "--out", path.join(dir, "r.html")];
      return pythonWith("import os\nos.umask(0o022)", [
        recipe("supervise-child-agent/assets/child-activity-report.py"),
        ...args,
        "--data",
        data,
        ...more,
      ]);
    };
    const rows = (...more: string[]): Array<{ text: string; sent: string; tools: number }> => {
      const data = path.join(dir, "rows.json");
      const run = report(data, ...more);
      expect(run.status, run.stderr).toBe(0);
      return JSON.parse(fs.readFileSync(data, "utf-8"));
    };

    it("writes the raw rows to a file only its owner can read", () => {
      turnFile("turn-0001.jsonl", cli("2026-01-05T10:00:00Z", TYPED));
      const data = path.join(dir, "rows.json");
      const run = report(data);
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(fs.readFileSync(data, "utf-8"))[0].text).toBe(TYPED);
      expect((fs.statSync(data).mode & 0o777).toString(8)).toBe("600");
    });

    it("does not reuse a file that others can read, nor follow a link left at that path", () => {
      turnFile("turn-0001.jsonl", cli("2026-01-05T10:00:00Z", TYPED));
      const open = path.join(dir, "open.json");
      fs.writeFileSync(open, "[]", { mode: 0o644 });
      const data = path.join(dir, "rows.json");
      fs.symlinkSync(open, data);
      const run = report(data);
      expect(run.status, run.stderr).toBe(0);
      expect(fs.readFileSync(open, "utf-8")).toBe("[]");
      expect(fs.lstatSync(data).isSymbolicLink()).toBe(false);
      expect((fs.statSync(data).mode & 0o777).toString(8)).toBe("600");
    });

    it("keeps two turns with the same words in the same minute, each with its own work", () => {
      sessionFile(
        "aaaa1111-0000.jsonl",
        gateway("m1", "2026-01-05T10:00:01Z", "continue"),
        gatewayReply(2),
        gateway("m2", "2026-01-05T10:00:29Z", "continue"),
        gatewayReply(3),
      );
      expect(rows().map((r) => [r.sent, r.tools])).toEqual([
        ["2026-01-05T10:00:01", 2],
        ["2026-01-05T10:00:29", 3],
      ]);
    });

    it("counts a prompt once when both stores hold it, pairing each copy with one turn", () => {
      turnFile("turn-0001.jsonl", cli("2026-01-05T10:00:02Z", "continue"), cliReply(4));
      const lines = [
        gateway("m1", "2026-01-05T10:00:01Z", "continue"),
        gateway("m2", "2026-01-05T10:00:29Z", "continue"),
        gatewayReply(3),
      ];
      sessionFile("aaaa1111-0000.jsonl", ...lines);
      // a reset leaves the whole transcript behind under another name
      sessionFile("aaaa1111-0000.jsonl.reset.2026-01-06", ...lines);
      expect(rows().map((r) => [r.sent, r.tools])).toEqual([
        ["2026-01-05T10:00:01", 4],
        ["2026-01-05T10:00:29", 3],
      ]);
    });

    it.each([
      ["a bare date takes in that whole day", "2026-01-05", ["morning", "evening"]],
      ["a time stops there", "2026-01-05T12:00:00", ["morning"]],
    ])("--until: %s", (_name, until, texts) => {
      turnFile(
        "turn-0001.jsonl",
        cli("2026-01-05T08:00:00Z", "morning"),
        cli("2026-01-05T23:59:59Z", "evening"),
        cli("2026-01-06T00:00:00Z", "next day"),
      );
      expect(rows("--until", until).map((r) => r.text)).toEqual(texts);
    });

    it.each([
      ["null", null],
      ["a number", 1767607200000],
    ])("leaves out a prompt whose time is %s, and reports the others", (_name, time) => {
      turnFile(
        "turn-0001.jsonl",
        cli(time, "cli without a time"),
        cli("2026-01-05T10:00:00Z", "a"),
      );
      sessionFile(
        "aaaa1111-0000.jsonl",
        gateway("m1", "2026-01-05T11:00:00Z", "b"),
        gatewayReply(1),
        gateway("m2", time, "gateway without a time"),
        gatewayReply(5),
      );
      expect(rows().map((r) => [r.text, r.tools])).toEqual([
        ["a", 0],
        ["b", 1],
      ]);
    });
  });

  describe("big-software-design-by-phases/server.py", () => {
    /** Serves the page from a free loopback port inside the script's own process and runs `steps`. */
    const serve = (steps: string) => {
      const run = python([
        "-c",
        `
import glob, http.client, json, os, runpy, sys, threading
folder = sys.argv[2]
sys.argv = [sys.argv[1], "--dir", folder]
app = runpy.run_path(sys.argv[0], run_name="served")
server = app["ThreadingHTTPServer"](("127.0.0.1", 0), app["Handler"])
threading.Thread(target=server.serve_forever, daemon=True).start()
own = "127.0.0.1:%d" % server.server_port
def save(note, headers=None):
    c = http.client.HTTPConnection(own, timeout=10)
    c.request("POST", "/save", json.dumps({"rows": [note]}), headers or {"Origin": "http://" + own})
    return c.getresponse().status
latest = os.path.join(folder, "feedback", "latest.json")
note = lambda path: json.load(open(path))["rows"][0]
archives = lambda: sorted(glob.glob(os.path.join(folder, "feedback", "feedback-*.json")))
${steps}
server.shutdown()
`,
        recipe("big-software-design-by-phases/server.py"),
        dir,
      ]);
      expect(run.status, run.stderr).toBe(0);
      return JSON.parse(run.stdout);
    };

    it.each([
      ["another origin", `{"Origin": "http://127.0.0.1:9", "Content-Type": "text/plain"}`],
      ["a sandboxed page", `{"Origin": "null", "Content-Type": "text/plain"}`],
      ["another site, by the browser's own mark", `{"Sec-Fetch-Site": "cross-site"}`],
    ])("refuses a save sent by %s", (_name, headers) => {
      const got = serve(`
first = save("mine")
second = save("theirs", ${headers})
print(json.dumps([first, second, note(latest), len(archives())]))`);
      expect(got).toEqual([200, 403, "mine", 1]);
    });

    it("accepts its own page behind a proxy that keeps the host name, and a plain client", () => {
      const got = serve(`
print(json.dumps([
    save("proxied", {"Host": "review.example", "Origin": "https://review.example", "Sec-Fetch-Site": "same-origin"}),
    save("command line", {"Content-Type": "application/json"}),
]))`);
      expect(got).toEqual([200, 200]);
    });

    it("keeps every one of many saves, in the order they came", () => {
      const got = serve(`
codes = {save(n) for n in range(25)}
print(json.dumps([sorted(codes), [note(p) for p in archives()], note(latest)]))`);
      expect(got).toEqual([[200], Array.from({ length: 25 }, (_, i) => i), 24]);
    });

    it("never changes latest.json under a page that is reading it", () => {
      const got = serve(`
save("first")
reader = open(latest)
save("second")
print(json.dumps([json.load(reader)["rows"], note(latest), sorted(os.listdir(os.path.dirname(latest)))[-1]]))`);
      expect(got).toEqual([["first"], "second", "latest.json"]);
    });
  });

  describe("general-coding-principles/commit_diagram.py", () => {
    /** A repo with one pushed branch; `steps` then moves one side. Prints what the page says of it. */
    const remoteState = (steps: string) => {
      const run = python([
        "-c",
        `
import runpy, subprocess, sys
folder = sys.argv[2]
def git(where, *args):
    who = ["-c", "user.name=Sample", "-c", "user.email=sample@example.com"]
    return subprocess.run(["git", *who, "-C", where, *args], check=True, text=True, capture_output=True).stdout.strip()
def commit(where, name):
    git(where, "commit", "-q", "--allow-empty", "-m", name)
work, other, shared = folder + "/work", folder + "/other", folder + "/shared.git"
git(folder, "init", "-q", "--bare", shared)
git(folder, "init", "-q", work)
git(work, "symbolic-ref", "HEAD", "refs/heads/main")
commit(work, "base")
git(work, "checkout", "-q", "-b", "feat/a")
commit(work, "one")
git(work, "remote", "add", "origin", shared)
git(work, "push", "-q", "origin", "main", "feat/a")
git(folder, "clone", "-q", "-b", "feat/a", shared, other)
${steps}
print(runpy.run_path(sys.argv[1])["remote_state"](work, "main..feat/a", "origin"))
`,
        recipe("general-coding-principles/commit_diagram.py"),
        dir,
      ]);
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.trim();
    };

    it.each([
      ["the same commit", "", /up to date/],
      ["a local commit not pushed yet", `commit(work, "two")`, /not pushed/],
      [
        "a commit someone else pushed",
        `commit(other, "theirs"); git(other, "push", "-q"); git(work, "fetch", "-q")`,
        /newer commits/,
      ],
      [
        "a remote commit this clone has not fetched",
        `commit(other, "theirs"); git(other, "push", "-q")`,
        /differs/,
      ],
      [
        "both sides moved",
        `commit(work, "two"); commit(other, "theirs"); git(other, "push", "-q"); git(work, "fetch", "-q")`,
        /differs/,
      ],
    ])("tells how the branch and its remote differ: %s", (_name, steps, says) => {
      const said = remoteState(steps);
      expect(said).toMatch(says);
      expect(said).not.toContain("behind");
    });
  });

  describe("product-comparison-chart/win-arm-census.py", () => {
    /** The smallest file with a PE header for this processor. */
    const pe = (machine: number) => {
      const file = Buffer.alloc(0x46);
      file.write("MZ", 0);
      file.writeUInt32LE(0x40, 0x3c);
      file.write("PE\0\0", 0x40);
      file.writeUInt16LE(machine, 0x44);
      return file;
    };
    const X64 = 0x8664;

    it("counts only real drivers: a text file named .sys does not stop a program on ARM", () => {
      write("Program Files/Old Game/game.exe", pe(X64));
      write("Program Files/Old Game/CONFIG.SYS", "FILES=40\r\n");
      write("Program Files/Capture Tool/capture.exe", pe(X64));
      write("Program Files/Capture Tool/capture.sys", pe(X64));
      const run = python([recipe("product-comparison-chart/win-arm-census.py"), dir]);
      expect(run.status, run.stderr).toBe(0);
      const [stops, translated] = run.stdout.split("== ").slice(1);
      expect(stops).toContain("Capture Tool");
      expect(stops).not.toContain("Old Game");
      expect(translated).toContain("Old Game");
      expect(translated).not.toContain("CONFIG.SYS");
    });
  });

  describe("writing/audit-paper-posts.py", () => {
    /** Runs the audit over the papers written under the temp home; `pdf` is what the live post links. */
    const audit = (pdf: string) => {
      write(".openclaw/workspace/skills/wordpress-ultimate/.env", "WP_USER=sample\n");
      const posts = [
        {
          id: 7,
          status: "publish",
          slug: "sample",
          content: { raw: `<a href="/wp-content/uploads/2026/01/${pdf}">PDF</a>` },
        },
      ];
      const run = pythonWith(
        `
import subprocess
subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout=r"""${JSON.stringify(posts)}""", stderr="")
`,
        [recipe("writing/audit-paper-posts.py")],
      );
      expect(run.status, run.stderr).toBe(0);
      const bucket = (name: string) =>
        run.stdout.split("\n\n").find((part) => part.includes(` ${name} (`)) ?? "";
      return { current: bucket("CURRENT"), stale: bucket("STALE"), fresh: bucket("NEW") };
    };
    const paper = (name: string, text = "body") =>
      write(`Documents/AI_reports/Papers/J8_curiosity/${name}`, text);
    const OLD = "2026-01-02-curiosity-motivation-v1.0";

    it.each([
      ["a version line under the title", `# Curiosity\n\n**Version 6.0** · 2026-02-01\n\nbody\n`],
      ["the front matter", `---\ntitle: "Curiosity"\nversion: "6.0"\n---\n\nbody\n`],
      ["the title", `# Curiosity v6.0\n\nbody\n`],
      ["the footer", `# Curiosity\n\nbody\n\n_Paper 8 | Version 6.0 | 2026-02-01_\n`],
    ])("reads the version of an undated manuscript from %s", (_name, text) => {
      paper(`${OLD}.md`);
      paper("curiosity-motivation.md", text);
      const got = audit(`${OLD}.pdf`);
      expect(got.current).not.toContain("J8_curiosity");
      expect(got.stale).toContain("J8_curiosity");
      expect(got.stale).toContain("latest v6.0");
      expect(got.stale).toContain("(curiosity-motivation.md)");
    });

    it("still finds the post when the latest manuscript has another name than the dated ones", () => {
      paper("2026-01-02-novelty-v1.0.md");
      paper("curiosity-motivation.md", "**Version 6.0**\n");
      const got = audit("2026-01-02-novelty-v1.0.pdf");
      expect(got.stale).toContain("J8_curiosity");
      expect(got.fresh).not.toContain("J8_curiosity");
    });

    it("takes no version from a sentence about other software, nor from a plan or a synthesis", () => {
      paper(`${OLD}.md`);
      paper(
        "curiosity-motivation.md",
        "# Curiosity\n\nWe ran it on gateway version 9.4 and v8.1.\n",
      );
      paper("curiosity-plan.md", "**Version 7.0**\n");
      paper("curiosity-synthesis.md", "**Version 7.0**\n");
      expect(audit(`${OLD}.pdf`).current).toContain("latest v1.0");
    });

    it("does not call a post current when its PDF names no version", () => {
      paper("2026-01-02-curiosity-motivation-v2.0.md");
      const got = audit("curiosity-motivation.pdf");
      expect(got.current).not.toContain("J8_curiosity");
      expect(got.stale).toContain("curiosity-motivation.pdf");
      expect(got.stale).not.toContain("None");
    });
  });
});
