"""Tests for git-gate.py in scratch repositories with real hooks. The hooks exist only in the throwaway repos."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, "git-gate.py")
NO_EXEMPT = "--fake-marker ZZZNEVER"  # the corpus style values carry FAKE; turn the exception off to see a refusal

P_ANT = "sk-ant-api03-FAKEGATEFAKEGATEFAKEGATE"  # d2-anthropic
P_GH = "ghp_" + "FAKEGATEFAKEGATEFAKEGATEFAKEGATEFAKE"  # d2-github-token
P_STRIPE = "sk_live_" + "FAKEGATEFAKEGATEFAKEGATE"  # d2-stripe-live
P_PASS = "FAKEgatepass99"  # d3-en-password-colon
PLANTS = [P_ANT, P_GH, P_STRIPE, P_PASS]


class Repo:
    def __init__(self, tmp, name="work"):
        self.dir = os.path.join(tmp, name)
        os.makedirs(self.dir)
        self.env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull, "GIT_TERMINAL_PROMPT": "0"}
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "t")
        self.git("config", "user.email", "t@example.invalid")

    def git(self, *args, input=None, check=False):
        p = subprocess.run(["git", "-C", self.dir, *args], input=input, capture_output=True, text=True, env=self.env)
        if check:
            assert p.returncode == 0, p.stderr
        return p

    def write(self, name, text, mode="w"):
        with open(os.path.join(self.dir, name), mode) as f:
            f.write(text)

    def hook(self, name, extra=""):
        path = os.path.join(self.dir, ".git", "hooks", name)
        with open(path, "w") as f:
            f.write('#!/bin/sh\nexec %s -I %s %s %s "$@"\n' % (sys.executable, GATE, name, extra))
        os.chmod(path, 0o755)

    def allowlist(self, entries):
        self.write(".git-gate-allowlist.json", json.dumps({"entries": entries}))

    def staged(self):
        return sorted(self.git("diff", "--cached", "--name-only").stdout.split())

    def head_files(self):
        return sorted(self.git("show", "--name-only", "--format=", "HEAD").stdout.split())

    def status(self):
        return sorted(self.git("status", "--porcelain").stdout.splitlines())


class GateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-gate-")
        self.repo = Repo(self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def assert_no_plant(self, text):
        self.assertNotIn("FAKE", text)
        for p in PLANTS:
            self.assertNotIn(p, text)

    # ---------------------------------------------------------------- pre-commit
    def test_mixed_staging_on_an_unborn_branch_commits_the_clean_files_only(self):
        r = self.repo
        r.hook("pre-commit", NO_EXEMPT)
        r.allowlist([{"path": "allow.txt", "rule": "d2-github-token", "ticket": "SK-1", "expires": "2999-01-01"},
                     {"path": "expired.txt", "ticket": "SK-2", "expires": "2000-01-01"}])
        r.write("ok.txt", "hello\n")
        r.write("bad.txt", "k = %s\n" % P_ANT)
        r.write("warn.txt", "password: %s\n" % P_PASS)
        r.write("allow.txt", "t = %s\n" % P_GH)
        r.write("expired.txt", "s = %s\n" % P_STRIPE)
        r.git("add", "-A")
        c = r.git("commit", "-m", "c1")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual(r.head_files(), [".git-gate-allowlist.json", "allow.txt", "ok.txt", "warn.txt"])  # add -A staged the list too
        self.assertIn("?? bad.txt", r.status())
        self.assertIn("?? expired.txt", r.status())
        err = c.stderr
        self.assertIn("BLOCKED path=bad.txt rule=d2-anthropic line=1", err)
        self.assertIn("BLOCKED path=expired.txt rule=d2-stripe-live", err)
        self.assertIn("allowlist-expired path=expired.txt", err)
        self.assertIn("allowed path=allow.txt rule=d2-github-token line=1 ticket=SK-1", err)
        self.assertIn("suspect path=warn.txt rule=d3-en-password-colon", err)
        self.assertIn("summary staged=6 unstaged=2 kept=4", err)
        self.assert_no_plant(err + c.stdout)

    def test_a_modified_file_that_gets_a_secret_is_unstaged_and_the_edit_is_kept(self):
        r = self.repo
        r.write("ok.txt", "hello\n")
        r.git("add", "ok.txt", check=True)
        r.git("commit", "-q", "-m", "c0", check=True)
        r.hook("pre-commit", NO_EXEMPT)
        r.write("ok.txt", "hello\nk = %s\n" % P_ANT)
        r.git("add", "ok.txt", check=True)
        c = r.git("commit", "-m", "c1")
        self.assertNotEqual(c.returncode, 0)
        self.assertIn("nothing left to commit", c.stderr)
        self.assertEqual(r.git("rev-list", "--count", "HEAD").stdout.strip(), "1")
        self.assertEqual(r.staged(), [])
        self.assertIn(P_ANT, open(os.path.join(r.dir, "ok.txt")).read())  # the working tree edit is untouched
        self.assert_no_plant(c.stderr)

    def test_the_gate_reads_what_is_staged_not_the_working_tree(self):
        r = self.repo
        r.hook("pre-commit", NO_EXEMPT)
        r.write("ok.txt", "hello\n")
        r.git("add", "ok.txt", check=True)
        r.write("ok.txt", "hello\nk = %s\n" % P_ANT)  # an unstaged edit
        c = r.git("commit", "-m", "c1")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual(r.head_files(), ["ok.txt"])
        self.assertEqual(r.git("show", "HEAD:ok.txt").stdout, "hello\n")

    def test_strict_makes_suspects_block(self):
        r = self.repo
        r.hook("pre-commit", NO_EXEMPT + " --strict")
        r.write("ok.txt", "hello\n")
        r.write("warn.txt", "password: %s\n" % P_PASS)
        r.git("add", "-A")
        c = r.git("commit", "-m", "c1")
        self.assertEqual(c.returncode, 0)
        self.assertEqual(r.head_files(), ["ok.txt"])
        self.assertIn("BLOCKED path=warn.txt rule=d3-en-password-colon", c.stderr)

    def test_report_only_never_unstages(self):
        r = self.repo
        r.hook("pre-commit", NO_EXEMPT + " --report-only")
        r.write("bad.txt", "k = %s\n" % P_ANT)
        r.git("add", "-A")
        c = r.git("commit", "-m", "c1")
        self.assertEqual(c.returncode, 0)
        self.assertEqual(r.head_files(), ["bad.txt"])
        self.assertIn("BLOCKED path=bad.txt", c.stderr)

    def test_a_value_with_the_fake_marker_passes_by_default(self):
        r = self.repo
        r.hook("pre-commit")
        r.write("corpus.json", '{"text": "%s"}\n' % P_ANT)
        r.git("add", "-A")
        c = r.git("commit", "-m", "c1")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual(r.head_files(), ["corpus.json"])

    def test_a_binary_file_is_not_scanned_and_is_counted(self):
        r = self.repo
        r.hook("pre-commit", NO_EXEMPT)
        r.write("blob.bin", b"\x00\x01".decode("latin-1") + P_ANT + "\n")
        r.write("ok.txt", "hi\n")
        r.git("add", "-A")
        c = r.git("commit", "-m", "c1")
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertEqual(r.head_files(), ["blob.bin", "ok.txt"])
        self.assertIn("not-scanned count=1", c.stderr)

    def test_a_broken_allowlist_stops_the_gate_and_the_commit(self):
        r = self.repo
        r.hook("pre-commit", NO_EXEMPT)
        for bad in ("{not json", json.dumps({"entries": [{"path": "x.txt"}]}), json.dumps({"entries": "x"})):
            r.write(".git-gate-allowlist.json", bad)
            r.write("ok.txt", "hello\n")
            r.git("add", "ok.txt")
            c = r.git("commit", "-m", "c1")
            self.assertNotEqual(c.returncode, 0)
            self.assertIn("stopped", c.stderr)
            self.assertIn("nothing was allowed", c.stderr)

    # ---------------------------------------------------------------- pre-push
    def remote(self):
        bare = os.path.join(self.tmp, "remote.git")
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", bare], check=True, env=self.repo.env)
        self.repo.git("remote", "add", "origin", bare, check=True)
        return bare

    def test_pre_push_refuses_a_pushed_commit_with_a_secret_and_lists_it_without_the_value(self):
        r = self.repo
        self.remote()
        r.hook("pre-push", NO_EXEMPT)
        r.write("clean.txt", "hello\n")
        r.git("add", "-A")
        r.git("commit", "-q", "-m", "clean", check=True)
        ok = r.git("push", "origin", "main")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        r.write("conf.txt", "k = %s\n" % P_ANT)
        r.git("add", "-A")
        r.git("commit", "-q", "--no-verify", "-m", "leaky", check=True)
        bad = r.git("push", "origin", "main")
        self.assertNotEqual(bad.returncode, 0)
        self.assertRegex(bad.stderr, r"BLOCKED digest=[0-9a-f]{12} path=conf.txt rule=d2-anthropic line=1")
        self.assertIn("push refused", bad.stderr)
        self.assert_no_plant(bad.stderr)
        r.allowlist([{"path": "conf.txt", "rule": "d2-anthropic", "ticket": "SK-9", "expires": "2999-01-01"}])
        again = r.git("push", "origin", "main")
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn("allowed path=conf.txt", again.stderr)

    def test_pre_push_of_a_new_branch_scans_only_what_the_remote_lacks(self):
        r = self.repo
        self.remote()
        r.hook("pre-push", NO_EXEMPT)
        r.write("a.txt", "hello\n")
        r.git("add", "-A")
        r.git("commit", "-q", "-m", "a", check=True)
        r.git("push", "-q", "origin", "main", check=True)
        r.git("checkout", "-q", "-b", "feature", check=True)
        r.write("b.txt", "k = %s\n" % P_ANT)
        r.git("add", "-A")
        r.git("commit", "-q", "--no-verify", "-m", "b", check=True)
        bad = r.git("push", "origin", "feature")
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn("path=b.txt", bad.stderr)
        self.assertNotIn("path=a.txt", bad.stderr)

    def test_pre_push_report_only_lets_the_push_go(self):
        r = self.repo
        self.remote()
        r.hook("pre-push", NO_EXEMPT + " --report-only")
        r.write("conf.txt", "k = %s\n" % P_ANT)
        r.git("add", "-A")
        r.git("commit", "-q", "--no-verify", "-m", "leaky", check=True)
        p = r.git("push", "origin", "main")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("BLOCKED", p.stderr)


if __name__ == "__main__":
    unittest.main()
