#!/bin/bash
# Cases for guard-update-ref-checked-out.sh, from the 2026-10-10 incident (develop moved by update-ref while
# checked out in the main checkout; its index showed a staged revert for four days). exit 0 = all pass.
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/guard-update-ref-checked-out.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
R="$T/repo"; git init -q -b develop "$R"; git -C "$R" commit -q --allow-empty -m one
git -C "$R" branch fix/x; git -C "$R" branch parked
PASS=0; FAIL=0
run() { printf '%s' "$(python3 -c 'import json,sys; print(json.dumps({"tool_input":{"command":sys.argv[1]},"cwd":sys.argv[2]}))' "$1" "$2")" | "$G" 2>/dev/null; echo $?; }
expect() { local want=$1 cwd=$2 cmd=$3 got; got=$(run "$cmd" "$cwd"); if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); printf '  FAIL want %s got %s: %s\n' "$want" "$got" "$cmd"; fi; }
# the 10-10 command, shape kept
expect 2 "$T" "cd $T && true; cd $R && git log -1 --format=%H develop >/dev/null && git update-ref refs/heads/develop fix/x \$(git rev-parse develop) && git log -1 develop"
expect 2 "$R" "git update-ref refs/heads/develop fix/x"
expect 2 "$T" "git -C $R update-ref -m 'ff' refs/heads/develop fix/x"
expect 2 "$R" "git update-ref develop fix/x"
# allowed
expect 0 "$R" "git update-ref refs/heads/parked fix/x"
expect 0 "$R" "git update-ref -d refs/heads/parked"
expect 0 "$R" "git merge --ff-only fix/x"
expect 0 "$R" "echo 'never git update-ref a checked-out branch' > note.md"
printf '%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
