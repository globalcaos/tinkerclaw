#!/bin/bash
# PreToolUse(Bash) — refuse `git update-ref` on a branch that is checked out in some worktree.
#
# WHY: 2026-10-10 a session fast-forwarded the checked-out `develop` of the main checkout with
# `git update-ref refs/heads/develop <tip>`. The branch moved but that checkout's index and files did not, so
# git showed the old files as a STAGED REVERT of the new commit. A nightly job that refuses to commit while
# anything is staged then stood still for four nights, and a recipe on disk lacked the lesson the commit added.
#
# WHAT IT BLOCKS: a real invocation of `git … update-ref [-m msg] <ref> …` whose ref names a branch that
# `git worktree list` reports as checked out, in the repo given by -C, else the last `cd` before it, else cwd.
# WHAT IT ALLOWS: update-ref on a branch nobody has checked out, -d deletes of other refs, and prose.
# The way to fast-forward a checked-out branch: `git -C <that checkout> merge --ff-only <tip>`.
# Exit 0 = allow, exit 2 = block.
INPUT=$(cat)
# Prefilter (2026-10-29): `pat` below needs a literal `update-ref`; without it skip the python3 start. Keep it a superset.
case "$INPUT" in *update-ref*) ;; *) exit 0 ;; esac
printf '%s' "$INPUT" | python3 -c '
import sys, json, re, os, shlex, subprocess
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
cmd = (data.get("tool_input") or {}).get("command", "") or ""
cwd = data.get("cwd") or os.getcwd()
pat = re.compile(r"(^|[;&|(]\s*|\$\(\s*)git((?:\s+-C\s+\S+|\s+-c\s+\S+)*)\s+update-ref((?:\s+-m\s+(?:\"[^\"]*\"|\x27[^\x27]*\x27|\S+)|\s+--no-deref|\s+--create-reflog)*)\s+(?!-d\b)(\S+)", re.M)
def expand(p):
    try:
        p = shlex.split(p)[0]
    except Exception:
        pass
    return os.path.abspath(os.path.join(cwd, os.path.expanduser(p)))
for m in pat.finditer(cmd):
    ref = m.group(4).strip("\"\x27")
    branch = ref[len("refs/heads/"):] if ref.startswith("refs/heads/") else ref
    c = re.search(r"-C\s+(\S+)", m.group(2) or "")
    if c:
        repo = expand(c.group(1))
    else:
        cds = re.findall(r"(?:^|[;&|(]\s*)cd\s+(\S+)", cmd[:m.start()], re.M)
        repo = expand(cds[-1]) if cds else cwd
    try:
        out = subprocess.run(["git", "-C", repo, "worktree", "list", "--porcelain"], capture_output=True, text=True, timeout=10).stdout
    except Exception:
        continue
    held = [l.split(" ", 1)[1] for l in out.splitlines() if l.startswith("branch ")]
    if "refs/heads/" + branch in held:
        sys.stderr.write("BLOCKED: git update-ref on branch \x27%s\x27, which is checked out in a worktree of %s. It moves the branch "
                         "but leaves that checkout\x27s index and files behind, so git shows the old files as a staged revert "
                         "(2026-10-10: blocked the nightly routing publish for four days). Fast-forward it in its checkout instead: "
                         "`git -C <checkout> merge --ff-only <tip>`. (guard-update-ref-checked-out.sh)\n" % (branch, repo))
        sys.exit(2)
sys.exit(0)
'
