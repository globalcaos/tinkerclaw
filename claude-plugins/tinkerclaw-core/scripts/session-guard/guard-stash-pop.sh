#!/bin/bash
# PreToolUse(Bash) — refuse a `git stash pop` / `git stash apply` that does not check WHICH stash it takes.
#
# WHY: every worktree of a repo shares ONE stash stack, and a repo several sessions work in holds their
# stashes too (stash@{0} may be another session's WIP). Twice a session's own `stash push` silently did not happen and the
# pop that followed applied the PEER's work into seven bridge files: 2026-09-23 (a guarded chain aborted), and
# 2026-10-01 (`git stash -q push` was rejected for its option order). A memory note after the first did not
# stop the second, so this is code.
#
# WHAT IT BLOCKS: a real invocation (line start or after ; & | ( $( ) of `git … stash pop|apply`, unless the
# same command verifies the entry with `rev-parse` on `refs/stash` or `stash@{…}` (the before/after check:
# record refs/stash, push, require it changed, pop only then).
# WHAT IT ALLOWS: stash push/list/show/drop, and prose that mentions the words.
# Instead of stash-and-pop to compare old code: `git show <ref>:<path> > /tmp/x`, or commit on a branch.
# Exit 0 = allow, exit 2 = block.
INPUT=$(cat)
# Prefilter (2026-10-29): `pop` below needs a literal `stash`; without it skip the python3 start. Keep it a superset.
case "$INPUT" in *stash*) ;; *) exit 0 ;; esac
printf '%s' "$INPUT" | python3 -c '
import sys, json, re
try:
    cmd = (json.load(sys.stdin).get("tool_input") or {}).get("command", "") or ""
except Exception:
    sys.exit(0)
pop = re.search(r"(^|[;&|(]\s*|\$\(\s*)git(\s+-C\s+\S+)?(\s+-c\s+\S+)*\s+stash\s+(pop|apply)\b", cmd, re.M)
verified = re.search(r"rev-parse[^\n;&|]*(refs/stash|stash@\{)", cmd)
if pop and not verified:
    sys.stderr.write("BLOCKED: git stash pop/apply without checking whose stash it is. Every worktree shares one stash stack "
                     "and stash@{0} may be ANOTHER session\x27s work (popped by mistake on 2026-09-23 and 2026-10-01). "
                     "To compare old code use `git show <ref>:<path>`; to pop your own, record `git rev-parse -q --verify refs/stash` "
                     "before the push and pop only if it changed. (guard-stash-pop.sh)\n")
    sys.exit(2)
sys.exit(0)
'
