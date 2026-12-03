#!/usr/bin/env python3
"""Secret Keeper scrubber, REPORT-ONLY mode (plan unit 1.5). Standard library only.

FOR: finding secret-shaped values in the stores of census section 3 and writing a private report. It changes nothing:
     it never edits, deletes or renames a store, and a database is opened read-only. Redaction (plan 4.7) is a later
     step and is not in this file.
DERIVED: 2026-11-27, turn 02. Detectors: rules/detectors.json through detect.py. Output: only what safeout.py allows
     (path, mode, size, counts, rule id, offset, 12-hex digest of a value of 20 or more characters).
CHANGE: a new store kind is a new adapter plus a line in STORES; a new class rule goes in finding_class(). Keep every
     output call going through safeout.

Usage: scan.py --root DIR [--root FILE ...] --out DIR [--state FILE] [--full] [--raw-limit-mb N] [--max-decompressed-mb N]

Adapters
  jsonl   each line parsed as JSON; every string leaf is scanned; location = file@byte-of-record#key.path
  json    one document, same leaves (documents over 64 MB are scanned as text)
  text    blocks of whole lines; location = file@byte
  sqlite  raw bytes of the main file (view raw), raw bytes of the -wal file (view wal), and every TEXT-like column of
          every ordinary table (view col). Opened read-only; with an unreadable -wal the WAL rows are not applied
          (counted as wal_not_applied) and the raw views still cover them.
  gz      decompressed as a stream, then jsonl or text; capped by --max-decompressed-mb

Change tracking (state file): a file is skipped when size and mtime are unchanged; a file over 2 KB that changed but
kept its first 64 KB and the 64 KB before the last scanned line is scanned from there (appended); anything else is
scanned whole. A database is skipped when its size, mtime, -wal size, -wal mtime and header change counter are
unchanged. The sqlite data_version is recorded but is a per-connection counter: it only helps inside one process.
Files under 2 KB get no stored hash (plan 4.9 rule 5: no fingerprint of a short secret). Limit: a same-size in-place
edit in the middle of a large file is not seen until a --full run.

Classes (plan 4.8; the split of D2 and D3 is my reading of it, change it in finding_class): D3 findings are L4
(looks like a password, not sure); D2 findings are L1 in a transcript, log, note or database, L2 in config or code,
L3 in a git store or archive.
"""
import argparse
import bisect
import datetime
import fnmatch
import gzip
import json
import os
import re
import signal
import sqlite3
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import detect  # noqa: E402
import safeout  # noqa: E402

BATCH_CHARS = 64 * 1024
TEXT_BLOCK = 4 * 1024 * 1024
RAW_OVERLAP = 4096
SMALL_FILE = 2048
WINDOW = 64 * 1024
JSON_DOC_LIMIT = 8 * 1024 * 1024  # a larger JSON document is read as text blocks: parsing 500 MB would need several GB of objects
SQLITE_MAGIC = b"SQLite format 3\x00"

# (glob on the ~-form path, store id, kind). First match wins.
STORES = [
    ("*/.git/*", "git-store", "git"),
    ("*/agents/*/sessions/*", "sessions", "transcript"),
    ("*/.claude/projects/*", "claude-projects", "transcript"),
    ("*/forensic-sessions/*", "forensic-sessions", "transcript"),
    ("*/cc-forensics/*", "cc-forensics", "transcript"),
    ("*/engram/*", "engram", "db"),
    ("*/memory/*", "memory-notes", "note"),
    ("*/logs/*", "logs", "log"),
    ("*.log", "logs", "log"),
]
CONFIG_SUFFIXES = (".env", ".service", ".conf", ".ini", ".toml", ".yaml", ".yml", ".cfg", ".py", ".ts", ".js", ".mjs", ".sh", ".json")
DB_SUFFIXES = (".sqlite", ".db", ".sqlite3")
SKIP_DIRS = {"node_modules", ".git", "__pycache__"}


def tilde(path):
    return path.replace(os.path.expanduser("~"), "~", 1)


def classify_store(path, is_db=False):
    p = tilde(path)
    for pattern, store, kind in STORES:
        if fnmatch.fnmatch(p, pattern):
            return store, ("db" if is_db and kind in ("note", "log", "other") else kind)
    if is_db or p.endswith(DB_SUFFIXES):
        return "databases", "db"
    base = p[:-3] if p.endswith(".gz") else p
    if base.endswith(CONFIG_SUFFIXES) or os.path.basename(base) in (".profile", ".bashrc", ".npmrc"):
        return "config-code", "config"
    return "other", "other"


def finding_class(rule_id, kind):
    if rule_id.startswith("d3-"):
        return "L4"
    return {"git": "L3", "archive": "L3", "config": "L2"}.get(kind, "L1")


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ------------------------------------------------------------------ state
class State:
    def __init__(self, path):
        self.path = path
        try:
            with open(path, encoding="utf-8") as f:
                self.data = json.load(f)
        except (OSError, ValueError):
            self.data = {"version": 1, "files": {}, "dbs": {}}

    def save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.data, f, separators=(",", ":"))
        os.replace(tmp, self.path)


def hash_window(f, start, end):
    import hashlib

    f.seek(start)
    return hashlib.sha256(f.read(max(0, end - start))).hexdigest()


# ------------------------------------------------------------------ findings and the batch accumulator
class Run:
    def __init__(self, out_dir, detectors, fake_marker=""):
        self.det = detectors
        self.fake_marker = fake_marker
        self.out_dir = out_dir
        # ONE clock reading for both parts (turn 05c): seconds from strftime() and microseconds from a second reading
        # straddled a second boundary under load, so a later run got a lower name and "newest by name" was wrong.
        t = time.time_ns()
        self.runid = time.strftime("%Y%m%dT%H%M%S", time.localtime(t // 1_000_000_000)) + "-%06d" % (t // 1000 % 1000000)
        self.ledger_path = os.path.join(out_dir, "ledger-%s.tsv" % self.runid)
        self.ledger = open(self.ledger_path, "w", encoding="utf-8")
        self.out = safeout.Out(self.ledger)
        self.counts = {k: {} for k in ("by_store", "by_rule", "by_class", "by_view")}
        self.files = {k: 0 for k in ("full", "appended", "touched", "skipped", "binary", "error", "gz", "sqlite", "sqlite_skipped", "wal_not_applied", "truncated_gz")}
        self.bytes_read = 0
        self.text_chars = 0
        self.distinct = {}
        self.total = 0
        self.store_stats = {}  # store -> files, bytes read, decoded text characters, milliseconds
        self.current_store = "-"
        self.files_done = 0
        self.size_done = 0
        self.size_total = 0
        self.t0 = time.time()
        self.last_progress = 0.0
        self.last_save = time.time()

    def bump(self, group, key, n=1):
        d = self.counts[group]
        d[key] = d.get(key, 0) + n

    def finding(self, rule, value, location, writer, view, store, kind):
        if self.fake_marker and self.fake_marker in value:
            self.bump("by_class", "fake_skipped")  # a made-up test value (the git gate's rule): counted, not listed
            return
        cls = finding_class(rule, kind)
        digest = safeout.value_digest(value)
        self.out.row(time=now_iso(), store=store, location=location, detector=rule, **{"class": cls}, writer=writer, digest=digest, view=view)
        self.bump("by_store", store)
        self.bump("by_rule", rule)
        self.bump("by_class", cls)
        self.bump("by_view", view)
        if digest:
            self.distinct.setdefault(rule, set()).add(digest)
        self.total += 1


class Batch:
    """Pieces of text with a location each, scanned together so detect() is called on blocks, not on tiny strings."""

    def __init__(self, run, store, kind, view):
        self.run, self.store, self.kind, self.view = run, store, kind, view
        self.pieces = []
        self.size = 0

    def add(self, text, location, writer="-"):
        if not text:
            return
        self.run.text_chars += len(text)
        self.pieces.append((text, location, writer))
        self.size += len(text) + 1
        if self.size >= BATCH_CHARS:
            self.flush()

    def flush(self):
        if not self.pieces:
            return
        joined = "\n".join(p[0] for p in self.pieces)
        starts, pos = [], 0
        for text, _, _ in self.pieces:
            starts.append(pos)
            pos += len(text) + 1
        for span in detect.detect(joined, self.run.det):
            i = bisect.bisect_right(starts, span["start"]) - 1
            text, location, writer = self.pieces[i]
            value = joined[span["start"]:span["end"]]
            self.run.finding(span["rule"], value, render_location(location), render_writer(writer), self.view, self.store, self.kind)
        self.pieces, self.size = [], 0


def render_location(loc):
    """A location is a string, or a tuple (path, byte, key parts) that is rendered only when something is found."""
    if isinstance(loc, tuple):
        sp, off, parts = loc
        return "%s@%d#%s" % (sp, off, safeout.key_path(parts))
    return loc


def render_writer(writer):
    """A writer is "-", or a tuple of the record's type and custom type or role, rendered only for a finding."""
    if isinstance(writer, tuple):
        parts = [safeout.ident(x) for x in writer if isinstance(x, str) and x]
        return ".".join(parts) or "-"
    return writer


def leaves(obj, parts=()):
    if isinstance(obj, str):
        yield parts, obj
    elif isinstance(obj, dict):
        for k, v in obj.items():
            yield from leaves(v, parts + (str(k),))
    elif isinstance(obj, list):
        for v in obj:
            yield from leaves(v, parts)


def writer_of(rec):
    if not isinstance(rec, dict):
        return "-"
    b = rec.get("customType")
    if not b and isinstance(rec.get("message"), dict):
        b = rec["message"].get("role")
    return (rec.get("type"), b)


# ------------------------------------------------------------------ adapters
def scan_jsonl(run, fh, path, start, store, kind, view="jsonl"):
    batch = Batch(run, store, kind, view)
    offset = start
    sp = safeout.safe_path(path)
    for raw in fh:
        rec_start = offset
        offset += len(raw)
        run.bytes_read += len(raw)
        try:
            rec = json.loads(raw)
        except ValueError:
            batch.add(raw.decode("utf-8", "replace"), "%s@%d" % (sp, rec_start))
            continue
        w = writer_of(rec)
        for parts, s in leaves(rec):
            batch.add(s, (sp, rec_start, parts), w)
    batch.flush()
    return offset


def scan_text(run, fh, path, start, store, kind, view="text"):
    sp = safeout.safe_path(path)
    pos = start
    while True:
        block = fh.read(TEXT_BLOCK)
        if not block:
            break
        if not block.endswith(b"\n"):
            block += fh.readline()
        run.bytes_read += len(block)
        text = block.decode("utf-8", "replace")
        ascii_only = block.isascii()
        for span in detect.detect(text, run.det):
            byte = span["start"] if ascii_only else len(text[: span["start"]].encode("utf-8", "replace"))
            run.finding(span["rule"], text[span["start"]:span["end"]], "%s@%d" % (sp, pos + byte), "-", view, store, kind)
        pos += len(block)
    return pos


def scan_raw(run, path, view, store, kind, limit_mb=0):
    """Raw bytes of a file, decoded latin-1 so a byte offset is a character offset."""
    sp = safeout.safe_path(path)
    size = os.path.getsize(path)
    if limit_mb and size > limit_mb * 1048576:
        return
    with open(path, "rb") as fh:
        pos = 0
        carry = b""
        while True:
            data = fh.read(TEXT_BLOCK)
            last = not data
            buf = carry + data
            if not buf:
                break
            run.bytes_read += len(data)
            text = buf.decode("latin-1")
            keep = len(text) if (last or len(data) < TEXT_BLOCK) else len(text) - RAW_OVERLAP
            for span in detect.detect(text, run.det):
                if span["start"] < keep:
                    run.finding(span["rule"], text[span["start"]:span["end"]], "%s@%d" % (sp, pos + span["start"]), "-", view, store, kind)
            if last or len(data) < TEXT_BLOCK:
                break
            carry = buf[-RAW_OVERLAP:]
            pos += len(buf) - RAW_OVERLAP


def q(name):
    return '"%s"' % name.replace('"', '""')


def scan_sqlite(run, path, store, kind, state_entry, limit_mb):
    wal = path + "-wal"
    shm = path + "-shm"
    scan_raw(run, path, "raw", store, kind, limit_mb)
    if os.path.exists(wal):
        scan_raw(run, wal, "wal", store, kind, limit_mb)
    uri = "file:%s?mode=ro" % path
    if os.path.exists(wal) and not os.path.exists(shm):
        uri = "file:%s?immutable=1" % path  # opening read-only here would create -shm: a change to the store
        run.files["wal_not_applied"] += 1
    info = {"tables": {}}
    con = sqlite3.connect(uri, uri=True, timeout=5)
    try:
        con.execute("PRAGMA query_only=1")
        info["data_version"] = con.execute("PRAGMA data_version").fetchone()[0]
        tables = con.execute("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()
        sp = safeout.safe_path(path)
        for name, sql in tables:
            if sql and sql.lstrip().upper().startswith("CREATE VIRTUAL"):
                continue  # its shadow tables are ordinary tables; the raw view covers the rest
            cols = [(r[1], (r[2] or "").upper()) for r in con.execute("PRAGMA table_info(%s)" % q(name))]
            text_cols = [c for c, t in cols if t == "" or any(k in t for k in ("CHAR", "CLOB", "TEXT", "BLOB", "JSON"))]
            if not text_cols:
                continue
            colsql = ", ".join(q(c) for c in text_cols)
            try:
                cur = con.execute("SELECT rowid, %s FROM %s" % (colsql, q(name)))
            except sqlite3.OperationalError:
                cur = con.execute("SELECT NULL, %s FROM %s" % (colsql, q(name)))
            batch = Batch(run, store, kind, "col")
            tname = safeout.ident(name)
            n = 0
            max_rowid = 0
            for row in cur:  # one row at a time: a batch of big cells would be gigabytes
                n += 1
                rowid = row[0] if isinstance(row[0], int) else 0
                max_rowid = max(max_rowid, rowid)
                for c, v in zip(text_cols, row[1:]):
                    if isinstance(v, bytes):
                        v = v.decode("utf-8", "replace")
                    if isinstance(v, str):
                        batch.add(v, "%s#%s.%s@%d" % (sp, tname, safeout.ident(c), rowid))
            batch.flush()
            info["tables"][name] = [n, max_rowid]
    finally:
        con.close()
    return info


def db_signature(path):
    st = os.stat(path)
    wal = path + "-wal"
    wst = os.stat(wal) if os.path.exists(wal) else None
    with open(path, "rb") as f:
        head = f.read(32)
    counter = int.from_bytes(head[24:28], "big") if len(head) >= 28 else 0
    return {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "wal_size": wst.st_size if wst else 0, "wal_mtime_ns": wst.st_mtime_ns if wst else 0, "counter": counter}


def scan_gz(run, path, store, kind, max_mb):
    base = path[:-3]
    sp = safeout.safe_path(path)
    cap = max_mb * 1048576

    class Capped:
        def __init__(self, f):
            self.f, self.n = f, 0

        def __iter__(self):
            return self

        def __next__(self):
            line = self.f.readline()
            if not line:
                raise StopIteration
            self.n += len(line)
            if self.n > cap:
                run.files["truncated_gz"] += 1
                raise StopIteration
            return line

        def read(self, n=-1):
            data = self.f.read(n)
            self.n += len(data)
            if self.n > cap:
                run.files["truncated_gz"] += 1
                return b""
            return data

        def readline(self):
            return self.f.readline()

    with gzip.open(path, "rb") as g:
        c = Capped(g)
        if base.endswith(".jsonl"):
            scan_jsonl(run, c, path, 0, store, kind, "gz")
        else:
            scan_text(run, c, path, 0, store, kind, "gz")
    run.files["gz"] += 1


# ------------------------------------------------------------------ driver
def sniff(path):
    try:
        with open(path, "rb") as f:
            head = f.read(8192)
    except OSError:
        return "error"
    if head.startswith(SQLITE_MAGIC):
        return "sqlite"
    if head[:2] == b"\x1f\x8b":
        return "gz"
    if b"\x00" in head:
        return "binary"
    return "text"


def decide(path, st, entry, full):
    """-> (mode, start_offset). mode: skip, touched, appended, full."""
    if full or not entry:
        return "full", 0
    if entry.get("size") == st.st_size and entry.get("mtime_ns") == st.st_mtime_ns:
        return "skip", 0
    if st.st_size < SMALL_FILE or "head" not in entry or "head_len" not in entry or st.st_size < entry.get("size", 0):
        return "full", 0
    with open(path, "rb") as f:
        head = hash_window(f, 0, entry["head_len"])  # the same span that was hashed last time, not the new first 64 KB
        scanned = entry.get("scanned_to", 0)
        tail_ok = scanned == 0 or hash_window(f, max(0, scanned - WINDOW), scanned) == entry.get("tail")
    if head != entry["head"] or not tail_ok:
        return "full", 0
    if st.st_size == entry["size"]:
        return "touched", 0
    return "appended", entry.get("scanned_to", 0)


def new_entry(path, st, scanned_to):
    e = {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
    if st.st_size >= SMALL_FILE:
        with open(path, "rb") as f:
            e["head_len"] = min(WINDOW, st.st_size)
            e["head"] = hash_window(f, 0, e["head_len"])
            e["tail"] = hash_window(f, max(0, scanned_to - WINDOW), scanned_to)
        e["scanned_to"] = scanned_to
    return e


def last_newline_end(path, size):
    """Offset just after the last newline of the file, or 0."""
    with open(path, "rb") as f:
        f.seek(max(0, size - 1024 * 1024))
        tail = f.read()
        i = tail.rfind(b"\n")
        return (max(0, size - 1024 * 1024) + i + 1) if i >= 0 else 0


def walk(roots, skip_paths):
    for root in roots:
        if os.path.isfile(root):
            yield root
            continue
        for dirpath, dirnames, files in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and os.path.join(dirpath, d) not in skip_paths)
            for name in sorted(files):
                p = os.path.join(dirpath, name)
                if p in skip_paths or name.endswith(("-wal", "-shm", "-journal")):
                    continue
                if os.path.islink(p):
                    continue
                yield p


def _scan_path(run, state, path, full, raw_limit_mb, max_gz_mb):
    try:
        st = os.stat(path)
    except OSError:
        run.files["error"] += 1
        return
    kind_sniffed = sniff(path)
    if kind_sniffed in ("binary", "error"):
        run.files["binary" if kind_sniffed == "binary" else "error"] += 1
        return
    is_db = kind_sniffed == "sqlite"
    store, kind = classify_store(path, is_db)
    if path.endswith(".gz") and kind in ("other", "config"):
        store, kind = classify_store(path[:-3])
    run.current_store = store
    key = os.path.realpath(path)
    if is_db:
        sig = db_signature(path)
        entry = state.data["dbs"].get(key)
        if not full and entry and all(entry.get(k) == sig[k] for k in sig):
            run.files["sqlite_skipped"] += 1
            return
        try:
            info = scan_sqlite(run, path, store, kind, entry, raw_limit_mb)
        except (sqlite3.Error, OSError):
            run.files["error"] += 1
            return
        sig.update(info)
        state.data["dbs"][key] = sig
        run.files["sqlite"] += 1
        return
    entry = state.data["files"].get(key)
    mode, start = decide(path, st, entry, full)
    if mode == "skip":
        run.files["skipped"] += 1
        return
    if mode == "touched":
        state.data["files"][key] = {**entry, "mtime_ns": st.st_mtime_ns}
        run.files["touched"] += 1
        return
    try:
        if kind_sniffed == "gz" or path.endswith(".gz"):
            scan_gz(run, path, store, kind, max_gz_mb)
            end = 0
        else:
            with open(path, "rb") as fh:
                fh.seek(start)
                if path.endswith(".jsonl"):
                    scan_jsonl(run, fh, path, start, store, kind)
                elif path.endswith(".json") and st.st_size <= JSON_DOC_LIMIT:
                    scan_json_doc(run, fh, path, store, kind)
                else:
                    scan_text(run, fh, path, start, store, kind)
            end = last_newline_end(path, st.st_size)
    except (OSError, ValueError):
        run.files["error"] += 1
        return
    state.data["files"][key] = new_entry(path, st, end) if not (kind_sniffed == "gz" or path.endswith(".gz")) else {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
    run.files[mode] += 1


def scan_path(run, state, path, full, raw_limit_mb, max_gz_mb):
    """One file, timed and counted per store. Any failure of one file is counted, never fatal to the run."""
    b0, c0, t0 = run.bytes_read, run.text_chars, time.perf_counter()
    run.current_store = "-"
    try:
        size = os.path.getsize(path)
    except OSError:
        size = 0
    try:
        _scan_path(run, state, path, full, raw_limit_mb, max_gz_mb)
    except safeout.Unsafe:
        raise  # a line off the whitelist stops the run
    except Exception:  # noqa: BLE001 - one odd file must not end a run of hours; it is counted
        run.files["error"] += 1
    s = run.store_stats.setdefault(run.current_store, {"files": 0, "bytes": 0, "chars": 0, "ms": 0})
    s["files"] += 1
    s["bytes"] += run.bytes_read - b0
    s["chars"] += run.text_chars - c0
    s["ms"] += int((time.perf_counter() - t0) * 1000)
    run.files_done += 1
    run.size_done += size


def scan_json_doc(run, fh, path, store, kind):
    raw = fh.read()
    run.bytes_read += len(raw)
    sp = safeout.safe_path(path)
    batch = Batch(run, store, kind, "json")
    try:
        doc = json.loads(raw)
    except ValueError:
        batch.add(raw.decode("utf-8", "replace"), "%s@0" % sp)
        batch.flush()
        return
    for parts, s in leaves(doc):
        batch.add(s, "%s@0#%s" % (sp, safeout.key_path(parts)))
    batch.flush()


def default_roots():
    h = os.path.expanduser("~")
    cands = [".openclaw/agents/main/sessions", ".claude/projects", ".openclaw/forensic-sessions", ".openclaw/cc-forensics", ".openclaw/engram",
             ".openclaw/data", ".openclaw/memory", ".openclaw/logs", ".local/share/zen-mail", ".openclaw/ask-session", ".openclaw/tasks",
             ".openclaw/state", ".openclaw/forensic"]
    return [os.path.join(h, c) for c in cands if os.path.exists(os.path.join(h, c))]


def write_progress(run, state, force=False):
    """progress.json: integers and identifiers only. Also saves the state every few minutes so a killed run can resume."""
    now = time.time()
    if not force and now - run.last_progress < 5:
        return
    run.last_progress = now
    payload = {"files_done": run.files_done, "size_done": run.size_done, "size_total": run.size_total, "bytes_read": run.bytes_read,
               "findings": run.total, "seconds": int(now - run.t0), "errors": run.files["error"], "current_store": safeout.ident(run.current_store),
               "by_store": {safeout.ident(k): int(v) for k, v in run.counts["by_store"].items()},
               "by_class": {safeout.ident(k): int(v) for k, v in run.counts["by_class"].items()}}
    tmp = os.path.join(run.out_dir, "progress.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.replace(tmp, os.path.join(run.out_dir, "progress.json"))
    if now - run.last_save > 300 or force:
        if not run.ledger.closed:
            run.ledger.flush()
        state.save()
        run.last_save = now


def count_total(roots, skip):
    total = 0
    for p in walk(roots, skip):
        try:
            total += os.path.getsize(p)
        except OSError:
            pass
    return total


def write_reports(run, elapsed):
    counts = {k: v for k, v in run.counts.items()}
    distinct = {r: len(s) for r, s in run.distinct.items()}
    summary = {"findings": run.total, "bytes_read": run.bytes_read, "text_chars_decoded": run.text_chars, "seconds": int(elapsed), **{"files_" + k: v for k, v in run.files.items()}}
    counts["store_files"] = {k: v["files"] for k, v in run.store_stats.items()}
    counts["store_bytes_read"] = {k: v["bytes"] for k, v in run.store_stats.items()}
    counts["store_text_chars"] = {k: v["chars"] for k, v in run.store_stats.items()}
    counts["store_seconds"] = {k: v["ms"] // 1000 for k, v in run.store_stats.items()}
    with open(os.path.join(run.out_dir, "report-%s.md" % run.runid), "w", encoding="utf-8") as f:
        out = safeout.Out(f)
        out.counters("summary", summary)
        for title, mapping in counts.items():
            out.counters(title, mapping)
        out.counters("distinct_values_20_or_more_characters_by_rule", distinct)
    with open(os.path.join(run.out_dir, "report-%s.json" % run.runid), "w", encoding="utf-8") as f:
        payload = {"summary": {safeout.ident(k): int(v) for k, v in summary.items()},
                   **{k: {safeout.ident(a): int(b) for a, b in v.items()} for k, v in counts.items()},
                   "distinct_by_rule": {safeout.ident(k): int(v) for k, v in distinct.items()}}
        json.dump(payload, f, indent=1, sort_keys=True)
    return summary


def main(argv=None):
    ap = argparse.ArgumentParser(description="Report-only secret scan of the stores.")
    ap.add_argument("--root", action="append", default=[], help="a directory or file; repeatable; default: the stores of census section 3")
    ap.add_argument("--out", required=True)
    ap.add_argument("--state")
    ap.add_argument("--full", action="store_true", help="ignore the state: read everything")
    ap.add_argument("--raw-limit-mb", type=int, default=0, help="skip the raw view of a database larger than this (0 = no limit)")
    ap.add_argument("--max-decompressed-mb", type=int, default=2048)
    ap.add_argument("--fake-marker", default="", help="skip (count only) a value that contains this text, e.g. FAKE")
    ap.add_argument("--no-precount", action="store_true", help="do not walk the roots once first to know the total size for progress")
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    state_path = a.state or os.path.join(a.out, "state.json")
    state = State(state_path)
    roots = [os.path.abspath(r) for r in (a.root or default_roots())]
    skip = {os.path.abspath(a.out), os.path.abspath(state_path), os.path.abspath(state_path) + ".tmp"}
    run = Run(a.out, detect.load_detectors(), fake_marker=a.fake_marker)
    t0 = time.time()
    if not a.no_precount:
        run.size_total = count_total(roots, skip)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))  # a stop writes what was found so far
    interrupted = False
    try:
        for path in walk(roots, skip):
            if os.path.abspath(path).startswith(os.path.abspath(a.out) + os.sep):
                continue
            scan_path(run, state, path, a.full, a.raw_limit_mb, a.max_decompressed_mb)
            write_progress(run, state)
    except KeyboardInterrupt:
        interrupted = True
    except safeout.Unsafe as e:
        run.ledger.close()
        sys.stderr.write("STOPPED: a line that is not on the whitelist reached the output (%s)\n" % e.__class__.__name__)
        return 3
    run.ledger.close()
    summary = write_reports(run, time.time() - t0)
    write_progress(run, state, force=True)
    state.save()
    if interrupted:
        summary["interrupted"] = 1
    o = safeout.Out(sys.stdout)
    o.counters("summary", summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())
