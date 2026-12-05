#!/bin/bash
# PreToolUse(Bash) — refuse a plan call through `node "$TC_RPC"` when TC_RPC is not set and the command
# cannot reach the gateway any other way.
#
# WHY: the tinker bridge exports TC_RPC (its lean RPC client) only when the worker can use it: its own
# route on the gateway (TC_RPC_URL, since 2026-11-29), or the gateway URL and token in the gateway's
# environment. A worker started the old way, or any other session, has no TC_RPC, and a shortened
# plan call then runs `node ""`: it sends nothing and exits 0, or
# waits forever when stdin is a pipe. Three times in two days a plan update was lost that way, and a
# written note after the second did not stop the third:
#   2026-11-15  `node "$TC_RPC" … || openclaw gateway call …`   the fallback never ran, four steps lost
#   2026-11-16  `[ -n "$TC_RPC" ] && node "$TC_RPC" …`          nothing sent, 0 of 5 steps marked
#   2026-11-16  `node "$TC_RPC" … >/dev/null 2>&1; <next step>`  hung 120 s and held the next step with it
# WHAT IT BLOCKS: a real `node "$TC_RPC"` invocation while TC_RPC is empty, unless the command both
# tests TC_RPC (`-z "$TC_RPC"`) and carries the CLI line (`openclaw gateway call`), which is the full
# line of the plan instructions.
# WHAT IT ALLOWS: everything while TC_RPC is set; that full line; a wrapper script that does not
# spell `node "$TC_RPC"`; text that only mentions TC_RPC (echo, grep, a single-quoted commit message,
# a heredoc body).
# THIS IS A GUARD, NOT THE CURE. The cure is in the bridge (this repo, extensions/
# tinkerclaw-tinker-bridge): export TC_RPC always and let bin/tc-rpc.mjs run the CLI line itself when
# it has no URL and token, so that every shortened form works. That changes a contract its tests pin
# (src/tc-rpc.test.ts: "stays off without both gateway variables"), so it was left for a turn the
# owner sees.
# GUARD_TC_RPC overrides TC_RPC (tests). Exit 0 = allow, exit 2 = block.
INPUT=$(cat)
case "$INPUT" in *TC_RPC*) ;; *) exit 0 ;; esac
[ -z "${GUARD_TC_RPC-${TC_RPC-}}" ] || exit 0
printf '%s' "$INPUT" | python3 -c '
import sys, json, re
try:
    cmd = (json.load(sys.stdin).get("tool_input") or {}).get("command", "") or ""
except Exception:
    sys.exit(0)
# A heredoc body and a single-quoted string are data, not a command: drop them first. Double quotes
# stay, because the real call is written `node "$TC_RPC"`.
code = re.sub(r"<<-?\s*([\x27\x22]?)(\w+)\1[^\n]*\n.*?\n\s*\2\b", " ", cmd, flags=re.S)
code = re.sub(r"\x27[^\x27]*\x27", " ", code)
# A real invocation: at line start, after ; & | ( { or $(, or after then / do, optionally under timeout.
call = re.search(
    r"(?m)(^\s*|[;&|({]\s*|\$\(\s*|\b(?:then|do)\s+)(?:timeout\s+\S+\s+)?node\s+\x22?\$\{?TC_RPC\b", code)
if not call:
    sys.exit(0)
tests_it = re.search(r"-z\s+\x22?\$\{?TC_RPC", code)
has_cli = "openclaw gateway call" in code
# 2026-11-27: the full line AND a bare call in one command used to pass, and the bare one sent nothing. Take out
# every call that sits right behind its own `[ -z "$TC_RPC" ] ||` test, then look for a call that is left.
guarded = re.sub(
    r"-z\s+\x22?\$\{?TC_RPC\}?\x22?\s*\]\s*\|\|\s*\{?\s*(?:timeout\s+\S+\s+)?node\s+\x22?\$\{?TC_RPC\b", " ", code)
bare = re.search(
    r"(?m)(^\s*|[;&|({]\s*|\$\(\s*|\b(?:then|do)\s+)(?:timeout\s+\S+\s+)?node\s+\x22?\$\{?TC_RPC\b", guarded)
if tests_it and has_cli and not bare:
    sys.exit(0)
sys.stderr.write(
    "BLOCKED: TC_RPC is not set on this machine, so `node \x22$TC_RPC\x22` runs `node \x22\x22`: it sends "
    "nothing, and waits forever when stdin is a pipe. Send the plan call with the full line of the plan "
    "instructions instead, unshortened: the one that tests -z \x22$TC_RPC\x22 "
    "and ends in `openclaw gateway call ... --timeout 60000`.\n"
    "Put it in a Bash call of its own, not in front of other work.\n")
sys.exit(2)
'
