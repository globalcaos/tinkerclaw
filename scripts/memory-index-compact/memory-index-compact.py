#!/usr/bin/env python3
"""memory-index-compact.py — shrink the auto-memory index without losing a word.

  python3 -I memory-index-compact.py                     how big it is, how much must leave, the entries by length
  python3 -I memory-index-compact.py move '<words>' ['<words>' …] [--dry-run]
        each <words> must be found in exactly ONE entry line ("- …"). That line leaves MEMORY.md and is appended,
        word for word, to MEMORY-ARCHIVE.md under a dated header.
  python3 -I memory-index-compact.py keep '<words>' ['<words>' …]
        for a line you are about to SHORTEN by hand: its present text is copied to the archive, the index stays.
  options: --index FILE --archive FILE   (tests on copies). Folder: $MEMORY_DIR, default the current folder.

FOR: the warning that the memory index MEMORY.md is too long (Claude Code cuts the loaded index at 24.4 KB).
  Size is counted as characters / 1024 (20,354 characters read "19.9KB"), the same way the warning counts.
FROM: eight compactions in six weeks, each a script written by hand inside a session. One of them crashed
  half-way (before any write) and the clean-up line after it ran anyway.
WHAT WOULD CHANGE IT: the limits (LIMIT_KB, TARGET_KB below), or an index that is no longer one entry a line.
RULES it keeps: it prints the index's time of last change first (a twin session may have just compacted); nothing
  in a block headed FOUNDATION (pinned entries) moves; links in the index after = links before − links of the moved lines; the archive is
  appended (mode a) BEFORE the index is replaced, and the index is replaced in one step; it stops when the index
  changed while it ran.
WHAT IT CANNOT JUDGE: whether an entry is finished. Move finished work and pure references. A line that holds the
  live state of another session stays, unless its note holds the same state: grep the note first (one index line
  named three scheduled jobs its note did not hold, and stayed).
"""
import os, re, sys
from datetime import datetime

HOME = os.path.expanduser(os.environ.get("MEMORY_DIR", "."))
LIMIT_KB, TARGET_KB = 24.4, 17.1


def entries(lines):
    """(line number from 0, text, in the FOUNDATION block) for every entry line."""
    out, foundation = [], False
    for i, l in enumerate(lines):
        if l.startswith("## "):
            foundation = "FOUNDATION" in l
        elif l.startswith("**") and foundation:
            foundation = False
        if l.startswith("- "):
            out.append((i, l, foundation))
    return out


def report(index, text):
    n = len(text); kb = n / 1024
    print("%s: %d characters = %.2f KB as the hook counts (limit %.1f, compact to under %.1f); last changed %s"
          % (index, n, kb, LIMIT_KB, TARGET_KB, datetime.fromtimestamp(os.stat(index).st_mtime).strftime("%F %H:%M:%S")))
    over = n - int(TARGET_KB * 1024)
    print("to leave: %d characters" % over if over > 0 else "under the target by %d characters: nothing to do" % -over)
    ents = entries(text.split("\n"))
    print("%d entries, longest first (F = FOUNDATION, never moved):" % len(ents))
    for i, l, f in sorted(ents, key=lambda e: -len(e[1]))[:24]:
        d = re.search(r"— (\d\d-\d\d)\S*\s*$", l)
        print("  %4d  %s  %-5s  %s" % (len(l), "F" if f else " ", d.group(1) if d else "", l[:104]))


def pick(lines, words):
    hits = [(i, l, f) for i, l, f in entries(lines) if words in l]
    if len(hits) != 1:
        sys.exit("'%s' is in %d entry lines; it must be in exactly one. Use more words." % (words, len(hits)))
    if hits[0][2]:
        sys.exit("'%s' is in the FOUNDATION block: it never moves." % words)
    return hits[0]


def main(a):
    index, archive = os.path.join(HOME, "MEMORY.md"), os.path.join(HOME, "MEMORY-ARCHIVE.md")
    dry = "--dry-run" in a
    a = [x for x in a if x != "--dry-run"]
    for opt in ("--index", "--archive"):
        if opt in a:
            k = a.index(opt)
            if opt == "--index": index = a[k + 1]
            else: archive = a[k + 1]
            del a[k:k + 2]
    m0 = os.stat(index).st_mtime
    text = open(index, encoding="utf-8").read()
    if not a:
        return report(index, text)
    if a[0] not in ("move", "keep") or len(a) < 2:
        sys.exit(__doc__)
    lines = text.split("\n")
    chosen = [pick(lines, w) for w in a[1:]]
    if len({c[0] for c in chosen}) != len(chosen):
        sys.exit("two of the word groups name the same line")
    moved = [c[1] for c in chosen]
    gone = {c[0] for c in chosen} if a[0] == "move" else set()
    out = "\n".join(l for i, l in enumerate(lines) if i not in gone)
    if a[0] == "move":
        assert text.count("](") - out.count("](") == sum(l.count("](") for l in moved), "link count does not add up"
    print("%s %d line(s), %d characters; index %d -> %d characters (%.2f KB)%s"
          % ("move" if gone else "keep a copy of", len(moved), sum(len(l) for l in moved), len(text), len(out), len(out) / 1024,
             "  [dry run: nothing written]" if dry else ""))
    for l in moved:
        print("   " + l[:110])
    if dry:
        return
    if os.stat(index).st_mtime != m0:
        sys.exit("the index changed while this ran: nothing written, run it again")
    head = "Moved from MEMORY.md" if gone else "Kept before a line was shortened in MEMORY.md"
    with open(archive, "a", encoding="utf-8") as f:
        f.write("\n\n## %s %s (each line word for word as it stood)\n%s\n" % (head, datetime.now().strftime("%Y-%m-%d %H:%M"), "\n".join(moved)))
    if gone:
        tmp = index + ".tmp-compact"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(out)
        os.replace(tmp, index)
    print("archive: %s (%d bytes)" % (archive, os.path.getsize(archive)))


if __name__ == "__main__":
    main(sys.argv[1:])
