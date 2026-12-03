#!/bin/bash
# Regression test for guard-tc-rpc-unset.sh.
# Run: bash claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/tc-rpc-unset.test.sh
#
# GUARD_TC_RPC stands in for the worker's TC_RPC: empty = not set (a gateway that reads its token from config), a path = set.
# The refused cases are the three shortened forms that lost plan updates on 2026-11-15 and 2026-11-16.
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/guard-tc-rpc-unset.sh"
fail=0

check() { # check <TC_RPC value> <expected exit> <command>
  local rc
  python3 -I -c 'import json,sys; print(json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": sys.argv[1]}}))' "$3" \
    | GUARD_TC_RPC="$1" "$G" >/dev/null 2>&1
  rc=$?
  if [ "$rc" != "$2" ]; then echo "FAIL (TC_RPC='$1') expected exit $2, got $rc for: $3"; fail=1
  else echo "ok   $rc (TC_RPC='$1'): ${3:0:110}"; fi
}

DOC='P="{\"sessionKey\":\"$TC_SESSION_KEY\",\"stepIndex\":0,\"status\":\"done\"}"; r=3; [ -z "$TC_RPC" ] || { node "$TC_RPC" prefrontal.plan.step "$P"; r=$?; }; if [ $r -eq 3 ]; then openclaw gateway call prefrontal.plan.step --timeout 60000 --params "$P"; else (exit $r); fi'

# ---- TC_RPC not set: a call that cannot send is refused ----
check "" 2 'P="{}"; node "$TC_RPC" prefrontal.plan.step "$P" >/dev/null 2>&1; node tools/make-dataset.mjs'      # 2026-11-16 08:08, hung 120 s
check "" 2 'node "$TC_RPC" prefrontal.plan.step "$P" || openclaw gateway call prefrontal.plan.step --params "$P"' # 2026-11-15, the fallback never ran
check "" 2 '[ -n "$TC_RPC" ] && node "$TC_RPC" prefrontal.plan.close "$P"'                                         # 2026-11-16 early, nothing sent
check "" 2 '(for P in "$A" "$B"; do node "$TC_RPC" prefrontal.plan.step "$P"; done; echo ok) &'
check "" 2 'timeout 75 node $TC_RPC prefrontal.plan.get "$P"'
check "" 2 'cd /tmp && node "${TC_RPC}" prefrontal.plan.set "$P"'
check "" 2 "$DOC; P2=x; node \"\$TC_RPC\" prefrontal.plan.step \"\$P2\" >/dev/null 2>&1; echo step0"   # 2026-11-27: the full line, then a bare call in the same command

# ---- TC_RPC not set: what still passes ----
check "" 0 "$DOC"                                                                  # the full line of the plan instructions
check "" 0 "$DOC; $DOC"                                                            # two full lines in one command
check "" 0 "bash ./plan-wrapper.sh step '{\"stepIndex\":0,\"status\":\"done\"}'"
check "" 0 'echo "TC_RPC=$TC_RPC"'
check "" 0 'grep -rn "TC_RPC" extensions/tinkerclaw-tinker-bridge/src | head'
check "" 0 "git commit -m 'guard: refuse node \"\$TC_RPC\" when it is not set'"
check "" 0 'ls -la /tmp'

# ---- TC_RPC set: the lean client works, nothing is refused ----
check "/opt/bridge/bin/tc-rpc.mjs" 0 'node "$TC_RPC" prefrontal.plan.step "$P"'
check "/opt/bridge/bin/tc-rpc.mjs" 0 "$DOC"

[ "$fail" = 0 ] && echo "ALL OK" || echo "FAILED"
exit "$fail"
