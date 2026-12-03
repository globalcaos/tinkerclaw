#!/bin/bash
# PreToolUse(Bash) — refuse git/gh commands that would put an AI signature on a commit, tag, merge or PR.
#
# WHY: a commit made with your key is yours: the history must say who answers for each change. The
# harness asks for a Co-Authored-By trailer by default and ORCA used to add one to every commit, so a
# repo's history filled up with an AI name in place of the person responsible (2026-09-29: dozens of
# commits in one repo carried it before a history rewrite removed them).
#
# WHAT IT BLOCKS: a command that writes history (git commit / commit-tree / tag / merge, gh pr|issue
# create/edit) AND contains a signature line: "<noreply@anthropic.com>", a line starting with
# "Co-Authored-By:" that names Claude, or "Generated with [Claude Code]".
# ALSO BLOCKS (2026-11-25): a git commit/tag/merge/config that sets the AUTHOR to an agent name
# (-c user.name=Jarvis, --author="Claude ...", GIT_AUTHOR_NAME=Goku, user.email=...@orbisvision.local):
# five commits in one private repo went in as "Jarvis <jarvis@orbisvision.local>" because the trailer
# check never looked at the author field.
# WHAT IT ALLOWS: everything else, including grep/log searches for the pattern (they do not write
# history and do not use the bracketed address).
# Exit 0 = allow, exit 2 = block (Claude Code's PreToolUse contract).
INPUT=$(cat)
# Prefilter (2026-10-29): `sig` below cannot match without one of these words (case-insensitive), so a payload
# without them skips the python3 start. Keep it a superset of `sig`.
shopt -s nocasematch
case "$INPUT" in *anthropic.com*|*co-authored-by*|*"generated with"*|*user.name*|*user.email*|*--author*|*git_author_*|*git_committer_*) ;; *) exit 0 ;; esac
shopt -u nocasematch
printf '%s' "$INPUT" | python3 -c '
import sys, json, re
try:
    cmd = (json.load(sys.stdin).get("tool_input") or {}).get("command", "") or ""
except Exception:
    sys.exit(0)
# Only a real invocation counts: at line start or after ; & | ( $( . Prose in a heredoc that mentions git does not.
writes = re.search(r"(^|[;&|(]\s*|\$\(\s*)(git(\s+-C\s+\S+)?(\s+-c\s+\S+)*\s+(commit|commit-tree|tag|merge)\b|gh\s+(pr|issue)\s+(create|edit|comment)\b)", cmd, re.M)
sig = re.search(r"<noreply@anthropic\.com>|(^|\n)\s*co-authored-by:[^\n]*claude|generated with \[?claude code", cmd, re.I)
agent = r"(jarvis|claude|goku|anthropic|orbisvision\.local)"
author = re.search(r"(user\.(name|email)|--author|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL))\s*[= ]\s*[\"\x27]?[^\"\x27\n;&|]*" + agent, cmd, re.I)
gitw = re.search(r"\bgit\b[^\n;&|]*\b(commit|commit-tree|tag|merge|config)\b", cmd)
if author and gitw:
    sys.stderr.write("BLOCKED: this git command sets the commit AUTHOR to an agent name (" + author.group(0)[:60] + "). "
                     "Commit with the configured identity, no -c user.name / --author / GIT_AUTHOR_* override. (guard-no-ai-signature.sh)\n")
    sys.exit(2)
if writes and sig:
    sys.stderr.write("BLOCKED: this commit/PR text carries an AI signature (Co-Authored-By Claude / noreply@anthropic.com / Generated with Claude Code). "
                     "A commit made with your key is yours and must say who answers for it: remove the line and retry. (guard-no-ai-signature.sh)\n")
    sys.exit(2)
sys.exit(0)
'
