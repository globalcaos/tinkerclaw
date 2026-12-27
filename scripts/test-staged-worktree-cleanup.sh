#!/usr/bin/env bash
# test-staged-worktree-cleanup.sh: proves that staged build worktrees no longer pile up in ~/src.
# FOR: the two leaks found on the Pi on 2026-12-24 (17 .tclaw-deploy-* worktrees, about 40 GB):
#   1. rebuild-and-restart.sh overwrote the staged-build marker and orphaned the older build;
#   2. deploy-worktree.sh --dry-run --keep-worktree left a stopped or failed build behind.
# HOW: throwaway repos under a temporary HOME, a stand-in pnpm that writes the files the gates
#      check. No real build, no gateway, nothing outside the temp folder is touched.
# RUN: bash scripts/test-staged-worktree-cleanup.sh   (exit 0 = all cases passed)
set -uo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/staged-cleanup-test.XXXXXX")"
trap 'rm -rf "$T"' EXIT
export HOME="$T/home" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME/src" "$T/bin"
REPO="$HOME/src/tinkerclaw"
PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   $*"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $*"; }

git init -q "$REPO" && git -C "$REPO" symbolic-ref HEAD refs/heads/develop   # old git has no init -b
mkdir -p "$REPO/src/canvas-host/a2ui" "$REPO/scripts"
echo a >"$REPO/src/canvas-host/a2ui/a2ui.bundle.js"
echo h >"$REPO/src/canvas-host/a2ui/.bundle.hash"
echo l >"$REPO/pnpm-lock.yaml"
echo r >"$REPO/README.md"
cp "$SRC/deploy-worktree.sh" "$SRC/rebuild-and-restart.sh" "$REPO/scripts/"
git -C "$REPO" add -A && git -C "$REPO" commit -qm base
printf 'dist/\ndist-runtime/\nnode_modules/\n' >"$REPO/.git/info/exclude"   # the real repo ignores these too

# ── part 1: rebuild-and-restart.sh drop_superseded_staged ───────────────────
say() { echo "[rebuild] $*"; }
# shellcheck disable=SC1090
source <(sed -n '/^drop_superseded_staged() {/,/^}/p' "$SRC/rebuild-and-restart.sh")
declare -F drop_superseded_staged >/dev/null || { echo "FAIL drop_superseded_staged not found"; exit 1; }

mkwt() { git -C "$REPO" worktree add -q --detach "$HOME/src/.tclaw-deploy-$1" develop; echo "$HOME/src/.tclaw-deploy-$1"; }
WT="$(mkwt new)"   # the build being staged now

case_drop() { # <label> <path> <expect: removed|kept> [reason substring]
  local out
  out="$(drop_superseded_staged "$2")"
  if [ "$3" = removed ]; then
    if [ ! -e "$2" ] && grep -q "removed the older staged build" <<<"$out"; then ok "$1"; else bad "$1: $out"; fi
  else
    if [ -e "$2" ] && grep -q "kept the older staged build.*${4:-}" <<<"$out"; then ok "$1 ($out)"; else bad "$1: $out"; fi
  fi
}

P="$(mkwt clean)"; echo rebuilt >"$P/src/canvas-host/a2ui/a2ui.bundle.js"; echo x >"$P/pnpm-lock.yaml"
mkdir -p "$P/dist" "$P/node_modules"
case_drop "replaced staged build with only build output changed is removed" "$P" removed

P="$(mkwt untracked)"; echo note >"$P/notes.txt"
case_drop "replaced staged build with an untracked file is kept" "$P" kept "changes outside build output"

P="$(mkwt edited)"; echo edit >>"$P/README.md"
case_drop "replaced staged build with a tracked edit is kept" "$P" kept "changes outside build output"

P="$(mkwt offbranch)"; echo c >"$P/README.md"; git -C "$P" commit -qam "not in develop"
case_drop "replaced staged build whose HEAD is not in develop is kept" "$P" kept "not in develop"

P="$(mkwt busy)"; (cd "$P" && exec sleep 30) & BUSY=$!; sleep 0.5
case_drop "replaced staged build used by a process is kept" "$P" kept "process is using it"
kill "$BUSY" 2>/dev/null; wait "$BUSY" 2>/dev/null

P="$HOME/src/.tclaw-deploy-plain"; mkdir -p "$P"
case_drop "folder that is not a registered worktree is kept" "$P" kept "not a registered git worktree"

P="$(git -C "$REPO" worktree add -q --detach "$HOME/src/other-wt" develop; echo "$HOME/src/other-wt")"
case_drop "worktree outside ~/src/.tclaw-deploy-* is kept" "$P" kept "not a ~/src/.tclaw-deploy"

out="$(drop_superseded_staged "$WT")"
if [ -d "$WT" ] && [ -z "$out" ]; then ok "the build being staged now is never touched"; else bad "same path: $out"; fi
out="$(drop_superseded_staged "$HOME/src/.tclaw-deploy-gone")"
if [ -z "$out" ]; then ok "a marker that names a missing folder is a no-op"; else bad "missing: $out"; fi
out="$(drop_superseded_staged "")"
if [ -z "$out" ]; then ok "no marker is a no-op"; else bad "empty: $out"; fi

# ── part 2: deploy-worktree.sh cleanup in keep mode ─────────────────────────
# Stand-in pnpm: install/build behave like a build (dist + rewritten bundle) unless FAKE_FAIL says no.
cat >"$T/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  -v) echo 9.0.0 ;;
  install) [ "${FAKE_FAIL:-}" = install ] && exit 1; exit 0 ;;
  build)
    [ -n "${FAKE_SLEEP:-}" ] && sleep "$FAKE_SLEEP"
    echo rebuilt >src/canvas-host/a2ui/a2ui.bundle.js
    [ "${FAKE_FAIL:-}" = build ] && exit 1
    [ "${FAKE_FAIL:-}" = gate ] && exit 0
    head="$(git rev-parse HEAD)"
    mkdir -p dist dist-runtime
    printf '{"head":"%s"}' "$head" >dist/.buildstamp
    : >dist/.runtime-postbuildstamp
    printf 'console.log("tinkerclaw %s")\n' "$head" >dist/index.js
    exit 0 ;;
esac
EOF
chmod +x "$T/bin/pnpm"
export PATH="$T/bin:$PATH"
unset JARVIS_SCRATCH
deploy() { bash "$REPO/scripts/deploy-worktree.sh" --dry-run "$@" 2>&1; }
deploy_wts() { git -C "$REPO" worktree list --porcelain | grep -c "^worktree $HOME/src/.tclaw-deploy-2" || true; }

before="$(deploy_wts)"
out="$(deploy --keep-worktree)"; rc=$?
kept="$(grep -oE 'keeping worktree at [^ ]+' <<<"$out" | awk '{print $4}')"
if [ "$rc" -eq 0 ] && [ -n "$kept" ] && [ -d "$kept" ]; then ok "passed keep-mode dry run hands its worktree off ($kept)"; else bad "keep success rc=$rc: $(tail -3 <<<"$out")"; fi
[ -n "$kept" ] && git -C "$REPO" worktree remove --force "$kept"
sleep 1  # the folder name carries a one-second stamp

for pair in install:11 build:12 gate:20; do
  f="${pair%%:*}" want="${pair##*:}"
  b="$(deploy_wts)"
  out="$(FAKE_FAIL=$f deploy --keep-worktree)"; rc=$?
  if [ "$rc" -eq "$want" ] && grep -q "worktree:  $HOME/src/.tclaw-deploy-" <<<"$out" && [ "$(deploy_wts)" = "$b" ]; then ok "keep-mode dry run that fails at $f (rc=$rc) removes its worktree"; else bad "keep fail $f rc=$rc: $(tail -3 <<<"$out")"; fi
  sleep 1
done

b="$(deploy_wts)"
FAKE_SLEEP=20 setsid bash "$REPO/scripts/deploy-worktree.sh" --dry-run --keep-worktree >"$T/term.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do grep -q "pnpm install:" "$T/term.log" && break; sleep 0.2; done
sleep 0.5
kill -TERM -- "-$pid" 2>/dev/null; wait "$pid" 2>/dev/null; rc=$?
if [ "$rc" -eq 143 ] && grep -q "pnpm install:" "$T/term.log" && [ "$(deploy_wts)" = "$b" ]; then ok "keep-mode dry run stopped by TERM (rc=$rc) removes its worktree"; else bad "TERM rc=$rc: $(tail -3 "$T/term.log")"; fi
sleep 1

b="$(deploy_wts)"
out="$(deploy)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$(deploy_wts)" = "$b" ]; then ok "plain dry run still removes its worktree"; else bad "plain dry rc=$rc: $(tail -3 <<<"$out")"; fi

[ "$(deploy_wts)" = "$before" ] && ok "no deploy worktree left behind by part 2" || bad "worktrees left: $(git -C "$REPO" worktree list)"


# ── part 3: rebuild-and-restart.sh drop_failed_build ────────────────────────
# shellcheck disable=SC1090
source <(sed -n '/^drop_failed_build() {/,/^}/p' "$SRC/rebuild-and-restart.sh")
declare -F drop_failed_build >/dev/null || { echo "FAIL drop_failed_build not found"; exit 1; }
BUILD_LOG="$T/build.log"
OLD="$(mkwt before-run)"
PRE_BUILD_WTS="$(ls -d "$HOME"/src/.tclaw-deploy-* 2>/dev/null)"
case_fail() { # <label> <arg or ""> <log path or ""> <expect: removed|kept|noop> <path> [reason]
  local out
  if [ -n "$3" ]; then echo "[deploy] 2026-12-24 17:00:00 worktree:  $3" >"$BUILD_LOG"; else : >"$BUILD_LOG"; fi
  out="$(drop_failed_build "$2")"
  case "$4" in
    removed) if [ ! -e "$5" ] && grep -q "removed the failed build folder" <<<"$out"; then ok "$1"; else bad "$1: $out"; fi ;;
    kept) if [ -e "$5" ] && grep -q "kept the failed build folder.*${6:-}" <<<"$out"; then ok "$1 ($out)"; else bad "$1: $out"; fi ;;
    noop) if [ -z "$out" ]; then ok "$1"; else bad "$1: $out"; fi ;;
  esac
}
P="$(mkwt this-run-a)"; case_fail "failed build folder named in this run's log is removed" "" "$P" removed "$P"
P="$(mkwt this-run-b)"; case_fail "failed UI build folder passed by path is removed" "$P" "" removed "$P"
case_fail "folder that existed before this run is kept" "" "$OLD" kept "$OLD" "existed before this run"
case_fail "same, when passed by path" "$OLD" "" kept "$OLD" "existed before this run"
mkdir -p "$REPO/dist.bak-20261224-133053"
case_fail "rollback copy is never removed" "$REPO/dist.bak-20261224-133053" "" kept "$REPO/dist.bak-20261224-133053" "not a ~/src/.tclaw-deploy"
P="$HOME/src/.tclaw-deploy-plain2"; mkdir -p "$P"
case_fail "unregistered folder is kept" "$P" "" kept "$P" "not a registered git worktree"
case_fail "no folder in the log is a no-op" "" "" noop ""
case_fail "folder already gone is a no-op" "" "$HOME/src/.tclaw-deploy-gone2" noop ""

# End to end: the real rebuild-and-restart.sh, stopped by a failing build before any restart.
# A stand-in restart skill file keeps it off the classic-deploy path (which stops a gateway).
: >"$T/freeze_thaw.py"
rb() { TINKER_FREEZE_THAW_SCRIPT="$T/freeze_thaw.py" TC_MINION_BUILD=0 TC_BUILD_HOST=none \
  XDG_STATE_HOME="$T/state" bash "$REPO/scripts/rebuild-and-restart.sh" 2>&1; }
cp "$SRC/rebuild-and-restart.sh" "$REPO/scripts/"
sleep 1; b="$(deploy_wts)"
out="$(rb)"; rc=$?   # the stand-in pnpm passes, the repo has no tinker-ui: the UI build fails
if [ "$rc" -eq 4 ] && grep -q "removed the failed build folder" <<<"$out" && [ "$(deploy_wts)" = "$b" ]; then
  ok "rebuild whose UI build fails (rc=4) removes its build folder"
else bad "rebuild UI fail rc=$rc: $(tail -4 <<<"$out")"; fi
sleep 1; b="$(deploy_wts)"
out="$(FAKE_FAIL=build rb)"; rc=$?
if [ "$rc" -eq 12 ] && [ "$(deploy_wts)" = "$b" ]; then ok "rebuild whose deploy build fails (rc=12) leaves no folder"; else bad "rebuild build fail rc=$rc: $(tail -4 <<<"$out")"; fi
[ -d "$OLD" ] && [ -d "$REPO/dist.bak-20261224-133053" ] && ok "older folder and rollback copy still there after part 3" || bad "part 3 touched an older folder"

echo "passed $PASS, failed $FAIL"
[ "$FAIL" -eq 0 ]
