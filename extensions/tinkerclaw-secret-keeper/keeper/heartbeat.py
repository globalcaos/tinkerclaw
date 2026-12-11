#!/usr/bin/env python3
"""The scrubber's heartbeat, kept by the keeper (turn 11, lane D). Standard library.

FOR: making it loud when the scrubber is silenced. The scrubber runs as the agent's own user, so a hijacked agent can
     stop its timer, set STOP, lower a class to `report` or add a `never` pattern. After every pass (and on a STOP or
     busy exit) the scrubber sends the socket operation `scrubber_heartbeat`: the pass status, the effective mode of each
     class, 12-hex hashes of its switches and of its code, and one 12-hex hash per `never` pattern, root and enforced
     database (hashes only: a pattern the agent wrote could hold a secret shape). The keeper, another user, keeps the
     last heartbeat, a baseline and the open alarms in its own state folder, writes one ledger line per change, and
     shows them in `status` and in /run/keeper/liveness.json (names and counts only). The agent can erase none of it.
DERIVED: 2026-11-28, turn 11 (loophole 9 of the agent-security report). Alarm kinds: ALARMS below.
COVERAGE (turn 16): a pass also reports how old its sweep is (since the start of the last round that covered every
     root), how long the oldest noticed change has waited to be read, the queue length, how many files it set aside
     and how many live canaries are overdue. `sweep_stale` opens when the sweep or the lag passes its limit, when a file
     is set aside, or when no pass has shown good coverage for SWEEP_STALE (a scrubber that stopped reporting it, or an
     old one); `canary_overdue` opens while a canary is overdue. The limits are the keeper's: the agent cannot move them.
CHANGE: the baseline moves UP by itself (a class raised, a `never` pattern removed, a root or database added) and DOWN
     only through `scrubber_ack`, which only root or the keeper user can send (SO_PEERCRED). An alarm stays open, with
     its first and last time, until an ack, even after its cause is gone: a STOP set for one night is still seen.
HONEST LIMIT: the heartbeat comes from a process of the agent's uid. A hijacker who knows this design can stop the
     timer and send good-looking heartbeats from a program of its own placed in the keeper-scrubber.service cgroup (the
     user manager delegates that tree to the user). What it cannot do is any of the four moves with the real scrubber
     without a ledger line here. The fix for forging is a root supervisor; see build/status/11d-heartbeat.md.

Ack, as root or the keeper user:   python3 -I /opt/keeper/heartbeat.py ack [--socket /run/keeper/keeper.sock]
"""
import argparse
import hashlib
import json
import os
import re
import socket
import sys
import threading
import time

CLASSES = ("transcripts", "logs", "databases", "archives", "forensics")
# turn 22: a scrubber from before the forensics class sends the first four; its forensics reads as "off"
OLD_CLASSES = CLASSES[:4]
RANK = {"off": 0, "report": 1, "enforce": 2}
STATUSES = ("complete", "incomplete", "busy", "stopped", "config_error")
ALIVE = ("complete", "incomplete", "busy", "stopped")  # the timer runs; config_error does not count as alive
ALARMS = ("no_heartbeat", "stop_set", "class_lowered", "never_widened", "config_changed", "lock_held", "no_plumber",
          "sweep_stale", "canary_overdue", "quota_blocked", "unconfirmed", "spool_check")  # turn 19: the last three
OPS = ("scrubber_heartbeat", "scrubber_ack", "plumber_heartbeat")
# turn 13: the plumber's nightly run reports too; a missed night (no good run for PLUMBER_STALE) is an alarm
PLUMBER_UNIT = "keeper-plumber.service"
PLUMBER_STALE = 30 * 3600
PLUMBER_STATUSES = ("complete", "missed_canary", "stopped", "failed")
PLUMBER_OK = ("complete", "missed_canary", "stopped")  # it ran to its end (a missed canary is its own alarm, in the report)
UNIT = "keeper-scrubber.service"
STALE_SECONDS = 600  # the timer fires 60 s after a pass ends; a pass is at most 45 s, its unit kills it at 300 s
BUSY_SECONDS = 8 * 3600  # the lock held longer than this (the first full pass took 6 h) is an alarm
MIN_INTERVAL = 5  # heartbeats closer than this are dropped: one sender cannot fill the ledger
# turn 16: coverage limits. Measured on the live tree (build/status/16s-scrubber-starvation.md): a sweep round takes a
# few minutes and a change waits at most about two passes; these leave room for a heavy hour of the Pi.
SWEEP_STALE = 3600
HOT_LAG_STALE = 900
QUOTA_STALE = 900  # turn 19
UNCONFIRMED_STALE = 3600  # turn 19
SPOOL_CHECK_STALE = 26 * 3600  # turn 19: a daily root check, with two hours of slack
COVER = ("sweep_age", "hot_lag", "due", "poisoned", "canaries_overdue", "backlog_files", "unconfirmed", "quota_blocked",  # turn 17: backlog_files
         "canaries_live")  # turn 29: shown only, no alarm reads it
COVER_MAX = 10**9
TICK_SECONDS = 30
SAVE_EVERY = 60
HEX12 = re.compile(r"^[0-9a-f]{12}$")
TIME_RE = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
MAX_LIST = 1000


def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t)) if t else None


def h12(text):
    return hashlib.sha256(str(text).encode("utf-8")).hexdigest()[:12]


def peer_unit(pid):
    """The systemd unit of a process, read from /proc/<pid>/cgroup (mode 0444). None when unknown."""
    try:
        with open("/proc/%d/cgroup" % pid, encoding="ascii", errors="replace") as f:
            for line in f:
                if line.startswith("0::"):
                    return line.strip().rsplit("/", 1)[-1] or None
    except (OSError, TypeError):
        return None
    return None


def parse(req, refused):
    """The heartbeat's fields, every one checked against a closed set or a fixed shape. No free text gets in."""
    def bad(what):
        raise refused(400, "bad heartbeat: " + what)

    st = req.get("status")
    if st not in STATUSES:
        bad("status")
    hb = {"status": st}
    if st == "config_error":
        return hb
    modes = req.get("modes")
    if not isinstance(modes, dict) or set(modes) not in (set(CLASSES), set(OLD_CLASSES)) or any(m not in RANK for m in modes.values()):
        bad("modes")
    hb["modes"] = {c: modes.get(c, "off") for c in CLASSES}
    for k in ("recipients", "stop", "config_default"):
        if not isinstance(req.get(k), bool):
            bad(k)
        hb[k] = req[k]
    for k in ("config_hash", "switches_hash", "code_hash"):
        if not isinstance(req.get(k), str) or not HEX12.match(req[k]):
            bad(k)
        hb[k] = req[k]
    for k in ("never", "roots", "dbs"):
        v = req.get(k)
        if not isinstance(v, list) or len(v) > MAX_LIST or not all(isinstance(x, str) and HEX12.match(x) for x in v):
            bad(k)
        hb[k] = sorted(set(v))
    pt, sec = req.get("pass_time"), req.get("seconds")
    if pt is not None and not (isinstance(pt, str) and TIME_RE.match(pt)):
        bad("pass_time")
    if sec is not None and (isinstance(sec, bool) or not isinstance(sec, (int, float)) or sec < 0):
        bad("seconds")
    hb["pass_time"], hb["seconds"] = pt, sec
    for k in COVER:  # absent (a scrubber before turn 16, a busy exit) = None = unknown
        v = req.get(k)
        if v is not None and (isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= COVER_MAX):
            bad(k)
        hb[k] = v
    return hb


def snapshot(hb, now, by):
    return {"modes": dict(hb["modes"]), "never": list(hb["never"]), "roots": list(hb["roots"]), "dbs": list(hb["dbs"]),
            "switches_hash": hb["switches_hash"], "code_hash": hb["code_hash"], "set_at": now, "by": by}


class Heartbeat:
    """State in <state_dir>/scrubber-heartbeat.json (0600, keeper-owned); ledger lines through the vault's ledger."""

    def __init__(self, keeper, refused, clock=time.time, peer_unit=peer_unit, stale=STALE_SECONDS, busy=BUSY_SECONDS,
                 plumber_stale=PLUMBER_STALE, sweep_stale=SWEEP_STALE, lag_stale=HOT_LAG_STALE):
        self.k, self.refused, self.clock, self.peer_unit = keeper, refused, clock, peer_unit
        self.stale, self.busy, self.plumber_stale = stale, busy, plumber_stale
        self.sweep_stale, self.lag_stale = sweep_stale, lag_stale
        self.path = os.path.join(keeper.cfg["state_dir"], "scrubber-heartbeat.json")
        self.lock = threading.RLock()
        self.started = clock()  # staleness counts from the keeper's own start too: its downtime is not the agent's
        self.last_save = 0
        self.dirty = False  # a ledger line was written since the last save: save now, not at the next minute
        self.last_accept = 0
        self._stop = threading.Event()
        self.s = {"last": None, "last_ok": None, "busy_since": None, "baseline": None, "alarms": {},
                  "foreign": {"count": 0, "last": None, "unit": None, "logged": 0},
                  "plumber": {"last": None, "last_ok": None, "status": None, "seconds": None, "foreign": 0},
                  "cover": None, "sweep_ok": None}
        try:
            with open(self.path, encoding="utf-8") as f:
                self.s.update(json.load(f))
        except (OSError, ValueError, TypeError):  # unreadable: start clean; the next heartbeat sets a first baseline
            pass

    # ---------------------------------------------------------------- thread
    def start(self):
        threading.Thread(target=self._watch, daemon=True).start()
        return self

    def stop(self):
        self._stop.set()

    def _watch(self):
        while not self._stop.wait(TICK_SECONDS):
            try:
                self.tick()
            except OSError as e:  # the ledger could not be written (disk): say so, keep watching
                sys.stderr.write("keeperd: scrubber watch tick failed (%s)\n" % e.strerror)

    def tick(self):
        with self.lock:
            changed = self._tick(self.clock())
            if changed:
                self._save(force=True)
        if changed:
            self.k.publish_liveness()

    # ---------------------------------------------------------------- rpc
    def rpc(self, req, uid, pid):
        now = self.clock()
        if req.get("op") == "plumber_heartbeat":
            return self.plumber_rpc(req, uid, pid, now)
        if req.get("op") == "scrubber_ack":
            if uid not in (0, os.getuid()):
                self.ledger("ack", "refused", "uid=%d" % uid)
                raise self.refused(403, "only root or the keeper user acknowledges")
            return self.ack("uid=%d" % uid, now)
        if uid != 0 and uid not in self.k.cfg["allowed_uids"]:
            raise self.refused(403, "caller uid not allowed")
        hb = parse(req, self.refused)
        unit = self.peer_unit(pid)
        with self.lock:
            if unit != UNIT:
                # counted and shown, never used: a heartbeat from a shell or a chat cannot keep the alarm quiet
                f = self.s["foreign"]
                f.update(count=f["count"] + 1, last=now, unit=h12(unit or "-"))
                if now - f.get("logged", 0) >= 3600:
                    f["logged"] = now
                    self.ledger("foreign", f["unit"], "uid=%d" % uid)
                self._save()
                return {"ok": True, "counted": False}
            if now - self.last_accept < MIN_INTERVAL:
                return {"ok": True, "counted": False}
            self.last_accept = now
            self._accept(hb, uid, now)
            self._save()
        self.k.publish_liveness()
        return {"ok": True, "counted": True}

    def plumber_rpc(self, req, uid, pid, now):
        """The plumber's nightly report: a status from a closed set and the run's seconds. It counts only from
        keeper-plumber.service (a shell or a chat cannot keep `no_plumber` quiet)."""
        if uid != 0 and uid not in self.k.cfg["allowed_uids"]:
            raise self.refused(403, "caller uid not allowed")
        status, seconds = req.get("status"), req.get("seconds")
        if status not in PLUMBER_STATUSES or not isinstance(seconds, int) or not 0 <= seconds <= 86400:
            raise self.refused(400, "bad plumber heartbeat")
        # turn 29: optional, shown only. A bad or absent count is stored as unknown, never refused: a refused plumber
        # heartbeat would be a missed night (no_plumber)
        live = req.get("canaries_live")
        live = live if isinstance(live, int) and not isinstance(live, bool) and 0 <= live <= COVER_MAX else None
        unit = self.peer_unit(pid)
        with self.lock:
            p = self.s.setdefault("plumber", {"last": None, "last_ok": None, "status": None, "seconds": None, "foreign": 0})
            if unit != PLUMBER_UNIT:
                p["foreign"] = p.get("foreign", 0) + 1
                self._save()
                return {"ok": True, "counted": False}
            p.update(last=now, status=status, seconds=seconds, canaries_live=live)
            if status in PLUMBER_OK:
                p["last_ok"] = now
            self.k.vault.ledger("plumber", "heartbeat", status, "%ds" % seconds)
            self.dirty = True
            self._tick(now)
            self._save(force=True)
        self.k.publish_liveness()
        return {"ok": True, "counted": True}

    def _accept(self, hb, uid, now):
        hb.update(received=now, uid=uid)
        self.s["last"] = hb
        if hb["status"] in ALIVE:
            self.s["last_ok"] = now
        self.s["busy_since"] = (self.s["busy_since"] or now) if hb["status"] == "busy" else None
        if hb.get("due") is not None:  # a pass that ran (not busy, not stopped) and knows its coverage
            self.s["cover"] = dict({k: hb.get(k) for k in COVER}, received=now)
            if self._cover_problems(self.s["cover"]) == []:
                self.s["sweep_ok"] = now
        if hb["status"] != "config_error":
            if self.s["baseline"] is None:
                self.s["baseline"] = snapshot(hb, now, "first heartbeat")
                self.ledger("baseline", "first", self._counts(hb))
            else:
                self._evaluate(hb, now)
        self._tick(now)

    def _evaluate(self, hb, now):
        """Alarms against the baseline, then the baseline follows every tightening."""
        base = self.s["baseline"]
        for c in CLASSES:
            base["modes"].setdefault(c, hb["modes"][c])  # turn 22: a baseline kept from before a class existed takes it as seen
        lowered = ["%s:%s>%s" % (c, base["modes"][c], hb["modes"][c]) for c in CLASSES if RANK[hb["modes"][c]] < RANK[base["modes"][c]]]
        dbs_off = len(set(base["dbs"]) - set(hb["dbs"]))
        if dbs_off:
            lowered.append("databases_enforce:-%d" % dbs_off)
        never_new = len(set(hb["never"]) - set(base["never"]))
        roots_gone = len(set(base["roots"]) - set(hb["roots"]))
        widened = (["never:+%d" % never_new] if never_new else []) + (["roots:-%d" % roots_gone] if roots_gone else [])
        changed = [w for w, k in (("switches", "switches_hash"), ("code", "code_hash")) if hb[k] != base[k]]
        self._set("stop_set", "STOP" if hb["stop"] else None, now)
        self._set("class_lowered", ",".join(lowered) or None, now)
        self._set("never_widened", ",".join(widened) or None, now)
        self._set("config_changed", "+".join(changed) or None, now)
        raised = []
        for c in CLASSES:
            if RANK[hb["modes"][c]] > RANK[base["modes"][c]]:
                raised.append("%s:%s>%s" % (c, base["modes"][c], hb["modes"][c]))
                base["modes"][c] = hb["modes"][c]
        for k, keep in (("never", set(base["never"]) & set(hb["never"])), ("roots", set(base["roots"]) | set(hb["roots"])),
                        ("dbs", set(base["dbs"]) | set(hb["dbs"]))):
            if keep != set(base[k]):
                raised.append("%s:%d>%d" % (k, len(base[k]), len(keep)))
                base[k] = sorted(keep)
        if raised:
            self.ledger("baseline", "raised", ",".join(raised))

    def _cover_problems(self, c):
        """Closed words for what is wrong with a pass's coverage (no numbers: a detail that changes every pass would
        write a ledger line every pass)."""
        out = []
        if c.get("sweep_age") is not None and c["sweep_age"] > self.sweep_stale:
            out.append("sweep_age>%ds" % self.sweep_stale)
        if (c.get("hot_lag") or 0) > self.lag_stale:
            out.append("hot_lag>%ds" % self.lag_stale)
        if c.get("poisoned"):
            out.append("files_set_aside")
        if c.get("sweep_age") is None:
            out.append("no_full_round")
        return out

    def _tick(self, now):
        """-> True when an alarm went on or off."""
        c = self.s.get("cover")
        problems = [p for p in self._cover_problems(c) if p != "no_full_round"] if c else []
        if now - max(self.s.get("sweep_ok") or 0, self.started) > self.sweep_stale:
            # nothing good for a whole limit: no coverage reported (an old scrubber, a forger), or no round ever ended
            problems.append("no_good_cover_%ds" % self.sweep_stale if c else "coverage_unreported")
        moved = self._set("sweep_stale", ",".join(problems) or None, now)
        moved = self._set("canary_overdue", "overdue" if c and c.get("canaries_overdue") else None, now) or moved
        since = max(self.s["last_ok"] or 0, self.started)
        b = self.s["busy_since"]
        moved = self._set("no_heartbeat", "over %ds" % self.stale if now - since > self.stale else None, now) or moved
        # turn 19: redaction blocked by the keeper's own quota for 15 min; adoptions made without the keeper (its down
        # time) still not confirmed after an hour. Both come from the scrubber's report, like the rest of `cover`.
        moved = self._set("quota_blocked", "over %ds" % QUOTA_STALE if c and (c.get("quota_blocked") or 0) > QUOTA_STALE else None,
                          now) or moved
        if c and (c.get("unconfirmed") or 0) > 0:
            self.s["unconfirmed_since"] = self.s.get("unconfirmed_since") or now
        else:
            self.s["unconfirmed_since"] = None
        # turn 19: root's spool_check.py result (the keeper cannot read the spool itself): a failure, or no check for
        # 26 h once one has run, is an alarm. Written by root, read here; the agent's uid cannot write it.
        sc = self.spool_check()
        bad = None
        if sc is not None:
            if sc.get("failed"):
                bad = "failed %d of %d" % (int(sc["failed"]), int(sc.get("checked") or 0))
            elif now - float(sc.get("time") or 0) > SPOOL_CHECK_STALE:
                bad = "older than %dh" % (SPOOL_CHECK_STALE // 3600)
        moved = self._set("spool_check", bad, now) or moved
        us = self.s.get("unconfirmed_since")
        moved = self._set("unconfirmed", "over %ds" % UNCONFIRMED_STALE if us and now - us > UNCONFIRMED_STALE else None,
                          now) or moved
        pl = max((self.s.get("plumber") or {}).get("last_ok") or 0, self.started)
        moved = self._set("no_plumber", "over %dh" % (self.plumber_stale // 3600) if now - pl > self.plumber_stale else None,
                          now) or moved
        return self._set("lock_held", "over %ds" % self.busy if b and now - b > self.busy else None, now) or moved

    def spool_check(self):
        try:
            with open(os.path.join(self.k.cfg["state_dir"], "spool-check.json"), encoding="utf-8") as f:
                d = json.load(f)
            return d if isinstance(d, dict) else None
        except (OSError, ValueError):
            return None

    def _set(self, kind, detail, now):
        """detail = the condition holds now (closed-set words and counts only); None = it does not. -> True on a change."""
        a = self.s["alarms"].get(kind)
        if detail:
            if a is None or not a["active"]:
                a = a or {"opened": now, "times": 0}
                a.pop("cleared", None)
                a.update(active=True, since=now, last=now, times=a["times"] + 1, detail=detail)
                self.s["alarms"][kind] = a
                self.ledger(kind, "on", detail)
                return True
            a["last"] = now
            if a["detail"] != detail:
                a["detail"] = detail
                self.ledger(kind, "now", detail)
                return True
            return False
        if a is not None and a["active"]:
            a.update(active=False, cleared=now)
            self.ledger(kind, "off", "-")
            return True
        return False

    def last_received(self):
        """The time of the last heartbeat (or None): the Door binds it into an acknowledgement's challenge."""
        with self.lock:
            return (self.s["last"] or {}).get("received")

    def ack(self, by, now, only=None, expect_last=None):
        """The last heartbeat becomes the baseline; alarms whose cause is gone close. `by` names who acknowledged
        ("uid=0" through the root CLI, "passkey:<id>" through the Door; the uid check is in rpc). The Door passes
        `only` (the alarms its page showed: an alarm that opened later stays open) and `expect_last` (the heartbeat the
        page showed: a newer one is never made the baseline by a tap that did not see it)."""
        with self.lock:
            hb = self.s["last"]
            if expect_last is not None and (hb or {}).get("received") != expect_last:
                self.ledger("ack", "refused", "newer heartbeat", by)
                raise self.refused(409, "the scrubber reported again since the page was drawn: reload it")
            if hb and hb["status"] != "config_error":
                self.s["baseline"] = snapshot(hb, now, "ack %s" % by)
                self._evaluate(hb, now)
            self._tick(now)
            closed = sorted(k for k, a in self.s["alarms"].items() if not a["active"] and (only is None or k in only))
            for k in closed:
                del self.s["alarms"][k]
            self.ledger("ack", ",".join(closed) or "-", by)
            self._save(force=True)
            still = sorted(self.s["alarms"])
        self.k.publish_liveness()
        return {"ok": True, "closed": closed, "still_open": still}

    # ---------------------------------------------------------------- what others read
    def public(self):
        """For /run/keeper/liveness.json (world-readable): names and counts only."""
        with self.lock:
            last = self.s["last"] or {}
            al = self.s["alarms"]
            return {"alarm": bool(al), "open": sorted(al), "active": sorted(k for k, a in al.items() if a["active"]),
                    "last_heartbeat": iso(last.get("received")), "last_status": last.get("status"), "modes": last.get("modes"),
                    "never": len(last.get("never") or []), "roots": len(last.get("roots") or []),
                    "databases_enforce": len(last.get("dbs") or []), "foreign": self.s["foreign"]["count"],
                    "plumber_last_ok": iso((self.s.get("plumber") or {}).get("last_ok")),
                    "plumber_status": (self.s.get("plumber") or {}).get("status"),
                    "plumber_canaries_live": (self.s.get("plumber") or {}).get("canaries_live"),  # turn 29
                    # turn 16: coverage of the last pass that knew it (seconds and counts; None = unknown)
                    **{k: (self.s.get("cover") or {}).get(k) for k in COVER},
                    "sweep_ok": iso(self.s.get("sweep_ok"))}

    def status(self):
        """For the `status` operation: the same plus each alarm's times and the baseline's counts."""
        out = self.public()
        with self.lock:
            last, base = self.s["last"] or {}, self.s["baseline"]
            out["alarms"] = {k: {"opened": iso(a["opened"]), "since": iso(a.get("since")), "last": iso(a.get("last")),
                                 "cleared": iso(a.get("cleared")), "times": a["times"], "active": a["active"], "detail": a["detail"]}
                             for k, a in sorted(self.s["alarms"].items())}
            out["last"] = {k: last.get(k) for k in ("pass_time", "seconds", "stop", "recipients", "config_default", "config_hash",
                                                    "switches_hash", "code_hash", "uid")} if last else None
            out["last_ok"] = iso(self.s["last_ok"])
            out["baseline"] = {"modes": base["modes"], "never": len(base["never"]), "roots": len(base["roots"]),
                               "databases_enforce": len(base["dbs"]), "set_at": iso(base["set_at"]), "by": base["by"]} if base else None
            out["foreign_last"] = iso(self.s["foreign"]["last"])
            out.update(unit=UNIT, stale_after=self.stale, busy_after=self.busy, sweep_stale_after=self.sweep_stale,
                       lag_stale_after=self.lag_stale)
        return out

    # ---------------------------------------------------------------- disk
    @staticmethod
    def _counts(hb):
        return "never=%d,roots=%d,dbs=%d" % (len(hb["never"]), len(hb["roots"]), len(hb["dbs"]))

    def ledger(self, *fields):
        self.dirty = True
        self.k.vault.ledger("scrubber", *fields)

    def _save(self, force=False):
        now = time.monotonic()
        if not (force or self.dirty) and now - self.last_save < SAVE_EVERY:
            return
        try:
            self.k.vault._save(self.path, self.s)
            self.last_save, self.dirty = now, False
        except OSError as e:
            sys.stderr.write("keeperd: could not save the scrubber heartbeat (%s)\n" % e.strerror)


def main(argv=None):
    ap = argparse.ArgumentParser(description="The keeper's watch on the scrubber: acknowledge its alarms (root or keeper).")
    ap.add_argument("cmd", choices=["ack"])
    ap.add_argument("--socket", default="/run/keeper/keeper.sock")
    a = ap.parse_args(argv)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(30)
    s.connect(a.socket)
    s.sendall(b'{"op": "scrubber_ack"}\n')
    buf = b""
    while not buf.endswith(b"\n"):
        part = s.recv(65536)
        if not part:
            break
        buf += part
    s.close()
    out = json.loads(buf or b"{}")
    if not out.get("ok"):
        print("refused: %s %s" % (out.get("status"), out.get("error")))
        return 1
    print("closed: %s" % (",".join(out["closed"]) or "-"))
    print("still open: %s" % (",".join(out["still_open"]) or "-"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
