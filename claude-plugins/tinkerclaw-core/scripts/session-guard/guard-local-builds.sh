#!/bin/bash
# PreToolUse(Bash) — on the minion hub's machine, refuse a heavy local build or test suite and print
# the `minion test` line that runs it on another machine instead.
#
# WHY (2026-11-28): the hub's machine is a small Pi with 4 cores that also serves every chat. Test
# suites and builds that chat workers start there are among its biggest CPU loads. The minion network
# (apps/minion) runs them on other machines with the project synced.
# WHERE: only on a machine marked as the hub: the marker file ~/.config/minion-hub/route-builds-to-minions
#   (MINION_GUARD_MARKER overrides the path). Without it this hook does nothing.
# WHAT IT BLOCKS: `node …/run-vitest.mjs`, `vitest`, `pnpm build`, `pnpm test` (and build:* / test:*),
#   `tsc -b`, `vite build`, `tsdown`, also behind env/nice/timeout/npx/pnpm exec/bash -c and in a chain.
# WHAT IT LETS THROUGH: everything else; the word in an argument or a quoted string (`grep vitest`);
#   a command that already goes through `minion`; any command when MINION_LOCAL_OK=1 is set (in the
#   environment or in the command); and every command when the hub does not answer or no machine
#   other than this one's own minion is online: the network being down never blocks work.
# Matching: local_builds.py beside this file. Exit 0 = allow, exit 2 = block (Claude Code's contract).
MARKER="${MINION_GUARD_MARKER:-$HOME/.config/minion-hub/route-builds-to-minions}"
[ -f "$MARKER" ] || exit 0
# Offload v2 (2026-12-08): where guard-heavy-on-pi.sh is armed (its classifier present, not switched off), it covers
# these builds from the one rules file. One refusal per command, not two.
if [ "${TC_HEAVY_GUARD:-}" != off ] && [ ! -e "${TC_HEAVY_GUARD_OFF_FILE:-$HOME/.openclaw/heavy-guard.off}" ] \
   && [ -x "${TC_HEAVY_CHECK:-$HOME/.openclaw/workspace/scripts/pi-gov/heavy-check}" ]; then
  exit 0
fi
[ "${MINION_LOCAL_OK:-}" = 1 ] && exit 0
INPUT=$(cat)
# Prefilter: every heavy pattern needs one of these words; without one skip the python3 start.
case "$INPUT" in *vitest*|*pnpm*|*npm*|*yarn*|*bun*|*tsc*|*vite*|*tsdown*) ;; *) exit 0 ;; esac
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CMD=$(printf '%s' "$INPUT" | python3 -c 'import json,sys
try:
    print((json.load(sys.stdin).get("tool_input") or {}).get("command", "") or "", end="")
except Exception:
    pass')
[ -n "$CMD" ] || exit 0
HIT=$(python3 "$HERE/local_builds.py" --match "$CMD") || exit 0
[ -n "$HIT" ] || exit 0
python3 "$HERE/local_builds.py" --hub || exit 0
if command -v minion >/dev/null 2>&1; then M="minion"
else M="python3 ${MINION_CTL:-$HOME/src/tinkerclaw/apps/minion/minionctl.py}"; fi
cat >&2 <<EOF
BLOCKED: \`$HIT\` is a heavy build or test run, and this machine is the minion hub: its few cores serve
every chat. Run it on another machine, from the folder it runs in (the checkout travels, the output and
the exit code come back):
  $M test -- $HIT
For any other command in a folder: $M run --sync . -- <command>
To run it here anyway: MINION_LOCAL_OK=1 $HIT
EOF
exit 2
