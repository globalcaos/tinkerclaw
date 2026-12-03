#!/usr/bin/env bash
# worker-procs.sh — count the claude worker processes of ONE chat session (recipe master-worker-coding, Step 2).
#
# Usage:  worker-procs.sh <session key> [--wait SECONDS]
#   prints "N worker process(es), M other, for <key> after S s" and one line per process: pid, age, what feeds its
#   stdin. A WORKER is fed by the gateway (its stdin is under $XDG_RUNTIME_DIR/tinkerclaw-workers/). Anything else
#   with the key is listed as OTHER and not counted: a helper lane the worker started inherits the key and reads
#   its brief on stdin (seen 2026-11-30: one worker and one `claude -p` lane, which a plain count calls a twin).
#   Exit 0 = exactly one worker. 1 = none (after waiting up to SECONDS for the first one). 2 = more than one worker:
#   a twin or a leftover; read Step 2 of the recipe before anything else.
#
# FOR: the count before a send (a leftover from a turn the principal typed) and after it (did the turn start).
# FROM: 2026-11-30. The recipe described the count in words, a master wrote it with `pgrep -f claude`, and the guard
#   refused it: `pgrep -f` matches the shell that runs it. This script finds processes NAMED claude (pgrep -x) and
#   keeps those whose /proc/<pid>/environ holds TC_SESSION_KEY=<key>. It never matches a command line, so a
#   file-transport worker started without --resume is counted too.
# WHAT WOULD CHANGE IT: a worker binary with another process name, or a bridge that stops exporting TC_SESSION_KEY.
set -u
KEY=${1:?usage: worker-procs.sh <session key> [--wait SECONDS]}
WAIT=0
[ "${2:-}" = --wait ] && WAIT=${3:?--wait needs seconds}
list() {
  local p
  for p in $(pgrep -x claude 2>/dev/null); do
    tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | /usr/bin/grep -qx "TC_SESSION_KEY=$KEY" && echo "$p"
  done
}
RUN=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/tinkerclaw-workers/
t0=$(date +%s)
while :; do
  pids=$(list); n=0; o=0
  for p in $pids; do case "$(readlink "/proc/$p/fd/0" 2>/dev/null)" in "$RUN"*) n=$((n+1)) ;; *) o=$((o+1)) ;; esac; done
  [ "$n" -ge 1 ] && break
  [ $(( $(date +%s) - t0 )) -ge "$WAIT" ] && break
  sleep 5
done
echo "$n worker process(es), $o other, for $KEY after $(( $(date +%s) - t0 )) s"
for p in $pids; do
  in=$(readlink "/proc/$p/fd/0" 2>/dev/null || echo '?')
  case "$in" in "$RUN"*) kind=worker ;; *) kind=other ;; esac
  echo "  $kind  pid $p  age $(ps -o etime= -p "$p" | tr -d ' ')  stdin $in"
done
[ "$n" -eq 1 ] && exit 0
[ "$n" -eq 0 ] && exit 1
exit 2
