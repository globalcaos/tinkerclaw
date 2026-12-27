#!/usr/bin/env bash
#
# laptop-build.sh — build a TinkerClaw commit on the owner's laptop and make it stage-ready here.
#
# WHY (2026-11-22, the owner asked for rebuilds on the faster laptop): a full
# rebuild on the Raspberry Pi took ~3 min 40 s of install + build before the restart. The laptop has
# 16 threads. A built dist/ is relocatable, and every native addon inside dist/ is a PREBUILT
# per-platform package (sharp, koffi, onnxruntime, clipboard, matrix crypto, davey), so the laptop
# installs with supportedArchitectures cpu [arm64, x64]: one dist runs on the Pi (arm64) and on the
# laptop (x64). Packages compiled at install time (better-sqlite3, node-pty, …) live in the root
# node_modules, which the staged swap never takes (tinkerclaw-apply-staged-build swaps dist,
# dist-runtime and tinker-ui/dist only), so each host keeps its own.
#
# What it does:
#   1. `git worktree add --detach` of SHA here (the folder the staged-build hook will read);
#   2. send SHA to the laptop's ~/src/tinkerclaw as a git BUNDLE fetched into refs/pi-build/last
#      (its branches are not touched). Not `git push`: a push runs this repo's pre-push PII scan,
#      written for public pushes, and on 2026-11-22 it ran 15 min over 1155 commits for a push to
#      the owner's own laptop. The bundle holds only commits after the laptop's last one;
#   3. there: a detached worktree under ~/.cache/tclaw-build/, pnpm install --frozen-lockfile (both
#      CPU types), pnpm build, tinker-ui vite build, smoke `node dist/index.js --version`;
#   4. copy dist/, dist-runtime/, tinker-ui/dist/ back into the worktree here, taking files that match
#      the live ones from the live build (--copy-dest) instead of sending all 2 GB. Never --link-dest:
#      the gateway refuses a plugin file with a second hard link and does not start (2026-12-03);
#   5. the same gates as deploy-worktree.sh, plus "an addon for this CPU is present", plus "no file has
#      a second hard link", plus a smoke run here against this host's own node_modules.
#   Prints "keeping worktree at <dir>" like `deploy-worktree.sh --keep-worktree`, so
#   rebuild-and-restart.sh stages it the same way.
#
# USAGE  scripts/laptop-build.sh [--sha <sha>]          (default: develop)
# EXIT   0 ok · 69 laptop unreachable (caller builds locally) · 10 worktree · 11 bundle/transfer ·
#        12 remote install/build failed · 13 copy back failed · 20-29 gates (as deploy-worktree.sh)
# ENV    TC_BUILD_HOST (default: the laptop's user@tailnet-address, below), TC_BUILD_KEY (default ~/.ssh/id_ed25519_build),
#        TC_REPO (default: this script's repo)
set -uo pipefail

REPO="${TC_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
HOST="${TC_BUILD_HOST:-user@100.64.0.20}"
KEY="${TC_BUILD_KEY:-$HOME/.ssh/id_ed25519_build}"
SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
SHA=""
while [ $# -gt 0 ]; do
  case "$1" in
    --sha) SHA="${2:-}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done
[ -n "$SHA" ] || SHA="develop"
SHA="$(git -C "$REPO" rev-parse --verify "${SHA}^{commit}")" || exit 2
SHORT="$(git -C "$REPO" rev-parse --short "$SHA")"
STAMP="$(date +%Y%m%d-%H%M%S)"
WT="${HOME}/src/.tclaw-deploy-${STAMP}"
RREL=".cache/tclaw-build/${STAMP}"
BUNDLE="${XDG_RUNTIME_DIR:-/tmp}/tclaw-build-${STAMP}.bundle"
say() { echo "[laptop-build] $(date '+%H:%M:%S') $*"; }
T0=$SECONDS

"${SSH[@]}" "$HOST" true 2>/dev/null || { say "laptop unreachable; build here instead"; exit 69; }

say "── phase 1: build $SHORT on the laptop ──"
git -C "$REPO" worktree add -q --detach "$WT" "$SHA" || { say "git worktree add failed"; exit 10; }
# A failed laptop build leaves nothing behind here: the caller then builds locally in its own folder.
trap 'rc=$?; [ $rc -ne 0 ] && git -C "$REPO" worktree remove --force "$WT" >/dev/null 2>&1; exit $rc' EXIT

# Bundle only what the laptop lacks: its last received build, else its checked-out HEAD, when this
# repo knows that commit; otherwise the whole history.
BASES="$("${SSH[@]}" "$HOST" 'cd ~/src/tinkerclaw && git rev-parse -q --verify refs/pi-build/last; git rev-parse HEAD' 2>/dev/null)"
NOT=()
for b in $BASES; do
  if git -C "$REPO" cat-file -e "${b}^{commit}" 2>/dev/null; then NOT=("^$b"); break; fi
done
git -C "$REPO" update-ref refs/pi-build/out "$SHA"
if ! git -C "$REPO" bundle create -q "$BUNDLE" refs/pi-build/out "${NOT[@]}" 2>/dev/null; then
  # "Refusing to create empty bundle": the laptop already has SHA.
  git -C "$REPO" update-ref -d refs/pi-build/out; rm -f "$BUNDLE"; BUNDLE=""
else
  git -C "$REPO" update-ref -d refs/pi-build/out
fi
if [ -n "$BUNDLE" ]; then
  if ! rsync -a -e "${SSH[*]}" "$BUNDLE" "${HOST}:.cache/tclaw-build-in.bundle" \
     || ! "${SSH[@]}" "$HOST" "cd ~/src/tinkerclaw && git fetch -q ~/.cache/tclaw-build-in.bundle +refs/pi-build/out:refs/pi-build/last && rm -f ~/.cache/tclaw-build-in.bundle"; then
    rm -f "$BUNDLE"; say "sending $SHORT to the laptop failed"; exit 11
  fi
  say "sent $SHORT as a $(du -h "$BUNDLE" | cut -f1) bundle ($((SECONDS - T0))s)"
  rm -f "$BUNDLE"
else
  "${SSH[@]}" "$HOST" "cd ~/src/tinkerclaw && git update-ref refs/pi-build/last $SHA" || exit 11
  say "the laptop already has $SHORT"
fi

# The remote script. NVM gives the laptop's node 22; supportedArchitectures goes into the copy's
# pnpm-workspace.yaml only (that worktree is thrown away; the stamp records HEAD, not cleanliness).
REMOTE=$(cat <<EOF
set -uo pipefail
export NVM_DIR="\$HOME/.nvm"; . "\$NVM_DIR/nvm.sh" >/dev/null 2>&1
mkdir -p ~/.cache/tclaw-build
cd ~/src/tinkerclaw && git worktree add -q --detach ~/${RREL} ${SHA} || exit 12
cd ~/${RREL}
printf '\nsupportedArchitectures:\n  os: [linux]\n  cpu: [arm64, x64]\n  libc: [glibc]\n' >> pnpm-workspace.yaml
t=\$SECONDS; TSX_DISABLE_CACHE=1 pnpm install --frozen-lockfile --reporter=append-only > ~/${RREL}.install.log 2>&1
r=\$?; tail -3 ~/${RREL}.install.log; [ \$r -eq 0 ] || exit 12; echo "pnpm install: \$((SECONDS-t))s"
t=\$SECONDS; TSX_DISABLE_CACHE=1 pnpm build > ~/${RREL}.build.log 2>&1
r=\$?; tail -3 ~/${RREL}.build.log; [ \$r -eq 0 ] || exit 12; echo "pnpm build: \$((SECONDS-t))s"
t=\$SECONDS; (cd tinker-ui && npx vite build 2>&1 | tail -2) && [ -f tinker-ui/dist/index.html ] || exit 12
echo "vite build: \$((SECONDS-t))s"
node dist/index.js --version
EOF
)
if ! "${SSH[@]}" "$HOST" "nice -n 5 bash -c $(printf %q "$REMOTE")"; then
  say "build on the laptop FAILED (logs there: ~/${RREL}.install.log, ~/${RREL}.build.log); nothing staged"
  exit 12
fi
say "built on the laptop ($((SECONDS - T0))s)"

say "── phase 2: copy the build back ──"
for d in dist dist-runtime tinker-ui/dist; do
  HAVE=()
  [ -d "$REPO/$d" ] && HAVE=(--copy-dest="$REPO/$d")
  mkdir -p "$WT/$d"
  if ! nice -n 10 rsync -a --checksum --delete -e "${SSH[*]}" "${HAVE[@]}" "${HOST}:${RREL}/$d/" "$WT/$d/"; then
    say "copying $d back failed"; exit 13
  fi
done
say "copied ($((SECONDS - T0))s)"
"${SSH[@]}" "$HOST" "cd ~/src/tinkerclaw && git worktree remove --force ~/${RREL} && rm -f ~/${RREL}.install.log ~/${RREL}.build.log" \
  || say "could not remove the laptop worktree ~/${RREL} (harmless)"

say "── phase 3: gates ──"
BS="${WT}/dist/.buildstamp"
[ -f "$BS" ] || { say "gate: dist/.buildstamp missing"; exit 20; }
grep -q "\"head\":\"${SHA}\"" "$BS" || { say "gate: buildstamp head != $SHA"; exit 21; }
[ -f "${WT}/dist/index.js" ] || { say "gate: dist/index.js missing"; exit 22; }
[ -f "${WT}/dist/.runtime-postbuildstamp" ] || { say "gate: dist/.runtime-postbuildstamp missing"; exit 23; }
[ -d "${WT}/dist-runtime" ] || { say "gate: dist-runtime/ missing"; exit 24; }
ARCH="$(node -p 'process.arch')"
if ! find "${WT}/dist" -path "*sharp-linux-${ARCH}*" -name '*.node' | grep -q .; then
  say "gate: no ${ARCH} sharp addon in dist (built for the wrong CPU)"; exit 27
fi
# Addons that an INSTALL SCRIPT downloads (not an optional per-CPU package) come only for the build
# host's CPU: on 2026-11-22 the laptop build lacked matrix-sdk-crypto.linux-arm64-gnu.node. Take each
# addon for this CPU that the live build has and this build lacks from the live build, when its
# package has the same version; any other gap makes this build unusable here (exit 28).
while IFS= read -r rel; do
  [ -e "$WT/$rel" ] && continue
  pkg="$(dirname "$rel")"
  while [ "$pkg" != "dist" ] && [ ! -f "$REPO/$pkg/package.json" ]; do pkg="$(dirname "$pkg")"; done
  v_live="$(node -p "require('$REPO/$pkg/package.json').version" 2>/dev/null)"
  v_new="$(node -p "require('$WT/$pkg/package.json').version" 2>/dev/null)"
  if [ "$pkg" = "dist" ] || [ -z "$v_live" ] || [ "$v_live" != "$v_new" ]; then
    say "gate: ${rel} is missing and its package changed (${v_live:-?} -> ${v_new:-?})"; exit 28
  fi
  mkdir -p "$WT/$(dirname "$rel")" && cp -p "$REPO/$rel" "$WT/$rel" || exit 28
  say "took ${rel##*/} from the live build (same ${pkg##*/} ${v_live})"
done < <(cd "$REPO" && find dist -name "*.node" | grep -E "(linux[-_]${ARCH}|/linux/${ARCH}/)")
SHARED="$(find "$WT/dist" "$WT/dist-runtime" -type f -links +1 -print -quit)"
[ -z "$SHARED" ] || { say "gate: ${SHARED} has more than one hard link; the gateway would not start"; exit 29; }
# Smoke here, with this host's root node_modules, as the live gateway will resolve them.
ln -s "$REPO/node_modules" "$WT/node_modules"
SMOKE="$(node "${WT}/dist/index.js" --version 2>&1)"
rm -f "$WT/node_modules"
grep -q "${SHORT:0:7}" <<<"$SMOKE" || { say "gate: smoke run lacks ${SHORT}: ${SMOKE}"; exit 25; }
say "gates ok · smoke: ${SMOKE}"
say "keeping worktree at ${WT} — laptop build of ${SHORT} in $((SECONDS - T0))s"
