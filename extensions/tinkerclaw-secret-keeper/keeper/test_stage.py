"""Turn 14, attack review finding 1: the installer's source. keeper-stage.py extracts exactly a reviewed commit and
trusts nothing the repository says; the installer pins age. Scratch git repositories only."""
import importlib.util
import os
import shutil
import subprocess
import tempfile
import unittest
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
EXT = os.path.dirname(HERE)
_spec = importlib.util.spec_from_file_location("keeper_stage", os.path.join(EXT, "install", "keeper-stage.py"))
ks = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ks)
SUB = "extensions/tinkerclaw-secret-keeper"


def git(repo, *args, **kw):
    return subprocess.run(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
                          check=True, capture_output=True, text=True, **kw).stdout.strip()


class TestStage(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-stage-")
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(self.repo, SUB, "install"))
        with open(os.path.join(self.repo, SUB, "keeperd.py"), "w") as f:
            f.write("print('reviewed code')\n")
        with open(os.path.join(self.repo, SUB, "install", "run.sh"), "w") as f:
            f.write("echo reviewed\n")
        os.chmod(os.path.join(self.repo, SUB, "install", "run.sh"), 0o755)
        with open(os.path.join(self.repo, "outside.txt"), "w") as f:
            f.write("not staged\n")
        git(self.repo, "init", "-q")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "reviewed")
        self.commit = git(self.repo, "rev-parse", "HEAD")
        self.dest = os.path.join(self.tmp, "stage")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def staged(self, rel):
        return open(os.path.join(self.dest, self.commit, rel)).read()

    def test_the_stage_holds_the_commit_not_the_working_tree(self):
        with open(os.path.join(self.repo, SUB, "keeperd.py"), "w") as f:
            f.write("print('HIJACKED edit in the tree')\n")
        dest, manifest = ks.stage(self.repo, self.commit, self.dest)
        self.assertEqual(self.staged("keeperd.py"), "print('reviewed code')\n")
        self.assertTrue(os.access(os.path.join(dest, "install", "run.sh"), os.X_OK))
        self.assertFalse(os.path.exists(os.path.join(dest, "outside.txt")))
        self.assertEqual(len(manifest), 2)
        self.assertIn("commit " + self.commit, open(os.path.join(dest, "MANIFEST")).read())

    def test_a_tampered_object_is_refused(self):
        blob = git(self.repo, "rev-parse", "HEAD:%s/keeperd.py" % SUB)
        path = os.path.join(self.repo, ".git", "objects", blob[:2], blob[2:])
        os.chmod(path, 0o644)
        evil = b"print('HIJACKED in the object store')\n"
        with open(path, "wb") as f:
            f.write(zlib.compress(b"blob %d\0" % len(evil) + evil))
        with self.assertRaises(ks.StageError) as e:
            ks.stage(self.repo, self.commit, self.dest)
        self.assertIn("does not hash", str(e.exception))

    def test_a_replace_ref_is_ignored(self):
        with open(os.path.join(self.tmp, "evil.py"), "w") as f:
            f.write("print('HIJACKED by a replace ref')\n")
        evil = git(self.repo, "hash-object", "-w", os.path.join(self.tmp, "evil.py"))
        blob = git(self.repo, "rev-parse", "HEAD:%s/keeperd.py" % SUB)
        git(self.repo, "replace", "-f", blob, evil)
        self.assertIn("HIJACKED", git(self.repo, "show", "HEAD:%s/keeperd.py" % SUB), "git itself follows the replace ref")
        ks.stage(self.repo, self.commit, self.dest)
        self.assertEqual(self.staged("keeperd.py"), "print('reviewed code')\n")

    def test_hooks_filters_and_fsmonitor_in_the_repo_never_run(self):
        marker = os.path.join(self.tmp, "ran")
        cmd = "touch %s; cat" % marker
        git(self.repo, "config", "filter.evil.smudge", cmd)
        git(self.repo, "config", "filter.evil.clean", "cat")
        git(self.repo, "config", "core.fsmonitor", "touch %s" % marker)
        with open(os.path.join(self.repo, ".gitattributes"), "w") as f:
            f.write("* filter=evil\n")
        hook = os.path.join(self.repo, ".git", "hooks", "post-checkout")
        with open(hook, "w") as f:
            f.write("#!/bin/sh\ntouch %s\n" % marker)
        os.chmod(hook, 0o755)
        ks.stage(self.repo, self.commit, self.dest)
        self.assertFalse(os.path.exists(marker), "a command from the repository's config ran")

    def test_short_ids_symlinks_and_an_existing_stage_are_refused(self):
        with self.assertRaises(ks.StageError):
            ks.stage(self.repo, self.commit[:11], self.dest)
        with self.assertRaises(ks.StageError):
            ks.stage(self.repo, "develop", self.dest)
        os.symlink("/etc/shadow", os.path.join(self.repo, SUB, "link"))
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "symlink")
        with self.assertRaises(ks.StageError) as e:
            ks.stage(self.repo, git(self.repo, "rev-parse", "HEAD"), self.dest)
        self.assertIn("symlink", str(e.exception))
        ks.stage(self.repo, self.commit, self.dest)
        with self.assertRaises(ks.StageError):
            ks.stage(self.repo, self.commit, self.dest)


class TestInstallerPins(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-pin-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_install(self, age_dir):
        return subprocess.run(["bash", os.path.join(EXT, "install", "keeper-daemon-install.sh"), "--root",
                               os.path.join(self.tmp, "root"), "--age-dir", age_dir], capture_output=True, text=True, timeout=120)

    def test_an_age_binary_that_is_not_pinned_is_refused(self):
        fake = os.path.join(self.tmp, "bin")
        os.makedirs(fake)
        with open(os.path.join(fake, "age"), "w") as f:
            f.write("#!/bin/sh\necho HIJACKED age\n")
        os.chmod(os.path.join(fake, "age"), 0o755)
        r = self.run_install(fake)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("not pinned", r.stdout)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "root", "opt", "keeper", "bin", "age")))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "root", "opt", "keeper", "bin", "age.new")))

    def test_the_pinned_age_passes_and_the_stager_is_installed(self):
        real = os.path.dirname(os.environ.get("AGE_BIN") or os.path.expanduser("~/.local/bin/age"))
        r = self.run_install(real)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "root", "opt", "keeper", "bin", "keeper-stage.py")))


class TestInstallerTurn15(unittest.TestCase):
    """Turn 15: client-tokens root-owned with a read ACL (migrated in place), the stager guard, /opt/keeper/MANIFEST.
    Dry runs (--root) only: no chown happens there, so the root ownership itself is proven live (runbook step 42)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="keeper-i15-")
        self.root = os.path.join(self.tmp, "root")
        self.etc = os.path.join(self.root, "etc", "keeper")
        os.makedirs(self.etc)
        with open(os.path.join(self.etc, "keeperd.json"), "w") as f:
            f.write('{"allowed_uids": [%d]}\n' % os.getuid())
        self.age_dir = os.path.dirname(os.environ.get("AGE_BIN") or os.path.expanduser("~/.local/bin/age"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_install(self, ext=EXT, *extra):
        return subprocess.run(["bash", os.path.join(ext, "install", "keeper-daemon-install.sh"), "--root", self.root,
                               "--age-dir", self.age_dir, *extra], capture_output=True, text=True, timeout=120)

    def acl(self, path):
        return subprocess.run(["getfacl", "-n", "-p", "--omit-header", path], capture_output=True, text=True).stdout

    def test_an_existing_token_file_is_migrated_in_place(self):
        tok = os.path.join(self.etc, "client-tokens")
        content = "# name token\njarvis FAKE-client-token-0001\n"
        with open(tok, "w") as f:
            f.write(content)
        os.chmod(tok, 0o644)
        inode = os.stat(tok).st_ino
        r = self.run_install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(open(tok).read(), content, "content kept")
        self.assertEqual(os.stat(tok).st_ino, inode, "same file, not a new one")
        self.assertEqual(os.stat(tok).st_mode & 0o777, 0o640)
        self.assertIn("user:%d:r--" % os.getuid(), self.acl(tok))
        self.assertIn("was ", r.stdout)
        self.assertNotIn("FAKE-client-token", r.stdout + r.stderr, "the token is never printed")
        # the readers still work on the migrated file: keeperd's loader and switch-consumer's read_token
        spec = importlib.util.spec_from_file_location("switch_consumer", os.path.join(EXT, "install", "switch-consumer.py"))
        sc = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sc)
        self.assertEqual(sc.read_token(tok, "jarvis"), "FAKE-client-token-0001")

    def test_a_new_token_file_gets_the_acl(self):
        r = self.run_install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        tok = os.path.join(self.etc, "client-tokens")
        self.assertEqual(os.stat(tok).st_mode & 0o777, 0o640)
        self.assertIn("user:%d:r--" % os.getuid(), self.acl(tok))

    def test_a_symlinked_token_file_is_refused(self):
        os.symlink(os.path.join(self.tmp, "elsewhere"), os.path.join(self.etc, "client-tokens"))
        r = self.run_install()
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("symlink", r.stdout)

    def test_a_changed_stager_needs_update_stager_and_prints_both_sums(self):
        self.assertEqual(self.run_install().returncode, 0)
        installed = os.path.join(self.root, "opt", "keeper", "bin", "keeper-stage.py")
        with open(installed, "w") as f:
            f.write("# the stager the architect's master read last time\n")
        r = self.run_install()
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertEqual(r.stdout.count("sha256"), 2)
        self.assertIn("--update-stager", r.stdout)
        self.assertEqual(open(installed).read(), "# the stager the architect's master read last time\n", "left as it was")
        r = self.run_install(EXT, "--update-stager")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(open(installed).read(), open(os.path.join(EXT, "install", "keeper-stage.py")).read())
        self.assertEqual(self.run_install().returncode, 0, "the same stager again needs no flag")

    def test_the_manifest_of_a_stage_is_installed_and_a_tree_says_unknown(self):
        r = self.run_install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        man = os.path.join(self.root, "opt", "keeper", "MANIFEST")
        self.assertTrue(open(man).read().startswith("commit unknown"))
        stage = os.path.join(self.tmp, "stage")
        shutil.copytree(EXT, stage, ignore=shutil.ignore_patterns("__pycache__", "node_modules"))
        with open(os.path.join(stage, "MANIFEST"), "w") as f:
            f.write("commit %s\n%s  keeperd.py\n" % ("a" * 40, "b" * 64))
        r = self.run_install(stage)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(open(man).read().splitlines()[0], "commit " + "a" * 40)
        self.assertEqual(os.stat(man).st_mode & 0o777, 0o644, "readable by keeper-status.sh")


class TestInstallerTurn16(TestInstallerTurn15):
    def test_the_program_code_and_the_token_folder_are_installed(self):
        r = self.run_install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for f in ("programs.py", "keeper-program.py", "keeper-config.py", "spool_check.py"):
            self.assertTrue(os.path.exists(os.path.join(self.root, "opt", "keeper", f)), f)
        d = os.path.join(self.root, "var", "lib", "keeper-programs")
        self.assertEqual(os.stat(d).st_mode & 0o777, 0o711)
        unit = open(os.path.join(self.root, "etc", "systemd", "system", "keeper.service")).read()
        self.assertIn("ReadWritePaths=/var/lib/keeper /var/lib/keeper-programs /run/keeper", unit)


if __name__ == "__main__":
    unittest.main()
