#!/usr/bin/env python3
"""The marked copy kept before an Apply round: <name>-marques-<tag>-N.pdf beside the PDF.

    marked_copy.py next PDF     # print the next free marked-copy path for PDF (writes nothing)

<tag> names the reviewer. It is read in one place, here: the env var PDF_REVIEW_REVIEWER_TAG, else the first
line of ~/.config/pdf-review/reviewer-tag (outside the repo, so each host keeps its own), else "reviewer".
Readers accept a copy with ANY tag, so files made under an earlier tag are still found and never renamed
(2026-12-26: the owner's name was hardcoded in the rule).
"""
import os
import re
import sys
from pathlib import Path

DEFAULT_TAG = "reviewer"
TAG_RE = r"[A-Za-z0-9_]+"
SUFFIX = re.compile(r"-marques-" + TAG_RE + r"-(\d+)$")  # on a stem


def tag():
    t = os.environ.get("PDF_REVIEW_REVIEWER_TAG", "").strip()
    if re.fullmatch(TAG_RE, t):
        return t
    conf = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "pdf-review" / "reviewer-tag"
    try:
        t = conf.read_text(encoding="utf-8").strip().splitlines()[0].strip()
    except (OSError, IndexError):
        t = ""
    return t if re.fullmatch(TAG_RE, t) else DEFAULT_TAG


def is_marked(stem):
    """True when stem is a marked copy's (it ends in -marques-<any tag>-N)."""
    return bool(SUFFIX.search(stem))


def origin_stem(stem):
    """The stem of the file a marked copy came from (stem itself when it is no marked copy)."""
    return SUFFIX.sub("", stem)


def copies(pdf):
    """Every marked copy of pdf beside it, any tag, as (N, path), sorted by N."""
    pdf = Path(pdf)
    want = re.compile(re.escape(pdf.stem) + r"-marques-" + TAG_RE + r"-(\d+)\.pdf")
    out = []
    for c in pdf.parent.glob(glob_escape(pdf.stem) + "-marques-*.pdf"):
        m = want.fullmatch(c.name)
        if m:
            out.append((int(m.group(1)), c))
    return sorted(out)


def next_copy(pdf):
    """The next free marked-copy path for pdf, under this host's tag; N continues after every tag's copies."""
    pdf = Path(pdf)
    n = max((k for k, _ in copies(pdf)), default=0) + 1
    return pdf.with_name(f"{pdf.stem}-marques-{tag()}-{n}.pdf")


def glob_escape(t):
    return re.sub(r"([*?\[])", r"[\1]", t)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "next":
        sys.exit(__doc__)
    print(next_copy(sys.argv[2]))
