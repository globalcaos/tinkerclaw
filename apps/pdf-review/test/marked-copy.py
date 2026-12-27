#!/usr/bin/env python3
"""marked_copy.py: the reviewer tag (env, then config file, then "reviewer"), readers that accept any tag, the
next free number counted across tags. A throwaway folder; never a real book.   python3 test/marked-copy.py"""
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import marked_copy as M  # noqa: E402

bad = 0


def check(ok, what):
    global bad
    print(("ok   " if ok else "FAIL ") + what)
    bad += not ok


with tempfile.TemporaryDirectory() as d:
    d = Path(d)
    os.environ.pop("PDF_REVIEW_REVIEWER_TAG", None)
    os.environ["XDG_CONFIG_HOME"] = str(d / "conf")
    check(M.tag() == "reviewer", "a. no env, no config: the neutral default")
    (d / "conf" / "pdf-review").mkdir(parents=True)
    (d / "conf" / "pdf-review" / "reviewer-tag").write_text("anna\n")
    check(M.tag() == "anna", "b. the config file sets the tag")
    os.environ["PDF_REVIEW_REVIEWER_TAG"] = "bo"
    check(M.tag() == "bo", "c. the env var wins over the file")
    os.environ["PDF_REVIEW_REVIEWER_TAG"] = "../x"
    check(M.tag() == "anna", "d. a tag that is no plain word is ignored")
    del os.environ["PDF_REVIEW_REVIEWER_TAG"]
    pdf = d / "ch[1].pdf"
    for n in ("ch[1].pdf", "ch[1]-marques-zed-2.pdf", "ch[1]-marques-anna-7.pdf", "ch[1]-x-marques-anna-9.pdf"):
        (d / n).write_bytes(b"")
    check([n for n, _ in M.copies(pdf)] == [2, 7], "e. copies of any tag, this stem only, by number")
    check(M.next_copy(pdf).name == "ch[1]-marques-anna-8.pdf", "f. the next copy continues after every tag")
    check(M.is_marked("ch1-marques-zed-12") and not M.is_marked("ch1-marques") and not M.is_marked("ch1"), "g. is_marked")
    check(M.origin_stem("ch1-marques-zed-12") == "ch1", "h. origin_stem")
sys.exit(1 if bad else 0)
