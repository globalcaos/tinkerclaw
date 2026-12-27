#!/bin/bash
# jarvis-pi-publish.sh: build the Jarvis Android app ON THE PI, publish it through the phone door, and
# install it on the owner's phone if the app is on screen (step 4 never wakes a sleeping phone).
#
#   bash ~/src/tinkerclaw/apps/android/scripts/jarvis-pi-publish.sh "release notes" [source-root]
#   JARVIS_BUILD_HOST=spark bash … "release notes"     Gradle runs on that machine, this one signs (step 2).
#     The way to build since 2026-11-29: 1 min 21 s on the Spark against 13.5 min here, and none of the
#     3.2 GB the build took from the Pi. JARVIS_PUBLISH_DRY=1 builds, signs and checks, and publishes nothing.
#
# Run it as a longjob (a release build takes ~20 min on the Pi under pigov P2).
# Why (2026-10-21): the laptop that used to build went offline, and the Pi became Jarvis's home,
# with permission to build and sign without asking.
# Needs the Pi kit, user space, no root:
#   ~/.jdks/jdk21 (Adoptium aarch64), ~/Android/Sdk (platforms;android-36, build-tools;36.0.0),
#   ~/Android/aapt2-x86/bin/aapt2 = Google's x86-64 aapt2 for AGP 9.2.0 run under Debian's box64, with
#   x86 libgcc_s in ~/Android/aapt2-x86/lib. Debian's arm64 aapt2 (Android 14) cannot read the API 36
#   android.jar ("RES_TABLE_TYPE_TYPE entry offsets overlap"). The "Symbol nftw not found" line box64
#   prints is harmless for Gradle's per-file aapt2 calls.
# The build mirror leaves out the stale ai/openclaw/android trees, which break compilation.
set -euo pipefail
# Enforced, not advised (2026-10-22): three times a turn launched this as a plain background shell
# (10-20 twice, 10-22 02:20), the build died with the turn and the reply had promised the update.
# longjob runs it as a systemd unit, which sets INVOCATION_ID. JARVIS_PUBLISH_FOREGROUND=1 overrides.
if [ -z "${INVOCATION_ID:-}" ] && [ -z "${JARVIS_PUBLISH_FOREGROUND:-}" ]; then
  echo "jarvis-pi-publish: run me as a longjob so I survive the turn:" >&2
  echo "  node ~/.claude/skills/longjob/scripts/longjob.mjs run --id phone-build --cmd 'bash $HOME/src/tinkerclaw/apps/android/scripts/jarvis-pi-publish.sh \"${1:-update}\"'" >&2
  exit 4
fi
NOTES=${1:-update}
SRC=${2:-$HOME/src/tinkerclaw}
export PATH=$HOME/.jdks/jdk21/bin:$HOME/.nvm/versions/node/v22.23.1/bin:$PATH
M=${JARVIS_SCRATCH:-/tmp/jarvis/phone-app}/mirror
O=$M/apps/android/app/build/outputs/apk/thirdParty/release
D=$HOME/.openclaw/data/phone-door/app
OC="node $HOME/src/tinkerclaw/dist/index.js"

# 1. Source into the build mirror.
mkdir -p "$M/apps"
# One build at a time: two chats sharing this mirror killed each other's Gradle (each run ends with
# `gradlew --stop`), 2026-10-22, three failed builds. The second publish waits here.
# Keep the private update manifest and the remote build mirror serialized across jobs.
mkdir -p "$D"
exec 9>"$D/.publish.lock"
flock 9
cd "$SRC/apps"
rsync -a --delete \
  --exclude '/android/app/src/main/java/ai/openclaw/android/' \
  --exclude '/android/app/src/test/java/ai/openclaw/android/' \
  --exclude 'build/' --exclude '.gradle/' --exclude '.kotlin/' \
  android shared "$M/apps/"

# 1b. Voice parity (2026-10-22): the app's closed-app voice (JarvisVoiceFx.kt) must match the page's
# tuned voice, or jarvis.say sounds unlike the open app. A warning, not a stop: other app work still ships.
# 2026-10-23: the copy in the source being built ($SRC), not the one beside this script.
bash "$SRC/apps/android/scripts/voice-parity.sh" >/tmp/voice-parity.$$ 2>&1 ||
  { echo "WARNING: this APK's closed-app voice lags the page:" >&2; sed 's/^/  /' /tmp/voice-parity.$$ >&2; }
rm -f /tmp/voice-parity.$$

# 2. Gradle on the Pi. Shrunk (R8) by default again since 2026-10-23: the quick build (no R8, 2026-10-22)
# made the APK 72.7 MB instead of 8.5 MB, and the download proved slower than
# the build it saved. JARVIS_QUICK=1 still builds the big, fast one.
# The daemon (~1.3 GB) now stays warm 10 minutes for back-to-back builds, then exits on its own.
# Release lint is skipped: on the Pi its Kotlin analyzer crashes at random (2026-10-22, TerminalScreen.kt,
# unchanged code that had built two hours before). Compile errors still fail the build.
# Through pigov P2 (nice 19, CPUWeight 20): bare, the Gradle JVMs ran at nice 0 and starved the PDF
# reader's Piper voice to 13 s a sentence, so Read aloud looked dead (2026-10-21).
# pigov runs the command as a systemd unit: it keeps the cwd, not the env.
cd "$M/apps/android"
[ -f "$O/output-metadata.json" ] && mv -f "$O/output-metadata.json" "$O/output-metadata.prev.json"
if [ -n "${JARVIS_BUILD_HOST:-}" ]; then
  # 2026-11-29: JARVIS_BUILD_HOST=<ssh host> runs Gradle on that machine. A release build takes about
  # 3.2 GB here and the Pi had 2.1 GB free; builds had pushed it out of memory three times in two days.
  # The signing key stays on this machine: the host has no signing properties, so it builds UNSIGNED, and
  # step 3 signs here. The host needs the kit of deploy/kit-check.sh (~/.jdks/jdk21-arm64, ~/Android/Sdk
  # platform 36, ~/Android/aapt2-x86) and gets two build inputs from here: the Firebase client file (it
  # ends up inside every APK anyway; the service-account file, the real secret, is NOT copied) and the
  # content pack's PUBLIC key. Without the first the app would build and never register for a wake.
  H=$JARVIS_BUILD_HOST
  RM=${JARVIS_BUILD_DIR:-/var/tmp/jarvis-lanes/apk}/mirror
  ssh -o ConnectTimeout=15 -o BatchMode=yes "$H" "mkdir -p $RM/apps .config/jarvis-fcm .config/jarvis-pack && chmod 700 .config/jarvis-fcm .config/jarvis-pack"
  rsync -a "$HOME/.config/jarvis-fcm/google-services.json" "$H:.config/jarvis-fcm/google-services.json"
  [ -f "$HOME/.config/jarvis-pack/public.b64" ] && rsync -a "$HOME/.config/jarvis-pack/public.b64" "$H:.config/jarvis-pack/public.b64"
  rsync -a --delete --exclude 'build/' --exclude '.gradle/' --exclude '.kotlin/' "$M/apps/android" "$M/apps/shared" "$H:$RM/apps/"
  RO=$RM/apps/android/app/build/outputs/apk/thirdParty/release
  # JARVIS_SIGNING_PROPERTIES points at nothing on purpose, should the host ever hold a key of its own.
  ssh -o ConnectTimeout=15 -o BatchMode=yes "$H" "cd $RM/apps/android && rm -f $RO/output-metadata.json && env JAVA_HOME=\$HOME/.jdks/jdk21-arm64 ANDROID_HOME=\$HOME/Android/Sdk PATH=\$HOME/.jdks/jdk21-arm64/bin:\$PATH JARVIS_SIGNING_PROPERTIES=/nonexistent nice -n 10 ./gradlew :app:assembleThirdPartyRelease -PjarvisUnsigned -x lintVitalThirdPartyRelease $([ -n "${JARVIS_QUICK:-}" ] && echo -PjarvisQuick) -Dorg.gradle.daemon.idletimeout=120000 --console=plain -Pandroid.aapt2FromMavenOverride=\$HOME/Android/aapt2-x86/bin/aapt2" 2>&1 | tee "$M/gradle.log" | tail -6 || true
  mkdir -p "$O"
  rsync -a --delete --exclude 'output-metadata.prev.json' "$H:$RO/" "$O/" || true
else
python3 -I "$HOME/.openclaw/workspace/scripts/pi-gov/pigov.py" run --tier P2 --name gradle-apk -- \
  env JAVA_HOME="$HOME/.jdks/jdk21" ANDROID_HOME="$HOME/Android/Sdk" ./gradlew :app:assembleThirdPartyRelease -x lintVitalThirdPartyRelease $([ -n "${JARVIS_QUICK:-}" ] && echo -PjarvisQuick) -Dorg.gradle.daemon.idletimeout=600000 \
  --console=plain -Pandroid.aapt2FromMavenOverride="$HOME/Android/aapt2-x86/bin/aapt2" 2>&1 | tee "$M/gradle.log" | tail -6
fi
# The tail above hides the cause; on failure show the error lines (full log: $M/gradle.log).
# w: lines too: with -Werror the only e: line is "warnings found" (2026-10-22, the FCM build).
[ -s "$O/output-metadata.json" ] || { grep -E '^[ew]: |error:|What went wrong' -A3 "$M/gradle.log" | head -30 >&2; echo "no APK built" >&2; exit 1; }

# 3. Same signer as the installed app (CN=Jarvis, 12adc71f…), or the phone refuses the update.
META=$(cat "$O/output-metadata.json")
VC=$(printf '%s' "$META" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["elements"][0]["versionCode"])')
APK=$(printf '%s' "$META" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["elements"][0]["outputFile"])')
VN=$(printf '%s' "$META" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["elements"][0]["versionName"])')
SIGNER="$HOME/Android/Sdk/build-tools/36.0.0/apksigner"
if ! "$SIGNER" verify "$O/$APK" >/dev/null 2>&1; then
  # Built on another machine, so unsigned: sign it here, where the key lives. Scheme v2 only, as Gradle
  # signs this app (checked on build 478137). The passwords go through the environment of this process,
  # never a command line, and are unset right after.
  PROPS="${JARVIS_SIGNING_PROPERTIES:-$HOME/.config/jarvis/android-signing.properties}"
  [ -f "$PROPS" ] || { echo "the APK is unsigned and this machine has no signing properties" >&2; exit 1; }
  eval "$(python3 -I "$SRC/apps/android/scripts/signing-env.py" "$PROPS")"
  "$SIGNER" sign --ks "$JARVIS_KS" --ks-key-alias "$JARVIS_KS_ALIAS" --ks-pass env:JARVIS_KS_PASS --key-pass env:JARVIS_KEY_PASS \
    --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled false --v4-signing-enabled false "$O/$APK"
  unset JARVIS_KS_PASS JARVIS_KEY_PASS JARVIS_KS JARVIS_KS_ALIAS
  rm -f "$O/$APK.idsig"
  echo "signed on this machine"
fi
"$SIGNER" verify --print-certs "$O/$APK" | grep -q 'SHA-256 digest: 12adc71f' ||
  { echo "APK not signed with the Jarvis key" >&2; exit 1; }
# A build without the Firebase client file installs fine and then never wakes: refuse it. And an APK whose
# stored entries are not aligned is refused by Android at install time: catch that here.
python3 -I "$SRC/apps/android/scripts/apk-check.py" "$O/$APK" "$HOME/.config/jarvis-fcm/google-services.json" ||
  { echo "the APK failed its checks (push configuration or alignment)" >&2; exit 1; }
if [ -n "${JARVIS_PUBLISH_DRY:-}" ]; then
  echo "dry run: versionCode $VC built, signed and checked ($(stat -c %s "$O/$APK") bytes); NOT published"
  exit 0
fi
mkdir -p "$D"
cp "$O/$APK" "$D/jarvis-$VC.apk"
SHA=$(sha256sum "$D/jarvis-$VC.apk" | cut -d' ' -f1)
NOTES_JSON=$(python3 -I -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$NOTES")
printf '{"versionCode":%s,"versionName":"%s","file":"jarvis-%s.apk","sha256":"%s","notes":%s}\n' \
  "$VC" "$VN" "$VC" "$SHA" "$NOTES_JSON" >"$D/latest.json.new"
mv "$D/latest.json.new" "$D/latest.json"
echo "published versionCode $VC"
# Size against the build before (2026-10-23): the quick no-R8 build grew the APK from 8.5 MB to 72.7 MB
# and nobody saw it for a day; every download felt slow.
PREV=$(ls -1t "$D"/jarvis-*.apk 2>/dev/null | grep -v "jarvis-$VC.apk" | head -1)
NEW_B=$(stat -c %s "$D/jarvis-$VC.apk")
if [ -n "$PREV" ]; then
  PREV_B=$(stat -c %s "$PREV")
  echo "APK size: $((NEW_B / 1000000)) MB (before: $((PREV_B / 1000000)) MB, $(basename "$PREV"))"
  [ "$NEW_B" -gt $((PREV_B * 3 / 2)) ] &&
    echo "WARNING: the APK grew by more than half; every phone download is that much slower" >&2
else
  echo "APK size: $((NEW_B / 1000000)) MB"
fi

# 3b. Every jarvis.* command the app declares must be on the gateway's allowlist, or the gateway refuses
#     it with "node command not allowed" (2026-10-22: jarvis.say was built and installed, then refused
#     until gateway.nodes.allowCommands got it and the gateway restarted). Warn only: the fix is a config
#     edit plus a restart, which this script does not do on its own.
REG="$SRC/apps/android/app/src/main/java/ai/openclaw/app/node/InvokeCommandRegistry.kt"
ALLOWED=$($OC config get gateway.nodes.allowCommands 2>/dev/null)
for c in $(grep -oE 'name = "jarvis\.[a-z.]+"' "$REG" | cut -d'"' -f2 | sort -u); do
  printf '%s' "$ALLOWED" | grep -q "\"$c\"" ||
    echo "WARNING: $c is not in gateway.nodes.allowCommands; the gateway will refuse it (add it, then restart)" >&2
done

# 4. Install on the phone WITHOUT waking it. The door's logs answer for free whether the app is on screen
#    (its page holds a socket) and whether the new build reported its install. update-when-on-screen.mjs
#    reads both, pushes jarvis.update only while the app is on screen, and sends a sleeping phone nothing.
#    Until 2026-11-29 this step pushed jarvis.update whatever the app's state and then asked device.info
#    twelve times. An install only goes through with the app on screen (2026-10-21, 2026-10-28), so off
#    screen that bought nothing, and on a loaded Pi each question took about a minute: the phone's link
#    stayed up for the whole wait after every publish (29 Nov 14:01 to 14:14, build 478859).
#    JARVIS_INSTALL_WAIT_H = how long to wait here for an open app (default 0.05 h = 3 minutes). Give it
#    hours (9, say) to make the whole install ONE long job: it then ends when he next opens the app. Its
#    progress reading is the job's own log, where the watcher writes a line every 20 minutes:
#      --progress-cmd 'tail -1 ~/.openclaw/canvas/documents/lj-<job id>/job.log'
# A phone that does not install is not a failed publish (2026-10-22: a 4-minute build that worked was
# reported as "exit 1, node invoke timed out"): exit 3 says published, not installed.
# The publish itself is over: the next one must not wait hours behind this wait.
flock -u 9
WAIT_UNTIL=$(python3 -I -c 'import sys,time;print(int(time.time()+float(sys.argv[1])*3600))' "${JARVIS_INSTALL_WAIT_H:-0.05}")
rc=3
while :; do
  LEFT_H=$(python3 -I -c 'import sys,time;print(max(0.0,(int(sys.argv[1])-time.time())/3600))' "$WAIT_UNTIL")
  set +e
  node "$SRC/apps/android/scripts/update-when-on-screen.mjs" "$VC" "$LEFT_H"
  rc=$?
  set -e
  # 4 = the gateway went away (it restarts often): the watcher starts again while there is time left.
  [ "$rc" -eq 4 ] && [ "$(date +%s)" -lt "$((WAIT_UNTIL - 60))" ] || break
  echo "the gateway went away; the watcher starts again in 60 s"
  sleep 60
done
if [ "$rc" -eq 0 ]; then
  echo "phone runs versionCode $VC or newer"
  exit 0
fi
[ "$rc" -eq 4 ] && echo "the gateway did not answer the watcher; the APK is published anyway" >&2
echo "phone still on an older build. The APK is published; the install needs the Jarvis app OPEN on screen" >&2
echo "(silent installs only went through in the foreground, 2026-10-21): start the watcher as a longjob, it installs" >&2
echo "the build the moment the architect opens the app (never wakes the phone itself), then tell him to open it:" >&2
echo "  node $SRC/apps/android/scripts/update-when-on-screen.mjs $VC 3" >&2
exit 3
