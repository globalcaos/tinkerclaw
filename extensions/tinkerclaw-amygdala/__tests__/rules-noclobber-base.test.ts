import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateRules, RULE_WORDS, serializeRules } from "../src/rules.js";

// 2026-11-22. A worker backed up a picture with `cp -n`, pasted a new cart onto that copy and wrote the result over the
// picture. Another worker had made the same copy minutes earlier and then fixed the picture, so `cp -n` kept the old
// copy (it exits 0 when it keeps one) and the paste took the fix back out. The commands below are invented, and every
// copy command is joined from parts: written whole, a fixture here would trip this very rule in the live guard when the
// file is written from a shell.
const ID = "NOCLOBBER_COPY_AS_BASE";
const CP = "c" + "p";
const bash = (cmd: string) => evaluateRules("Bash", cmd, { enforcedOnly: true });

/** The shape of the 2026-11-22 step, with invented names. */
const INCIDENT = [
  `cd /books/b1 && python3 -c "\nprint(1)"`,
  `${CP} -n art/p9.png art/p9.before-d.png`,
  `${CP} -n img/p9.jpg img/p9.before-d.jpg`,
  "python3 -I tools/pasteback.py art/p9.before-d.png art/opt/p9-try3.png /tmp/x/p9-new.png --box 1,2,3,4,24",
  `${CP} /tmp/x/p9-new.png art/p9.png`,
  `python3 -c "\nprint(2)"`,
].join(" && ");
/** The same move written the safe way: build on the file itself, keep the copy only for undo. */
const FIXED = INCIDENT.replace(
  "tools/pasteback.py art/p9.before-d.png",
  "tools/pasteback.py art/p9.png",
);

describe("NOCLOBBER_COPY_AS_BASE (v2-only hard rule)", () => {
  const refused: string[] = [
    INCIDENT,
    `${CP} --no-clobber a/f.png a/f.bak.png && tool a/f.bak.png b.png out.png && ${CP} out.png a/f.png`,
    `${CP} --update=none a/f.png a/f.bak.png && tool a/f.bak.png out.png && mv out.png a/f.png`,
    `${CP} -np a/f.png a/f.bak.png; tool a/f.bak.png out.png; install -m 0644 out.png a/f.png`,
    `${CP} -n doc.md doc.before.md\nsed 's/a/b/' doc.before.md > /tmp/x/doc.md\n${CP} -f /tmp/x/doc.md doc.md`,
  ];
  for (const cmd of refused) {
    it(`refuses: ${cmd.slice(0, 90)}`, () => {
      const r = bash(cmd);
      expect([r.decision, r.rule]).toEqual(["hard_block", ID]);
    });
  }

  const passes: string[] = [
    FIXED,
    // A fresh backup, then a new picture over the source: the copy is never built on.
    `${CP} -n art/p9.png art/p9.before-d.png && ${CP} opt/try4.png art/p9.png`,
    // The copy is listed after the install.
    `${CP} -n art/p5.png art/p5.before-h.png && ${CP} opt/final.png art/p5.png && ls -la art/p5.before-h.png`,
    // A review copy that is read but never written back onto the source.
    `${CP} -n ch05.pdf ch05-marks-3.pdf && python3 -I pdf-comments.py ch05-marks-3.pdf`,
    // A plain copy (no -n) always holds the file as it is now.
    `${CP} art/p9.png /tmp/x/base.png && tool /tmp/x/base.png out.png && ${CP} out.png art/p9.png`,
    // Quoted in a note: no command starts at that copy.
    `echo "${CP} -n a b && tool b out && ${CP} out a" >> notes.md`,
    // -t names the folder first: not a two-operand copy.
    `${CP} -n -t keep/ a/f.png && tool keep/f.png out && ${CP} out a/f.png`,
  ];
  for (const cmd of passes) {
    it(`lets through: ${cmd.slice(0, 90)}`, () => {
      expect(bash(cmd).decision).toBe("allow");
    });
  }

  it("is in the policy the hook reads, enforced on commands, and has its words for the chat", () => {
    const rows = serializeRules().filter((r) => r.id === ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ enforce: true, scope: "exec", flags: "m" });
    expect(rows[0].ownerIntent).toBeUndefined();
    expect(RULE_WORDS[ID].says).toMatch(/^[A-Z].+\.$/);
    expect(RULE_WORDS[ID].says).toContain("the file itself");
    expect(RULE_WORDS[ID].ask).toMatch(/^Allow .+\?$/);
  });

  it("the pre-execution hook denies the incident shape and lets the safe form through", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-nc-"));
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

  it("stays fast on a long command that almost matches", () => {
    const near = [
      `${CP} -n a b ` + "&& tool b ".repeat(20_000) + "&& echo done",
      `${CP} -n a b && tool b && `.repeat(3_000) + "echo done",
      `${CP} ` + "-v ".repeat(20_000) + "-n a b && tool b && echo",
      `${CP} -n a${"x".repeat(50)} b && `.repeat(2_000) + "tool b",
    ];
    for (const cmd of near) {
      const t = performance.now();
      expect(bash(cmd).decision).toBe("allow");
      expect(performance.now() - t).toBeLessThan(1_000);
    }
  });
});
