#!/usr/bin/env python3
"""Import values from ~/.openclaw/.env (and systemd drop-ins) into the keeper's vault (turn 07). Run AS ROOT.

FOR: runbook step 14. The values that move-config-keys.py moved out of openclaw.json become vault entries the keeper
     can use through the http verb, bound to their catalogue service. The .env file is left as it is: switching a
     consumer to the proxy is a separate, per-consumer step (runbook), and only then may its .env line go.
DERIVED: 2026-11-28. Names come from the block move-config-keys.py writes ("# moved from openclaw.json by
     move-config-keys.py <stamp>" followed by NAME=value lines), plus --extra NAME (other .env lines) and --dropin FILE
     (Environment=NAME=value lines of a systemd drop-in). A value is never printed, logged or put in an argument: it goes
     to `age` on stdin, encrypted to /etc/keeper/recipients.txt. The output names each NAME with its vault id and service.
CHANGE: the binding of NAME to a service is the catalogue's "env" field. A name already imported is skipped (the index
     records env_name); --force imports again under a new id.
     --json FILE FIELD NAME (2026-11-29): a value kept in a JSON file instead of .env (the Amazon device token in
     ~/.config/jarvis/amazon-es.device.json, field refresh_token), imported under NAME. The file is read, never changed.
     --json alone does not read .env, so it imports only what it names.

Usage: import_env.py [--env FILE] [--extra NAME ...] [--dropin FILE ...] [--json FILE FIELD NAME ...] [--state-dir DIR]
                     [--recipients FILE] [--catalogue FILE] [--age-bin PATH] [--owner keeper] [--dry-run] [--force]
"""
import argparse
import json
import os
import pwd
import re
import secrets
import subprocess
import sys
import tempfile
import time

MARK = "# moved from openclaw.json by move-config-keys.py"
LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"


def unquote(v):
    return v[1:-1] if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"" else v


def read_env(path):
    """-> (values {NAME: value}, names in the move-config-keys block, in order)."""
    values, block, inside = {}, [], False
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if line.startswith(MARK):
                inside = True
                continue
            if line.startswith("#") or not line.strip():
                inside = False if line.startswith("#") else inside
                continue
            m = LINE.match(line)
            if m:
                values[m.group(1)] = unquote(m.group(2))
                if inside:
                    block.append(m.group(1))
    return values, block


def read_dropin(path):
    out = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            m = re.match(r'^\s*Environment="?([A-Za-z_][A-Za-z0-9_]*)=(.*?)"?\s*$', line.rstrip("\n"))
            if m:
                out[m.group(1)] = m.group(2)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="Import .env values into the keeper vault (root).")
    ap.add_argument("--env", default="/home/user/.openclaw/.env")
    ap.add_argument("--extra", nargs="*", default=[])
    ap.add_argument("--dropin", nargs="*", default=[])
    ap.add_argument("--json", nargs=3, action="append", default=[], metavar=("FILE", "FIELD", "NAME"),
                    help="a top-level string field of a JSON file, imported as NAME")
    ap.add_argument("--state-dir", default="/var/lib/keeper")
    ap.add_argument("--recipients", default="/etc/keeper/recipients.txt")
    ap.add_argument("--catalogue", default="/etc/keeper/catalogue.json")
    ap.add_argument("--age-bin", default="/opt/keeper/bin/age")
    ap.add_argument("--owner", default="keeper", help="the vault files' owner ('' keeps the caller: scratch runs)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args(argv)

    # --json alone imports only those values: the .env block is not read, so nothing else is imported on the way
    values, names = ({}, []) if a.json and not a.extra and not a.dropin else read_env(a.env)
    names = names + [n for n in a.extra if n not in names]
    for path, field, name in a.json:
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name):
            sys.stderr.write("STOPPED: --json NAME must look like an environment name\n")
            return 2
        with open(path, encoding="utf-8") as f:
            v = json.load(f).get(field)
        if isinstance(v, str):
            values[name] = v
        if name not in names:
            names.append(name)
    with open(a.catalogue, encoding="utf-8") as f:
        services = json.load(f)["services"]
    by_env = {s.get("env"): name for name, s in services.items() if s.get("env")}
    for d in a.dropin:  # a drop-in holds other settings too: take only catalogue names and names given with --extra
        for n, v in read_dropin(d).items():
            if n in by_env or n in a.extra:
                values.setdefault(n, v)
                if n not in names:
                    names.append(n)
    recipients = [r for r in open(a.recipients, encoding="utf-8").read().split() if r.startswith("age1")]
    if len(set(recipients)) < 2:
        sys.stderr.write("STOPPED: the recipients file must hold two different public keys\n")
        return 3
    vault = os.path.join(a.state_dir, "vault")
    idx_path = os.path.join(a.state_dir, "index.json")
    bind_path = os.path.join(a.state_dir, "bindings.json")
    idx = json.load(open(idx_path)) if os.path.exists(idx_path) else {}
    binds = json.load(open(bind_path)) if os.path.exists(bind_path) else {}
    done = {e.get("env_name"): vid for vid, e in idx.items() if e.get("env_name")}
    uid = gid = None
    if a.owner:
        pw = pwd.getpwnam(a.owner)
        uid, gid = pw.pw_uid, pw.pw_gid
    imported = 0
    for name in names:
        service = by_env.get(name, "-")
        if name not in values or not values[name] or values[name].startswith("${"):
            print("%-45s skipped (no value in the given files)" % name)
            continue
        if name in done and not a.force:
            print("%-45s already in the vault as %s (service %s)" % (name, done[name], service))
            continue
        vid = "".join(secrets.choice(ALPHABET) for _ in range(8))
        while vid in idx:
            vid = "".join(secrets.choice(ALPHABET) for _ in range(8))
        if a.dry_run:
            print("%-45s would import as %s (service %s, tier %s)" % (name, vid, service, services.get(service, {}).get("tier", "-")))
            continue
        cmd = [a.age_bin]
        for r in recipients:
            cmd += ["-r", r]
        r = subprocess.run(cmd, input=values[name].encode("utf-8"), capture_output=True)
        if r.returncode != 0 or not r.stdout.startswith(b"age-encryption.org/v1"):
            print("%-45s FAILED to encrypt (nothing written)" % name)
            continue
        fd, tmp = tempfile.mkstemp(dir=vault, prefix=".imp-")
        with os.fdopen(fd, "wb") as f:
            f.write(r.stdout)
        os.chmod(tmp, 0o600)
        if uid is not None:
            os.chown(tmp, uid, gid)
        os.replace(tmp, os.path.join(vault, vid + ".age"))
        idx[vid] = {"source": "env-import", "env_name": name, "service_guess": service, "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "exposed_to_jarvis": "yes", "needs_rotation": "unknown"}
        if service != "-":
            binds[service] = vid
        imported += 1
        print("%-45s imported as %s (service %s, tier %s)" % (name, vid, service, services.get(service, {}).get("tier", "-")))
    if not a.dry_run:
        for p, obj in ((idx_path, idx), (bind_path, binds)):
            fd, tmp = tempfile.mkstemp(dir=a.state_dir, prefix=".imp-")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(obj, f, indent=1, sort_keys=True)
            os.chmod(tmp, 0o600)
            if uid is not None:
                os.chown(tmp, uid, gid)
            os.replace(tmp, p)
    print("imported: %d; bound services: %s" % (imported, ", ".join(sorted(binds)) or "none"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
