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
  jsonl   each line parsed as JSON; every string leaf is scanned; location = file@byte-of-record#key.path. A line over
          LINE_CAP is not parsed: it is read as text in windows, location = file@byte
  json    one document, same leaves. A document over JSON_DOC_LIMIT is not parsed: it is read as text in windows, as it
          is written and again with its JSON escapes decoded, location = file@byte
  text    windows of TEXT_BLOCK bytes with CTX bytes of context on both sides; location = file@byte
  sqlite  raw bytes of the main file (view raw), raw bytes of the -wal file (view wal), and every TEXT-like column of
          every ordinary table (view col). Opened read-only; with an unreadable -wal the WAL rows are not applied
          (counted as wal_not_applied) and the raw views still cover them. A value over CELL_CAP is read in windows.
          A gzip value is NOT read (2026-12-21): its compressed bytes were scanned as if they were text, which can never
          show what is inside, and 47 GB of them in llm-ledger.sqlite kept every night from finishing since 12-09. They are
          counted as cells_gzip_not_read, and the plumber's report says so
  gz      decompressed as a stream, then jsonl or text; capped by --max-decompressed-mb

Memory (turn 27, after the first night was killed at MemoryMax=600M on a 153 MB one-line file): bounded by the window
sizes, not by file, line or value size, nor by the number of files or findings. Two exceptions, both read whole: a
value in a WITHOUT ROWID table, and one in a database that is not UTF-8.

Databases since 2026-12-25: one of INCREMENTAL_MIN or more that changed is read in part: its new rows, its -wal, and a
rotating 1/SWEEP_PARTS of its old rows and raw bytes (see scan_sqlite). A row changed in place in a large database is
therefore seen by the rotation, not the next night: within 2 x SWEEP_PARTS - 1 nights, if the time cap (SWEEP_CAP_SECONDS a database a night) does not stop it; the report gives the age of the oldest rotation.

Change tracking (state file, a SQLite database): a file is skipped when size and mtime are unchanged; a file over 2 KB that changed but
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
from array import array
import datetime
import fnmatch
import gzip
import hashlib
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
TEXT_BLOCK = 4 * 1024 * 1024  # the part of a window a finding must start in: bytes of a stream, characters of a string
CTX = 64 * 1024  # context read on both sides of that part: longer than any match of the rules
LINE_CAP = TEXT_BLOCK  # a longer jsonl line is not parsed as a record: parsing can need many times its size
GZIP_MAGIC = b"\x1f\x8b\x08"
CELL_CAP = TEXT_BLOCK  # a longer database value is read through SQLite's incremental blob reader
RAW_OVERLAP = 4096
SMALL_FILE = 2048
KEY_PATH_MAX = 180  # with safe_path's 400 characters a location stays under the 600 safeout allows
WINDOW = 64 * 1024
INCREMENTAL_MIN = 64 * 1024 * 1024  # a smaller database is read whole whenever it changes (scan_sqlite)
SWEEP_PARTS = 7  # a larger one: its new rows each night, and 1/7 of its old rows and raw bytes
SWEEP_CAP_SECONDS = 900  # the most one night's re-read of old rows spends on one database; it resumes the next night
JSON_DOC_LIMIT = 8 * 1024 * 1024  # a larger JSON document is read as text blocks: parsing 500 MB would need several GB of objects
SQLITE_MAGIC = b"SQLite format 3\x00"
# 2026-12-25: 40 % of the bytes of the new chat transcripts were base64 runs (screenshots and files attached to a call). The rules
# match typed text and base64 hides it, so a JSON string that is one long base64 run is counted and not read.
B64_MIN = 4096
B64_RUN = re.compile(r"(?:data:[\w.+/-]{1,100};base64,)?[A-Za-z0-9+/]+={0,2}")  # one unbroken run: a list of keys has newlines
RAW_SLICE = 64 * 1024 * 1024  # the full search reads a database's raw bytes in slices of this size, so it can stop between them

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
class _Table:
    """path -> entry (a small JSON object), one table of the state database."""

    def __init__(self, con, name):
        self.con, self.name = con, name
        con.execute("CREATE TABLE IF NOT EXISTS %s(path BLOB PRIMARY KEY, entry TEXT NOT NULL) WITHOUT ROWID" % name)

    def get(self, path):
        row = self.con.execute("SELECT entry FROM %s WHERE path = ?" % self.name, (os.fsencode(path),)).fetchone()
        return json.loads(row[0]) if row else None

    def __setitem__(self, path, entry):
        self.con.execute("INSERT OR REPLACE INTO %s VALUES (?, ?)" % self.name, (os.fsencode(path), json.dumps(entry, separators=(",", ":"))))

    def __len__(self):
        return self.con.execute("SELECT count(*) FROM %s" % self.name).fetchone()[0]


class State:
    """What was already read, per file and per database. A database, so memory does not grow with the number of files;
    save() commits, and a killed run keeps what was committed. A file that is not a database is started over."""

    def __init__(self, path):
        self.path = path
        try:
            self._open()
        except sqlite3.OperationalError:  # locked, disk full: not a reason to throw the record away
            raise
        except sqlite3.DatabaseError:
            self.con.close()
            os.remove(path)
            self._open()

    def _open(self):
        os.close(os.open(self.path, os.O_WRONLY | os.O_CREAT, 0o600))
        self.con = sqlite3.connect(self.path, timeout=30)
        self.files, self.dbs = _Table(self.con, "files"), _Table(self.con, "dbs")
        # content digest of every whole file of SMALL_FILE bytes or more that was read: a copy of one is not read again
        self.content = _Table(self.con, "content")
        self.con.commit()

    def save(self):
        self.con.commit()

    def close(self):
        self.con.close()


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
        self.files = {k: 0 for k in ("full", "appended", "touched", "skipped", "binary", "error", "gz", "sqlite", "sqlite_skipped", "wal_not_applied", "truncated_gz", "sqlite_incremental", "copy")}
        self.bytes_read = 0
        self.text_chars = 0
        self.cells_gzip = 0  # gzip values in databases: not read, counted
        self.db = {"rows_new": 0, "rows_swept": 0, "rows_whole": 0, "sweep_cycles_done": 0, "sweep_seconds": 0, "oldest_rotation_days": 0}  # database rows read, by road
        self.copies = {"files": 0, "bytes": 0}  # whole files not read: the same content was already read
        self.b64 = {"runs": 0, "chars": 0}  # long base64 strings in JSON, not read
        self.rotate = True  # large databases: rotate 1/7 of their old rows and raw bytes each run (False: new rows and -wal only)
        self.sweep_dbs = False  # the full search: every row and raw byte of each database, resumable (scan_sqlite_sweep)
        self.deadline = None  # time.monotonic() at which the run stops between files, and inside a database's rows
        self.copy_skip = True  # False under --full: "read everything" must look at every location
        self.copy_group = None  # callable(path) -> label or None: how the caller reports a path; None: it may not stand for copies
        self.unfinished = 0  # databases this run left part-read (a cut nightly read, or a full-search sweep not done)
        self.dbs_failed = 0  # databases the full search could not read (counted apart: they do not hold a cycle open)
        self.cut_db = None  # the database a deadline cut in the middle of (the plumber moves on after two such nights)
        self.distinct = sqlite3.connect("", isolation_level=None)  # a temporary database on disk: it grows with findings
        self.distinct.execute("CREATE TABLE d(rule TEXT, digest TEXT, PRIMARY KEY (rule, digest)) WITHOUT ROWID")
        self.total = 0
        self.store_stats = {}  # store -> files, bytes read, decoded text characters, milliseconds
        self.current_store = "-"
        self.files_done = 0
        self.size_done = 0
        self.size_total = 0
        self.t0 = time.time()
        self.last_progress = 0.0

    def deadline_now(self):
        """The deadline as it is now (a watcher may move it): a database read checks it every 256 rows."""
        return self.deadline if self.deadline is not None else float("inf")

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
            self.distinct.execute("INSERT OR IGNORE INTO d VALUES (?, ?)", (rule, digest))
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
        if len(text) > TEXT_BLOCK:
            self.flush()
            self.long(text, location, writer)
            return
        self.pieces.append((text, location, writer))
        self.size += len(text) + 1
        if self.size >= BATCH_CHARS:
            self.flush()

    def long(self, text, location, writer):
        """A piece longer than a window: scanned TEXT_BLOCK characters at a time with context, each match once."""
        for own in range(0, len(text), TEXT_BLOCK):
            first = max(0, own - CTX)
            piece = text[first:own + TEXT_BLOCK + CTX]
            for span in detect.detect(piece, self.run.det):
                if own <= first + span["start"] < own + TEXT_BLOCK:
                    self.run.finding(span["rule"], piece[span["start"]:span["end"]], render_location(location),
                                     render_writer(writer), self.view, self.store, self.kind)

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


def key_path(parts):
    """safeout's key path, cut when it is very long: one deep record must not stop the whole hunt."""
    path = safeout.key_path(parts)
    return path if len(path) <= KEY_PATH_MAX else path[:KEY_PATH_MAX - 6] + ".<cut>"


def render_location(loc):
    """A location is a string, or a tuple (path, byte, key parts) that is rendered only when something is found."""
    if isinstance(loc, tuple):
        sp, off, parts = loc
        return "%s@%d#%s" % (sp, off, key_path(parts))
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


# ------------------------------------------------------------------ windows: text of any length in bounded memory
def _border(buf, i):
    """The last UTF-8 character border at or before byte i of buf (at most 3 bytes back: other bytes are cut as is)."""
    i = min(i, len(buf))
    j = i
    while 0 < j < len(buf) and i - j < 3 and buf[j] & 0xC0 == 0x80:
        j -= 1
    return j


def windows(chunks):
    """Cut a stream of byte chunks into windows -> (offset, head, own, tail). The `own` parts tile the stream; head and
    tail hold up to CTX bytes before and after, so a value across a cut is seen whole. offset is where own starts."""
    chunks = iter(chunks)
    buf, at, skip, ended = b"", 0, 0, False  # buf[0] is byte `at` of the stream; own starts at buf[skip]
    while True:
        while not ended and len(buf) < skip + TEXT_BLOCK + CTX:
            piece = next(chunks, b"")
            buf, ended = (buf + piece, False) if piece else (buf, True)
        if len(buf) <= skip:
            return
        if ended and len(buf) <= skip + TEXT_BLOCK + CTX:
            yield at + skip, buf[:skip], buf[skip:], b""
            return
        cut = _border(buf, skip + TEXT_BLOCK)
        yield at + skip, buf[:skip], buf[skip:cut], buf[cut:_border(buf, cut + CTX)]
        keep = _border(buf, max(0, cut - CTX))
        buf, at, skip = buf[keep:], at + keep, cut - keep


_ESCAPE = re.compile(r'\\(?:(["\\/])|([bfnrt])|u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))')
_CONTROL = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}


def unescape(text):
    """JSON escapes decoded -> (decoded, a function from a position in it to the position in `text`). For a JSON line
    read as text: a newline written as backslash-n would otherwise glue an n onto the key after it, and no pattern
    would see where the key starts."""
    parts, new, old, at, size = [], array("q", [0]), array("q", [0]), 0, 0  # packed: a window can hold 2M escapes
    for m in _ESCAPE.finditer(text):
        plain, control, high, low, code = m.groups()
        if high:
            char = chr(0x10000 + ((int(high, 16) - 0xD800) << 10) + int(low, 16) - 0xDC00)
        elif code:
            point = int(code, 16)
            char = "\ufffd" if 0xD800 <= point <= 0xDFFF else chr(point)
        else:
            char = plain or _CONTROL[control]
        if m.start() > at:
            parts.append(text[at:m.start()])
        parts.append(char)
        size += m.start() - at + 1
        at = m.end()
        new.append(size)
        old.append(at)
    parts.append(text[at:])

    def back(i):
        k = bisect.bisect_right(new, i) - 1
        return old[k] + i - new[k]

    return "".join(parts), back


def _reading(text, det, decoded):
    """-> (rule, value, start, end) of every match, start and end as positions in `text`. decoded: `text` is JSON, and
    the patterns see it with its escapes decoded."""
    seen, back = unescape(text) if decoded else (text, None)
    for span in detect.detect(seen, det):
        a, b = span["start"], span["end"]
        yield span["rule"], seen[a:b], back(a) if back else a, back(b) if back else b


def _both_readings(text, det):
    """The matches of JSON text as it is written, and those only its decoded form shows, in order of their start. A
    decoded match that a raw one already gives (same rule and value, same place) is not repeated."""
    raw = list(_reading(text, det, False))
    if "\\" not in text:
        return raw
    given = {}  # (rule, value) -> starts and ends of its raw matches, in order
    for rule, value, a, b in raw:
        starts, ends = given.setdefault((rule, value), ([], []))
        starts.append(a)
        ends.append(b)
    more = []
    for rule, value, a, b in _reading(text, det, True):
        starts, ends = given.get((rule, value), ((), ()))
        i = bisect.bisect_left(starts, b) - 1
        if i < 0 or ends[i] <= a:
            more.append((rule, value, a, b))
    return sorted(raw + more, key=lambda m: m[2])


def window_findings(chunks, det, json_escapes=False, raw_too=False):
    """-> (rule, value, byte) for every match in a stream of UTF-8 text given as byte chunks, each match once. byte
    counts from the start of the stream. A match belongs to the window whose own part holds its first character.
    json_escapes: the stream is JSON text, and the patterns see it decoded. raw_too (with json_escapes): they see it
    as it is written as well, so nothing a plain reading finds is lost."""
    for offset, head, own, tail in windows(chunks):
        first = len(head.decode("utf-8", "replace"))
        ascii_own = own.isascii()
        end = first + (len(own) if ascii_own else len(own.decode("utf-8", "replace")))
        text = (head + own + tail).decode("utf-8", "replace")
        found = _both_readings(text, det) if json_escapes and raw_too else _reading(text, det, json_escapes)
        char, byte = first, offset
        for rule, value, start, _ in found:
            if first <= start < end:
                byte += start - char if ascii_own else len(text[char:start].encode("utf-8", "replace"))
                char = start
                yield rule, value, byte


def scan_stream(run, chunks, start, where, store, kind, view, json_escapes=False, raw_too=False):
    """One stretch of text of any length. where(byte) renders a finding's location, byte counted as the stream's own
    offset plus `start`. -> the number of bytes read."""
    n = 0

    def counted():
        nonlocal n
        for piece in chunks:
            n += len(piece)
            yield piece

    for rule, value, byte in window_findings(counted(), run.det, json_escapes, raw_too):
        run.finding(rule, value, where(start + byte), "-", view, store, kind)
    return n


def _rest_of_line(fh, piece):
    """The chunks of a long line: its first `piece`, then up to the newline or the end of the file."""
    while piece:
        yield piece
        if piece.endswith(b"\n"):
            return
        piece = fh.readline(TEXT_BLOCK)


# ------------------------------------------------------------------ adapters
def b64_skip(run, s):
    """A JSON string that is one long base64 run (an image or a file attached to a call) is counted and not read."""
    if len(s) < B64_MIN or not B64_RUN.fullmatch(s):
        return False
    run.b64["runs"] += 1
    run.b64["chars"] += len(s)
    return True


def scan_jsonl(run, fh, path, start, store, kind, view="jsonl"):
    batch = Batch(run, store, kind, view)
    offset = start
    sp = safeout.safe_path(path)
    while True:
        raw = fh.readline(LINE_CAP + 1)
        if not raw:
            break
        if len(raw) > LINE_CAP and not raw.endswith(b"\n"):  # too long to parse: read as text, in windows
            batch.flush()
            n = scan_stream(run, _rest_of_line(fh, raw), offset, lambda byte: "%s@%d" % (sp, byte), store, kind,
                            "text" if view == "jsonl" else view, json_escapes=True)
            offset += n
            run.bytes_read += n
            continue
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
            if not b64_skip(run, s):
                batch.add(s, (sp, rec_start, parts), w)
    batch.flush()
    return offset


def scan_text(run, fh, path, start, store, kind, view="text", json_doc=False):
    """json_doc: a JSON document too big to parse, read both as written and with its escapes decoded."""
    sp = safeout.safe_path(path)
    n = scan_stream(run, iter(lambda: fh.read(TEXT_BLOCK), b""), start, lambda byte: "%s@%d" % (sp, byte), store, kind, view,
                    json_escapes=json_doc, raw_too=json_doc)
    run.bytes_read += n
    return start + n


def scan_raw(run, path, view, store, kind, limit_mb=0, start=0, end=None):
    """Raw bytes of a file, decoded latin-1 so a byte offset is a character offset. With `start`/`end`: the values whose
    first byte lies from start to end; reading starts RAW_OVERLAP before `start` and goes RAW_OVERLAP past `end`, so a
    value cut by an edge is read whole, and only the slice that holds its first byte lists it."""
    sp = safeout.safe_path(path)
    size = os.path.getsize(path)
    if limit_mb and size > limit_mb * 1048576:
        return
    first = max(0, start - RAW_OVERLAP)  # a value that starts just before `start` belongs to the slice before: read, not listed
    left = None if end is None else max(0, end + RAW_OVERLAP - first)
    with open(path, "rb") as fh:
        fh.seek(first)
        pos = first
        carry = b""
        while True:
            data = fh.read(TEXT_BLOCK if left is None else min(TEXT_BLOCK, left))
            if left is not None:
                left -= len(data)
            last = not data
            buf = carry + data
            if not buf:
                break
            run.bytes_read += len(data)
            text = buf.decode("latin-1")
            keep = len(text) if (last or len(data) < TEXT_BLOCK) else len(text) - RAW_OVERLAP
            for span in detect.detect(text, run.det):
                if span["start"] < keep and pos + span["start"] >= start and (end is None or pos + span["start"] < end):
                    run.finding(span["rule"], text[span["start"]:span["end"]], "%s@%d" % (sp, pos + span["start"]), "-", view, store, kind)
            if last or len(data) < TEXT_BLOCK:
                break
            carry = buf[-RAW_OVERLAP:]
            pos += len(buf) - RAW_OVERLAP


def q(name):
    return '"%s"' % name.replace('"', '""')


def _cell(run, con, table, column, rowid, location, store, kind):
    """A value longer than CELL_CAP, read in windows through SQLite's incremental blob reader."""
    try:
        blob = con.blobopen(table, column, rowid, readonly=True)
    except sqlite3.Error:  # a generated column cannot be opened: read it whole
        row = con.execute("SELECT %s FROM %s WHERE rowid = ?" % (q(column), q(table)), (rowid,)).fetchone()
        v = row[0] if row else None
        batch = Batch(run, store, kind, "col")
        batch.add(v.decode("utf-8", "replace") if isinstance(v, bytes) else v, location)
        batch.flush()
        return
    with blob:
        if blob.read(len(GZIP_MAGIC)) == GZIP_MAGIC:
            run.cells_gzip += 1
            return
        blob.seek(0)
        run.text_chars += scan_stream(run, iter(lambda: blob.read(TEXT_BLOCK), b""), 0, lambda _: location, store, kind, "col")


def _table_entry(prev):
    """One table's state: [rows, highest rowid] as written before 2026-12-25, or the dict written since. `sweep` is where
    the rotation of old rows goes on (rowid, exclusive) up to `end`, `part` rows a night; None: no rotation under way.
    `root`, `lo`, `lo_hash`, `hi_hash`: the table's root page, lowest rowid, and a short fingerprint of its lowest and
    highest row, to notice a table rebuilt under the same rowids. None where an older state has none: not compared."""
    if isinstance(prev, list) and len(prev) == 2:
        prev = {"n": prev[0], "max": prev[1]}
    if not isinstance(prev, dict):
        return None
    e = {k: prev.get(k) for k in ("root", "lo", "lo_hash", "hi_hash", "since")}
    e.update(n=prev.get("n", 0), max=prev.get("max", 0), sweep=prev.get("sweep"), end=prev.get("end", 0), part=prev.get("part", 1),
             cols={c: list(v) for c, v in (prev.get("cols") or {}).items()}, cycles=prev.get("cycles", 0))
    return e


def _row_hash(con, name, rowid, cols):
    """8 hex characters of one row: enough to see that it changed, too short to confirm a guessed value. None: no row.
    Bounded memory: of a text or blob value only its length and its first and last 512 bytes (a 153 MB value exists)."""
    if rowid is None:
        return None
    row = con.execute("SELECT %s FROM %s WHERE rowid = ?" % (", ".join("typeof(%s)" % q(c) for c in cols), q(name)), (rowid,)).fetchone()
    if row is None:
        return None
    h = hashlib.sha256(repr(row).encode())
    for c, typ in zip(cols, row):
        if typ in ("text", "blob"):
            try:
                with con.blobopen(name, c, rowid, readonly=True) as b:
                    size = len(b)
                    head = b.read(512)
                    b.seek(max(0, size - 512))
                    part = (size, head, b.read(512))
            except (AttributeError, sqlite3.Error):  # Python before 3.11, or a column blobopen refuses
                part = con.execute("SELECT length(CAST(%s AS BLOB)), substr(CAST(%s AS BLOB), 1, 512), substr(CAST(%s AS BLOB), -512) FROM %s WHERE rowid = ?"
                                   % (q(c), q(c), q(c), q(name)), (rowid,)).fetchone()
        else:
            part = con.execute("SELECT %s FROM %s WHERE rowid = ?" % (q(c), q(name)), (rowid,)).fetchone()
        h.update(repr(part).encode())
    return h.hexdigest()[:8]


def _select(con, name, cols, text_cols, in_windows, where="", params=()):
    """-> (cursor, capped). With `capped`, a long value comes back as NULL with a flag and is read in windows."""
    colsql = ", ".join(q(c) for c in text_cols)
    if in_windows and "rowid" not in {c.lower() for c, _ in cols}:
        capsql = ", ".join("CASE WHEN octet_length(%s) > %d THEN NULL ELSE %s END, octet_length(%s) > %d"
                           % (q(c), CELL_CAP, q(c), q(c), CELL_CAP) for c in text_cols)
        try:
            return con.execute("SELECT rowid, %s FROM %s%s" % (capsql, q(name), where), params), True
        except sqlite3.OperationalError:  # a WITHOUT ROWID table, or SQLite before 3.43: whole values
            pass
    try:
        return con.execute("SELECT rowid, %s FROM %s%s" % (colsql, q(name), where), params), False
    except sqlite3.OperationalError:
        if where:
            raise
        return con.execute("SELECT NULL, %s FROM %s" % (colsql, q(name))), False


def _read_rows(run, con, name, text_cols, cur, capped, sp, store, kind, stats, deadline=None):
    """Every row of `cur`, one at a time (a batch of big cells would be gigabytes). `stats`: column -> [gzip values, text
    values] seen, kept in the state. -> (rows, highest rowid, last rowid, stopped at `deadline`)."""
    batch = Batch(run, store, kind, "col")
    tname = safeout.ident(name)
    n = top = last = 0
    stopped = False
    for row in cur:
        n += 1
        rowid = row[0] if isinstance(row[0], int) else 0
        top = max(top, rowid)
        last = rowid
        values, big = (row[1::2], row[2::2]) if capped else (row[1:], ())
        for i, (c, v) in enumerate(zip(text_cols, values)):
            seen = stats.setdefault(c, [0, 0])
            if big and big[i]:
                seen[1] += 1  # a long text value: the column holds text, so it stays in the rotation
                batch.flush()
                _cell(run, con, name, c, row[0], "%s#%s.%s@%d" % (sp, tname, safeout.ident(c), rowid), store, kind)
                continue
            if isinstance(v, bytes):
                if v.startswith(GZIP_MAGIC):
                    run.cells_gzip += 1
                    seen[0] += 1
                    continue
                v = v.decode("utf-8", "replace")
            if isinstance(v, str):
                if v:
                    seen[1] += 1
                batch.add(v, "%s#%s.%s@%d" % (sp, tname, safeout.ident(c), rowid))
        if deadline is not None and n % 256 == 0 and time.monotonic() > (deadline() if callable(deadline) else deadline):
            stopped = True
            break
    batch.flush()
    return n, top, last, stopped


def _pending(entry):
    """Is a rotation of this database's old rows or raw bytes still under way? Then it is read even when unchanged."""
    if not entry:
        return False
    return bool(entry.get("raw_at")) or any(isinstance(t, dict) and t.get("sweep") is not None for t in (entry.get("tables") or {}).values())


def scan_sqlite(run, path, store, kind, state_entry, limit_mb):
    """A database smaller than INCREMENTAL_MIN, or one without a state, or one that shrank, is read whole. A larger one
    (2026-12-25: the 13.7 GB amygdala.sqlite, re-read whole each night for one new row, kept the night from finishing):
    its new rows (rowid above last night's highest) and its -wal, plus 1/SWEEP_PARTS of its old rows and of its raw bytes,
    so a row changed in place is read again by the rotation. A table whose highest rowid went down, whose root page
    moved, or whose first and last rows both changed was rebuilt: read whole. The rotation shares one time cap a
    database; a night the cap hits, the next night starts at the table after it, so no table waits behind another for good."""
    wal = path + "-wal"
    shm = path + "-shm"
    size = os.path.getsize(path)
    prev_tables = (state_entry or {}).get("tables") or {}
    incremental = size >= INCREMENTAL_MIN and bool(prev_tables) and size >= (state_entry or {}).get("size", 0)
    info = {"tables": {}, "incremental": incremental, "raw_at": 0}
    if incremental:
        if run.rotate and not (limit_mb and size > limit_mb * 1048576):  # without rotation: new rows and -wal only
            at = state_entry.get("raw_at", 0) if state_entry.get("raw_at", 0) < size else 0
            end = min(size, at + -(-size // SWEEP_PARTS))
            scan_raw(run, path, "raw", store, kind, limit_mb, start=at, end=end)
            info["raw_at"] = 0 if end >= size else end
    else:
        scan_raw(run, path, "raw", store, kind, limit_mb)
    if os.path.exists(wal):
        scan_raw(run, wal, "wal", store, kind, limit_mb)
    uri = "file:%s?mode=ro" % path
    if os.path.exists(wal) and not os.path.exists(shm):
        uri = "file:%s?immutable=1" % path  # opening read-only here would create -shm: a change to the store
        run.files["wal_not_applied"] += 1
    con = sqlite3.connect(uri, uri=True, timeout=5)
    try:
        con.execute("PRAGMA query_only=1")
        info["data_version"] = con.execute("PRAGMA data_version").fetchone()[0]
        tables = con.execute("SELECT name, sql, rootpage FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()
        sp = safeout.safe_path(path)
        in_windows = hasattr(con, "blobopen") and con.execute("PRAGMA encoding").fetchone()[0] == "UTF-8"
        rotation = []  # tables with old rows to re-read tonight, after every table's new rows
        for name, sql, root in tables:
            if sql and sql.lstrip().upper().startswith("CREATE VIRTUAL"):
                continue  # its shadow tables are ordinary tables; the raw view covers the rest
            cols = [(r[1], (r[2] or "").upper()) for r in con.execute("PRAGMA table_info(%s)" % q(name))]
            text_cols = [c for c, t in cols if t == "" or any(k in t for k in ("CHAR", "CLOB", "TEXT", "BLOB", "JSON"))]
            if not text_cols:
                continue
            has_rowid = "rowid" not in {c.lower() for c, _ in cols}
            prev = _table_entry(prev_tables.get(name)) if incremental else None
            top_now = lo_now = None
            if prev is not None and has_rowid:
                try:
                    top_now, lo_now = con.execute("SELECT max(rowid), min(rowid) FROM %s" % q(name)).fetchone()
                    top_now = top_now or 0
                except sqlite3.OperationalError:  # WITHOUT ROWID: read whole
                    top_now = None
            # rebuilt: the highest rowid went down, or its first and its last row of last night both hold other values now
            # (DELETE, then as many rows again or more), or the root page moved (a copy renamed over it) and one of them
            # changed. Cost, not loss: both rows updated in place the same night also read the table whole, once.
            names_ = [c for c, _ in cols]
            rebuilt = top_now is None or top_now < prev["max"]
            hi_changed = False
            if not rebuilt:
                hi_now = _row_hash(con, name, prev["max"], names_) if prev["max"] else None
                lo_row = _row_hash(con, name, prev["lo"], names_)
                hi_changed = prev["hi_hash"] is not None and hi_now != prev["hi_hash"]  # gone or other: its rowid was reused
                lo_changed = prev["lo_hash"] is not None and lo_row is not None and lo_row != prev["lo_hash"]  # gone = pruned
                moved = prev["root"] is not None and prev["root"] != root
                rebuilt = (hi_changed and lo_changed) or (moved and (hi_changed or lo_changed or prev["hi_hash"] is None))
            if rebuilt:
                stats = {}
                cur, capped = _select(con, name, cols, text_cols, in_windows)
                n, top, _, cut = _read_rows(run, con, name, text_cols, cur, capped, sp, store, kind, stats, run.deadline_now)
                run.db["rows_whole"] += n
                if cut:
                    raise DeadlineInDb
                e = {"n": n, "max": top, "sweep": None, "end": 0, "part": 1, "cols": stats, "cycles": 0, "since": None}
            else:
                stats, old_top = prev["cols"], prev["max"]
                old_lo = prev["lo"] if prev["lo"] is not None else 1
                cur, capped = _select(con, name, cols, text_cols, in_windows, " WHERE rowid %s ? OR rowid < ?" % (">=" if hi_changed else ">"),
                                      (old_top, old_lo))
                n, top, _, cut = _read_rows(run, con, name, text_cols, cur, capped, sp, store, kind, stats, run.deadline_now)
                run.db["rows_new"] += n
                if cut:
                    raise DeadlineInDb
                e = dict(prev, n=prev["n"] + n, max=max(old_top, top), cols=stats)
                # the rotation: columns that only ever held gzip are left out (requests_scan.py reads the ledger's)
                swept = [c for c in text_cols if not (stats.get(c, [0, 0])[0] and not stats.get(c, [0, 0])[1])]
                if not run.rotate:  # the nightly run since 2026-12-25: old rows are the full search's (scan_sqlite_sweep)
                    swept = []
                if swept and e["sweep"] is None and old_top >= old_lo:  # a new cycle over last night's rows
                    start = min(old_lo, lo_now if lo_now is not None else old_lo) - 1
                    e.update(sweep=start, end=old_top, part=max(1, -(-(old_top - start) // SWEEP_PARTS)), since=int(time.time()))
                if swept and e["sweep"] is not None:
                    rotation.append((name, cols, swept, e))
                elif not swept:
                    e.update(sweep=None, end=0)
            if has_rowid:
                try:
                    lo_new = con.execute("SELECT min(rowid) FROM %s" % q(name)).fetchone()[0]
                    e.update(root=root, lo=lo_new, lo_hash=_row_hash(con, name, lo_new, [c for c, _ in cols]),
                             hi_hash=_row_hash(con, name, e["max"] or None, [c for c, _ in cols]))
                except sqlite3.OperationalError:  # WITHOUT ROWID
                    pass
            info["tables"][name] = e
        # one time cap for the whole database: tonight starts at the table after the one where last night's cap hit
        names = [r[0] for r in rotation]
        turn = (state_entry or {}).get("turn")
        first = names.index(turn) if turn in names else 0
        t0 = time.monotonic()
        deadline = t0 + SWEEP_CAP_SECONDS
        info["turn"] = None
        for name, cols, swept, e in rotation[first:] + rotation[:first]:
            if info["turn"] is not None:
                continue  # the cap hit on an earlier table tonight
            at, end = e["sweep"], e["end"]
            stop = min(end, at + e["part"])
            cur, capped = _select(con, name, cols, swept, in_windows, " WHERE rowid > ? AND rowid <= ? ORDER BY rowid", (at, stop))
            n_old, _, last, cut = _read_rows(run, con, name, swept, cur, capped, sp, store, kind, e["cols"], deadline)
            run.db["rows_swept"] += n_old
            at = last if cut else stop
            if cut or time.monotonic() > deadline:  # the next night starts at the next table: tables take turns at the cap
                info["turn"] = names[(names.index(name) + 1) % len(names)]
            if at >= end:
                e.update(sweep=None, end=0, cycles=e["cycles"] + 1, since=None)
                run.db["sweep_cycles_done"] += 1
            else:
                e["sweep"] = at
        run.db["sweep_seconds"] += int(time.monotonic() - t0)
        now = time.time()
        for e in info["tables"].values():
            if e.get("sweep") is not None and e.get("since"):
                run.db["oldest_rotation_days"] = max(run.db["oldest_rotation_days"], int((now - e["since"]) // 86400))
    finally:
        con.close()
    return info


def scan_sqlite_sweep(run, path, store, kind, entry, limit_mb):
    """The full search's road through a database (2026-12-25): every row of every table in rowid order, then the raw bytes
    in RAW_SLICE slices, so rows changed in place are read too. It stops at run.deadline and the next run goes on from the
    saved rowid or byte. -> the entry: {"tables": {name: {"at", "done", "cols"}}, "raw_at", "done"}."""
    entry = dict(entry or {})
    tabs = dict(entry.get("tables") or {})
    wal, shm = path + "-wal", path + "-shm"
    size = os.path.getsize(path)
    uri = "file:%s?mode=ro" % path
    if os.path.exists(wal) and not os.path.exists(shm):
        uri = "file:%s?immutable=1" % path  # opening read-only here would create -shm: a change to the store
        run.files["wal_not_applied"] += 1

    def late():
        return run.deadline is not None and time.monotonic() > run.deadline

    done = True
    con = sqlite3.connect(uri, uri=True, timeout=5)
    try:
        con.execute("PRAGMA query_only=1")
        sp = safeout.safe_path(path)
        in_windows = hasattr(con, "blobopen") and con.execute("PRAGMA encoding").fetchone()[0] == "UTF-8"
        for name, sql in con.execute("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall():
            if sql and sql.lstrip().upper().startswith("CREATE VIRTUAL"):
                continue
            t = dict(tabs.get(name) or {"at": 0, "cols": {}})
            if t.get("done"):
                continue
            if late():
                done = False
                break
            cols = [(r[1], (r[2] or "").upper()) for r in con.execute("PRAGMA table_info(%s)" % q(name))]
            text_cols = [c for c, typ in cols if typ == "" or any(k in typ for k in ("CHAR", "CLOB", "TEXT", "BLOB", "JSON"))]
            if not text_cols:
                continue
            try:
                cur, capped = _select(con, name, cols, text_cols, in_windows, " WHERE rowid > ? ORDER BY rowid", (t["at"],))
                n, _, last, cut = _read_rows(run, con, name, text_cols, cur, capped, sp, store, kind, t["cols"], run.deadline_now)
            except sqlite3.OperationalError:
                if t["at"]:
                    raise  # it read by rowid before: a locked or failing database, not a table without rowid
                cur, capped = _select(con, name, cols, text_cols, in_windows)  # WITHOUT ROWID: read whole, never cut
                n, _, last, cut = _read_rows(run, con, name, text_cols, cur, capped, sp, store, kind, t["cols"])
            run.db["rows_swept"] += n
            if cut:
                t["at"] = last
                tabs[name] = t
                done = False
                break
            t["done"] = True
            tabs[name] = t
        if done and not (limit_mb and size > limit_mb * 1048576):
            at = entry.get("raw_at", 0)
            while at < size:
                if late():
                    done = False
                    break
                end = min(size, at + RAW_SLICE)
                scan_raw(run, path, "raw", store, kind, limit_mb, start=at, end=end)
                at = end
            entry["raw_at"] = at
            if done and os.path.exists(wal):
                scan_raw(run, wal, "wal", store, kind, limit_mb)
    finally:
        con.close()
    entry.update(tables=tabs, done=done)
    return entry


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
        """The decompressed stream up to the cap: the piece that crosses it, and all after it, are not given."""

        def __init__(self, f):
            self.f, self.n, self.over = f, 0, False

        def _count(self, data):
            self.n += len(data)
            if self.n > cap and not self.over:
                self.over = True
                run.files["truncated_gz"] += 1
            return b"" if self.over else data

        def read(self, n=-1):
            return b"" if self.over else self._count(self.f.read(n))

        def readline(self, limit=-1):
            return b"" if self.over else self._count(self.f.readline(limit))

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
        entry = state.dbs.get(key)
        if run.sweep_dbs:
            entry = state.dbs.get(key)
            if entry and entry.get("done"):
                run.files["sqlite_skipped"] += 1
                return
            try:
                state.dbs[key] = e = scan_sqlite_sweep(run, path, store, kind, entry, raw_limit_mb)
            except (sqlite3.Error, OSError):
                run.files["error"] += 1
                run.dbs_failed += 1  # counted and shown; it does not keep the cycle open for ever
                return
            if not e["done"]:
                run.unfinished += 1
                run.cut_db = key
            run.files["sqlite"] += 1
            return
        if not full and entry and all(entry.get(k) == sig[k] for k in sig) and not (run.rotate and _pending(entry)):
            run.files["sqlite_skipped"] += 1
            return
        try:
            info = scan_sqlite(run, path, store, kind, None if full else entry, raw_limit_mb)
        except DeadlineInDb:  # cut by the run's deadline: its state stays as it was, the next run reads it again
            run.unfinished += 1
            run.cut_db = key
            return
        except (sqlite3.Error, OSError):
            run.files["error"] += 1
            return
        if info.pop("incremental"):
            run.files["sqlite_incremental"] += 1
        sig.update(info)
        state.dbs[key] = sig
        run.files["sqlite"] += 1
        return
    entry = state.files.get(key)
    if entry and entry.get("copy_of") and not _original_unchanged(entry["copy_of"]):
        entry = None  # skipped as a copy, and its original was fixed, redacted or removed since: read it whole now
    mode, start = decide(path, st, entry, full)
    if mode == "appended" and entry and entry.get("copy_of"):
        mode, start = "full", 0  # a skipped copy that grew: its old part was never read here, so read it all once
    if mode == "skip":
        run.files["skipped"] += 1
        return
    if mode == "touched":
        state.files[key] = {**entry, "mtime_ns": st.st_mtime_ns}
        run.files["touched"] += 1
        return
    is_gz = kind_sniffed == "gz" or path.endswith(".gz")
    if is_gz:
        reader = "gz-jsonl" if path.endswith(".jsonl.gz") else "gz-text"
    elif path.endswith(".jsonl"):
        reader = "jsonl"
    elif path.endswith(".json"):
        reader = "json" if st.st_size <= JSON_DOC_LIMIT else "json-text"
    else:
        reader = "text"
    digest, group = None, None
    if run.copy_skip and mode == "full" and st.st_size >= SMALL_FILE:
        group = run.copy_group(key) if run.copy_group else "-"
        digest = file_digest(path)
        # the same bytes under another reader, store kind or report class (store or config root) are read again
        digest = digest and "%s:%s:%s:%s:%s" % (digest, reader, kind, store, group or "excluded")
    original = digest and seen_content(run, state, digest, key)
    if original:
        # the same bytes were read whole before (a worktree, a dist backup, a copied file): their findings are listed there
        e = {"size": st.st_size, "mtime_ns": st.st_mtime_ns} if is_gz else new_entry(path, st, last_newline_end(path, st.st_size))
        e["copy_of"] = original  # the night the original changes or goes, this copy is read
        state.files[key] = e
        run.files["copy"] += 1
        run.copies["files"] += 1
        run.copies["bytes"] += st.st_size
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
                    scan_text(run, fh, path, start, store, kind, json_doc=path.endswith(".json"))
            end = last_newline_end(path, st.st_size)
    except (OSError, ValueError):
        run.files["error"] += 1
        return
    state.files[key] = new_entry(path, st, end) if not is_gz else {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
    run.files[mode] += 1
    if digest:
        try:
            st2 = os.stat(path)
        except OSError:
            return
        if (st2.st_size, st2.st_mtime_ns) == (st.st_size, st.st_mtime_ns):  # what was read is what was hashed
            if group is not None:  # only a file whose findings the caller reports may stand for its copies
                remember_content(run, state, digest, key, st2)


def file_digest(path):
    """32 hex characters of a whole file's SHA-256. Only for files of SMALL_FILE bytes or more (plan 4.9 rule 5)."""
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for block in iter(lambda: f.read(1024 * 1024), b""):
                h.update(block)
    except OSError:
        return None
    return h.hexdigest()[:32]


def seen_content(run, state, digest, key):
    """Was this content read whole before, under the same reader and store kind, from a file that is still there unchanged
    (review 2026-12-25: a fixed, redacted or deleted original no longer stands for its copies)?
    -> the original's {"path", "size", "mtime_ns"}, or None."""
    e = state.content.get(digest)
    if not e or e.get("path") == key or not _original_unchanged(e):
        return None
    return e


def _original_unchanged(e):
    try:
        st = os.stat(e["path"])
    except (OSError, KeyError, TypeError):
        return False
    return (st.st_size, st.st_mtime_ns) == (e.get("size"), e.get("mtime_ns"))


def remember_content(run, state, digest, key, st):
    state.content[digest] = {"path": key, "size": st.st_size, "mtime_ns": st.st_mtime_ns}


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
        if not b64_skip(run, s):
            batch.add(s, "%s@0#%s" % (sp, key_path(parts)))
    batch.flush()


def default_roots():
    h = os.path.expanduser("~")
    cands = [".openclaw/agents/main/sessions", ".claude/projects", ".openclaw/forensic-sessions", ".openclaw/cc-forensics", ".openclaw/engram",
             ".openclaw/data", ".openclaw/memory", ".openclaw/logs", ".local/share/zen-mail", ".openclaw/ask-session", ".openclaw/tasks",
             ".openclaw/state", ".openclaw/forensic"]
    return [os.path.join(h, c) for c in cands if os.path.exists(os.path.join(h, c))]


def write_progress(run, state, force=False):
    """progress.json: integers and identifiers only. Also commits the state, after the ledger is on disk, so a killed run
    resumes where it was and no file recorded as read has lost its findings."""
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
    if not run.ledger.closed:
        run.ledger.flush()
        os.fsync(run.ledger.fileno())
    state.save()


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
    distinct = dict(run.distinct.execute("SELECT rule, count(*) FROM d GROUP BY rule"))
    summary = {"findings": run.total, "bytes_read": run.bytes_read, "text_chars_decoded": run.text_chars, "cells_gzip_not_read": run.cells_gzip, **{"db_" + k: v for k, v in run.db.items()}, "copies_files": run.copies["files"], "copies_bytes": run.copies["bytes"],
               "b64_runs_not_read": run.b64["runs"], "b64_chars_not_read": run.b64["chars"], "seconds": int(elapsed), **{"files_" + k: v for k, v in run.files.items()}}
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


class _Deadline(Exception):
    """The run reached its own --deadline."""


class DeadlineInDb(Exception):
    """A database read was cut by the run's deadline."""


def main(argv=None, result=None, copy_group=None, watch=None):
    """-> exit code. `result`, when a dict, gets result["interrupted"]: True when the run was stopped before the end
    (what it found is written and what it read is recorded, so the next run goes on from there)."""
    ap = argparse.ArgumentParser(description="Report-only secret scan of the stores.")
    ap.add_argument("--root", action="append", default=[], help="a directory or file; repeatable; default: the stores of census section 3")
    ap.add_argument("--out", required=True)
    ap.add_argument("--state")
    ap.add_argument("--full", action="store_true", help="ignore the state: read everything")
    ap.add_argument("--raw-limit-mb", type=int, default=0, help="skip the raw view of a database larger than this (0 = no limit)")
    ap.add_argument("--max-decompressed-mb", type=int, default=2048)
    ap.add_argument("--fake-marker", default="", help="skip (count only) a value that contains this text, e.g. FAKE")
    ap.add_argument("--no-precount", action="store_true", help="do not walk the roots once first to know the total size for progress")
    ap.add_argument("--no-rotation", action="store_true", help="large databases: new rows and -wal only; old rows are the full search's")
    ap.add_argument("--sweep-dbs", action="store_true", help="the full search: every row and raw byte of each database, resumable")
    ap.add_argument("--deadline", type=float, help="Unix time at which to stop between files (a database's rows stop too)")
    ap.add_argument("--resume-root", help="start the walk at this root (where the last run stopped), then the others in order")
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    state_path = a.state or os.path.join(a.out, "state.sqlite")
    state = State(state_path)
    roots = [os.path.abspath(r) for r in (a.root or default_roots())]
    skip = {os.path.abspath(a.out), os.path.abspath(state_path)}  # walk() skips the database's -journal itself
    run = Run(a.out, detect.load_detectors(), fake_marker=a.fake_marker)
    run.rotate = not a.no_rotation
    run.sweep_dbs = a.sweep_dbs
    if a.deadline:
        run.deadline = time.monotonic() + (a.deadline - time.time())
    run.copy_group = copy_group
    if a.full:
        run.copy_skip = False  # "read everything": every location is looked at, copies too (tickets close on such nights)
    watching = None
    if watch is not None:  # another job started: stop at the next check, by the deadline road (a sweep keeps its rowid)
        watching = __import__("threading").Event()

        def watcher():
            while not watching.wait(20):
                if watch():
                    run.deadline = time.monotonic()
                    return
        __import__("threading").Thread(target=watcher, daemon=True).start()
    if a.resume_root and os.path.abspath(a.resume_root) in roots:
        i = roots.index(os.path.abspath(a.resume_root))
        roots = roots[i:] + roots[:i]
    t0 = time.time()
    if not a.no_precount:
        run.size_total = count_total(roots, skip)
    on_term = signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))  # a stop writes what was found so far
    interrupted = deadline_hit = False
    cut_root, not_reached = None, []
    try:
        for n, root in enumerate(roots):
            cut_root = root
            unfinished0 = run.unfinished
            for path in walk([root], skip):
                if os.path.abspath(path).startswith(os.path.abspath(a.out) + os.sep):
                    continue
                if run.deadline is not None and time.monotonic() > run.deadline:
                    raise _Deadline
                scan_path(run, state, path, a.full, a.raw_limit_mb, a.max_decompressed_mb)
                write_progress(run, state)
            left_here = run.unfinished > unfinished0  # a database of THIS root was left part-read
            if run.deadline is not None and time.monotonic() > run.deadline and (n + 1 < len(roots) or left_here):
                if n + 1 < len(roots) and not left_here:
                    cut_root = roots[n + 1]  # this root is done; the next one was not started
                raise _Deadline
        cut_root = None
    except _Deadline:  # its own deadline: what was read is recorded, the next run starts at cut_root
        interrupted = deadline_hit = True
        not_reached = roots[roots.index(cut_root) + 1:]
    except KeyboardInterrupt:
        interrupted = True
    except safeout.Unsafe as e:
        run.ledger.close()
        run.distinct.close()
        state.close()
        sys.stderr.write("STOPPED: a line that is not on the whitelist reached the output (%s)\n" % e.__class__.__name__)
        return 3
    finally:
        signal.signal(signal.SIGTERM, on_term)
        if watching is not None:
            watching.set()
    run.ledger.close()
    summary = write_reports(run, time.time() - t0)
    write_progress(run, state, force=True)
    run.distinct.close()
    state.close()
    if result is not None:
        result["interrupted"] = interrupted
        result["deadline_hit"] = deadline_hit  # its own deadline (or a watcher), never a SIGTERM that came late
        result["unfinished"] = run.unfinished
        result["errors"] = run.files["error"]
        result["dbs_failed"] = run.dbs_failed
        result["cut_db"] = run.cut_db if deadline_hit else None
        result["cut_root"] = cut_root if interrupted else None
        result["not_reached"] = not_reached
        result["copies"] = dict(run.copies)
        result["b64"] = dict(run.b64)
        result["bytes_read"] = run.bytes_read
        result["cells_gzip"] = run.cells_gzip
        result["db"] = dict(run.db, read=run.files["sqlite"], incremental=run.files["sqlite_incremental"])
    if interrupted:
        summary["interrupted"] = 1
    o = safeout.Out(sys.stdout)
    o.counters("summary", summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())
