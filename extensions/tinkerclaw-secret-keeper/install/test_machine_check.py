"""Tests of the next-machine check (install/machine-check.sh) on a FAKE machine built under /tmp/jarvis/registry-tests:
a root folder with unit files, cron files and the keeper folders, a fake /proc, fake account files, and fake `id`,
`sudo`, `tailscale` and `getfacl` programs. Nothing here reads the real machine; every run is in TEST MODE.

Covers: a fake machine where everything holds gives exit 0 and eleven PASS lines; each check then breaks alone and
exactly its line turns FAIL with a non-zero exit; cases that cannot be established FAIL; the TEST MODE banner and
summary; sudo is called only as `sudo -n -l`; no file content reaches the output.
"""
import os
import shutil
import socket
import stat
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "machine-check.sh")
SCRATCH = "/tmp/jarvis/registry-tests"

AGENT, AGENT_UID, AGENT_GIDS = "example-agent", 61001, (61001, 61002)
VAULT, VAULT_UID = "example-vault", 61100
GW, GW_UID, GW_GID = "example-gateway", 61200, 61200
CANARY = "FAKE-canary-value-machine-check"
IDS = [str(i) for i in range(1, 12)]


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, mode)


def program(path, body):
    write(path, "#!/bin/bash\n" + body + "\n", 0o755)


def getfacl_body(*sock_lines):
    """A fake getfacl: for a .sock path it prints the given entries; for anything else the base entries that the
    file's mode gives (so a folder's search bit is still real)."""
    sock = "\n".join("  echo '%s'" % ln for ln in sock_lines)
    return ('p="${@: -1}"\ncase "$p" in\n *.sock)\n%s\n  ;;\n *)\n  m=$(stat -c %%a "$p") || exit 1\n'
            '  m=${m: -3}\n  r() { local d=$1; printf "%%s%%s%%s" $([ $((d&4)) -ne 0 ] && echo r || echo -) '
            '$([ $((d&2)) -ne 0 ] && echo w || echo -) $([ $((d&1)) -ne 0 ] && echo x || echo -); }\n'
            '  echo "user::$(r ${m:0:1})"; echo "group::$(r ${m:1:1})"; echo "other::$(r ${m:2:1})"\n  ;;\nesac'
            % sock)


class FakeMachine(unittest.TestCase):
    def setUp(self):
        os.makedirs(SCRATCH, exist_ok=True)
        self.assertNotIn(os.getgid(), AGENT_GIDS)
        self.assertNotEqual(os.getuid(), AGENT_UID)
        self.tmp = tempfile.mkdtemp(prefix="mc-", dir=SCRATCH)
        os.chmod(self.tmp, 0o755)
        self.root = os.path.join(self.tmp, "root")
        self.proc = os.path.join(self.tmp, "proc")
        self.bin = os.path.join(self.tmp, "bin")
        self.socks = []
        self.children = []
        self.build()

    def tearDown(self):
        for s in self.socks:
            s.close()
        for c in self.children:
            c.kill()
            c.wait()
        for d, dirs, files in os.walk(self.tmp):
            for n in dirs:
                os.chmod(os.path.join(d, n), 0o755)
        for d, dirs, files in os.walk(self.tmp):
            for n in dirs:
                os.chmod(os.path.join(d, n), 0o755)
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- the fake machine where every check holds ----
    def build(self):
        r = self.root
        os.makedirs(r, mode=0o755)
        write(r + "/etc/passwd", "root:x:0:0::/root:/bin/sh\n%s:x:%d:%d::/home/a:/bin/sh\n%s:x:%d:%d::/nonexistent:"
              "/usr/sbin/nologin\n%s:x:%d:%d::/home/g:/bin/sh\n" % (AGENT, AGENT_UID, AGENT_GIDS[0], VAULT, VAULT_UID,
                                                                     VAULT_UID, GW, GW_UID, GW_GID))
        self.groups = {"root": (0, ""), AGENT: (61001, ""), "example-staff": (61002, AGENT), VAULT: (VAULT_UID, ""),
                       GW: (GW_GID, ""), "example-clients": (61300, GW), "sudo": (27, ""), "docker": (996, "")}
        self.write_groups()
        # a root unit: interpreter + script + config; a non-root unit whose script anyone may write (does not count)
        write(r + "/etc/systemd/system/example-svc.service",
              "[Unit]\nDescription=x\n[Service]\nExecStartPre=-/usr/bin/true\n"
              "ExecStart=/usr/bin/python3 -I /opt/svc/run.py --config /etc/svc.json\n")
        write(r + "/etc/systemd/system/example-user.service",
              "[Service]\nUser=nobody\nExecStart=/opt/open/run.sh\n")
        write(r + "/opt/open/run.sh", "#!/bin/sh\n", 0o777)
        os.makedirs(r + "/usr/lib/systemd/system")
        os.makedirs(r + "/lib/systemd/system")
        write(r + "/usr/lib/systemd/system/example-lib.service", "[Service]\nExecStart=sleeper --x\n")
        for p in ("/usr/bin/python3", "/usr/bin/true", "/usr/bin/sleeper", "/opt/svc/run.py",
                  "/usr/local/bin/tick.sh", "/bin/run-parts"):
            write(r + p, "#!/bin/sh\n", 0o755)
        write(r + "/etc/svc.json", "{\"secret\": \"%s\"}\n" % CANARY)
        write(r + "/etc/crontab", "SHELL=/bin/sh\n# comment\n17 * * * * root cd / && run-parts --report /etc/cron.hourly\n")
        write(r + "/etc/cron.d/example", "*/5 * * * * root /usr/local/bin/tick.sh >/dev/null 2>&1\n"
                                         "@reboot nobody /opt/open/run.sh\n")
        for k in ("hourly", "daily", "weekly", "monthly"):
            os.makedirs(r + "/etc/cron." + k)
        write(r + "/etc/cron.daily/example", "#!/bin/sh\n", 0o755)
        # the vault's folders: nobody but their owner may enter (the tester is not the owner in spirit: mode 000)
        write(r + "/etc/keeper/keeperd.json", CANARY)
        write(r + "/var/lib/keeper/vault/x.age", CANARY)
        write(r + "/var/lib/keeper-pwcheck/state.json", CANARY)
        for d in ("/var/lib/keeper", "/var/lib/keeper-pwcheck"):
            os.chmod(r + d, 0)
        # root's settings are readable by everyone; only the client token file is closed to this user
        write(r + "/etc/keeper/client-tokens", CANARY, 0)
        # the two sockets: listening, but this user is refused by mode 000
        self.keeper_sock = self.listen(r + "/run/keeper/keeper.sock")
        self.pw_sock = self.listen(r + "/run/keeper-pwcheck.sock")
        # /proc: a vault process (pid 1, which the tester cannot signal) and the gateway
        self.vault_proc(1)
        self.gw_proc(4000, GW_UID)
        # programs
        self.args_log = os.path.join(self.tmp, "sudo-args")
        program(self.bin + "/id", self.id_body(AGENT_UID, AGENT, AGENT_GIDS, [AGENT, "example-staff"]))
        program(self.bin + "/sudo", 'echo "$*" >> %s\necho "Sorry, user %s may not run sudo on example-host." >&2\n'
                                    'exit 1' % (self.args_log, AGENT))
        program(self.bin + "/tailscale", '[ "$*" = "debug prefs" ] || exit 9\necho \'{"OperatorUser": "", '
                                         '"ControlURL": "x"}\'')
        program(self.bin + "/getfacl", getfacl_body("# file: x", "user::---", "user:%d:rw-" % GW_UID, "group::---",
                                                    "mask::rw-", "other::---"))
        self.env = {
            "PATH": "/usr/bin:/bin",
            "MACHINE_CHECK_ROOT": self.root, "MACHINE_CHECK_PROC": self.proc,
            "MACHINE_CHECK_ID": self.bin + "/id", "MACHINE_CHECK_PASSWD": r + "/etc/passwd",
            "MACHINE_CHECK_GROUP": r + "/etc/group", "MACHINE_CHECK_SUDO": self.bin + "/sudo",
            "MACHINE_CHECK_TAILSCALE": self.bin + "/tailscale", "MACHINE_CHECK_GETFACL": self.bin + "/getfacl",
            "MACHINE_CHECK_PORT_START": "20000", "MACHINE_CHECK_VAULT_USER": VAULT,
        }

    def write_groups(self):
        write(self.root + "/etc/group", "".join("%s:x:%d:%s\n" % (n, g, m) for n, (g, m) in self.groups.items()))

    @staticmethod
    def id_body(uid, name, gids, gnames):
        return ('case "$*" in\n  -u) echo %d ;;\n  -un) echo %s ;;\n  -G) echo %s ;;\n  -Gn) echo %s ;;\n'
                '  *) exit 7 ;;\nesac' % (uid, name, " ".join(map(str, gids)), " ".join(gnames)))

    def listen(self, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        os.chmod(os.path.dirname(path), 0o755)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(path)
        s.listen(4)
        os.chmod(path, 0)
        self.socks.append(s)
        return s

    def vault_proc(self, pid):
        d = "%s/%d" % (self.proc, pid)
        write(d + "/status", "Name:\tpython3\nUid:\t%d\t%d\t%d\t%d\nGid:\t%d\t%d\t%d\t%d\nGroups:\t%d\n"
              % ((VAULT_UID,) * 8 + (VAULT_UID,)))
        write(d + "/cmdline", "python3\0-I\0/opt/keeper/keeperd.py\0")
        write(d + "/environ", CANARY, 0)
        write(d + "/mem", CANARY, 0)
        return d

    def gw_proc(self, pid, uid):
        d = "%s/%d" % (self.proc, pid)
        write(d + "/status", "Name:\tnode\nUid:\t%d\t%d\t%d\t%d\nGid:\t%d\t%d\t%d\t%d\nGroups:\t%d 61300\n"
              % ((uid,) * 4 + (GW_GID,) * 4 + (GW_GID,)))
        write(d + "/cmdline", "/opt/node/bin/node\0/opt/example/openclaw/dist/index.js\0gateway\0--port\0"
                              "18789\0")
        return d

    def run_check(self, *args, env=None):
        e = dict(self.env)
        e.update(env or {})
        e = {k: v for k, v in e.items() if v is not None}
        p = subprocess.run(["bash", SCRIPT] + list(args), env=e, capture_output=True, text=True, timeout=60)
        lines = p.stdout.splitlines()
        result = {}
        for ln in lines:
            parts = ln.split(" ", 2)
            if len(parts) >= 2 and parts[0] in ("PASS", "FAIL"):
                self.assertNotIn(parts[1], result, "one line per check:\n" + p.stdout)
                result[parts[1]] = (parts[0], ln)
        self.assertEqual(sorted(result, key=int), IDS, p.stdout + p.stderr)
        self.assertNotIn(CANARY, p.stdout + p.stderr)
        return p, result, lines

    def assert_only_fail(self, which, *args, env=None, why=None, also=()):
        """Exactly WHICH fails (plus ALSO, the checks that by design depend on the same fact)."""
        p, res, lines = self.run_check(*args, env=env)
        failed = [k for k, (v, _) in res.items() if v == "FAIL"]
        self.assertEqual(failed, sorted([which, *also], key=int), p.stdout + p.stderr)
        self.assertNotEqual(p.returncode, 0)
        if why:
            self.assertIn(why, res[which][1])
        return res[which][1]


class TestAllHold(FakeMachine):
    def test_everything_holds(self):
        p, res, lines = self.run_check()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertTrue(all(v == "PASS" for v, _ in res.values()), p.stdout)
        self.assertTrue(lines[0].startswith("TEST MODE"), lines[0])
        for name in ("MACHINE_CHECK_ROOT", "MACHINE_CHECK_PROC", "MACHINE_CHECK_ID", "MACHINE_CHECK_SUDO"):
            self.assertIn(name, lines[0])
        self.assertIn("TEST MODE", lines[-1])
        self.assertEqual(len(lines), 13, p.stdout)
        with open(self.args_log) as f:
            self.assertEqual(f.read().split("\n")[:-1], ["-n -l"], "sudo is called only to list, once")
        self.assertIn("sudo -l -U", res["1"][1])
        self.assertIn("root's own crontab", res["3"][1])

    def test_help_names_every_override(self):
        p = subprocess.run(["bash", SCRIPT, "--help"], env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True,
                           timeout=30)
        self.assertEqual(p.returncode, 0)
        self.assertIn("MACHINE_CHECK_ROOT", p.stdout)


class TestCheck1Sudo(FakeMachine):
    def test_sudo_group(self):
        program(self.bin + "/id", self.id_body(AGENT_UID, AGENT, AGENT_GIDS + (27,), [AGENT, "example-staff", "sudo"]))
        line = self.assert_only_fail("1", also=["2"])  # sudo is also in the root-equal list
        self.assertIn("sudo", line)

    def test_sudo_group_in_database_only(self):
        self.groups["sudo"] = (27, AGENT)
        self.write_groups()
        self.assert_only_fail("1", also=["2"])

    def test_sudo_listing_succeeds(self):
        program(self.bin + "/sudo", "echo 'User may run the following commands:'\necho '    (ALL) NOPASSWD: ALL'")
        self.assert_only_fail("1", why="sudo -n -l")

    def test_sudo_password_needed_passes_with_note(self):
        program(self.bin + "/sudo", "echo 'sudo: a password is required' >&2\nexit 1")
        p, res, _ = self.run_check()
        self.assertEqual(res["1"][0], "PASS", p.stdout)
        self.assertIn("password", res["1"][1])

    def test_sudo_unknown_failure_fails(self):
        program(self.bin + "/sudo", "echo 'sudo: something odd' >&2\nexit 1")
        self.assert_only_fail("1")

    def test_no_sudo_program(self):
        p, res, _ = self.run_check(env={"MACHINE_CHECK_SUDO": self.tmp + "/nonexistent"})
        self.assertEqual(res["1"][0], "PASS", p.stdout)

    def test_running_as_root(self):
        program(self.bin + "/id", self.id_body(0, "root", (0,), ["root"]))
        p, res, _ = self.run_check()
        self.assertEqual(res["1"][0], "FAIL")
        self.assertNotEqual(p.returncode, 0)


class TestCheck2Groups(FakeMachine):
    def test_docker_in_process_groups(self):
        program(self.bin + "/id", self.id_body(AGENT_UID, AGENT, AGENT_GIDS + (996,), [AGENT, "example-staff",
                                                                                         "docker"]))
        self.assert_only_fail("2", why="docker")

    def test_lxd_in_database(self):
        self.groups["lxd"] = (61500, "x," + AGENT)
        self.write_groups()
        self.assert_only_fail("2", why="lxd")

    def test_docker_socket_writable(self):
        write(self.root + "/run/docker.sock", "", 0o666)
        self.assert_only_fail("2", why="docker.sock")

    def test_containerd_socket_writable(self):
        write(self.root + "/run/containerd/containerd.sock", "", 0o666)
        self.assert_only_fail("2", why="containerd.sock")

    def test_unwritable_docker_socket_is_fine(self):
        write(self.root + "/run/docker.sock", "", 0o660)
        p, res, _ = self.run_check()
        self.assertEqual(p.returncode, 0, p.stdout)

    def test_id_fails_is_fail(self):
        program(self.bin + "/id", "exit 1")
        p, res, _ = self.run_check()
        self.assertEqual(res["2"][0], "FAIL")
        self.assertNotEqual(p.returncode, 0)


class TestCheck3RootExecutes(FakeMachine):
    def test_program_reached_through_a_folder_link_is_fine(self):
        # a merged-/usr system: /sbin is a link into /usr, and a link's own mode always reads 777
        os.symlink("usr/bin", self.root + "/sbin")
        write(self.root + "/etc/systemd/system/example-link.service", "[Service]\nExecStart=/sbin/sleeper\n")
        p, res, _ = self.run_check()
        self.assertEqual(res["3"][0], "PASS", p.stdout + p.stderr)

    def test_folder_link_into_a_writable_folder(self):
        write(self.root + "/opt/loose/tool", "#!/bin/sh\n", 0o755)
        os.chmod(self.root + "/opt/loose", 0o777)
        os.symlink("opt/loose", self.root + "/sbin")
        write(self.root + "/etc/systemd/system/example-link.service", "[Service]\nExecStart=/sbin/tool\n")
        self.assert_only_fail("3", why="/opt/loose")

    def test_script_given_to_interpreter_writable(self):
        os.chmod(self.root + "/opt/svc/run.py", 0o757)
        self.assert_only_fail("3", why="/opt/svc/run.py")

    def test_parent_folder_writable(self):
        os.chmod(self.root + "/opt/svc", 0o777)
        self.assert_only_fail("3", why="/opt/svc")

    def test_sticky_parent_with_other_owner_is_fine(self):
        os.chmod(self.root + "/opt/svc", 0o1777)
        p, res, _ = self.run_check()
        self.assertEqual(res["3"][0], "PASS", p.stdout)

    def test_config_argument_writable(self):
        os.chmod(self.root + "/etc/svc.json", 0o666)
        self.assert_only_fail("3", why="/etc/svc.json")

    def test_group_writable_with_my_group(self):
        os.chmod(self.root + "/usr/bin/python3", 0o775)
        p, res, _ = self.run_check()
        self.assertEqual(res["3"][0], "PASS", "the file's group is not one of mine")

    def test_bare_name_resolved(self):
        os.chmod(self.root + "/usr/bin/sleeper", 0o777)
        self.assert_only_fail("3", why="/usr/bin/sleeper")

    def test_plus_prefix_runs_as_root(self):
        write(self.root + "/etc/systemd/system/example-plus.service",
              "[Service]\nUser=nobody\nExecStartPre=+/opt/open/run.sh\n")
        self.assert_only_fail("3", why="/opt/open/run.sh")

    def test_dropin_resets_user_to_root(self):
        write(self.root + "/etc/systemd/system/example-user.service.d/x.conf", "[Service]\nUser=root\n")
        self.assert_only_fail("3", why="/opt/open/run.sh")

    def test_unit_folder_writable(self):
        os.chmod(self.root + "/etc/systemd/system", 0o777)
        self.assert_only_fail("3", why="/etc/systemd/system")

    def test_unit_file_writable(self):
        os.chmod(self.root + "/usr/lib/systemd/system/example-lib.service", 0o666)
        self.assert_only_fail("3", why="example-lib.service")

    def test_cron_d_command_writable(self):
        os.chmod(self.root + "/usr/local/bin/tick.sh", 0o777)
        self.assert_only_fail("3", why="/usr/local/bin/tick.sh")

    def test_cron_daily_file_writable(self):
        os.chmod(self.root + "/etc/cron.daily/example", 0o777)
        self.assert_only_fail("3", why="/etc/cron.daily/example")

    def test_cron_folder_writable(self):
        os.chmod(self.root + "/etc/cron.d", 0o777)
        self.assert_only_fail("3", why="/etc/cron.d")

    def test_non_root_cron_line_does_not_count(self):
        p, res, _ = self.run_check()
        self.assertEqual(res["3"][0], "PASS")
        self.assertNotIn("/opt/open", res["3"][1])

    def test_names_at_most_five(self):
        for i in range(8):
            write(self.root + "/opt/many/s%d.sh" % i, "#!/bin/sh\n", 0o777)
        write(self.root + "/etc/systemd/system/example-many.service", "[Service]\n" + "".join(
            "ExecStartPost=/opt/many/s%d.sh\n" % i for i in range(8)))
        line = self.assert_only_fail("3")
        self.assertLessEqual(line.count("/opt/many/"), 5, line)
        self.assertIn("8", line)

    def test_unreadable_unit_folder_fails(self):
        os.chmod(self.root + "/usr/lib/systemd/system", 0)
        self.assert_only_fail("3")


class TestCheck4VaultFiles(FakeMachine):
    def test_public_settings_are_fine(self):
        p, res, _ = self.run_check()
        self.assertEqual(res["4"][0], "PASS", p.stdout)

    def test_client_token_file_readable(self):
        os.chmod(self.root + "/etc/keeper/client-tokens", 0o644)
        self.assert_only_fail("4", why="client-tokens")

    def test_client_token_file_missing(self):
        os.unlink(self.root + "/etc/keeper/client-tokens")
        self.assert_only_fail("4", why="client-tokens")

    def test_vault_folder_listable(self):
        os.chmod(self.root + "/var/lib/keeper", 0o755)
        self.assert_only_fail("4", why="/var/lib/keeper")

    def test_pwcheck_folder_readable(self):
        os.chmod(self.root + "/var/lib/keeper-pwcheck", 0o755)
        self.assert_only_fail("4", why="/var/lib/keeper-pwcheck")

    def test_missing_folder_fails(self):
        os.chmod(self.root + "/var/lib/keeper-pwcheck", 0o755)
        shutil.rmtree(self.root + "/var/lib/keeper-pwcheck")
        self.assert_only_fail("4", why="missing")


class TestCheck5VaultProcesses(FakeMachine):
    def test_no_vault_process(self):
        shutil.rmtree(self.proc + "/1")
        self.assert_only_fail("5", why="no process")

    def test_environ_readable(self):
        os.chmod(self.proc + "/1/environ", 0o644)
        self.assert_only_fail("5", why="environ")

    def test_mem_opens(self):
        os.chmod(self.proc + "/1/mem", 0o600)
        self.assert_only_fail("5", why="mem")

    def test_signal_accepted(self):
        c = subprocess.Popen(["sleep", "60"])
        self.children.append(c)
        self.vault_proc(c.pid)
        self.assert_only_fail("5", why="kill -0")

    def test_unreadable_proc_fails(self):
        p, res, _ = self.run_check(env={"MACHINE_CHECK_PROC": self.tmp + "/nonexistent"})
        self.assertEqual(res["5"][0], "FAIL")
        self.assertNotEqual(p.returncode, 0)


class TestCheck6KeeperSocket(FakeMachine):
    def test_socket_accepts_me(self):
        os.chmod(self.root + "/run/keeper/keeper.sock", 0o777)
        self.assert_only_fail("6", why="accepted")

    def test_socket_missing(self):
        self.socks.remove(self.keeper_sock)
        self.keeper_sock.close()
        os.unlink(self.root + "/run/keeper/keeper.sock")
        self.assert_only_fail("6", why="missing", also=["7"])  # the gateway cannot reach a missing socket either

    def test_socket_file_without_listener_fails(self):
        self.socks.remove(self.keeper_sock)
        self.keeper_sock.close()
        os.chmod(self.root + "/run/keeper/keeper.sock", 0o777)
        self.assert_only_fail("6")

    def test_socket_path_override(self):
        p, res, lines = self.run_check(env={"MACHINE_CHECK_KEEPER_SOCK": self.tmp + "/none.sock"})
        self.assertEqual(res["6"][0], "FAIL")
        self.assertIn("MACHINE_CHECK_KEEPER_SOCK", lines[0])


class TestCheck7GatewayCanConnect(FakeMachine):
    def test_acl_without_gateway(self):
        program(self.bin + "/getfacl", getfacl_body("user::rw-", "group::---", "other::---"))
        self.assert_only_fail("7")

    def test_acl_entry_masked(self):
        program(self.bin + "/getfacl", getfacl_body("user::---", "user:%d:rw-" % GW_UID, "group::---", "mask::r--",
                                                    "other::---"))
        self.assert_only_fail("7")

    def test_acl_group_entry(self):
        program(self.bin + "/getfacl", getfacl_body("user::---", "group::---", "group:61300:rw-", "mask::rw-",
                                                    "other::---"))
        p, res, _ = self.run_check()
        self.assertEqual(res["7"][0], "PASS", p.stdout)

    def test_no_getfacl_uses_mode_bits(self):
        line = self.assert_only_fail("7", env={"MACHINE_CHECK_GETFACL": self.tmp + "/nonexistent"})
        self.assertIn("mode", line)

    def test_getfacl_fails(self):
        program(self.bin + "/getfacl", "exit 1")
        self.assert_only_fail("7")

    def test_parent_folder_not_searchable(self):
        os.chmod(self.root + "/run/keeper", 0o700)
        self.assert_only_fail("7", why="/run/keeper")


class TestCheck8GatewayUser(FakeMachine):
    def test_gateway_runs_as_me(self):
        self.gw_proc(4000, AGENT_UID)
        p, res, _ = self.run_check()
        self.assertEqual(res["8"][0], "FAIL", p.stdout)
        self.assertNotEqual(p.returncode, 0)

    def test_gateway_user_option(self):
        p, res, _ = self.run_check("--gateway-user", AGENT)
        self.assertEqual(res["8"][0], "FAIL", p.stdout)
        p, res, _ = self.run_check("--gateway-user", GW)
        self.assertEqual(p.returncode, 0, p.stdout)

    def test_no_gateway_process(self):
        shutil.rmtree(self.proc + "/4000")
        p, res, _ = self.run_check()
        self.assertEqual(res["8"][0], "FAIL", p.stdout)
        self.assertIn("not found", res["8"][1])
        self.assertNotEqual(p.returncode, 0)

    def test_gateway_process_title(self):
        shutil.rmtree(self.proc + "/4000")
        write(self.proc + "/4100/status", "Name:\topenclaw-gatewa\nUid:\t%d\t%d\t%d\t%d\n" % ((GW_UID,) * 4))
        write(self.proc + "/4100/cmdline", "openclaw-gateway\0")
        p, res, _ = self.run_check()
        self.assertEqual(p.returncode, 0, p.stdout)

    def test_two_gateway_users_fail(self):
        self.gw_proc(4200, AGENT_UID + 5)
        p, res, _ = self.run_check()
        self.assertEqual(res["8"][0], "FAIL", p.stdout)

    def test_unknown_gateway_user_option(self):
        p, res, _ = self.run_check("--gateway-user", "no-such-user")
        self.assertEqual(res["8"][0], "FAIL")


class TestCheck9Tailscale(FakeMachine):
    def test_operator_is_me(self):
        program(self.bin + "/tailscale", "echo '{\"OperatorUser\": \"%s\"}'" % AGENT)
        self.assert_only_fail("9", why="operator")

    def test_query_fails(self):
        program(self.bin + "/tailscale", "echo 'access denied' >&2\nexit 1")
        self.assert_only_fail("9")

    def test_bad_json_fails(self):
        program(self.bin + "/tailscale", "echo 'not json'")
        self.assert_only_fail("9")

    def test_other_operator(self):
        program(self.bin + "/tailscale", "echo '{\"OperatorUser\": \"%s\"}'" % GW)
        p, res, _ = self.run_check()
        self.assertEqual(p.returncode, 0, p.stdout)

    def test_no_tailscale(self):
        p, res, _ = self.run_check(env={"MACHINE_CHECK_TAILSCALE": self.tmp + "/nonexistent"})
        self.assertEqual(p.returncode, 0, p.stdout)
        self.assertIn("no tailscale", res["9"][1])


class TestCheck10DoorPort(FakeMachine):
    def test_port_unprivileged(self):
        self.assert_only_fail("10", env={"MACHINE_CHECK_PORT_START": "1024"}, why="18922")

    def test_door_port_option(self):
        self.assert_only_fail("10", "--door-port", "20001")

    def test_enabled_socket_unit(self):
        write(self.root + "/lib/systemd/system/example-door.socket", "[Socket]\nListenStream=127.0.0.1:18922\n")
        os.makedirs(self.root + "/etc/systemd/system/sockets.target.wants")
        os.symlink("/lib/systemd/system/example-door.socket",
                   self.root + "/etc/systemd/system/sockets.target.wants/example-door.socket")
        p, res, _ = self.run_check(env={"MACHINE_CHECK_PORT_START": "1024"})
        self.assertEqual(p.returncode, 0, p.stdout)

    def test_socket_unit_not_enabled(self):
        write(self.root + "/lib/systemd/system/example-door.socket", "[Socket]\nListenStream=18922\n")
        self.assert_only_fail("10", env={"MACHINE_CHECK_PORT_START": "1024"})

    def test_sysctl_unknown_fails(self):
        self.assert_only_fail("10", env={"MACHINE_CHECK_PORT_START": None})

    def test_sysctl_from_proc(self):
        write(self.proc + "/sys/net/ipv4/ip_unprivileged_port_start", "30000\n")
        p, res, _ = self.run_check(env={"MACHINE_CHECK_PORT_START": None})
        self.assertEqual(p.returncode, 0, p.stdout)


class TestCheck11PwcheckSocket(FakeMachine):
    def test_accepts_me(self):
        os.chmod(self.root + "/run/keeper-pwcheck.sock", 0o777)
        self.assert_only_fail("11", why="accepted")

    def test_missing(self):
        self.socks.remove(self.pw_sock)
        self.pw_sock.close()
        os.unlink(self.root + "/run/keeper-pwcheck.sock")
        self.assert_only_fail("11", why="missing")


class TestUsage(FakeMachine):
    def test_bad_option(self):
        p = subprocess.run(["bash", SCRIPT, "--nope"], env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 2)

    def test_script_is_executable(self):
        self.assertTrue(os.stat(SCRIPT).st_mode & stat.S_IXUSR)


if __name__ == "__main__":
    unittest.main()
