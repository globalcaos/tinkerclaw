#!/bin/bash
# spark-unit-test.sh: compile the Jarvis app and run NAMED unit test classes on another machine.
#
#   bash apps/android/scripts/spark-unit-test.sh [--host spark] TestClass [TestClass…]
#
# What it is for: proving an app change compiles and its tests pass without Gradle on the Pi (a Gradle run
# takes 2 to 3 GB there and pushed it out of memory three times in two days).
# How it works: the working tree's apps/android and apps/shared go to <host>:/var/tmp/jarvis-lanes/apk/
# test-mirror (kept between runs, so later runs take one to two minutes), Gradle runs there with the kit of
# jarvis-pi-publish.sh (JAVA: ~/.jdks/jdk21-arm64, aapt2: ~/Android/aapt2-x86), and the result files are read
# back here. The WORKING TREE is tested, committed or not.
# Limits: tests that need Robolectric cannot run on an ARM host (no native runtime); name plain JVM test
# classes. Exit 0 = every named class ran and passed. Exit 1 = a compile error or a failing test.
set -euo pipefail
H=spark
if [ "${1:-}" = "--host" ]; then H=$2; shift 2; fi
[ $# -ge 1 ] || { echo "usage: $0 [--host <ssh host>] TestClass [TestClass…]" >&2; exit 2; }
APPS=$(cd "$(dirname "$0")/../.." && pwd)
RM=/var/tmp/jarvis-lanes/apk/test-mirror
S="ssh -o ConnectTimeout=15 -o BatchMode=yes $H"
$S "mkdir -p $RM/apps"
# Same exclusions as the publish script: the stale ai/openclaw/android trees break compilation.
rsync -a --delete \
  --exclude '/android/app/src/main/java/ai/openclaw/android/' \
  --exclude '/android/app/src/test/java/ai/openclaw/android/' \
  --exclude 'build/' --exclude '.gradle/' --exclude '.kotlin/' \
  "$APPS/android" "$APPS/shared" "$H:$RM/apps/"
T=""
for c in "$@"; do T="$T --tests *$c"; done
R=$RM/apps/android/app/build/test-results/testThirdPartyDebugUnitTest
LOG=$(mktemp)
trap 'rm -f "$LOG"' EXIT
set +e
$S "cd $RM/apps/android && rm -rf $R && env JAVA_HOME=\$HOME/.jdks/jdk21-arm64 ANDROID_HOME=\$HOME/Android/Sdk PATH=\$HOME/.jdks/jdk21-arm64/bin:\$PATH nice -n 10 ./gradlew :app:testThirdPartyDebugUnitTest $T --console=plain -Pandroid.aapt2FromMavenOverride=\$HOME/Android/aapt2-x86/bin/aapt2 -Dorg.gradle.daemon.idletimeout=120000" >"$LOG" 2>&1
rc=$?
set -e
grep -E '^e: |^w: .*error|error:|What went wrong|BUILD (SUCCESSFUL|FAILED)' -A2 "$LOG" | head -40 || true
# The per-test results, read on the host and printed here.
$S "python3 - $R" <<'PY'
import glob, os, sys, xml.etree.ElementTree as ET
d = sys.argv[1]
tot = bad = 0
for f in sorted(glob.glob(os.path.join(d, "TEST-*.xml"))):
    root = ET.parse(f).getroot()
    n = fails = 0
    for tc in root.iter("testcase"):
        n += 1
        fail = tc.find("failure") if tc.find("failure") is not None else tc.find("error")
        if fail is not None:
            fails += 1
            print("  FAIL %s.%s: %s" % (tc.get("classname", "?").split(".")[-1], tc.get("name"), (fail.get("message") or "")[:200]))
    tot += n
    bad += fails
    print("%s: %d tests, %d failed" % (root.get("name", "?").split(".")[-1], n, fails))
print("TOTAL %d tests, %d failed" % (tot, bad))
sys.exit(1 if bad or not tot else 0)
PY
prc=$?
[ "$rc" -eq 0 ] && [ "$prc" -eq 0 ]
