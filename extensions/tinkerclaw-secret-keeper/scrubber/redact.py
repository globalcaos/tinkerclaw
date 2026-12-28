#!/usr/bin/env python3
"""Redaction engine (plan 4.7 and 4.8), for SCRATCH stores in this build. Standard library only (plus the `age` program).

FOR: replacing a found secret by a handle in a JSONL transcript that may still be written, or in a SQLite database that
     another process may write, and undoing it. NOT enabled on any real store, and not wired to one.
DERIVED: 2026-11-27, turn 03 (units 2.2 and 2.3; spikes S1 and S5). Detectors: detect.py. Adoption: adopt.py.
CHANGE: the order is a rule, not a detail: ADOPT (encrypt to two recipients, spool, record) -> VERIFY (the spool opens
     with the test keeper key) -> only then REDACT. If any step fails the store is left as it was and the item is
     deferred (counted, never silently skipped).

Usage
  redact.py jsonl  PATH --spool DIR --recipients FILE --keeper-identity FILE [--classes D2,D3] [--store NAME]
  redact.py sqlite PATH --spool DIR --recipients FILE --keeper-identity FILE [--classes D2,D3] [--store NAME]
  redact.py --undo HANDLE --spool DIR --keeper-identity FILE
  (--allow-structural-verify lets a run without the private key check only that the spool is an age file addressed to
   the recipients; a real scrubber never holds the keeper key, so that is its mode, and it is weaker.)

JSONL
  Each complete line is read from offset 0 to the size the file had when the run started, so a line a writer appends
  meanwhile is never touched (it waits for the next run) and an unfinished last line is deferred. A line whose JSON
  string values hold a secret is rebuilt token by token: the string is decoded, the secret replaced, the string encoded
  again, spaces pad the line to its old length after the closing brace, and the line is written in place at its own
  offset (pwrite) only if it still parses and is not longer; otherwise it is deferred. Keys are never changed. A secret of
  at least the handle's length becomes [[SECRET:xxxxxxxx]]; a shorter one becomes '#' characters of its own length.
  Before a line is written, an encrypted copy of the original line (same two recipients) and an intent record are saved;
  undo needs them.
SQLite
  FTS5 tables with their own content get `secure-delete` once; each secret cell is changed with a plain UPDATE
  (compare-and-set on the old value, one short transaction per cell, busy-retry, so a writer is never refused); then
  PRAGMA wal_checkpoint(TRUNCATE); then the raw main file, the raw -wal and the FTS index are searched for the old
  values. A cell becomes the handle alone. FTS5 shadow tables are never updated directly.
Undo
  A line is restored byte for byte from its encrypted copy, only if the line on disk still hashes to what the run wrote.
  A cell is restored with a compare-and-set on the redacted value.

Known limits: a reader that reads a long line while it is being rewritten can see a torn line (pwrite is one call; the
kernel does not promise atomicity across pages); a secret hidden inside an encoded blob with no word boundary is not
found, so not redacted; a path that is not printable ASCII is deferred.
"""
import argparse
import gzip
import hashlib
import json
import os
import re
import sqlite3
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import adopt  # noqa: E402
import detect  # noqa: E402
import safeout  # noqa: E402


def scan_writer(rec):
    """The writer of a transcript record (type, customType or role), as an identifier. Never content."""
    if not isinstance(rec, dict):
        return "-"
    b = rec.get("customType")
    if not b and isinstance(rec.get("message"), dict):
        b = rec["message"].get("role")
    w = "%s.%s" % (rec.get("type") or "none", b or "none")
    return safeout.ident(w)

STRING_RE = re.compile(r'"(?:[^"\\]|\\.)*"', re.DOTALL)
READ_BLOCK = 8 * 1024 * 1024
BATCH_BYTES = 32 * 1024 * 1024  # text per database batch (turn 16): memory stays near this, not 500 rows of any size
BUSY_WAIT = 10.0  # seconds a scrubber pass waits for a database's writer (turn 16; the tools keep 60)
MIN_TOKEN = 12  # a JSON string token of fewer characters (quotes included) cannot hold a finding


def file_version(st):
    """JSON-compatible identity. ctime also changes on a same-size rewrite with mtime restored."""
    return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns]


def q(name):
    return '"%s"' % name.replace('"', '""')


class Deferred(Exception):
    """This item is left as it was. The reason is a fixed word, never content."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Redactor:
    def __init__(self, adopter, detectors=None, classes=("D2", "D3"), store="scratch", allow_structural=False,
                 hold=None, report_only=False, canaries=(), deadline=None, raw_check_limit_mb=0, monotonic=time.monotonic,
                 max_line=None):
        self.adopter = adopter
        self.det = detectors or detect.load_detectors()
        self.classes = {c.upper() for c in classes}
        self.store = store
        self.allow_structural = allow_structural
        # hold(key) -> True when the finding at this LOCATION key is due (plan 4.7: 300 s from first sight, the same for
        # every value). Keys name a place, never a value (plan 4.9 rule 5). None = no wait (scratch tools, the drill).
        self.hold = hold
        self.report_only = report_only  # find and count; never adopt, never write the store
        self.canaries = set(canaries)  # 12-hex digests of planted canaries: adopted with status "canary", not "new"
        self.deadline = deadline  # a monotonic() value after which a pass stops between two lines or two rows
        self.monotonic = monotonic  # the scrubber's clock (tests inject one)
        self.raw_check_limit_mb = raw_check_limit_mb  # 0 = always search the raw main file after a database change
        self.where = "-"  # the location of the item being worked on, set by each adapter
        self.writer = "-"
        self.events = []  # (location, handle id or None in report mode, rule, writer) per value: the ledger lines
        self.stats = {}
        self.deferred = {}
        self.first_waiting = None  # JSONL: offset of the first line that holds a finding still inside its wait
        # turn 21: a line longer than this (bytes) is never held in memory; it is listed in too_big (offset, length)
        self.max_line = max_line
        self.too_big = []
        self.first_retry = None  # JSONL (turn 17): first line left plain for a passing reason (adopt or verify failed)
        self.scanned_to = 0  # JSONL: end of the last complete line read
        self.watermarks = {}  # SQLite: table -> highest rowid that holds nothing still waiting
        self.incomplete = False  # a deadline stopped the pass before the end
        self.old_values = []  # in memory only, for the post-check of a database

    def bump(self, key, n=1):
        self.stats[key] = self.stats.get(key, 0) + n

    def defer(self, reason):
        self.deferred[reason] = self.deferred.get(reason, 0) + 1

    # ------------------------------------------------------------------ finding and replacing
    def find(self, text):
        """Merged spans [(start, end, rule)] of the wanted classes, in code points."""
        spans = []
        for s in detect.detect(text, self.det):
            if "D" + s["rule"][1] in self.classes:  # rule ids start d2- or d3-
                spans.append((s["start"], s["end"], s["rule"]))
        merged = []
        for s, e, r in spans:
            if merged and s <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], e), merged[-1][2])
            else:
                merged.append((s, e, r))
        return merged

    def keys_for(self, token_start, spans):
        return ["%s|%d|%d|%s" % (self.where, token_start, s, r) for s, _, r in spans]

    def admit(self, keys):
        """Called before ANY adoption of an item (a line, a cell): report-only counts and stops; otherwise every key
        must be due. All keys are asked, so each one's first sight is recorded in the same pass."""
        if self.report_only:
            self.bump("would_redact", len(keys))
            for k in keys:
                self.events.append((self.where, None, k.rsplit("|", 1)[1], self.writer))
            raise Deferred("report_only")
        if self.hold is not None:
            due = [self.hold(k) for k in keys]
            if not all(due):
                raise Deferred("waiting")

    def adopt_verified(self, value, rule):
        """ADOPT then VERIFY. Returns the handle id, or raises Deferred."""
        if getattr(self.adopter, "quota_blocked", False):
            raise Deferred("keeper_quota")  # turn 19: the keeper refused on its quota in this pass; no new attempt
        try:
            canary = safeout.value_digest(value) in self.canaries if self.canaries else False
            hid = self.adopter.adopt(value, rule, self.store, status="canary" if canary else "new")
        except adopt.AdoptError:
            raise Deferred("adopt_failed")
        try:
            # allow_structural: verify without the keeper key in this process. With the keeper running, Adopter.verify asks
            # the keeper to confirm (turn 07); without it, the structural check is the fallback.
            ok = self.adopter.verify(hid, value) if (self.adopter.identity is not None or self.allow_structural) else False
        except adopt.AdoptError:
            ok = False  # the spool does not open with the keeper key
        if not ok:
            raise Deferred("keeper_quota" if getattr(self.adopter, "quota_blocked", False) else "verify_failed")
        self.bump("secrets_adopted")
        return hid

    def replace_in(self, text, spans, hashes_for_short):
        """text with each span replaced, adopting first. -> (new_text, [handle ids])."""
        out, ids = text, []
        for s, e, rule in reversed(spans):
            value = text[s:e]
            hid = self.adopt_verified(value, rule)
            ids.append(hid)
            self.events.append((self.where, hid, rule, self.writer))
            fill = "#" * len(value) if (hashes_for_short and len(value) < adopt.HANDLE_LEN) else adopt.handle_text(hid)
            out = out[:s] + fill + out[e:]
        ids.reverse()
        return out, ids

    # ------------------------------------------------------------------ JSONL
    def iter_lines(self, fd, size, start=0, final=False):
        """Complete lines (offset, bytes with terminator) of bytes start..size; an unfinished tail is counted. final
        (turn 20): the file is finished (unchanged for longer than the wait), so a last line without a newline is a
        line too: a JSON document written on one line with no newline was never read (2.8 MB, a pasted key).
        Turn 21: a line longer than max_line is read past, never kept: it goes to too_big (forensic files hold one
        line of up to 535 MB; read-only, the redactor peaks near 8.4 times the line, MemoryMax is 600 MB)."""
        cap = self.max_line
        pos, carry, carry_off = start, b"", start
        skipping = False  # inside a line over the cap: looking for its end, keeping nothing
        while pos < size:
            block = os.pread(fd, min(READ_BLOCK, size - pos), pos)
            if not block:
                break
            block_off = pos
            pos += len(block)
            if skipping:
                nl = block.find(b"\n")
                if nl < 0:
                    continue
                end = block_off + nl + 1
                self.big_line(carry_off, end - carry_off)
                self.scanned_to = end
                skipping = False
                data, base = block[nl + 1:], end
            else:
                data, base = carry + block, carry_off
            start = 0
            while True:
                nl = data.find(b"\n", start)
                if nl < 0:
                    break
                if cap and nl + 1 - start > cap:
                    self.big_line(base + start, nl + 1 - start)
                else:
                    yield base + start, data[start:nl + 1]
                start = nl + 1
                self.scanned_to = base + start
            carry = data[start:]
            carry_off = base + start
            if cap and len(carry) > cap:
                skipping, carry = True, b""
        if skipping:
            if final:
                self.big_line(carry_off, pos - carry_off)
                self.scanned_to = pos
            else:
                self.defer("partial_last_line")
        elif carry and final:
            yield carry_off, carry
            self.scanned_to = carry_off + len(carry)
        elif carry:
            self.defer("partial_last_line")

    @staticmethod
    def changed_since_read(fd, path, raw, offset, st0, whole=False):
        """Turn 23: True when the bytes at `offset` are no longer `raw`, when the path now names another inode (a new
        file renamed into place), or, for a whole document, when the size is not the one the read saw."""
        if os.pread(fd, len(raw), offset) != raw:
            return True
        try:
            if os.stat(path).st_ino != st0.st_ino:
                return True
        except OSError:
            return True
        return whole and os.fstat(fd).st_size != st0.st_size

    def big_line(self, offset, length):
        self.too_big.append((offset, length))
        self.bump("line_too_big")

    def rebuild_json_line(self, body):
        """-> (new_body, handle ids) or None when nothing is found. Raises Deferred when the line cannot be done."""
        changes = []
        for m in STRING_RE.finditer(body):
            s, e = m.span()
            if e - s < MIN_TOKEN:
                continue
            k = e
            while k < len(body) and body[k] in " \t":
                k += 1
            if k < len(body) and body[k] == ":":
                continue  # a key
            try:
                decoded = json.loads(m.group(0))
            except ValueError:
                raise Deferred("not_json")
            if not isinstance(decoded, str):
                continue
            spans = self.find(decoded)
            if spans:
                changes.append((s, e, decoded, spans))
        if not changes:
            return None
        self.admit([k for s, _, _, spans in changes for k in self.keys_for(s, spans)])
        ids = []
        out = body
        for s, e, decoded, spans in reversed(changes):
            new_decoded, got = self.replace_in(decoded, spans, hashes_for_short=True)
            ids = got + ids
            out = out[:s] + json.dumps(new_decoded, ensure_ascii=False) + out[e:]
        return out, ids

    def rebuild_text_line(self, body):
        spans = self.find(body)
        if not spans:
            return None
        self.admit(self.keys_for(0, spans))
        return self.replace_in(body, spans, hashes_for_short=True)

    def redact_jsonl(self, path, start=0, final=False, expected=None):
        if not re.match(r"^[ -~]+$", path):
            self.defer("path_not_ascii")
            return self.stats
        sp = safeout.safe_path(path)
        fd = os.open(path, os.O_RDONLY if self.report_only else os.O_RDWR)
        try:
            st0 = os.fstat(fd)
            if expected is not None and file_version(st0) != expected:
                self.defer("changed_since_read")
                self.incomplete = True
                return self.stats
            size = st0.st_size  # a line appended after this instant is not ours to touch
            self.scanned_to = start
            for offset, raw in self.iter_lines(fd, size, start, final):
                if self.deadline is not None and self.monotonic() > self.deadline:
                    # turn 16: a pass stops between two lines, scanned_to = the start of this unread line; the scrubber
                    # keeps the file due and the next pass goes on from here (a 500 MB transcript no longer holds a pass)
                    self.incomplete = True
                    break
                self.bump("lines_read")
                self.where = "%s@%d" % (sp, offset)
                term = raw[len(raw.rstrip(b"\r\n")):]
                body_b = raw[: len(raw) - len(term)]
                try:
                    body = body_b.decode("utf-8")
                except UnicodeDecodeError:
                    self.defer("not_utf8")
                    continue
                is_json = body.lstrip()[:1] in ("{", "[")
                if is_json:
                    try:
                        self.writer = scan_writer(json.loads(body))
                    except ValueError:
                        self.writer = "-"
                try:
                    built = self.rebuild_json_line(body) if is_json else self.rebuild_text_line(body)
                except Deferred as d:
                    self.defer(d.reason)
                    if d.reason == "waiting" and self.first_waiting is None:
                        self.first_waiting = offset
                    if d.reason in ("adopt_failed", "verify_failed", "keeper_quota") and self.first_retry is None:
                        self.first_retry = offset
                    continue
                if built is None:
                    continue
                new_body, ids = built
                new_b = new_body.encode("utf-8")
                if len(new_b) > len(body_b):
                    self.defer("longer_than_the_line")
                    continue
                new_b += b" " * (len(body_b) - len(new_b))
                if is_json:
                    try:
                        json.loads(new_b)
                    except ValueError:
                        self.defer("would_not_parse")
                        continue
                new_line = new_b + term
                try:
                    obj = self.adopter.adopt_object("line-" + ids[0], raw)
                    for hid in ids:
                        adopt.write_record(
                            self.adopter.records, kind="line", handle=hid, store=self.store, location="%s@%d" % (sp, offset),
                            object=obj, redacted_sha256=hashlib.sha256(new_line).hexdigest(), offset=offset, file=path,
                        )
                except (adopt.AdoptError, safeout.Unsafe, OSError):
                    self.defer("undo_object_failed")
                    continue
                # turn 23: compare before the write. Detection and adoption take milliseconds to seconds, and a file
                # its writer rewrites whole (a forensic session on every model call, a page snapshot) may have
                # changed meanwhile: then the old line would land over the new file. Read the same bytes again; for
                # a whole document (final) also its size and inode. Any difference: write nothing, retry later. This
                # narrows the window to the time between this read and the pwrite below; it does not close it.
                if (self.changed_since_read(fd, path, raw, offset, st0, whole=final or expected is not None)
                        or (expected is not None and file_version(os.fstat(fd)) != expected)):
                    self.defer("changed_since_read")
                    if self.first_retry is None:
                        self.first_retry = offset
                    continue
                os.pwrite(fd, new_line, offset)  # same length, at its own offset: bytes before and after are not touched
                if expected is not None:
                    expected = file_version(os.fstat(fd))  # our own same-length write changed the timestamps
                self.bump("lines_changed")
            if not self.report_only:
                os.fsync(fd)
        finally:
            os.close(fd)
        return self.stats

    # ------------------------------------------------------------------ SQLite
    @staticmethod
    def retry(fn, tries=400, pause=0.05, until=None, clock=time.monotonic):
        """fn() again while SQLite says busy or locked; never past `until` (a monotonic time; turn 16: a database
        locked for days by its writer cost every pass its whole budget, and more)."""
        for i in range(tries):
            if until is not None and i and clock() > until:
                break
            try:
                return fn()
            except sqlite3.OperationalError as e:
                if "locked" not in str(e) and "busy" not in str(e):
                    raise
                time.sleep(pause)
        raise Deferred("busy")

    def fts_tables(self, con):
        out = {}
        for name, sql in con.execute("SELECT name, sql FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL TABLE%'"):
            if re.search(r"USING\s+fts5", sql, re.I):
                out[name] = "content=" in sql.replace(" ", "").lower()
        return out

    @staticmethod
    def memory_vector_projection(con, sql):
        """The memory index projects one text ID and a numeric vector. The ordinary rowids table
        below holds every ID. Require that exact layout before relying on it without sqlite-vec."""
        if not re.fullmatch(r"CREATE VIRTUAL TABLE chunks_vec USING vec0\(\s*id TEXT PRIMARY KEY,\s*"
                            r"embedding FLOAT\[\d+\]\s*\)", sql or "", re.I):
            return False
        backing = con.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='chunks_vec_rowids'").fetchone()
        if not backing or not re.fullmatch(
                r'CREATE TABLE "?chunks_vec_rowids"?\(\s*rowid INTEGER PRIMARY KEY AUTOINCREMENT,\s*'
                r'id TEXT UNIQUE NOT NULL,\s*chunk_id INTEGER,\s*chunk_offset INTEGER\s*\)', backing[0] or "", re.I):
            return False
        # The incremental reader starts at zero. Do not rely on an index with earlier IDs.
        if con.execute("SELECT 1 FROM chunks_vec_rowids WHERE rowid <= 0 LIMIT 1").fetchone():
            return False
        # The vectors table uses a named, nullable primary key, not an INTEGER PRIMARY KEY.
        if con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chunks_vec_vector_chunks00'").fetchone():
            if con.execute("SELECT 1 FROM chunks_vec_vector_chunks00 WHERE rowid <= 0 OR rowid IS NULL LIMIT 1").fetchone():
                return False
        return True

    def redact_sqlite(self, path, watermarks=None):
        """watermarks: table -> rowid already clean (a scrubber pass starts after it; the plumber passes None = all).
        self.watermarks holds the new ones; self.incomplete is set when the deadline stopped the pass."""
        sp = safeout.safe_path(path)
        # how long SQLite may wait for a writer's lock: 60 s for the tools, at most BUSY_WAIT and never past the
        # deadline in a scrubber pass (a locked database is tried again next pass, it does not hold this one)
        wait = 60.0 if self.deadline is None else max(0.5, min(BUSY_WAIT, self.deadline - self.monotonic()))
        if self.report_only:
            con = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=wait, isolation_level=None)
        else:
            con = sqlite3.connect(path, timeout=wait, isolation_level=None)
        try:
            con.execute("PRAGMA busy_timeout=%d" % int(wait * 1000))
            fts = self.fts_tables(con)
            if not self.report_only:
                con.execute("PRAGMA secure_delete=ON")
            shadow = {name + suffix for name in fts for suffix in ("_data", "_idx", "_content", "_docsize", "_config")}
            tables = []
            for name, sql in con.execute("SELECT name, sql FROM sqlite_master WHERE type IN ('table') AND name NOT LIKE 'sqlite_%'").fetchall():
                if self.report_only and name == "chunks_vec" and self.memory_vector_projection(con, sql):
                    self.bump("vec0_ids_via_backing_table")
                    continue  # only this virtual projection; scan its ordinary backing tables and all later tables
                if name in shadow or (name in fts and fts[name]):
                    continue  # shadow tables are never updated directly; an external-content index follows its base table
                if re.search(r"\bWITHOUT\s+ROWID\b", sql or "", re.I):
                    self.defer("table_without_rowid")
                    continue
                tables.append(name)
            secure_set = False
            for name in tables:
                cols = [(r[1], (r[2] or "").upper()) for r in con.execute("PRAGMA table_info(%s)" % q(name))]
                text_cols = [c for c, t in cols if name in fts or t == "" or any(k in t for k in ("CHAR", "CLOB", "TEXT", "BLOB", "JSON"))]
                if name in fts:
                    text_cols = [c for c, _ in cols]
                if not text_cols:
                    continue
                start = (watermarks or {}).get(name, 0)
                self.redact_table(con, sp, name, text_cols, start, fts, secure_set)
                secure_set = secure_set or bool(self.stats.get("fts_secure_delete_set"))
                if self.incomplete:
                    break
            if not self.report_only and self.old_values:
                self.finish_sqlite(con, path)
        finally:
            con.close()
        return self.stats

    def set_secure_delete(self, con, fts):
        """FTS5 tables with their own content forget removed terms for good; set once, before the first change."""
        for name, external in fts.items():
            if not external:
                self.retry(lambda n=name: con.execute("INSERT INTO %s(%s, rank) VALUES('secure-delete', 1)" % (q(n), q(n))),
                           until=self.deadline, clock=self.monotonic)
                self.bump("fts_secure_delete_set")

    def redact_table(self, con, sp, table, columns, start=0, fts=None, secure_set=True, batch=500):
        tname = safeout.ident(table)
        cname_list = ", ".join(q(c) for c in columns)
        if self.report_only and table == "chunks_vec_vector_chunks00":
            # SQLite can check storage class without copying batches of multi-MB numeric vectors.
            # As below, every text value is still checked, even in a declared BLOB column.
            cname_list = ", ".join("CASE WHEN typeof(%s)='text' THEN %s END" % (q(c), q(c)) for c in columns)
        last = start
        first_waiting = None
        limit = min(batch, 64)  # small first: a table of 1 MB rows must not cost 500 MB before the size is known
        while True:
            if self.deadline is not None and self.monotonic() > self.deadline:
                self.incomplete = True
                break
            rows = self.retry(lambda: con.execute("SELECT rowid, %s FROM %s WHERE rowid > ? ORDER BY rowid LIMIT %d" % (cname_list, q(table), limit), (last,)).fetchall(),
                              until=self.deadline, clock=self.monotonic)
            if not rows:
                break
            # turn 16: the next batch holds about BATCH_BYTES of text. A 500-row batch of the 7.3 GB LLM ledger (rows
            # of 49 K to 1.3 M characters) was up to 650 MB, in a pass whose unit allows 600 MB.
            got = sum(len(v) for row in rows for v in row[1:] if isinstance(v, (str, bytes)))
            limit = max(1, min(batch, limit * 2, int(limit * BATCH_BYTES / got))) if got else min(batch, limit * 2)
            for row in rows:
                if self.deadline is not None and self.monotonic() > self.deadline:
                    self.incomplete = True  # between two rows: `last` is the last row done, the next pass starts after it
                    break
                rowid = row[0]
                last = rowid
                for col, value in zip(columns, row[1:]):
                    if not isinstance(value, str):
                        continue
                    spans = self.find(value)
                    if not spans:
                        continue
                    cname = safeout.ident(col)
                    if "<shaped>" in (tname, cname):
                        self.defer("identifier_not_plain")
                        continue
                    self.where = "%s#%s.%s@%d" % (sp, tname, cname, rowid)
                    self.writer = safeout.ident("table." + tname)
                    try:
                        self.admit(self.keys_for(0, spans))
                        if not secure_set and fts:
                            self.set_secure_delete(con, fts)
                            secure_set = True
                        new_value, ids = self.replace_in(value, spans, hashes_for_short=False)
                        for s, e, _ in spans:
                            self.old_values.append(value[s:e])
                        obj = self.adopter.adopt_object("cell-" + ids[0], value.encode("utf-8"))
                        new_sha = hashlib.sha256(new_value.encode("utf-8")).hexdigest()
                        for hid in ids:
                            adopt.write_record(self.adopter.records, kind="cell", handle=hid, store=self.store, location=self.where, object=obj, redacted_sha256=new_sha)
                        cur = self.retry(lambda: self.cas_update(con, table, col, rowid, value, new_value),
                                         until=self.deadline, clock=self.monotonic)
                    except Deferred as d:
                        self.defer(d.reason)
                        if d.reason == "waiting" and first_waiting is None:
                            first_waiting = rowid
                        continue
                    except (adopt.AdoptError, safeout.Unsafe, OSError):
                        self.defer("undo_object_failed")
                        continue
                    if cur:
                        self.bump("cells_updated")
                    else:
                        self.defer("cell_changed_meanwhile")
            if self.incomplete:
                break
        self.watermarks[table] = (first_waiting - 1) if first_waiting is not None else last

    @staticmethod
    def cas_update(con, table, col, rowid, old, new):
        con.execute("BEGIN IMMEDIATE")
        try:
            n = con.execute("UPDATE %s SET %s = ? WHERE rowid = ? AND %s = ?" % (q(table), q(col), q(col)), (new, rowid, old)).rowcount
            con.execute("COMMIT")
            return n == 1
        except Exception:
            con.execute("ROLLBACK")
            raise

    def finish_sqlite(self, con, path):
        busy = 1
        for _ in range(200):
            row = con.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            busy = row[0]
            if busy == 0:
                break
            time.sleep(0.05)
        self.stats["checkpoint_busy"] = busy
        # Every check below runs on a FRESH connection (turn 05b/05c). SQLite 3.46's PRAGMA integrity_check checks FTS5
        # with the connection's cached FTS5 structure and does not refresh it: when another connection wrote the FTS
        # table after this one last used it, this connection reports "malformed inverted index" for a sound database
        # (measured: a fresh connection per check, 0 bad in 1,670 checks under a live writer). A false alarm could push
        # someone to restore a backup and lose newer rows, so the check never runs on the connection that redacted.
        chk = sqlite3.connect(path, timeout=60, isolation_level=None)
        try:
            chk.execute("PRAGMA busy_timeout=60000")
            self._post_checks(chk, path)
        finally:
            chk.close()

    def _post_checks(self, con, path):
        big = self.raw_check_limit_mb and os.path.getsize(path) > self.raw_check_limit_mb * 1024 * 1024
        check = "quick_check" if big else "integrity_check"  # a full check of a 10 GB file does not fit a 60 s pass
        rows = [r[0] for r in con.execute("PRAGMA %s" % check).fetchall()]
        main_ok = 1 if rows == ["ok"] else 0
        self.integrity_detail = rows[:5]  # structural messages (table and index names); kept off the stats and the CLI
        fts = self.fts_tables(con)
        fts_ok = 1
        for name in fts:
            try:
                # the FTS5 check is an INSERT, a write: a busy database is retried, not taken for a corrupt index
                self.retry(lambda n=name: con.execute("INSERT INTO %s(%s) VALUES('integrity-check')" % (q(n), q(n))))
            except Deferred:
                fts_ok = 0
                self.bump("integrity_fts_busy")
            except sqlite3.DatabaseError:
                fts_ok = 0
        # kept apart, so a failure names its source
        self.stats.update(integrity_main_ok=main_ok, integrity_fts_ok=fts_ok, integrity_ok=main_ok and fts_ok)
        # the whole value (as stored in a content table) and its distinctive tokens (as an FTS5 index stores terms,
        # split on punctuation: the whole value never appears there)
        needles = []
        for v in self.old_values:
            needles += [v.encode("utf-8")] + [t.encode() for t in sorted(re.findall(r"[A-Za-z0-9]{8,}", v), key=len, reverse=True)[:2]]
        wal = path + "-wal"
        if self.raw_check_limit_mb and os.path.getsize(path) > self.raw_check_limit_mb * 1024 * 1024:
            main_hits = -1  # too big to read in a 60 s pass; the plumber's nightly pass searches it
            self.stats["raw_check_skipped"] = 1
        else:
            main_hits = count_in_file(path, needles)
        wal_hits = count_in_file(wal, needles) if os.path.exists(wal) else 0
        fts_hits = 0
        for v in self.old_values:
            for name in fts:
                for tok in sorted(re.findall(r"[A-Za-z0-9]{6,}", v), key=len, reverse=True)[:2]:
                    fts_hits += con.execute("SELECT count(*) FROM %s WHERE %s MATCH ?" % (q(name), q(name)), ('"%s"' % tok,)).fetchone()[0]
        self.stats.update(old_in_main=main_hits, old_in_wal=wal_hits, old_in_fts=fts_hits)


def count_findings_streaming(f, offset, length, detectors, window=4 * 1024 * 1024, overlap=64 * 1024, classes=("D2",)):
    """Turn 21: how many findings a line too big to load holds, read in windows (memory: about two windows). Read-only;
    returns a count, never a value. Windows overlap by `overlap` bytes (longer than any key); a finding is counted in
    the window where it starts before the part the next window repeats, so a key across an edge counts once. Detection
    runs on the raw JSON text, not on decoded strings: a key written with JSON escapes inside it can be missed."""
    det = detectors or detect.load_detectors()
    want = {c.upper() for c in classes}
    found, pos, end, tail = 0, offset, offset + length, b""
    while pos < end:
        f.seek(pos)
        chunk = f.read(min(window, end - pos))
        if not chunk:
            break
        pos += len(chunk)
        buf = tail + chunk
        text = buf.decode("utf-8", "ignore")
        last = pos >= end
        tail = buf[-overlap:]
        cut = len(text) if last else len(text) - len(tail.decode("utf-8", "ignore"))
        for sp in detect.detect(text, det):
            if "D" + sp["rule"][1] in want and sp["start"] < cut:
                found += 1
    return found


def count_in_file(path, needles, block=READ_BLOCK):
    """Occurrences of each needle in a file of any size, read in blocks with an overlap (memory stays one block)."""
    needles = [n for n in needles if n]
    if not needles:
        return 0
    keep = max(len(n) for n in needles) - 1
    hits, tail = 0, b""
    with open(path, "rb") as f:
        while True:
            chunk = f.read(block)
            if not chunk:
                break
            data = tail + chunk
            for n in needles:
                # count matches that END inside the new chunk only, so the overlap is never counted twice
                i = data.find(n)
                while i >= 0:
                    if i + len(n) > len(tail):
                        hits += 1
                    i = data.find(n, i + 1)
            tail = data[-keep:] if keep else b""
    return hits


def cc_anatomy_update(archive_path, old_raw, new_raw, db=None):
    """Keep cc-anatomy.db in step with an archive rewritten under cc-forensics/transcripts (turn 06).
    Its writer (jarvis-icu plugins/jarvis-memory-bridge/scripts/archive_forensics.py, archive_one) stores in
    cc_sessions.source_sha256 the sha256 of the UNCOMPRESSED transcript bytes, which are what the archive holds, keyed by
    session_id (the file name without .jsonl.gz) with archive_path = the archive's full path. source_bytes and
    source_mtime_ns describe the live source file (its fast path) and are not touched. The update is a compare-and-set
    on the old hash, so a row that already describes other bytes is left alone. -> a status word."""
    if os.path.basename(os.path.dirname(archive_path)) != "transcripts" or not archive_path.endswith(".jsonl.gz"):
        return "not_cc_archive"
    db = db or os.path.join(os.path.dirname(os.path.dirname(archive_path)), "cc-anatomy.db")
    if not os.path.exists(db):
        return "no_index"
    sid = os.path.basename(archive_path)[: -len(".jsonl.gz")]
    old_sha, new_sha = hashlib.sha256(old_raw).hexdigest(), hashlib.sha256(new_raw).hexdigest()
    con = sqlite3.connect(db, timeout=60, isolation_level=None)
    try:
        def cas():
            con.execute("BEGIN IMMEDIATE")
            try:
                n = con.execute("UPDATE cc_sessions SET source_sha256 = ? WHERE session_id = ? AND archive_path = ? AND source_sha256 = ?",
                                (new_sha, sid, os.path.abspath(archive_path), old_sha)).rowcount
                con.execute("COMMIT")
                return n
            except Exception:
                con.execute("ROLLBACK")
                raise
        try:
            n = Redactor.retry(cas)
        except sqlite3.OperationalError:
            return "no_table"
        return "updated" if n == 1 else "no_matching_row"
    finally:
        con.close()


# ---------------------------------------------------------------------- undo
def read_records(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def undo_record(spool, handle):
    hid = adopt.parse_handle(handle)
    records = [r for r in read_records(os.path.join(spool, "records.jsonl")) if r.get("handle") == hid and r.get("kind") in ("line", "cell")]
    return records[-1] if records else None


def undo(spool, handle, identity=None, original=None):
    """Restore one redaction. original: the decrypted undo object, when the caller decrypted it (keeper-undo.sh decrypts
    as root and pipes it here, so the store is written by its owner); else it is decrypted with identity."""
    r = undo_record(spool, handle)
    if r is None:
        return "no_record"
    if original is None:
        original = adopt.decrypt(os.path.join(spool, r["object"] + ".age"), identity)
    loc = r["location"]
    if r["kind"] == "line" and loc.endswith("!whole"):
        # a gzip archive rewritten whole by scrubberd.redact_archive: the object is the original archive file
        path = loc[: -len("!whole")]
        path = path.replace("~", os.path.expanduser("~"), 1) if path.startswith("~") else path
        path = r.get("file") or path
        with open(path, "rb") as f:
            current = f.read()
        if hashlib.sha256(current).hexdigest() != r["redacted_sha256"]:
            return "file_changed_since_redaction"
        tmp = path + ".keeper-undo"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, os.stat(path).st_mode & 0o777)
        try:
            os.write(fd, original)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, path)
        try:
            with open(path, "rb") as f:
                restored = f.read()
            cc_anatomy_update(path, gzip.decompress(current), gzip.decompress(restored))
        except (OSError, EOFError, gzip.BadGzipFile, sqlite3.Error):
            pass  # the archive is back; a stale index hash is reported by the next plumber night, never a reason to fail
        return "restored"
    if r["kind"] == "line":
        path, _, off = loc.rpartition("@")
        path = path.replace("~", os.path.expanduser("~"), 1) if path.startswith("~") else path
        path = r.get("file") or path  # turn 21: the location's name may be masked ("<shaped>")
        fd = os.open(path, os.O_RDWR)
        try:
            cur = os.pread(fd, len(original), int(off))
            if hashlib.sha256(cur).hexdigest() != r["redacted_sha256"]:
                return "file_changed_since_redaction"
            os.pwrite(fd, original, int(off))
            os.fsync(fd)
        finally:
            os.close(fd)
        return "restored"
    path, _, rest = loc.partition("#")
    table_col, _, rowid = rest.rpartition("@")
    table, _, col = table_col.partition(".")
    con = sqlite3.connect(path, timeout=60, isolation_level=None)
    try:
        cur = con.execute("SELECT %s FROM %s WHERE rowid = ?" % (q(col), q(table)), (int(rowid),)).fetchone()
        if cur is None or hashlib.sha256(str(cur[0]).encode("utf-8")).hexdigest() != r["redacted_sha256"]:
            return "file_changed_since_redaction"
        ok = Redactor.retry(lambda: Redactor.cas_update(con, table, col, int(rowid), cur[0], original.decode("utf-8")))
        return "restored" if ok else "file_changed_since_redaction"
    finally:
        con.close()


# ---------------------------------------------------------------------- command line
def main(argv=None):
    ap = argparse.ArgumentParser(description="Redaction engine for scratch stores.")
    ap.add_argument("mode", nargs="?", choices=["jsonl", "sqlite"])
    ap.add_argument("path", nargs="?")
    ap.add_argument("--spool", required=True)
    ap.add_argument("--recipients")
    ap.add_argument("--keeper-identity")
    ap.add_argument("--allow-structural-verify", action="store_true")
    ap.add_argument("--classes", default="D2,D3")
    ap.add_argument("--store", default="scratch")
    ap.add_argument("--undo")
    ap.add_argument("--undo-original-stdin", action="store_true", help="read the decrypted undo object from stdin")
    ap.add_argument("--undo-object", metavar="HANDLE", help="print the undo object's file name for a handle and stop")
    a = ap.parse_args(argv)
    out = safeout.Out(sys.stdout)
    try:
        if a.undo_object:
            r = undo_record(a.spool, a.undo_object)
            if r is None:
                sys.stderr.write("no record for this handle\n")
                return 4
            sys.stdout.write(safeout.ident(r["object"]) + ".age\n")
            return 0
        if a.undo:
            if a.undo_original_stdin:
                original = sys.stdin.buffer.read()
                if not original:
                    sys.stderr.write("empty undo object on stdin\n")
                    return 2
                out.msg("undo", status=undo(a.spool, a.undo, original=original))
                return 0
            if not a.keeper_identity:
                sys.stderr.write("undo needs --keeper-identity or --undo-original-stdin\n")
                return 2
            out.msg("undo", status=undo(a.spool, a.undo, a.keeper_identity))
            return 0
        if not a.mode or not a.path or not a.recipients:
            sys.stderr.write("mode, path and --recipients are required\n")
            return 2
        ad = adopt.Adopter(a.spool, a.recipients, identity=a.keeper_identity)
        r = Redactor(ad, classes=a.classes.split(","), store=a.store, allow_structural=a.allow_structural_verify)
        stats = r.redact_jsonl(a.path) if a.mode == "jsonl" else r.redact_sqlite(a.path)
        out.counters("redaction", stats)
        out.counters("deferred", r.deferred)
        return 0
    except (adopt.AdoptError, safeout.Unsafe, OSError, sqlite3.Error) as e:
        sys.stderr.write("STOPPED: %s\n" % e.__class__.__name__)
        return 3


if __name__ == "__main__":
    sys.exit(main())
