"""Which paths a scrubber pass looks at (turn 16). Standard library only.

FOR: a bound on how long new content can wait before a pass reads it, on a tree too big to walk in one 45 s pass
     (219,178 paths on 2026-11-28; a walk that opened every file took 44.8 s, so no pass ever reached the end and the
     files late in the walk order were never looked at again).
DERIVED: 2026-11-28, turn 16. Measured on the Pi: 5,458 directories, 7,357 files changed in 24 h, a stat costs about
     25 us of CPU, an open + 4 KB read about 130 us. The decision and its numbers: build/status/16s-scrubber-starvation.md.
     Turn 28: the maps are tables (statedb.py). A walk reads and writes them a page at a time and holds no directory
     listing longer than NAMES_IN_MEMORY names; on a plain dict (tests) it works as before.
CHANGE: the sizes are `sweep_seconds` and `hot_seconds` in keeperconf; the order of work is scrubberd.Scrubber.work().

Three ways a change is noticed, cheapest first:
  1. the hot set: every file that changed in the last `hot_seconds` (and every database, and every file still inside a
     wait) is stat-ed on every pass;
  2. the directory check: every known directory is stat-ed on every pass; one whose mtime moved is listed again, so a new
     file (created, or renamed in) is found on the next pass wherever it lands;
  3. the sweep: a cursor walks the whole tree in a fixed order, a slice per pass, and starts again at the top when it
     reaches the end. It is the safety net: an append to a file quiet for more than `hot_seconds`, a file replaced in place.
A changed path goes into the due queue with the time it was noticed; scrubberd reads the oldest first and a pass that
runs out of time leaves the rest in the queue for the next one (it never starts again from the first root).

A file is opened to learn its class only when its inode is new, or when its first 4 KB were not all there yet; the class
is kept in the index. What that could miss: a file overwritten in place, same inode and size, with a SQLite or gzip head
where text was (it keeps its old class until its inode changes). Paths of no class (86,526 live: engram artifact bodies
and their .meta.json, .json, pictures) are stat-ed by the sweep and never opened again.
"""
import os
import stat as statmod

import statedb

CODE = {"transcripts": "t", "logs": "l", "databases": "d", "archives": "a", "forensics": "f", None: "n"}
CLASS = {v: k for k, v in CODE.items()}
HEAD = 4096
SKIP_DIRS = {"node_modules", ".git", "__pycache__"}
TABLES = ("index", "files", "due", "backlog", "hot")  # the maps one file's note() reads
DIR_SETTLE_NS = 2 * 10**9  # a directory changed this recently is listed again next pass (two changes in one clock tick)
CHECK_EVERY = 64  # files between two looks at the clock


class Sweeper:
    """Works on the scrubber's state dict. Callbacks from scrubberd: classify(path) -> class or None (opens the file);
    changed(cls, path, st) -> True when the file must be read; excluded(path) -> True when never read. `clock` is wall
    time (the noticed times), `monotonic` the deadline clock.
    index[path] = [class code, inode, size of a head shorter than 4 KB or -1, round last seen, round of its last full read]
    due[path] = [time noticed, 1 when it must be read whole (a --full round)]
    backlog[path] = time noticed (turn 17): an unchanged file that still holds a finding not redacted under enforce. It is
    worked in the time the due queue leaves, never counts as hot and never enters the hot set, so a mode change cannot
    move the hot lag."""

    def __init__(self, data, cfg, classify, changed, excluded, clock, monotonic, skip=()):
        self.d = data
        for k, v in (("index", {}), ("dirs", {}), ("hot", {}), ("due", {}), ("backlog", {}), ("sweep", {})):
            data.setdefault(k, v)
        self.sw = data["sweep"]
        self.sw.setdefault("round", 1)
        self.sw.setdefault("cursor", None)
        self.sw.setdefault("rounds_done", 0)
        self.cfg = cfg
        self.classify = classify
        self.changed = changed
        self.excluded = excluded
        self.clock = clock
        self.monotonic = monotonic
        self.skip = skip  # paths already read in this pass: not queued again until the next pass
        self.counts = {}

    @property
    def full(self):
        """A --full request holds for one whole round, over as many passes as it takes: every classed file is read
        whole once (ignoring what the state says is clean)."""
        return self.sw.get("full_round") == self.sw["round"]

    def start_full(self):
        self.sw["full_round"] = self.sw["round"] + (1 if self.sw.get("cursor") else 0)
        if self.sw.get("cursor"):
            self.finish_round(partial=True)

    def bump(self, k, n=1):
        self.counts[k] = self.counts.get(k, 0) + n

    # ------------------------------------------------------------------ the state, a page at a time
    def prefetch(self, paths, names=TABLES):
        fetch = getattr(self.d, "prefetch", None)
        if fetch:
            fetch(names, paths)

    def release(self):
        """Write what changed and let go of what was read. Never while holding a value of the state."""
        release = getattr(self.d, "release", None)
        if release:
            release()

    def keys(self, name, names):
        """The keys of one map as it is, a page of them in hand, the rows of `names` fetched for each page."""
        pages = getattr(self.d, "pages", None)
        if pages is None:
            yield from list(self.d[name])
            return
        for page in pages(name):
            self.prefetch(page, names)
            yield from page
            self.release()

    def read_whole_done(self, path):
        e = self.d["index"].get(path)
        if e:
            e[4] = self.sw["round"]

    # ------------------------------------------------------------------ one path
    def class_of(self, path, st):
        """The cached class code of a regular file; opens it only for a new inode or a head that was still growing."""
        e = self.d["index"].get(path)
        if e and e[1] == st.st_ino and (e[2] < 0 or e[2] == st.st_size):
            e[3] = self.sw["round"]
            return e[0]
        self.bump("sniffed")
        code = CODE[self.classify(path)]
        old = self.d["index"].get(path)
        self.d["index"][path] = [code, st.st_ino, st.st_size if st.st_size < HEAD else -1, self.sw["round"], old[4] if old else 0]
        return code

    def note(self, path, st, now):
        """Classify, decide hot membership, queue the path when it must be read. -> the class code."""
        code = self.class_of(path, st)
        if code == "n":
            self.d["hot"].pop(path, None)
            return code
        cls = CLASS[code]
        due = self.d["due"]
        whole = self.full and self.d["index"][path][4] != self.sw["round"]
        why = False if path in self.skip else self.changed(cls, path, st)
        if why == "backlog" and not whole:
            # turn 17: old content to work, nothing new: the backlog, never the due queue nor the hot set
            if path not in due and path not in self.d["backlog"]:
                self.d["backlog"][path] = now
                self.bump("backlogged")
        elif path not in self.skip and (whole or why):
            if path not in due:
                due[path] = [now, 1 if whole else 0]
                self.bump("queued")
            elif whole:
                due[path][1] = 1
        hot = self.d["hot"]
        if code == "d" or path in due or now - st.st_mtime < self.cfg["hot_seconds"]:
            hot[path] = st.st_mtime
        else:
            hot.pop(path, None)
        return code

    def lstat_regular(self, path):
        try:
            st = os.lstat(path)
        except OSError:
            return None
        return st if statmod.S_ISREG(st.st_mode) else None

    # ------------------------------------------------------------------ phase 1, every pass
    def hot_phase(self, until):
        """Directory check, then the hot set. Its cost is (directories + hot files) stats, not the tree. Stops at the
        monotonic time `until`; what it did not reach is checked next pass (and by the sweep). -> True when done."""
        now = self.clock()
        dirs = self.d["dirs"]
        n = 0
        for dpath in self.keys("dirs", ("dirs",)):
            n += 1
            if n % CHECK_EVERY == 0 and self.monotonic() > until:
                return False
            try:
                m = os.stat(dpath).st_mtime_ns
            except OSError:
                del dirs[dpath]
                continue
            if m != dirs[dpath]:
                self.bump("dirs_relisted")
                if not self.list_dir(dpath, now, new_only=True, until=until):
                    return False
        hot = self.d["hot"]
        for path in self.keys("hot", TABLES):
            n += 1
            if n % CHECK_EVERY == 0 and self.monotonic() > until:
                return False
            st = self.lstat_regular(path)
            if st is None or self.excluded(path):
                hot.pop(path, None)
                self.d["due"].pop(path, None)
                self.d["backlog"].pop(path, None)
                continue
            self.note(path, st, now)
        self.bump("hot_checked", len(hot))
        return True

    def list_dir(self, dpath, now, new_only, until):
        """List one directory: note its files (all, or only the names the index does not hold) and, once the first
        round has mapped the directories, walk any new subdirectory. The directory's mtime is read BEFORE the
        listing and recorded only when the listing finished. -> False when `until` passed first."""
        try:
            m = os.stat(dpath).st_mtime_ns
            it = os.scandir(dpath)
        except OSError:
            self.d["dirs"].pop(dpath, None)
            return True
        idx, dirs = self.d["index"], self.d["dirs"]
        mapped = self.sw.get("rounds_done", 0) > 0  # before that, an unknown subdirectory is the sweep's, not new
        n = 0
        with it:
            pages = in_pages(it)
            while True:
                try:
                    page = next(pages, None)
                except OSError:
                    dirs.pop(dpath, None)
                    return True
                if page is None:
                    break
                self.prefetch([e.path for e in page], ("index",))
                for e in page:
                    n += 1
                    if n % CHECK_EVERY == 0 and self.monotonic() > until:
                        return False
                    if e.is_dir(follow_symlinks=False):
                        if mapped and e.path not in dirs and e.name not in SKIP_DIRS and not self.excluded(e.path + "/x"):
                            if not self.list_dir(e.path, now, new_only=False, until=until):
                                return False
                        continue
                    if new_only and e.path in idx:
                        continue
                    if e.is_symlink() or self.excluded(e.path):
                        continue
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if statmod.S_ISREG(st.st_mode):
                        self.note(e.path, st, now)
                        self.bump("found_new")
                self.release()
        dirs[dpath] = m if time_ns(now) - m > DIR_SETTLE_NS else 0
        return True

    # ------------------------------------------------------------------ phase 3, the rotating sweep
    def sweep(self, until):
        """Walk on from the cursor until the monotonic time `until`. -> True when the round reached its end."""
        roots = self.cfg["roots"]
        cur = self.sw.get("cursor")
        if cur and cur.get("root") not in roots:
            cur = None  # the roots changed: the round starts again
            self.sw["round_files"] = 0
        if not cur:
            self.sw.setdefault("round_start", self.clock())
            start_i, constraint = 0, None
        else:
            start_i, constraint = roots.index(cur["root"]), (tuple(cur["rel"]), cur["after"])
        n = 0
        for ri in range(start_i, len(roots)):
            root = roots[ri]
            for rel, name in self.iter_root(root, constraint if ri == start_i else None):
                n += 1
                if n % CHECK_EVERY == 0 and self.monotonic() > until:
                    self.sw["cursor"] = {"root": root, "rel": list(rel), "after": name}
                    self.sw["round_files"] = self.sw.get("round_files", 0) + n
                    self.bump("swept", n)
                    return False
        self.sw["round_files"] = self.sw.get("round_files", 0) + n
        self.bump("swept", n)
        self.finish_round()
        return True

    def iter_root(self, root, constraint):
        """Yield (rel parts of the directory, file name) after noting each file. Directories in lexicographic order of
        their component tuples (preorder over sorted names), each directory's files (sorted) before its subdirectories.
        constraint = (rel, after): resume inside that directory after that file name, skipping everything before it."""
        now = self.clock()
        if os.path.isfile(root):
            if constraint is None and not self.excluded(root):
                try:
                    st = os.stat(root)  # a root is followed, as os.path.isfile(root) did before turn 16
                except OSError:
                    st = None
                if st is not None and statmod.S_ISREG(st.st_mode):
                    self.note(root, st, now)
                    yield (), os.path.basename(root)
            return
        if not os.path.isdir(root):
            return
        stack = [((), constraint)]
        while stack:
            rel, con = stack.pop()
            dpath = os.path.join(root, *rel) if rel else root
            subdirs = []
            try:
                m = os.stat(dpath).st_mtime_ns
                with os.scandir(dpath) as it:
                    files = self.sort_names(self.file_names(it, subdirs))  # consumes the listing: subdirs is complete
            except OSError:
                self.d["dirs"].pop(dpath, None)
                continue
            subdirs.sort()
            # where the cursor stands relative to this directory
            if con is None:
                own_after, child_con = "", None  # everything here is after the cursor
            elif con[0] == rel:
                own_after, child_con = con[1], None  # the cursor's own directory: files after its name, then all subdirs
            else:
                own_after, child_con = None, con  # an ancestor of the cursor: its files were done this round
            if own_after is not None:
                for page in in_pages(files):
                    page = [(name, os.path.join(dpath, name)) for name in page if not (own_after and name <= own_after)]
                    self.prefetch([path for _name, path in page])
                    for name, path in page:
                        if self.excluded(path):
                            continue
                        try:
                            st = os.lstat(path)
                        except OSError:
                            continue
                        if statmod.S_ISREG(st.st_mode):
                            self.note(path, st, now)
                            yield rel, name
                        now = self.clock()
                    self.release()
                if not own_after:
                    # every file of this directory was noted in this listing: its mtime may stand for them
                    self.d["dirs"][dpath] = m if time_ns(now) - m > DIR_SETTLE_NS else 0
            push = []
            for s in subdirs:
                crel = rel + (s,)
                if child_con is not None:
                    target = child_con[0]
                    depth = len(rel)
                    if s < target[depth]:
                        continue  # a subtree wholly before the cursor
                    push.append((crel, child_con if s == target[depth] else None))
                else:
                    push.append((crel, None))
            stack += reversed(push)

    def file_names(self, it, subdirs):
        """The names of the files of a listing; the subdirectories to walk go into `subdirs`."""
        for e in it:
            if e.is_dir(follow_symlinks=False):
                if e.name not in SKIP_DIRS and not self.excluded(e.path + "/x"):
                    subdirs.append(e.name)
            elif not e.is_symlink():
                yield e.name

    def sort_names(self, names):
        held = getattr(self.d, "sorted_names", None)
        return held(names) if held else iter(sorted(names))

    def finish_round(self, partial=False):
        """Every root covered: forget what the round did not see (deleted or newly excluded paths). partial: a --full
        request cut the round short; nothing is forgotten and no round counts as done."""
        rnd = self.sw["round"]
        if partial:
            self.sw.update(round=rnd + 1, cursor=None, round_files=0)
            self.sw.pop("round_start", None)
            mark = getattr(self.d, "mark_all_seen", None)
            if mark:
                mark(rnd + 1)
            else:
                for e in self.d["index"].values():
                    e[3] = rnd + 1
            return
        forget = getattr(self.d, "forget_unseen", None)
        self.bump("forgotten", forget(rnd) if forget else self.forget_unseen(rnd))
        now = self.clock()
        self.sw.update(last_round_start=self.sw.get("round_start", now), last_round_end=now,
                       last_round_files=self.sw.get("round_files", 0), rounds_done=self.sw.get("rounds_done", 0) + 1,
                       round=rnd + 1, cursor=None)
        self.sw["last_round_seconds"] = round(now - self.sw["last_round_start"], 1)
        self.sw.pop("round_start", None)
        self.sw["round_files"] = 0

    def forget_unseen(self, rnd):
        """On a plain dict; the state's tables do the same in statedb.Data.forget_unseen."""
        idx = self.d["index"]
        gone = [p for p, e in idx.items() if e[3] != rnd]
        for p in gone:
            del idx[p]
            self.d["hot"].pop(p, None)
            self.d["due"].pop(p, None)
            self.d["backlog"].pop(p, None)
        if gone:
            g = set(gone)
            for table in ("files", "dbs"):
                t = self.d.get(table) or {}
                for k in [k for k in t if k.split("|", 1)[-1] in g]:
                    del t[k]
        return len(gone)

    # ------------------------------------------------------------------ what the pass reports
    def report(self, now):
        due = self.d["due"]
        last = self.sw.get("last_round_start")
        return {"sweep_age_seconds": int(now - last) if last else None, "due": len(due), "hot_files": len(self.d["hot"]), "dirs": len(self.d["dirs"]),
                "backlog_files": len(self.d["backlog"]),
                "indexed": len(self.d["index"]), "rounds_done": self.sw.get("rounds_done", 0),
                "last_round_seconds": self.sw.get("last_round_seconds"), "last_round_files": self.sw.get("last_round_files"),
                "round_files_so_far": self.sw.get("round_files", 0) if self.sw.get("cursor") else 0}


def in_pages(it, size=statedb.PAGE):
    page = []
    for x in it:
        page.append(x)
        if len(page) >= size:
            yield page
            page = []
    if page:
        yield page


def time_ns(t):
    return int(t * 1e9)
