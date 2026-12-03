#!/usr/bin/env python3
"""Import one SSH private key into the keeper's vault for the `ssh` verb (turn 09). Run AS ROOT, from /opt/keeper.

FOR: runbook step "ssh". The key becomes a vault entry bound to `ssh:<name>`, with the hosts it may log in to resolved
     from ~/.ssh/config (alias -> HostName/Port) and their host keys copied from ~/.ssh/known_hosts into the keeper's own
     known_hosts (unhashed, keeper-owned). keeperd loads it into its private ssh-agent with a destination constraint
     per host, but only for aliases the root-owned catalogue (`ssh_keys.<name>.hosts`) also lists.
DERIVED: 2026-11-28, brief turn 09 C. The key is read from the file and handed to `age` on stdin; it is never printed,
     logged or put in an argument. The original file in ~/.ssh is left as it is: removing it is a later runbook step,
     after a login through the keeper is proven.
CHANGE: a key with a passphrase is refused (the agent would need the passphrase at every start; it stays a residual).
     A name already imported is refused unless --force (new vault id; the old entry stays until the master removes it).

Usage: import_ssh.py --key ~/.ssh/NAME --name NAME --host ALIAS [--host ALIAS ...]
       import_ssh.py --update-hosts --name NAME --host ALIAS [--host ALIAS ...]   (a key already in the vault: replace
                     its host list and their host keys; the private key is not read again)
                     [--ssh-config FILE] [--known-hosts FILE] [--state-dir DIR] [--recipients FILE]
                     [--age-bin PATH] [--owner keeper] [--dry-run] [--force]
"""
import argparse
import base64
import hashlib
import json
import os
import pwd
import re
import secrets
import subprocess
import sys
import tempfile
import time

ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
ALIAS_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


def resolve(alias, ssh_config, ssh_bin="ssh"):
    """alias -> the known_hosts name ssh looks up: host, or [host]:port when the port is not 22."""
    r = subprocess.run([ssh_bin, "-G", "-F", ssh_config, alias], capture_output=True, text=True)
    if r.returncode != 0:
        return None
    vals = dict(line.split(" ", 1) for line in r.stdout.splitlines() if " " in line)
    host, port = vals.get("hostname", "").strip(), vals.get("port", "22").strip()
    if not host:
        return None
    return host if port == "22" else "[%s]:%s" % (host, port)


def host_keys(dest, known_hosts, keygen_bin="ssh-keygen"):
    """-> ["keytype base64blob", ...] for dest from a (possibly hashed) known_hosts file."""
    r = subprocess.run([keygen_bin, "-F", dest, "-f", known_hosts], capture_output=True, text=True)
    out = []
    for line in r.stdout.splitlines():
        parts = line.split()
        if line.startswith("#") or len(parts) < 3 or parts[0].startswith("@"):
            continue
        out.append("%s %s" % (parts[1], parts[2]))
    return sorted(set(out))


def write_owned(path, data, mode, uid, gid):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".imp-")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.chmod(tmp, mode)
    if uid is not None:
        os.chown(tmp, uid, gid)
    os.replace(tmp, path)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Import one SSH private key into the keeper vault (root).")
    ap.add_argument("--key")
    ap.add_argument("--update-hosts", action="store_true")
    ap.add_argument("--name", required=True)
    ap.add_argument("--host", action="append", required=True, help="an alias from the ssh config; repeat")
    ap.add_argument("--ssh-config", default="/home/user/.ssh/config")
    ap.add_argument("--known-hosts", default="/home/user/.ssh/known_hosts")
    ap.add_argument("--state-dir", default="/var/lib/keeper")
    ap.add_argument("--recipients", default="/etc/keeper/recipients.txt")
    ap.add_argument("--age-bin", default="/opt/keeper/bin/age")
    ap.add_argument("--ssh-bin", default="ssh")
    ap.add_argument("--keygen-bin", default="ssh-keygen")
    ap.add_argument("--owner", default="keeper", help="the vault files' owner ('' keeps the caller: scratch runs)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args(argv)

    if not NAME_RE.match(a.name) or not all(ALIAS_RE.match(h) for h in a.host):
        sys.stderr.write("STOPPED: a name or alias has characters outside [A-Za-z0-9_.-]\n")
        return 2
    if not a.update_hosts and not a.key:
        sys.stderr.write("STOPPED: --key is needed (or --update-hosts for a key already in the vault)\n")
        return 2
    if a.update_hosts:
        return update_hosts(a)
    with open(a.key, "rb") as f:
        data = f.read()
    if not data.startswith(b"-----BEGIN ") or b"PRIVATE KEY-----" not in data:
        sys.stderr.write("STOPPED: %s is not a private key file\n" % a.key)
        return 3
    pub = subprocess.run([a.keygen_bin, "-y", "-P", "", "-f", a.key], capture_output=True, text=True)
    if pub.returncode != 0:
        sys.stderr.write("STOPPED: %s has a passphrase (or is unreadable): not imported, it stays a residual\n" % a.name)
        return 3
    pub_id = hashlib.sha256(base64.b64decode(pub.stdout.split()[1])).hexdigest()[:12]

    hosts, kh_lines = resolve_all(a)
    if not hosts:
        sys.stderr.write("STOPPED: no host left to allow\n")
        return 3
    return store(a, data, pub_id, hosts, kh_lines)


def resolve_all(a):
    hosts, kh_lines = [], {}
    for alias in a.host:
        dest = resolve(alias, a.ssh_config, a.ssh_bin)
        keys = host_keys(dest, a.known_hosts, a.keygen_bin) if dest else []
        if not dest or not keys:
            print("%-28s SKIPPED: %s" % (alias, "not in the ssh config" if not dest else "no host key in known_hosts (log in once first)"))
            continue
        hosts.append([alias, dest])
        kh_lines[dest] = keys
        print("%-28s ok: %d host key(s)" % (alias, len(keys)))
    return hosts, kh_lines


def owner_ids(a):
    if not a.owner:
        return None, None
    pw = pwd.getpwnam(a.owner)
    return pw.pw_uid, pw.pw_gid


def write_known_hosts(a, kh_lines, uid, gid):
    sshdir = os.path.join(a.state_dir, "ssh")
    os.makedirs(sshdir, mode=0o700, exist_ok=True)
    if uid is not None:
        os.chown(sshdir, uid, gid)
    khp = os.path.join(sshdir, "known_hosts")
    keep = []
    if os.path.exists(khp):
        with open(khp, encoding="utf-8") as f:
            keep = [line for line in f if line.split(" ", 1)[0] not in kh_lines]
    body = "".join(keep) + "".join("%s %s\n" % (dest, k) for dest, keys in sorted(kh_lines.items()) for k in keys)
    write_owned(khp, body.encode(), 0o600, uid, gid)


def update_hosts(a):
    idx_path, bind_path = os.path.join(a.state_dir, "index.json"), os.path.join(a.state_dir, "bindings.json")
    idx = json.load(open(idx_path)) if os.path.exists(idx_path) else {}
    binds = json.load(open(bind_path)) if os.path.exists(bind_path) else {}
    vid = binds.get("ssh:" + a.name)
    if not vid or vid not in idx:
        sys.stderr.write("STOPPED: %s is not in the vault; import it with --key first\n" % a.name)
        return 3
    hosts, kh_lines = resolve_all(a)
    if not hosts:
        sys.stderr.write("STOPPED: no host left to allow\n")
        return 3
    if a.dry_run:
        print("would set %s hosts to: %s" % (a.name, ", ".join(h[0] for h in hosts)))
        return 0
    uid, gid = owner_ids(a)
    write_known_hosts(a, kh_lines, uid, gid)
    idx[vid]["ssh_hosts"] = hosts
    idx[vid]["hosts_updated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_owned(idx_path, json.dumps(idx, indent=1, sort_keys=True).encode(), 0o600, uid, gid)
    print("%s (%s) now allowed for: %s. Restart keeper.service to load it." % (a.name, vid, ", ".join(h[0] for h in hosts)))
    return 0


def store(a, data, pub_id, hosts, kh_lines):

    recipients = [r for r in open(a.recipients, encoding="utf-8").read().split() if r.startswith("age1")]
    if len(set(recipients)) < 2:
        sys.stderr.write("STOPPED: the recipients file must hold two different public keys\n")
        return 3
    vault = os.path.join(a.state_dir, "vault")
    idx_path, bind_path = os.path.join(a.state_dir, "index.json"), os.path.join(a.state_dir, "bindings.json")
    idx = json.load(open(idx_path)) if os.path.exists(idx_path) else {}
    binds = json.load(open(bind_path)) if os.path.exists(bind_path) else {}
    if "ssh:" + a.name in binds and not a.force:
        print("%s already in the vault as %s: nothing done (--force imports again)" % (a.name, binds["ssh:" + a.name]))
        return 0
    if a.dry_run:
        print("would import %s (public key %s) for %d host(s); nothing written" % (a.name, pub_id, len(hosts)))
        return 0

    uid, gid = owner_ids(a)
    cmd = [a.age_bin]
    for r in recipients:
        cmd += ["-r", r]
    enc = subprocess.run(cmd, input=data, capture_output=True)
    del data
    if enc.returncode != 0 or not enc.stdout.startswith(b"age-encryption.org/v1"):
        sys.stderr.write("STOPPED: age could not encrypt (nothing written)\n")
        return 4
    vid = "".join(secrets.choice(ALPHABET) for _ in range(8))
    while vid in idx:
        vid = "".join(secrets.choice(ALPHABET) for _ in range(8))
    write_owned(os.path.join(vault, vid + ".age"), enc.stdout, 0o600, uid, gid)

    write_known_hosts(a, kh_lines, uid, gid)

    idx[vid] = {"kind": "ssh", "ssh_name": a.name, "source": "ssh-import", "ssh_hosts": hosts, "public_key_id": pub_id,
                "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "exposed_to_jarvis": "yes",
                "needs_rotation": "unknown"}
    binds["ssh:" + a.name] = vid
    for p, obj in ((idx_path, idx), (bind_path, binds)):
        write_owned(p, json.dumps(obj, indent=1, sort_keys=True).encode(), 0o600, uid, gid)
    print("imported %s as %s (public key %s) for: %s. The file in ~/.ssh is unchanged."
          % (a.name, vid, pub_id, ", ".join(h[0] for h in hosts)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
