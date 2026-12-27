#!/usr/bin/env bash
# One call to see the viewer in a REAL desktop Chrome without a browser on the Pi (no test bench on the Pi, 2026-11-27).
# Chrome runs headless on the Spark; the Pi only drives it over CDP. The viewer is reached from the Spark at
#   http://<spark tailnet ip>:18822/viewer/...   (an http, non-loopback origin like the Tinker door: no service worker,
#   offline mode off, the same as the owner's desktop window). 127.0.0.1 would be a secure context and behave differently.
#
#   bash test/spark-probe.sh <probe.mjs> [args…]
#
# The probe is a Playwright script; it gets CDP=http://127.0.0.1:9333 and VIEWER=http://<ip>:18822 in its env:
#   import { chromium } from "<checkout>/node_modules/playwright-core/index.mjs";
#   const b = await chromium.connectOverCDP(process.env.CDP); const ctx = await b.newContext();  // fresh storage
#   const p = await ctx.newPage(); await p.goto(`${process.env.VIEWER}/viewer/web/viewer.html?file=…&recent`);
# A fresh context has no localStorage: use it to see what a device that never opened the viewer sees.
# Built 2026-11-28 (blue names missing on the Spark). Everything it starts is stopped on exit.
set -euo pipefail
probe="$(readlink -f "$1")"; shift
SPARK="${SPARK:-spark}"; IP="${SPARK_IP:-100.64.0.30}"; T=/tmp/jarvis/spark-probe
ssh -o ConnectTimeout=8 "$SPARK" "mkdir -p $T && cat > $T/fwd.py" <<EOF
import socket, threading
def pipe(a, b):
    try:
        while (d := a.recv(65536)): b.sendall(d)
    except OSError: pass
    finally:
        for s in (a, b):
            try: s.shutdown(socket.SHUT_RDWR)
            except OSError: pass
srv = socket.create_server(("$IP", 18822))
while True:
    c, _ = srv.accept(); u = socket.create_connection(("127.0.0.1", 18821))
    for x, y in ((c, u), (u, c)): threading.Thread(target=pipe, args=(x, y), daemon=True).start()
EOF
ssh "$SPARK" "(setsid google-chrome --headless=new --remote-debugging-port=9333 --user-data-dir=$T/prof --no-first-run about:blank >$T/chrome.log 2>&1 &); (setsid python3 -I $T/fwd.py >$T/fwd.log 2>&1 &); sleep 3"
# PROBE_TARGET_PORT: another reader than the Pi's own :18820, e.g. an ssh -L to a hosted agent's door (2026-12-07).
ssh -N -o ExitOnForwardFailure=yes -L 9333:127.0.0.1:9333 -R 18821:127.0.0.1:"${PROBE_TARGET_PORT:-18820}" "$SPARK" & tun=$!
cleanup() {
  kill "$tun" 2>/dev/null || true
  # bracketed patterns: an unbracketed pkill -f matches the ssh shell that carries it
  ssh "$SPARK" "pkill -f 'user-data-dir=[/]tmp/jarvis/spark-probe/prof'; pkill -f '[/]tmp/jarvis/spark-probe/fwd.py'; sleep 1; rm -rf /tmp/jarvis/spark-probe" || true
}
trap cleanup EXIT
sleep 2
CDP=http://127.0.0.1:9333 VIEWER="http://$IP:18822" timeout "${PROBE_TIMEOUT:-120}" node "$probe" "$@"
