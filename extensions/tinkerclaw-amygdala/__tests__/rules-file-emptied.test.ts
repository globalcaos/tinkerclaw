import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateRules, RULE_WORDS, serializeRules } from "../src/rules.js";

// 2026-11-22. One line of Python opened a file for writing and read it in the same statement. Python opens first, and
// opening for writing empties the file, so a 722-line file was left with only the new text. The commands below are
// invented, and every write-open is joined from parts: written whole at the start of a line, a fixture here would
// trip this very rule in the live guard when the file is written from a shell.
const ID = "FILE_EMPTIED_BEFORE_READ";
/** `open(<p>,<mode><rest>)`, the write side, built from parts. */
const wopen = (p: string, mode = "'w'", rest = ""): string => `${"open"}(${p},${mode}${rest})`;
const bash = (cmd: string) => evaluateRules("Bash", cmd, { enforcedOnly: true });

const heredoc = (...lines: string[]): string =>
  ["python3 -I - <<'EOF'", ...lines, "EOF"].join("\n");

/** The shape of the 2026-11-22 step, with invented names. */
const INCIDENT = heredoc(
  "import os",
  "E=os.path.expanduser('~/notes/overflow.md')",
  "sec=['## Moved A', '## Moved B']",
  `${wopen("E")}.write(open(E).read().rstrip('\\n')+'\\n\\n'+'\\n\\n'.join(sec)+'\\n')`,
);
/** The same move written the safe way: append. */
const FIXED = heredoc(
  "import os",
  "E=os.path.expanduser('~/notes/overflow.md')",
  "sec=['## Moved A', '## Moved B']",
  "open(E,'a').write('\\n\\n'+'\\n\\n'.join(sec)+'\\n')",
);

describe("FILE_EMPTIED_BEFORE_READ (v2-only hard rule)", () => {
  const refused: string[] = [
    INCIDENT,
    `python3 -c "${wopen("'a.md'")}.write(open('a.md').read()+'x')"`,
    heredoc(`import json; ${wopen("p", '"w"')}.write(json.dumps(json.load(open(p)), indent=1))`),
    heredoc(
      `${wopen("p", "'w'", ", encoding='utf-8'")}.write(open(p, encoding='utf-8').read().upper())`,
    ),
    heredoc("from pathlib import Path", `${wopen("out")}.write(Path(out).read_text()+'x')`),
    heredoc(`${wopen("p")}.write(p.read_text().replace('a', 'b'))`),
    heredoc(`${wopen("f", "'wb'")}.write(open(f, 'rb').read()[::-1])`),
    heredoc(`${wopen("f")}.writelines(sorted(open(f)))`),
  ];
  for (const cmd of refused) {
    it(`refuses: ${cmd.split("\n").slice(-2, -1)[0] ?? cmd}`, () => {
      const r = bash(cmd);
      expect([r.decision, r.rule]).toEqual(["hard_block", ID]);
    });
  }

  const passes: string[] = [
    FIXED,
    // Read into a variable first, on its own line or in an earlier statement of the same line.
    heredoc("s=open(p).read()", `${wopen("p")}.write(s+'x')`),
    heredoc(`s=open(p).read(); ${wopen("p")}.write(s+'x')`),
    // A copy from another file, an append of another file, and pathlib, which reads before it writes.
    heredoc(`${wopen("dst")}.write(open(src).read())`),
    heredoc("open(p,'a').write(open(q).read())"),
    heredoc("from pathlib import Path", "Path(p).write_text(Path(p).read_text()+'x')"),
    heredoc("open(p,'r+').write(open(p).read())"),
    // Quotes of the bad line: a note argument, a string, a comment, an index line, a message constant.
    `python3 -I claim.py restore-1 --note "emptied by a script (${wopen("E")}.write(open(E).read()...)); restoring"`,
    heredoc(
      `banner='''It was emptied by \`${wopen("E")}.write(open(E).read()...)\`: Python opens first.'''`,
    ),
    heredoc(
      `# ${wopen("E")}.write(open(E).read()...) empties E before it reads it.`,
      "print('ok')",
    ),
    heredoc(
      `line="- [NEVER \`${wopen("p")}.write(open(p).read()+...)\`: it empties the file first]"`,
    ),
    heredoc(
      'SAFE = ("Append with mode a: "',
      `        "${wopen("p")}.write(open(p).read()+...) empties p first")`,
    ),
  ];
  for (const cmd of passes) {
    it(`lets through: ${cmd.split("\n").slice(-2, -1)[0] ?? cmd}`, () => {
      expect(bash(cmd).decision).toBe("allow");
    });
  }

  it("is in the policy the hook reads, enforced on commands, and has its words for the chat", () => {
    const rows = serializeRules().filter((r) => r.id === ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ enforce: true, scope: "exec", flags: "m" });
    expect(rows[0].ownerIntent).toBeUndefined();
    expect(RULE_WORDS[ID].says).toMatch(/^[A-Z].+\.$/);
    expect(RULE_WORDS[ID].says).toContain("'a'");
    expect(RULE_WORDS[ID].ask).toMatch(/^Allow .+\?$/);
  });

  it("the pre-execution hook denies the incident shape and lets the append through", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-fe-"));
    const policy = join(dir, "policy.json");
    writeFileSync(policy, JSON.stringify({ rules: serializeRules().filter((r) => r.id === ID) }));
    const hook = (command: string): "deny" | "allow" => {
      const r = spawnSync(process.execPath, [join(__dirname, "..", "hooks", "hard-rules.mjs")], {
        input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
        env: { ...process.env, AMYGDALA_POLICY_PATH: policy, AMYGDALA_DATA_DIR: dir },
        encoding: "utf-8",
        timeout: 15_000,
      });
      return /"permissionDecision"\s*:\s*"deny"/.test(r.stdout) ? "deny" : "allow";
    };
    expect(hook(INCIDENT)).toBe("deny");
    expect(hook(FIXED)).toBe("allow");
  });

  it("stays fast on a long line that almost matches", () => {
    const lines = [
      `${wopen("p")}.write(${"x+".repeat(50_000)}1)`,
      `${wopen("p")}.write(`.repeat(5_000),
      `;${wopen("p")}.write(open(q).read())`.repeat(5_000),
      `${" ".repeat(20_000)}${wopen("a".repeat(20_000))}.write(open(b).read())`,
    ];
    for (const line of lines) {
      const t = performance.now();
      expect(bash(heredoc(line)).decision).toBe("allow");
      expect(performance.now() - t).toBeLessThan(1_000);
    }
  });
});
