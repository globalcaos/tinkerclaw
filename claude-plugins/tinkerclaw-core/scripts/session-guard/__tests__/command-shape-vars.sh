#!/usr/bin/env bash
# command-shape.py must follow a cd whose target is a variable assigned earlier in the same command
# (2026-10-05: "W=<worktree>; cd $W && git add -A" was judged against the session's own repo and blocked).
set -u
H="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/command-shape.py"
fail=0
check() { got=$(cd /tmp && printf '%s' "$1" | python3 "$H" | head -1); [ "$got" = "$2" ] && echo "ok   $1" || { echo "FAIL $1 -> $got (want $2)"; fail=1; }; }
check 'W=/srv/x; cd $W && git add -A' /srv/x
check 'W=/srv/x; cd "${W}/y" && git add -A' /srv/x/y
check 'export R=/srv/r; cd $R && git status' /srv/r
check "cd \$HOME/src && git add -A" "$HOME/src"
check 'cd $UNKNOWN && git add -A' /tmp
check 'W=$(pwd); cd $W && git add -A' /tmp
check 'cd /a && git add -A' /a

# An apostrophe inside a double-quoted string is not a quote (2026-10-05: "session's" in a commit
# message paired with a later --format='%h' and exposed the message's quoted blanket stage).
data=$(python3 "$H" <<'CASE' | tail -n +2
cd /a && git commit -m "\"cd \$W && git add -A\" fell back to the session's cwd" -- f; git log --format='%h %s'
CASE
)
case "$data" in
  *"add -A"*) echo "FAIL a quoted message still shows a blanket stage: $data"; fail=1 ;;
  *) echo "ok   apostrophe inside a double-quoted message" ;;
esac
exit $fail
