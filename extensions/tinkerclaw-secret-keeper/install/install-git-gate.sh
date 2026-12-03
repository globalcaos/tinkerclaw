#!/bin/bash
# Secret Keeper unit 1.2: install the pre-commit and pre-push gate (scrubber/git-gate.py) on ONE local repository.
# Run by the master as globalcaos (no root) for ~/.openclaw and ~/.openclaw/workspace (GO-LIVE-RUNBOOK.md step 2).
#
# FOR: a commit leaves out any staged file with a D2 finding (and says so); a push with such a file is refused.
# DERIVED: 2026-11-28, turn 05. Found on the Pi: ~/.openclaw has no hooks of its own; ~/.openclaw/workspace has
#      core.hooksPath=git-hooks, a symlink into ~/src/tinkerclaw/git-hooks (tracked in ANOTHER repository). So the gate
#      never writes into an existing hooks folder: it makes <git-dir>/keeper-hooks/, points core.hooksPath there, and
#      every hook the old folder had (pre-commit, pre-push, post-commit, ...) still runs, after the gate.
# CHANGE: uninstall-git-gate.sh restores the old core.hooksPath exactly (saved in keeper-hooks/previous-hookspath).
#
# Usage: install-git-gate.sh REPO [--gate PATH] [--fake-marker TEXT]
#   --gate         default ~/src/tinkerclaw/extensions/tinkerclaw-secret-keeper/scrubber/git-gate.py (develop checkout)
#   --fake-marker  passed to the gate (tests only; the default keeps the gate's own: FAKE values are exempt)
# Idempotent: a second run rewrites the wrappers and keeps the saved previous value.
set -euo pipefail

REPO="${1:?usage: install-git-gate.sh REPO [--gate PATH]}"
shift
GATE="$HOME/src/tinkerclaw/extensions/tinkerclaw-secret-keeper/scrubber/git-gate.py"
FAKE_ARGS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --gate) GATE="${2:?}"; shift 2 ;;
    --fake-marker) FAKE_ARGS="--fake-marker ${2:?}"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ -f "$GATE" ] || { echo "gate not found: $GATE" >&2; exit 2; }
TOP="$(git -C "$REPO" rev-parse --show-toplevel)"
GITDIR="$(cd "$TOP" && cd "$(git rev-parse --git-dir)" && pwd)"
KH="$GITDIR/keeper-hooks"
mkdir -p "$KH"

if [ -f "$KH/previous-hookspath" ]; then
  prev="$(cat "$KH/previous-hookspath")"
else
  prev="$(git -C "$TOP" config --local --get core.hooksPath || echo UNSET)"
  printf '%s\n' "$prev" > "$KH/previous-hookspath"
fi
if [ "$prev" = UNSET ]; then
  OLD="$GITDIR/hooks"
else
  case "$prev" in /*) OLD="$prev" ;; *) OLD="$TOP/$prev" ;; esac
fi

# every executable hook of the old folder keeps running through a wrapper
for h in "$OLD"/*; do
  [ -f "$h" ] && [ -x "$h" ] || continue
  name="$(basename "$h")"
  case "$name" in *.sample|pre-commit|pre-push) continue ;; esac
  printf '#!/bin/bash\n# keeper-hooks: chains the previous hook unchanged\nexec "%s" "$@"\n' "$OLD/$name" > "$KH/$name"
  chmod 0755 "$KH/$name"
done

cat > "$KH/pre-commit" <<EOF
#!/bin/bash
# keeper-hooks (Secret Keeper unit 1.2): the gate first, then the previous pre-commit if there was one.
python3 -I "$GATE" pre-commit --repo "\$(git rev-parse --show-toplevel)" $FAKE_ARGS || exit \$?
if [ -x "$OLD/pre-commit" ]; then exec "$OLD/pre-commit" "\$@"; fi
EOF
cat > "$KH/pre-push" <<EOF
#!/bin/bash
# keeper-hooks (Secret Keeper unit 1.2): the gate first, then the previous pre-push; both get git's ref list on stdin.
input="\$(cat)"
printf '%s\n' "\$input" | python3 -I "$GATE" pre-push "\$@" --repo "\$(git rev-parse --show-toplevel)" $FAKE_ARGS || exit \$?
if [ -x "$OLD/pre-push" ]; then printf '%s\n' "\$input" | "$OLD/pre-push" "\$@"; exit \$?; fi
EOF
chmod 0755 "$KH/pre-commit" "$KH/pre-push"
touch "$KH/INSTALLED-BY-KEEPER"
git -C "$TOP" config --local core.hooksPath "$KH"
echo "git gate installed on $TOP: core.hooksPath=$KH (previous: $prev; chained: $(ls "$KH" | grep -vc -e previous-hookspath -e INSTALLED-BY-KEEPER) hooks)"
