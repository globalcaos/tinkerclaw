#!/bin/bash
# Tests for guard-heavy-on-pi.sh (offload v2, 2026-12-08).
# Run: bash claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/heavy-on-pi-guard.test.sh
#
# The hook decides nothing itself: a stand-in classifier answers "refuse" (exit 3) for ffmpeg, fails for "crash" and
# hangs for "slow". What is checked here is the hook's own contract: refuse with the classifier's text, skip the
# classifier when the rules' prefilter misses, fail open on any error or a hang, the off switches, one log line per
# refusal. With HEAVY_CHECK_REAL=<path> it also runs the real classifier once (the owner's machine only).
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0
cat > "$T/heavy-check" <<'EOF'
#!/bin/bash
in=$(cat); echo called >> "$(dirname "$0")/calls"
case "$in" in
  *ffmpeg*) echo "Refused on the Pi (heavy-guard, rule ffmpeg-encode): run this instead:"; echo "  offload -- ffmpeg -i a b"; exit 3 ;;
  *crash*) echo "Traceback" >&2; exit 1 ;;
  *slow*) sleep 20; exit 3 ;;
esac
exit 0
EOF
chmod +x "$T/heavy-check"
echo '{"version": 1, "prefilter": "ffmpeg|crash|slow|vitest", "rules": []}' > "$T/heavy-rules.json"

h() { # h <expected exit> <label> <command> [env...]
  local exp="$1" label="$2" cmd="$3" rc; shift 3
  rm -f "$T/calls"
  OUT=$(python3 -I -c 'import json,sys; print(json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Bash", "cwd": "/tmp", "tool_input": {"command": sys.argv[1]}}))' "$cmd" 2>/dev/null \
    | env TC_HEAVY_CHECK="$T/heavy-check" TC_HEAVY_GUARD_OFF_FILE="$T/off" TC_HEAVY_GUARD_LOG="$T/log/heavy-guard.log" "$@" \
          bash "$G/guard-heavy-on-pi.sh" 2>&1)
  rc=$?
  if [ "$rc" = "$exp" ]; then echo "ok   $rc: $label"
  else echo "FAIL expected exit $exp, got $rc: $label -- $OUT"; fail=1; fi
}

h 2 "a heavy command is refused" "ffmpeg -i a.mp4 b.mp4"
case "$OUT" in *"offload -- ffmpeg -i a b"*) echo "ok   the refusal carries the classifier's replacement" ;;
  *) echo "FAIL the refusal lacks the replacement: $OUT"; fail=1 ;; esac
n=$(wc -l < "$T/log/heavy-guard.log" 2>/dev/null || echo 0)
[ "$n" = 1 ] && echo "ok   one log line per refusal" || { echo "FAIL log lines: $n"; fail=1; }
h 0 "a light command passes" "ls -la /tmp"
[ ! -e "$T/calls" ] && echo "ok   the prefilter skipped the classifier" || { echo "FAIL the classifier ran for ls"; fail=1; }
h 0 "a prefilter hit the classifier lets through passes" "grep -rn vitest docs"
[ -e "$T/calls" ] && echo "ok   the classifier ran on a prefilter hit" || { echo "FAIL the classifier did not run"; fail=1; }
h 0 "a classifier error fails open" "crash now"
start=$(date +%s)
h 0 "a hung classifier fails open within its 5 s" "slow thing"
[ $(( $(date +%s) - start )) -lt 10 ] && echo "ok   the hang was cut" || { echo "FAIL the hang was not cut"; fail=1; }
h 0 "TC_HEAVY_GUARD=off switches it off" "ffmpeg -i a.mp4 b.mp4" TC_HEAVY_GUARD=off
touch "$T/off"
h 0 "the off file switches it off" "ffmpeg -i a.mp4 b.mp4"
rm -f "$T/off"
h 0 "no classifier: does nothing" "ffmpeg -i a.mp4 b.mp4" TC_HEAVY_CHECK="$T/none"
n=$(wc -l < "$T/log/heavy-guard.log")
[ "$n" = 1 ] && echo "ok   nothing logged for what passed" || { echo "FAIL log lines after passes: $n"; fail=1; }

if [ -n "${HEAVY_CHECK_REAL:-}" ] && [ -x "$HEAVY_CHECK_REAL" ]; then
  echo "=== the real classifier ($HEAVY_CHECK_REAL) ==="
  h 0 "real: git status passes" "git status --short" TC_HEAVY_CHECK="$HEAVY_CHECK_REAL" HEAVY_RULES=
  h 0 "real: yt-dlp passes" "yt-dlp -o x.mp4 https://www.youtube.com/watch?v=abc" TC_HEAVY_CHECK="$HEAVY_CHECK_REAL"
  h 0 "real: an offload line passes" "cd /tmp/x && offload -- ffmpeg -i a.mp4 b.mp4" TC_HEAVY_CHECK="$HEAVY_CHECK_REAL"
  h "${HEAVY_REAL_EXPECT:-2}" "real: an ffmpeg re-encode in /tmp/x" "cd /tmp/x && ffmpeg -i a.mp4 -c:v libx264 b.mp4" TC_HEAVY_CHECK="$HEAVY_CHECK_REAL"
  echo "$OUT" | sed 's/^/     /'
fi

[ "$fail" = 0 ] && echo "ALL OK" || echo "FAILED"
exit "$fail"
