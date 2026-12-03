#!/bin/bash
# Regression test for guard-pkill-self-match.sh.
# Run: bash claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/pkill-self-match.test.sh
#
# 2026-11-16: the guard read everything up to the next `;` as arguments and took the LAST word as
# the pattern. A redirect after a correctly bracketed pattern (`2>/dev/null`), or the `)` that
# closes a `$( … )`, was therefore judged as the pattern, and the guard refused the very form its
# own message recommends. The cases below hold both directions: what must pass, what must not.
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/guard-pkill-self-match.sh"
fail=0

check() { # check <expected exit> <command>
  local rc
  python3 -I -c 'import json,sys; print(json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": sys.argv[1]}}))' "$2" \
    | "$G" >/dev/null 2>&1
  rc=$?
  if [ "$rc" != "$1" ]; then echo "FAIL expected exit $1, got $rc for: $2"; fail=1
  else echo "ok   $rc: $2"; fi
}

# ---- must pass: the pattern is bracketed, whatever follows it ----
check 0 "kill \$(pgrep -f '[q]a-server.mjs 8792') 2>/dev/null; echo done"   # the 2026-11-16 command
check 0 "pgrep -f '[v]itest' >/dev/null 2>&1"
check 0 "pgrep -f '[v]itest' 2>/dev/null | head -3"
check 0 "pgrep -af '[n]ode qa-server' 2> /dev/null"
check 0 "pgrep -f '[x]y' > /tmp/out.txt"
check 0 "pkill -f '[m]y-long-job'"
check 0 "pgrep -u alice -f '[c]hromium'"
check 0 "n=\$(pgrep -fc '[l]ongjob-burn'); echo \$n"
check 0 "pkill -f '[f]oo)bar'"
# ---- must pass: no -f, or no invocation at all ----
check 0 "pgrep vitest"
check 0 "ls -la /tmp"
check 0 "git commit -m 'explain why pkill -f vitest is refused'"

# ---- must be refused: the pattern can match its own shell ----
check 2 "pkill -f my-long-job"
check 2 "pkill -f vitest 2>/dev/null"
check 2 "pgrep -f vitest >/dev/null 2>&1"
check 2 "pgrep -f vitest | head"
check 2 "kill \$(pgrep -f \"prefrontal.plan.step\")"
check 2 "kill \$(pgrep -f qa-server.mjs) 2>/dev/null"
check 2 "sudo pkill -f 'node server.js'"
check 2 "pkill -f 'foo)bar'"

[ "$fail" = 0 ] && echo "ALL OK" || echo "FAILED"
exit "$fail"
