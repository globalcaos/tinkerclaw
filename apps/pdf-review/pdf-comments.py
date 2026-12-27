#!/usr/bin/env python3
"""List the review comments inside a PDF: page, kind, the text it marks, the note.

Reads standard PDF annotations, which is what pdf.js writes when you save
(highlight, free text, ink, sticky note, comment). Usage:

    pdf-comments.py paper.pdf          # markdown, one line per comment
    pdf-comments.py paper.pdf --json
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import marked_copy  # noqa: E402  the -marques-<tag>-N rule

try:  # PyMuPDF; the Pi's system Python has none, the reader's .venv does (2026-10-21)
    import pymupdf as fitz
except ImportError:
    try:
        import fitz
    except ImportError:
        import os
        _venv = Path(__file__).resolve().parent / ".venv"
        if (_venv / "bin" / "python").is_file() and Path(sys.prefix).resolve() != _venv.resolve():
            os.execv(str(_venv / "bin" / "python"), [str(_venv / "bin" / "python"), __file__, *sys.argv[1:]])
        raise


def marked_text(page, annot):
    """Text under a highlight/underline/strike-out, joined across its quads."""
    verts = annot.vertices or []
    parts = []
    for i in range(0, len(verts) - 3, 4):
        quad = fitz.Quad(verts[i:i + 4])
        text = page.get_textbox(quad.rect).strip()
        if text:
            parts.append(text)
    return " ".join(" ".join(parts).split())


def on_image(page, rect):
    """The picture a marking covers (over half the marking's area), as 'W x H pt', or None."""
    rect = fitz.Rect(rect)
    if rect.is_empty:
        return None
    for info in page.get_image_info():
        box = fitz.Rect(info["bbox"]) & rect
        if not box.is_empty and box.get_area() > 0.5 * rect.get_area():
            ib = fitz.Rect(info["bbox"])
            return f"{ib.width:.0f} x {ib.height:.0f} pt"
    return None


def comments(path):
    out = []
    with fitz.open(path) as doc:
        for page in doc:
            for annot in page.annots() or []:
                kind = annot.type[1]
                if kind in ("Popup", "Link", "Widget"):
                    continue
                note = (annot.info.get("content") or "").strip()
                quote = ""
                if kind in ("Highlight", "Underline", "StrikeOut", "Squiggly"):
                    quote = marked_text(page, annot)
                elif kind in ("Ink", "Square", "Circle", "Line", "Polygon", "PolyLine"):
                    quote = " ".join(page.get_textbox(annot.rect).split())
                img = on_image(page, annot.rect) if kind == "Highlight" else None
                if img:
                    quote = f"[image on page {page.number + 1}, {img}]"
                out.append({
                    "page": page.number + 1,
                    "kind": kind,
                    "quote": quote,
                    "note": note,
                    "author": annot.info.get("title") or "",
                    "rect": [round(v, 1) for v in annot.rect],
                })
    return out


def open_edit(pdf):
    """The Edit paragraph box left open on this PDF (or on the file a -marques-<tag>-N copy came from), if any."""
    try:
        drafts = json.loads((Path(__file__).resolve().parent / "state" / "edit-drafts.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    p = Path(pdf).resolve()
    origin = p.with_name(marked_copy.origin_stem(p.stem) + ".pdf")
    return drafts.get(str(p)) or drafts.get(str(origin))


def print_open_edit(pdf):
    d = open_edit(pdf)
    if not d or d.get("text") == d.get("old"):
        return
    import time
    when = time.strftime("%H:%M", time.localtime((d.get("at") or 0) / 1000))
    print(f"\nUNSAVED PARAGRAPH EDIT (box left open at {when}; it reopens in his viewer, do not apply it for him unless he asks):")
    print(f"  was: {d.get('old')}")
    print(f"  now: {d.get('text')}")


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    found = comments(sys.argv[1])
    if "--json" in sys.argv:
        print(json.dumps(found, ensure_ascii=False, indent=2))
        return
    # A highlight with no note is one he could not delete: ignore it, never ask about it (2026-11-14 21:00:
    # "do not think anything of them from here on, just ignore them"). Ink marks with no text are still listed.
    bare = [c for c in found if c["kind"] in ("Highlight", "Underline", "StrikeOut", "Squiggly") and not c["note"]]
    found = [c for c in found if c not in bare]
    ignored = f"({len(bare)} highlight(s) with no note ignored: marks he could not delete.)" if bare else ""
    if not found:
        print("No comments in this PDF.")
        if ignored:
            print(ignored)
        print_open_edit(sys.argv[1])
        return
    for c in found:
        line = f"- p.{c['page']} · {c['kind']}"
        if c["quote"]:
            line += f' · "{c["quote"]}"'
        if c["note"]:
            line += f" → {c['note']}"
        print(line)
    if ignored:
        print(ignored)
    print_open_edit(sys.argv[1])


if __name__ == "__main__":
    main()
