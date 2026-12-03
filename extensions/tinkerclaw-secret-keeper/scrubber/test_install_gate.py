"""install-git-gate.sh / uninstall-git-gate.sh on a scratch repository that already has a core.hooksPath with its own
pre-commit and post-commit (the shape of ~/.openclaw/workspace on the Pi). FAKE values; the marker is switched for
the test so the gate blocks them."""
import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
INSTALL = os.path.join(os.path.dirname(HERE), "install")
GATE = os.path.join(HERE, "git-gate.py")
KEY = "ghp_" + "FAKEGATEINSTALLFAKEGATEINSTALLFAKE12"


def sh(*a, cwd=None, check=True, inp=None):
    return subprocess.run(list(a), cwd=cwd, capture_output=True, text=True, check=check, input=inp)


def git(repo, *a, check=True):
    return sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a, cwd=repo, check=check)


class TestGateInstall(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-gate-")
        self.repo = os.path.join(self.tmp, "repo")
        sh("git", "init", "-q", self.repo)
        self.old = os.path.join(self.tmp, "shared-hooks")
        os.makedirs(self.old)
        for name in ("pre-commit", "post-commit"):
            p = os.path.join(self.old, name)
            with open(p, "w") as f:
                f.write("#!/bin/sh\ntouch %s/ran-%s\n" % (self.tmp, name))
            os.chmod(p, 0o755)
        git(self.repo, "config", "--local", "core.hooksPath", self.old)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def install(self):
        return sh("bash", os.path.join(INSTALL, "install-git-gate.sh"), self.repo, "--gate", GATE, "--fake-marker", "NOT-THE-MARKER")

    def test_blocks_file_chains_old_hooks_and_uninstalls(self):
        self.install()
        self.install()  # idempotent
        with open(os.path.join(self.repo, "secret.txt"), "w") as f:
            f.write("token " + KEY + "\n")
        with open(os.path.join(self.repo, "clean.txt"), "w") as f:
            f.write("nothing\n")
        git(self.repo, "add", "secret.txt", "clean.txt")
        r = git(self.repo, "commit", "-q", "-m", "c")
        self.assertIn("git-gate: BLOCKED", r.stderr)
        self.assertNotIn(KEY, r.stderr + r.stdout)
        files = git(self.repo, "ls-tree", "-r", "--name-only", "HEAD").stdout.split()
        self.assertEqual(files, ["clean.txt"])
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "ran-pre-commit")), "the previous pre-commit did not run")
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "ran-post-commit")), "the previous post-commit did not run")
        # push of a commit holding the key is refused
        remote = os.path.join(self.tmp, "remote.git")
        sh("git", "init", "-q", "--bare", remote)
        git(self.repo, "remote", "add", "origin", remote)
        git(self.repo, "add", "secret.txt")
        git(self.repo, "commit", "-q", "--no-verify", "-m", "bypass")
        r = git(self.repo, "push", "-q", "origin", "HEAD:refs/heads/main", check=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn(KEY, r.stderr)
        sh("bash", os.path.join(INSTALL, "uninstall-git-gate.sh"), self.repo)
        self.assertEqual(git(self.repo, "config", "--local", "--get", "core.hooksPath").stdout.strip(), self.old)
        self.assertFalse(os.path.exists(os.path.join(self.repo, ".git", "keeper-hooks")))

    def test_uninstall_unsets_when_there_was_none(self):
        git(self.repo, "config", "--local", "--unset", "core.hooksPath")
        self.install()
        sh("bash", os.path.join(INSTALL, "uninstall-git-gate.sh"), self.repo)
        r = git(self.repo, "config", "--local", "--get", "core.hooksPath", check=False)
        self.assertEqual(r.returncode, 1)


if __name__ == "__main__":
    unittest.main()
