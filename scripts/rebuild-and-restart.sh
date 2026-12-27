#!/usr/bin/env bash
#
# rebuild-and-restart.sh — the full rebuild behind the Tinker restart button (next to ▶ in the
# SESSIONS header) and the agent skill `tinker-rebuild full`.
#
#   1. build the committed `develop` in a clean detached worktree and gate it: on another machine of
#      the minion network when one takes it within 20 s (scripts/minion-build.sh), else on the laptop
#      (scripts/laptop-build.sh), else here (scripts/deploy-worktree.sh --dry-run --keep-worktree);
#   2. build that worktree's Tinker UI;
#   3. ask scripts/gateway-restart-needed.mjs whether the change needs a gateway restart: `none`
#      ends here, `page-only` swaps tinker-ui/dist in place (open pages reload) and ends here;
#   4. stage both for the next gateway start (the ExecStartPre staged-build hook swaps the gateway
#      first, then the UI);
#   5. restart through the host's gateway-restart skill (freeze-thaw), which drains every live
#      turn to its next model call first and continues it afterwards (bible lifecycles.md L4b).
#
# Nothing touches the running gateway until the build has passed its gates. Where the restart
# skill is not installed, the classic deploy (deploy-worktree.sh without --dry-run) swaps and
# restarts by itself. TC_RESTART_ALWAYS=1 skips step 3 (stage and restart every time);
# TC_RESTART_COMPARE_BUILD=0 leaves out the build comparison inside step 3.
#
# USAGE
#   scripts/rebuild-and-restart.sh [--reason <text>] [--origin <sessionKey>]
#                                  [--requester <text>] [--force] [--no-wait]
#     --reason     shown in the restart notice of every chat the restart pauses
#     --origin     the chat that asked: the restart waits for its turn to end, then reports to it
#     --requester  who asked, in words a person reads; recorded in the disruption ledger and the
#                  restart history (2026-10-03: many restarts could not be pinned on anyone)
#     --force      skip the skill's restart-loop guard (a click on the page is the owner's own hand;
#                  an agent never passes it: the guard stops a resumed chat restarting in a loop)
#     --no-wait    return once the restart is handed to its own systemd unit
#
# Progress lines "── phase N: … ──" are what the button's hover shows as "Now:".
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}"
SKILL="${TINKER_FREEZE_THAW_SCRIPT:-$HOME/.openclaw/workspace/skills/freeze-thaw/scripts/freeze_thaw.py}"
REASON="rebuild from Tinker"
ORIGIN=""
REQUESTER=""
FORCE=()
WAIT=1
while [ $# -gt 0 ]; do
  case "$1" in
    --reason) REASON="${2:-}"; shift 2 ;;
    --origin) ORIGIN="${2:-}"; shift 2 ;;
    --requester) REQUESTER="${2:-}"; shift 2 ;;
    --force) FORCE=(--force); shift ;;
    --no-wait) WAIT=0; shift ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done
say() { echo "[rebuild] $(date '+%H:%M:%S') $*"; }

# A new staged build overwrites the staged-build marker. The older build it named was never
# applied, and nothing names it any more, so it stayed on disk for good (17 such worktrees,
# about 40 GB, on the Pi on 2026-12-24). Remove it only when that is provably safe; otherwise
# keep it and say why. Build output = the files a build rewrites in a clean checkout.
drop_superseded_staged() {
  local old="$1" why="" dirty head
  [ -n "$old" ] && [ "$old" != "$WT" ] || return 0
  case "$old" in
    "$HOME"/src/.tclaw-deploy-*) ;;
    *) why="not a ~/src/.tclaw-deploy-* folder" ;;
  esac
  if [ -z "$why" ] && [ ! -e "$old" ]; then return 0; fi
  if [ -z "$why" ] && ! git -C "$REPO" worktree list --porcelain | grep -qxF "worktree $old"; then
    why="not a registered git worktree"
  fi
  if [ -z "$why" ]; then
    if ! dirty="$(git -C "$old" status --porcelain 2>/dev/null)"; then
      why="git status failed"
    else
      dirty="$(grep -vE '^[ M][ M] (src/canvas-host/a2ui/\.bundle\.hash|src/canvas-host/a2ui/a2ui\.bundle\.js|pnpm-lock\.yaml)$' <<<"$dirty")"
      [ -n "$dirty" ] && why="changes outside build output ($(head -1 <<<"$dirty"))"
    fi
  fi
  if [ -z "$why" ]; then
    head="$(git -C "$old" rev-parse --verify HEAD 2>/dev/null)"
    if [ -z "$head" ] || ! git -C "$REPO" merge-base --is-ancestor "$head" develop 2>/dev/null; then
      why="its HEAD ${head:0:11} is not in develop"
    fi
  fi
  if [ -z "$why" ] && [ -n "$(find /proc/[0-9]*/cwd /proc/[0-9]*/fd -maxdepth 1 \
      \( -lname "$old" -o -lname "$old/*" \) -print -quit 2>/dev/null)" ]; then
    why="a process is using it"
  fi
  if [ -n "$why" ]; then
    say "kept the older staged build $old: $why"
  elif git -C "$REPO" worktree remove --force "$old" >/dev/null 2>&1; then
    say "removed the older staged build $old (replaced by this one)"
  else
    say "kept the older staged build $old: git worktree remove failed"
  fi
}

SHA="$(git -C "$REPO" rev-parse --verify develop 2>/dev/null)" || { say "no develop branch"; exit 2; }
SHORT="${SHA:0:11}"
REASON="$REASON (develop $SHORT)"

if [ ! -f "$SKILL" ]; then
  say "the gateway-restart skill is not installed here: classic deploy (build, gates, swap, restart)"
  exec bash "$REPO/scripts/deploy-worktree.sh" --sha "$SHA"
fi

BUILD_LOG="$(mktemp)"
trap 'rm -f "$BUILD_LOG"' EXIT
WT=""
# The deploy folders that exist before this run's build: drop_failed_build never touches these.
PRE_BUILD_WTS="$(ls -d "$HOME"/src/.tclaw-deploy-* 2>/dev/null)"
# A failed build must not leave its folder in ~/src. deploy-worktree.sh removes its own on exit, but
# the disk guard (jarvis-scratch.py) sends KILL 2 s after TERM and can cut that removal short, and a
# failed UI build here kept it on purpose (2026-12-24: 17 such folders, about 40 GB). Remove only the
# folder THIS run's build log names, when this run created it; never a glob, never an older folder.
drop_failed_build() {
  local wt="${1:-}" why=""
  [ -n "$wt" ] || wt="$(grep -oE 'worktree:  [^ ]+' "$BUILD_LOG" 2>/dev/null | tail -1 | awk '{print $2}')"
  [ -n "$wt" ] && [ -e "$wt" ] || return 0
  case "$wt" in
    "$HOME"/src/.tclaw-deploy-*) ;;
    *) why="not a ~/src/.tclaw-deploy-* folder" ;;
  esac
  if [ -z "$why" ] && grep -qxF "$wt" <<<"$PRE_BUILD_WTS"; then why="it existed before this run"; fi
  if [ -z "$why" ] && ! git -C "$REPO" worktree list --porcelain | grep -qxF "worktree $wt"; then
    why="not a registered git worktree"
  fi
  if [ -n "$why" ]; then
    say "kept the failed build folder $wt: $why"
  elif git -C "$REPO" worktree remove --force "$wt" >/dev/null 2>&1; then
    say "removed the failed build folder $wt"
  else
    say "kept the failed build folder $wt: git worktree remove failed"
  fi
}
# Minions first (2026-11-28): when the minion hub answers and another machine of this CPU type takes
# the build within 20 s, it builds there and only the files this machine lacks come back
# (scripts/minion-build.sh). No machine free, or any failure there: one log line, then the paths below,
# exactly as before. TC_MINION_BUILD=0 turns the minion path off.
if [ "${TC_MINION_BUILD:-1}" != 0 ] && [ -x "$REPO/scripts/minion-build.sh" ]; then
  bash "$REPO/scripts/minion-build.sh" --sha "$SHA" 2>&1 | tee "$BUILD_LOG"
  if [ "${PIPESTATUS[0]}" -eq 0 ]; then
    WT="$(grep -oE 'keeping worktree at [^ ]+' "$BUILD_LOG" | tail -1 | awk '{print $4}')"
  fi
fi

# Laptop next (2026-11-22): the owner's laptop builds in a fraction of the Pi's time and ships back
# a dist with arm64 addons (scripts/laptop-build.sh). Laptop off, or any failure there: build here.
# TC_BUILD_HOST=none turns the laptop path off.
if [ -z "$WT" ] && [ "${TC_BUILD_HOST:-}" != "none" ] && [ -x "$REPO/scripts/laptop-build.sh" ]; then
  bash "$REPO/scripts/laptop-build.sh" --sha "$SHA" 2>&1 | tee "$BUILD_LOG"
  lrc=${PIPESTATUS[0]}
  if [ "$lrc" -eq 0 ]; then
    WT="$(grep -oE 'keeping worktree at [^ ]+' "$BUILD_LOG" | tail -1 | awk '{print $4}')"
  else
    say "laptop build not used (exit $lrc); building here"
  fi
fi

if [ -z "$WT" ]; then
  bash "$REPO/scripts/deploy-worktree.sh" --sha "$SHA" --dry-run --keep-worktree 2>&1 | tee "$BUILD_LOG"
  rc=${PIPESTATUS[0]}
  if [ "$rc" -ne 0 ]; then
    say "build FAILED (deploy-worktree exit $rc); the running gateway was not touched"
    drop_failed_build
    exit "$rc"
  fi
  WT="$(grep -oE 'keeping worktree at [^ ]+' "$BUILD_LOG" | tail -1 | awk '{print $4}')"
  if [ -z "$WT" ] || [ ! -d "$WT" ]; then
    say "could not find the kept build worktree in the build log"
    drop_failed_build "$WT"
    exit 3
  fi

  echo "── phase 3: build the Tinker UI of $SHORT ──"
  UI_BUILD=(npx vite build)
  SCRATCH_HELPER="$HOME/.openclaw/workspace/scripts/jarvis-scratch.py"
  if [ -f "$SCRATCH_HELPER" ] && [ -z "${JARVIS_SCRATCH:-}" ]; then
    UI_BUILD=(python3 "$SCRATCH_HELPER" run -- "${UI_BUILD[@]}")
  fi
  if ! (cd "$WT/tinker-ui" && "${UI_BUILD[@]}" 2>&1 | tail -4); then
    say "UI build FAILED; the running gateway was not touched"
    drop_failed_build "$WT"
    exit 4
  fi
fi
if [ ! -f "$WT/tinker-ui/dist/index.html" ]; then
  say "UI build left no index.html; the running gateway was not touched"
  drop_failed_build "$WT"
  exit 4
fi

# FORK 2026-11-29: the build always runs; staging and the restart follow the answer of
# scripts/gateway-restart-needed.mjs for the diff between the commit the gateway runs (its
# dist/.buildstamp) and this one: `restart`, `page-only` (the Tinker page is swapped in place, open
# pages reload, the gateway stays up) or `none`. The helper fails towards restart: an unknown path, a
# missing buildstamp, a helper error or a build whose gateway files differ from the live ones all
# restart. TC_RESTART_ALWAYS=1 restores the old behaviour (stage and restart every time).
echo "── phase 4: does $SHORT need a gateway restart? ──"
LIVE_SHA="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).head || ""' \
  "$REPO/dist/.buildstamp" 2>/dev/null)"
STAGED_FILE="$STATE/tinkerclaw/staged-build"
PENDING_SHA="$(sed -n 2p "$STAGED_FILE" 2>/dev/null)"
ANSWER=restart
WHY=""
if [ "${TC_RESTART_ALWAYS:-0}" = 1 ]; then
  WHY="TC_RESTART_ALWAYS=1"
elif [ -z "$LIVE_SHA" ]; then
  WHY="the running build has no readable dist/.buildstamp"
else
  COMPARE=()
  [ "${TC_RESTART_COMPARE_BUILD:-1}" != 0 ] && COMPARE=(--compare-build "$WT")
  DECISION="$(node "$REPO/scripts/gateway-restart-needed.mjs" --repo "$REPO" "${COMPARE[@]}" \
    "$LIVE_SHA" "$SHA" 2>&1)"
  drc=$?
  echo "$DECISION" | sed 's/^/  /'
  if [ "$drc" -eq 0 ]; then
    ANSWER="$(head -1 <<<"$DECISION")"
    WHY="$(sed -n 's/^reason: //p' <<<"$DECISION" | head -1)"
  else
    WHY="the restart decision failed (exit $drc)"
  fi
  case "$ANSWER" in restart | page-only | none) ;; *) WHY="unreadable answer '$ANSWER'"; ANSWER=restart ;; esac
fi
say "restart decision for ${LIVE_SHA:0:11}..$SHORT: $ANSWER ($WHY)"

if [ "$ANSWER" != restart ]; then
  # A build staged earlier and not yet live (a queued or refused restart) would go live at the next
  # start and bring back its older page: this build replaces it, and goes live at that start instead.
  KEPT=0
  if [ -n "$PENDING_SHA" ] && [ "$PENDING_SHA" != "$LIVE_SHA" ] && [ "$PENDING_SHA" != "$SHA" ]; then
    mkdir -p "$STATE/tinkerclaw"
    printf '%s\n%s\n' "$WT" "$SHA" > "$STAGED_FILE"
    KEPT=1
    say "a staged build (${PENDING_SHA:0:11}) was waiting for a restart: $SHORT replaces it and goes live with that restart"
  fi
  PAGE_NOTE=""
  if [ "$ANSWER" = page-only ]; then
    echo "── phase 5: put the Tinker page of $SHORT live (no gateway restart) ──"
    PAGE_DST="$REPO/tinker-ui/dist"
    # Every file but index.html first: hashed assets never overwrite ones an open page still loads.
    # index.html last, by rename, so the server's watch sees one complete page.
    if mkdir -p "$PAGE_DST" \
      && (cd "$WT/tinker-ui/dist" && tar -cf - --exclude=./index.html .) | (cd "$PAGE_DST" && tar -xf -) \
      && cp "$WT/tinker-ui/dist/index.html" "$PAGE_DST/.index.html.next" \
      && mv -f "$PAGE_DST/.index.html.next" "$PAGE_DST/index.html"; then
      say "the Tinker page of $SHORT is served; open pages reload onto it by themselves"
      PAGE_NOTE=" The Tinker page was updated; open pages reload onto it by themselves."
    else
      say "the page swap FAILED; nothing restarted (build kept at $WT)"
      exit 8
    fi
  fi
  if [ "$KEPT" -eq 0 ]; then
    git -C "$REPO" worktree remove --force "$WT" >/dev/null 2>&1 \
      && say "build worktree removed (nothing to stage)" \
      || say "could not remove the build worktree $WT"
  fi
  # Evidence for `tinker_rebuild.py why`: a rebuild that skipped the restart, and why.
  node -e 'const fs=require("fs"),p=require("path");const [f,...v]=process.argv.slice(1);
    fs.mkdirSync(p.dirname(f),{recursive:true});
    fs.appendFileSync(f,JSON.stringify({at:new Date().toISOString(),event:"gateway-restart-skipped",
      answer:v[0],why:v[1],build:v[2],running:v[3],requester:v[4]||null,origin:v[5]||null,
      reason:v[6]})+"\n",{mode:0o600});' \
    "$STATE/tinkerclaw/disruptions.jsonl" "$ANSWER" "$WHY" "$SHA" "$LIVE_SHA" "$REQUESTER" "$ORIGIN" \
    "$REASON" 2>/dev/null || true
  if [ -n "$ORIGIN" ]; then
    # The asking chat was told a report lands when the gateway is back; with no restart, it lands now.
    MSG="[System] The rebuild you requested (${REASON}) built ${SHORT} and did not restart the gateway: ${ANSWER} (${WHY}).${PAGE_NOTE} Verify what the rebuild was for and report in one or two lines."
    PARAMS="$(node -e 'console.log(JSON.stringify({sessionKey:process.argv[1],message:process.argv[2],
      idempotencyKey:"rebuild:"+process.argv[3]+":origin-report",deliver:false,lane:"main"}))' \
      "$ORIGIN" "$MSG" "$SHA")"
    if openclaw gateway call agent --json --timeout 15000 --params "$PARAMS" >/dev/null 2>&1; then
      say "reported to $ORIGIN"
    else
      say "could not report to $ORIGIN"
    fi
  fi
  say "done: $SHORT needs no gateway restart ($ANSWER)"
  exit 0
fi

echo "── phase 5: stage $SHORT for the next gateway start ──"
mkdir -p "$STATE/tinkerclaw"
drop_superseded_staged "$(sed -n 1p "$STAGED_FILE" 2>/dev/null)"
printf '%s\n%s\n' "$WT" "$SHA" > "$STATE/tinkerclaw/staged-build"
say "staged $WT"

echo "── phase 6: restart through the gateway-restart skill ──"
FT_LOG="$STATE/freeze-thaw/freeze-thaw.log"
FROM=$(stat -c %s "$FT_LOG" 2>/dev/null || echo 0)
START=$FROM
ORIGIN_ARG=()
[ -n "$ORIGIN" ] && ORIGIN_ARG=(--origin "$ORIGIN")
REQUESTER_ARG=()
[ -n "$REQUESTER" ] && REQUESTER_ARG=(--requester "$REQUESTER")
HANDOFF="$(python3 "$SKILL" restart --detach "${FORCE[@]}" "${ORIGIN_ARG[@]}" "${REQUESTER_ARG[@]}" --reason "$REASON" 2>&1)"
hrc=$?
echo "$HANDOFF"
UNIT="$(grep -oE 'gateway-restart-[0-9]+' <<<"$HANDOFF" | head -1)"
if [ "$hrc" -ne 0 ] || [ -z "$UNIT" ]; then
  say "the restart skill did not start (exit $hrc); the build stays staged for the next gateway start"
  exit 5
fi
if grep -q 'Restart \(already \)\?queued' <<<"$HANDOFF"; then
  say "subagents are working: restart queued in $UNIT, the build is staged and goes live when they end"
  exit 0
fi
if [ "$WAIT" -eq 0 ]; then
  say "restart handed to $UNIT; the build is staged and goes live with it"
  exit 0
fi

# Follow the skill's log until its unit ends: every line it writes is progress for the hover.
follow() {
  local size
  size=$(stat -c %s "$FT_LOG" 2>/dev/null || echo 0)
  if [ "$size" -gt "$FROM" ]; then
    tail -c +"$((FROM + 1))" "$FT_LOG" | head -c "$((size - FROM))"
    FROM=$size
  fi
}
for _ in $(seq 1 900); do
  follow
  state="$(systemctl --user is-active "$UNIT" 2>/dev/null)"
  [ "$state" = active ] || [ "$state" = activating ] || break
  sleep 2
done
follow
VERDICT="$(tail -c +"$((START + 1))" "$FT_LOG" 2>/dev/null | grep -E "restarted [0-9-]+: |restart FAILED" | tail -1)"
if grep -q "did NOT apply" <<<"$VERDICT"; then
  say "the gateway came back, but NOT on the new build: ${VERDICT#* restarted }"
  exit 7
fi
if grep -q "Gateway healthy" <<<"$VERDICT"; then
  say "done: ${VERDICT#* restarted }"
  exit 0
fi
say "restart did not report healthy: ${VERDICT:-no verdict in the skill log}"
exit 6
