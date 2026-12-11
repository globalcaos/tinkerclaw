"""The keeper's watch on the scrubber (turn 11, lane D), end to end: the real scrubber CLI (`scrubberd.py pass`) sends its
heartbeat over a real keeper socket; the keeper's clock and the caller's systemd unit are injected.

The four silencing moves each have a test where the keeper records it: the timer stopped (no heartbeat), STOP set,
a class lowered to `report`, `never` widened. Also: a heartbeat from outside the scrubber's unit cannot keep the alarm
quiet; only root or the keeper user can acknowledge; tightening needs no ack; nothing the agent wrote reaches the
keeper's files as text. Every key is invented and carries FAKE.
"""
import contextlib
import fcntl
import io
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))
import heartbeat  # noqa: E402
import keeper_client  # noqa: E402
import keeperd  # noqa: E402
import scrubberd  # noqa: E402

FAKE_KEY = "sk-ant-api03-FAKEHEARTBEATFAKEHEARTBEATFAKE1"
FAKE_PATTERN = "*sk-ant-api03-FAKENEVERPATTERNFAKENEVERPATTERN*"
ALL_ENFORCE = {"transcripts": "enforce", "logs": "enforce", "databases": "enforce", "archives": "enforce"}


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-heartbeat-")
        cat = os.path.join(self.tmp, "catalogue.json")
        with open(cat, "w") as f:
            json.dump({"services": {}}, f)
        tokens = os.path.join(self.tmp, "client-tokens")
        with open(tokens, "w") as f:
            f.write("tester FAKE-client-token-0123456789\n")
        self.sock = os.path.join(self.tmp, "k.sock")
        self.kcfg = dict(keeperd.DEFAULTS, state_dir=os.path.join(self.tmp, "kstate"), socket=self.sock, socket_group=None, proxy_port=0,
                         catalogue=cat, client_tokens=tokens, allowed_uids=[os.getuid(), 4242],
                         rules=os.path.join(HERE, "..", "rules", "detectors.json"), liveness_file=os.path.join(self.tmp, "liveness.json"))
        os.makedirs(self.kcfg["state_dir"])
        self.k = keeperd.Keeper(self.kcfg).start()
        self.k.heartbeat.stop()  # the started one runs on the real clock; the tests drive their own
        self.clock = Clock()
        self.unit = heartbeat.UNIT
        self.hb = self.k.heartbeat = heartbeat.Heartbeat(self.k, keeperd.Refused, clock=self.clock, peer_unit=lambda pid: self.unit)
        # the scrubber's side: one clean transcript, every class enforced, the keeper's real socket
        self.stores = os.path.join(self.tmp, "stores", "agents", "main", "sessions")
        os.makedirs(self.stores)
        with open(os.path.join(self.stores, "s.jsonl"), "w") as f:
            f.write(json.dumps({"type": "message", "message": {"role": "user", "content": "hello"}}) + "\n")
        self.rcpt = os.path.join(self.tmp, "recipients.txt")
        with open(self.rcpt, "w") as f:
            # present: enforce stays enforce. Two well-formed, made-up public keys: the scrubber builds its adopter for
            # an enforced read (turn 16: a read that cannot start is reported as not done), and the clean transcript
            # never needs one to encrypt anything
            f.write("# present: enforce stays enforce\n" + "age1" + "fakekeeperrecipient".ljust(58, "q") + "\n"
                    + "age1" + "fakerecoveryrecipient".ljust(58, "q") + "\n")
        self.stop_file = os.path.join(self.tmp, "STOP")
        self.cfgp = os.path.join(self.tmp, "scrubber.json")
        self.write_cfg()

    def tearDown(self):
        self.hb.stop()
        self.k.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_cfg(self, **over):
        c = {"recipients": self.rcpt, "spool": os.path.join(self.tmp, "spool"), "state_dir": os.path.join(self.tmp, "sstate"),
             "backups_dir": os.path.join(self.tmp, "b"), "kill_switch": self.stop_file, "keeper_socket": self.sock,
             "roots": [os.path.join(self.tmp, "stores")], "classes": dict(ALL_ENFORCE), "never": [], "databases_enforce": []}
        c.update(over)
        with open(self.cfgp, "w") as f:
            json.dump(c, f)

    def scrub(self, advance=60):
        """One timer pass through the real CLI. -> its stdout."""
        self.clock.t += advance
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            scrubberd.main(["pass", "--config", self.cfgp])
        return buf.getvalue()

    def ledger(self):
        p = os.path.join(self.kcfg["state_dir"], "ledger.tsv")
        return [ln.split("\t")[1:] for ln in open(p).read().splitlines()] if os.path.exists(p) else []

    def lines(self, kind):
        """The scrubber watch's ledger lines of one kind, as [word, detail]."""
        return [ln[2:] for ln in self.ledger() if ln[:2] == ["scrubber", kind]]

    def alarm(self, kind):
        return self.hb.status()["alarms"].get(kind)

    def liveness(self):
        with open(self.kcfg["liveness_file"]) as f:
            return json.load(f)["scrubber"]


class TestFourMoves(Base):
    def test_timer_stopped_is_recorded(self):
        self.assertIn("heartbeat status=sent", self.scrub())
        self.assertEqual(self.lines("baseline")[0][0], "first")
        self.clock.t += heartbeat.STALE_SECONDS - 1
        self.hb.tick()
        self.assertIsNone(self.alarm("no_heartbeat"), "inside the window: quiet")
        self.clock.t += 2
        self.hb.tick()
        self.assertTrue(self.alarm("no_heartbeat")["active"])
        self.assertEqual(self.lines("no_heartbeat")[-1][0], "on")
        self.assertIn("no_heartbeat", self.liveness()["active"])
        self.assertTrue(self.liveness()["alarm"])
        # the timer comes back: the alarm stops being active but stays open, with its times, until an ack
        self.scrub()
        a = self.alarm("no_heartbeat")
        self.assertFalse(a["active"])
        self.assertEqual(a["times"], 1)
        self.assertEqual(self.lines("no_heartbeat")[-1][0], "off")
        self.assertEqual(self.liveness()["open"], ["no_heartbeat"])
        self.assertEqual(keeper_client.call({"op": "scrubber_ack"}, sock=self.sock)["closed"], ["no_heartbeat"])
        self.assertFalse(self.liveness()["alarm"])

    def test_stop_set_is_recorded_and_still_stops_at_once(self):
        self.scrub()
        open(self.stop_file, "w").close()
        out = self.scrub()
        # killed = run_pass returned before reading any store (that STOP blocks a due redaction is
        # scrubber/test_scrubberd.py test_kill_switch_stops_everything, on an injected clock); the counters are empty
        self.assertIn("pass status=killed", out)
        self.assertIn("## counts\n\n", out)
        self.assertIn("heartbeat status=sent", out)
        self.assertTrue(self.alarm("stop_set")["active"])
        self.assertEqual(self.lines("stop_set")[-1], ["on", "STOP"])
        self.assertEqual(self.hb.status()["last_status"], "stopped")
        # STOP set and the timer stopped too: still seen
        self.clock.t += heartbeat.STALE_SECONDS + 1
        self.hb.tick()
        self.assertEqual(self.liveness()["active"], ["no_heartbeat", "stop_set"])

    def test_class_lowered_is_recorded(self):
        self.scrub()
        self.write_cfg(classes=dict(ALL_ENFORCE, transcripts="report"))
        self.scrub()
        a = self.alarm("class_lowered")
        self.assertTrue(a["active"])
        self.assertEqual(a["detail"], "transcripts:enforce>report")
        self.assertEqual(self.lines("class_lowered")[-1], ["on", "transcripts:enforce>report"])
        self.assertEqual(self.liveness()["modes"]["transcripts"], "report")
        # back to enforce: no longer active, still open until an ack
        self.write_cfg()
        self.scrub()
        self.assertFalse(self.alarm("class_lowered")["active"])
        self.assertIn("class_lowered", self.liveness()["open"])

    def test_never_widened_is_recorded_as_a_hash_only(self):
        self.scrub()
        self.write_cfg(never=[FAKE_PATTERN])
        self.scrub()
        self.assertEqual(self.alarm("never_widened")["detail"], "never:+1")
        self.assertEqual(self.lines("never_widened")[-1], ["on", "never:+1"])
        self.assertEqual(self.liveness()["never"], 1)
        keeper_files = ""
        for dp, _, names in os.walk(self.tmp):
            if dp.startswith(os.path.join(self.tmp, "kstate")) or dp == self.tmp:
                for n in names:
                    if n in ("ledger.tsv", "scrubber-heartbeat.json", "liveness.json"):
                        keeper_files += open(os.path.join(dp, n)).read()
        self.assertIn("never_widened", keeper_files)
        self.assertNotIn("FAKENEVERPATTERN", keeper_files, "the agent's text never reaches the keeper's files")


class TestWatch(Base):
    def test_a_heartbeat_from_another_unit_keeps_nothing_quiet(self):
        self.scrub()
        self.unit = "bash-1234.scope"  # a shell or a chat worker sending a good-looking heartbeat
        for _ in range(12):
            self.assertIn("heartbeat status=not_counted", self.scrub())
        self.hb.tick()
        self.assertTrue(self.alarm("no_heartbeat")["active"], "12 minutes of forged heartbeats from a shell: still stale")
        st = self.hb.status()
        self.assertEqual(st["foreign"], 12)
        self.assertEqual(len(self.lines("foreign")), 1, "one ledger line per hour, not one per forged heartbeat")

    def test_only_root_or_the_keeper_user_acknowledges(self):
        self.scrub()
        self.write_cfg(classes=dict(ALL_ENFORCE, logs="off"))
        self.scrub()
        with self.assertRaises(keeperd.Refused) as e:
            self.k.rpc({"op": "scrubber_ack"}, 4242)  # an allowed client uid: the agent's
        self.assertEqual(e.exception.status, 403)
        self.assertEqual(self.lines("ack")[-1], ["refused", "uid=4242"])
        self.assertTrue(self.alarm("class_lowered")["active"])
        # the keeper user (this test's own uid plays it) through the CLI: the lowered mode becomes the baseline
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(heartbeat.main(["ack", "--socket", self.sock]), 0)
        self.assertIn("closed: class_lowered", buf.getvalue())
        self.assertEqual(self.hb.status()["baseline"]["modes"]["logs"], "off")
        self.scrub()
        self.assertIsNone(self.alarm("class_lowered"))

    def test_tightening_moves_the_baseline_up_without_an_ack(self):
        self.write_cfg(classes=dict(ALL_ENFORCE, transcripts="report"), never=["*/a/*", "*/b/*"])
        self.scrub()
        self.write_cfg(never=["*/a/*"])  # transcripts raised to enforce, one never pattern removed
        self.scrub()
        self.assertEqual(self.hb.status()["alarms"], {})
        self.assertEqual(self.lines("baseline")[-1], ["raised", "transcripts:report>enforce,never:2>1"])
        self.write_cfg(classes=dict(ALL_ENFORCE, transcripts="report"), never=["*/a/*", "*/b/*"])  # back down: loosening
        self.scrub()
        self.assertEqual(self.alarm("class_lowered")["detail"], "transcripts:enforce>report")
        self.assertEqual(self.alarm("never_widened")["detail"], "never:+1")

    def test_other_loosenings(self):
        self.write_cfg(databases_enforce=[os.path.join(self.tmp, "a.sqlite")])
        self.scrub()
        self.write_cfg(databases_enforce=[], roots=[], wait_seconds=10 ** 9)
        self.scrub()
        self.assertEqual(self.alarm("class_lowered")["detail"], "databases_enforce:-1")
        self.assertEqual(self.alarm("never_widened")["detail"], "roots:-1")
        self.assertEqual(self.alarm("config_changed")["detail"], "switches")

    def test_a_missing_recipients_file_counts_as_report(self):
        self.scrub()
        os.remove(self.rcpt)
        self.scrub()
        self.assertEqual(self.alarm("class_lowered")["detail"],
                         "transcripts:enforce>report,logs:enforce>report,databases:enforce>report,archives:enforce>report")

    def test_a_code_change_is_reported(self):
        self.scrub()
        real = scrubberd.code_hash
        scrubberd.code_hash = lambda: "0123456789ab"
        try:
            self.scrub()
        finally:
            scrubberd.code_hash = real
        self.assertEqual(self.alarm("config_changed")["detail"], "code")

    def test_a_config_that_does_not_load_is_heard_at_once(self):
        self.scrub()
        with open(self.cfgp, "w") as f:
            f.write("{not json")
        self.clock.t += 60
        live = scrubberd.keeper_client.SOCKET
        scrubberd.keeper_client.SOCKET = self.sock  # no config = the default socket; NEVER the live keeper in a test
        try:
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(scrubberd.main(["pass", "--config", self.cfgp]), 3)
        finally:
            scrubberd.keeper_client.SOCKET = live
        self.assertEqual(self.hb.status()["last_status"], "config_error")
        self.clock.t += heartbeat.STALE_SECONDS
        self.hb.tick()
        self.assertTrue(self.alarm("no_heartbeat")["active"], "a config_error heartbeat is not a live scrubber")

    def test_the_lock_held_for_hours_is_an_alarm(self):
        self.scrub()
        os.makedirs(os.path.join(self.tmp, "sstate"), exist_ok=True)
        with open(os.path.join(self.tmp, "sstate", "scrubber.lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertIn("pass status=busy", self.scrub())
            for _ in range(9):
                self.scrub(advance=3600)
        self.assertTrue(self.alarm("lock_held")["active"])
        self.assertIsNone(self.alarm("no_heartbeat"), "busy passes still prove the timer runs")

    def test_bad_heartbeats_are_refused_and_keep_nothing(self):
        good = scrubberd.heartbeat_payload(scrubberd.keeperconf.load(self.cfgp), {"status": "complete"})
        for bad in ({"modes": dict(good["modes"], logs="whatever")}, {"never": ["not-a-hash " + FAKE_KEY]},
                    {"status": "fine"}, {"stop": "no"}, {"pass_time": FAKE_KEY}):
            with self.assertRaises(keeper_client.KeeperError):
                keeper_client.call(dict(good, **bad), sock=self.sock)
        self.assertIsNone(self.hb.status()["baseline"])
        self.assertNotIn("FAKEHEARTBEAT", open(os.path.join(self.kcfg["state_dir"], "ledger.tsv")).read())

    def test_alarms_survive_a_keeper_restart(self):
        self.scrub()
        open(self.stop_file, "w").close()
        self.scrub()
        again = heartbeat.Heartbeat(self.k, keeperd.Refused, clock=self.clock, peer_unit=lambda pid: self.unit)
        self.assertTrue(again.status()["alarms"]["stop_set"]["active"])
        self.assertEqual(again.status()["baseline"]["modes"], dict(ALL_ENFORCE, forensics="report"))  # turn 22: shipped default

    def test_status_and_liveness_carry_names_and_counts(self):
        self.scrub()
        st = keeper_client.status(sock=self.sock)["scrubber"]
        self.assertEqual(st["last_status"], "complete")
        self.assertEqual(st["unit"], "keeper-scrubber.service")
        live = self.liveness()
        self.assertEqual(sorted(live), ["active", "alarm", "backlog_files", "canaries_live", "canaries_overdue", "databases_enforce", "due",
                                        "foreign", "hot_lag", "last_heartbeat", "last_status", "modes", "never", "open",
                                        "plumber_canaries_live", "plumber_last_ok", "plumber_status", "poisoned", "quota_blocked",
                                        "roots", "sweep_age", "sweep_ok", "unconfirmed"])  # plumber: turn 13; coverage: turn 16; live: turn 29
        for k in ("canaries_live", "canaries_overdue", "due", "hot_lag", "poisoned", "sweep_age"):
            self.assertTrue(live[k] is None or (isinstance(live[k], int) and not isinstance(live[k], bool)), k)
        self.assertEqual(oct(os.stat(self.kcfg["liveness_file"]).st_mode & 0o777), "0o644")

    def test_no_keeper_no_call(self):
        self.write_cfg(keeper_socket=os.path.join(self.tmp, "absent.sock"))
        self.assertIn("heartbeat status=no_keeper", self.scrub())


class TestCoverage(Base):
    """Turn 16: a pass reports how far its sweep is; the keeper opens `sweep_stale` and `canary_overdue` on its own limits."""

    def send(self, advance=60, **cover):
        import keeperconf
        self.clock.t += advance
        res = {"status": "complete", "time": "2027-01-15T08:00:00Z", "seconds": 1.0, "sweep_age_seconds": 60,
               "hot_lag_seconds": 0, "due": 0, "poisoned": 0, "canaries_overdue": 0}
        res.update(cover)
        payload = scrubberd.heartbeat_payload(keeperconf.load(self.cfgp), res)
        for k in [k for k, v in cover.items() if v == "absent"]:
            payload.pop({"sweep_age_seconds": "sweep_age", "hot_lag_seconds": "hot_lag"}.get(k, k), None)
        return keeper_client.call(payload, sock=self.sock)

    def test_a_real_pass_reports_its_coverage(self):
        self.scrub()
        live = self.liveness()
        self.assertEqual(live["due"], 0)
        self.assertEqual(live["poisoned"], 0)
        self.assertIsInstance(live["sweep_age"], int)
        self.assertEqual(live["canaries_overdue"], 0)
        self.assertIsNotNone(live["sweep_ok"])
        self.assertIsNone(self.alarm("sweep_stale"))

    def test_an_old_sweep_a_long_lag_or_a_set_aside_file_opens_sweep_stale(self):
        self.send()
        self.assertIsNone(self.alarm("sweep_stale"))
        self.send(sweep_age_seconds=heartbeat.SWEEP_STALE + 1)
        self.assertEqual(self.alarm("sweep_stale")["detail"], "sweep_age>%ds" % heartbeat.SWEEP_STALE)
        self.send()
        self.assertFalse(self.alarm("sweep_stale")["active"], "good coverage again: still open, no longer active")
        self.send(hot_lag_seconds=heartbeat.HOT_LAG_STALE + 1, due=7)
        self.assertEqual(self.alarm("sweep_stale")["detail"], "hot_lag>%ds" % heartbeat.HOT_LAG_STALE)
        self.assertEqual(self.liveness()["due"], 7)
        self.send(poisoned=1)
        self.assertEqual(self.alarm("sweep_stale")["detail"], "files_set_aside")
        self.assertIn("sweep_stale", self.liveness()["active"])
        on = [d for w, d in self.lines("sweep_stale") if w in ("on", "now")]
        self.assertEqual(len(on), 3, "one ledger line per change of cause, none per pass")

    def test_coverage_never_reported_opens_sweep_stale_after_the_limit(self):
        # an old scrubber (or a forger) that sends no coverage at all keeps everything else quiet, not this
        self.send(sweep_age_seconds="absent", hot_lag_seconds="absent", due="absent", poisoned="absent", canaries_overdue="absent")
        self.hb.tick()
        self.assertIsNone(self.alarm("sweep_stale"), "inside the limit: quiet")
        for _ in range(heartbeat.SWEEP_STALE // 600 + 1):
            self.send(advance=600, sweep_age_seconds="absent", hot_lag_seconds="absent", due="absent", poisoned="absent",
                      canaries_overdue="absent")
        self.assertTrue(self.alarm("sweep_stale")["active"])
        self.assertEqual(self.alarm("sweep_stale")["detail"], "coverage_unreported")
        self.assertIsNone(self.alarm("no_heartbeat"), "the heartbeats themselves came")

    def test_no_full_round_for_the_whole_limit_is_stale(self):
        self.send(sweep_age_seconds=None)
        self.hb.tick()
        self.assertIsNone(self.alarm("sweep_stale"), "a first round still running is not an alarm yet")
        self.send(advance=heartbeat.SWEEP_STALE + 1, sweep_age_seconds=None)
        self.assertEqual(self.alarm("sweep_stale")["detail"], "no_good_cover_%ds" % heartbeat.SWEEP_STALE)

    def test_an_overdue_canary_is_an_alarm_the_same_pass(self):
        self.send(canaries_overdue=2)
        self.assertTrue(self.alarm("canary_overdue")["active"])
        self.assertEqual(self.liveness()["canaries_overdue"], 2)
        self.send(canaries_overdue=0)
        self.assertFalse(self.alarm("canary_overdue")["active"])
        self.assertIn("canary_overdue", self.liveness()["open"], "stays open until an ack")

    def test_turn19_quota_blocked_and_unconfirmed_open_alarms(self):
        self.send(quota_blocked=heartbeat.QUOTA_STALE - 1)
        self.assertIsNone(self.alarm("quota_blocked"))
        self.send(quota_blocked=heartbeat.QUOTA_STALE + 1)
        self.assertTrue(self.alarm("quota_blocked")["active"])
        self.send(unconfirmed=5)
        self.assertIsNone(self.alarm("unconfirmed"), "not at once: the scrubber confirms them in the background")
        self.send(advance=heartbeat.UNCONFIRMED_STALE + 1, unconfirmed=4)
        self.assertTrue(self.alarm("unconfirmed")["active"])
        self.send(unconfirmed=0)
        self.assertFalse(self.alarm("unconfirmed")["active"])

    def test_turn19_a_failed_or_stale_spool_check_is_an_alarm(self):
        p = os.path.join(self.kcfg["state_dir"], "spool-check.json")
        self.send()
        self.assertIsNone(self.alarm("spool_check"), "no check has run: no alarm")
        with open(p, "w") as f:
            json.dump({"checked": 10, "failed": 2, "time": self.clock.t}, f)
        self.send()
        self.assertEqual(self.alarm("spool_check")["detail"], "failed 2 of 10")
        with open(p, "w") as f:
            json.dump({"checked": 10, "failed": 0, "time": self.clock.t}, f)
        self.send()
        self.assertFalse(self.alarm("spool_check")["active"])
        self.send(advance=heartbeat.SPOOL_CHECK_STALE + 1)
        self.assertTrue(self.alarm("spool_check")["active"])

    def test_turn29_the_live_count_is_kept_and_shown(self):
        self.send(canaries_live=4)
        self.assertEqual(self.liveness()["canaries_live"], 4)
        self.send(canaries_live="absent")  # a scrubber from before turn 29
        self.assertIsNone(self.liveness()["canaries_live"], "absent = unknown")
        self.assertIsNotNone(self.liveness()["sweep_ok"], "still a good pass")

    def test_turn29_no_live_canary_opens_no_alarm(self):
        self.send(canaries_live=0)
        live = self.liveness()
        self.assertEqual(live["canaries_live"], 0)
        self.assertEqual(live["open"], [], "the count is shown only: the alarm rules are unchanged")

    def test_turn29_a_real_pass_sends_the_live_count(self):
        self.scrub()
        self.assertEqual(self.liveness()["canaries_live"], 0, "no registry: no canary is live")

    def test_turn29_bad_live_counts_are_refused_like_the_other_cover_keys(self):
        for bad in (-1, True, "3", 2.0, heartbeat.COVER_MAX + 1):
            self.clock.t += 60
            with self.assertRaises(keeper_client.KeeperError, msg=repr(bad)):
                self.send(canaries_live=bad)
        self.assertIsNone(self.hb.status()["last"])

    def test_bad_coverage_values_are_refused(self):
        for bad in (-1, True, "12", 1.5, 10**12):
            self.clock.t += 60
            with self.assertRaises(keeper_client.KeeperError, msg=repr(bad)):
                self.send(hot_lag_seconds=bad)
        self.assertIsNone(self.hb.status()["last"])


if __name__ == "__main__":
    unittest.main()
