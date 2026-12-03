#!/usr/bin/env python3
"""The plumber, part 1 (plan 4.8): the nightly hunt. Standard library + `age` + git.

FOR: everything the 60 s scrubber does not finish or cannot see: (L1) secrets in stores, through the scrubber's own
     adopt/redact path with no time limit; (L2) secrets in config and code that something reads: a ticket, the file is
     NEVER edited; (L3) secrets already pushed (commits on remote-tracking refs): a list for the rotation round;
     (L4) suspects (D3): a masked list for the architect. Then the canary check, and a report of counts only.
DERIVED: 2026-11-28, turn 05. Sorting: scan.py (turn 02/04) classes; redaction: scrubberd.py; canaries: canary.py.
CHANGE: roots, config roots and repositories are in ~/.config/keeper/scrubber.json (keeperconf.py).

Usage
  plumber.py run [--config FILE] [--full] [--since ISO]   one night; exit 0, or 1 when a canary was missed, 3 on error

Outputs (state_dir = ~/.local/state/keeper by default; nothing here holds a value):
  reports/plumber-report-YYYY-MM-DD.md    counts by class, store, rule and writer; canary recall; open tickets
  reports/l3-YYYY-MM-DD.json              repository, commit (12 hex), path, rule
  reports/l4-YYYY-MM-DD.json              location, rule (masked: no character of the value)
  tickets/<id>.json                       one per L2 finding: file, line, rule, proposed verb, opened, status
  plumber/<date>/ledger-*.tsv             scan.py's own ledger of the night (locations, rules, 12-hex digests >= 20 chars)
The cron review turn (install/plumber-review-prompt.txt) reads the report and the tickets only.
"""
import argparse
import datetime
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import adopt  # noqa: E402
import canary  # noqa: E402
import detect  # noqa: E402
import keeperconf  # noqa: E402
import safeout  # noqa: E402
import scan  # noqa: E402
import scrubberd  # noqa: E402

VERBS = [
    (r"openclaw\.json$", "move the value to ~/.openclaw/.env with install/move-config-keys.py; keep an env reference"),
    (r"\.(service|timer)$", "EnvironmentFile= pointing at a 0600 file outside git"),
    (r"\.(sh|py|mjs|js|ts)$", "read the value from the environment or a keeper verb; never a literal"),
    (r"(^|/)\.(bash|zsh)_history$", "history line: delete it from the history file by hand (the architect), then rotate if live"),
    (r".", "move the value out of the file into ~/.openclaw/.env or a keeper verb"),
]


def utc_iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def proposed_verb(path):
    for pat, verb in VERBS:
        if re.search(pat, path):
            return verb
    return VERBS[-1][1]


def line_of(path, byte):
    """1-based line number of a byte offset in a file (config files are small; read once)."""
    try:
        with open(path, "rb") as f:
            return f.read(byte).count(b"\n") + 1
    except OSError:
        return 0


def read_scan_ledgers(out_dir):
    rows = []
    for f in sorted(glob.glob(os.path.join(out_dir, "ledger-*.tsv"))):
        with open(f, encoding="utf-8") as fh:
            for line in fh:
                p = line.rstrip("\n").split("\t")
                if len(p) >= 8:
                    rows.append({"time": p[0], "store": p[1], "location": p[2], "rule": p[3], "class": p[4], "writer": p[5], "digest": p[6], "view": p[7]})
    return rows


def git_l3(repo, since, det, fake=""):
    """Findings in commits reachable from remote-tracking refs, newer than `since`: they reached the remote."""
    try:
        p = subprocess.run(["git", "-C", repo, "log", "--remotes", "-p", "--no-color", "--no-ext-diff", "--since=" + since,
                            "--format=commit %H"], capture_output=True, text=True, errors="replace", timeout=1800)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if p.returncode != 0:
        return None
    out, commit, path = [], "-", "-"
    for line in p.stdout.split("\n"):
        if line.startswith("commit "):
            commit = line[7:19]
            continue
        if line.startswith("+++ b/"):
            path = line[6:]
            continue
        if not line.startswith("+") or line.startswith("+++"):
            continue
        for s in detect.detect(line[1:], det):
            if s["rule"].startswith("d2-") and not (fake and fake in line[1 + s["start"]:1 + s["end"]]):
                out.append({"repo": safeout.safe_path(repo), "commit": commit, "path": safeout.safe_path(path), "rule": s["rule"]})
    return out


def write_text(path, text, mode=0o600):
    if not safeout._clean(text):
        raise safeout.Unsafe("an output of the plumber holds a secret shape")
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def count(rows, key):
    out = {}
    for r in rows:
        out[r[key]] = out.get(r[key], 0) + 1
    return dict(sorted(out.items(), key=lambda kv: (-kv[1], kv[0])))


def table(title, mapping, limit=30):
    lines = ["### %s" % title, ""]
    if not mapping:
        return lines + ["(none)", ""]
    lines += ["| item | count |", "|---|---|"]
    for k, v in list(mapping.items())[:limit]:
        lines.append("| %s | %d |" % (k.replace("|", "/"), v))
    if len(mapping) > limit:
        lines.append("| (%d more) | |" % (len(mapping) - limit))
    return lines + [""]


class Plumber:
    def __init__(self, cfg, clock=time.time, scrubber_seconds=4 * 3600, identity=None):
        self.cfg = cfg
        self.clock = clock
        self.scrubber_seconds = scrubber_seconds
        self.identity = identity  # tests and drills only
        self._adopter = None
        self._det = detect.load_detectors()
        self.counts = {}
        self.state_path = os.path.join(cfg["state_dir"], "plumber-state.json")
        self.state = {"last_run": None, "tickets_seen": {}}
        if os.path.exists(self.state_path):
            with open(self.state_path, encoding="utf-8") as f:
                self.state.update(json.load(f))

    def adopt_l2(self, path, rule):
        """Plan 4.8 L2 (master decision 5, turn 05 review): adopt a COPY of each distinct value of this rule in the file;
        the file is never edited. -> handle ids, or None when nothing could be adopted (no keeper yet, unreadable file).
        The values live in memory only; the ticket keeps the handles."""
        if not os.path.exists(self.cfg["recipients"]):
            self.counts["l2_not_adopted_no_keeper"] = self.counts.get("l2_not_adopted_no_keeper", 0) + 1
            return None
        try:
            if os.path.getsize(path) > 5 * 1024 * 1024:
                return None
            with open(path, encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            return None
        if self._adopter is None:
            self._adopter = adopt.Adopter(self.cfg["spool"], self.cfg["recipients"], identity=self.identity, keeper_socket=self.cfg.get("keeper_socket"))
        fake = self.cfg.get("fake_marker") or ""
        values = []
        for sp in detect.detect(text, self._det):
            v = text[sp["start"]:sp["end"]]
            if sp["rule"] == rule and v not in values and not (fake and fake in v):
                values.append(v)
        hids = []
        for v in values:
            try:
                hids.append(self._adopter.adopt(v, rule, "config-code", status="live"))
            except (adopt.AdoptError, safeout.Unsafe, OSError):
                self.counts["l2_adopt_failed"] = self.counts.get("l2_adopt_failed", 0) + 1
        self.counts["l2_values_adopted"] = self.counts.get("l2_values_adopted", 0) + len(hids)
        return hids

    def run(self, full=False, since=None):
        cfg = self.cfg
        now = self.clock()
        t0 = time.monotonic()
        date = time.strftime("%Y-%m-%d", time.gmtime(now))
        last = self.state.get("last_run")
        if os.path.exists(cfg["kill_switch"]):
            write_text(os.path.join(cfg["state_dir"], "reports", "plumber-report-%s.md" % date),
                       "# Plumber report %s\n\nKill switch is on: nothing was read or changed.\n" % date)
            return 0

        # 1. L1: the scrubber's path, with the night's time budget instead of 45 s
        scfg = dict(cfg, max_seconds=self.scrubber_seconds)
        res = scrubberd.Scrubber(scfg, clock=self.clock, identity=self.identity).run_pass(full=full)

        # 2. the hunt: scan.py over the stores and the config/code roots (its own change tracking)
        out_dir = os.path.join(cfg["state_dir"], "plumber", date)
        os.makedirs(out_dir, mode=0o700, exist_ok=True)
        roots = [r for r in cfg["roots"] + cfg["config_roots"] if os.path.exists(r) and not keeperconf.excluded(cfg, r)]
        argv = ["--out", out_dir, "--state", os.path.join(cfg["state_dir"], "plumber-scan-state.json"), "--raw-limit-mb", "2048", "--no-precount"]
        for r in roots:
            argv += ["--root", r]
        if full:
            argv.append("--full")
        if cfg.get("fake_marker"):
            argv += ["--fake-marker", cfg["fake_marker"]]
        with open(os.devnull, "w") as devnull:
            saved = sys.stdout
            sys.stdout = devnull
            try:
                scan_rc = scan.main(argv)
            finally:
                sys.stdout = saved
        rows = []
        for r in read_scan_ledgers(out_dir):
            r["abs"] = re.split(r"[@#!]", r["location"])[0].replace("~", keeperconf.HOME, 1)
            if not keeperconf.excluded(cfg, r["abs"]):
                rows.append(r)

        def under(path, tops):
            return any(path == t or path.startswith(t.rstrip("/") + "/") for t in tops)

        in_stores = [r for r in rows if under(r["abs"], cfg["roots"])]
        in_config = [r for r in rows if not under(r["abs"], cfg["roots"])]
        # in a store: D2 is L1 (the scrubber's), unless scan.py sorted the file as config that a program reads (L2)
        l1 = [r for r in in_stores if r["rule"].startswith("d2-") and r["class"] != "L2"]
        l2 = [r for r in in_stores if r["rule"].startswith("d2-") and r["class"] == "L2"] + [r for r in in_config if r["rule"].startswith("d2-")]
        l4 = [r for r in rows if r["rule"].startswith("d3-")]

        # 3. L2 tickets (the file is never edited)
        tdir = os.path.join(cfg["state_dir"], "tickets")
        os.makedirs(tdir, mode=0o700, exist_ok=True)
        seen_now = set()
        for r in l2:
            loc = r["location"]
            path, _, rest = loc.partition("@")
            byte = int(re.match(r"\d*", rest).group(0) or 0)
            tid = hashlib.sha256(("%s|%s" % (loc.split("#")[0], r["rule"])).encode()).hexdigest()[:12]
            seen_now.add(tid)
            tp = os.path.join(tdir, tid + ".json")
            old = json.load(open(tp, encoding="utf-8")) if os.path.exists(tp) else {}
            ticket = {"id": tid, "file": path, "line": line_of(path.replace("~", keeperconf.HOME, 1), byte), "rule": r["rule"],
                      "proposed_verb": proposed_verb(path), "opened": old.get("opened", utc_iso(now)), "last_seen": utc_iso(now),
                      "status": "open", "class": "L2"}
            for k in ("adopted", "adopted_at"):
                if k in old:
                    ticket[k] = old[k]
            if "adopted" not in ticket:
                hids = self.adopt_l2(path.replace("~", keeperconf.HOME, 1), r["rule"])
                if hids is not None:
                    ticket["adopted"] = hids
                    ticket["adopted_at"] = utc_iso(now)
            write_text(tp, json.dumps(ticket, indent=1, sort_keys=True) + "\n")
        if full:  # an incremental night re-reads changed files only: there, absence is no evidence a ticket is fixed
            for tp in glob.glob(os.path.join(tdir, "*.json")):
                t = json.load(open(tp, encoding="utf-8"))
                if t.get("status") == "open" and t["id"] not in seen_now:
                    t["status"] = "gone"
                    t["closed"] = utc_iso(now)
                    write_text(tp, json.dumps(t, indent=1, sort_keys=True) + "\n")
        tickets = [json.load(open(p, encoding="utf-8")) for p in glob.glob(os.path.join(tdir, "*.json"))]
        open_t = [t for t in tickets if t.get("status") == "open"]
        old_t = [t for t in open_t if now - datetime.datetime.strptime(t["opened"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp() > 7 * 86400]

        # 4. L3: pushed history since the last night
        since = since or (last or utc_iso(now - 2 * 86400))
        det = detect.load_detectors()
        l3, l3_errors = [], 0
        for repo in cfg["git_repos"]:
            if os.path.isdir(os.path.join(repo, ".git")):
                got = git_l3(repo, since, det, cfg.get("fake_marker") or "")
                if got is None:
                    l3_errors += 1
                else:
                    l3 += got

        # 5. canaries
        cres = canary.check(cfg, clock=self.clock)

        # 6. what the scrubber redacted since the last night (its ledger)
        redacted = []
        if os.path.exists(cfg["ledger"]):
            with open(cfg["ledger"], encoding="utf-8") as f:
                for line in f:
                    p = line.rstrip("\n").split("\t")
                    if len(p) >= 8 and p[7] == "redacted" and (last is None or p[0] > last):
                        redacted.append({"store": p[1], "rule": p[4], "writer": p[6]})

        # 7. outputs
        rdir = os.path.join(cfg["state_dir"], "reports")
        write_text(os.path.join(rdir, "l3-%s.json" % date), json.dumps({"since": since, "entries": l3}, indent=1) + "\n")
        write_text(os.path.join(rdir, "l4-%s.json" % date),
                   json.dumps({"entries": [{"location": r["location"], "rule": r["rule"], "store": r["store"]} for r in l4]}, indent=1) + "\n")
        try:
            with open(cfg["keeper_liveness"], encoding="utf-8") as f:
                probe = json.load(f)
        except (OSError, ValueError):
            probe = None
        probe_rows = sorted((probe or {}).get("services", {}).items())
        repeat_sources = {w: n for w, n in count(redacted, "writer").items() if n >= 2 and w != "-"}
        md = ["# Plumber report %s" % date, "",
              "Generated %s. Counts only; no value, no digest of a short value. Since: %s." % (utc_iso(now), last or "first run"), "",
              "## Summary", "",
              "| what | count |", "|---|---|",
              "| L1 redacted by the scrubber since the last night | %d |" % len(redacted),
              "| L1 still found in stores tonight (inside the 300 s wait, in report mode, or deferred) | %d |" % len(l1),
              "| L2 open tickets (new or still seen tonight: %d) | %d |" % (len(seen_now), len(open_t)),
              "| L2 tickets open more than 7 days | %d |" % len(old_t),
              "| L3 pushed findings since %s | %d |" % (since, len(l3)),
              "| L4 suspects (masked list) | %d |" % len(l4),
              "| L2 values adopted tonight (copies; files untouched) | %d |" % self.counts.get("l2_values_adopted", 0),
              "| canaries found | %d of %d (%d reported in a count-only store, %d pending, %d missed) |" % (cres["found"], cres["due"], cres.get("counted", 0), cres["pending"], len(cres["missed"])),
              "| canaries not reported in time (turn 16) | %d |" % len(cres["overdue"]),
              "| scrubber pass | %s, %s s |" % (res.get("status"), res.get("seconds", 0)),
              "| scan exit | %d |" % scan_rc,
              "| git repositories not readable | %d |" % l3_errors,
              "| plumber seconds | %d |" % int(time.monotonic() - t0),
              "| keeper keys dead (last probe) | %s |" % (sum(1 for _, e in probe_rows if e.get("liveness") == "dead")
                                                         if probe is not None else "no probe file"),
              ""]
        if probe is not None:
            md += ["### Keeper probe (written %s)" % probe.get("written", "?"), "",
                   "| service | key | status | checked |", "|---|---|---|---|"]
            md += ["| %s | %s | %s | %s |" % (str(s).replace("|", "/"), e.get("liveness"), e.get("probe_status"), e.get("checked_at"))
                   for s, e in probe_rows]
            md += [""]
        md += table("L1 redacted, by store", count(redacted, "store"))
        md += table("L1 redacted, by rule", count(redacted, "rule"))
        md += table("L1 redacted, by writer (the same writer twice = a code defect to fix at the source)", count(redacted, "writer"))
        md += table("Repeat leak sources (writer with 2 or more)", repeat_sources)
        md += table("L1 still found, by store", count(l1, "store"))
        md += table("L2 tickets open, by rule", count([{"rule": t["rule"]} for t in open_t], "rule"))
        md += table("L3 pushed, by rule", count(l3, "rule"))
        md += table("L4 suspects, by store", count(l4, "store"))
        md += table("L4 suspects, by rule", count(l4, "rule"))
        md += table("Scrubber counters", {k: v for k, v in sorted(res.get("counts", {}).items())}, limit=80)
        if cres["missed"]:
            md += ["## CANARY MISSED (priority one)", ""] + ["- %s %s" % (m["location"], m["rule"]) for m in cres["missed"]] + [""]
        if cres["overdue"]:
            md += ["## CANARY NOT REPORTED IN TIME (priority one)", ""] + ["- %s %s" % (m["location"], m["rule"]) for m in cres["overdue"]] + [""]
        write_text(os.path.join(rdir, "plumber-report-%s.md" % date), "\n".join(md) + "\n")
        self.state["last_run"] = utc_iso(now)
        write_text(self.state_path, json.dumps(self.state, indent=1) + "\n")
        return 1 if (cres["missed"] or cres["overdue"]) else 0


def send_plumber_heartbeat(cfg, status, seconds):
    """Turn 13: tell the keeper the night's run ended (a missed night becomes its `no_plumber` alarm).
    -> sent | not_counted | no_keeper | refused | error. Never raises: a keeper that is down must not stop the run."""
    kc = scrubberd.keeper_client
    sock = cfg["keeper_socket"] if cfg else kc.SOCKET
    if not os.path.exists(sock):
        return "no_keeper"
    try:
        out = kc.call({"op": "plumber_heartbeat", "status": status, "seconds": int(min(max(seconds, 0), 86400))},
                      sock=sock, timeout=5)
    except kc.KeeperError:
        return "refused"
    except (OSError, ValueError):
        return "error"
    return "sent" if out.get("counted") else "not_counted"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Secret Keeper plumber: the nightly hunt.")
    ap.add_argument("cmd", choices=["run"])
    ap.add_argument("--config")
    ap.add_argument("--full", action="store_true")
    ap.add_argument("--since")
    a = ap.parse_args(argv)
    t0, cfg = time.monotonic(), None
    try:
        cfg = keeperconf.load(a.config)
        stopped = os.path.exists(cfg["kill_switch"])
        rc = Plumber(cfg).run(full=a.full, since=a.since)
        sys.stdout.write("plumber exit=%d report=%s\n" % (rc, safeout.safe_path(os.path.join(cfg["state_dir"], "reports"))))
        status = "stopped" if stopped else {0: "complete", 1: "missed_canary"}.get(rc, "failed")
        sys.stdout.write("plumber heartbeat status=%s\n" % send_plumber_heartbeat(cfg, status, time.monotonic() - t0))
        return rc
    except (keeperconf.ConfigError, safeout.Unsafe, OSError, ValueError) as e:
        sys.stderr.write("STOPPED: %s\n" % e.__class__.__name__)
        sys.stderr.write("plumber heartbeat status=%s\n" % send_plumber_heartbeat(cfg, "failed", time.monotonic() - t0))
        return 3


if __name__ == "__main__":
    sys.exit(main())
