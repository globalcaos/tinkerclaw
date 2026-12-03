#!/bin/bash
# PreToolUse(Bash) — refuse git commands that stage or discard work indiscriminately.
#
# WHY THIS EXISTS
# ---------------
# Several Claude Code sessions can edit one working tree at the same time on one machine: terminal
# sessions, plus the TinkerClaw chat workers the gateway starts. They share the filesystem and the
# git index and cannot see each other's conversation.
#
# ORCA already solves this INSIDE an ORCA run — per-file leases, stale-patch re-derivation, and a
# Phase-C rule that stages only the unit's own files. The hole is that almost no editing goes
# through ORCA. Ordinary Edit/Write/Bash work has none of that protection, and one `git add -A`
# sweeps a neighbour's half-finished work into a commit claiming to be about something else.
#
# Claude Code's own Edit/Write staleness guard ("File has been modified since read") already covers
# the read-modify-write race. This closes the other half: the index.
#
# WHAT IT BLOCKS (only when the tree actually holds files this session has not touched):
#   git add -A | git add . | git add --all | git add -u
#   git commit -a | git commit -am ...
#   git checkout -- . | git restore .    (discards a neighbour's edits)
#   git reset --hard | git clean -fd     (destroys them outright)
#
# WHAT IT ALLOWS ALWAYS: `git add -- <explicit paths>`, `git commit` after an explicit add, and
# every read-only git command. The safe form is never harder than the unsafe one.
#
# It is deliberately CONDITIONAL. A blanket add in a tree with no foreign work is harmless, and a
# guard that fires when nothing is at stake gets switched off — the same reasoning as every ratchet
# in this project starting at its measured value rather than at zero.
#
# Exit 0 = allow, exit 2 = block (Claude Code's PreToolUse contract).

INPUT=$(cat)
# Prefilter (2026-10-29): every DANGER pattern below needs a literal `git`, so without it nothing can block;
# this skips three python3 starts on most Bash calls. Keep it a superset of the DANGER patterns.
case "$INPUT" in *git*) ;; *) exit 0 ;; esac
# session_id comes from the PAYLOAD. CLAUDE_SESSION_ID is not set in a hook process, so reading the
# environment silently yields "" — under which no file is ever attributable to anyone and the guard
# degrades to blocking every blanket stage everywhere. Same trap the recorder fell into.
CMD=$(printf '%s' "$INPUT" | python3 -c "
import sys, json
try:
    print((json.load(sys.stdin).get('tool_input') or {}).get('command', '') or '')
except Exception:
    print('')
" 2>/dev/null)
SID=$(printf '%s' "$INPUT" | python3 -c "
import sys, json
try:
    print(json.load(sys.stdin).get('session_id') or '')
except Exception:
    print('')
" 2>/dev/null)

[ -z "$CMD" ] && exit 0

# JUDGE WHAT THE SHELL RUNS, IN THE REPO IT RUNS IN (2026-10-03, three sightings in one day).
# 1. Data is not a command: a heredoc body under a quoted delimiter (unless a shell reads it) and quoted strings
#    are blanked before the patterns run, so a note that only MENTIONS a blanket stage is not one. Double quotes
#    holding a command substitution are kept, because "$(git ...)" runs (case 7).
# 2. The repo is where the command's cd chain lands before its first git, not the hook's cwd: "cd <repo> && <blanket
#    stage>" was judged against the session's starting repo, a false block and a false ALLOW when that one was clean.
SHAPE=$(printf '%s' "$CMD" | python3 "$(dirname "${BASH_SOURCE[0]}")/command-shape.py" 2>/dev/null)
CD_DIR=$(printf '%s\n' "$SHAPE" | head -1)
MATCH=$(printf '%s\n' "$SHAPE" | tail -n +2)
if [ -z "$SHAPE" ]; then
  CD_DIR=$(pwd)
  MATCH=$CMD
fi

# Does the command contain a blanket-staging or work-discarding form?
#
# MATCHED WITH A REGEX, NOT A SUBSTRING. The first version tested for the literal "git add -A" and
# allowed the very command it was written to stop, because real invocations carry global options
# between the verb and the subcommand: `git -C /path add -A`. Caught by testing the guard against
# the actual tree instead of trusting that it looked right — the failure mode this guard exists to
# prevent is exactly the one a substring match would have let through.
GIT='git([[:space:]]+-[-a-zA-Z]+([[:space:]]+[^[:space:];|&]+)?)*[[:space:]]+'
DANGER=""
if printf '%s' "$MATCH" | grep -qE "${GIT}add([[:space:]]+-[a-zA-Z-]+)*[[:space:]]+(-A\b|--all\b|-u\b|\.($|[[:space:]]))"; then
  DANGER="git add (blanket)"
elif printf '%s' "$MATCH" | grep -qE "${GIT}add[[:space:]]+(-A\b|--all\b|-u\b)"; then
  DANGER="git add (blanket)"
# `git commit -a` / -am, but never `--amend` / `--allow-empty` (long options are not -a)
elif printf '%s' "$MATCH" | grep -qE "${GIT}commit([[:space:]]+[^-][^[:space:];|&]*)*[[:space:]]+-[a-zA-Z]*a"; then
  DANGER="git commit -a"
elif printf '%s' "$MATCH" | grep -qE "${GIT}(checkout[[:space:]]+--|restore)[[:space:]]+\.($|[[:space:]])"; then
  DANGER="git checkout/restore ."
elif printf '%s' "$MATCH" | grep -qE "${GIT}reset[[:space:]]+--hard"; then
  DANGER="git reset --hard"
elif printf '%s' "$MATCH" | grep -qE "${GIT}clean[[:space:]]+-[a-zA-Z]*f"; then
  DANGER="git clean -f"
fi

[ -z "$DANGER" ] && exit 0

# Which repo would it hit? An explicit -C, else where the command's cd chain lands, else the cwd.
REPO=$(printf '%s' "$CMD" | grep -oP 'git\s+-C\s+\K[^\s;|&]+' | head -1)
[ -z "$REPO" ] && REPO=$CD_DIR
git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1 || exit 0

# Foreign WIP = a dirty file this session has not recorded editing.
#
# The rule itself lives in ownership.py, which is also what whose-file.sh and ORCA's contention
# pre-flight call. It is deliberately not reimplemented here: two rules for "the same" set drift
# apart silently, and the copy that disagrees with the guard is the one that gets believed right
# before a bad commit.
FOREIGN=$(python3 "$(dirname "${BASH_SOURCE[0]}")/ownership.py" foreign "$REPO" --session "$SID" 2>/dev/null | head -12)

[ -z "$FOREIGN" ] && exit 0

COUNT=$(printf '%s\n' "$FOREIGN" | grep -c .)
{
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "🛑 BLOCKED: '$DANGER' with another session's work in the tree"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo
  echo "Repo: $REPO"
  echo "$COUNT dirty file(s) this session has NOT edited:"
  printf '%s\n' "$FOREIGN" | awk -F'\t' '{printf "   %-58s %s\n", $1, $2}'
  echo
  echo "Several Claude Code sessions share this working tree (terminal sessions"
  echo "and chat workers). A blanket stage would sweep"
  echo "the files above into your commit; a hard reset or clean would delete them."
  echo
  echo "✓ Stage only your own files:"
  echo "     git -C $REPO add -- <path> [<path> …]"
  echo "✓ Ask whose a file is:"
  echo "     $(dirname "${BASH_SOURCE[0]}")/whose-file.sh <path>"
  echo
  echo "If you genuinely mean to take over the tree, do it explicitly and say so."
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
} >&2
exit 2
