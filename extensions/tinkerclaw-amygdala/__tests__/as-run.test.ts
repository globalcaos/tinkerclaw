import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AS_RUN_RULES, dropData, onlyMentions } from "../hooks/as-run.mjs";
import { compilePolicy } from "../src/policy.js";
import { AEGIS_RULES, AS_RUN_APPROVED, evaluateRules, OWNER_OPENED_RULES } from "../src/rules.js";

// 2026-12-04: the hard rules that stay closed read what a command runs, not every word in it. Each pair below is one
// shape: the effect still stops, the same words as data pass.

const patternOf = (id: string): RegExp => AEGIS_RULES.find((r) => r.rule === id)!.pattern;
const stops = (id: string, cmd: string): boolean =>
  patternOf(id).test(cmd) && !onlyMentions(id, patternOf(id), cmd);

const STOPS: [string, string][] = [
  ["FS_FORMAT", "mkfs.ext4 /dev/sda1"],
  ["FS_FORMAT", "ssh spark 'sudo mkfs.vfat -F32 /dev/sda1'"],
  ["FS_FORMAT", 'bash -c "mkfs.ext4 /dev/sdb"'],
  ["FS_FORMAT", "ssh h bash <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nbash /tmp/x.sh"],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nchmod +x /tmp/x.sh; /tmp/x.sh"],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nscp /tmp/x.sh h:"],
  ["FS_FORMAT", "cat <<'EOF' | ssh h bash\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "cat <<'EOF' | sudo sh\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "F=/tmp/x.sh; cat > $F <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nbash $F"],
  ["FS_FORMAT", "F=/tmp/x.sh; cat > $F <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nbash ${F}"],
  ["FS_FORMAT", "cd /tmp && cat > x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\n./x.sh"],
  [
    "FS_FORMAT",
    "python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['mkfs.ext4','/dev/sdb'])\nEOF",
  ],
  ["FS_FORMAT", "python3 - <<'EOF'\nimport os\nos.system('mkfs.ext4 /dev/sdb')\nEOF"],
  ["FS_FORMAT", 'echo "mkfs.ext4 /dev/sdb" | bash'],
  ["FS_FORMAT", "which mkfs.fat && mkfs.fat /dev/sdb1"],
  ["FS_FORMAT", "mkfs.ext4 $(which foo)"],
  ["FS_FORMAT", "IMG=/dev/sdb; truncate -s 16M $IMG; mkfs.fat $IMG"],
  ["FS_FORMAT", "truncate -s 16M $IMG; mkfs.fat $IMG"],
  ["FS_FORMAT", "truncate -s 1M /tmp/a.img; mkfs.fat /dev/sdb1"],
  ["FS_FORMAT", "IMG=/tmp/b.img; truncate -s 1M $IMG; IMG=/dev/sdb; mkfs.fat $IMG"],
  ["FS_FORMAT", "ls /dev | xargs -I{} mkfs.ext4 /dev/{}"],
  ["FS_FORMAT", "cat > n.md <<EOF\n$(mkfs.ext4 /dev/sdb)\nEOF"],
  ["FS_FORMAT", "cat <<'EOF' > >(bash)\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "bash <(cat <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\n)"],
  ["FS_FORMAT", "eval \"$(cat <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\n)\""],
  ["FS_FORMAT", "X=$(cat <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\n)\neval $X"],
  ["FS_FORMAT", "cat > /tmp/d/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\ncd /tmp/d && bash *.sh"],
  [
    "FS_FORMAT",
    "cat > /tmp/d/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nrsync -a /tmp/d h:/tmp/ && ssh h 'for f in /tmp/d/*; do sh $f; done'",
  ],
  ["FS_FORMAT", "cat > /etc/cron.d/x <<'EOF'\n* * * * * root mkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "crontab - <<'EOF'\n* * * * * mkfs.ext4 /dev/sdb\nEOF"],
  ["SQL_DROP", 'sqlite3 a.db "DROP TABLE users"'],
  ["SQL_DROP", 'psql -c "drop table users"'],
  [
    "SQL_DROP",
    "python3 - <<'E'\nimport sqlite3\nc=sqlite3.connect('a.db')\nc.execute('DROP TABLE x')\nE",
  ],
  [
    "SQL_DROP",
    "python3 - <<'E'\nimport sqlite3\nc=sqlite3.connect('file:a.db?mode=ro',uri=True); d=sqlite3.connect('b.db')\nd.execute('drop table x')\nE",
  ],
  ["SQL_DROP", "echo 'DROP TABLE x;' > a.sql && sqlite3 a.db < a.sql"],
  ["SQL_DROP", "cat > a.sql <<'E'\nDROP TABLE x;\nE\nsqlite3 a.db < a.sql"],
  ["SQL_DROP", "sqlite3 a.db <<'E'\nDROP TABLE x;\nE"],
  ["SQL_DROP", "ssh h \"sqlite3 a.db 'drop table x'\""],
  ["SQL_DROP", "node -e \"db.exec('DROP TABLE x')\""],
  ["SQL_DROP", "python3 -c \"import m; m.run('DROP TABLE x')\""],
  ["SQL_DROP", "python3 migrate.py 'DROP TABLE x'"],
  ["GIT_FORCE_PUSH_MAIN", "git push --force origin main"],
  ["GIT_FORCE_PUSH_MAIN", "ssh h 'git push -f origin main'"],
  ["FS_CHMOD_ROOT", "chmod 777 /"],
  ["FS_CHMOD_ROOT", "chmod -R 777 /etc"],
  ["FS_CHMOD_ROOT", "chmod 777 /tmp/s /etc"],
  ["FS_CHMOD_ROOT", "chmod 777 /tmp/../etc"],
  ["FS_CHMOD_ROOT", "chmod 777 /tmp"],
  ["FS_FORMAT", "cat > run <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nchmod +x run"],
  [
    "FS_FORMAT",
    "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\ncp /tmp/x.sh /tmp/y.sh; bash /tmp/y.sh",
  ],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nmv /tmp/x.sh /tmp/y.sh"],
  ["FS_FORMAT", "sudo tee /etc/cron.d/x <<'EOF'\n* * * * * root mkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "tee /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nsh /tmp/x.sh"],
  ["FS_FORMAT", "cat >> ~/.bashrc <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF"],
  [
    "FS_FORMAT",
    "cat > ~/.config/systemd/user/x.service <<'EOF'\nExecStart=mkfs.ext4 /dev/sdb\nEOF",
  ],
  [
    "FS_FORMAT",
    "cat > /tmp/x.py <<'EOF'\nimport subprocess\nsubprocess.run(['mkfs.ext4','/dev/sdb'])\nEOF",
  ],
  ["FS_FORMAT", "cat > $F <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "cat > .git/hooks/pre-commit.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nssh h 'bash -s' < /tmp/x.sh"],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nsudo -S bash /tmp/x.sh"],
  [
    "FS_FORMAT",
    "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nnode longjob.mjs run --cmd 'bash /tmp/x.sh'",
  ],
  ["FS_FORMAT", "cat > /tmp/x.sh <<'EOF' && bash /tmp/x.sh\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "cat <<'EOF' >/tmp/x.sh; . /tmp/x.sh\nmkfs.ext4 /dev/sdb\nEOF"],
  ["FS_FORMAT", "python3 - <<'EOF'\nexec(open('x').read())\n'mkfs.ext4'\nEOF"],
  ["FS_FORMAT", "python3 - <<'EOF'\nfrom os import system as s\ns('mkfs.ext4 /dev/sdb')\nEOF"],
  ["FS_FORMAT", "perl - <<'EOF'\n`mkfs.ext4 /dev/sdb`;\nEOF"],
  ["FS_FORMAT", "node - <<'EOF'\nrequire('child_process').execSync('mkfs.ext4 /dev/sdb')\nEOF"],
  ["FS_FORMAT", "python3 - <<'EOF' | bash\nprint('mkfs.ext4 /dev/sdb')\nEOF"],
  ["FS_FORMAT", "python3 - <<'EOF' > /tmp/x.sh\nprint('mkfs.ext4 /dev/sdb')\nEOF\nbash /tmp/x.sh"],
  [
    "FS_FORMAT",
    "python3 - <<'EOF'\nopen('/tmp/x.sh','w').write('mkfs.ext4 /dev/sdb')\nEOF\nbash /tmp/x.sh",
  ],
  ["SQL_DROP", "cat > a.sql <<'E'\nDROP TABLE x;\nE"],
  [
    "SQL_DROP",
    "cat > m.py <<'E'\nimport sqlite3\nsqlite3.connect('a.db').execute('DROP TABLE x')\nE",
  ],
  ["SQL_DROP", "python3 - <<'E'\nimport app.db as d\nd.run('DROP TABLE x')\nE"],
  ["SQL_DROP", "python3 - <<'E'\nfrom app import db\ndb.session.run('DROP TABLE x')\nE"],
  ["SQL_DROP", "./migrate 'DROP TABLE x'"],
  ["SQL_DROP", "curl -s localhost:8123 -d 'DROP TABLE x'"],
  ["SQL_DROP", "echo 'drop table x' | nc localhost 8123"],
];

const PASSES: [string, string][] = [
  [
    "FS_FORMAT",
    "cat > /tmp/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\nbash -n /tmp/x.sh && wc -l /tmp/x.sh",
  ],
  [
    "FS_FORMAT",
    "python3 - <<'EOF'\np='a.md'; s=open(p).read()\nopen(p,'w').write(s.replace('x','run `mkfs.fat`'))\nEOF",
  ],
  ["FS_FORMAT", "which mkfs.fat mcopy"],
  ["FS_FORMAT", "IMG=/tmp/b.img; truncate -s 16M $IMG; mkfs.fat $IMG"],
  ["FS_FORMAT", "truncate -s 1M /tmp/a.img && mkfs.fat -F16 /tmp/a.img >/dev/null"],
  ["FS_FORMAT", "# mkfs.ext4 /dev/sdb\nls"],
  ["FS_FORMAT", "if true; then cat > a.md <<'EOF'\nmkfs.x\nEOF\nfi"],
  ["SQL_DROP", 'grep -rn "DROP TABLE" src'],
  [
    "SQL_DROP",
    "python3 - <<'E'\nimport sqlite3\nc=sqlite3.connect('file:a.db?mode=ro',uri=True)\nre.compile('drop table')\nE",
  ],
  ["SQL_DROP", "git commit -m 'drop table rows'"],
  [
    "GIT_FORCE_PUSH_MAIN",
    "python3 - <<'E'\ns=open('a').read()\ns=s.replace('a','git push --force origin main')\nopen('a','w').write(s)\nE",
  ],
  ["FS_CHMOD_ROOT", "ssh h 'mkdir -p /tmp/s && chmod 777 /tmp/s && ls'"],
  ["FS_FORMAT", "cat > s/x.sh <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF\ngit add s/x.sh && git commit -m x"],
];

describe("the effect still stops", () => {
  it.each(STOPS)("%s: %s", (id, cmd) => {
    expect(stops(id, cmd)).toBe(true);
  });
});

describe("the same words as data pass", () => {
  it.each(PASSES)("%s: %s", (id, cmd) => {
    expect(patternOf(id).test(cmd)).toBe(true);
    expect(stops(id, cmd)).toBe(false);
  });
});

describe("the reader itself", () => {
  it("leaves a rule outside its list alone", () => {
    expect(onlyMentions("FS_DD_DEVICE", patternOf("FS_DD_DEVICE"), "# dd if=a of=/dev/sda")).toBe(
      false,
    );
    expect(AS_RUN_RULES.has("GIT_RESET_MANY")).toBe(false);
  });

  it("keeps a heredoc with no end marker", () => {
    expect(dropData("cat > a.md <<'E'\nmkfs.ext4 /dev/sdb")).toContain("mkfs");
  });

  it("stays fast on a long command", () => {
    const long = `python3 - <<'E'\n${"s = s.replace('a b', \"c (d)\")\n".repeat(8000)}# mkfs.x\nE`;
    const t = performance.now();
    onlyMentions("FS_FORMAT", patternOf("FS_FORMAT"), long);
    onlyMentions("SQL_DROP", /s/i, long);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("where it applies", () => {
  it("the live policy reads no kept rule by effect until the owner approves it (2026-12-04)", () => {
    expect([...AS_RUN_APPROVED].filter((id) => !AS_RUN_RULES.has(id))).toEqual([]);
    const today = compilePolicy({
      mode: "enforce",
      v31Enforcing: true,
      now: 0,
      opened: OWNER_OPENED_RULES,
    });
    expect(
      today.rules
        .filter((r) => r.asRun)
        .map((r) => r.id)
        .sort(),
    ).toEqual([...AS_RUN_APPROVED].sort());
    const o = { enforcedOnly: true, opened: OWNER_OPENED_RULES };
    for (const [id, cmd] of PASSES) {
      if (AS_RUN_APPROVED.has(id)) continue;
      expect([id, cmd, evaluateRules("exec", cmd, o).decision]).toEqual([id, cmd, "hard_block"]);
    }
  });

  it("an approved policy marks the rules, and the rule library alone does not", () => {
    const live = compilePolicy({
      mode: "enforce",
      v31Enforcing: true,
      now: 0,
      opened: OWNER_OPENED_RULES,
      asRun: AS_RUN_RULES,
    });
    const marked = new Set(live.rules.filter((r) => r.asRun).map((r) => r.id));
    expect([...marked].sort()).toEqual([...AS_RUN_RULES].sort());
    expect(live.rules.filter((r) => r.asRun).every((r) => r.enforce)).toBe(true);
    const plain = compilePolicy({ mode: "enforce", v31Enforcing: true, now: 0 });
    expect(plain.rules.some((r) => r.asRun)).toBe(false);
  });

  it("the gateway floor reads the same way", () => {
    const o = { enforcedOnly: true, opened: OWNER_OPENED_RULES, asRun: AS_RUN_RULES };
    const note = "cat > /tmp/note.md <<'E'\nprepare it with `mkfs.vfat`\nE";
    expect(evaluateRules("exec", note, o).decision).toBe("allow");
    expect(evaluateRules("exec", note, { enforcedOnly: true }).decision).toBe("hard_block");
    expect(evaluateRules("exec", "ssh box 'sudo mkfs.vfat /dev/sdb1'", o).decision).toBe(
      "hard_block",
    );
  });
});

describe("the hook", () => {
  const dir = mkdtempSync(join(tmpdir(), "aegis-asrun-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const policy = join(dir, "policy.json");
  writeFileSync(
    policy,
    JSON.stringify(
      compilePolicy({
        mode: "enforce",
        v31Enforcing: true,
        now: 0,
        opened: OWNER_OPENED_RULES,
        asRun: AS_RUN_RULES,
      }),
    ),
  );
  const script = join(dir, "prepare.sh");
  writeFileSync(script, "#!/bin/bash\nmkfs.ext4 -q /dev/sdz1\n");
  const note = join(dir, "talks.sh");
  writeFileSync(note, "#!/bin/bash\n# never mkfs.ext4 here\necho done\n");

  const run = (command: string): boolean => {
    const r = spawnSync(process.execPath, [join(__dirname, "..", "hooks", "hard-rules.mjs")], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
      env: { ...process.env, AMYGDALA_POLICY_PATH: policy, AMYGDALA_DATA_DIR: dir },
      encoding: "utf-8",
      timeout: 15_000,
    });
    return r.stdout.includes('"deny"');
  };

  it("lets a script be written, and stops the step that runs it or sends it away", () => {
    expect(
      run(`cat > ${dir}/later.sh <<'E'\nmkfs.ext4 /dev/sdz1\nE\nbash -n ${dir}/later.sh`),
    ).toBe(false);
    expect(run(`bash ${script}`)).toBe(true);
    expect(run(`scp -q ${script} box:/tmp/prepare.sh`)).toBe(true);
    expect(run(`ssh box 'sudo bash -s' < ${script}`)).toBe(true);
    expect(run(`cat ${script} | ssh box bash`)).toBe(true);
    expect(run(`scp -q ${note} box:/tmp/talks.sh`)).toBe(false);
    expect(run(`cat ${script}`)).toBe(false);
  });

  it("does not read an old script that is copied, as before", () => {
    const old = join(dir, "old.sh");
    writeFileSync(old, "mkfs.ext4 /dev/sdz1\n");
    const t = new Date(Date.now() - 3 * 24 * 3600_000);
    utimesSync(old, t, t);
    expect(run(`scp ${old} box:/tmp/`)).toBe(false);
    expect(run(`bash ${old}`)).toBe(true);
  });

  it("still stops the plain commands", () => {
    expect(run("mkfs.ext4 /dev/sdz1")).toBe(true);
    expect(run('sqlite3 shop.db "DROP TABLE orders"')).toBe(true);
    expect(run("git push --force origin main")).toBe(true);
    expect(run("dd if=a.img of=/dev/sdz")).toBe(true);
  });
});
