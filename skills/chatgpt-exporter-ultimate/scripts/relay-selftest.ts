/**
 * Regression tests for the browser-relay exporter's file-safety behaviour.
 *
 * These cover the three relay-side findings from the 1.9.0 scan:
 *   - files and directories got their private mode only at CREATION, so reusing an existing
 *     permissive path left conversation text world-readable;
 *   - redaction was applied to index.json and the per-conversation files but NOT to summary.md,
 *     so a "redacted" export still listed every conversation title in clear;
 *   - allowUnsafeDest let a caller switch the destination guard off.
 *
 * Plus the destination check itself, which must resolve symlinks before judging a path, and
 * (1.9.2) nested entries inside a reused export directory: a symlinked or hard-linked index.json,
 * summary.md, manifest or conversation file, a symlinked conversations/ directory, and a
 * symlinked destination leaf must all be refused without touching the link target. And the race
 * the scan asked about: the export directory swapped for a symlink between validation and the
 * open (and, on Linux, swapped back again right after the open).
 *
 * And `limit`: with `limit: N`, index.json and summary.md must name only the first N
 * conversations of the list, the ones the consent text promises, in index-only mode too.
 *
 * And (1.9.4) a git repository rooted AT the home directory, as a .git directory or a worktree's
 * .git file, or ABOVE it. The Git probe used to stop at home, so every path under such a home
 * passed. destinationObjection must refuse all three, and an export must be refused (the default
 * destination too) with nothing created on disk and the browser never called.
 *
 * No network. The relay is driven with a stub browserEvaluate, so nothing contacts chatgpt.com
 * and no real conversation is ever read. Everything happens inside a throwaway HOME.
 *
 * Run:  node --experimental-strip-types scripts/relay-selftest.ts
 */

import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  statSync,
  readFileSync,
  rmSync,
  symlinkSync,
  realpathSync,
  chmodSync,
  linkSync,
  readdirSync,
  renameSync,
  existsSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import {
  destinationObjection,
  exportChatGPTConversations,
  _testing,
} from "./export-conversations.ts";

let pass = 0;
let fail = 0;

function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`✓ PASS: ${name}`);
    pass++;
  } else {
    console.log(`✗ FAIL: ${name}${detail ? ` — ${detail}` : ""}`);
    fail++;
  }
}

// A throwaway HOME. realpath it: on macOS $TMPDIR is under a symlinked /var, which would make
// every path look like the symlink bug under test.
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "cge-relay-")));
const OUTSIDE = realpathSync(mkdtempSync(join(tmpdir(), "cge-outside-")));
process.env.HOME = HOME;
delete process.env.CHATGPT_EXPORT_DISABLE;

const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8);

async function main(): Promise<void> {
  const scriptDir = dirname(resolve(process.argv[1]));

  // The Git probe walks up to the filesystem root (1.9.4), so a stray .git above the temp directory
  // (an empty /tmp/.git has been seen) would refuse every destination here, and cases would fail
  // for a reason not theirs.
  for (let up = dirname(HOME); ; up = dirname(up)) {
    if (existsSync(join(up, ".git"))) {
      console.error(
        `✗ cannot run: ${join(up, ".git")} sits above the temp directory, so every destination ` +
          "under it is inside a git repository. Set TMPDIR to a directory outside any git " +
          "repository.",
      );
      rmSync(HOME, { recursive: true, force: true });
      rmSync(OUTSIDE, { recursive: true, force: true });
      process.exit(2);
    }
    if (dirname(up) === up) break;
  }

  // ---------------------------------------------------------------- destination vetting
  mkdirSync(join(HOME, "Dropbox", "exports"), { recursive: true });
  mkdirSync(join(HOME, "code", "project", ".git"), { recursive: true });
  mkdirSync(join(HOME, "safe"), { recursive: true });

  ok(
    "a plain directory under home is accepted",
    destinationObjection(join(HOME, "safe", "2026-01-01")) === null,
  );

  ok(
    "a literal path outside home is refused",
    (destinationObjection(join(OUTSIDE, "x")) ?? "").includes("outside your home"),
  );

  ok(
    "a literal synced folder is refused",
    (destinationObjection(join(HOME, "Dropbox", "exports")) ?? "").includes("synced"),
  );

  ok(
    "a literal git repository is refused",
    (destinationObjection(join(HOME, "code", "project", "exports")) ?? "").includes("git"),
  );

  // The deepest existing folder is "/" (fixed 1.9.5): the tail lost its first character, so
  // /X<home without its leading slash>/exports was judged as <home>/exports and passed.
  ok(
    "a path whose first folder does not exist is judged as written",
    (destinationObjection(`/X${HOME.slice(1)}/exports`) ?? "").includes("outside your home"),
  );

  // The 1.9.0 shape: a literal path that looks fine and resolves somewhere it is not.
  symlinkSync(OUTSIDE, join(HOME, "escape"));
  ok(
    "a symlink under home pointing outside home is refused",
    (destinationObjection(join(HOME, "escape", "exports")) ?? "").includes("outside your home"),
  );

  symlinkSync(join(HOME, "Dropbox"), join(HOME, "notsynced"));
  ok(
    "a symlink whose name hides a synced target is refused",
    (destinationObjection(join(HOME, "notsynced", "exports")) ?? "").includes("synced"),
  );

  symlinkSync(join(HOME, "code", "project"), join(HOME, "plain"));
  ok(
    "a symlink into a git repository is refused",
    (destinationObjection(join(HOME, "plain", "exports")) ?? "").includes("git"),
  );

  // A dangling symlink (fixed 1.9.5): existsSync followed it, took it for a missing folder and
  // approved the path as if the link were a plain folder in home.
  symlinkSync(join(HOME, "Dropbox", "notyet"), join(HOME, "dangling"));
  ok(
    "a dangling symlink is refused, not taken for a missing folder",
    destinationObjection(join(HOME, "dangling", "exports")) !== null,
  );

  mkdirSync(join(HOME, "a"), { recursive: true });
  symlinkSync(OUTSIDE, join(HOME, "a", "link"));
  ok(
    "a symlinked ancestor with a not-yet-created tail is refused",
    (destinationObjection(join(HOME, "a", "link", "2026-01-01")) ?? "").includes(
      "outside your home",
    ),
  );

  // An empty or relative HOME (fixed 1.9.5). os.homedir() returned it as is and realpath read it
  // against the current folder, so the current folder counted as home.
  {
    const cwdHome = realpathSync(mkdtempSync(join(tmpdir(), "cge-cwdhome-")));
    const cwd = process.cwd();
    try {
      process.chdir(cwdHome);
      for (const bad of ["", "."]) {
        process.env.HOME = bad;
        const o = destinationObjection(join(cwdHome, "exports")) ?? "";
        ok(
          `HOME=${JSON.stringify(bad)} does not make the current folder home`,
          o.includes("not an absolute path"),
          o || "accepted",
        );
      }
    } finally {
      process.env.HOME = HOME;
      process.chdir(cwd);
      rmSync(cwdHome, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------- relay stub
  const TITLE_SECRET = "invoice for sk-abcdefghijklmnopqrstuvwx";
  const ITEMS = [{ id: "c1", title: TITLE_SECRET, create_time: 1, update_time: 2 }];

  const stubEvaluate = async (js: string): Promise<string> => {
    if (js.includes("conversations?offset")) {
      return JSON.stringify({ items: ITEMS, total: 1, limit: 100, offset: 0 });
    }
    return JSON.stringify({
      title: TITLE_SECRET,
      create_time: 1,
      update_time: 2,
      mapping: {
        m1: {
          id: "m1",
          message: {
            id: "m1",
            author: { role: "user" },
            create_time: 1,
            content: { content_type: "text", parts: ["my key is sk-abcdefghijklmnopqrstuvwx"] },
          },
          parent: null,
          children: [],
        },
      },
    });
  };

  // A '..' after a symlink (fixed 1.9.5). resolve() folded it as text while mkdir followed the
  // link: $HOME/link/../made passed as $HOME/made and was created next to the link's target.
  {
    mkdirSync(join(OUTSIDE, "deep"), { recursive: true });
    symlinkSync(join(OUTSIDE, "deep"), join(HOME, "updot"));
    let message = "";
    try {
      await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: `${HOME}/updot/../made`,
      });
    } catch (e) {
      message = String(e);
    }
    ok(
      "a '..' after a symlink is refused and creates nothing next to the link's target",
      message.includes("'.' or '..' component") && !existsSync(join(OUTSIDE, "made")),
      message || "export completed",
    );

    // The same path in the "~/" form. join() folded the '..' while expanding "~", so the
    // component check never saw it and ~/updot/../made was accepted as ~/made.
    message = "";
    try {
      await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: "~/updot/../made",
      });
    } catch (e) {
      message = String(e);
    }
    ok(
      "a '..' in a ~/ path is refused, not folded while expanding ~",
      message.includes("'.' or '..' component") && !existsSync(join(HOME, "made")),
      message || "export completed",
    );
  }

  // ---------------------------------------------------------------- a repository at home or above it
  // Fixed 1.9.4. The Git probe stopped at the canonical home, so ~/.git (a dotfiles repo) or a
  // repository rooted above home was never seen and every path under that home passed. homedir()
  // reads process.env.HOME at call time, so HOME is switched for these cases and always restored.
  {
    const gitScratch = realpathSync(mkdtempSync(join(tmpdir(), "cge-githome-")));
    const gitHome = join(gitScratch, "githome");
    const gitFileHome = join(gitScratch, "gitfilehome");
    const aboveHome = join(gitScratch, "above", "home", "me");
    mkdirSync(join(gitHome, ".git"), { recursive: true });
    mkdirSync(gitFileHome, { recursive: true });
    writeFileSync(join(gitFileHome, ".git"), "gitdir: /somewhere\n");
    mkdirSync(join(gitScratch, "above", ".git"), { recursive: true });
    mkdirSync(aboveHome, { recursive: true });

    const objectionUnder = (home: string, dest: string): string => {
      process.env.HOME = home;
      try {
        return destinationObjection(dest) ?? "";
      } finally {
        process.env.HOME = HOME;
      }
    };

    let calls = 0;
    const countingEvaluate = async (js: string): Promise<string> => {
      calls++;
      return stubEvaluate(js);
    };
    const expectGitHomeRefusal = async (
      name: string,
      run: () => Promise<unknown>,
      mustNotExist: string,
    ): Promise<void> => {
      calls = 0;
      let message = "";
      try {
        await run();
      } catch (e) {
        message = String(e);
      }
      ok(
        `${name} is refused, naming the git repository and that no folder under home can pass`,
        message.includes("Refusing to export") &&
          message.includes("git repository") &&
          message.includes("No folder under your home can pass"),
        message || "export completed",
      );
      ok(`${name} creates nothing on disk`, !existsSync(mustNotExist), `${mustNotExist} exists`);
      ok(`${name} never calls the browser`, calls === 0, `browserEvaluate was called ${calls}x`);
    };

    try {
      const atHome = objectionUnder(
        gitHome,
        join(gitHome, ".local", "share", "chatgpt-export", "2026-01-01"),
      );
      ok(
        "a git repository rooted at home (.git directory) is refused",
        atHome.includes("git repository rooted at your home directory"),
        atHome || "accepted",
      );
      const atHomeFile = objectionUnder(gitFileHome, join(gitFileHome, "exports"));
      ok(
        "a git repository rooted at home (.git file, as in a worktree) is refused",
        atHomeFile.includes("git repository rooted at your home directory"),
        atHomeFile || "accepted",
      );
      const above = objectionUnder(aboveHome, join(aboveHome, "exports"));
      ok(
        "a git repository rooted above home is refused",
        above.includes("git repository rooted above your home directory"),
        above || "accepted",
      );

      process.env.HOME = gitHome;
      await expectGitHomeRefusal(
        "an export into a home that is a git repository",
        () =>
          exportChatGPTConversations({
            browserEvaluate: countingEvaluate,
            confirmed: true,
            outputDir: join(gitHome, "exports", "2026-01-01"),
          }),
        join(gitHome, "exports"),
      );

      // EXPORT_ROOT is fixed when the module loads, from the HOME of that moment, and this file's
      // static import ran before HOME was switched. A fresh instance imported now has its default
      // destination under the git home, as in real use, where HOME does not change.
      const fresh: { exportChatGPTConversations: typeof exportChatGPTConversations } = await import(
        `./export-conversations.ts?githome=${Date.now()}`
      );
      await expectGitHomeRefusal(
        "an export to the default destination in that home",
        () =>
          fresh.exportChatGPTConversations({ browserEvaluate: countingEvaluate, confirmed: true }),
        join(gitHome, ".local"),
      );
    } finally {
      process.env.HOME = HOME;
      rmSync(gitScratch, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------- reused permissive paths
  // The exact failure the scanner named: the directory and the files already exist, wide open,
  // from an earlier run or a careless mkdir. mkdir/writeFile `mode` is ignored when the target
  // exists, so 1.9.0 left them at 0777/0666 while telling the caller 0700/0600.
  // Since 1.9.4 an export writes over only the files an earlier export into the folder lists, so
  // the folder comes from an earlier export by this tool, then is loosened by hand.
  const REUSED = join(HOME, "safe", "reused");
  await exportChatGPTConversations({
    browserEvaluate: stubEvaluate,
    confirmed: true,
    outputDir: REUSED,
    indexOnly: false,
    redact: true,
  });
  writeFileSync(join(REUSED, "index.json"), "stale");
  writeFileSync(join(REUSED, "summary.md"), "stale");
  chmodSync(REUSED, 0o777);
  chmodSync(join(REUSED, "conversations"), 0o777);
  chmodSync(join(REUSED, "index.json"), 0o666);
  chmodSync(join(REUSED, "summary.md"), 0o666);

  const result = await exportChatGPTConversations({
    browserEvaluate: stubEvaluate,
    confirmed: true,
    outputDir: REUSED,
    indexOnly: false,
    redact: true,
  });

  ok(
    "export into a reused directory succeeds",
    result.exported === 1,
    `exported=${result.exported} errors=${result.errors.join("|")}`,
  );

  ok(
    "a reused output directory is forced back to 0700",
    mode(REUSED) === "700",
    `mode is ${mode(REUSED)}`,
  );
  ok(
    "a reused conversations directory is forced back to 0700",
    mode(join(REUSED, "conversations")) === "700",
    `mode is ${mode(join(REUSED, "conversations"))}`,
  );
  ok(
    "a reused index.json is forced back to 0600",
    mode(join(REUSED, "index.json")) === "600",
    `mode is ${mode(join(REUSED, "index.json"))}`,
  );
  ok(
    "a reused summary.md is forced back to 0600",
    mode(join(REUSED, "summary.md")) === "600",
    `mode is ${mode(join(REUSED, "summary.md"))}`,
  );
  ok(
    "a freshly written conversation file is 0600",
    mode(join(REUSED, "conversations", "c1.json")) === "600",
    `mode is ${mode(join(REUSED, "conversations", "c1.json"))}`,
  );
  ok("the manifest is 0600", mode(join(REUSED, ".chatgpt-export-manifest.json")) === "600");

  // ---------------------------------------------------------------- summary redaction
  const summary = readFileSync(join(REUSED, "summary.md"), "utf8");
  ok(
    "summary.md is redacted like every other file",
    !summary.includes("sk-abcdefghijklmnopqrstuvwx"),
    "the secret in the conversation title survived into summary.md",
  );
  ok(
    "summary.md still lists the conversation",
    summary.includes("REDACTED"),
    "expected a redaction marker where the title was",
  );

  const index = readFileSync(join(REUSED, "index.json"), "utf8");
  ok("index.json is still redacted", !index.includes("sk-abcdefghijklmnopqrstuvwx"));

  const convNames = readdirSync(join(REUSED, "conversations"));
  const convMdName = convNames.find((n) => n.endsWith(".md")) ?? "";
  const convMd = readFileSync(join(REUSED, "conversations", convMdName), "utf8");
  ok("conversation markdown is still redacted", !convMd.includes("sk-abcdefghijklmnopqrstuvwx"));

  // The markdown file is named after the title, so the name needs the same filter as the text.
  ok(
    "no file name carries the secret of a title",
    !convNames.some((n) => n.includes("abcdefghijklmnopqrstuvwx")),
    convNames.join(", "),
  );
  ok(
    "summary.md links to the markdown file by its real name",
    summary.includes(`(conversations/${convMdName})`),
    `no link to ${convMdName}`,
  );

  // ---------------------------------------------------------------- a file of yours is never written over (1.9.4)
  // 1.9.3 opened an existing index.json, summary.md or conversation file, wrote over it and listed
  // it, so --purge deleted it as well. An export now writes over only a file that an earlier export
  // into the folder lists; anything else stops it, and the file keeps its content and its mode.
  const MINE = "MY OWN NOTES";
  async function expectOwnFileKept(
    label: string,
    plant: (dir: string) => string,
    indexOnly: boolean,
    refusedUpFront: boolean,
  ): Promise<void> {
    const dir = join(HOME, "safe", `own-${label.replace(/[^a-z0-9]+/gi, "-")}`);
    mkdirSync(join(dir, "conversations"), { recursive: true });
    const own = plant(dir);
    chmodSync(own, 0o644);
    const manifestPath = join(dir, ".chatgpt-export-manifest.json");
    const manifestBefore = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
    let calls = 0;
    const counting = async (js: string): Promise<string> => {
      calls++;
      return stubEvaluate(js);
    };
    let message = "export completed";
    try {
      await exportChatGPTConversations({
        browserEvaluate: counting,
        confirmed: true,
        outputDir: dir,
        indexOnly,
      });
    } catch (e) {
      message = String(e);
    }
    const ownName = own.split("/").pop() ?? own;
    ok(
      `${label}: the export is refused, naming the file`,
      message.includes("Refusing") && message.includes(ownName),
      message,
    );
    ok(`${label}: your file keeps its content`, readFileSync(own, "utf8") === MINE);
    ok(`${label}: your file keeps its mode`, mode(own) === "644", `mode is ${mode(own)}`);
    if (refusedUpFront) {
      ok(`${label}: refused before the browser is called`, calls === 0, `${calls} calls`);
      const manifestAfter = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
      ok(`${label}: refused before a manifest is written`, manifestAfter === manifestBefore);
    }
  }

  await expectOwnFileKept(
    "an index.json of yours in the folder",
    (d) => {
      writeFileSync(join(d, "index.json"), MINE);
      return join(d, "index.json");
    },
    true,
    true,
  );
  await expectOwnFileKept(
    "a summary.md of yours in the folder (full export)",
    (d) => {
      writeFileSync(join(d, "summary.md"), MINE);
      return join(d, "summary.md");
    },
    false,
    true,
  );
  await expectOwnFileKept(
    "a conversation file of yours in conversations/",
    (d) => {
      writeFileSync(join(d, "conversations", "c1.json"), MINE);
      return join(d, "conversations", "c1.json");
    },
    false,
    false,
  );
  await expectOwnFileKept(
    "an index.json beside a manifest from before 1.9.4 (no list)",
    (d) => {
      writeFileSync(
        join(d, ".chatgpt-export-manifest.json"),
        JSON.stringify(
          { format: "chatgpt-export-manifest/1", tool: "old", created_at_epoch: 1 },
          null,
          2,
        ),
      );
      writeFileSync(join(d, "index.json"), MINE);
      return join(d, "index.json");
    },
    true,
    true,
  );
  await expectOwnFileKept(
    "a file of yours at the manifest's name",
    (d) => {
      writeFileSync(join(d, ".chatgpt-export-manifest.json"), MINE);
      return join(d, ".chatgpt-export-manifest.json");
    },
    true,
    true,
  );
  {
    // The writer itself, called the way the export calls it for a name nobody listed.
    const dir = join(HOME, "safe", "own-direct");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.json"), MINE);
    let message = "written";
    try {
      _testing.writePrivate(dir, "index.json", "EXPORT CONTENT");
    } catch (e) {
      message = String(e);
    }
    ok(
      "the writer refuses a file it was not told it wrote",
      message.includes("Refusing") && message.includes("lists it"),
      message,
    );
    ok(
      "the writer leaves that file's content alone",
      readFileSync(join(dir, "index.json"), "utf8") === MINE,
    );
  }

  // ---------------------------------------------------------------- limit caps every file
  // The consent text promises "the N most recent conversations". index.json used to be written
  // from the full list before the cap (and index-only, the default, applied it nowhere), and
  // summary.md listed every title, so `limit: 1` with three conversations wrote all three.
  const LISTED = [
    { id: "c1", title: "newest thread", create_time: 3, update_time: 30 },
    { id: "c2", title: "middle thread", create_time: 2, update_time: 20 },
    { id: "c3", title: "oldest thread", create_time: 1, update_time: 10 },
  ];
  const threeEvaluate = async (js: string): Promise<string> =>
    js.includes("conversations?offset")
      ? JSON.stringify({ items: LISTED, total: 3, limit: 100, offset: 0 })
      : stubEvaluate(js);
  const indexIds = (dir: string): string => {
    const listed = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { id: string }[];
    return listed.map((c) => c.id).join(",");
  };

  const capIndexOnly = join(HOME, "safe", "limit-index-only");
  await exportChatGPTConversations({
    browserEvaluate: threeEvaluate,
    confirmed: true,
    outputDir: capIndexOnly,
    limit: 1,
  });
  ok(
    "limit: 1 caps index.json to the first listed conversation (index-only, the default)",
    indexIds(capIndexOnly) === "c1",
    `index.json lists ${indexIds(capIndexOnly)}`,
  );

  const capFull = join(HOME, "safe", "limit-full");
  const capResult = await exportChatGPTConversations({
    browserEvaluate: threeEvaluate,
    confirmed: true,
    outputDir: capFull,
    indexOnly: false,
    limit: 1,
  });
  ok(
    "limit: 1 caps index.json in full mode too",
    capResult.exported === 1 && indexIds(capFull) === "c1",
    `exported=${capResult.exported}, index.json lists ${indexIds(capFull)}`,
  );
  const capSummary = readFileSync(join(capFull, "summary.md"), "utf8");
  const capTitles = capSummary.split("\n").filter((l) => l.startsWith("- ["));
  ok(
    "limit: 1 makes summary.md name only the first listed conversation",
    capTitles.length === 1 &&
      capTitles[0].includes("newest thread") &&
      !/middle thread|oldest thread/.test(capSummary) &&
      capSummary.includes("**Total Conversations:** 1\n"),
    capTitles.join(" | "),
  );

  // ---------------------------------------------------------------- nested symlinks (1.9.1 finding)
  // A reused export directory that passes the top-level check but holds a symlinked child. Every
  // case must refuse, write nothing through the link, and leave the link target's content AND mode
  // untouched (chmod used to follow the link too).
  async function expectNestedRefusal(
    name: string,
    plant: (dir: string, victim: string) => void,
    indexOnly = false,
  ): Promise<void> {
    const dir = join(HOME, "safe", `nested-${name.replace(/[^a-z0-9]+/gi, "-")}`);
    mkdirSync(dir, { recursive: true });
    const victim = join(OUTSIDE, `victim-${name.replace(/[^a-z0-9]+/gi, "-")}`);
    writeFileSync(victim, "ORIGINAL");
    chmodSync(victim, 0o644);
    plant(dir, victim);
    let refused = false;
    let message = "";
    try {
      await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: dir,
        indexOnly,
        redact: true,
      });
    } catch (e) {
      message = String(e);
      refused = message.includes("Refusing");
    }
    ok(`a planted ${name} is refused`, refused, message || "export completed");
    ok(
      `a planted ${name} leaves the link target's content untouched`,
      readFileSync(victim, "utf8") === "ORIGINAL",
    );
    ok(
      `a planted ${name} leaves the link target's mode untouched`,
      mode(victim) === "644",
      `mode is ${mode(victim)}`,
    );
  }

  await expectNestedRefusal(
    "index.json symlink",
    (d, v) => symlinkSync(v, join(d, "index.json")),
    true,
  );
  await expectNestedRefusal("summary.md symlink", (d, v) => symlinkSync(v, join(d, "summary.md")));
  await expectNestedRefusal(
    "manifest symlink",
    (d, v) => symlinkSync(v, join(d, ".chatgpt-export-manifest.json")),
    true,
  );
  await expectNestedRefusal("conversation-file symlink", (d, v) => {
    mkdirSync(join(d, "conversations"), { recursive: true });
    symlinkSync(v, join(d, "conversations", "c1.json"));
  });
  await expectNestedRefusal("dangling conversation-file symlink", (d, v) => {
    mkdirSync(join(d, "conversations"), { recursive: true });
    symlinkSync(`${v}-does-not-exist-yet`, join(d, "conversations", "c1.json"));
  });
  await expectNestedRefusal(
    "index.json hard link",
    (d, v) => linkSync(v, join(d, "index.json")),
    true,
  );

  // conversations/ itself pointing outside: nothing may be created in the link target.
  {
    const dir = join(HOME, "safe", "nested-convdir");
    mkdirSync(dir, { recursive: true });
    const target = mkdtempSync(join(OUTSIDE, "convdir-"));
    chmodSync(target, 0o755);
    symlinkSync(target, join(dir, "conversations"));
    let refused = false;
    try {
      await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: dir,
        indexOnly: false,
      });
    } catch (e) {
      refused = String(e).includes("Refusing");
    }
    ok("a symlinked conversations/ directory is refused", refused);
    ok(
      "nothing is written into the conversations/ link target",
      readdirSync(target).length === 0,
      `found ${readdirSync(target).join(",")}`,
    );
    ok(
      "the conversations/ link target's mode is untouched",
      mode(target) === "755",
      `mode is ${mode(target)}`,
    );
  }

  // The destination leaf itself as a symlink to an otherwise acceptable directory: refused before
  // its mode is touched.
  {
    const real = join(HOME, "safe", "leaf-real");
    mkdirSync(real, { recursive: true });
    chmodSync(real, 0o755);
    symlinkSync(real, join(HOME, "safe", "leaf-link"));
    let refused = false;
    try {
      await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: join(HOME, "safe", "leaf-link"),
      });
    } catch (e) {
      refused = String(e).includes("symbolic link");
    }
    ok("a symlinked destination leaf is refused", refused);
    ok(
      "a symlinked destination leaf's target mode is untouched",
      mode(real) === "755",
      `mode is ${mode(real)}`,
    );
  }

  // ---------------------------------------------------------------- swap between validation and write
  // A directory that was verified, then replaced by a symlink to somewhere else just before the
  // file is opened. The write must refuse and put no content in the link target.
  {
    const dir = join(HOME, "safe", "race-swap");
    mkdirSync(dir, { recursive: true });
    const target = mkdtempSync(join(OUTSIDE, "race-"));
    _testing.setRaceHook((stage) => {
      if (stage === "beforeOpen") {
        renameSync(dir, `${dir}.orig`);
        symlinkSync(target, dir);
      }
    });
    let refused = false;
    try {
      _testing.writePrivate(dir, "index.json", "SECRET");
    } catch (e) {
      refused = String(e).includes("Refusing");
    } finally {
      _testing.setRaceHook(null);
    }
    const landed = join(target, "index.json");
    ok("a directory swapped for a symlink before the open is refused", refused);
    ok(
      "no content lands in the swapped-in target",
      !existsSync(landed) || readFileSync(landed, "utf8") === "",
    );
    if (existsSync("/proc/self/fd")) {
      ok(
        "the empty file created in the swapped-in target is removed (Linux)",
        !existsSync(landed),
        `found ${readdirSync(target).join(",")}`,
      );
    }
  }

  // Swapped in before the open and swapped back right after it, so every path-based re-check
  // looks clean afterwards. Only the descriptor's real path (/proc) can see this; where /proc is
  // absent the case is not claimed, and the docs say so.
  if (existsSync("/proc/self/fd")) {
    const dir = join(HOME, "safe", "race-swap-back");
    mkdirSync(dir, { recursive: true });
    const target = mkdtempSync(join(OUTSIDE, "race-back-"));
    _testing.setRaceHook((stage) => {
      if (stage === "beforeOpen") {
        renameSync(dir, `${dir}.orig`);
        symlinkSync(target, dir);
      } else {
        rmSync(dir);
        renameSync(`${dir}.orig`, dir);
      }
    });
    let refused = false;
    try {
      _testing.writePrivate(dir, "summary.md", "SECRET");
    } catch (e) {
      refused = String(e).includes("Refusing");
    } finally {
      _testing.setRaceHook(null);
    }
    ok("a directory swapped in and back around the open is refused (Linux)", refused);
    ok(
      "nothing is left in the swap-and-restore target (Linux)",
      readdirSync(target).length === 0,
      `found ${readdirSync(target).join(",")}`,
    );
    ok(
      "nothing is written at the restored path either (Linux)",
      !existsSync(join(dir, "summary.md")),
    );
  }

  // ~/ is expanded to the home directory; a relative path is refused rather than resolved against
  // whatever the current directory happens to be.
  {
    const r = await exportChatGPTConversations({
      browserEvaluate: stubEvaluate,
      confirmed: true,
      outputDir: "~/safe/tilde",
      indexOnly: true,
    });
    ok(
      "a ~/ destination is expanded to the home directory",
      r.outputDir === join(HOME, "safe", "tilde") &&
        mode(join(HOME, "safe", "tilde", "index.json")) === "600",
      `outputDir=${r.outputDir}`,
    );
    let refused = false;
    try {
      await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: "relative/dir",
        indexOnly: true,
      });
    } catch (e) {
      refused = String(e).includes("absolute path");
    }
    ok("a relative destination is refused", refused);
  }

  // The "Delete it when done" line names the folder written, resolved (1.9.6). export.sh --purge
  // follows no symbolic link inside home, so the path as typed, through a link, would be refused.
  {
    mkdirSync(join(HOME, "real-exports"), { recursive: true });
    symlinkSync(join(HOME, "real-exports"), join(HOME, "exports-link"));
    const logged: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => void logged.push(args.join(" "));
    let r: { outputDir: string } | undefined;
    try {
      r = await exportChatGPTConversations({
        browserEvaluate: stubEvaluate,
        confirmed: true,
        outputDir: join(HOME, "exports-link", "hint"),
        indexOnly: true,
      });
    } finally {
      console.log = log;
    }
    const real = join(HOME, "real-exports", "hint");
    const hint = logged.find((l) => l.includes("--purge -o")) ?? "";
    ok(
      "the purge hint names the folder written, not the path through a link",
      r?.outputDir === real && hint.includes(`--purge -o "${real}"`),
      `outputDir=${r?.outputDir} hint=${hint}`,
    );
  }

  // ---------------------------------------------------------------- removed override
  const source = readFileSync(join(scriptDir, "export-conversations.ts"), "utf8");
  // Strip comments before asserting. The header explains that the override was removed, and
  // saying so is the point; what must not exist is a live option, destructure or assignment.
  const code = source
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  ok(
    "allowUnsafeDest has no live implementation in the relay",
    !code.includes("allowUnsafeDest"),
    "found it outside a comment",
  );

  // It must actually refuse, not merely lack the flag.
  let refused = false;
  try {
    await exportChatGPTConversations({
      browserEvaluate: stubEvaluate,
      confirmed: true,
      outputDir: join(HOME, "Dropbox", "exports"),
      indexOnly: true,
      // @ts-expect-error: the option no longer exists; passing it must not re-enable anything.
      allowUnsafeDest: true,
    });
  } catch (e) {
    refused = String(e).includes("Refusing to export");
  }
  ok("a synced destination is refused even when allowUnsafeDest is passed", refused);

  // The relay must handle no bearer token.
  ok(
    "the relay reads no bearer token",
    !/CHATGPT_ACCESS_TOKEN|Authorization:\s*.?Bearer/.test(source),
  );

  rmSync(HOME, { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
