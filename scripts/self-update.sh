#!/usr/bin/env bash
# Self-update from the published repository: the ONLY way a deployed machine receives code.
#
# WHAT IT IS FOR: a machine that runs TinkerClaw from a git checkout (a company agent, a clone) updates
# itself from what is PUBLISHED, never from files copied onto it by hand. Owner's rule (2026-10-06):
# "nothing goes to the agent directly ... sanitize, publish in github, then git pull from the server."
# HOW IT WAS DERIVED: the per-machine update and swap scripts that had been written straight onto one
# deployment (fresh clone beside the live tree, private extras carried over, build, wait for idle,
# swap with health check and automatic rollback), made generic and committed.
# WHAT WOULD CHANGE IT: a packaged release channel (then this becomes "install version X").
#
# WHAT IT KEEPS (owner's rule, 2026-11-21: an update must never delete anything the agent learned).
# A clone writes its own lessons, recipes and fixes into this checkout, as commits or as plain edits.
# Until this rule the new tree was a bare copy of the published branch, so all of that was left behind.
# Now:
#   1. Before anything else the live tree is snapshotted without being touched: its own commits, and
#      every changed, new or deleted file git does not ignore (a throwaway index, refs under
#      refs/self-update/). A copy goes to the state dir, $OPENCLAW_STATE_DIR/self-update/learned/<time>/
#      (git bundle, commits as patches, uncommitted work as one patch, README). No update writes there.
#   2. The new tree starts from the published branch, replays this machine's own commits on top
#      (git rebase: a commit that was published meanwhile is dropped as a duplicate), then its
#      uncommitted work, which stays uncommitted.
#   3. If either clashes with the published code it STOPS (exit 7): the live tree and the gateway are
#      not touched, the half-merged tree is kept as <tree>-next.conflict-<time> with both sides in
#      conflict markers, and CONFLICT.txt in the state-dir copy names the files.
#   4. At the swap, with the gateway stopped, the live tree is checked again. If the agent changed it
#      during the build, there is no swap: the old gateway starts again and the script exits 8. Run it again.
# Files git ignores are not in the snapshot. List the private ones in SELF_UPDATE_EXTRAS to carry them;
# the rest stay in the previous tree, which is kept, never deleted. Content that should never meet a merge
# belongs in the state dir from the start: recipes in ~/.openclaw/recipes win over the shipped copies.
#
# Usage (on the machine, from its live checkout):
#   bash scripts/self-update.sh [--branch develop] [--idle-min 3] [--max-wait-min 45] [--build-only] [--prepare-only]
#   --prepare-only  stop once the new tree holds the published branch plus this machine's own work
#                   (no install, no build, no swap): shows what an update would keep, or where it clashes
# Env:
#   SELF_UPDATE_TREE        live checkout (default: this repo's root)
#   SELF_UPDATE_EXTRAS      file listing private, never-published paths that git IGNORES, to carry into the
#                           new tree, one path relative to the repo root per line
#                           (default ~/.openclaw/self-update.extras). Paths git sees are kept by step 2.
#   SELF_UPDATE_SAVE_DIR    where the copy of this machine's own work goes
#                           (default $OPENCLAW_STATE_DIR/self-update/learned, state dir default ~/.openclaw)
#   SELF_UPDATE_PROBE_MODEL optional model id for a reply probe after the swap (no probe when empty)
#   SELF_UPDATE_UNIT        gateway systemd user unit (default openclaw-gateway)
#   SELF_UPDATE_MIN_FREE_GB free space required beside the live tree before anything starts (default 15:
#                           a full tree with dependencies and builds; 2026-10-06 a run with less filled
#                           the disk mid-install, at 11 GB, before the swap)
# Exit: 0 updated (or ready, with --build-only / --prepare-only) · 2 setup · 3 build or swap failed ·
#       4 agent still in use · 5 rolled back · 6 disk · 7 own work clashes, nothing touched ·
#       8 the live tree changed during the build, old code running again
# Progress: one line per step on stdout; ~/.self-update.progress holds "<step> <total>".
set -uo pipefail

BRANCH=develop; IDLE_MIN=3; MAX_WAIT_MIN=45; BUILD_ONLY=0; PREPARE_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) BRANCH="$2"; shift 2 ;;
    --idle-min) IDLE_MIN="$2"; shift 2 ;;
    --max-wait-min) MAX_WAIT_MIN="$2"; shift 2 ;;
    --build-only) BUILD_ONLY=1; shift ;;
    --prepare-only) PREPARE_ONLY=1; shift ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac
done

# Node from PATH, else the newest nvm install (systemd and ssh shells often lack nvm's PATH).
if ! command -v node >/dev/null 2>&1; then
  NVM_NODE=$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)
  [ -n "$NVM_NODE" ] && export PATH="$NVM_NODE:$PATH"
fi
export PATH="$HOME/.local/bin:$PATH"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [ "$PREPARE_ONLY" = 0 ]; then
  command -v node >/dev/null || { echo "node not found"; exit 2; }
  command -v pnpm >/dev/null || { echo "pnpm not found"; exit 2; }
fi

HERE="$(cd "$(dirname "$0")/.." && pwd)"
TREE="${SELF_UPDATE_TREE:-$HERE}"
STAMP=$(date +%Y%m%d%H%M%S)
NEXT="$TREE-next"
PREV="$TREE-prev-$STAMP"
EXTRAS="${SELF_UPDATE_EXTRAS:-$HOME/.openclaw/self-update.extras}"
SAVE="${SELF_UPDATE_SAVE_DIR:-${OPENCLAW_STATE_DIR:-$HOME/.openclaw}/self-update/learned}/$STAMP"
UNIT="${SELF_UPDATE_UNIT:-openclaw-gateway}"
PROGRESS="$HOME/.self-update.progress"
TOTAL=8
step() { echo "$1 $TOTAL" > "$PROGRESS"; echo "[self-update $(date +%T)] $2"; }

NEED_GB="${SELF_UPDATE_MIN_FREE_GB:-15}"
FREE_GB=$(df -P "$(dirname "$TREE")" | awk 'NR==2{print int($4/1048576)}')
if [ "$FREE_GB" -lt "$NEED_GB" ]; then
  echo "only ${FREE_GB} GB free beside $TREE; an update needs about ${NEED_GB} GB (a whole tree with its"
  echo "dependencies). Free space or grow the disk, then run this again. Nothing was changed."
  exit 6
fi

GITDIR=$(git -C "$TREE" rev-parse --absolute-git-dir) || { echo "$TREE is not a git checkout"; exit 2; }
for op in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
  if [ -e "$GITDIR/$op" ]; then
    echo "$TREE is in the middle of a git operation ($op). Finish or abort it, then run this again."
    echo "Nothing was changed."
    exit 7
  fi
done
# Commits made here (the snapshot, the replay) need a name; keep the machine's own when it has one.
if ! git -C "$TREE" config user.email >/dev/null 2>&1; then
  export GIT_AUTHOR_NAME=self-update GIT_AUTHOR_EMAIL=self-update@localhost
  export GIT_COMMITTER_NAME=self-update GIT_COMMITTER_EMAIL=self-update@localhost
fi

# snapshot <label>: record the live tree's HEAD and its uncommitted work (tracked edits, deletions and new
# files git does not ignore) under refs/self-update/<STAMP>-<label>/, through a throwaway copy of the
# index: the live tree's files and index are not touched. Sets SNAP_HEAD, SNAP_TREE, SNAP_WIP (empty
# when there is no uncommitted work).
snapshot() {
  local tmpd idx rc
  SNAP_HEAD=$(git -C "$TREE" rev-parse --verify -q HEAD) || { echo "  $TREE has no commit"; return 1; }
  tmpd=$(mktemp -d) || return 1
  idx="$tmpd/index"
  [ -f "$GITDIR/index" ] && cp "$GITDIR/index" "$idx"
  GIT_INDEX_FILE="$idx" git -C "$TREE" add -A >/dev/null && SNAP_TREE=$(GIT_INDEX_FILE="$idx" git -C "$TREE" write-tree)
  rc=$?
  rm -f "$idx"; rmdir "$tmpd"
  [ "$rc" = 0 ] || { echo "  could not read the uncommitted work in $TREE"; return 1; }
  SNAP_WIP=""
  if [ "$SNAP_TREE" != "$(git -C "$TREE" rev-parse "$SNAP_HEAD^{tree}")" ]; then
    SNAP_WIP=$(git -C "$TREE" commit-tree -p "$SNAP_HEAD" -m "self-update $STAMP: uncommitted work" "$SNAP_TREE") || return 1
    git -C "$TREE" update-ref "refs/self-update/$STAMP-$1/uncommitted" "$SNAP_WIP" || return 1
  fi
  git -C "$TREE" update-ref "refs/self-update/$STAMP-$1/head" "$SNAP_HEAD"
}

# save_copy: write this machine's own work to $SAVE before anything can go wrong. Run inside $NEXT.
save_copy() {
  local refs=()
  mkdir -p "$SAVE" || return 1
  [ "$AHEAD" -gt 0 ] && refs+=("refs/self-update/$STAMP-first/head")
  [ -n "$FIRST_WIP" ] && refs+=("refs/self-update/$STAMP-first/uncommitted")
  git bundle create -q "$SAVE/learned.bundle" "${refs[@]}" "^$BASE" || return 1
  git bundle verify -q "$SAVE/learned.bundle" >/dev/null 2>&1 || return 1
  if [ "$AHEAD" -gt 0 ]; then git format-patch -q -o "$SAVE/commits" "$BASE..$FIRST_HEAD" >/dev/null || return 1; fi
  if [ -n "$FIRST_WIP" ]; then git diff --binary "$FIRST_HEAD" "$FIRST_WIP" > "$SAVE/uncommitted.patch" || return 1; fi
  cat > "$SAVE/README.txt" <<EOF
What this machine had of its own when self-update ran ($STAMP). Kept here so no update can lose it.

Live tree:  $TREE
Its HEAD:   $FIRST_HEAD
Published:  origin/$BRANCH at $BASE

Own commits, not in the published branch (newest first):
$(git log --format='  %h %an %ad %s' --date=short "$BASE..$FIRST_HEAD")

Uncommitted files (A new, M changed, D deleted):
$([ -n "$FIRST_WIP" ] && git diff --name-status "$FIRST_HEAD" "$FIRST_WIP" | sed 's/^/  /')

Files here:
  learned.bundle     all of it, as git objects. Restore into any checkout of this repository:
                       git fetch $SAVE/learned.bundle 'refs/self-update/*:refs/self-update/*'
  commits/*.patch    the own commits, readable; git am applies them
  uncommitted.patch  the uncommitted work as one patch; git apply --3way applies it
EOF
}

# stop_conflict <what>: own work clashes with the published code. Keep everything, touch nothing, exit 7.
stop_conflict() {
  local files kept="$NEXT.conflict-$STAMP"
  files=$(git diff --name-only --diff-filter=U 2>/dev/null)
  {
    echo "STOPPED $(date '+%F %T'): $1 clashes with the published $BRANCH."
    echo "Nothing was discarded. The live tree and the gateway were not touched; the old code keeps running."
    echo "Files in conflict:"
    echo "${files:-  (see replay.log)}" | sed 's/^/  /'
    echo "The half-merged tree, with both sides in conflict markers: $kept"
    echo "To finish: in $TREE commit the uncommitted work, git pull --rebase origin $BRANCH, fix those files,"
    echo "then run self-update again. A copy of all this machine's own work is in $SAVE."
  } > "$SAVE/CONFLICT.txt"
  cd "$(dirname "$NEXT")" && mv "$NEXT" "$kept"
  echo "conflict $TOTAL" > "$PROGRESS"
  sed 's/^/  /' "$SAVE/CONFLICT.txt"
  exit 7
}

step 1 "snapshot this machine's own work, then a fresh clone of the published $BRANCH beside the live tree"
snapshot first || { echo "  nothing was changed"; exit 2; }
FIRST_HEAD=$SNAP_HEAD; FIRST_TREE=$SNAP_TREE; FIRST_WIP=$SNAP_WIP
ORIGIN=$(git -C "$TREE" remote get-url origin) || { echo "no origin in $TREE"; exit 2; }
[ -e "$NEXT" ] && mv "$NEXT" "$NEXT.stale-$STAMP"
git clone -q --no-checkout "$TREE" "$NEXT" || exit 2
cd "$NEXT" || exit 2
git remote set-url origin "$ORIGIN" && git fetch -q origin "$BRANCH" || exit 2
git fetch -q "$TREE" "+refs/self-update/$STAMP-first/*:refs/self-update/$STAMP-first/*" || exit 2
BASE=$(git rev-parse --verify "origin/$BRANCH") || exit 2
if [ -f "$GITDIR/info/sparse-checkout" ] && [ "$(git -C "$TREE" config core.sparseCheckout)" = true ]; then
  git config core.sparseCheckout true
  git config core.sparseCheckoutCone "$(git -C "$TREE" config core.sparseCheckoutCone || echo false)"
  cp "$GITDIR/info/sparse-checkout" .git/info/sparse-checkout
fi
git checkout -q -B "$BRANCH" "$BASE" || exit 2
echo "  published: $(git log -1 --format='%h %s' | cut -c1-90)"

step 2 "keep this machine's own commits and uncommitted work on top of it"
AHEAD=$(git rev-list --count "$BASE..$FIRST_HEAD")
if [ "$AHEAD" = 0 ] && [ -z "$FIRST_WIP" ]; then
  echo "  nothing of its own: no local commits, no uncommitted files"
else
  save_copy || { echo "  could not save a copy of this machine's own work to $SAVE; nothing was changed"; exit 2; }
  echo "  $AHEAD own commit(s), uncommitted work: $([ -n "$FIRST_WIP" ] && echo yes || echo no); a copy is in $SAVE"
  if [ "$AHEAD" -gt 0 ]; then
    git checkout -q -B "$BRANCH" "$FIRST_HEAD" || exit 2
    git rebase -q "$BASE" >> "$SAVE/replay.log" 2>&1 || stop_conflict "this machine's own commits"
  fi
  if [ -n "$FIRST_WIP" ]; then
    git cherry-pick --no-commit "$FIRST_WIP" >> "$SAVE/replay.log" 2>&1 || stop_conflict "this machine's uncommitted work"
    git reset -q
  fi
  echo "  now at $(git log -1 --format='%h %s' | cut -c1-90)"
fi
git branch -q --set-upstream-to="origin/$BRANCH" "$BRANCH"

step 3 "carry this machine's private extras (paths git ignores)"
if [ -f "$EXTRAS" ]; then
  while IFS= read -r rel; do
    rel="${rel%%#*}"; rel="$(echo "$rel" | xargs)"
    [ -z "$rel" ] && continue
    case "$rel" in /*|*..*) echo "  skipped unsafe path: $rel"; continue ;; esac
    [ -e "$TREE/$rel" ] || continue
    if git -C "$TREE" check-ignore -q -- "$rel"; then
      mkdir -p "$(dirname "$NEXT/$rel")" && cp -a "$TREE/$rel" "$(dirname "$NEXT/$rel")/" && echo "  carried $rel"
    else
      echo "  $rel: git sees it, so step 2 kept it"
    fi
  done < "$EXTRAS"
else
  echo "  none listed ($EXTRAS absent)"
fi
[ "$PREPARE_ONLY" = 1 ] && { echo "PREPARE_ONLY: $NEXT holds the published $BRANCH plus this machine's own work; live tree untouched"; exit 0; }

step 4 "install dependencies"
pnpm install --frozen-lockfile > "$HOME/.self-update-install.log" 2>&1 || { tail -5 "$HOME/.self-update-install.log"; exit 3; }
step 5 "build the gateway"
pnpm build > "$HOME/.self-update-build.log" 2>&1 || { tail -8 "$HOME/.self-update-build.log"; exit 3; }
step 6 "build the Tinker UI"
pnpm --filter tinker-ui build > "$HOME/.self-update-ui.log" 2>&1 || { tail -8 "$HOME/.self-update-ui.log"; exit 3; }
node dist/index.js --version >/dev/null && [ -f tinker-ui/dist/index.html ] || exit 3
[ "$BUILD_ONLY" = 1 ] && { echo "BUILD_ONLY: ready in $NEXT, live tree untouched"; exit 0; }

step 7 "wait until nobody has used the agent for ${IDLE_MIN} minutes (at most ${MAX_WAIT_MIN})"
age=0
for _ in $(seq 1 $(( MAX_WAIT_MIN * 6 ))); do
  last=$(ls -t "$HOME"/.openclaw/agents/*/sessions/*.jsonl 2>/dev/null | head -1)
  age=$(( $(date +%s) - $(stat -c %Y "$last" 2>/dev/null || date +%s) ))
  [ "$age" -ge $(( IDLE_MIN * 60 )) ] && break
  sleep 10
done
echo "  idle for ${age}s"
[ "$age" -ge $(( IDLE_MIN * 60 )) ] || { echo "still in use: build ready in $NEXT, swap NOT done"; exit 4; }

step 8 "swap, health check, automatic rollback"
PORT=$(node -e 'try{const c=require(process.env.HOME+"/.openclaw/openclaw.json");console.log(c.gateway?.port??18789)}catch{console.log(18789)}')
rollback() {
  echo "[self-update] ROLLBACK: $1"
  systemctl --user stop "$UNIT"
  mv "$TREE" "$NEXT.failed-$(date +%Y%m%d%H%M%S)" && mv "$PREV" "$TREE"
  systemctl --user start "$UNIT"
  systemctl --user try-restart hive-door.service 2>/dev/null || true
  echo "[self-update] rolled back to $(git -C "$TREE" log -1 --format=%h)"
  exit 5
}
OLDPID=$(systemctl --user show "$UNIT" -p MainPID --value)
systemctl --user stop "$UNIT"
for u in $(systemctl --user list-units "tinkerclaw-worker-${OLDPID}-*" --no-legend --plain --all 2>/dev/null | grep -oE 'tinkerclaw-worker-[A-Za-z0-9_-]+\.service' | sort -u); do
  systemctl --user stop "$u"
done
# The agent may have learned more while this built. It is stopped now: look again before swapping.
if ! snapshot final || [ "$SNAP_HEAD" != "$FIRST_HEAD" ] || [ "$SNAP_TREE" != "$FIRST_TREE" ]; then
  systemctl --user start "$UNIT"
  systemctl --user try-restart hive-door.service 2>/dev/null || true
  echo "changed $TOTAL" > "$PROGRESS"
  echo "SELF_UPDATE_RETRY: $TREE changed during the build (new commits or edits), so it was not swapped."
  echo "The old code is running again with everything in it. Run self-update again to take the new work along."
  exit 8
fi
mv "$TREE" "$PREV" && mv "$NEXT" "$TREE" || { echo "swap failed"; exit 3; }
cd "$TREE" || rollback "cd"
node dist/index.js config validate >/dev/null 2>&1 || rollback "config invalid"
systemctl --user start "$UNIT"
for _ in $(seq 1 90); do
  ss -ltn | grep -q ":$PORT " && journalctl --user -u "$UNIT" --since "-4min" --no-pager | grep -q "\[gateway\] ready" && break
  sleep 2
done
ss -ltn | grep -q ":$PORT " || rollback "gateway not listening on $PORT"
# The multi-user door (if installed) runs from this tree: restart it onto the new code.
systemctl --user try-restart hive-door.service 2>/dev/null || true
echo "  gateway ready: $(git log -1 --format=%h)"

if [ -n "${SELF_UPDATE_PROBE_MODEL:-}" ]; then
  K="agent:main:explicit:health-self-update-$(date +%s)"
  P=$(printf '{"sessionKey":"%s","message":"Health check after an update. Reply with exactly: DEPLOY_OK","model":"%s","idempotencyKey":"%s"}' "$K" "$SELF_UPDATE_PROBE_MODEL" "$K")
  for try in 1 2 3 4 5; do
    timeout 60 node "$PREV/dist/index.js" gateway call chat.send --timeout 50000 --params "$P" > /tmp/self-update-send.log 2>&1 && break
    echo "  probe send $try failed: $(tail -1 /tmp/self-update-send.log | cut -c1-100)"; sleep 15
  done
  OK=""
  for _ in $(seq 1 36); do
    OK=$(K="$K" node -e '
      const fs=require("fs"),os=require("os");
      try{const st=JSON.parse(fs.readFileSync(os.homedir()+"/.openclaw/agents/main/sessions/sessions.json","utf8"));
      const e=st[process.env.K]; if(e&&fs.existsSync(e.sessionFile)){for(const l of fs.readFileSync(e.sessionFile,"utf8").split("\n")){
      try{const o=JSON.parse(l);const c=o?.message?.content;const t=typeof c==="string"?c:(Array.isArray(c)?c.map(x=>x?.text??"").join(" "):"");
      if(o.type==="message"&&o.message.role==="assistant"&&t.includes("DEPLOY_OK")){console.log("yes");break}}catch{}}}}catch{}')
    [ "$OK" = yes ] && break
    sleep 5
  done
  [ "$OK" = yes ] || rollback "model probe got no DEPLOY_OK in 180s"
  echo "  model probe: DEPLOY_OK"
fi
KEPT=""; [ -d "$SAVE" ] && KEPT=", a copy of this machine's own work in $SAVE"
echo "SELF_UPDATE_OK $(git log -1 --format='%h %s' | cut -c1-80) (previous tree kept at $PREV$KEPT)"
