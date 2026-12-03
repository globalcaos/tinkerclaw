#!/bin/bash
# End-to-end test for the session-guard pair: record-file-ownership.sh writes the ledger,
# guard-blanket-stage.sh reads it and decides.
#
# Runs against a THROWAWAY repo under a THROWAWAY $HOME, so the real ledger at
# ~/.openclaw/data/session-file-ownership.jsonl is never touched and the test can be run on a
# developer machine at any time without side effects.
#
# The cases below are the ones that were actually got wrong while writing this guard, kept as
# regressions rather than as a wish-list:
#   - `git -C <path> add -A` — the first guard matched the literal substring "git add -A" and
#     allowed the exact command it existed to stop.
#   - an untracked DIRECTORY — `git status --porcelain` collapses it to one entry while the ledger
#     records the files inside, so a directory a session created alone read as another session's.
#
# Usage: claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/e2e-ownership-guard.sh    (exit 0 = all pass)

set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GUARD="$DIR/guard-blanket-stage.sh"
RECORD="$DIR/record-file-ownership.py"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export HOME="$TMP/home"
mkdir -p "$HOME"
REPO="$TMP/repo"
mkdir -p "$REPO"

git -C "$REPO" init -q
git -C "$REPO" config user.email t@t
git -C "$REPO" config user.name t
echo base >"$REPO/tracked.ts"
git -C "$REPO" add -- tracked.ts
git -C "$REPO" commit -qm base

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf '  PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL  %s -- %s\n' "$1" "$2"; }

# Simulate a session editing a file: write it, then fire the PostToolUse hook exactly as Claude Code
# would. Going through the real hook (rather than hand-writing ledger rows) is the point — a test
# that fabricates the ledger would pass even if the recorder were broken.
#
# THE SESSION ID GOES IN THE PAYLOAD, AND CLAUDE_SESSION_ID IS EXPLICITLY UNSET.
# That is not a detail, it is the regression. The first version of this test exported
# CLAUDE_SESSION_ID and passed 24/24 while the real recorder wrote session:"" on every row and could
# not tell any two sessions apart. A fixture that supplies something the real caller does not send
# tests the shape the code expected instead of the shape it will actually receive — the same class
# as a smoke test whose fixture encodes a log format the system stopped emitting. Probed from a live
# PostToolUse payload: session_id / transcript_path / cwd / hook_event_name / tool_name / tool_input.
edit_as() { # session_id, relative_path
  local sid="$1" rel="$2"
  mkdir -p "$(dirname "$REPO/$rel")"
  echo "touched by $sid" >>"$REPO/$rel"
  python3 -c "
import json,sys
json.dump({'session_id': sys.argv[2], 'hook_event_name': 'PostToolUse', 'tool_name': 'Write',
           'cwd': sys.argv[3], 'tool_input': {'file_path': sys.argv[1]}}, sys.stdout)
" "$REPO/$rel" "$sid" "$REPO" | env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID python3 "$RECORD"
}

# Sets GUARD_VERDICT and GUARD_OUT as GLOBALS, and is therefore called directly — never as
# $(run_guard …). A command substitution runs in a subshell, so the first version's assignments to
# GUARD_OUT vanished the moment it returned, and every assertion that read them tripped `set -u`.
GUARD_VERDICT=""; GUARD_OUT=""
run_guard() { # session_id, command
  local sid="$1" cmd="$2" rc=0
  GUARD_OUT=$(python3 -c "
import json,sys
json.dump({'session_id': sys.argv[2], 'hook_event_name': 'PreToolUse', 'tool_name': 'Bash',
           'cwd': sys.argv[3], 'tool_input': {'command': sys.argv[1]}}, sys.stdout)
" "$cmd" "$sid" "$REPO" | (cd "$REPO" && env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID bash "$GUARD") 2>&1) || rc=$?
  [ "$rc" -eq 2 ] && GUARD_VERDICT=BLOCK || GUARD_VERDICT=ALLOW
}

echo "=== 1. the recorder writes a ledger at all ==="
edit_as sess-AAAAAAAA mine.ts
LEDGER="$HOME/.openclaw/data/session-file-ownership.jsonl"
if [ -s "$LEDGER" ]; then ok "ledger created ($(wc -l <"$LEDGER") row)"; else bad "ledger created" "no file at $LEDGER"; fi
if grep -q '"path": "mine.ts"' "$LEDGER" 2>/dev/null; then ok "path stored repo-relative, not absolute"
else bad "path stored repo-relative" "$(head -1 "$LEDGER")"; fi
# The row must carry a REAL session id. With session:"" nothing is ever attributable to anyone, the
# ledger records faithfully and answers nothing, and every caller silently degrades to "all foreign".
if grep -q '"session": "sess-AAAAAAAA"' "$LEDGER" 2>/dev/null; then ok "session id taken from the payload"
else bad "session id taken from the payload" "$(head -1 "$LEDGER")"; fi

echo
echo "=== 1b. a file OUTSIDE the repo is not attributed to it ==="
OUTSIDE="$TMP/loose.ts"
echo x >"$OUTSIDE"
python3 -c "
import json,sys
json.dump({'session_id':'sess-AAAAAAAA','tool_input':{'file_path':sys.argv[1]}}, sys.stdout)
" "$OUTSIDE" | env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID python3 "$RECORD"
if grep -q '"path": "\.\./' "$LEDGER" 2>/dev/null; then
  bad "no ../ paths in the ledger" "$(grep '\.\./' "$LEDGER" | head -1)"
else ok "no ../ paths in the ledger"; fi

echo
echo "=== 2. only my own work dirty -> blanket add is harmless -> ALLOW ==="
run_guard sess-AAAAAAAA "git -C $REPO add -A"
[ "$GUARD_VERDICT" = ALLOW ] && ok "add -A with only my files" \
  || bad "add -A with only my files" "$GUARD_VERDICT: $(printf '%s' "$GUARD_OUT" | grep -A2 'NOT edited' | tail -1)"

echo
echo "=== 3. untracked DIRECTORY I created alone -> still ALLOW (porcelain -uall) ==="
edit_as sess-AAAAAAAA newdir/a.ts
edit_as sess-AAAAAAAA newdir/b.ts
run_guard sess-AAAAAAAA "git -C $REPO add -A"
if [ "$GUARD_VERDICT" = ALLOW ]; then ok "untracked dir attributed to me"
else bad "untracked dir attributed to me" "$GUARD_VERDICT; guard saw: $(printf '%s' "$GUARD_OUT" | grep -A3 'NOT edited' | tail -2 | tr '\n' ' ')"; fi

echo
echo "=== 4. another session's file appears -> BLOCK, and name the owner ==="
edit_as sess-BBBBBBBB theirs.ts
run_guard sess-AAAAAAAA "git -C $REPO add -A"
[ "$GUARD_VERDICT" = BLOCK ] && ok "add -A with a neighbour's file" || bad "add -A with a neighbour's file" "$GUARD_VERDICT"
printf '%s' "$GUARD_OUT" | grep -q 'theirs.ts' && ok "names the foreign file" || bad "names the foreign file" "absent"
printf '%s' "$GUARD_OUT" | grep -q 'session sess-BBB' && ok "attributes it to session B" \
  || bad "attributes it to session B" "$(printf '%s' "$GUARD_OUT" | grep theirs.ts)"
printf '%s' "$GUARD_OUT" | grep -q 'mine.ts' && bad "must not list my own files" "mine.ts listed" \
  || ok "does not list my own files"

echo
echo "=== 5. an unrecorded file is labelled differently from an attributed one ==="
echo stray >"$REPO/nobody.ts"
run_guard sess-AAAAAAAA "git -C $REPO add -A"
[ "$GUARD_VERDICT" = BLOCK ] && ok "unrecorded file still blocks" || bad "unrecorded file still blocks" "$GUARD_VERDICT"
printf '%s' "$GUARD_OUT" | grep -qE 'nobody\.ts +no record' && ok "labelled 'no record', not blamed on a session" \
  || bad "labelled 'no record'" "$(printf '%s' "$GUARD_OUT" | grep nobody)"

echo
echo "=== 5b. a COMMAND (not a hook) knows who it is, from the environment ==="
# whose-file.sh and ORCA's pre-flight shell out — they have no payload, only the environment, where
# Claude Code exports CLAUDE_CODE_SESSION_ID (NOT CLAUDE_SESSION_ID; that name is exported by
# nothing). Reading the wrong one resolved every CLI caller to an empty identity, under which no
# file is ever MINE, and whose-file.sh reported this session's own edits as another session's.
T=$(CLAUDE_CODE_SESSION_ID=sess-AAAAAAAA python3 "$DIR/ownership.py" triage "$REPO" 2>&1)
printf '%s' "$T" | grep -q '^MINE' && ok "CLI identity resolves from CLAUDE_CODE_SESSION_ID" \
  || bad "CLI identity resolves from CLAUDE_CODE_SESSION_ID" "no MINE section: $(printf '%s' "$T" | head -3 | tr '\n' ' ')"
printf '%s' "$T" | grep -q 'mine.ts' && ok "my own file lands under MINE" || bad "my own file lands under MINE" "absent"
T2=$(env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID python3 "$DIR/ownership.py" triage "$REPO" 2>&1)
printf '%s' "$T2" | grep -q '^MINE' && bad "no identity must not claim ownership" "claimed MINE with no session id" \
  || ok "with no identity, nothing is claimed as mine"

echo
echo "=== 5c. a relative repo argument resolves to the same answer as an absolute one ==="
# The ledger stores the absolute worktree root, so a lookup keyed on "." matched nothing and the tool
# answered NO RECORD for everything — a confident, complete, wrong answer rather than an error. Found
# by running `triage .` against a real repository and seeing a file this session had just committed
# reported as unrecorded.
ABS=$(CLAUDE_CODE_SESSION_ID=sess-AAAAAAAA python3 "$DIR/ownership.py" triage "$REPO" 2>&1 | grep -c '^MINE')
REL=$(cd "$REPO" && CLAUDE_CODE_SESSION_ID=sess-AAAAAAAA python3 "$DIR/ownership.py" triage . 2>&1 | grep -c '^MINE')
if [ "$ABS" = "$REL" ] && [ "$REL" = "1" ]; then ok "'.' and the absolute path agree"
else bad "'.' and the absolute path agree" "abs MINE=$ABS rel MINE=$REL"; fi

echo
echo "=== 6. the safe form is never harder than the unsafe one ==="
for c in "git -C $REPO add -- mine.ts" "git -C $REPO commit -m x" "git -C $REPO status --short" \
         "git -C $REPO diff" "git -C $REPO commit --amend --no-edit" "git -C $REPO log --oneline"; do
  run_guard sess-AAAAAAAA "$c"
  [ "$GUARD_VERDICT" = ALLOW ] && ok "allowed: ${c#git -C $REPO }" || bad "allowed: $c" "$GUARD_VERDICT"
done

echo
echo "=== 7. every blanket/destructive form is caught, however it is spelled ==="
for c in "git -C $REPO add -A" "git -C $REPO add ." "git -C $REPO add --all" "git -C $REPO add -u" \
         "git -C $REPO commit -am x" "git -C $REPO reset --hard" "git -C $REPO clean -fd" \
         "python3 wrap.py low a b \"\$(git -C $REPO add -A)\""; do
  run_guard sess-AAAAAAAA "$c"
  [ "$GUARD_VERDICT" = BLOCK ] && ok "blocked: ${c#git -C $REPO }" || bad "blocked: $c" "$GUARD_VERDICT"
done

echo
echo "=== 8. judge what the shell RUNS, in the repo it cd's into (2026-10-03, three sightings) ==="
# The guard took the repo from the hook's cwd unless git -C was used, so `cd <repo> && git add -A` was judged against
# wherever the session started: a false block when that repo had foreign work, a false ALLOW when it was clean and the
# cd target was not. It also matched the whole command text, so a note that only MENTIONED a blanket add was blocked.
CLEAN="$TMP/clean"
mkdir -p "$CLEAN"
git -C "$CLEAN" init -q
run_guard_from() { # cwd, session_id, command
  local cwd="$1" sid="$2" cmd="$3" rc=0
  GUARD_OUT=$(python3 -c "
import json,sys
json.dump({'session_id': sys.argv[2], 'hook_event_name': 'PreToolUse', 'tool_name': 'Bash',
           'cwd': sys.argv[3], 'tool_input': {'command': sys.argv[1]}}, sys.stdout)
" "$cmd" "$sid" "$cwd" | (cd "$cwd" && env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID bash "$GUARD") 2>&1) || rc=$?
  [ "$rc" -eq 2 ] && GUARD_VERDICT=BLOCK || GUARD_VERDICT=ALLOW
}
run_guard_from "$CLEAN" sess-AAAAAAAA "cd $REPO && git add -A"
[ "$GUARD_VERDICT" = BLOCK ] && ok "cd into a repo with foreign work, from a clean cwd: BLOCK" \
  || bad "cd into a repo with foreign work, from a clean cwd" "$GUARD_VERDICT (judged the cwd, not the cd target)"
run_guard_from "$REPO" sess-AAAAAAAA "cd $CLEAN && git add -A"
[ "$GUARD_VERDICT" = ALLOW ] && ok "cd into a clean repo, from a dirty cwd: ALLOW" \
  || bad "cd into a clean repo, from a dirty cwd" "$GUARD_VERDICT"
run_guard_from "$REPO" sess-AAAAAAAA "cat > note.md <<'EOF'
never run git add -A in a shared tree
EOF"
[ "$GUARD_VERDICT" = ALLOW ] && ok "a heredoc that only mentions it: ALLOW" || bad "a heredoc that only mentions it" "$GUARD_VERDICT"
run_guard_from "$REPO" sess-AAAAAAAA "echo 'git add -A is banned here'"
[ "$GUARD_VERDICT" = ALLOW ] && ok "a single-quoted mention: ALLOW" || bad "a single-quoted mention" "$GUARD_VERDICT"
run_guard_from "$REPO" sess-AAAAAAAA "bash <<'EOF'
git add -A
EOF"
[ "$GUARD_VERDICT" = BLOCK ] && ok "a shell heredoc that RUNS it: BLOCK" || bad "a shell heredoc that runs it" "$GUARD_VERDICT"

echo
echo "----------------------------------------------------------"
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
