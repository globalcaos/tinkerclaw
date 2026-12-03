#!/bin/bash
# Regression test for the session-guard prefilters (2026-10-29): each guard exits early, silently, on a payload
# without its literal, and still blocks (exit 2) on a payload it blocked before the prefilter existed.
# Run: bash claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/prefilter.test.sh
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0

payload() { # payload <command> -> hook JSON on stdout
  python3 -I -c 'import json,sys; print(json.dumps({"session_id": "prefilter-test", "cwd": sys.argv[2], "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": sys.argv[1]}}))' "$1" "$T"
}

check() { # check <guard> <expected exit> <command>
  local out rc
  out=$(payload "$3" | (cd "$T" && "$G/$1") 2>&1); rc=$?
  if [ "$rc" != "$2" ]; then
    echo "FAIL $1: expected exit $2, got $rc for: $3"; fail=1
  elif [ "$2" = 0 ] && [ -n "$out" ]; then
    echo "FAIL $1: allowed but printed output for: $3"; fail=1
  else
    echo "ok   $1 -> $rc: $3"
  fi
}

# A repo with a checked-out branch and a dirty file this test session never edited.
git init -q -b main "$T/repo" && git -C "$T/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
echo x > "$T/repo/foreign.txt"

# Benign payloads: every guard exits 0 with no output.
for s in guard-blanket-stage.sh guard-no-ai-signature.sh guard-stash-pop.sh guard-update-ref-checked-out.sh guard-pkill-self-match.sh; do
  check "$s" 0 "ls -la /tmp"
done

# Payloads each guard blocks.
check guard-no-ai-signature.sh 2 $'git commit -m "fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>"'
check guard-no-ai-signature.sh 2 $'git commit -m "fix\n\nCO-AUTHORED-BY: CLAUDE OPUS"'
check guard-no-ai-signature.sh 2 'gh pr create --title t --body "Generated with [Claude Code]"'
check guard-no-ai-signature.sh 0 'grep -rn "noreply@anthropic.com" docs/'
check guard-no-ai-signature.sh 2 'git -c user.name=Jarvis -c user.email=jarvis@orbisvision.local commit -q -m "analysis"'
check guard-no-ai-signature.sh 2 'git commit --author="Claude <x@y>" -m fix'
check guard-no-ai-signature.sh 2 'GIT_AUTHOR_NAME=Goku git commit -m fix'
check guard-no-ai-signature.sh 0 'git -c user.name=the architect commit -m "jarvis voice fix"'
check guard-stash-pop.sh 2 "git -C $T/repo stash pop"
check guard-update-ref-checked-out.sh 2 "git -C $T/repo update-ref refs/heads/main HEAD"
check guard-pkill-self-match.sh 2 "pkill -f my-long-job"
check guard-pkill-self-match.sh 0 "pkill -f '[m]y-long-job'"
check guard-blanket-stage.sh 2 "git -C $T/repo add -A"

[ "$fail" = 0 ] && echo "all prefilter checks passed" || { echo "prefilter checks FAILED"; exit 1; }
