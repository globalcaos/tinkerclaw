#!/bin/bash
# run-briefs-minion.sh — run a folder of worker briefs one at a time, each on a minion that holds a
# Claude sign-in (apps/minion/adapters/claude_lane.py), and fetch each result branch into the repo.
#
# Why: run-briefs.sh runs every brief as a `claude -p` on this machine. On the Pi that is width 1 and
# all of it on the Pi's 4 cores. A claude_lane job runs the brief on another machine from a one-commit
# bundle of <base>, saves the branch every few minutes, continues on another machine if the first one
# goes away, and brings the branch back. When no minion with a Claude sign-in is awake (the hub silent,
# only this machine's own minion, or no apps/minion in this checkout), the brief runs here, in a throwaway worktree of <repo> at <base>,
# so the result is the same: a branch in <repo>.
#
# Usage (inside a longjob, as run-briefs.sh):
#   scripts/run-briefs-minion.sh <briefs_dir> <repo> <base> [model]
# Same contract as run-briefs.sh: briefs in name order (number them: 10-…, 20-…); a brief with
# <briefs_dir>-log/<name>.ok is skipped; a brief named `*-optional-*` may fail without stopping the run;
# any other failure stops it. Each brief gets the branch $RB_BRANCH_PREFIX/<name>
# (default briefs/<basename of briefs_dir>), starting at <base>. <name>.out ends with Claude's output.
# Env: RB_CLAUDE (the local claude, default `claude`), RB_LOCAL=1 (never use a minion),
#      MINION_HUB_URL / MINION_HUB_TOKEN_FILE as for the `minion` command,
#      RB_MCP=1 (a local run keeps Claude Code's MCP servers; by default it starts none, see below).
B=${1:?briefs dir}; R=${2:?repo}; BASE=${3:?base commit}; M=${4:-claude-opus-5-5}
L="${B%/}-log"; mkdir -p "$L" || exit 1
# No apps/minion in this checkout: every brief runs here (claude_minion below finds none).
MIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/minion" 2>/dev/null && pwd)" || MIN=""
R="$(cd "$R" && pwd)" || exit 1
PREFIX="${RB_BRANCH_PREFIX:-briefs/$(basename "${B%/}")}"
CLAUDE="${RB_CLAUDE:-claude}"
# FORK 2026-11-29: a brief run starts no MCP server. Without this flag every `claude -p` also starts
# the user config's servers, the `jarvis` stdio helper among them: two Node processes, 107 to 159 MB
# on the Pi, for tools a coding brief does not use. RB_MCP=1 keeps them.
MCP_FLAGS=(--strict-mcp-config)
[ "${RB_MCP:-}" = 1 ] && MCP_FLAGS=()
SHA="$(git -C "$R" rev-parse --verify "${BASE}^{commit}")" || { echo "no commit $BASE in $R"; exit 1; }

# Prints the name of an awake minion with a Claude sign-in other than this machine's own; fails if none.
claude_minion() {
  [ "${RB_LOCAL:-}" = 1 ] && return 1
  [ -n "$MIN" ] || return 1
  (cd "$MIN" && python3 -c '
import sys, hubclient
try:
    hosts = hubclient.hosts()
except hubclient.HubError:
    sys.exit(1)
ok = [h["name"] for h in hosts if h.get("online") and not h.get("local") and not h.get("drain")
      and h.get("class") == "private" and ((h.get("health") or {}).get("caps") or {}).get("claude")]
print(ok[0] if ok else "")
sys.exit(0 if ok else 1)')
}

# The brief as a local run sees it: its own text, then the same rules a minion run adds.
local_brief() { # <brief> <branch>
  cat "$1"
  printf '\n\n## How this run works (added by run-briefs-minion.sh)\n\nYou work in a git worktree on the branch `%s`, which starts at commit %s. Commit your work to `%s` in small commits with plain messages. Never add an AI or agent name, a `Co-Authored-By` line or a "Generated with" line to a commit message. Do not push, and do not move to another branch: the branch `%s` is what this run keeps.\n' "$2" "${SHA:0:11}" "$2" "$2"
}

run_here() { # <brief> <branch> <name>
  local wt rc
  wt="$(mktemp -d "${TMPDIR:-/tmp}/run-brief-XXXXXX")" || return 1
  rmdir "$wt"
  git -C "$R" worktree add -q -b "$2" "$wt" "$SHA" || { rm -rf "$wt"; return 1; }
  local_brief "$1" "$2" > "$L/$3.brief.md"
  (cd "$wt" && "$CLAUDE" -p "${MCP_FLAGS[@]}" --thinking-display summarized --model "$M" --permission-mode bypassPermissions \
    --output-format text < "$L/$3.brief.md" > "$L/$3.out" 2> "$L/$3.err")
  rc=$?
  rm -f "$L/$3.brief.md"
  # The branch keeps the commits; the worktree goes. Uncommitted changes go with it, as on a minion.
  git -C "$R" worktree remove --force "$wt" 2>/dev/null || rm -rf "$wt"
  git -C "$R" worktree prune
  return $rc
}

for f in "$B"/*.md; do
  [ -e "$f" ] || { echo "no briefs in $B"; break; }
  n=$(basename "$f" .md)
  [ -s "$L/$n.ok" ] && { echo "$(date +%H:%M) skip $n"; continue; }
  br="$PREFIX/$n"
  host="$(claude_minion)"
  if [ -n "$host" ]; then
    echo "$(date +%H:%M) start $n on a minion ($host awake), branch $br"
    (cd "$MIN" && python3 -m adapters.claude_lane --brief "$f" --repo "$R" --base "$SHA" --branch "$br" \
      --model "$M" --quiet) > "$L/$n.out" 2> "$L/$n.err"
    rc=$?
    # Lost on every machine before it saved anything: the brief has not run anywhere yet, so run it here.
    if [ $rc -eq 125 ] && ! git -C "$R" show-ref --verify --quiet "refs/heads/$br"; then
      echo "$(date +%H:%M) $n was lost on every minion; running it here"
      run_here "$f" "$br" "$n"; rc=$?
    fi
  else
    echo "$(date +%H:%M) start $n here, no minion with a Claude sign-in is awake (RAM available $(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo) MB), branch $br"
    run_here "$f" "$br" "$n"; rc=$?
  fi
  echo "$(date +%H:%M) end $n rc=$rc $(tail -c 160 "$L/$n.out" 2>/dev/null | tr '\n' ' ')"
  if [ $rc -eq 0 ]; then date > "$L/$n.ok"
  else case "$n" in *-optional-*) ;; *) echo "stopping: $n failed"; exit 1 ;; esac; fi
done
echo "all briefs done"
