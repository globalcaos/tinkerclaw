#!/usr/bin/env python3
"""Make a script that reads gateway.auth.token from openclaw.json raw work with a ${NAME} reference (turn 06).

FOR: runbook step 3 (all 15 keys leave openclaw.json). DERIVED: 2026-11-28; about 30 live readers found by a search
     (status/06-readers-backups.md). CHANGE: the block appended is copied from scripts/lib/config-ref.mjs (between its
     markers); test/scripts/config-ref.test.ts keeps the copies in the repository identical to it.
Usage: patch-config-readers.py [--write] [--backup-dir DIR] FILE...   (default: dry run, prints the changed lines)
Each read is wrapped in resolveConfigRef(...); a line it cannot match is reported and the file is left alone. Code
lines only (comments and string-literal lines are skipped). Prints no value: the files are code."""
import os, re, shutil, sys

CANON = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "scripts", "lib", "config-ref.mjs")
BEGIN = "// --- resolveConfigRef: begin (keep identical in every copy) ---"
END = "// --- resolveConfigRef: end ---"
t = open(CANON, encoding="utf-8").read()
BLOCK = t[t.index(BEGIN): t.index(END) + len(END)]
HEADER = ("\n// Secret Keeper (2026-11-28): openclaw.json may hold \"${NAME}\" instead of the gateway token; resolved like the\n"
          "// gateway does (process env, then ~/.openclaw/.env). Canonical copy: ~/src/tinkerclaw/scripts/lib/config-ref.mjs\n")
TOK = r"gateway\??\.auth\??\.token"
RULES = [
    re.compile(r"^(\s*(?:const|let|var)\s+\w+\s*=\s*)(.+" + TOK + r"(?:\s*\?\?\s*\S*controlUi\??\.auth\??\.token)?)\s*;\s*$"),
    re.compile(r"^(\s*return\s+)(.+?" + TOK + r"(?:\s*\?\?\s*\S*controlUi\??\.auth\??\.token)?)(\s*\?\?.*)?;\s*$"),
    re.compile(r"^(\s*\w+\s*=\s*)(\S*" + TOK + r"(?:\s*\?\?\s*\S*controlUi\??\.auth\??\.token)?)(\s*\?\?.*)?;\s*$"),
]


def patch(text):
    lines = text.split("\n")
    changed, unmatched = [], []
    for i, l in enumerate(lines):
        s = l.strip()
        if not re.search(TOK, l) or s.startswith(("//", "#", "*", "/*")) or "resolveConfigRef(" in l:
            continue
        if re.match(r"^[\"'`].*[\"'`][,;)]*$", s) or re.search(r"[\"'`][^\"'`]*" + TOK + r"[^\"'`]*[\"'`]", l) and not re.search(r"\?\." + "gateway|\\.gateway\\.", l):
            continue  # the path inside a message string
        if re.match(r"^\s*\)\??\." + TOK + r"\s*;\s*$", l):  # end of a multi-line JSON.parse(...)?.gateway?.auth?.token;
            for j in range(i - 1, max(-1, i - 6), -1):
                m = re.match(r"^(\s*(?:const|let|var)?\s*\w+\s*=\s*)(JSON\.parse\()\s*$", lines[j])
                if m:
                    lines[j] = m.group(1) + "resolveConfigRef(" + m.group(2)
                    lines[i] = l.rstrip().rstrip(";") + ");"
                    changed += [j + 1, i + 1]
                    break
            else:
                unmatched.append(i + 1)
            continue
        for r in RULES:
            m = r.match(l)
            if m:
                tail = m.group(3) if m.re.groups >= 3 and m.group(3) else ""
                lines[i] = m.group(1) + "resolveConfigRef(" + m.group(2) + ")" + tail + ";"
                changed.append(i + 1)
                break
        else:
            unmatched.append(i + 1)
    out = "\n".join(lines)
    if changed and BEGIN not in out:
        out = out.rstrip("\n") + "\n" + HEADER + BLOCK + "\n"
    return out, changed, unmatched


def main(argv):
    write = "--write" in argv
    bdir = argv[argv.index("--backup-dir") + 1] if "--backup-dir" in argv else None
    files = [a for a in argv if not a.startswith("--") and a != bdir]
    H = os.path.expanduser("~")
    for f in files:
        p = os.path.abspath(os.path.expanduser(f))
        text = open(p, encoding="utf-8").read()
        new, changed, unmatched = patch(text)
        print("%s changed=%s unmatched=%s" % (p.replace(H, "~", 1), changed, unmatched))
        for n in changed:
            print("    %d: %s" % (n, new.split("\n")[n - 1].strip()[:170]))
        if write and changed and not unmatched:
            if bdir:
                os.makedirs(bdir, exist_ok=True)
                dst = os.path.join(bdir, p.replace(H + "/", "").replace("/", "_"))
                if not os.path.exists(dst):
                    shutil.copy2(p, dst)
            mode = os.stat(p).st_mode
            tmp = p + ".keeper-tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(new)
            os.chmod(tmp, mode & 0o7777)
            os.replace(tmp, p)
            print("    written")


if __name__ == "__main__":
    main(sys.argv[1:])
