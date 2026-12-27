#!/usr/bin/env python3
"""Apply pressed again while a round runs (2026-11-22). No server process, no browser.

    .venv/bin/python test/apply-pile.py   (from a /tmp worktree: it writes state/applying/pile-test.pdf.flag)

a. The flag counts the rounds: each press adds its time (server.py add_press), a failed wake takes its own back
   (drop_press), a clean rebuild takes the oldest off (md2pdf.py release_flag), the flag goes with the last;
   pending_applies is the count the viewer's Apply button shows.
b. Two presses, and the first round's rebuild lands before the second round's copy is made: the mark made after
   the first press is carried onto that rebuild (it goes with the second round), not set aside. With the second
   press time alone in the flag, the first round's copy was not found and that mark left the page.
c. The second round's rebuild applies that mark, and the flag goes.
d. One round answers several presses (each sends every note): a rebuild with no mark left clears them all.
"""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

try:
    import pymupdf as fitz
except ImportError:
    import fitz

ROOT = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


carry = load("carry", "pdf-carry-marks.py")
server = load("pdf_review_server", "server.py")
md2pdf = load("md2pdf_mod", "md2pdf.py")
fails = 0


def check(ok, what):
    global fails
    print(("PASS" if ok else "FAIL"), what)
    fails += not ok


def page_pdf(path, lines):
    d = fitz.open()
    p = d.new_page()
    for i, t in enumerate(lines):
        p.insert_text((72, 72 + 20 * i), t, fontsize=12)
    d.save(path)


def notes(path):
    with fitz.open(path) as d:
        return sorted((a.info.get("content") or "") for p in d for a in p.annots() or [] if a.type[1] not in carry.SKIP_KINDS)


def hl(path, word, note):
    d = fitz.open(path)
    p = d[0]  # the page is held: an annotation of a page object already gone cannot take its note
    a = p.add_highlight_annot(p.search_for(word)[0])
    a.set_info(content=note)
    a.update()
    d.saveIncr()
    d.close()


def stamp(t):
    return time.strftime("%F %T", time.localtime(t))


with tempfile.TemporaryDirectory(prefix="apply-pile-") as tmp:
    folder = Path(tmp) / "book"
    folder.mkdir()
    pdf, md = folder / "pile-test.pdf", folder / "pile-test.md"
    flag = server.APPLYING / "pile-test.pdf.flag"
    check(md2pdf.applying_flag(pdf) == flag, f"the server and md2pdf.py name the same flag: {flag}")
    flag.unlink(missing_ok=True)
    try:
        # ---- a ------------------------------------------------------------------------------------------------
        page_pdf(pdf, ["one"])
        check(server.pending_applies(pdf) == 0, "a. no flag: nothing pending")
        n1 = server.add_press(pdf)
        n2 = server.add_press(pdf)
        lines = flag.read_text().split()
        check((n1, n2, server.pending_applies(pdf)) == (1, 2, 2), f"a. two presses: two pending ({n1}, {n2})")
        server.drop_press(pdf)
        check(server.pending_applies(pdf) == 1 and flag.read_text().splitlines()[0] == " ".join(lines[:2]),
              f"a. a failed wake takes its own press back, the first stays: {flag.read_text()!r}")
        server.add_press(pdf)
        hl(pdf, "one", "a mark still waiting for the next round")  # a mark carried: the later round has work left
        md2pdf.release_flag(pdf)
        check(server.pending_applies(pdf) == 1, f"a. a clean rebuild takes one round off: {flag.read_text()!r}")
        md2pdf.release_flag(pdf)
        check(not flag.exists() and server.pending_applies(pdf) == 0, "a. the last rebuild takes the flag away")
        flag.parent.mkdir(parents=True, exist_ok=True)
        flag.write_text(stamp(time.time() - 40 * 60) + "\n")
        os.utime(flag)  # an old press kept alive by a renewal: it does not count once it is older than the TTL
        check(server.add_press(pdf) == 1, f"a. a press older than 30 min drops out: {flag.read_text()!r}")
        flag.unlink()

        # ---- b ------------------------------------------------------------------------------------------------
        lines = ["Alpha opens the page", "Bravo comes second", "Charlie is third"]
        clean1 = folder / "clean1.pdf"
        page_pdf(clean1, ["Alpha opens the page, as the first round asked", "Bravo comes second", "Charlie is third"])
        build = folder / "build-pile.sh"
        build.write_text(f"#!/bin/bash\n# builds pile-test.pdf\ncp \"$CLEAN\" \"$MD2PDF_OUT\"\n")
        md.write_text("# pile\n\nAlpha opens the page\n")
        page_pdf(pdf, lines)
        hl(pdf, "Alpha", "taken by the first round")
        now = time.time()
        flag.write_text(stamp(now - 30) + "\n")  # the first press, before its copy
        shutil.copy(pdf, folder / "pile-test-marques-reviewer-1.pdf")  # the first round's copy
        hl(pdf, "Charlie", "made after the first press")
        # the second press, after that copy by more than the 5 s margin (written ahead, so the test does not sleep)
        flag.write_text(stamp(now - 30) + "\n" + stamp(now + 60) + "\n")
        os.utime(flag, (now + 60, now + 60))  # the second press wrote the flag: its mtime is that press too
        check(carry.round_copy(pdf) == folder / "pile-test-marques-reviewer-1.pdf", "b. the first round still finds its copy")
        alone = folder / "alone.flag.txt"
        alone.write_text(stamp(now + 60))
        saved = flag.read_text()
        flag.write_text(alone.read_text())
        os.utime(flag, (now + 60, now + 60))
        check(carry.round_copy(pdf) is None, "b. control: with the second press time alone the copy is not found")
        flag.write_text(saved)
        os.utime(flag, (now + 60, now + 60))
        env = {k: v for k, v in os.environ.items() if k != "TC_SESSION_KEY"} | {"CLEAN": str(clean1)}
        r = subprocess.run([sys.executable, str(ROOT / "md2pdf.py"), str(md), str(pdf)], capture_output=True, text=True, env=env, cwd=tmp)
        check(r.returncode == 0, f"b. the first round's rebuild ran ({r.stderr.strip()[-200:]})")
        check(notes(pdf) == ["made after the first press"], f"b. the applied mark is gone, the newer one is carried: {notes(pdf)}")
        check(server.pending_applies(pdf) == 1 and flag.read_text().strip() == stamp(now + 60),
              f"b. the second round is still pending: {flag.read_text()!r}")

        # ---- c ------------------------------------------------------------------------------------------------
        shutil.copy(pdf, folder / "pile-test-marques-reviewer-2.pdf")  # the second round's copy (its prep ran now)
        os.utime(flag, (now + 60, now + 60))
        page_pdf(clean1, ["Alpha opens the page, as the first round asked", "Bravo comes second", "Charlie is third, as asked"])
        r = subprocess.run([sys.executable, str(ROOT / "md2pdf.py"), str(md), str(pdf)], capture_output=True, text=True, env=env, cwd=tmp)
        check(r.returncode == 0, f"c. the second round's rebuild ran ({r.stderr.strip()[-200:]})")
        check(notes(pdf) == [], f"c. its mark is applied and gone: {notes(pdf)}")
        check(not flag.exists() and server.pending_applies(pdf) == 0, "c. nothing pending, the flag is gone")

        # ---- d (2026-12-23, ch01: five presses left after every note was in) ------------------------------------
        # Each press sends every note in the PDF, so one round answers them all; its rebuild leaves no mark of his.
        page_pdf(pdf, ["one"])
        for _ in range(3):
            server.add_press(pdf)
        check(server.pending_applies(pdf) == 3, "d. three presses pending")
        md2pdf.release_flag(pdf)
        check(not flag.exists() and server.pending_applies(pdf) == 0,
              "d. a rebuild with no mark left answers every press: the flag is gone")
        for _ in range(3):
            server.add_press(pdf)
        hl(pdf, "one", "made after the round's copy")
        md2pdf.release_flag(pdf)
        check(server.pending_applies(pdf) == 2, "d. control: a mark carried keeps the later presses (oldest off)")
    finally:
        flag.unlink(missing_ok=True)

print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
