#!/usr/bin/env python3
"""Pack old forensic dumps (forensic-dumps/*.json) into .json.zst, losslessly.

FOR: the archive held 54 GB of plain JSON on the Pi (2026-12-24) and all call traffic is kept, so old dumps are packed,
never deleted or cut. New dumps are already written packed by the gateway (src/forensic/dump-file.ts); this script
handles the files written before that.

Every file: zstd -3 into <dest>/<name>.zst.partial, unpack that and compare its SHA-256 with the original's, copy the
original's mode and times onto it, then rename it into place. The first mismatch stops the run (exit 3). Files changed
in the last --min-age seconds or held open by a process are skipped. A rerun skips files whose packed copy already
unpacks to the original (resume). Runs at nice 19 and idle I/O priority.

Two modes:
  --dest DIR   copy mode (default and safe): originals are never touched.
  --replace    in place: after the check, the original is removed. Needs dest == src. Owner's yes required first.

Usage:
  forensic-pack-dumps.py --src ~/.openclaw/forensic-dumps --dest /some/copy/dir [--limit N] [--json]
  forensic-pack-dumps.py --src ~/.openclaw/forensic-dumps --replace [--limit N]
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time

CHUNK = 1 << 20


class Mismatch(Exception):
    pass


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


def unpacked_sha256(path):
    """SHA-256 of what a .zst file unpacks to, streamed. None when it does not unpack."""
    h = hashlib.sha256()
    with subprocess.Popen(["zstd", "-dcq", "--", path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p:
        for b in iter(lambda: p.stdout.read(CHUNK), b""):
            h.update(b)
        if p.wait() != 0:
            return None
    return h.hexdigest()


def open_paths(src):
    """Every file under src some process holds open (one walk of /proc, at start and between batches)."""
    real = os.path.realpath(src) + "/"
    held = set()
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        fd_dir = "/proc/%s/fd" % pid
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        for fd in fds:
            try:
                t = os.readlink(os.path.join(fd_dir, fd))
            except OSError:
                continue
            if t.startswith(real):
                held.add(t)
    return held


def low_priority():
    try:
        os.nice(19)
    except OSError:
        pass
    if shutil.which("ionice"):
        subprocess.run(["ionice", "-c3", "-p", str(os.getpid())], stderr=subprocess.DEVNULL, check=False)


def pack_one(src_path, out, st):
    """Pack src_path to out, verified. -> packed size. Raises Mismatch."""
    part = out + ".partial"
    if os.path.exists(part):
        os.remove(part)
    res = subprocess.run(["zstd", "-3", "-q", "--no-progress", "-o", part, "--", src_path],
                         stderr=subprocess.PIPE, check=False)
    if res.returncode != 0:
        if os.path.exists(part):
            os.remove(part)
        raise Mismatch("zstd failed on %s: %s" % (src_path, res.stderr[:200].decode("utf-8", "replace")))
    want = sha256_file(src_path)
    got = unpacked_sha256(part)
    if got != want:
        raise Mismatch("SHA-256 differs for %s: original %s, unpacked %s (kept as %s)" % (src_path, want, got, part))
    os.chmod(part, st.st_mode & 0o7777)
    os.utime(part, ns=(st.st_atime_ns, st.st_mtime_ns))
    with open(part, "rb") as f:
        os.fsync(f.fileno())
    os.replace(part, out)
    return os.path.getsize(out)


def run(args):
    src = os.path.abspath(os.path.expanduser(args.src))
    dest = os.path.abspath(os.path.expanduser(args.dest)) if args.dest else src
    if args.replace and dest != src:
        print("--replace packs in place: leave --dest out", file=sys.stderr)
        return 2
    if not args.replace and dest == src:
        print("copy mode needs --dest (another folder); in place needs --replace", file=sys.stderr)
        return 2
    os.makedirs(dest, exist_ok=True)
    low_priority()
    names = sorted(n for n in os.listdir(src) if n.endswith(".json"))
    if args.limit:
        names = names[: args.limit]
    held = open_paths(src)
    held_at = time.monotonic()
    s = {"packed": 0, "resumed": 0, "skipped_recent": 0, "skipped_open": 0, "skipped_changed": 0, "removed": 0,
         "bytes_in": 0, "bytes_out": 0, "errors": 0}
    now = time.time()
    t0 = time.monotonic()
    rc = 0
    for i, name in enumerate(names):
        if time.monotonic() - held_at > 60:
            held, held_at = open_paths(src), time.monotonic()
        p = os.path.join(src, name)
        out = os.path.join(dest, name + ".zst")
        try:
            st = os.stat(p)
        except FileNotFoundError:
            continue
        if now - st.st_mtime < args.min_age:
            s["skipped_recent"] += 1
            continue
        if os.path.realpath(p) in held:
            s["skipped_open"] += 1
            continue
        if args.min_free_gb and shutil.disk_usage(dest).free < args.min_free_gb * 1e9:
            print("stopped: less than %s GB free on %s" % (args.min_free_gb, dest), file=sys.stderr)
            rc = 4
            break
        try:
            if os.path.exists(out) and unpacked_sha256(out) == sha256_file(p):
                s["resumed"] += 1
                size = os.path.getsize(out)
            else:
                size = pack_one(p, out, st)
                s["packed"] += 1
            s["bytes_in"] += st.st_size
            s["bytes_out"] += size
            if args.replace:
                st2 = os.stat(p)
                if (st2.st_size, st2.st_mtime_ns, st2.st_ino) != (st.st_size, st.st_mtime_ns, st.st_ino):
                    s["skipped_changed"] += 1  # written while we packed: keep it, the next run takes it
                    os.remove(out)
                    continue
                os.remove(p)
                s["removed"] += 1
        except Mismatch as e:
            print("STOP: %s" % e, file=sys.stderr)
            rc = 3
            break
        except OSError as e:
            s["errors"] += 1
            print("error on %s: %s" % (p, e), file=sys.stderr)
        if args.progress and (i + 1) % args.progress == 0:
            print("%d/%d  in %.2f GB  out %.2f GB  %.0f s" % (i + 1, len(names), s["bytes_in"] / 1e9,
                                                             s["bytes_out"] / 1e9, time.monotonic() - t0), flush=True)
    s["files_seen"] = len(names)
    s["seconds"] = round(time.monotonic() - t0, 1)
    s["ratio"] = round(s["bytes_in"] / s["bytes_out"], 2) if s["bytes_out"] else None
    s["exit"] = rc
    print(json.dumps(s) if args.json else "\n".join("%s: %s" % kv for kv in s.items()))
    return rc


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", default="~/.openclaw/forensic-dumps")
    ap.add_argument("--dest")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--min-age", type=float, default=600, help="skip files changed less than this many seconds ago")
    ap.add_argument("--min-free-gb", type=float, default=5)
    ap.add_argument("--progress", type=int, default=1000)
    ap.add_argument("--json", action="store_true")
    return run(ap.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
