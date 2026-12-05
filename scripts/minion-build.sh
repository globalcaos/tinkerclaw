#!/usr/bin/env bash
#
# minion-build.sh — build a TinkerClaw commit for this machine on another machine of the minion
# network (apps/minion), and leave it stage-ready here, the way scripts/laptop-build.sh does.
#
# WHY (2026-11-28): the Pi's biggest CPU load is its own rebuild. The minion hub knows which machines
# are awake. The rule: rebuilds never wait. The remote path is used only when the hub answers and a
# machine other than this one's own minion, of this machine's CPU type, takes the job within 20 s;
# otherwise, and on any failure after that, this script exits non-zero with ONE line saying why, and
# the caller builds as before.
#
# What it does (apps/minion/adapters/pi_build.py):
#   1. sends the hashes of the live build's files and `git archive` of SHA; the minion builds it as
#      laptop-build.sh does (install for this CPU only, pnpm build, the gates, the Tinker UI) and
#      returns only the files whose content this machine lacks, plus a manifest;
#   2. meanwhile `git worktree add --detach` of SHA here (the folder the staged-build hook reads);
#   3. rebuilds dist/, dist-runtime/, tinker-ui/dist/ there, copying every file it already has
#      from the live build (never a hard link: the gateway refuses those, gate 29);
#   4. the gates of deploy-worktree.sh (20-25) and laptop-build.sh (27, 28: an addon or esbuild binary
#      for this CPU missing or foreign is taken from the live build when its package is unchanged;
#      29: no file has a second hard link).
#   Prints "keeping worktree at <dir>", so rebuild-and-restart.sh stages it the same way.
#
# USAGE  scripts/minion-build.sh [--sha <sha>]          (default: develop)
# EXIT   0 ok · 69 not tried (switched off, hub silent, no machine within 20 s) · 70 remote build failed
#        or lost · 71 transfer or assembly failed · 72 a gate failed. Any non-zero: build here.
# ENV    TC_MINION_BUILD=0 turns it off. TC_MINION_BUILD_HOSTS (default spark,laptop): the machines
#        whose builds this one uses. TC_MINION_BUILD_ARCH (default this machine's CPU type; "any" lets
#        an x86_64 machine build, its CPU-dependent files then come from the live build here, gate 28).
#        TC_MINION_BUILD_TIMEOUT (s, default 900).
#        MINION_HUB_URL, MINION_HUB_TOKEN_FILE as for the `minion` command. TC_REPO (default: this repo).
set -uo pipefail

REPO="${TC_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
say() { echo "[minion-build] $(date '+%H:%M:%S') $*"; }

if [ "${TC_MINION_BUILD:-1}" = 0 ]; then
  say "not used: switched off (TC_MINION_BUILD=0); building here"
  exit 69
fi
if [ ! -f "$REPO/apps/minion/adapters/pi_build.py" ]; then
  say "not used: $REPO has no apps/minion; building here"
  exit 69
fi
cd "$REPO/apps/minion" || exit 69
exec nice -n 10 python3 -m adapters.pi_build --repo "$REPO" "$@"
