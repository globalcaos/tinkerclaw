"""The live scrubber's state, in a SQLite database (turn 28). Standard library only.

FOR: a pass whose memory does not grow with the number of tracked files. Until turn 28 the state was one JSON file,
     loaded and rewritten whole. On 2026-12-04 it held 211,178 file entries and a 314,462-path index: 98 MB on disk,
     327 MB just to load, 464 MB in a pass, against the unit's 600 MB, with about 7,600 new files a day.
DERIVED: 2026-12-04, turn 28 (build/status/28-scrubber-state.md).
CHANGE: a new map keyed by path is one line in TABLES. A new single value needs nothing here.

`State.data` answers like the old dict did. The maps keyed by a path are tables; the single values (the sweep's cursor,
the flags, the logs of what was enforced) are JSON rows in `meta`, read whole. A value read from a table is kept, and
what the code does to it in place, until `release()`; every change is written back then and at `save()`. A pass runs in
one transaction that `save()` commits, so a pass that dies loses what came after its last save, as before, and never a
part of one step. Open it only under the pass lock: then what is read is what the last writer saved.

The old file is imported once, as a stream, and never written by a pass. If it changes later, only the old code can have
written it (going back), so it is imported again; the database it replaces is kept as <db>.before-import. `export_json`
writes the database back in the old file's shape.
"""
import collections.abc
import hashlib
import heapq
import itertools
import json
import os
import sqlite3
import tempfile
import time

PAGE = 512  # keys in one query or one page: what iteration and prefetch hold at once
# a query for some keys is padded to one of these sizes (NULL matches nothing): few statements to prepare, and a small
# directory does not pay for 512 placeholders
BUCKETS = (4, 16, 64, 256, PAGE)
CACHE_KB = 8192  # SQLite's page cache; a sort or a temporary table that grows past it goes to disk
NAMES_IN_MEMORY = 20000  # a directory listing longer than this is sorted on disk (92,674 files in one live directory)
# A walk looks up every file in these maps, and most files are in none of them. While one has no more entries than
# MIRROR_MAX its keys are held, so only a key that is there costs a query (2 due, 4,099 hot, 14,266 backlog live).
MIRRORED = ("hot", "due", "backlog")
MIRROR_MAX = 20000
SOURCE = "json_source"  # meta key: which old file the database was made from. Not part of `data`.

_ABSENT = object()  # cached: the key is not in the table
_ROW = object()  # cached: the row is read, its value not built yet (so nothing can have changed it)
_UNSEEN = object()  # set before the row on disk was read: always written


def key_of(path):
    """A path as a key. A name that is not UTF-8 (one live path on 2026-12-04) is kept as its bytes."""
    if path.isascii():
        return path
    try:
        path.encode("utf-8")
        return path
    except UnicodeEncodeError:
        return os.fsencode(path)


def path_of(key):
    return os.fsdecode(key) if type(key) is bytes else key


def _json(value):
    return json.dumps(value, separators=(",", ":"))


# ------------------------------------------------------------------ rows and values
_FILE = ("size", "mtime_ns", "ino", "clean_to", "waiting", "open_from", "seen", "incomplete")
_FILE_KEYS = frozenset(_FILE)


def _files_row(v):
    extra = None if v.keys() <= _FILE_KEYS else _json({k: x for k, x in v.items() if k not in _FILE_KEYS})
    waiting, incomplete = v.get("waiting"), v.get("incomplete")
    return (v.get("size"), v.get("mtime_ns"), v.get("ino"), v.get("clean_to"), None if waiting is None else int(bool(waiting)),
            v.get("open_from"), v.get("seen"), None if incomplete is None else int(bool(incomplete)), extra)


def _files_value(r):
    """The entry as the old code had it: a column that is NULL is a key that is not there, except open_from, which every
    entry the old code wrote has, most of them as null. Written out: a walk builds one of these per file."""
    size, mtime_ns, ino, clean_to, waiting, open_from, seen, incomplete, extra = r
    v = {"size": size, "mtime_ns": mtime_ns, "ino": ino, "clean_to": clean_to, "waiting": waiting, "open_from": open_from,
         "seen": seen, "incomplete": incomplete}
    if size is None:
        del v["size"]
    if mtime_ns is None:
        del v["mtime_ns"]
    if ino is None:
        del v["ino"]
    if clean_to is None:
        del v["clean_to"]
    if waiting is None:
        del v["waiting"]
    else:
        v["waiting"] = bool(waiting)
    if seen is None:
        del v["seen"]
    if incomplete is None:
        del v["incomplete"]
    else:
        v["incomplete"] = bool(incomplete)
    if extra:
        v.update(json.loads(extra))
    return v


def _due_row(v):
    return (v[0], v[1], v[2] if len(v) > 2 else None)


def _due_value(r):
    return [r[0], r[1]] if r[2] is None else [r[0], r[1], r[2]]


def _one_row(v):
    return (v,)


def _one_value(r):
    return r[0]


def _json_row(v):
    return (_json(v),)


def _json_value(r):
    return json.loads(r[0])


# name -> (columns, value -> row, row -> value)
TABLES = {
    "files": (("size", "mtime_ns", "ino", "clean_to", "waiting", "open_from", "seen", "incomplete", "extra"), _files_row, _files_value),
    "index": (("code", "ino", "head", "seen_round", "full_round"), tuple, list),
    "due": (("noticed", "whole", "worked"), _due_row, _due_value),
    "backlog": (("v",), _one_row, _one_value),
    "dirs": (("v",), _one_row, _one_value),
    "hot": (("v",), _one_row, _one_value),
    "first_seen": (("v",), _one_row, _one_value),
    "strikes": (("v",), _one_row, _one_value),
    "dbs": (("v",), _json_row, _json_value),
    "backups": (("v",), _json_row, _json_value),
    "too_big": (("v",), _json_row, _json_value),
    "poison": (("v",), _json_row, _json_value),
}
# keyed by a path: what a finished sweep round drops when the path was not seen (backups stay: they restore a database)
BY_PATH = ("hot", "due", "backlog", "files", "too_big", "poison", "strikes")


def _schema(db):
    for name, (cols, _row, _value) in TABLES.items():
        # no column types: SQLite then keeps each value as Python gave it; WITHOUT ROWID: a path is stored once
        db.execute("CREATE TABLE IF NOT EXISTS t_%s(k PRIMARY KEY, %s) WITHOUT ROWID" % (name, ", ".join(cols)))
    db.execute("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID")


def _private(path):
    """Make the file 0600 before SQLite opens it (its journals take the same mode)."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))


def _connect(path):
    if not os.path.exists(path):
        _private(path)
    db = sqlite3.connect(path, timeout=60, isolation_level=None)
    db.execute("PRAGMA journal_mode=WAL")  # `status` and keeper-undo read while a pass writes
    db.execute("PRAGMA synchronous=FULL")  # a commit survives a power cut, as the old fsync did
    db.execute("PRAGMA temp_store=FILE")
    db.execute("PRAGMA cache_size=-%d" % CACHE_KB)
    _schema(db)
    return db


# ------------------------------------------------------------------ one table as a dict
class Table(collections.abc.MutableMapping):
    def __init__(self, state, name):
        cols, self.to_row, self.to_value = TABLES[name]
        self.state, self.name = state, name
        # key -> [value or _ABSENT, the row on disk (None: not there)], and for `files` a copy of the value as read
        self.cache = {}
        self.known = set()  # keys fetched since the last release: one with no cache entry has no row
        self.on_disk = None  # MIRRORED only: the keys that have a row (None: not read yet, False: too many to hold)
        self.copy_at_read = name == "files"  # comparing with it costs a third of building the row again
        t, names = "t_" + name, ", ".join(cols)
        self.q_get = "SELECT %s FROM %s WHERE k = ?" % (names, t)
        self.q_many = {n: "SELECT k, %s FROM %s WHERE k IN (%s)" % (names, t, ",".join("?" * n)) for n in BUCKETS}
        self.q_put = "INSERT INTO %s(k, %s) VALUES(?%s) ON CONFLICT(k) DO UPDATE SET %s" % (
            t, names, ",?" * len(cols), ", ".join("%s=excluded.%s" % (c, c) for c in cols))
        # a walk changes only the round each path was seen in: one statement for a page, not one write a file
        self.q_seen = {n: "UPDATE %s SET seen_round = ? WHERE k IN (%s)" % (t, ",".join("?" * n)) for n in BUCKETS} \
            if name == "index" else None
        self.q_del = "DELETE FROM %s WHERE k = ?" % t
        self.q_count = "SELECT count(*) FROM %s" % t
        self.q_any = "SELECT EXISTS(SELECT 1 FROM %s)" % t
        self.q_keys = "SELECT k FROM %s" % t

    def _mirror(self):
        """The keys that have a row, for a sparse map small enough to hold them; else False."""
        if self.on_disk is None:
            self.on_disk = False
            if self.name in MIRRORED:
                db = self.state.db
                if db.execute(self.q_count).fetchone()[0] <= MIRROR_MAX:
                    self.on_disk = {path_of(r[0]) for r in db.execute(self.q_keys)}
        return self.on_disk

    def _absent(self, key):
        """For a key with no cache entry: True when it is already known to have no row."""
        if key in self.known:
            return True
        m = self._mirror()
        return m is not False and key not in m

    def _entry(self, key):
        e = self.cache.get(key)
        if e is None:
            row = None if self._absent(key) else self.state.db.execute(self.q_get, (key_of(key),)).fetchone()
            e = self.cache[key] = [_ABSENT, None] if row is None else [_ROW, row]
        return e

    def _value(self, e):
        v = e[0]
        if v is _ROW:
            row = e[1]
            v = e[0] = self.to_value(row)
            if self.copy_at_read and row[-1] is None:  # no extra keys: every value is flat, a copy is a true one
                e.append(v.copy())
        return v

    def prefetch(self, keys, as_stored=None):
        """Read the rows of `keys` in as few queries as can be. as_stored: the keys as the table holds them."""
        m = self._mirror()
        if m is not False:  # only the keys that are there; the others have no row and need no query
            hit = m.intersection(keys)
            if hit:
                self._fetch([key_of(k) for k in hit if k not in self.cache])
            return
        self._fetch([key_of(k) for k in keys] if as_stored is None else as_stored)
        self.known.update(keys)

    def _fetch(self, stored):
        cache = self.cache
        for i in range(0, len(stored), PAGE):
            part = stored[i:i + PAGE]
            size = next(n for n in BUCKETS if n >= len(part))
            for r in self.state.db.execute(self.q_many[size], part + [None] * (size - len(part))):
                k = r[0] if type(r[0]) is str else path_of(r[0])
                if k not in cache:  # an entry already held may carry a change not written yet
                    cache[k] = [_ROW, r[1:]]

    def __getitem__(self, key):
        v = self._value(self._entry(key))
        if v is _ABSENT:
            raise KeyError(key)
        return v

    # get, `in` and pop make no entry for a key known to be absent: that is most files in most maps

    def get(self, key, default=None):
        e = self.cache.get(key)
        if e is None:
            if self._absent(key):
                return default
            e = self._entry(key)
        v = self._value(e)
        return default if v is _ABSENT else v

    def __contains__(self, key):
        e = self.cache.get(key)
        if e is None:
            if self._absent(key):
                return False
            e = self._entry(key)
        return e[0] is not _ABSENT

    def pop(self, key, *default):
        e = self.cache.get(key)
        if e is None and not self._absent(key):
            e = self._entry(key)
        if e is None or e[0] is _ABSENT:  # the common case in a walk: no exception built and caught
            if default:
                return default[0]
            raise KeyError(key)
        v = self._value(e)
        e[0] = _ABSENT
        self._through(key, e)
        return v

    def __setitem__(self, key, value):
        e = self.cache.get(key)
        if e is None:
            e = self.cache[key] = [value, None if self._absent(key) else _UNSEEN]
        else:
            e[0] = value
        self._through(key, e)

    def __delitem__(self, key):
        e = self._entry(key)
        if e[0] is _ABSENT:
            raise KeyError(key)
        e[0] = _ABSENT
        self._through(key, e)

    def _through(self, key, e):
        """Outside a pass a change is written at once; inside one it waits for release() or save()."""
        if not self.state.in_pass:
            self._write(((key, e),))

    def _write(self, entries):
        puts, dels, put_keys, seen = [], [], [], {}
        for key, e in entries:
            v = e[0]
            if v is _ROW:
                continue  # read, never looked at
            row = e[1]
            if v is _ABSENT:
                if row is not None:
                    dels.append(key)
                    e[1] = None
                    del e[2:]
                continue
            if len(e) > 2:
                if v == e[2]:
                    continue  # as read
                del e[2:]  # from here the row on disk is the one in e[1]
            new = self.to_row(v)
            if new == row:
                continue
            if self.q_seen and type(row) is tuple and new[0] == row[0] and new[1] == row[1] and new[2] == row[2] and new[4] == row[4]:
                seen.setdefault(new[3], []).append(key_of(key))
            else:
                puts.append((key_of(key),) + new)
                put_keys.append(key)
            e[1] = new
        db = self.state.db
        if dels:
            db.executemany(self.q_del, [(key_of(k),) for k in dels])
        if puts:
            db.executemany(self.q_put, puts)
        for rnd, ks in seen.items():
            for i in range(0, len(ks), PAGE):
                part = ks[i:i + PAGE]
                size = next(n for n in BUCKETS if n >= len(part))
                db.execute(self.q_seen[size], [rnd] + part + [None] * (size - len(part)))
        held = self.on_disk
        if type(held) is set:
            held.difference_update(dels)
            held.update(put_keys)
            if len(held) > MIRROR_MAX:  # grown past what is worth holding: ask the database from here on
                self.on_disk = False

    def flush(self):
        if self.cache and self.state.in_pass:
            self._write(self.cache.items())

    def release(self):
        self.flush()
        self.cache.clear()
        self.known.clear()

    def drop(self):
        """Hold nothing: the table was changed in the database itself, or the state was closed."""
        self.cache.clear()
        self.known.clear()
        self.on_disk = None

    def __len__(self):
        self.flush()
        return self.state.db.execute(self.q_count).fetchone()[0]

    def __bool__(self):
        self.flush()
        return bool(self.state.db.execute(self.q_any).fetchone()[0])

    def __iter__(self):
        for page in self.state.data.pages(self.name):
            yield from page

    def replace(self, mapping):
        """The table holds exactly `mapping`."""
        self.release()
        gone = [k for k in self if k not in mapping]
        self.state.db.executemany(self.q_del, [(key_of(k),) for k in gone])
        self.state.db.executemany(self.q_put, [(key_of(k),) + self.to_row(v) for k, v in mapping.items()])
        self.drop()


# ------------------------------------------------------------------ the whole state as the old dict
class Data:
    def __init__(self, state):
        self.state = state
        self.tables = {name: Table(state, name) for name in TABLES}
        self._meta, self._written = None, {}
        self._walk = 0  # the generation of the last temporary list

    @property
    def meta(self):
        if self._meta is None:
            rows = self.state.db.execute("SELECT k, v FROM meta WHERE k != ?", (SOURCE,)).fetchall()
            self._written = dict(rows)
            self._meta = {k: json.loads(v) for k, v in rows}
        return self._meta

    def forget(self):
        """Drop everything held: the next use reads the database again."""
        self._meta, self._written = None, {}
        for t in self.tables.values():
            t.drop()

    def write(self):
        for t in self.tables.values():
            t.flush()
        if self._meta is None:
            return
        puts = []
        for k, v in self._meta.items():
            text = _json(v)
            if self._written.get(k) != text:
                puts.append((k, text))
                self._written[k] = text
        gone = [k for k in self._written if k not in self._meta]
        for k in gone:
            del self._written[k]
        db = self.state.db
        if puts:
            db.executemany("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", puts)
        if gone:
            db.executemany("DELETE FROM meta WHERE k = ?", [(k,) for k in gone])

    def __getitem__(self, key):
        t = self.tables.get(key)
        return t if t is not None else self.meta[key]

    def __setitem__(self, key, value):
        if key in self.tables:
            self.tables[key].replace(value)
        else:
            self.meta[key] = value

    def __contains__(self, key):
        return key in self.tables or key in self.meta

    def get(self, key, default=None):
        t = self.tables.get(key)
        return t if t is not None else self.meta.get(key, default)

    def setdefault(self, key, default=None):
        t = self.tables.get(key)
        return t if t is not None else self.meta.setdefault(key, default)

    def pop(self, key, default=None):
        return self.meta.pop(key, default)

    # -------------------------------------------------- work the old code did on whole dicts, done in the database
    def _flush(self, *names):
        for name in names:
            self.tables[name].flush()

    def prefetch(self, names, paths):
        as_stored = [key_of(p) for p in paths]  # once, not once per map
        for name in names:
            self.tables[name].prefetch(paths, as_stored)

    def release(self):
        self.state.release()

    def pages(self, name):
        """The keys of one table, in key order, a page at a time (a change made meanwhile does not repeat a key)."""
        self._flush(name)
        last = ""
        while True:
            rows = self.state.db.execute("SELECT k FROM t_%s WHERE k > ? ORDER BY k LIMIT %d" % (name, PAGE), (last,)).fetchall()
            if not rows:
                return
            last = rows[-1][0]
            yield [path_of(r[0]) for r in rows]

    def mark_all_seen(self, rnd):
        self._flush("index")
        self.state.db.execute("UPDATE t_index SET seen_round = ?", (rnd,))
        self.tables["index"].drop()

    def forget_unseen(self, rnd):
        """A finished round: drop every path the round did not see, from the index and from every map keyed by it.
        -> how many paths left the index."""
        self.state.release()
        db = self.state.db
        n = db.execute("DELETE FROM t_index WHERE seen_round IS NOT ?", (rnd,)).rowcount
        for name in BY_PATH:
            db.execute("DELETE FROM t_%s WHERE NOT EXISTS (SELECT 1 FROM t_index i WHERE i.k = t_%s.k)" % (name, name))
        # a database's entry is "<mode>|<path>"
        db.execute("DELETE FROM t_dbs WHERE NOT EXISTS (SELECT 1 FROM t_index i WHERE i.k = substr(t_dbs.k, instr(t_dbs.k, '|') + 1))")
        for name in ("index", "dbs") + BY_PATH:
            self.tables[name].drop()
        return n

    def recode_forensics(self):
        self._flush("index")
        n = self.state.db.execute("UPDATE t_index SET code = 'f' WHERE code = 't' AND "
                                  "(instr(k, '/forensic-sessions/') > 0 OR instr(k, '/forensic-dumps/') > 0)").rowcount
        self.tables["index"].drop()
        return n

    def unread_tails(self):
        """Pages of line-store files with unread bytes and nothing pending (repair_tails)."""
        self._flush("files", "index")
        last = ""
        while True:
            rows = self.state.db.execute(
                "SELECT f.k FROM t_files f JOIN t_index i ON i.k = f.k WHERE f.k > ? AND i.code IN ('t', 'l', 'f') "
                "AND coalesce(f.clean_to, 0) < coalesce(f.size, 0) AND coalesce(f.waiting, 0) = 0 "
                "AND coalesce(f.incomplete, 0) = 0 ORDER BY f.k LIMIT %d" % PAGE, (last,)).fetchall()
            if not rows:
                return
            last = rows[-1][0]
            yield [path_of(r[0]) for r in rows]

    def _walk_gen(self):
        self.state.db.execute("CREATE TEMP TABLE IF NOT EXISTS walk(gen, seq, k, PRIMARY KEY(gen, seq)) WITHOUT ROWID")
        self._walk += 1
        return self._walk

    def drop_walks(self):
        """The lists of an earlier call are not read again."""
        if self._walk:
            self.state.db.execute("DELETE FROM temp.walk WHERE gen <= ?", (self._walk,))

    def _read_walk(self, gen):
        last = 0
        while True:
            rows = self.state.db.execute("SELECT seq, k FROM temp.walk WHERE gen = ? AND seq > ? ORDER BY seq LIMIT %d" % PAGE,
                                         (gen, last)).fetchall()
            if not rows:
                return
            last = rows[-1][0]
            for _seq, k in rows:
                yield path_of(k)

    def due_order(self, rank, first):
        """The due queue as it is now, in the order a pass reads it. rank: class code -> group (missing: 3). first:
        group 0 (new transcript and log content), else every other group. Inside a group: never worked on first, then
        the one worked on longest ago, then the oldest change."""
        self._flush("due", "index")
        gen = self._walk_gen()
        case = " ".join("WHEN '%s' THEN %d" % (c, r) for c, r in sorted(rank.items()) if len(c) == 1 and c.isalpha())
        self.state.db.execute(
            "INSERT INTO temp.walk(gen, seq, k) SELECT ?, row_number() OVER (ORDER BY grp, worked, noticed, k), k FROM ("
            "SELECT d.k AS k, coalesce(d.worked, 0) AS worked, d.noticed AS noticed, "
            "CASE coalesce(i.code, 'n') %s ELSE 3 END AS grp FROM t_due d LEFT JOIN t_index i ON i.k = d.k) "
            "WHERE grp %s 0" % (case, "=" if first else "!="), (gen,))
        return self._read_walk(gen)

    def backlog_order(self):
        """The backlog as it is now, smallest remaining work first."""
        self._flush("backlog", "files")
        gen = self._walk_gen()
        self.state.db.execute(
            "INSERT INTO temp.walk(gen, seq, k) SELECT ?, row_number() OVER (ORDER BY coalesce(f.size, 0) - "
            "coalesce(f.open_from, 0), b.k), b.k FROM t_backlog b LEFT JOIN t_files f ON f.k = b.k", (gen,))
        return self._read_walk(gen)

    def first_noticed(self, codes=None):
        """The oldest time in the due queue, of the given class codes when named. None: nothing."""
        self._flush("due", "index")
        if codes is None:
            return self.state.db.execute("SELECT min(noticed) FROM t_due").fetchone()[0]
        return self.state.db.execute(
            "SELECT min(d.noticed) FROM t_due d LEFT JOIN t_index i ON i.k = d.k WHERE coalesce(i.code, 'n') IN (%s)"
            % ",".join("?" * len(codes)), codes).fetchone()[0]

    def backlog_left(self):
        """Bytes of old content still to work."""
        self._flush("backlog", "files")
        return self.state.db.execute(
            "SELECT coalesce(sum(max(0, coalesce(f.size, 0) - coalesce(f.open_from, 0))), 0) "
            "FROM t_backlog b LEFT JOIN t_files f ON f.k = b.k").fetchone()[0]

    def prune_first_seen(self, older_than, keep):
        """Drop first sights older than `older_than` that this pass did not meet again (`keep`)."""
        self._flush("first_seen")
        last = ""
        while True:
            rows = self.state.db.execute("SELECT k FROM t_first_seen WHERE k > ? AND v < ? ORDER BY k LIMIT %d" % PAGE,
                                         (last, older_than)).fetchall()
            if not rows:
                break
            last = rows[-1][0]
            self.state.db.executemany("DELETE FROM t_first_seen WHERE k = ?", [r for r in rows if r[0] not in keep])
        self.tables["first_seen"].drop()

    def sorted_names(self, names):
        """`names` as sorted() would give them. A long listing is sorted a piece at a time, each piece kept in an unnamed
        file beside the state and merged as the walk reads (92,674 files in one live directory on 2026-12-04). A walk
        that resumes in such a directory lists it again, so this has to cost little more than sorted()."""
        names = iter(names)
        held = sorted(itertools.islice(names, NAMES_IN_MEMORY))
        if len(held) < NAMES_IN_MEMORY:
            return iter(held)
        pieces, folder = [], os.path.dirname(self.state.path)
        while len(held) == NAMES_IN_MEMORY:
            pieces.append(_keep_piece(held, folder))
            held = sorted(itertools.islice(names, NAMES_IN_MEMORY))
        return heapq.merge(*map(_read_piece, pieces), held)


def _keep_piece(names, folder):
    f = tempfile.TemporaryFile(dir=folder)  # never has a name on disk: gone when closed, or with a pass that dies
    f.write(b"\0".join(map(os.fsencode, names)))  # no file name holds a NUL
    f.seek(0)
    return f


def _read_piece(f):
    with f:
        left = b""
        for block in iter(lambda: f.read(1 << 16), b""):
            parts = (left + block).split(b"\0")
            left = parts.pop()
            yield from map(os.fsdecode, parts)
        yield os.fsdecode(left)


# ------------------------------------------------------------------ the state object
class State:
    """One scrubber state. `data` reads and writes like the old dict."""

    def __init__(self, path, json_path):
        self.path, self.json_path = path, json_path
        self.in_pass = False
        self._db = None
        self.data = Data(self)

    @property
    def db(self):
        if self._db is None:
            self._db = _connect(self.path)
        return self._db

    def open(self):
        """Call holding the pass lock. Import the old file if it has to be, then forget everything held."""
        self.end()
        sync_from_json(self.json_path, self.path)

    def begin(self):
        self.db.execute("BEGIN IMMEDIATE")
        self.in_pass = True

    def save(self):
        """Write every change and commit; a pass goes on in a new transaction."""
        if not self.in_pass:
            self.db.execute("BEGIN IMMEDIATE")
            self.data.write()
            self.db.execute("COMMIT")
            return
        self.data.write()
        self.db.execute("COMMIT")
        self.db.execute("BEGIN IMMEDIATE")

    def release(self):
        """Write what changed and let go of the values read (call between steps, never while holding one)."""
        for t in self.data.tables.values():
            t.release()

    def end(self):
        """Close. What was not saved is dropped, as a pass that dies drops it."""
        if self._db is not None:
            if self.in_pass:
                self._db.execute("ROLLBACK")
            self._db.close()
            self._db = None
        self.in_pass = False
        self.data.forget()


# ------------------------------------------------------------------ the old JSON file
class _Stream:
    """Values of one large JSON text, read a piece at a time."""

    def __init__(self, f, chunk=1 << 20):
        self.f, self.chunk = f, chunk
        self.buf, self.pos, self.eof = "", 0, False
        self.decoder = json.JSONDecoder()

    def _fill(self):
        more = self.f.read(self.chunk)
        if not more:
            self.eof = True
            return False
        self.buf = self.buf[self.pos:] + more
        self.pos = 0
        return True

    def peek(self):
        while True:
            while self.pos < len(self.buf) and self.buf[self.pos] in " \t\r\n":
                self.pos += 1
            if self.pos < len(self.buf):
                return self.buf[self.pos]
            if not self._fill():
                return ""

    def take(self, ch):
        if self.peek() != ch:
            raise ValueError("the old state file is not the JSON expected")
        self.pos += 1

    def value(self):
        self.peek()
        while True:
            try:
                v, end = self.decoder.raw_decode(self.buf, self.pos)
            except ValueError:
                if not self._fill():
                    raise
                continue
            # a number cut by the end of the piece decodes short ("1" out of "1." or "1.5e"): read on until what follows
            # the value is what JSON allows after one
            if not self.eof and (end >= len(self.buf) or self.buf[end] not in ",:}] \t\r\n") and self._fill():
                continue
            self.pos = end
            return v

    def members(self):
        """The members of the object that starts here: yields the key; the caller reads the value."""
        self.take("{")
        if self.peek() == "}":
            self.pos += 1
            return
        while True:
            key = self.value()
            self.take(":")
            yield key
            if self.peek() == ",":
                self.pos += 1
                continue
            self.take("}")
            return


def read_json(path):
    """The old state file as (name, key, value): one per entry of a table, (name, None, value) for a single value."""
    with open(path, encoding="utf-8") as f:
        s = _Stream(f)
        for name in s.members():
            if name in TABLES and s.peek() == "{":
                for key in s.members():
                    yield name, key, s.value()
            else:
                yield name, None, s.value()


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for piece in iter(lambda: f.read(1 << 20), b""):
            h.update(piece)
    return h.hexdigest()


def _identity(path):
    st = os.stat(path)
    return {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "ino": st.st_ino, "sha256": _sha256(path)}


def _set_source(db, source):
    db.execute("INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (SOURCE, _json(source)))


def source_of(path):
    """What the database says it was made from, or None. Any other error raises: a database that only looks unreadable
    (locked, damaged) must never be replaced by the old file."""
    db = sqlite3.connect(path, timeout=60)
    try:
        row = db.execute("SELECT v FROM meta WHERE k = ?", (SOURCE,)).fetchone()
    except sqlite3.OperationalError as e:
        if "no such table" not in str(e):
            raise
        row = None
    finally:
        db.close()
    return json.loads(row[0]) if row else None


def matches_source(path, json_path):
    """True when the old file is, byte for byte, the one the database was made from or last exported to."""
    rec = source_of(path)
    return bool(rec) and rec["sha256"] == _sha256(json_path)


def sync_from_json(json_path, path):
    """Make the database from the old file when there is none, or when the old file changed since (the old code ran
    after going back). -> True when it imported."""
    if not os.path.exists(json_path):
        return False
    if os.path.exists(path):
        rec = source_of(path)
        st = os.stat(json_path)
        if rec and (rec["size"], rec["mtime_ns"], rec["ino"]) == (st.st_size, st.st_mtime_ns, st.st_ino):
            return False
        if rec and rec["sha256"] == _sha256(json_path):  # touched or copied, same content
            db = sqlite3.connect(path, timeout=60)
            try:
                with db:
                    _set_source(db, dict(rec, size=st.st_size, mtime_ns=st.st_mtime_ns, ino=st.st_ino))
            finally:
                db.close()
            return False
    import_json(json_path, path)
    return True


def import_json(json_path, path):
    """The old file into a new database, entry by entry (memory stays flat), put in place in one rename. The old file
    is only read. Killed half way, it leaves a side file the next run removes."""
    side = path + ".import"
    for p in (side, side + "-journal"):
        if os.path.exists(p):
            os.remove(p)
    _private(side)
    source = dict(_identity(json_path), imported=int(time.time()))
    db = sqlite3.connect(side, isolation_level=None)
    try:
        db.execute("PRAGMA journal_mode=OFF")
        db.execute("PRAGMA synchronous=OFF")
        db.execute("PRAGMA cache_size=-%d" % CACHE_KB)
        _schema(db)
        puts = {name: Table(None, name).q_put for name in TABLES}
        held = {name: [] for name in TABLES}
        db.execute("BEGIN")
        for name, key, value in read_json(json_path):
            if key is None:
                if name in TABLES:
                    continue  # a table that is null or empty in the old file
                db.execute("INSERT OR REPLACE INTO meta(k, v) VALUES(?, ?)", (name, _json(value)))
                continue
            held[name].append((key_of(key),) + TABLES[name][1](value))
            if len(held[name]) >= 4 * PAGE:
                db.executemany(puts[name], held[name])
                held[name] = []
        for name, rows in held.items():
            db.executemany(puts[name], rows)
        _set_source(db, source)
        db.execute("COMMIT")
    finally:
        db.close()
    _sync(side)
    if os.path.exists(path):  # an older database: its write-ahead log must never be applied to the new file
        try:
            old = sqlite3.connect(path, timeout=60)
            try:
                old.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            finally:
                old.close()
        except sqlite3.DatabaseError:
            pass
        keep = path + ".before-import"  # what it held stays on disk (backup records made since the last export)
        if os.path.exists(keep):
            os.remove(keep)
        os.link(path, keep)
    for p in (path + "-wal", path + "-shm"):
        if os.path.exists(p):
            os.remove(p)
    os.replace(side, path)
    _sync(os.path.dirname(path))


def _sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def export_json(path, out):
    """The database written as the old code's state file (to go back to it), one entry at a time, into `out`."""
    tmp = out + ".tmp"
    db = sqlite3.connect(path, timeout=60, isolation_level=None)
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            db.execute("BEGIN")  # one snapshot
            f.write("{")
            sep = ""
            for name, (cols, _row, value) in TABLES.items():
                f.write(sep + json.dumps(name) + ":{")
                sep, inner = ",", ""
                for r in db.execute("SELECT k, %s FROM t_%s ORDER BY k" % (", ".join(cols), name)):
                    f.write(inner + json.dumps(path_of(r[0])) + ":" + _json(value(r[1:])))
                    inner = ","
                f.write("}")
            for k, v in db.execute("SELECT k, v FROM meta WHERE k != ? ORDER BY k", (SOURCE,)):
                f.write(sep + json.dumps(k) + ":" + v)
                sep = ","
            f.write("}")
            f.flush()
            os.fsync(f.fileno())
            db.execute("COMMIT")
    finally:
        db.close()
    os.replace(tmp, out)


def exported(path, out):
    """After export_json over the old file's own path: record it, so the next pass does not import it again."""
    db = sqlite3.connect(path, timeout=60)
    try:
        with db:
            _set_source(db, dict(_identity(out), imported=int(time.time())))
    finally:
        db.close()


def read_maps(path, json_path, names):
    """-> {name: {key: value}} of a few small maps, read only (no import, no lock): from the database when there is
    one, else from the old file."""
    out = {name: {} for name in names}
    if os.path.exists(path):
        db = sqlite3.connect(path, timeout=60)
        try:
            for name in names:
                cols, _row, value = TABLES[name]
                for r in db.execute("SELECT k, %s FROM t_%s" % (", ".join(cols), name)):
                    out[name][path_of(r[0])] = value(r[1:])
        finally:
            db.close()
    elif os.path.exists(json_path):
        for name, key, value in read_json(json_path):
            if name in out and key is not None:
                out[name][key] = value
    return out
