"""The only way a Secret Keeper script writes a report, a ledger or a message. Standard library only.

FOR: turn 02 rule of the build: a script may print a path, a mode, a size, a count, a 12-hex sha256 prefix, a rule
     id, a span offset and a `-----BEGIN ...-----` line. Nothing else derived from a file's content. Every field
     passes a validator that names what is allowed; a field it does not know is refused, not printed.
DERIVED: 2026-11-27, after an inspection script filtered (digits stripped) instead of whitelisting and so showed
     20 hex letters of a key. A filter shows whatever the filter forgot; a whitelist shows only what it names.
CHANGE: add a field by adding a validator to FIELDS and a test. Never add a validator that accepts free text.

Beyond the whitelist (plan 4.9 rule 5: no fingerprint of a value shorter than 20 characters in zone J):
  - value_digest() returns None for a value under 20 characters, so a short password never gets a hash;
  - every rendered line is run through the detector once more, and a hit stops the program (fail closed).
Structure identifiers (a table, a column, a JSON key path) are printed only when they look like identifiers and the
detector finds nothing in them; otherwise they print as <shaped>. This extends the whitelist by one kind of name.
"""
import functools
import hashlib
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I drops the script folder; add exactly this one
import detect  # noqa: E402

BEGIN_RE = re.compile(r"^-----BEGIN [A-Z ]{1,40}-----$")
IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
RULE_RE = re.compile(r"^d[23]-[a-z0-9-]{1,50}$")
CLASS_RE = re.compile(r"^L[1-4]$")
HEX12_RE = re.compile(r"^[0-9a-f]{12}$")
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
TIME_RE = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$")
VIEWS = {"text", "col", "raw", "wal", "gz", "jsonl", "json"}
MIN_DIGEST_LENGTH = 20  # plan 4.9 rule 5

_detectors = None


class Unsafe(Exception):
    """Something that is not on the whitelist reached the output. The program stops."""


def _det():
    global _detectors
    if _detectors is None:
        _detectors = detect.load_detectors()
    return _detectors


def digest12(data):
    if isinstance(data, str):
        data = data.encode("utf-8", "replace")
    return hashlib.sha256(data).hexdigest()[:12]


def value_digest(value):
    """12-hex sha256 prefix of a found value, or None when the value is under 20 characters."""
    return digest12(value) if len(value) >= MIN_DIGEST_LENGTH else None


def _clean(text):
    return not detect.detect(text, _det())


@functools.lru_cache(maxsize=8192)
def ident(name):
    name = str(name)
    if IDENT_RE.match(name) and not re.search(r"[A-Za-z0-9]{24,}", name) and _clean(name):
        return name
    return "<shaped>"


def key_path(parts):
    """A JSON key path with array indices already removed: identifiers joined by dots."""
    return ".".join(ident(p) for p in parts) or "-"


def safe_path(path):
    path = str(path).replace(os.path.expanduser("~"), "~", 1)
    cleaned = "".join(ch if (32 < ord(ch) < 127 or ch == " ") else "?" for ch in path)
    out = []
    for part in cleaned.split("/"):
        plain = UUID_RE.sub("uuid", part)  # a session file name is a UUID: long, but not a secret
        out.append("<shaped>" if (re.search(r"[A-Za-z0-9+=_-]{32,}", plain) or not _clean(part)) else part)
    return "/".join(out)[:400]


def begin_line(first_line):
    """The first line of a key file when it is a PEM header, else a fixed word."""
    first_line = first_line.strip()
    return first_line if BEGIN_RE.match(first_line) else "non-PEM"


def mode_str(mode):
    return "%03o" % (int(mode) & 0o777)


def _int(v):
    if isinstance(v, bool) or not isinstance(v, int) or v < 0:
        raise Unsafe("expected a non-negative integer")
    return str(v)


def _rule(v):
    if not RULE_RE.match(str(v)):
        raise Unsafe("not a rule id")
    return str(v)


def _class(v):
    if not CLASS_RE.match(str(v)):
        raise Unsafe("not a class")
    return str(v)


def _hex12(v):
    if v is None or v == "-":
        return "-"
    if not HEX12_RE.match(str(v)):
        raise Unsafe("not a 12-hex digest")
    return str(v)


def _time(v):
    if not TIME_RE.match(str(v)):
        raise Unsafe("not a timestamp")
    return str(v)


def _view(v):
    if v not in VIEWS:
        raise Unsafe("not a view")
    return v


def _ident(v):
    return ident(v)


def _writer(v):
    return "-" if v == "-" else ident(v)


def _location(v):
    v = str(v)
    if len(v) > 600 or not re.match(r"^[ -~]+$", v) or not _clean(v):
        raise Unsafe("location is not printable ASCII or holds a secret shape")
    return v


def _mode(v):
    if not re.match(r"^[0-7]{3}$", str(v)):
        raise Unsafe("not a mode")
    return str(v)


def _begin(v):
    return begin_line(str(v))


FIELDS = {
    "time": _time, "store": _ident, "location": _location, "detector": _rule, "class": _class, "writer": _writer,
    "digest": _hex12, "view": _view, "path": lambda v: safe_path(v), "mode": _mode, "size": _int, "count": _int,
    "start": _int, "end": _int, "staged": _int, "unstaged": _int, "kept": _int, "line": _int, "rule": _rule, "begin": _begin, "handle": lambda v: "-" if v in (None, "-") else (str(v) if re.match(r"^[a-z2-7]{8}$", str(v)) else _hex12(v)),
    "ticket": _ident, "expires": lambda v: str(v) if re.match(r"^\d{4}-\d\d-\d\d$", str(v)) else _ident(v),
    "kind": _ident, "status": _ident, "name": _ident,
    "seconds": _int,  # turn 16: ages and lags (sweep, hot lag, canary age)
}


def render(**fields):
    """A tab-separated line of validated fields, in the order given."""
    out = []
    for name, value in fields.items():
        if name not in FIELDS:
            raise Unsafe("field not on the whitelist: " + name)
        out.append(FIELDS[name](value))
    line = "\t".join(out)
    if not _clean(line):
        raise Unsafe("a rendered line holds a secret shape")
    return line


def render_pairs(**fields):
    """name=value pairs on one line, for messages."""
    out = []
    for name, value in fields.items():
        if name not in FIELDS:
            raise Unsafe("field not on the whitelist: " + name)
        out.append("%s=%s" % (name, FIELDS[name](value)))
    line = " ".join(out)
    if not _clean(line):
        raise Unsafe("a rendered line holds a secret shape")
    return line


class Out:
    """A file or stream that accepts only rendered lines and whitelisted counters."""

    def __init__(self, stream):
        self.stream = stream

    def row(self, **fields):
        self.stream.write(render(**fields) + "\n")

    def msg(self, label, **fields):
        if not IDENT_RE.match(label):
            raise Unsafe("a message label must be an identifier")
        self.stream.write(label + (" " + render_pairs(**fields) if fields else "") + "\n")

    def counters(self, title, mapping):
        """A table of identifier -> integer."""
        if not IDENT_RE.match(title):
            raise Unsafe("a title must be an identifier")
        self.stream.write("## %s\n" % title)
        for k in sorted(mapping):
            self.stream.write("%s\t%s\n" % (ident(k), _int(int(mapping[k]))))
        self.stream.write("\n")
