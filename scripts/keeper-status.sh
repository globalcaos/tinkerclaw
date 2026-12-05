#!/usr/bin/env bash
# Secret Keeper status in one call (turn 09). READ-ONLY: it changes nothing (it does not run the canary check, which
# closes registry entries) and prints no value: names, states, counts and times only.
#
#   bash scripts/keeper-status.sh            # the live Pi
#   KEEPER_STATE=/tmp/x bash scripts/keeper-status.sh   # another state dir (tests)
#
# Sections: daemon, probe, switched/retired, scrubber classes, last pass, canaries, tickets, spool/vault, sealed backups.
set -u
export KEEPER_STATE="${KEEPER_STATE:-$HOME/.local/state/keeper}"
export KEEPER_CONF="${KEEPER_CONF:-$HOME/.config/keeper/scrubber.json}"
export KEEPER_RUN="${KEEPER_RUN:-/run/keeper}"
export KEEPER_SPOOL="${KEEPER_SPOOL:-/var/lib/keeper/spool}"
export KEEPER_PROXY="${KEEPER_PROXY:-http://127.0.0.1:18921}"
KEEPER_OPT="${KEEPER_OPT:-/opt/keeper}"

echo "== daemon"
# turn 15: what is running = the commit in the MANIFEST the installer leaves (root-owned, copied from the stage)
if [ -r "$KEEPER_OPT/MANIFEST" ]; then
  printf 'installed: %s (%d files, installed %s)\n' "$(head -1 "$KEEPER_OPT/MANIFEST")" \
    "$(( $(wc -l < "$KEEPER_OPT/MANIFEST") - 1 ))" "$(date -r "$KEEPER_OPT/MANIFEST" '+%Y-%m-%d %H:%M')"
else
  echo "installed: no $KEEPER_OPT/MANIFEST (an install older than turn 15, or none)"
fi
if command -v systemctl >/dev/null 2>&1; then
  printf 'keeper.service: %s (since %s)\n' "$(systemctl is-active keeper.service 2>/dev/null)" \
    "$(systemctl show -p ActiveEnterTimestamp --value keeper.service 2>/dev/null)"
  for u in keeper-scrubber.timer keeper-plumber.timer; do
    printf '%s: %s\n' "$u" "$(systemctl --user is-active "$u" 2>/dev/null)"
  done
  systemctl --user list-timers --all --no-legend 'keeper-*' 2>/dev/null | sed 's/^/  /'
  printf 'keeper-scrubber.service last: %s, result %s\n' \
    "$(systemctl --user show -p ExecMainExitTimestamp --value keeper-scrubber.service 2>/dev/null)" \
    "$(systemctl --user show -p Result --value keeper-scrubber.service 2>/dev/null)"
fi
# turn 10: /healthz answers without a token and writes no ledger line (a token-less ping of / left 401 lines)
code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$KEEPER_PROXY/healthz" 2>/dev/null)
case "${code:-000}" in
  000) state='NOT answering' ;;
  200) state='answers (healthz 200)' ;;
  *) state="answers HTTP $code on /healthz: a keeper older than turn 10 (and this ping wrote a 401 line in its ledger)" ;;
esac
printf 'proxy %s: %s\n' "$KEEPER_PROXY" "$state"
# turn 19: a keeper that does not answer is said first and loud, with since when, and this script exits 3 (the 6 h
# outage of 2026-11-29 showed only as "NOT answering" in a list nobody was reading)
export KEEPER_DOWN=0
if [ "${code:-000}" != 200 ]; then
  KEEPER_DOWN=1
  since=$(python3 -I -c 'import json,os,sys
try: print(json.load(open(os.path.join(sys.argv[1],"last-pass.json"))).get("keeper_down_since") or "unknown")
except Exception: print("unknown")' "$KEEPER_STATE")
  restarts=$(systemctl show -p NRestarts --value keeper.service 2>/dev/null || echo "?")
  printf '!! KEEPER DOWN since %s (scrubber passes see it), unit restarts %s, state %s\n' "$since" "${restarts:-?}" \
    "$(systemctl is-active keeper.service 2>/dev/null)"
  echo '!! look: journalctl -u keeper -n 30 (root); undo the last change: keeper-config.py and its backup'
fi

exec python3 -I - <<'PY'
import glob, json, os, socket, sys, time

ST, CONF, RUN, SPOOL = (os.environ[k] for k in ("KEEPER_STATE", "KEEPER_CONF", "KEEPER_RUN", "KEEPER_SPOOL"))


def load(p):
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def when(p):
    try:
        return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(p)))
    except OSError:
        return "-"


sock = os.path.join(RUN, "keeper.sock")
status = None
if os.path.exists(sock):
    try:
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(5)
        s.connect(sock)
        s.sendall(b'{"op": "status"}\n')
        buf = b""
        while not buf.endswith(b"\n"):
            part = s.recv(65536)
            if not part:
                break
            buf += part
        s.close()
        status = json.loads(buf)
        print("socket %s: answers (vault %s entries, %d bound)" % (sock, status.get("vault_entries"), len(status.get("bound", []))))
    except PermissionError:
        print("socket %s: exists, not reachable by this user (a keeper older than turn 10 has no ACL entry for it: "
              "refresh the keeper, or a new login gives the keeper-clients group; else this uid is not in allowed_uids)" % sock)
    except (OSError, ValueError) as e:
        print("socket %s: exists, no answer (%s)" % (sock, e.__class__.__name__))
else:
    print("socket %s: ABSENT" % sock)

print("\n== probe (which stored keys answer)")
pub = load(os.path.join(RUN, "liveness.json"))
live = (pub or {}).get("services") or (status or {}).get("liveness")
if live:
    if pub:
        print("written %s; calls counted for UTC day %s" % (pub.get("written"), pub.get("day", "-")))
    for svc, e in sorted(live.items()):
        cap = "no ceiling" if e.get("daily_max") is None else e["daily_max"]
        calls = "" if "calls_today" not in e else "  calls today %s of %s" % (e["calls_today"], cap)
        print("  %-14s %-10s status=%s checked=%s%s" % (svc, e.get("liveness"), e.get("probe_status"), e.get("checked_at"), calls))
else:
    print("  no probe results published yet (keeperd v1.1 writes %s at start and after each probe)" % os.path.join(RUN, "liveness.json"))

print("\n== scrubber watch (written by the keeper; the agent cannot erase it)")
w = (pub or {}).get("scrubber") or (status or {}).get("scrubber")
if not w:
    print("  nothing published (a keeper older than turn 11, or /opt/keeper/heartbeat.py missing)")
else:
    print("  last heartbeat %s (%s); never %s, roots %s, databases_enforce %s; heartbeats from other units %s"
          % (w.get("last_heartbeat") or "never", w.get("last_status") or "-", w.get("never"), w.get("roots"), w.get("databases_enforce"), w.get("foreign")))
    if w.get("alarm"):
        print("  ALARM open: %s; still true now: %s. After checking: as root, python3 -I /opt/keeper/heartbeat.py ack"
              % (", ".join(w.get("open") or []), ", ".join(w.get("active") or []) or "none"))
    else:
        print("  no alarm")

print("\n== switched / retired")
sw = load(os.path.join(ST, "switch-state.json")) or {}
if not sw:
    print("  none")
for svc, r in sorted(sw.items()):
    extra = ""
    if r.get("status") == "retired":
        extra = ", sealed backups %d, seal errors %s" % (len(r.get("sealed_backups") or []), r.get("seal_errors", "-"))
    print("  %-14s %-12s check=%s applied=%s retired=%s%s" % (svc, r.get("status"), r.get("check_status", "-"), r.get("applied_at", "-"),
                                                              r.get("retired_at", "-"), extra))

print("\n== scrubber classes (%s)" % CONF)
conf = load(CONF)
if conf is None:
    print("  no config: every class off")
else:
    # turn 22: the effective switch of every class; a class the file does not name shows its shipped default
    defaults = {"transcripts": "off", "logs": "off", "databases": "off", "archives": "off", "forensics": "report"}
    given = conf.get("classes") or {}
    for c in sorted(defaults):
        print("  %-24s %s%s" % (c, given.get(c, defaults[c]), "" if c in given else "  (default)"))
    if conf.get("databases_enforce"):
        print("  databases_enforce: %d" % len(conf["databases_enforce"]))

print("\n== last pass")
ledger = os.path.join(ST, "ledger.tsv")
n, last = 0, "-"
try:
    with open(ledger, encoding="utf-8", errors="replace") as f:
        for line in f:
            n += 1
            last = line.split("\t", 1)[0]
except OSError:
    pass
print("  ledger lines %d, last %s" % (n, last))
# turn 28: the state is a database; the old JSON file stays as it was and would show a frozen time
state = [p for p in (os.path.join(ST, n) for n in ("scrubber-state.db", "scrubber-state.db-wal")) if os.path.exists(p)]
print("  scrubber state written %s" % when(max(state, key=os.path.getmtime) if state else os.path.join(ST, "scrubber-state.json")))
pl = load(os.path.join(ST, "plumber-state.json")) or {}
print("  plumber last run %s" % pl.get("last_run", "never"))
reports = sorted(glob.glob(os.path.join(ST, "reports", "plumber-report-*.md")))
print("  newest plumber report %s" % (reports[-1].replace(os.path.expanduser("~"), "~") if reports else "none"))

print("\n== canaries")
reg = load(os.path.join(ST, "canaries.json")) or {}
cs = reg.get("canaries", [])
now = time.time()
found = sum(1 for c in cs if c.get("result") == "found")
overdue = sum(1 for c in cs if not c.get("closed") and now > c.get("deadline", now + 1))
seen = 0
try:
    with open(ledger, encoding="utf-8", errors="replace") as f:
        seen = sum(1 for line in f if "keeper-canary" in line)
except OSError:
    pass
print("  planted %d, found (closed by the plumber) %d, past deadline and still plain %d; ledger lines naming a canary %d"
      % (len(cs), found, overdue, seen))

print("\n== tickets")
ts = [load(p) or {} for p in glob.glob(os.path.join(ST, "tickets", "*.json"))]
by = {}
for t in ts:
    if t.get("status") == "open":
        by[t.get("rule", "?")] = by.get(t.get("rule", "?"), 0) + 1
print("  open %d of %d%s" % (sum(by.values()), len(ts), "".join("\n    %-28s %d" % kv for kv in sorted(by.items()))))

print("\n== spool / vault")
try:
    print("  spool %s: %d .age files" % (SPOOL, len(glob.glob(os.path.join(SPOOL, "*.age")))))
except OSError:
    print("  spool: not readable")
print("  vault: %s" % ("%s entries (socket)" % status.get("vault_entries") if status else "not reachable from this user"))

print("\n== sealed backups")
try:
    with open(os.path.join(ST, "sealed-backups.jsonl"), encoding="utf-8") as f:
        rows = [json.loads(x) for x in f if x.strip()]
    print("  %d sealed, last %s" % (len(rows), rows[-1]["at"] if rows else "-"))
except OSError:
    print("  none yet")
sys.exit(3 if os.environ.get("KEEPER_DOWN") == "1" else 0)
PY
