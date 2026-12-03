#!/bin/bash
# apk-needed.sh: does this change need a new phone APK, or can a content pack carry it?
#
#   bash scripts/phone-door/apk-needed.sh [git diff arguments, default: develop...HEAD]
#   bash scripts/phone-door/apk-needed.sh HEAD~3..HEAD
#   bash scripts/phone-door/apk-needed.sh HEAD          # uncommitted changes to tracked files too
#
# Owner rule (2026-11-25): classify first; ship a pack when possible; batch native changes into at most
# one APK a week unless the owner asks. Why: since the pack shipped (2026-10-23) 19 APKs went out against
# 3 packs, and about half of them were tweaks a pack could have carried.
#
# Prints every changed file under apps/android with its class, then one verdict line:
#   PACK-OK  nothing in the APK changed (pack files, Pi-side scripts, tests, docs): exit 0
#   NATIVE   the APK changed; the native files follow: exit 2
# pack   = apps/android/app/src/thirdParty/assets/pack/** (publish with scripts/phone-door/pack-publish.sh)
# script = apps/android/scripts/** (runs on the Pi, not on the phone)
# test   = apps/android/app/src/test/**, apps/android/app/src/androidTest/**
# doc    = *.md
# native = everything else under apps/android (code, resources, the script prelude, Gradle files)
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1
[ $# -eq 0 ] && set -- develop...HEAD
files=$(git diff --name-only "$@" -- apps/android) || exit 1
native=()
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    apps/android/app/src/thirdParty/assets/pack/*) c=pack ;;
    apps/android/scripts/*) c=script ;;
    apps/android/app/src/test/* | apps/android/app/src/androidTest/*) c=test ;;
    *.md) c=doc ;;
    *) c=native; native+=("$f") ;;
  esac
  printf '%-6s %s\n' "$c" "$f"
done <<<"$files"
if [ ${#native[@]} -eq 0 ]; then
  echo "PACK-OK: no APK needed (publish pack changes with scripts/phone-door/pack-publish.sh)"
  exit 0
fi
echo "NATIVE: ${#native[@]} file(s) change the APK. Can a verb + pack carry it instead? If not, batch it into this week's APK:"
printf '  %s\n' "${native[@]}"
exit 2
