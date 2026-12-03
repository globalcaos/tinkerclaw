#!/bin/bash
# Cases for guard-stash-pop.sh, from the two real incidents (2026-09-23, 2026-10-01). exit 0 = all pass.
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/guard-stash-pop.sh"
PASS=0; FAIL=0
run() { printf '%s' "$(python3 -c 'import json,sys; print(json.dumps({"tool_input":{"command":sys.argv[1]}}))' "$1")" | "$G" 2>/dev/null; echo $?; }
expect() { local want=$1 cmd=$2 got; got=$(run "$cmd"); if [ "$got" = "$want" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); printf '  FAIL want %s got %s: %s\n' "$want" "$got" "$cmd"; fi; }
expect 2 'git stash pop'
expect 2 'cd w && git stash -q push -- src/a.ts; npx vitest run; git stash pop -q'
expect 2 'git -C /x/wt stash apply'
expect 2 'git stash push -m mine && make && git stash pop'
expect 0 'git stash list'
expect 0 'git stash push -m "parking my change"'
expect 0 'echo "never run git stash pop here" > note.md'
expect 0 'b=$(git rev-parse -q --verify refs/stash); git stash push -m x; a=$(git rev-parse -q --verify refs/stash); [ "$a" != "$b" ] && git stash pop'
expect 0 'git show develop:src/a.ts > /tmp/a.ts'
printf '%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
