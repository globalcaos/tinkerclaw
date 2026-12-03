#!/usr/bin/env python3
"""Secret detector (Python half). Standard library only.

FOR: the scrubber, the plumber and the push gate of the Secret Keeper. The TypeScript half
     (src/detect.ts) reads the same rules file and must return the same spans.
DERIVED: 2026-11-27, plan sections 4.7 and 4.9. Rules: ../rules/detectors.json (read its "about" first).
CHANGE: add a rule in the JSON, never here. If you change how a match is filtered or resolved, change
        src/detect.ts in the same commit; the corpus test fails when the two drift.

Returns spans: [{"rule": id, "start": n, "end": n}], offsets in Unicode code points. It never returns
or logs the matched text. A span fully inside another span, or equal to one, is dropped (an exact tie
goes to the rule that comes first in the file); partly overlapping spans are both returned, so a
replacer must take their union.

CLI (prints spans only, never text):
    python3 -I detect.py [--rules FILE] [--classes D2,D3] < text
    python3 -I detect.py [--rules FILE] --cases ../rules/corpus/cases.json
"""
import json
import os
import re
import sys
from bisect import bisect_left

DEFAULT_RULES = os.path.normpath(
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "rules", "detectors.json")
)
_TOKEN = re.compile(r"\{\{([A-Za-z]+)\}\}")


def _expand(text, fragments):
    return _TOKEN.sub(lambda m: fragments[m.group(1)], text)


class Detectors:
    def __init__(self, spec):
        fragments = {}
        for name, body in spec.get("fragments", {}).items():
            fragments[name] = _expand(body, fragments)
        self.deny = frozenset(spec.get("deny_values", []))
        self.deny_patterns = tuple(
            (d["id"], re.compile(d["regex"], re.ASCII | (re.IGNORECASE if "i" in d.get("flags", "") else 0)))
            for d in spec.get("deny_patterns", [])
        )
        self.rules = []
        seen = set()
        literals = set()
        for index, r in enumerate(spec["rules"]):
            if r["id"] in seen:
                raise ValueError("duplicate rule id " + r["id"])
            seen.add(r["id"])
            flags = re.ASCII | (re.IGNORECASE if "i" in r.get("flags", "") else 0)
            pre = tuple(r["prefilter"]) if r.get("prefilter") else None
            for lit in pre or ():
                if not lit or lit != lit.lower() or not lit.isascii():
                    raise ValueError("prefilter literal must be lower-case ASCII: rule " + r["id"])
                literals.add(lit)
            self.rules.append(
                {
                    "id": r["id"],
                    "cls": r["class"],
                    "index": index,
                    "re": re.compile(_expand(r["regex"], fragments), flags),
                    "group": r.get("group", 0),
                    "prefilter": frozenset(pre) if pre else None,
                    "multiline": bool(r.get("multiline")),
                    "min_length": r.get("min_length", 1),
                    "require": re.compile(r["require"], re.ASCII) if r.get("require") else None,
                }
            )
        self.literals = tuple(sorted(literals))


def load_detectors(path=None):
    with open(path or DEFAULT_RULES, encoding="utf-8") as f:
        return Detectors(json.load(f))


_default = None


SMALL_TEXT = 1024  # below this, building a line index costs more than it saves


class _SmallText:
    """Short text: test each rule's literals against the lower-cased string, no index."""

    def __init__(self, text):
        self.lowered = text.lower()
        self.usable = len(self.lowered) == len(text)


class _LineIndex:
    """Where each prefilter literal occurs, as line numbers, so a rule runs only on the lines that can match.

    Offsets of the lower-cased text are used as offsets of the text, which holds only while lower() keeps the
    length (it does not for U+0130): then there is no index and every rule runs on the whole text.
    """

    def __init__(self, text, literals):
        lowered = text.lower()
        self.text = text
        self.usable = len(lowered) == len(text)
        if not self.usable:
            return
        self.lowered = lowered
        self.n = len(text)
        self.nl = []
        p = text.find("\n")
        while p != -1:
            self.nl.append(p)
            p = text.find("\n", p + 1)
        self.lines = len(self.nl) + 1
        self.by_literal = {}
        for lit in literals:
            found = []
            p = lowered.find(lit)
            while p != -1:
                i = bisect_left(self.nl, p)
                found.append(i)
                end = self.nl[i] if i < len(self.nl) else self.n
                p = lowered.find(lit, end)  # the rest of this line cannot add a new line number
            self.by_literal[lit] = found

    def candidate_lines(self, literals):
        out = set()
        for lit in literals:
            out.update(self.by_literal[lit])
        return sorted(out)

    def bounds(self, i):
        return (0 if i == 0 else self.nl[i - 1] + 1), (self.nl[i] if i < len(self.nl) else self.n)


def _matches(rule, text, index):
    """Matches of one rule. With an index: nothing when no literal occurs, and only the candidate lines when
    the rule is line-local and the lines are few; otherwise the whole text."""
    if index is None or not index.usable or rule["prefilter"] is None:
        return rule["re"].finditer(text)
    if isinstance(index, _SmallText):
        for lit in rule["prefilter"]:
            if lit in index.lowered:
                return rule["re"].finditer(text)
        return ()
    lines = index.candidate_lines(rule["prefilter"])
    if not lines:
        return ()
    if rule["multiline"] or len(lines) * 4 > index.lines:
        return rule["re"].finditer(text)
    return _in_lines(rule["re"], text, index, lines)


def _in_lines(regex, text, index, lines):
    for i in lines:
        a, b = index.bounds(i)
        yield from regex.finditer(text, a, b)


def detect(text, detectors=None, classes=None, prefilter=True):
    """Spans of every secret-shaped value in text. classes: e.g. {"D2"} to run only those rules.

    prefilter: skip a rule whose literals (rules file, "prefilter") are all absent from the lower-cased text.
    It only saves time; prefilter=False must return the same spans (the tests compare them).
    """
    global _default
    if detectors is None:
        if _default is None:
            _default = load_detectors()
        detectors = _default
    found = []
    index = None
    if prefilter and detectors.literals:
        index = _SmallText(text) if len(text) <= SMALL_TEXT else _LineIndex(text, detectors.literals)
    for rule in detectors.rules:
        if classes is not None and rule["cls"] not in classes:
            continue
        g = rule["group"]
        for m in _matches(rule, text, index):
            start, end = m.span(g)
            if start < 0 or end <= start:
                continue
            value = text[start:end]
            if len(value) < rule["min_length"]:
                continue
            if rule["require"] is not None and not rule["require"].search(value):
                continue
            if value.lower() in detectors.deny:
                continue
            if rule["cls"] == "D3" and detectors.deny_patterns and any(p.search(value) for _, p in detectors.deny_patterns):
                continue  # only look-alikes: a D2 format (a dotted JWT looks like a.b.c) is certain
            if len(set(value)) == 1:
                continue
            found.append((start, -end, rule["index"], rule["id"]))
    found.sort()
    spans = []
    max_end = -1
    for start, neg_end, _index, rule_id in found:
        end = -neg_end
        if end <= max_end:
            continue
        max_end = end
        spans.append({"rule": rule_id, "start": start, "end": end})
    return spans


def _main(argv):
    rules = None
    classes = None
    cases = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--rules":
            rules = argv[i + 1]
            i += 2
        elif a == "--classes":
            classes = set(argv[i + 1].split(","))
            i += 2
        elif a == "--cases":
            cases = argv[i + 1]
            i += 2
        else:
            sys.stderr.write("usage: detect.py [--rules FILE] [--classes D2,D3] [--cases FILE]\n")
            return 2
    det = load_detectors(rules)
    if cases:
        with open(cases, encoding="utf-8") as f:
            data = json.load(f)
        out = {c["id"]: detect(c["text"], det, classes) for c in data["cases"]}
    else:
        out = detect(sys.stdin.read(), det, classes)
    json.dump(out, sys.stdout, ensure_ascii=True, separators=(",", ":"))
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
