#!/usr/bin/env bash
# deck-apply-prep.sh DECK.html COMMENTS.json [JOB] — print context for a longjob wake, without running the deck.
set -eu
exec python3 -I - "$@" <<'PY'
from __future__ import annotations
import json
import sys
from collections import Counter
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path


def clean(chunks):
    return " ".join("".join(chunks).split())


@dataclass
class Slide:
    start: int
    end: int | None = None
    label: str = ""
    heading: str = ""

    def hint(self, chunks):
        text = clean(chunks[self.start:self.end])
        return self.heading or self.label or text[:100] or "(untitled)", text


class Slides(HTMLParser):
    """Match deck-shim.js detect() using source markup only. Never run a deck's JS."""
    blocks = {"p", "div", "br", "li", "tr", "td", "th", "article", "section", "header", "footer"}
    headings = {"h1", "h2", "h3", "h4", "h5", "h6"}
    omit = {"script", "style", "template", "noscript"}

    def __init__(self):
        super().__init__()
        self.body = Slide(0)
        self.friday, self.outer, self.open = [], [], []
        self.active = self.skip = 0
        self.depth = Counter()
        self.text, self.title = [], []
        self.heading = None
        self.in_title = self.in_head = False

    def handle_starttag(self, tag, attrs):
        if tag in self.omit:
            self.skip += 1
        if self.skip:
            return
        if tag == "head":
            self.in_head = True
        if tag == "title":
            self.in_title = True
        if tag == "body":
            self.in_head = False
        if self.in_head:
            return
        # Keep ranges into one text buffer. A nested candidate can be a Friday
        # slide even when its parent is the outer section in a scrolling deck.
        self.depth[tag] += 1
        attrs = dict(attrs)
        classes = set((attrs.get("class") or "").split())
        if tag == "section" or "slide" in classes:
            slide = Slide(len(self.text), label=attrs.get("data-title") or attrs.get("aria-label") or "")
            if not self.open:
                self.outer.append(slide)
            if tag == "section" and classes.intersection({"s", "slide"}):
                self.friday.append(slide)
                self.active += "on" in classes
            self.open.append((tag, self.depth[tag], slide))
        if tag in self.headings:
            self.heading = len(self.text)
        if tag in self.blocks or tag in self.headings:
            self.text.append(" ")

    def handle_data(self, data):
        if self.skip:
            return
        if self.in_title:
            self.title.append(data)
        elif not self.in_head:
            self.text.append(data)

    def handle_endtag(self, tag):
        if tag in self.omit:
            self.skip = max(0, self.skip - 1)
        if self.skip:
            return
        if tag == "head":
            self.in_head = False
        if tag == "title":
            self.in_title = False
        if tag in self.headings and self.heading is not None:
            heading = clean(self.text[self.heading:])
            self.body.heading = self.body.heading or heading
            for _, _, slide in self.open:
                slide.heading = slide.heading or heading
            self.heading = None
        if tag in self.blocks or tag in self.headings:
            self.text.append(" ")
        if self.open and self.open[-1][:2] == (tag, self.depth[tag]):
            _, _, slide = self.open.pop()
            slide.end = len(self.text)
        self.depth[tag] -= 1

    def read(self, deck):
        self.feed(deck.read_text(encoding="utf-8-sig", errors="replace"))
        self.close()
        self.body.label = clean(self.title)
        if self.active == 1:
            slides = self.friday
        elif len(self.outer) > 1:
            slides = self.outer
        else:
            slides = [self.body]
        return [s.hint(self.text) for s in slides]


deck, sidecar = map(Path, sys.argv[1:3])
try:
    state = json.loads(sidecar.read_text(encoding="utf-8"))
except FileNotFoundError:
    state = {"rev": 0, "comments": []}
comments = state["comments"]
if len(sys.argv) > 3:
    press = next((p for p in state.get("pending", []) if p["job"] == sys.argv[3]), None)
    if press is None:
        sys.exit("Apply round is no longer pending")
    ids = set(press["ids"])
    comments = [c for c in comments if c["id"] in ids]
slides = Slides().read(deck)
print(f"Deck {deck.name} — revision {state['rev']} — {len(comments)} comments")
for c in comments:
    i = c["index"]
    title, text = slides[i] if 0 <= i < len(slides) else ("(slide not found)", "")
    print()
    if c["quote"]:
        print(f"Selection: {c['before']}«{c['quote']}»{c['after']}")
    print(f"Note ({c['id']}):", c["note"])
    print(f"Slide {i + 1} — {title}")
    print("Slide text (hint):", text)
PY
