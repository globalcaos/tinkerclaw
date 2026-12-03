#!/usr/bin/env python3
"""Seal plain backups of the config and .env: age-encrypt to the keeper's recipients, remove the plain copy (turn 09).

FOR: a key that left .env must not stay in clear in the backups made on the way (.bak-switch-*, .bak-keeper-*), nor in
     the older copies that pile up beside the config (openclaw.json.clobbered.*, *.fork-*.bak, .last-good, .bak-*).
     Same pattern as the database backups (scrubberd.seal_backup, master decision 3 of turn 05): encrypted to the
     recipients (keeper + recovery), structural check, then the plain copy is removed. A sealed copy is still a
     backup: `age -d -i <keeper.key or recovery key> FILE.age > FILE` restores it.
FROM: master's decisions of 2026-11-28 17:45 (turn 08 review, item 4) and the turn-09 brief A3.
NOT:  it never touches the live openclaw.json or .env, never a symlink, never a file outside the backup name patterns,
      and it prints no value: names, sizes, modes and counts by detector rule only.

  classify [--dir ~/.openclaw] [--tickets DIR]   list the plain copies, count key findings by rule, open L2 tickets,
                                                 write the list to seal and print the ONE command that seals it
  seal FILE... | --list FILE [--yes]             without --yes: what it would do. With --yes: seal each file.
"""
import argparse
import fnmatch
import hashlib
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scrubber"))
import adopt  # noqa: E402
import detect  # noqa: E402

HOME = os.path.expanduser("~")
# backup names beside the config; the live files themselves never match
PATTERNS = ["openclaw.json.*", ".env.*", "*.fork-*.bak", "*.last-good"]
LIVE = {"openclaw.json", ".env"}
STATE = os.path.join(HOME, ".local", "state", "keeper")


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def short(p):
    return p.replace(HOME, "~", 1) if p.startswith(HOME) else p


def is_backup(path):
    n = os.path.basename(path)
    if n in LIVE or n.endswith(".age") or n.endswith(".tmp"):
        return False
    return any(fnmatch.fnmatch(n, p) for p in PATTERNS)


def find_backups(d):
    out = []
    for n in sorted(os.listdir(d)):
        p = os.path.join(d, n)
        if is_backup(p) and os.path.isfile(p) and not os.path.islink(p):
            out.append(p)
    return out


def counts(path, det):
    with open(path, "rb") as f:
        text = f.read().decode("utf-8", "replace")
    c = {}
    for s in detect.detect(text, det):
        c[s["rule"]] = c.get(s["rule"], 0) + 1
    return c


def classify(a):
    det = detect.load_detectors()
    rows = []
    for p in find_backups(a.dir):
        st = os.stat(p)
        c = counts(p, det)
        d2 = sum(n for r, n in c.items() if r.startswith("d2-"))
        d3 = sum(n for r, n in c.items() if r.startswith("d3-"))
        rows.append({"file": short(p), "bytes": st.st_size, "mode": "%o" % (st.st_mode & 0o777),
                     "mtime": time.strftime("%Y-%m-%d", time.gmtime(st.st_mtime)), "d2": d2, "d3": d3,
                     "rules": c, "class": "L2 credential copy" if d2 else ("L2 suspect copy (D3 only)" if d3
                                                                                    else "config copy, no key found")})
    os.makedirs(a.tickets, mode=0o700, exist_ok=True)
    seal = []
    for r in rows:
        if r["class"] == "config copy, no key found":
            continue
        seal.append(r["file"].replace("~", HOME, 1))
        tid = hashlib.sha256(("%s|credential-copy" % r["file"]).encode()).hexdigest()[:12]
        tp = os.path.join(a.tickets, tid + ".json")
        old = json.load(open(tp, encoding="utf-8")) if os.path.exists(tp) else {}
        ticket = {"id": tid, "file": r["file"], "line": None, "rule": "credential-copy", "class": "L2",
                  "proposed_verb": "seal (install/seal-backups.py)", "counts_by_rule": r["rules"], "mode": r["mode"],
                  "opened": old.get("opened", now()), "last_seen": now(), "status": old.get("status", "open")}
        with open(tp + ".tmp", "w", encoding="utf-8") as f:
            json.dump(ticket, f, indent=1, sort_keys=True)
        os.chmod(tp + ".tmp", 0o600)
        os.replace(tp + ".tmp", tp)
    os.makedirs(os.path.dirname(a.out), mode=0o700, exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        f.write("".join(p + "\n" for p in seal))
    os.chmod(a.out, 0o600)
    print("| file | bytes | mode | date | D2 | D3 | class |")
    print("|---|---|---|---|---|---|---|")
    for r in rows:
        print("| %s | %d | %s | %s | %d | %d | %s |" % (r["file"], r["bytes"], r["mode"], r["mtime"], r["d2"], r["d3"], r["class"]))
    print()
    print("%d copies: %d hold a provider-format key (D2), %d only D3 suspects; %d listed and ticketed in %s; "
          "%d readable by group or others" % (len(rows), sum(1 for r in rows if r["d2"]), sum(1 for r in rows if r["d3"] and not r["d2"]),
                                              len(seal), short(a.tickets), sum(1 for r in rows if int(r["mode"], 8) & 0o077)))
    print("list to seal: %s" % short(a.out))
    print("after review, ONE command: python3 %s seal --list %s --yes" % (short(os.path.abspath(__file__)), short(a.out)))
    return 0


def seal_file(path, recipients_path, ledger, reason):
    """Encrypt path to the recipients as path.age (0600), check it, remove the plain copy. -> sealed path."""
    if not is_backup(path) or os.path.islink(path) or not os.path.isfile(path):
        raise adopt.AdoptError("not a plain backup file")
    recipients = adopt.read_recipients(recipients_path)
    sealed = path + ".age"
    if os.path.exists(sealed):
        raise adopt.AdoptError("a sealed copy already exists")
    tmp = sealed + ".tmp"
    cmd = [adopt.age_binary()]
    for r in recipients:
        cmd += ["-r", r]
    old = os.umask(0o077)
    try:
        res = subprocess.run(cmd + ["-o", tmp, path], capture_output=True)  # age reads the file: no second plain copy
    finally:
        os.umask(old)
    if res.returncode != 0 or not adopt.structural_ok(tmp, recipients):
        if os.path.exists(tmp):
            os.remove(tmp)
        raise adopt.AdoptError("age could not seal the file")
    os.chmod(tmp, 0o600)
    os.replace(tmp, sealed)
    size = os.path.getsize(path)
    os.remove(path)
    os.makedirs(os.path.dirname(ledger), mode=0o700, exist_ok=True)
    fd = os.open(ledger, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as f:
        f.write(json.dumps({"at": now(), "file": short(path), "sealed": short(sealed), "plain_bytes": size,
                            "reason": reason}) + "\n")
    return sealed


def seal(a):
    files = list(a.files)
    if a.list:
        with open(a.list, encoding="utf-8") as f:
            files += [x.strip() for x in f if x.strip()]
    if not files:
        print("nothing to seal")
        return 0
    bad = 0
    for p in files:
        p = os.path.abspath(os.path.expanduser(p))
        if not is_backup(p) or os.path.islink(p) or not os.path.isfile(p):
            print("SKIP %s: not a plain backup file (live file, symlink, sealed or missing)" % short(p))
            bad += 1
            continue
        if not a.yes:
            print("would seal %s -> %s.age (plain copy removed)" % (short(p), short(p)))
            continue
        try:
            print("sealed %s" % short(seal_file(p, a.recipients, a.ledger, a.reason)))
        except adopt.AdoptError as e:
            print("FAILED %s: %s" % (short(p), e))
            bad += 1
    if not a.yes:
        print("dry run: add --yes to seal")
    return 1 if bad else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("classify")
    c.add_argument("--dir", default=os.path.join(HOME, ".openclaw"))
    c.add_argument("--tickets", default=os.path.join(STATE, "tickets"))
    c.add_argument("--out", default=os.path.join(STATE, "seal-list-%s.txt" % time.strftime("%Y%m%d")))
    s = sub.add_parser("seal")
    s.add_argument("files", nargs="*")
    s.add_argument("--list")
    s.add_argument("--yes", action="store_true")
    s.add_argument("--recipients", default="/etc/keeper/recipients.txt")
    s.add_argument("--ledger", default=os.path.join(STATE, "sealed-backups.jsonl"))
    s.add_argument("--reason", default="owner-reviewed list")
    a = ap.parse_args(argv)
    return classify(a) if a.cmd == "classify" else seal(a)


if __name__ == "__main__":
    sys.exit(main())
