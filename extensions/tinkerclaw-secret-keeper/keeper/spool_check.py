#!/usr/bin/env python3
"""spool_check: the keeper-side check of what the scrubber redacted, with no trust in the agent (turn 19).

FOR: on 2026-11-29 the scrubber redacted 15,187 findings while the keeper was down, checked only by the structure of
     the age file. Their originals are in the spool. This command proves, with the keeper key, that every redaction can
     be undone: for each handle of a ledger `redacted` row, its spool file exists, opens with the keeper key, and holds
     the value whose 12-hex digest its record names (records.jsonl; a value under 20 characters has no digest: it
     only has to open). Counts only; no value, digest or handle is printed.
WHY ROOT: the spool is the agent's user's (0700), so the keeper user cannot read it, and the keeper key is the keeper's.
     Root reads both. The result goes to <keeper state_dir>/spool-check.json, which the keeper reads: a failure, or a
     check older than 26 h once one has run, opens the `spool_check` alarm.
--sort: every *.age file of the spool in one of: `redacted` (a handle a store points to), `object` (a stored original
     line or cell, the undo copies), `pending` (an attempt or an adoption still waiting for the keeper), `leftover`
     (a file of a refused attempt: no store points to it). Leftovers are listed in --list with their size. Nothing is
     deleted: that is the architect's call.
RUN (root): python3 -I /opt/keeper/spool_check.py [--sort] [--list FILE]
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time

HANDLE = re.compile(r"^\[\[SECRET:([a-z2-7]{8})\]\]$")
HOME = "/home/user"


def redacted_handles(ledger):
    out = set()
    with open(ledger, encoding="utf-8", errors="replace") as f:
        for line in f:
            p = line.rstrip("\n").split("\t")
            if len(p) >= 8 and p[7] == "redacted":
                m = HANDLE.match(p[3])
                if m:
                    out.add(m.group(1))
    return out


def record_digests(records):
    out = {}
    try:
        with open(records, encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("kind") == "adoption" and r.get("handle"):
                    m = HANDLE.match(r["handle"]) if r["handle"].startswith("[[") else re.match(r"^([a-z2-7]{8})$", r["handle"])
                    if m:
                        out[m.group(1)] = r.get("digest")
    except OSError:
        pass
    return out


def jload(p):
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def check(a):
    hids = redacted_handles(a.ledger)
    dig = record_digests(os.path.join(a.spool, "records.jsonl"))
    res = {"checked": 0, "ok": 0, "missing": 0, "no_open": 0, "mismatch": 0, "no_record": 0}
    for hid in sorted(hids):
        res["checked"] += 1
        p = os.path.join(a.spool, hid + ".age")
        if not os.path.exists(p):
            res["missing"] += 1
            continue
        r = subprocess.run([a.age, "-d", "-i", a.key, p], capture_output=True)
        if r.returncode != 0:
            res["no_open"] += 1
            continue
        want = dig.get(hid, "absent")
        if want == "absent":
            res["no_record"] += 1
        elif want is not None and hashlib.sha256(r.stdout).hexdigest()[:12] != want:
            res["mismatch"] += 1
            continue
        res["ok"] += 1
        del r
    res["failed"] = res["missing"] + res["no_open"] + res["mismatch"]
    return res, hids


def sort(a, hids, listing):
    pending = set(jload(os.path.join(a.spool, "unconfirmed.json"))) | set(jload(os.path.join(a.spool, "attempts.json")).values())
    out = {k: {"files": 0, "bytes": 0} for k in ("redacted", "object", "pending", "leftover")}
    left = []
    for name in os.listdir(a.spool):
        if not name.endswith(".age"):
            continue
        stem, size = name[:-4], os.path.getsize(os.path.join(a.spool, name))
        kind = ("redacted" if stem in hids else "object" if "-" in stem else "pending" if stem in pending else "leftover")
        out[kind]["files"] += 1
        out[kind]["bytes"] += size
        if kind == "leftover":
            left.append((name, size))
    if listing:
        with open(listing, "w", encoding="utf-8") as f:
            for name, size in sorted(left):
                f.write("%s\t%d\n" % (name, size))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--spool", default="/var/lib/keeper/spool")
    ap.add_argument("--ledger", default=HOME + "/.local/state/keeper/ledger.tsv")
    ap.add_argument("--key", default="/var/lib/keeper/keeper.key")
    ap.add_argument("--age", default="/opt/keeper/bin/age")
    ap.add_argument("--out", default="/var/lib/keeper/spool-check.json")
    ap.add_argument("--sort", action="store_true")
    ap.add_argument("--list", help="with --sort: write the leftover file names and sizes here")
    a = ap.parse_args(argv)
    t = time.time()
    res, hids = check(a)
    res["time"] = int(t)
    res["seconds"] = round(time.time() - t, 1)
    if a.sort:
        res["spool"] = sort(a, hids, a.list)
    tmp = a.out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(res, f, sort_keys=True)
    os.chmod(tmp, 0o644)
    os.replace(tmp, a.out)
    print(json.dumps(res, sort_keys=True))
    return 1 if res["failed"] else 0


if __name__ == "__main__":
    sys.exit(main())
