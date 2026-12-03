#!/usr/bin/env python3
"""keeper-config: the ONE way to change /etc/keeper/keeperd.json (turn 19).

FOR: on 2026-11-29 a hand edit of keeperd.json (two keys the daemon refused) took the keeper down for 6 h 8 min and
     nothing noticed. This command makes a change that cannot leave the keeper down: it checks the new file with the
     daemon's own start-up check, restarts, watches /healthz, and puts the old file back by itself on any failure.
RUN (root, from the root-owned copy):
  python3 -I /opt/keeper/keeper-config.py get [KEY]
  python3 -I /opt/keeper/keeper-config.py set KEY VALUE     VALUE is JSON (64, true, "text", [1000]); else a string
  python3 -I /opt/keeper/keeper-config.py unset KEY
Steps of set/unset: 1. write the new file beside the old one; 2. `keeperd.py check-config` on it as the keeper user
(refused: nothing changes, no restart, exit 2); 3. back up the old file (keeperd.json.bak-<UTC time>, kept); 4. put
the new file in place; 5. restart; 6. poll /healthz and the unit for --wait seconds (30); 7. on failure put the backup
back, restart, poll again: exit 3 with the keeper back up, exit 4 if it is still down (then the backup path is printed).
Exit 0: changed and healthy.
"""
import argparse
import datetime
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
import urllib.request

LIVE = "/etc/keeper/keeperd.json"


def say(msg):
    print("keeper-config: %s" % msg, flush=True)


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_beside(path, obj, stamp):
    tmp = "%s.new-%s" % (path, stamp)
    st = os.stat(path)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, st.st_mode & 0o777)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1, sort_keys=True)
        f.write("\n")
    if os.geteuid() == 0:
        os.chown(tmp, st.st_uid, st.st_gid)
    return tmp


def run(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)


def healthy(url, unit_cmd, wait):
    """True once /healthz answers 200 (and the unit check, if any, passes) within `wait` seconds."""
    end = time.monotonic() + wait
    while time.monotonic() < end:
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                if r.status == 200 and (not unit_cmd or run(unit_cmd).returncode == 0):
                    return True
        except OSError:
            pass
        time.sleep(1)
    return False


def main(argv=None):
    ap = argparse.ArgumentParser(description="change keeperd.json safely (turn 19)")
    ap.add_argument("cmd", choices=["get", "set", "unset"])
    ap.add_argument("key", nargs="?")
    ap.add_argument("value", nargs="?")
    ap.add_argument("--config", default=LIVE)
    here = os.path.dirname(os.path.abspath(__file__))
    ap.add_argument("--check-cmd", default="runuser -u keeper -- /usr/bin/python3 -I %s/keeperd.py check-config --config {file}" % here)
    ap.add_argument("--restart-cmd", default="systemctl reset-failed keeper.service; systemctl restart keeper.service")
    ap.add_argument("--unit-cmd", default="systemctl is-active --quiet keeper.service")
    ap.add_argument("--wait", type=float, default=30)
    a = ap.parse_args(argv)
    if a.config == LIVE and os.geteuid() != 0:
        say("run as root")
        return 2
    cur = load(a.config)
    if a.cmd == "get":
        print(json.dumps(cur.get(a.key) if a.key else cur, indent=1, sort_keys=True))
        return 0
    if not a.key or (a.cmd == "set" and a.value is None):
        ap.error("%s needs KEY%s" % (a.cmd, " VALUE" if a.cmd == "set" else ""))
    new = dict(cur)
    if a.cmd == "set":
        try:
            new[a.key] = json.loads(a.value)
        except ValueError:
            new[a.key] = a.value
    elif a.key not in new:
        say("%s is not set; nothing to do" % a.key)
        return 0
    else:
        del new[a.key]
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    tmp = write_beside(a.config, new, stamp)
    r = run(a.check_cmd.format(file=shlex.quote(tmp)))
    if r.returncode != 0:
        os.remove(tmp)
        say("REFUSED by the keeper's own check, nothing changed, no restart: %s" % (r.stdout + r.stderr).strip()[-300:])
        return 2
    backup = "%s.bak-%s" % (a.config, stamp)
    shutil.copy2(a.config, backup)
    os.replace(tmp, a.config)
    say("%s %s; backup %s; restarting" % (a.cmd, a.key, backup))
    run(a.restart_cmd)
    url = "http://127.0.0.1:%d/healthz" % int(new.get("proxy_port", 18921))
    if healthy(url, a.unit_cmd, a.wait):
        say("OK: the keeper answers on %s with the new config" % url)
        return 0
    say("the keeper did not come back within %ds: putting the backup back" % a.wait)
    shutil.copy2(backup, a.config + ".restore")
    os.replace(a.config + ".restore", a.config)
    run(a.restart_cmd)
    old_url = "http://127.0.0.1:%d/healthz" % int(cur.get("proxy_port", 18921))
    if healthy(old_url, a.unit_cmd, a.wait):
        say("RESTORED: the old config is back and the keeper answers; the change was NOT applied")
        return 3
    say("KEEPER DOWN even with the old config: look at `journalctl -u keeper -n 50`; the old file is %s" % backup)
    return 4


if __name__ == "__main__":
    sys.exit(main())
