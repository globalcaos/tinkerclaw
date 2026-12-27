#!/usr/bin/env python3
"""Print the text a reader sees in a poster HTML, one piece per line, for the wording check.

Usage: poster-text.py <poster.html> > text.txt
Then read text.txt aloud, or run your style checker on it.

Styles and SVG drawings are removed, so a label drawn inside an SVG is not in the output: read those in the tiles.
"""
import html
import pathlib
import re
import sys

if len(sys.argv) != 2:
    sys.exit(__doc__)
s = pathlib.Path(sys.argv[1]).read_text()
s = re.sub(r"<style>.*?</style>", "", s, flags=re.S)
s = re.sub(r"<svg.*?</svg>", "", s, flags=re.S)
s = re.sub(r"</(p|h1|h2|h3|div|b|span|section)>", "\n", s)
s = re.sub(r"<br>", " ", s)
s = html.unescape(re.sub(r"<[^>]+>", "", s))
print("\n".join(line.strip() for line in s.split("\n") if line.strip()))
