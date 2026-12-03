"""A synthetic store tree shaped like the live one (turn 16): 200,000+ empty files in the proportions measured on the
Pi on 2026-11-28 (engram 53 %, forensic-sessions 17 %, claude projects 16 %, sessions 9 %, data 3 %, cc-forensics 1 %,
logs last). Empty files cost an inode and no data page on tmpfs (16 KB pages on this Pi): about 1 KB each.

FOR: test_scale.py (the starvation test) and a by-hand timing run. Standard library only.
Usage: python3 scale_tree.py build DIR | python3 scale_tree.py remove DIR
"""
import os
import shutil
import sys

OLD = 10 * 86400  # every file starts cold: last written ten days ago (live: 7,357 of 219,178 changed in 24 h)

# (root, [(subdir pattern, number of dirs, files per dir, name pattern)]) in walk order; {d} = dir index, {f} = file index
LAYOUT = [
    ("engram", [("artifacts", 1, 66000, "01ART{f:07d}{x}"), ("events/{d:04d}", 360, 100, "{f:05d}.jsonl"),
                ("packs", 1, 3000, "pack-{f:05d}.json"), ("embeddings", 1, 600, "{f:05d}.vec")]),
    ("forensic-sessions", [("{d:05d}", 1750, 20, "{f:03d}.jsonl")]),
    (".claude/projects", [("proj-{d:04d}", 330, 100, "{f:04d}.jsonl")]),
    ("agents/main/sessions", [(".", 1, 19000, "s-{f:06d}.jsonl")]),
    ("data", [("d{d:03d}", 60, 100, "{f:03d}.json")]),
    ("cc-forensics", [(".", 1, 2000, "cc-{f:05d}.jsonl")]),
    ("logs", [(".", 1, 399, "log-{f:04d}.log")]),
]
TARGET = "zz-target.log"  # the last file in walk order (logs is the last root; zz sorts after log-)


def roots(base):
    return [os.path.join(base, r) for r, _ in LAYOUT]


def target(base):
    return os.path.join(base, "logs", TARGET)


def build(base, now=None):
    """-> number of files. Every file is empty and ten days old; the target exists, empty, last in walk order."""
    import time
    t = (now or time.time()) - OLD
    n = 0
    for root, parts in LAYOUT:
        for pattern, ndirs, nfiles, name in parts:
            for d in range(ndirs):
                dpath = os.path.normpath(os.path.join(base, root, pattern.format(d=d)))
                os.makedirs(dpath, exist_ok=True)
                for f in range(nfiles):
                    x = ".meta.json" if (root == "engram" and pattern == "artifacts" and f % 2) else ""
                    p = os.path.join(dpath, name.format(f=f // 2 if x or pattern == "artifacts" else f, x=x))
                    os.close(os.open(p, os.O_WRONLY | os.O_CREAT, 0o600))
                    os.utime(p, (t, t))
                    n += 1
    p = target(base)
    os.close(os.open(p, os.O_WRONLY | os.O_CREAT, 0o600))
    os.utime(p, (t, t))
    for dirpath, _, _ in os.walk(base):
        os.utime(dirpath, (t, t))
    return n + 1


def remove(base):
    shutil.rmtree(base, ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("build", "remove"):
        sys.stderr.write(__doc__)
        sys.exit(2)
    if sys.argv[1] == "build":
        print("files", build(sys.argv[2]))
    else:
        remove(sys.argv[2])
