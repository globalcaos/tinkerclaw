#!/usr/bin/env bash
# Proves scripts/self-update.sh never loses what a clone learned.
#
# WHAT IT IS FOR: the owner's rule (2026-11-21) that a clone's update must not delete anything the agent
# learned: its own commits (lessons, recipes, fixes), its uncommitted edits and its new files.
# HOW: a throwaway "published" repository and a clone that learned things, then the real self-update.sh
# against them. systemctl, ss, journalctl and pnpm are stubs on PATH, and HOME is a temp dir, so the
# test can never touch a real gateway, a real checkout or the real state dir.
# WHAT WOULD CHANGE IT: a change to what self-update.sh promises in its header (WHAT IT KEEPS).
#
# Usage: bash scripts/test-self-update-keeps-learning.sh     (exit 0 = every check passed)
# The temp dir is removed when everything passes and kept, with its path printed, when something fails.
set -uo pipefail

UPDATER="$(cd "$(dirname "$0")" && pwd)/self-update.sh"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/self-update-keeps-learning.XXXXXX") || exit 2
export HOME="$WORK/home" GIT_CONFIG_NOSYSTEM=1 SELF_UPDATE_MIN_FREE_GB=0
unset OPENCLAW_STATE_DIR SELF_UPDATE_TREE SELF_UPDATE_EXTRAS SELF_UPDATE_SAVE_DIR SELF_UPDATE_PROBE_MODEL
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL
mkdir -p "$HOME" "$WORK/bin"

# --- stubs: nothing below may reach a real service ---------------------------------------------------
printf '#!/bin/sh\necho "systemctl $*" >> "$HOME/systemctl.log"\ncase "$*" in *MainPID*) echo 4242 ;; esac\nexit 0\n' > "$WORK/bin/systemctl"
printf '#!/bin/sh\necho "LISTEN 0 0 127.0.0.1:18789 0.0.0.0:*"\n' > "$WORK/bin/ss"
printf '#!/bin/sh\necho "[gateway] ready"\n' > "$WORK/bin/journalctl"
# pnpm: "build" writes a runnable dist/index.js; with LEARN_DURING_BUILD set it also changes the live
# tree, as an agent writing a lesson while the update builds.
cat > "$WORK/bin/pnpm" <<'STUB'
#!/bin/sh
case "$*" in
  "build")
    mkdir -p dist && echo 'process.exit(0)' > dist/index.js
    [ -n "${LEARN_DURING_BUILD:-}" ] && echo "lesson written during the build" > "$LEARN_DURING_BUILD"
    ;;
  *tinker-ui*build*) mkdir -p tinker-ui/dist && echo '<html></html>' > tinker-ui/dist/index.html ;;
esac
exit 0
STUB
chmod +x "$WORK/bin/"*
export PATH="$WORK/bin:$PATH"

fails=0
ok() { echo "  ok    $1"; }
bad() { echo "  FAIL  $1"; fails=$((fails + 1)); }
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
up() { git -c user.name="Upstream Dev" -c user.email=upstream@example.test "$@"; }
me() { git -c user.name="Clone Agent" -c user.email=clone@example.test "$@"; }
has() { grep -qF -- "$2" "$1"; }
lacks() { ! grep -qF -- "$2" "$1" 2>/dev/null; }
state() { git -C "$1" rev-parse HEAD; git -C "$1" status --porcelain --untracked-files=all; find "$1" -path "$1/.git" -prune -o -type f -print0 | sort -z | xargs -0 sha1sum; }

# new_case <name>: a published repo (bare origin + a seed checkout that publishes) and a fresh clone.
new_case() {
  C="$WORK/$1"; mkdir -p "$C"
  git init -q -b develop "$C/seed"
  mkdir -p "$C/seed/extensions/reflection" "$C/seed/recipes"
  printf 'lesson 1: read the error first\nlesson 2: measure before you claim\nlesson 3: small steps\nlesson 4: write it down\nlesson 5: ask when unsure\n' > "$C/seed/extensions/reflection/lessons.md"
  printf 'shipped recipe\n' > "$C/seed/recipes/shipped.md"
  printf 'old file\n' > "$C/seed/obsolete.txt"
  printf 'v1\n' > "$C/seed/VERSION"
  printf 'node_modules/\n*.secret\n' > "$C/seed/.gitignore"
  up -C "$C/seed" add -A && up -C "$C/seed" commit -q -m "first release"
  git clone -q --bare "$C/seed" "$C/origin.git"
  git -C "$C/seed" remote add origin "$C/origin.git"
  git clone -q -b develop "$C/origin.git" "$C/clone"
  export SELF_UPDATE_TREE="$C/clone" SELF_UPDATE_SAVE_DIR="$C/saved" SELF_UPDATE_EXTRAS="$C/extras"
}
publish() { up -C "$C/seed" commit -q -am "$1" && git -C "$C/seed" push -q origin develop; }
run_update() { bash "$UPDATER" "$@" > "$C/run.log" 2>&1; RC=$?; }

# ======================================================================================================
echo "1. clone with own commits, uncommitted edits and new files; upstream moved without a clash"
new_case clean
# What the clone learned, committed: a lesson at the end of the file and a recipe of its own.
echo "lesson 6: learned here, on this machine" >> "$C/clone/extensions/reflection/lessons.md"
printf 'a recipe this clone wrote\n' > "$C/clone/recipes/made-here.md"
me -C "$C/clone" add -A && me -C "$C/clone" commit -q -m "learned: lesson 6 and a recipe"
# A commit the clone made that upstream has since published as the same patch.
printf 'v1\nchangelog line\n' > "$C/clone/VERSION"; me -C "$C/clone" commit -q -am "changelog line"
# Uncommitted: an edit, a staged new file, an untracked new file, a deletion, two ignored files.
echo "local note" >> "$C/clone/recipes/shipped.md"
echo "staged, never committed" > "$C/clone/staged-new.md"; git -C "$C/clone" add staged-new.md
mkdir -p "$C/clone/notes"; echo "draft lesson, not committed" > "$C/clone/notes/draft.md"
git -C "$C/clone" rm -q obsolete.txt
echo "token" > "$C/clone/api.secret"; mkdir -p "$C/clone/node_modules"; echo x > "$C/clone/node_modules/x"
echo "api.secret" > "$C/extras"
# Upstream: the same changelog patch, plus an edit far from the clone's lines.
printf 'v1\nchangelog line\n' > "$C/seed/VERSION"; publish "changelog line"
sed -i 's/^lesson 1: .*/lesson 1: read the whole error first/' "$C/seed/extensions/reflection/lessons.md"; publish "sharpen lesson 1"
BEFORE=$(state "$C/clone")
run_update --prepare-only
N="$C/clone-next"
check "exit 0" test "$RC" = 0
check "live tree untouched (HEAD, status, every file)" test "$BEFORE" = "$(state "$C/clone")"
check "upstream edit is in the new tree" has "$N/extensions/reflection/lessons.md" "lesson 1: read the whole error first"
check "own lesson commit is in the new tree" has "$N/extensions/reflection/lessons.md" "lesson 6: learned here"
check "own recipe is in the new tree, committed" git -C "$N" ls-files --error-unmatch recipes/made-here.md
check "own commit kept its author" test "$(git -C "$N" log -1 --format=%an -- recipes/made-here.md)" = "Clone Agent"
check "patch already published appears once, not twice" test "$(git -C "$N" log --format=%s | grep -c '^changelog line$')" = 1
check "uncommitted edit kept, still uncommitted" sh -c "grep -q 'local note' '$N/recipes/shipped.md' && ! git -C '$N' diff --quiet -- recipes/shipped.md"
check "untracked new file kept, still untracked" sh -c "test -f '$N/notes/draft.md' && ! git -C '$N' ls-files --error-unmatch notes/draft.md"
check "staged new file kept" test -f "$N/staged-new.md"
check "uncommitted deletion kept" test ! -e "$N/obsolete.txt"
check "ignored file listed in extras carried" test -f "$N/api.secret"
check "ignored file not listed stays in the live tree" test -f "$C/clone/node_modules/x"
check "new branch tracks the published origin" test "$(git -C "$N" rev-parse --abbrev-ref develop@{upstream})" = origin/develop
check "origin points at the published repo" test "$(git -C "$N" remote get-url origin)" = "$C/origin.git"
S=$(ls -d "$C/saved"/*/ 2>/dev/null | head -1)
check "state-dir copy written" test -s "$S/learned.bundle"
check "copy has the own commits as patches" grep -lq "lesson 6: learned here" "$S"/commits/*.patch
check "copy has the uncommitted work as a patch" has "$S/uncommitted.patch" "draft lesson, not committed"
check "copy README lists the own commit" has "$S/README.txt" "learned: lesson 6 and a recipe"
# The bundle alone restores everything into a fresh copy of the published repo.
git clone -q "$C/origin.git" "$C/restore" && git -C "$C/restore" fetch -q "$S/learned.bundle" 'refs/self-update/*:refs/self-update/*'
check "bundle restores the own commit" sh -c "git -C '$C/restore' show 'refs/self-update/$(basename "$S")-first/head:recipes/made-here.md' | grep -q 'a recipe this clone wrote'"
check "bundle restores the untracked file" sh -c "git -C '$C/restore' show 'refs/self-update/$(basename "$S")-first/uncommitted:notes/draft.md' | grep -q 'draft lesson'"

# ======================================================================================================
echo "2. own commit clashes with an upstream change to the same lesson"
new_case clash-commit
sed -i 's/^lesson 3: .*/lesson 3: small steps, one test each (learned here)/' "$C/clone/extensions/reflection/lessons.md"
me -C "$C/clone" commit -q -am "learned: sharpen lesson 3"
echo "uncommitted too" > "$C/clone/wip.md"
sed -i 's/^lesson 3: .*/lesson 3: small steps (upstream wording)/' "$C/seed/extensions/reflection/lessons.md"; publish "reword lesson 3"
BEFORE=$(state "$C/clone")
run_update --prepare-only
K=$(ls -d "$C/clone-next.conflict-"* 2>/dev/null | head -1)
S=$(ls -d "$C/saved"/*/ 2>/dev/null | head -1)
check "exit 7" test "$RC" = 7
check "live tree untouched" test "$BEFORE" = "$(state "$C/clone")"
check "no ready-looking new tree left behind" test ! -e "$C/clone-next"
check "half-merged tree kept with BOTH sides" sh -c "grep -q 'learned here' '$K/extensions/reflection/lessons.md' && grep -q 'upstream wording' '$K/extensions/reflection/lessons.md'"
check "CONFLICT.txt names the file" has "$S/CONFLICT.txt" "extensions/reflection/lessons.md"
check "output says nothing was discarded" has "$C/run.log" "Nothing was discarded"
git clone -q "$C/origin.git" "$C/restore" && git -C "$C/restore" fetch -q "$S/learned.bundle" 'refs/self-update/*:refs/self-update/*'
check "bundle holds the clashing commit" sh -c "git -C '$C/restore' show 'refs/self-update/$(basename "$S")-first/head:extensions/reflection/lessons.md' | grep -q 'learned here'"
check "bundle holds the uncommitted file" sh -c "git -C '$C/restore' show 'refs/self-update/$(basename "$S")-first/uncommitted:wip.md' | grep -q 'uncommitted too'"

# ======================================================================================================
echo "3. uncommitted edit clashes with an upstream change (no own commits)"
new_case clash-uncommitted
sed -i 's/^lesson 2: .*/lesson 2: measure twice (edited here, not committed)/' "$C/clone/extensions/reflection/lessons.md"
sed -i 's/^lesson 2: .*/lesson 2: measure, then claim (upstream)/' "$C/seed/extensions/reflection/lessons.md"; publish "reword lesson 2"
BEFORE=$(state "$C/clone")
run_update --prepare-only
S=$(ls -d "$C/saved"/*/ 2>/dev/null | head -1)
check "exit 7" test "$RC" = 7
check "live tree untouched" test "$BEFORE" = "$(state "$C/clone")"
check "uncommitted edit saved as a patch" has "$S/uncommitted.patch" "edited here, not committed"
check "CONFLICT.txt names the file" has "$S/CONFLICT.txt" "extensions/reflection/lessons.md"

# ======================================================================================================
echo "4. clone with nothing of its own takes the published branch"
new_case plain
echo v2 > "$C/seed/VERSION"; publish "v2"
run_update --prepare-only
check "exit 0" test "$RC" = 0
check "new tree is the published head" test "$(git -C "$C/clone-next" rev-parse HEAD)" = "$(git -C "$C/origin.git" rev-parse develop)"
check "no copy written when there is nothing to keep" test ! -e "$C/saved"

# ======================================================================================================
echo "5. live tree in the middle of a merge: refuse, change nothing"
new_case unfinished
git -C "$C/clone" rev-parse HEAD > "$C/clone/.git/MERGE_HEAD"
BEFORE=$(state "$C/clone")
run_update --prepare-only
check "exit 7" test "$RC" = 7
check "live tree untouched" test "$BEFORE" = "$(state "$C/clone")"
check "no new tree made" test ! -e "$C/clone-next"

# ======================================================================================================
echo "6. full run (stub build and gateway): swap carries everything, previous tree kept"
new_case swap
echo "lesson 6: learned here" >> "$C/clone/extensions/reflection/lessons.md"; me -C "$C/clone" commit -q -am "learned: lesson 6"
echo "draft" > "$C/clone/draft.md"
echo v2 > "$C/seed/VERSION"; publish "v2"
OLD_HEAD=$(git -C "$C/clone" rev-parse HEAD)
run_update --idle-min 0
P=$(ls -d "$C/clone-prev-"* 2>/dev/null | head -1)
check "exit 0 with SELF_UPDATE_OK" sh -c "test $RC = 0 && grep -q SELF_UPDATE_OK '$C/run.log'"
check "live tree now has the upstream change" grep -qx v2 "$C/clone/VERSION"
check "live tree now has the own commit" has "$C/clone/extensions/reflection/lessons.md" "lesson 6: learned here"
check "live tree now has the uncommitted file" test -f "$C/clone/draft.md"
check "previous tree kept, unchanged" sh -c "test '$(git -C "$P" rev-parse HEAD 2>/dev/null)' = '$OLD_HEAD' && test -f '$P/draft.md'"
check "the stub gateway was stopped and started" sh -c "grep -q 'stop openclaw-gateway' '$HOME/systemctl.log' && grep -q 'start openclaw-gateway' '$HOME/systemctl.log'"

# ======================================================================================================
echo "7. full run where the agent writes a lesson during the build: no swap, nothing lost"
new_case learns-during-build
echo "lesson 6: learned here" >> "$C/clone/extensions/reflection/lessons.md"; me -C "$C/clone" commit -q -am "learned: lesson 6"
echo v2 > "$C/seed/VERSION"; publish "v2"
: > "$HOME/systemctl.log"
LEARN_DURING_BUILD="$C/clone/late-lesson.md" run_update --idle-min 0
check "exit 8" test "$RC" = 8
check "live tree not moved, late lesson still in it" sh -c "test -f '$C/clone/late-lesson.md' && grep -q 'learned here' '$C/clone/extensions/reflection/lessons.md'"
check "no previous-tree swap happened" sh -c "! ls -d '$C/clone-prev-'* >/dev/null 2>&1"
check "old gateway started again" sh -c "tail -2 '$HOME/systemctl.log' | grep -q 'start openclaw-gateway'"

# ======================================================================================================
echo "8. sparse checkout: own work kept, new tree sparse the same way"
new_case sparse
git -C "$C/clone" sparse-checkout set --cone extensions
echo "lesson 6: learned here" >> "$C/clone/extensions/reflection/lessons.md"; me -C "$C/clone" commit -q -am "learned: lesson 6"
echo "draft" > "$C/clone/extensions/reflection/draft.md"
printf 'shipped recipe, v2\n' > "$C/seed/recipes/shipped.md"; publish "recipe v2"
BEFORE=$(state "$C/clone")
run_update --prepare-only
N="$C/clone-next"
check "exit 0" test "$RC" = 0
check "live tree untouched" test "$BEFORE" = "$(state "$C/clone")"
check "new tree is sparse too" sh -c "test \"\$(git -C '$N' config core.sparseCheckout)\" = true && test ! -e '$N/recipes'"
check "own commit and untracked file kept" sh -c "grep -q 'learned here' '$N/extensions/reflection/lessons.md' && test -f '$N/extensions/reflection/draft.md'"
check "upstream change outside the cone is in the history" sh -c "git -C '$N' show HEAD:recipes/shipped.md | grep -q v2"

# ======================================================================================================
if [ "$fails" = 0 ]; then
  echo "ALL CHECKS PASSED"
  chmod -R u+w "$WORK" && rm -rf -- "$WORK"
  exit 0
fi
echo "$fails CHECK(S) FAILED; files kept in $WORK"
exit 1
