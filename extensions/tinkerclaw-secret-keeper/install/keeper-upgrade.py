#!/usr/bin/env python3
"""keeper-upgrade: install a reviewed commit of the keeper (code, rules and, with --catalogue, the catalogue) so that a
failure cannot leave the keeper down (2026-11-29).

FOR: step 41's route (stage one full commit id, run ITS installer) restarts the keeper with the new code, and nothing
     put the old code back when the new one did not come up: the 04:14-10:22 outage of 2026-11-29 was a config change
     with the same shape. This is that route with the master's rule built in: check first with the daemon's own check,
     back up, install, restart, poll /healthz for 30 s, and on failure put the previous commit (and catalogue) back.
RUN (root): python3 -I /opt/keeper/bin/keeper-upgrade.py <40-hex commit> [--catalogue]
  1. The installed commit is read from /opt/keeper/MANIFEST: without one there is nothing to fall back to (exit 2).
  2. Stage the commit with /opt/keeper/bin/keeper-stage.py (or reuse /root/keeper-stage/<commit> if it is there).
  3. Copy the staged keeper code, detect.py, the rules (and the catalogue) into a fresh root-owned folder and run
     `keeperd.py check-config` from there AS THE KEEPER USER against the live config with those rules (and that
     catalogue): refused = nothing changed, no restart (exit 2).
  4. --catalogue: back up /etc/keeper/catalogue.json (catalogue.json.bak-<UTC time>, kept).
  5. Run the staged installer (it copies the code into /opt/keeper and restarts the keeper); --catalogue: put the new
     catalogue in place (0644 root) and restart.
  6. Poll /healthz and the unit for --wait seconds (30). Exit 0: installed and healthy.
  7. Failure: the catalogue backup back, the previous commit's stage installed again (its installer restarts), poll
     again: exit 3 with the keeper back up on the old commit, exit 4 if it is still down (the paths are printed).
Prints paths, commit ids and the check's verdict, never a value. Every command can be replaced for scratch tests.
"""
import argparse
import datetime
import glob
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")


def say(msg):
    print("keeper-upgrade: %s" % msg, flush=True)


def run(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)


def healthy(url, unit_cmd, wait):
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


def installed_commit(opt):
    try:
        with open(os.path.join(opt, "MANIFEST"), encoding="utf-8") as f:
            first = f.readline().split()
    except OSError:
        return None
    return first[1] if len(first) == 2 and first[0] == "commit" and COMMIT_RE.match(first[1]) else None


def stage(a, commit):
    """-> the staged folder, or None (the stager's error is printed)."""
    dest = os.path.join(a.stage_dir, commit)
    if os.path.isdir(dest):
        say("reusing the stage %s" % dest)
        return dest
    r = run(a.stage_cmd.format(repo=shlex.quote(a.repo), commit=commit, dest=shlex.quote(a.stage_dir)))
    if r.returncode != 0 or not os.path.isdir(dest):
        say("STAGE FAILED for %s: %s" % (commit, (r.stdout + r.stderr).strip()[-300:]))
        return None
    return dest


def check(a, s, live_cfg):
    """The daemon's own start-up check on the staged code, rules and (with --catalogue) catalogue. -> (ok, text)."""
    tmp = tempfile.mkdtemp(prefix="keeper-upgrade-check-")
    try:
        os.chmod(tmp, 0o755)  # the keeper user reads it; only root writes it
        for f in glob.glob(os.path.join(s, "keeper", "*.py")) + [os.path.join(s, "scrubber", "detect.py")]:
            shutil.copyfile(f, os.path.join(tmp, os.path.basename(f)))
        shutil.copyfile(os.path.join(s, "rules", "detectors.json"), os.path.join(tmp, "detectors.json"))
        with open(live_cfg, encoding="utf-8") as f:
            cfg = json.load(f)
        cfg["rules"] = os.path.join(tmp, "detectors.json")
        if a.catalogue:
            shutil.copyfile(os.path.join(s, "keeper", "catalogue.json"), os.path.join(tmp, "catalogue.json"))
            cfg["catalogue"] = os.path.join(tmp, "catalogue.json")
        with open(os.path.join(tmp, "keeperd.json"), "w", encoding="utf-8") as f:
            json.dump(cfg, f)
        for n in os.listdir(tmp):
            os.chmod(os.path.join(tmp, n), 0o644)
        r = run(a.check_cmd.format(code=shlex.quote(tmp), file=shlex.quote(os.path.join(tmp, "keeperd.json"))))
        return r.returncode == 0, (r.stdout + r.stderr).strip()[-300:]
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def put_catalogue(src, live):
    """Atomic, 0644, root-owned (a scratch run keeps the caller as owner)."""
    tmp = live + ".in"
    shutil.copyfile(src, tmp)
    os.chmod(tmp, 0o644)
    if os.geteuid() == 0:
        os.chown(tmp, 0, 0)
    os.replace(tmp, live)


def main(argv=None):
    ap = argparse.ArgumentParser(description="install a reviewed keeper commit, back by itself on failure")
    ap.add_argument("commit")
    ap.add_argument("--catalogue", action="store_true", help="also install the commit's keeper/catalogue.json")
    ap.add_argument("--repo", default="/home/user/src/tinkerclaw")
    ap.add_argument("--stage-dir", default="/root/keeper-stage")
    ap.add_argument("--opt", default="/opt/keeper")
    ap.add_argument("--config", default="/etc/keeper/keeperd.json")
    ap.add_argument("--live-catalogue", default="/etc/keeper/catalogue.json")
    ap.add_argument("--stage-cmd", default="/usr/bin/python3 -I /opt/keeper/bin/keeper-stage.py {repo} {commit} {dest}")
    ap.add_argument("--check-cmd", default="runuser -u keeper -- /usr/bin/python3 -I {code}/keeperd.py check-config --config {file}")
    ap.add_argument("--install-cmd", default="bash {stage}/install/keeper-daemon-install.sh")
    ap.add_argument("--restart-cmd", default="systemctl reset-failed keeper.service; systemctl restart keeper.service")
    ap.add_argument("--unit-cmd", default="systemctl is-active --quiet keeper.service")
    ap.add_argument("--wait", type=float, default=30)
    a = ap.parse_args(argv)
    if not COMMIT_RE.match(a.commit):
        say("the commit must be the full 40-hex id from the review")
        return 2
    if a.config == "/etc/keeper/keeperd.json" and os.geteuid() != 0:
        say("run as root")
        return 2
    prev = installed_commit(a.opt)
    if prev is None:
        say("REFUSED: %s/MANIFEST names no installed commit, so there is nothing to fall back to" % a.opt)
        return 2
    if prev == a.commit and not a.catalogue:
        say("%s is installed already; nothing to do" % prev)
        return 0
    with open(a.config, encoding="utf-8") as f:
        port = int(json.load(f).get("proxy_port", 18921))
    url = "http://127.0.0.1:%d/healthz" % port
    s = stage(a, a.commit)
    if s is None:
        return 2
    ok, text = check(a, s, a.config)
    if not ok:
        say("REFUSED by the keeper's own check, nothing changed, no restart: %s" % text)
        return 2
    say("check-config on the staged code%s: ok" % (" and catalogue" if a.catalogue else ""))
    backup = None
    if a.catalogue:
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup = "%s.bak-%s" % (a.live_catalogue, stamp)
        shutil.copy2(a.live_catalogue, backup)
        say("catalogue backup %s" % backup)
    r = run(a.install_cmd.format(stage=shlex.quote(s)))
    say("installer of %s exit %d" % (a.commit, r.returncode))
    if r.returncode == 0 and a.catalogue:
        put_catalogue(os.path.join(s, "keeper", "catalogue.json"), a.live_catalogue)
        run(a.restart_cmd)
    if r.returncode == 0 and healthy(url, a.unit_cmd, a.wait):
        say("OK: %s installed%s; the keeper answers on %s (was %s)" % (a.commit, " with its catalogue" if a.catalogue else "", url, prev))
        return 0
    say("the keeper did not come back within %ds on %s: putting %s back" % (a.wait, a.commit, prev))
    if backup:
        put_catalogue(backup, a.live_catalogue)
    sp = stage(a, prev)
    if sp is not None:
        r2 = run(a.install_cmd.format(stage=shlex.quote(sp)))
        say("installer of %s exit %d" % (prev, r2.returncode))
    if backup and sp is None:
        run(a.restart_cmd)
    if healthy(url, a.unit_cmd, a.wait):
        say("RESTORED: %s and the old catalogue are back and the keeper answers; the upgrade was NOT applied" % prev)
        return 3
    say("KEEPER DOWN even on %s: look at `journalctl -u keeper -n 50`; catalogue backup %s" % (prev, backup or "-"))
    return 4


if __name__ == "__main__":
    sys.exit(main())
