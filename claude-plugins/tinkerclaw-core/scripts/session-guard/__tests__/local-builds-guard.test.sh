#!/bin/bash
# Tests for guard-local-builds.sh and its matcher local_builds.py (2026-11-28).
# Run: bash claude-plugins/tinkerclaw-core/scripts/session-guard/__tests__/local-builds-guard.test.sh
#
# The matcher cases hold both directions: what must count as a heavy local run, and what must not
# (the word in an argument, a path, a quoted string, a command already sent through `minion`). The
# hook cases run the real hook against a stand-in hub on 127.0.0.1:17961 (a few lines of python), up
# with another machine online, up with only this machine's own minion, and down.
set -u
G="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T=$(mktemp -d)
HUB_PID=""
trap '[ -n "$HUB_PID" ] && kill "$HUB_PID" 2>/dev/null; rm -rf "$T"' EXIT
fail=0

m() { # m <1 heavy | 0 not> <command>
  local got
  got=$(python3 "$G/local_builds.py" --match "$2")
  if { [ "$1" = 1 ] && [ -n "$got" ]; } || { [ "$1" = 0 ] && [ -z "$got" ]; }; then echo "ok   $1: $2"
  else echo "FAIL expected $1, matcher said '${got}' for: $2"; fail=1; fi
}

echo "=== heavy local runs ==="
m 1 "node scripts/run-vitest.mjs run --config test/vitest/vitest.extensions.config.ts extensions/x"
m 1 "node ./scripts/run-vitest.mjs"
m 1 "vitest run src/x.test.ts"
m 1 "npx vitest run"
m 1 "./node_modules/.bin/vitest"
m 1 "pnpm vitest run"
m 1 "pnpm exec vitest"
m 1 "pnpm build"
m 1 "pnpm run build"
m 1 "pnpm test"
m 1 "pnpm test extensions/telegram"
m 1 "pnpm test:changed"
m 1 "pnpm -C ui build"
m 1 "pnpm --filter tinker-ui build"
m 1 "npm test"
m 1 "npm run build"
m 1 "yarn test"
m 1 "tsc -b"
m 1 "npx tsc --build tsconfig.json"
m 1 "pnpm exec tsc -b"
m 1 "vite build"
m 1 "npx vite build"
m 1 "cd tinker-ui && npx vite build 2>&1 | tail -4"
m 1 "tsdown"
m 1 "pnpm tsdown --watch"
m 1 "cd extensions/x && pnpm test"
m 1 "git status; pnpm build"
m 1 $'echo start\npnpm test'
m 1 "OPENCLAW_VITEST_MAX_WORKERS=1 pnpm test"
m 1 "timeout 600 nice -n 19 pnpm test"
m 1 "env CI=1 pnpm build"
m 1 "bash -c 'cd x && pnpm test'"
m 1 "(cd ui && pnpm build)"
m 1 "if pnpm test; then echo green; fi"
m 1 'echo "$(pnpm test)"'
m 1 "sudo -u me pnpm build"

echo "=== not heavy ==="
m 0 "grep vitest package.json"
m 0 "grep -rn 'pnpm test' docs/"
m 0 "rg tsdown"
m 0 "cat test/vitest/vitest.extensions.config.ts"
m 0 "ls src/vitest/build"
m 0 "vim scripts/run-vitest.mjs"
m 0 "node scripts/other.mjs vitest"
m 0 "node --version"
m 0 "pnpm install --frozen-lockfile"
m 0 "pnpm lint"
m 0 "pnpm exec oxfmt --check x.ts"
m 0 "tsc --noEmit"
m 0 "vite"
m 0 "vite preview"
m 0 "echo pnpm test"
m 0 "git commit -m 'make pnpm test faster'"
m 0 $'cat > notes.md <<\'EOF\'\npnpm test\nvite build\nEOF'
m 0 "minion test -- node scripts/run-vitest.mjs run --config test/vitest/vitest.extensions.config.ts extensions/x"
m 0 "minion test -- pnpm test"
m 0 "minion run --sync . -- pnpm build"
m 0 "python3 ~/src/tinkerclaw/apps/minion/minionctl.py test -- pnpm test"
m 0 "scripts/minion-offload -- pnpm build"
m 0 "MINION_LOCAL_OK=1 pnpm test"
m 0 "export MINION_LOCAL_OK=1; pnpm build"
m 0 "# pnpm test"

echo "=== the hook ==="
printf 'test-token\n' > "$T/hub.token"
cat > "$T/hub.py" <<'EOF'
import http.server, json, os, sys
STATE = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer test-token":
            self.send_response(401); self.end_headers(); return
        with open(STATE) as f:
            body = f.read().encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", 17961), H).serve_forever()
EOF
echo '{"hosts": [{"name": "spark", "online": true, "local": false}, {"name": "pi", "online": true, "local": true}]}' > "$T/hosts.json"
python3 "$T/hub.py" "$T/hosts.json" & HUB_PID=$!
for _ in $(seq 1 50); do python3 -c 'import socket; socket.create_connection(("127.0.0.1", 17961), 0.2)' 2>/dev/null && break; sleep 0.1; done
touch "$T/marker"

h() { # h <expected exit> <label> <command> [env...]
  local exp="$1" label="$2" cmd="$3" rc out; shift 3
  out=$(python3 -I -c 'import json,sys; print(json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": sys.argv[1]}}))' "$cmd" 2>/dev/null \
    | env MINION_GUARD_MARKER="$T/marker" MINION_HUB_URL=http://127.0.0.1:17961 MINION_HUB_TOKEN_FILE="$T/hub.token" \
          TC_HEAVY_CHECK="$T/no-heavy-check" PATH="/usr/bin:/bin" "$@" bash "$G/guard-local-builds.sh" 2>&1)
  rc=$?
  if [ "$rc" = "$exp" ]; then echo "ok   $rc: $label"
  else echo "FAIL expected exit $exp, got $rc: $label -- $out"; fail=1; fi
  LAST="$out"
}

h 2 "hub up, spark online: pnpm test refused" "pnpm test extensions/x"
case "$LAST" in *"minion"*"test -- pnpm test extensions/x"*) echo "ok   the refusal names the minion test line" ;;
  *) echo "FAIL the refusal lacks the minion test line: $LAST"; fail=1 ;; esac
case "$LAST" in *"MINION_LOCAL_OK=1 pnpm test extensions/x"*) echo "ok   the refusal names the override" ;;
  *) echo "FAIL the refusal lacks the override: $LAST"; fail=1 ;; esac
h 0 "grep vitest passes" "grep vitest package.json"
h 0 "minion test passes" "minion test -- node scripts/run-vitest.mjs run extensions/x"
h 0 "MINION_LOCAL_OK=1 in the environment passes" "pnpm build" MINION_LOCAL_OK=1
h 0 "MINION_LOCAL_OK=1 in the command passes" "MINION_LOCAL_OK=1 pnpm build"
h 0 "no marker file: off" "pnpm build" MINION_GUARD_MARKER="$T/no-marker"
printf '#!/bin/sh\nexit 0\n' > "$T/heavy-check" && chmod +x "$T/heavy-check"
h 0 "guard-heavy-on-pi armed: this guard yields to it" "pnpm build" TC_HEAVY_CHECK="$T/heavy-check"
h 2 "guard-heavy-on-pi switched off: this guard refuses again" "pnpm build" TC_HEAVY_CHECK="$T/heavy-check" TC_HEAVY_GUARD=off
echo '{"hosts": [{"name": "pi", "online": true, "local": true}, {"name": "spark", "online": false, "local": false}]}' > "$T/hosts.json"
h 0 "hub up, only the local minion online: passes" "pnpm build"
echo '{"hosts": [{"name": "spark", "online": true, "local": false, "drain": true}]}' > "$T/hosts.json"
h 0 "hub up, the only other machine drained: passes" "pnpm build"
kill "$HUB_PID"; wait "$HUB_PID" 2>/dev/null; HUB_PID=""
h 0 "hub down: passes" "pnpm build"
h 0 "no hub token: passes" "pnpm build" MINION_HUB_TOKEN_FILE="$T/none"

[ "$fail" = 0 ] && echo "ALL OK" || echo "FAILED"
exit "$fail"
