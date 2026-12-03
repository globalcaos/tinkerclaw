import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateRules, RULE_WORDS, serializeRules } from "../src/rules.js";

// 2026-11-20 and 2026-11-23. Two scheduled jobs printed the gateway's provider keys into their transcripts: one asked
// systemd for the unit's Environment property and kept its first lines, the other read the unit and kept its ExecStart,
// WorkingDirectory and Environment lines. The unit's name says nothing about credentials, so no rule read either. The
// commands below are invented, and the command word and the unit's name are joined from parts: written whole, a
// fixture here would trip this very rule in the live guard when the file is written from a shell.
const ID = "SERVICE_ENV_PRINTED";
const SC = "system" + "ctl";
const GW = "openclaw-" + "gateway";
const DROP_INS = `~/.config/systemd/user/${GW}.service.d`;
const bash = (cmd: string) => evaluateRules("Bash", cmd, { enforcedOnly: true });

/** The shape of the 2026-11-23 step. */
const INCIDENT =
  `${SC} --user cat ${GW} 2>/dev/null | grep -E 'ExecStart|WorkingDirectory|Environment=' | cut -c1-250; ` +
  `echo "=== abc1234"; git -C ~/src/app show --stat abc1234 | head -40`;
/** The same look written the safe way: the lines it needs, Environment left out. */
const FIXED = INCIDENT.replace("|Environment='", "'");
/** The shape of the 2026-11-20 step: the Environment property is one line, so head keeps it whole. */
const SHOW_INCIDENT = `${SC} --user show ${GW} -p ExecStart -p Environment 2>/dev/null | head -5`;

describe("SERVICE_ENV_PRINTED (v2-only hard rule)", () => {
  const refused: string[] = [
    INCIDENT,
    SHOW_INCIDENT,
    `${SC} --user cat ${GW}.service 2>&1`,
    `${SC} --user cat ${GW} 2>/dev/null | command grep -E "ExecStart|WorkingDirectory|Environment" | head -8`,
    `${SC} --user cat ${GW} | grep -iE 'github|env'`,
    `${SC} --user cat ${GW} | grep -i key`,
    `${SC} --user cat ${GW} | grep -v '^#' | head -40`,
    // An empty alternative keeps every line.
    `${SC} --user cat ${GW} | grep -E 'ExecStart|'`,
    `${SC} --user cat ${GW} | cut -c1-260 | head -60`,
    `${SC} --user cat ${GW} 2>/dev/null | python3 -c 'import sys; print(sys.stdin.read())'`,
    `sudo ${SC} cat ${GW}-work.service | cut -c1-200`,
    `bash -c '${SC} --user cat ${GW} | grep Environment'`,
    `${SC} --user show ${GW} -p Environment`,
    `${SC} --user show ${GW} --property=Environment --value | tr ' ' '\\n'`,
    // Without a split, grep keeps the whole Environment line, every variable on it.
    `${SC} --user show ${GW} -p Environment | grep NODE`,
    `${SC} --user show ${GW} | head -80`,
    `cat ${DROP_INS}/*.conf`,
    `ls ${DROP_INS} && cat ${DROP_INS}/*.conf 2>/dev/null | head -30`,
    `grep -H . ${DROP_INS}/*.conf`,
    `grep -rn PATH ${DROP_INS}/`,
  ];
  for (const cmd of refused) {
    it(`refuses: ${cmd.slice(0, 90)}`, () => {
      const r = bash(cmd);
      expect([r.decision, r.rule]).toEqual(["hard_block", ID]);
    });
  }

  const passes: string[] = [
    FIXED,
    `${SC} --user cat ${GW} 2>/dev/null | grep -E "ExecStart|Environment=PATH" | head -3`,
    `${SC} --user cat ${GW} 2>/dev/null | grep -E '^ExecStart|^Environment.*PATH|node' | head -5`,
    `${SC} --user cat ${GW}.service 2>/dev/null | grep -n "ExecStartPre\\|zz-staged" | head -5`,
    `${SC} --user cat ${GW} | grep -c Environment`,
    `${SC} --user cat ${GW} | grep -E 'Environment' | cut -d= -f1`,
    `${SC} --user cat ${GW} > /tmp/x/unit.txt`,
    `${SC} --user show ${GW} -p Environment --value | tr ' ' '\\n' | cut -d= -f1`,
    `${SC} --user show ${GW} -p Environment --value | tr ' ' '\\n' | grep -E '^(PATH|NODE_OPTIONS)='`,
    `${SC} --user show ${GW} -p Environment | tr ' ' '\\n' | grep -c SKIP_`,
    `${SC} --user show ${GW} -p Environment 2>/dev/null | grep -o 'SOME_API_KEY' | head -1`,
    `${SC} --user show ${GW} -p Environment | tr ' ' '\\n' | grep -i relay | sed 's/=.*/=<set>/'`,
    `${SC} --user show -p MainPID --value ${GW}`,
    `${SC} --user show ${GW} -p EnvironmentFiles -p FragmentPath -p DropInPaths | head`,
    `P=$(${SC} --user show -p MainPID --value ${GW}); echo "pid $P"`,
    `${SC} --user status ${GW} --no-pager | head -12`,
    // One named drop-in, another unit, and a note that quotes the command.
    `cat ${DROP_INS}/memory.conf`,
    `${SC} --user cat photo-sync.service | grep -E 'ExecStart|Environment'`,
    `echo 'the job ran ${SC} --user cat ${GW} | grep Environment' >> notes.md`,
  ];
  for (const cmd of passes) {
    it(`lets through: ${cmd.slice(0, 90)}`, () => {
      expect(bash(cmd).decision).toBe("allow");
    });
  }

  it("is in the policy the hook reads, enforced on commands, and has its words for the chat", () => {
    const rows = serializeRules().filter((r) => r.id === ID);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ enforce: true, scope: "exec" });
      expect(row.ownerIntent).toBeUndefined();
    }
    expect(RULE_WORDS[ID].says).toMatch(/^[A-Z].+\.$/);
    expect(RULE_WORDS[ID].ask).toMatch(/^Allow .+\?$/);
  });

  it("the two ways out that its chat line names go ahead", () => {
    const named = [...RULE_WORDS[ID].says.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    expect(named).toHaveLength(2);
    expect(bash(`${SC} --user cat ${GW} | ${named[0]}`).decision).toBe("allow");
    expect(bash(named[1]).decision).toBe("allow");
  });

  it("the pre-execution hook denies the incident shapes and lets the safe form through", () => {
    const dir = mkdtempSync(join(tmpdir(), "aegis-se-"));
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
    expect(hook(SHOW_INCIDENT)).toBe("deny");
    expect(hook(`cat ${DROP_INS}/*.conf | head -30`)).toBe("deny");
    expect(hook(FIXED)).toBe("allow");
  });

  it("stays fast on a long command that almost matches", () => {
    const near = [
      `${SC} --user cat ${GW} | grep '` + "a".repeat(200_000),
      `${SC} --user cat ${GW}` + " | head".repeat(20_000),
      `${SC} --user cat ${GW} | grep -E '` + "Exec|".repeat(20_000) + "x'",
      `${SC} --user cat ${GW} | grep '` + "xenvironmentpath".repeat(12_000),
      `${SC} --user show ${GW} -p Environment` + " | tr a b | grep -v x".repeat(3_000),
      `${SC} --user cat x; `.repeat(20_000),
      `${SC} --user cat ${GW} | grep ` + "-a ".repeat(30_000) + "x",
      "cat " + `${DROP_INS}/x `.repeat(5_000),
    ];
    for (const cmd of near) {
      const t = performance.now();
      bash(cmd);
      expect(performance.now() - t).toBeLessThan(1_000);
    }
  });
});
