import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempDirs, makeTempRepoRoot } from "./helpers/temp-repo.js";

// FORK 2026-10-27 — the leak grep matched `^\+[^+].*(PII_RE)`, and `[^+]` spent the first character
// of every added line, so a private token at column 0 ("+<FirstName> said …") never matched. These run the
// real script against a scratch repo with a private list holding one made-up token.

const SCRIPT = path.resolve(import.meta.dirname, "..", "scripts", "pii-pre-push.sh");
const TOKEN = "Zqxvwplk";
const tempDirs: string[] = [];
const baseEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
delete baseEnv.GIT_DIR;
delete baseEnv.GIT_WORK_TREE;
delete baseEnv.GIT_INDEX_FILE;
delete baseEnv.PII_GUARD;

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: baseEnv }).trim();

afterEach(() => cleanupTempDirs(tempDirs));

// FORK 2026-10-28 — the roster layer: fixed strings (a made-up WhatsApp id), matched without regex.
const ROSTER_ID = "90000000000077";

const BOOK = JSON.stringify({ sample: { phones: ["+34 600-000-003"] } });

function runPush(
  fileBody: string,
  fileName = "notes.md",
  book = BOOK,
  opts: { message?: string; renameFrom?: string; exempt?: string } = {},
) {
  const root = makeTempRepoRoot(tempDirs, "pii-pre-push-");
  const people = path.join(root, ".openclaw/workspace/memory/people");
  mkdirSync(people, { recursive: true });
  writeFileSync(path.join(people, "_aliases.json"), book);
  const list = path.join(root, "private.re");
  writeFileSync(list, `# test list\n${TOKEN}\n`);
  const roster = path.join(root, "roster.txt");
  writeFileSync(roster, `${ROSTER_ID}\n\n`); // the blank line must not match every line
  if (opts.exempt !== undefined) {
    mkdirSync(path.join(root, ".config/tinkerclaw/publish"), { recursive: true });
    writeFileSync(path.join(root, ".config/tinkerclaw/publish/pii-exempt.json"), opts.exempt);
  }
  const repo = path.join(root, "repo");
  git(root, ["init", "-q", "repo"]);
  writeFileSync(path.join(repo, "base.md"), "600000003\n");
  if (opts.renameFrom) writeFileSync(path.join(repo, opts.renameFrom), fileBody);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  if (opts.renameFrom) git(repo, ["mv", opts.renameFrom, fileName]);
  else writeFileSync(path.join(repo, fileName), fileBody);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", opts.message ?? "change"]);
  const tip = git(repo, ["rev-parse", "HEAD"]);
  return spawnSync("bash", [SCRIPT], {
    cwd: repo,
    input: `refs/heads/develop ${tip} refs/heads/develop ${base}\n`,
    encoding: "utf8",
    env: { ...baseEnv, HOME: root, TINKERCLAW_PII_FILE: list, TINKERCLAW_PII_ROSTER: roster },
  });
}

function pushOf(fileBody: string, fileName = "notes.md") {
  return runPush(fileBody, fileName).status;
}

describe("scripts/pii-pre-push.sh", () => {
  it("blocks a private token at the very start of an added line", () => {
    expect(pushOf(`${TOKEN} said this\n`)).toBe(1);
  });

  it("blocks a private token in the middle of an added line", () => {
    expect(pushOf(`and then ${TOKEN} said this\n`)).toBe(1);
  });

  it("blocks a roster id (a WhatsApp id no name pattern knows), even inside punctuation", () => {
    expect(pushOf(`target \`${ROSTER_ID}@lid\` in a log line\n`)).toBe(1);
  });

  it.each(["600000003", "+34 600.000-003", "0034-600 00 00 03", "34600000003@s.whatsapp.net"])(
    "blocks a phone-book suffix without echoing the line (%s)",
    (phone) => {
      const run = runPush(`first\n${phone} private context\n`, "contact notes.md");
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("contact notes.md:2");
      expect(run.stdout + run.stderr).not.toContain(phone);
      expect(run.stdout + run.stderr).not.toContain("private context");
    },
  );

  // FORK 2026-12-26 (s22 review): the phone scan read added lines only, so a number in a commit
  // message, a new file name or a pure rename's target was pushed without a word.
  it("blocks a phone-book number in a commit message without echoing it", () => {
    const run = runPush("clean\n", "notes.md", BOOK, { message: "call 600 000 003 later" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("in the message of commit");
    expect(run.stdout + run.stderr).not.toContain("600 000 003");
  });

  it("blocks a phone-book number in a new file name and redacts the path", () => {
    const run = runPush("clean\n", "call-600000003.md");
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain("600000003");
  });

  it("blocks a pure rename to a file name holding a phone-book number", () => {
    const run = runPush("same body\n", "contact-600-000-003.md", BOOK, {
      renameFrom: "contact.md",
    });
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain("600-000-003");
  });

  it.each(["600\u2013000\u2013003", "600/000/003"])(
    "blocks dash and slash separators (%s)",
    (phone) => {
      expect(pushOf(`see ${phone}\n`)).toBe(1);
    },
  );

  it("reads two numbers written in one phone-book string", () => {
    const book = JSON.stringify({ two: { phones: ["+44 7700 900111 / +34 611 222 333"] } });
    expect(runPush("ring 611222333\n", "notes.md", book).status).toBe(1);
    expect(runPush("ring 7700900111\n", "notes.md", book).status).toBe(1);
  });

  it("a message cannot end its own scan with a fake marker or name the commit", () => {
    const message = "subject\n\n\u001ePII-END\n\u001ePII-MSG-x 600000003 leak\nring 600 000 003";
    const run = runPush("clean\n", "notes.md", BOOK, { message });
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain("leak");
    expect(run.stdout + run.stderr).not.toContain("600");
  });

  it("blocks an empty new file whose name holds a phone-book number", () => {
    const run = runPush("", "empty-600000003.md");
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain("600000003");
  });

  it("a lone carriage return does not hide the rest of an added line", () => {
    const run = runPush("first\nnote\rcall 600000003\n");
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain("600000003");
  });

  it("fails closed when a phone-book entry is not a string, even beside a good one", () => {
    const book = JSON.stringify({ a: { phones: ["+34 600-000-003", null] } });
    expect(runPush("clean\n", "notes.md", book).status).toBe(1);
  });

  it("never echoes a phone that also trips the literal roster", () => {
    const run = runPush(`${ROSTER_ID} 600000003\n`);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("notes.md:1");
    expect(run.stdout + run.stderr).not.toContain("600000003");
  });

  it("fails closed on a malformed book without showing its contents", () => {
    const run = runPush("clean\n", "notes.md", "broken private content");
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain("private content");
  });

  it("ignores a removed number and a near miss", () => {
    expect(pushOf("600-000-002\n", "base.md")).toBe(0);
  });

  it("passes a clean change, and a token only in the file name is not a content hit", () => {
    expect(pushOf("nothing private here\n")).toBe(0);
    expect(pushOf("nothing private here\n", `${TOKEN}.md`)).toBe(0);
  });
});

// FORK 2026-12-27 — reviewed line exemptions (private file, path + sha256 of the exact line). The
// publish needs one stock voice name in a list line to stay; nothing else may pass with it.
describe("scripts/pii-pre-push.sh line exemptions", () => {
  const LINE = `    "alpha,${TOKEN},omega",`;
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const exemptFor = (p: string, line = LINE, evidence = "a stock voice name in a vendor list") =>
    JSON.stringify({ files: [], lines: [{ path: p, line_sha256: sha(line), evidence }] });

  it("passes the declared line in the declared file and names the file", () => {
    const run = runPush(`${LINE}\n`, "voice.ts", BOOK, { exempt: exemptFor("voice.ts") });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("allowed by the reviewed line exemptions");
    expect(run.stderr).toContain("voice.ts");
  });

  it("blocks the same line in another file", () => {
    const run = runPush(`${LINE}\n`, "other.ts", BOOK, { exempt: exemptFor("voice.ts") });
    expect(run.status).toBe(1);
  });

  it("blocks the declared file when the line changed by one character", () => {
    const run = runPush(`${LINE} \n`, "voice.ts", BOOK, { exempt: exemptFor("voice.ts") });
    expect(run.status).toBe(1);
  });

  it("blocks a second hit in the declared file", () => {
    const run = runPush(`${LINE}\n${TOKEN} said\n`, "voice.ts", BOOK, {
      exempt: exemptFor("voice.ts"),
    });
    expect(run.status).toBe(1);
  });

  it("fails closed on a malformed file or an entry without evidence, without echoing it", () => {
    const bad = runPush("clean\n", "notes.md", BOOK, { exempt: "broken private content" });
    expect(bad.status).toBe(1);
    expect(bad.stdout + bad.stderr).not.toContain("private content");
    const noEvidence = runPush(`${LINE}\n`, "voice.ts", BOOK, {
      exempt: exemptFor("voice.ts", LINE, " "),
    });
    expect(noEvidence.status).toBe(1);
  });
});

describe("pii-pre-push memory", () => {
  // FORK 2026-11-29 — a push of a NEW branch scans the whole history. The scan held that patch text
  // in a shell variable (4.8 GB on the Pi) and the kernel killed it, with the chat turn that pushed.
  it("streams the patch into grep instead of holding it in a shell variable", () => {
    const src = readFileSync(SCRIPT, "utf8");
    // Code lines only: the script's own comment names the old shape.
    const code = src
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    expect(code).not.toMatch(/=\$\(git -C "\$ROOT_DIR" (?:log -p|diff) /);
    expect(code.match(/emit_range "\$mode" "\$range" \| tr -d '\\000' \| grep -P/g)?.length).toBe(
      2,
    );
  });
});
