#!/bin/bash
# PreToolUse(Bash) — refuse `pkill -f` / `pgrep -f` with a pattern that can match the calling shell itself.
#
# WHY: the Bash tool runs `bash -c "<command>"`, so the shell's own argv contains the pattern text and
# `pkill -f <pattern>` kills that shell (exit 144) while `pgrep -f` counts it. A memory note did not
# stop it: 2026-08-04 (a waiter matched itself), 2026-09-02 (vitest), 2026-10-07 (test-invariants).
# WHAT IT BLOCKS: pkill/pgrep with -f whose pattern has no `[` (the bracket trick `'[s]cripts/x'`
# makes the regex unable to match its own text).
# WHAT IT ALLOWS: bracketed patterns, pkill/pgrep without -f, and everything else. Prefer
# `systemctl --user stop <unit>` to end a job: it stops every child.
# Exit 0 = allow, exit 2 = block (Claude Code's PreToolUse contract).
INPUT=$(cat)
# Prefilter (2026-10-29): the pattern below needs a literal `pkill` or `pgrep`; without one skip the python3 start.
# Keep it a superset.
case "$INPUT" in *pkill*|*pgrep*) ;; *) exit 0 ;; esac
printf '%s' "$INPUT" | python3 -c '
import sys, json, re, shlex
try:
    cmd = (json.load(sys.stdin).get("tool_input") or {}).get("command", "") or ""
except Exception:
    sys.exit(0)
# Only a real invocation counts: at line start or after ; & | ( $( (optionally behind sudo). Prose in a
# commit message or heredoc that mentions pkill does not.
def own_args(s):
    # The arguments end at the ")" that closes a $( … ) or ( … ), unless it is inside quotes.
    q = None
    for i, ch in enumerate(s):
        if q:
            if ch == q:
                q = None
        elif ch in "\"\x27":
            q = ch
        elif ch == ")":
            return s[:i]
    return s
for m in re.finditer(r"(?m)(^\s*|[;&|(]\s*|\$\(\s*)(?:sudo\s+)?(pkill|pgrep)\s+([^;&|\n]*)", cmd):
    try:
        raw = shlex.split(own_args(m.group(3)))
    except ValueError:
        continue
    # A redirection is not a pattern (2026-11-16: `pgrep -f \x27[q]a-server\x27) 2>/dev/null` was refused
    # because `2>/dev/null` was read as the pattern). Drop `2>/dev/null`, `>out`, and `2>` with its file.
    args, skip = [], False
    for a in raw:
        if skip:
            skip = False
        elif re.fullmatch(r"\d*(>>?|<)", a):
            skip = True
        elif not re.match(r"\d*(>>?|<)", a):
            args.append(a)
    flags = [a for a in args if a.startswith("-")]
    if not any(re.fullmatch(r"-[a-zA-Z]*f[a-zA-Z]*", a) or a == "--full" for a in flags):
        continue
    pats = [a for a in args if not a.startswith("-")]
    if pats and "[" not in pats[-1]:
        sys.stderr.write(
            f"BLOCKED: `{m.group(2)} -f {pats[-1]}` matches the shell running this command (bash -c carries the "
            f"pattern in its own argv), so it kills or counts itself. Stop a job with `systemctl --user stop <unit>`, "
            f"or bracket one letter: `{m.group(2)} -f \x27[{pats[-1][0]}]{pats[-1][1:]}\x27`.\n")
        sys.exit(2)
sys.exit(0)
'
