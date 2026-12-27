#!/bin/bash
# Regression tests for export.sh's destination vetting and for the capabilities removed in 1.9.1.
#
# These cover the two shell-side findings from the 1.9.0 scan:
#   - the destination check validated the LITERAL path, so a symlinked component bypassed the
#     outside-home / synced-folder / git-repo protections;
#   - --allow-unsafe-dest let a caller turn those protections off entirely.
# And one from the 1.9.3 scan (fixed 1.9.4): the Git probe stopped at the canonical home, so a
# repository rooted AT home (~/.git, as a directory or as a worktree's .git file) or ABOVE it was
# never seen and every path under that home passed. Those cases each get their own throwaway home.
# And one from the 1.9.4 scan (fixed 1.9.5): a '..' in the not-yet-existing part of a destination
# was re-attached as text and never resolved, so a path climbing out of home passed.
#
# Everything runs inside a throwaway HOME under $TMPDIR. Nothing here touches your real home
# directory, your real exports, or the network. export.sh does not fetch anything at all.
#
# Run:  ./scripts/dest-safety-selftest.sh

set -u

HERE=$(cd -- "$(dirname -- "$0")" && pwd)
EXPORT_SH="$HERE/export.sh"

FAKE_HOME=$(mktemp -d) || exit 1
cleanup() { chmod -R u+w "$FAKE_HOME" 2>/dev/null; rm -rf -- "$FAKE_HOME"; }
trap cleanup EXIT
# Canonicalize: on macOS $TMPDIR is itself under a symlinked /var, which would otherwise make
# every test look like the bug it is testing for.
FAKE_HOME=$(cd "$FAKE_HOME" && pwd -P)

# The Git probe walks up to / (1.9.4), so a stray .git above the temp directory (an empty /tmp/.git
# has been seen) would refuse every destination here, and cases would fail for a reason not theirs.
_up=$(dirname -- "$FAKE_HOME")
while :; do
  if [ -e "${_up%/}/.git" ]; then
    echo "✗ cannot run: ${_up%/}/.git sits above the temp directory, so every destination under it" >&2
    echo "  is inside a git repository. Set TMPDIR to a directory outside any git repository." >&2
    exit 2
  fi
  [ "$_up" = "/" ] && break
  _up=$(dirname -- "$_up")
done

PASS=0
FAIL=0

# CHECK_HOME switches HOME for the cases that need a home of their own; empty means FAKE_HOME.
CHECK_HOME=""
run_check() { HOME="${CHECK_HOME:-$FAKE_HOME}" "$EXPORT_SH" --check-dest "$1" 2>&1; }

# expect_reject NAME PATH SUBSTRING
expect_reject() {
  _name="$1"; _path="$2"; _needle="$3"
  _out=$(run_check "$_path"); _rc=$?
  if [ "$_rc" -eq 0 ]; then
    echo "✗ FAIL: $_name — ACCEPTED a destination that must be refused"
    echo "        $_out" | head -3
    FAIL=$((FAIL + 1)); return
  fi
  case "$_out" in
    *"$_needle"*) echo "✓ PASS: $_name"; PASS=$((PASS + 1)) ;;
    *)
      echo "✗ FAIL: $_name — refused, but not for the expected reason (wanted '$_needle')"
      echo "        $_out" | head -3
      FAIL=$((FAIL + 1)) ;;
  esac
}

expect_accept() {
  _name="$1"; _path="$2"
  _out=$(run_check "$_path"); _rc=$?
  if [ "$_rc" -eq 0 ]; then
    echo "✓ PASS: $_name"; PASS=$((PASS + 1))
  else
    echo "✗ FAIL: $_name — refused a destination that should be fine"
    echo "        $_out" | head -3
    FAIL=$((FAIL + 1))
  fi
}

# expect_flag_rejected NAME ARGS...
expect_flag_rejected() {
  _name="$1"; shift
  _out=$(HOME="$FAKE_HOME" "$EXPORT_SH" "$@" 2>&1); _rc=$?
  if [ "$_rc" -ne 0 ]; then
    echo "✓ PASS: $_name"; PASS=$((PASS + 1))
  else
    echo "✗ FAIL: $_name — exited 0, so the flag was accepted"
    echo "        $_out" | head -3
    FAIL=$((FAIL + 1))
  fi
}

echo "Destination-safety regression tests (fake HOME: $FAKE_HOME)"
echo ""

# ---------------------------------------------------------------- baseline
mkdir -p "$FAKE_HOME/.local/share/chatgpt-export"
expect_accept "a plain private directory is accepted" \
  "$FAKE_HOME/.local/share/chatgpt-export/2026-01-01"

expect_accept "a not-yet-existing directory under home is accepted" \
  "$FAKE_HOME/.local/share/chatgpt-export/does/not/exist/yet"

# ---------------------------------------------------------------- literal rejections
expect_reject "a relative path is refused" \
  "relative/path" "absolute path"

expect_reject "a literal path outside home is refused" \
  "/tmp/chatgpt-export-literal" "outside your home directory"

mkdir -p "$FAKE_HOME/Dropbox/exports"
expect_reject "a literal synced folder is refused" \
  "$FAKE_HOME/Dropbox/exports" "synced folder"

mkdir -p "$FAKE_HOME/code/project/.git"
expect_reject "a literal git repository is refused" \
  "$FAKE_HOME/code/project/exports" "git repository"

# ---------------------------------------------------------------- '.' and '..' components (1.9.5)
# The 1.9.4 scan: canonicalize_dest resolved the part that exists and re-attached the rest as text,
# so a '..' in the not-yet-existing rest was never resolved. The first path below passed every
# check while it means a folder two levels above this home. Any '.' or '..' component is refused.
expect_reject "a '..' in the not-yet-existing tail that climbs out of home is refused" \
  "$FAKE_HOME/nope/../../../outside/x" "'.' or '..' component"
expect_reject "a '.' component is refused" \
  "$FAKE_HOME/./.local/share/chatgpt-export/2026-01-01" "'.' or '..' component"
expect_reject "a trailing '/..' is refused" \
  "$FAKE_HOME/.local/share/chatgpt-export/.." "'.' or '..' component"
expect_accept "names that only contain dots (.local, v1..2) are still accepted" \
  "$FAKE_HOME/.local/share/chatgpt-export/v1..2"

# ---------------------------------------------------------------- THE 1.9.0 BUG
# Each of these has a literal path that passes every 1.9.0 check — inside $HOME, no sync marker
# in the string, no .git along the spelled-out path — while resolving somewhere unacceptable.

OUTSIDE=$(mktemp -d) || exit 1
trap 'chmod -R u+w "$FAKE_HOME" 2>/dev/null; rm -rf -- "$FAKE_HOME" "$OUTSIDE"' EXIT
OUTSIDE=$(cd "$OUTSIDE" && pwd -P)
ln -s "$OUTSIDE" "$FAKE_HOME/escape"
expect_reject "a symlink under home pointing OUTSIDE home is refused" \
  "$FAKE_HOME/escape/exports" "outside your home directory"

ln -s "$FAKE_HOME/Dropbox" "$FAKE_HOME/notsynced"
expect_reject "a symlink whose name hides a synced target is refused" \
  "$FAKE_HOME/notsynced/exports" "synced folder"

ln -s "$FAKE_HOME/code/project" "$FAKE_HOME/plain"
expect_reject "a symlink into a git repository is refused" \
  "$FAKE_HOME/plain/exports" "git repository"

# The symlink deeper in the path, with a non-existent tail beyond it — the ordinary shape, since
# the dated export directory has not been created yet.
mkdir -p "$FAKE_HOME/a"
ln -s "$OUTSIDE" "$FAKE_HOME/a/link"
expect_reject "a symlinked ANCESTOR with a not-yet-created tail is refused" \
  "$FAKE_HOME/a/link/2026-01-01/conversations" "outside your home directory"

# A link whose target does not exist yet (fixed 1.9.5). test -e follows it, so the walk took it for
# a missing folder and approved the path as if the link were a plain folder in home.
ln -s "$OUTSIDE/notyet" "$FAKE_HOME/dangling"
expect_reject "a dangling symlink pointing outside home is refused" \
  "$FAKE_HOME/dangling/exports" "Not an acceptable export destination"

# Home itself, reached through a link, must not be writable as an export root.
ln -s "$FAKE_HOME" "$FAKE_HOME/selfhome"
expect_reject "a symlink resolving to home itself is refused" \
  "$FAKE_HOME/selfhome" "home directory"

# ---------------------------------------------------------------- a repository at home or above it
# Fixed 1.9.4. The Git probe stopped at the canonical home, so ~/.git (a dotfiles repo) or a
# repository rooted above home was never seen. Each case has its own home under SCRATCH (which has
# no .git of its own); the main FAKE_HOME has no .git at its root, which the cases above rely on.
SCRATCH=$(mktemp -d) || exit 1
trap 'chmod -R u+w "$FAKE_HOME" 2>/dev/null; rm -rf -- "$FAKE_HOME" "$OUTSIDE" "$SCRATCH"' EXIT
SCRATCH=$(cd "$SCRATCH" && pwd -P)

mkdir -p "$SCRATCH/githome/.git"
CHECK_HOME="$SCRATCH/githome"
expect_reject "a git repository rooted AT home (.git directory) is refused" \
  "$SCRATCH/githome/.local/share/chatgpt-export/2026-01-01" \
  "git repository rooted at your home directory"
# "Pick another folder in your home" would send the user round in circles here.
expect_reject "that refusal says no folder under the home can pass" \
  "$SCRATCH/githome/exports" "No folder under your home can pass"

mkdir -p "$SCRATCH/gitfilehome"
printf 'gitdir: /somewhere\n' > "$SCRATCH/gitfilehome/.git"
CHECK_HOME="$SCRATCH/gitfilehome"
expect_reject "a git repository rooted AT home (.git file, as in a worktree) is refused" \
  "$SCRATCH/gitfilehome/exports" "git repository rooted at your home directory"

mkdir -p "$SCRATCH/above/.git" "$SCRATCH/above/home/me"
CHECK_HOME="$SCRATCH/above/home/me"
expect_reject "a git repository rooted ABOVE home is refused" \
  "$SCRATCH/above/home/me/exports" "git repository rooted above your home directory"

# A relative HOME (fixed 1.9.5). realpath read it against the current folder, so with HOME=rel the
# folder rel under the current one counted as home and a destination in it was approved.
mkdir -p "$SCRATCH/relcwd/rel"
cd "$SCRATCH/relcwd" || exit 1
CHECK_HOME="rel"
expect_reject "a relative HOME is refused" \
  "$SCRATCH/relcwd/rel/exports" "\$HOME is not an absolute path"
cd - >/dev/null || exit 1
CHECK_HOME=""

# ---------------------------------------------------------------- removed capabilities
expect_flag_rejected "--allow-unsafe-dest is rejected" \
  --check-dest "$FAKE_HOME/Dropbox/exports" --allow-unsafe-dest
expect_flag_rejected "--token-mode is rejected" --token-mode
expect_flag_rejected "--full is rejected" --full
expect_flag_rejected "--redact is rejected" --redact

# The override must not exist anywhere in the shipped script, not even as a dead branch.
if grep -q "allow-unsafe-dest" "$EXPORT_SH" && \
   ! grep -q "was removed in 1.9.1" "$EXPORT_SH"; then
  echo "✗ FAIL: --allow-unsafe-dest still has a live implementation"
  FAIL=$((FAIL + 1))
else
  echo "✓ PASS: --allow-unsafe-dest has no live implementation"
  PASS=$((PASS + 1))
fi

# No credential handling may remain in the shell path. Comment lines are excluded on purpose:
# the header explains that CHATGPT_ACCESS_TOKEN is no longer consulted, and saying so is the
# point. What must not exist is a line of CODE that reads, prompts for or sends a token.
if grep -qE '^[^#]*(CHATGPT_ACCESS_TOKEN|read -rs|Authorization: Bearer)' "$EXPORT_SH"; then
  echo "✗ FAIL: export.sh still contains bearer-token handling"
  FAIL=$((FAIL + 1))
else
  echo "✓ PASS: export.sh contains no bearer-token handling"
  PASS=$((PASS + 1))
fi

# And it must make no network calls at all.
if grep -qE '^[^#]*\b(curl|wget)\b' "$EXPORT_SH"; then
  echo "✗ FAIL: export.sh still makes network calls"
  FAIL=$((FAIL + 1))
else
  echo "✓ PASS: export.sh makes no network calls"
  PASS=$((PASS + 1))
fi

# Bundle-wide: no script in this package may touch a bearer token, in code, on any path.
BUNDLE_HITS=$(grep -nE '^[^#/*]*(Authorization|Bearer|accessToken|CHATGPT_ACCESS_TOKEN)' \
  "$HERE/export.sh" "$HERE/export-conversations.ts" "$HERE/bookmarklet.js" 2>/dev/null)
if [ -n "$BUNDLE_HITS" ]; then
  echo "✗ FAIL: a script in this package still handles a bearer token"
  echo "$BUNDLE_HITS" | head -5
  FAIL=$((FAIL + 1))
else
  echo "✓ PASS: no script in this package handles a bearer token"
  PASS=$((PASS + 1))
fi

echo ""
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
