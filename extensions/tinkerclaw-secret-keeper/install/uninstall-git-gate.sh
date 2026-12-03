#!/bin/bash
# Secret Keeper unit 1.2 rollback: undo install-git-gate.sh on ONE repository. Restores core.hooksPath exactly as it
# was (or unsets it) and removes only the files the installer wrote in <git-dir>/keeper-hooks/.
# Usage: uninstall-git-gate.sh REPO
set -euo pipefail
REPO="${1:?usage: uninstall-git-gate.sh REPO}"
TOP="$(git -C "$REPO" rev-parse --show-toplevel)"
GITDIR="$(cd "$TOP" && cd "$(git rev-parse --git-dir)" && pwd)"
KH="$GITDIR/keeper-hooks"
[ -f "$KH/INSTALLED-BY-KEEPER" ] || { echo "no keeper gate installed on $TOP"; exit 0; }
prev="$(cat "$KH/previous-hookspath")"
if [ "$prev" = UNSET ]; then
  git -C "$TOP" config --local --unset core.hooksPath || true
else
  git -C "$TOP" config --local core.hooksPath "$prev"
fi
for f in "$KH"/*; do
  [ -f "$f" ] || continue
  name="$(basename "$f")"
  case "$name" in
    previous-hookspath|INSTALLED-BY-KEEPER) rm -f "$f" ;;
    *) grep -q '^# keeper-hooks' "$f" && rm -f "$f" ;;
  esac
done
rmdir "$KH" 2>/dev/null || echo "left $KH: it holds files the installer did not write"
echo "git gate removed from $TOP: core.hooksPath=$(git -C "$TOP" config --local --get core.hooksPath || echo '(unset)')"
