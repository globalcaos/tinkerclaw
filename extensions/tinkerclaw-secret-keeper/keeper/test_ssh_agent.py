"""The keeper's ssh verb on scratch (turn 09): generated keys, two local sshd on high ports with different host keys, a
real keeperd with its private ssh-agent and the filter socket. Run as the normal user; nothing outside a temp dir."""
import glob
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import import_ssh  # noqa: E402
import keeperd  # noqa: E402
import ssh_agent  # noqa: E402
from test_keeperd import AGE, keypair  # noqa: E402

CHECK = os.path.join(HERE, "..", "..", "..", "scripts", "keeper-ssh-check.sh")
SSHD = "/usr/sbin/sshd"
MISSING = [p for p in (SSHD, "/usr/bin/ssh-agent", "/usr/bin/ssh-add", AGE) if not os.path.exists(p)]


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def gen(d, name, passphrase=""):
    p = os.path.join(d, name)
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", passphrase, "-C", "FAKE-" + name, "-f", p], check=True)
    return p


@unittest.skipIf(MISSING and os.environ.get("KEEPER_ALLOW_SKIP") == "1", "missing %s (KEEPER_ALLOW_SKIP=1)" % MISSING)
class TestSshVerb(unittest.TestCase):
    def setUp(self):
        if MISSING:
            self.fail("ssh verb proof cannot run: %s missing; set KEEPER_ALLOW_SKIP=1 to skip on purpose" % MISSING)
        self.tmp = tempfile.mkdtemp(prefix="keeper-ssh-")
        t = self.tmp
        self.keeper_key, kp = keypair(t, "agekeeper")
        _, rp = keypair(t, "agerecovery")
        self.rcpt = os.path.join(t, "recipients.txt")
        with open(self.rcpt, "w") as f:
            f.write(kp + "\n" + rp + "\n")
        self.lab, self.crown = gen(t, "lab"), gen(t, "crown")
        self.pp = gen(t, "withpass", "FAKE-passphrase-1")
        with open(os.path.join(t, "authorized_keys"), "w") as f:
            f.write(open(self.lab + ".pub").read() + open(self.crown + ".pub").read())
        # two servers: lab1 is allowed by the catalogue, lab2 only by the import
        self.sshd, kh = [], []
        self.ports = {}
        for alias in ("lab1", "lab2"):
            hk = gen(t, "hostkey-" + alias)
            port = free_port()
            self.ports[alias] = port
            cfg = os.path.join(t, "sshd-%s.conf" % alias)
            with open(cfg, "w") as f:
                f.write("Port %d\nListenAddress 127.0.0.1\nHostKey %s\nPidFile %s/sshd-%s.pid\nAuthorizedKeysFile %s/authorized_keys\n"
                        "UsePAM no\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n"
                        "PubkeyAuthentication yes\nLogLevel ERROR\n" % (port, hk, t, alias, t))
            self.sshd.append(subprocess.Popen([SSHD, "-D", "-e", "-f", cfg], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            kh.append("[127.0.0.1]:%d %s" % (port, " ".join(open(hk + ".pub").read().split()[:2])))
        self.user_kh = os.path.join(t, "user_known_hosts")
        with open(self.user_kh, "w") as f:
            f.write("\n".join(kh) + "\n")
        subprocess.run(["ssh-keygen", "-q", "-H", "-f", self.user_kh], check=True, capture_output=True)  # hashed, like the Pi
        self.sock = os.path.join(t, "ssh-agent.sock")
        self.user_cfg = os.path.join(t, "ssh_config")
        with open(self.user_cfg, "w") as f:
            for alias in ("lab1", "lab2"):
                f.write("Host %s\n  HostName 127.0.0.1\n  Port %d\n  User %s\n  IdentityAgent %s\n  IdentityFile %s.pub\n"
                        "  IdentitiesOnly yes\n  UserKnownHostsFile %s\n  StrictHostKeyChecking yes\n  BatchMode yes\n"
                        % (alias, self.ports[alias], os.environ.get("USER", "globalcaos"), self.sock, self.lab, self.user_kh))
        self.state = os.path.join(t, "state")
        os.makedirs(os.path.join(self.state, "vault"))
        self.cat = os.path.join(t, "catalogue.json")
        with open(self.cat, "w") as f:
            json.dump({"services": {}, "ssh_keys": {"lab": {"hosts": ["lab1"], "tier": "A"},
                                                    "crown": {"hosts": ["lab1"], "tier": "B"}}}, f)
        self.tokens = os.path.join(t, "client-tokens")
        with open(self.tokens, "w") as f:
            f.write("tester FAKE-token-ssh-0000\n")
        for name, key in (("lab", self.lab), ("crown", self.crown)):
            rc = self.imp(key, name, ["lab1", "lab2"])
            self.assertEqual(rc, 0)
        # the private files go: a login can now only succeed through the keeper's agent
        self.private_lines = [open(p).read().split("\n")[1] for p in (self.lab, self.crown)]
        os.remove(self.lab)
        os.remove(self.crown)
        time.sleep(0.5)  # the sshd processes bind
        self.k = None

    def imp(self, key, name, hosts):
        args = ["--key", key, "--name", name, "--ssh-config", self.user_cfg, "--known-hosts", self.user_kh,
                "--state-dir", self.state, "--recipients", self.rcpt, "--age-bin", AGE, "--owner", ""]
        for h in hosts:
            args += ["--host", h]
        return import_ssh.main(args)

    def start(self, uids=None):
        self.cfg = dict(keeperd.DEFAULTS, state_dir=self.state, key=self.keeper_key, recipients=self.rcpt,
                        socket=os.path.join(self.tmp, "k.sock"), socket_group=None, proxy_port=0, catalogue=self.cat,
                        client_tokens=self.tokens, allowed_uids=uids or [os.getuid()], age_bin=AGE,
                        rules=os.path.join(HERE, "..", "rules", "detectors.json"), liveness_file=os.path.join(self.tmp, "live.json"),
                        ssh_enabled=True, ssh_socket=self.sock, ssh_internal_dir=os.path.join(self.tmp, "internal"),
                        ssh_known_hosts=os.path.join(self.state, "ssh", "known_hosts"))
        self.k = keeperd.Keeper(self.cfg).start()
        return self.k

    def tearDown(self):
        if self.k:
            self.k.stop()
        for p in self.sshd:
            p.kill()
            p.wait(timeout=10)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def ssh(self, alias):
        return subprocess.run(["ssh", "-F", self.user_cfg, alias, "echo LOGIN_OK"], capture_output=True, text=True, timeout=30)

    def ledger(self):
        p = os.path.join(self.state, "ledger.tsv")
        return open(p).read() if os.path.exists(p) else ""

    def agent_env(self):
        return dict(os.environ, SSH_AUTH_SOCK=self.sock)

    def test_login_to_the_allowed_host_and_a_ledger_line(self):
        self.start()
        r = self.ssh("lab1")
        self.assertEqual(r.stdout.strip(), "LOGIN_OK", r.stderr)
        self.assertRegex(self.ledger(), r"ssh\tlab\tlab1\tsign\tok")

    def test_a_host_the_catalogue_does_not_list_is_refused(self):
        self.start()
        r = self.ssh("lab2")
        self.assertNotEqual(r.stdout.strip(), "LOGIN_OK")
        self.assertNotRegex(self.ledger(), r"ssh\tlab\tlab2\tsign\tok")

    def test_a_bind_to_an_unknown_host_leaves_one_line_per_minute(self):
        """Turn 10: OpenSSH hides the key after session-bind to a host it is not constrained to, so no sign request and
        no sign line follow. A probe of other hosts must still leave a trace: one line per host key per minute."""
        import base64
        self.start()  # the catalogue allows lab1 only; lab2 is in the keeper's known_hosts but no loaded key may go there
        hk2 = base64.b64decode(open(os.path.join(self.tmp, "hostkey-lab2.pub")).read().split()[1])
        fp = ssh_agent.blob_id(hk2)
        self.assertEqual(self.ssh("lab1").stdout.strip(), "LOGIN_OK")
        self.assertNotIn("\tbind\tunknown-host", self.ledger(), "a listed host leaves no bind line")
        for _ in range(2):
            self.assertNotEqual(self.ssh("lab2").stdout.strip(), "LOGIN_OK")
        lines = [ln for ln in self.ledger().splitlines() if "\tbind\tunknown-host" in ln]
        self.assertEqual(len(lines), 1, "two probes in the same minute: one line")
        self.assertIn("\tssh\t-\t%s\tbind\tunknown-host" % fp, lines[0])

    def test_tier_b_is_never_loaded_and_the_list_shows_only_tier_a(self):
        self.start()
        out = subprocess.run(["ssh-add", "-L"], env=self.agent_env(), capture_output=True, text=True).stdout
        self.assertIn(open(self.lab + ".pub").read().split()[1], out)
        self.assertNotIn(open(self.crown + ".pub").read().split()[1], out)
        self.assertIn("ssh\tcrown\t-\tload\tskipped\ttier B", self.ledger())
        self.assertEqual(self.k.ssh.skipped.get("crown"), "tier B: refused until the Door")

    def test_add_and_remove_are_refused(self):
        self.start()
        self.assertNotEqual(subprocess.run(["ssh-add", "-D"], env=self.agent_env(), capture_output=True).returncode, 0)
        extra = gen(self.tmp, "extra")
        self.assertNotEqual(subprocess.run(["ssh-add", extra], env=self.agent_env(), capture_output=True).returncode, 0)
        out = subprocess.run(["ssh-add", "-L"], env=self.agent_env(), capture_output=True, text=True).stdout
        self.assertIn(open(self.lab + ".pub").read().split()[1], out, "the key is still loaded")
        self.assertNotIn(open(extra + ".pub").read().split()[1], out, "nothing was added")
        self.assertIn("\trefused\tnot allowed", self.ledger())
        self.assertEqual(self.ssh("lab1").stdout.strip(), "LOGIN_OK", "still works after the refused calls")

    def test_a_signature_outside_a_bound_session_is_refused(self):
        self.start()
        import base64
        blob = base64.b64decode(open(self.lab + ".pub").read().split()[1])
        s = socket.socket(socket.AF_UNIX)
        s.connect(self.sock)
        body = bytes([13]) + struct.pack(">I", len(blob)) + blob + struct.pack(">I", 4) + b"data" + struct.pack(">I", 0)
        ssh_agent.write_msg(s, body)
        reply = ssh_agent.read_msg(s)
        s.close()
        self.assertEqual(reply[0], 5, "a constrained key signs only inside a session-bound connection")
        self.assertRegex(self.ledger(), r"ssh\tlab\t-\tsign\trefused")

    def test_a_foreign_uid_is_refused(self):
        self.start(uids=[os.getuid() + 12345])
        r = subprocess.run(["ssh-add", "-L"], env=self.agent_env(), capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("ssh\t-\t-\tconnect\trefused\tuid", self.ledger())

    def check(self, *args):
        env = dict(os.environ, KEEPER_SSH_CONFIG=self.user_cfg, KEEPER_SSH_AGENT=self.sock, KEEPER_KNOWN_HOSTS=self.user_kh)
        return subprocess.run(["bash", CHECK, *args], capture_output=True, text=True, timeout=60, env=env)

    def test_check_script_passes_only_through_the_keeper(self):
        """Turn 10: scripts/keeper-ssh-check.sh. The runbook's old proof (`ssh -o IdentityAgent=… <alias>`) read the Host
        block, which names a private file, and passed with the keeper DOWN. The script passes only through the keeper."""
        self.start()
        r = self.check("lab1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS lab1", r.stdout)
        self.assertRegex(self.ledger(), r"ssh\tlab\tlab1\tsign\tok")
        r = self.check("lab2", "--expect-refused")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("PASS lab2: refused", r.stdout)
        r = self.check("lab2")
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("FAIL lab2", r.stdout)
        with open(self.user_cfg, "a") as f:  # nothing listens there: a network failure is not a refusal
            f.write("Host nohost\n  HostName 127.0.0.1\n  Port %d\n  IdentityFile %s.pub\n" % (free_port(), self.lab))
        r = self.check("nohost", "--expect-refused")
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("not an authentication refusal", r.stdout)
        # a Host block that names a private file the server accepts, and a `Host *` that does the same for every host
        # (the script connects by host name, so only -F /dev/null keeps that one out); then the keeper goes down
        spare = gen(self.tmp, "spare")
        with open(os.path.join(self.tmp, "authorized_keys"), "a") as f:
            f.write(open(spare + ".pub").read())
        with open(self.user_cfg, "a") as f:
            f.write("Host lab1file\n  HostName 127.0.0.1\n  Port %d\n  User %s\n  IdentityAgent %s\n  IdentityFile %s\n"
                    "  UserKnownHostsFile %s\n  StrictHostKeyChecking yes\n  BatchMode yes\nHost *\n  IdentityFile %s\n"
                    % (self.ports["lab1"], os.environ.get("USER", "globalcaos"), self.sock, spare, self.user_kh, spare))
        self.k.stop()
        self.k = None
        old = subprocess.run(["ssh", "-F", self.user_cfg, "-o", "IdentityAgent=" + self.sock, "-o", "IdentityFile=%s.pub" % self.lab,
                              "-o", "IdentitiesOnly=yes", "lab1file", "true"], capture_output=True, text=True, timeout=30)
        self.assertEqual(old.returncode, 0, "the old runbook form passes with no keeper at all: the bug")
        r = self.check("lab1file")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("ssh exit 255", r.stdout)
        spare_line = open(spare).read().split("\n")[1]
        self.assertNotIn(spare_line, r.stdout + r.stderr)

    def test_check_script_proves_a_jump_host_alias_on_both_hops(self):
        """Turn 12: an alias behind ONE ProxyJump hop (like a server behind a lab gateway) is checked with both hops
        isolated: each is signed by the keeper or the login fails."""
        user = os.environ.get("USER", "globalcaos")
        with open(self.user_cfg, "a") as f:
            f.write("Host lab2via1\n  HostName 127.0.0.1\n  Port %d\n  User %s\n  ProxyJump lab1\n  IdentityFile %s.pub\n"
                    % (self.ports["lab2"], user, self.lab))
            f.write("Host viacmd\n  HostName 127.0.0.1\n  Port %d\n  ProxyCommand nc %%h %%p\n  IdentityFile %s.pub\n" % (self.ports["lab2"], self.lab))
            f.write("Host twohops\n  HostName 127.0.0.1\n  Port %d\n  ProxyJump lab1,lab2\n  IdentityFile %s.pub\n" % (self.ports["lab2"], self.lab))
            f.write("Host rawjump\n  HostName 127.0.0.1\n  Port %d\n  ProxyJump %s@127.0.0.1:%d\n  IdentityFile %s.pub\n"
                    % (self.ports["lab2"], user, self.ports["lab1"], self.lab))
        self.start()  # the lab key is allowed for lab1 only
        r = self.check("lab2via1", "--expect-refused")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("via lab1", r.stdout)
        for alias in ("viacmd", "twohops", "rawjump"):
            self.assertEqual(self.check(alias).returncode, 2, alias)
        self.k.stop()
        self.k = None
        cat = json.load(open(self.cat))
        cat["ssh_keys"]["lab"]["hosts"] = ["lab1", "lab2"]
        with open(self.cat, "w") as f:
            json.dump(cat, f)
        self.start()
        r = self.check("lab2via1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS lab2via1", r.stdout)
        led = self.ledger()
        self.assertRegex(led, r"ssh\tlab\tlab1\tsign\tok")
        self.assertRegex(led, r"ssh\tlab\tlab2\tsign\tok")

    def test_allowed_uids_get_an_acl_entry_on_the_agent_socket(self):
        """Turn 10: like keeper.sock, the filter socket grants each allowed uid by ACL (no new login needed)."""
        self.start(uids=[os.getuid(), 65534])
        acl = subprocess.run(["getfacl", "-n", "-p", self.sock], capture_output=True, text=True).stdout
        self.assertIn("user:65534:rw-", acl)
        self.assertNotIn("user:65533:", acl)
        internal = subprocess.run(["getfacl", "-n", "-p", self.cfg["ssh_internal_dir"]], capture_output=True, text=True).stdout
        self.assertNotIn("user:65534:", internal, "the private agent's folder stays keeper-only")

    def test_one_host_first_then_the_list(self):
        """The runbook order: the catalogue lists both hosts, the key is first allowed for one (update-hosts), proven, then
        widened; the private key is not read again (its file is already gone here)."""
        cat = json.load(open(self.cat))
        cat["ssh_keys"]["lab"]["hosts"] = ["lab1", "lab2"]
        with open(self.cat, "w") as f:
            json.dump(cat, f)
        base = ["--update-hosts", "--name", "lab", "--ssh-config", self.user_cfg, "--known-hosts", self.user_kh,
                "--state-dir", self.state, "--owner", ""]
        self.assertEqual(import_ssh.main(base + ["--host", "lab1"]), 0)
        self.start()
        self.assertEqual(self.ssh("lab1").stdout.strip(), "LOGIN_OK")
        self.assertNotEqual(self.ssh("lab2").stdout.strip(), "LOGIN_OK", "not widened yet")
        self.k.stop()
        self.k = None
        self.assertEqual(import_ssh.main(base + ["--host", "lab1", "--host", "lab2"]), 0)
        self.start()
        self.assertEqual(self.ssh("lab2").stdout.strip(), "LOGIN_OK")
        self.assertEqual(import_ssh.main(["--update-hosts", "--name", "nosuchkey", "--host", "lab1", "--ssh-config", self.user_cfg,
                                          "--known-hosts", self.user_kh, "--state-dir", self.state, "--owner", ""]), 3)

    def test_import_refuses_a_passphrase_and_nothing_secret_leaves_the_vault(self):
        self.assertEqual(self.imp(self.pp, "withpass", ["lab1"]), 3)
        self.start()
        self.ssh("lab1")
        private = self.private_lines  # first base64 line of each key, read before the files were removed
        for p in glob.glob(os.path.join(self.state, "**", "*"), recursive=True):
            if os.path.isfile(p) and not p.endswith(".age"):
                text = open(p, errors="replace").read()
                for line in private:
                    self.assertNotIn(line, text, p)
        idx = json.load(open(os.path.join(self.state, "index.json")))
        self.assertEqual(sorted(e["ssh_name"] for e in idx.values()), ["crown", "lab"])
        self.assertEqual(json.load(open(os.path.join(self.state, "bindings.json")))["ssh:lab"] in idx, True)


if __name__ == "__main__":
    unittest.main()
