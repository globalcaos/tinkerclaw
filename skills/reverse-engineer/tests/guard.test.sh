#!/usr/bin/env bash
# Checks the refusal rules of scripts/rea.sh without touching the network:
# REA_NPX=echo replaces npx, so an allowed call prints its arguments.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
rea="$here/../scripts/rea.sh"
fail=0

expect() { # expect <exit code> <description> <args...>
  local want="$1" what="$2" got
  shift 2
  REA_NPX=echo bash "$rea" "$@" >/dev/null 2>&1
  got=$?
  if [ "$got" -eq "$want" ]; then echo "ok   $what"; else
    echo "FAIL $what (exit $got, wanted $want)"
    fail=1
  fi
}

expect 0 "static command runs" inspect-go-binary /abs/file
expect 0 "static command with a leading flag runs" --json inspect-artifact /abs/file
expect 0 "help runs" --help
expect 2 "setup is refused" setup
expect 2 "setup behind an option value is refused" --token-limit 500 setup
expect 0 "an option after the command is passed on" inspect-artifact /abs/file --token-limit 500
expect 2 "update is refused" update
expect 2 "--update is refused" --update
expect 2 "mcp registration is refused" mcp add
expect 3 "starting a phone app is refused" start-adb-app com.example
expect 3 "installing an APK is refused" install-adb-package /abs/app.apk
expect 3 "frida is refused" instrument-with-frida --script x
expect 3 "browser capture is refused" capture-browser-scenario /abs/s.json
expect 3 "serving a port is refused" environment-serve /abs/m.json

REA_ALLOW_LIVE=1 REA_NPX=echo bash "$rea" start-adb-app com.example >/dev/null 2>&1
if [ $? -eq 0 ]; then echo "ok   REA_ALLOW_LIVE=1 lets a live command through"; else
  echo "FAIL REA_ALLOW_LIVE=1 did not let a live command through"
  fail=1
fi
REA_ALLOW_LIVE=1 REA_NPX=echo bash "$rea" setup >/dev/null 2>&1
if [ $? -eq 2 ]; then echo "ok   REA_ALLOW_LIVE=1 still refuses setup"; else
  echo "FAIL REA_ALLOW_LIVE=1 let setup through"
  fail=1
fi

out="$(REA_NPX=echo bash "$rea" inspect-go-binary /abs/file 2>/dev/null)"
case "$out" in
  "-y rea-agents@"*" inspect-go-binary /abs/file") echo "ok   the pinned package is what runs" ;;
  *)
    echo "FAIL unexpected command line: $out"
    fail=1
    ;;
esac

exit $fail
