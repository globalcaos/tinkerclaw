#!/usr/bin/env python3
"""Summary of a report-only scan run (scan.py) and a shape-only estimate of how many L4 findings are false alarms.
Standard library only. Prints and writes only what safeout allows: counts, store names, rule ids, paths, identifiers.

FOR: the evidence for the decisions the plan leaves to the architect: where the secrets are (by store, class, rule, database),
     what the run cost (bytes and seconds per store), and how many D3 ("looks like a password") findings are noise.
DERIVED: 2026-11-27, turn 04 (first real report-only run). Input: the folder given to scan.py --out.
CHANGE: the shape vocabulary and the verdict rules are in verdict(); they are a heuristic, written down so they can be
     argued with. They never use the value itself, only its length bucket, character class and entropy bucket.

Usage: report_run.py OUTDIR [--sample 50] [--seed 20261127]

The sample: a seeded random draw of L4 ledger rows. Each row is located again in its store (a JSONL record at its byte
offset, a database cell by table, column and rowid, a text or raw window around its byte), the finding is detected again
in memory, and only features of its shape are kept. Rows that cannot be located (a gzip member, a file that changed or
disappeared) are counted as 'unlocated', not guessed.
"""
import argparse
import collections
import glob
import json
import math
import os
import random
import re
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import detect  # noqa: E402
import safeout  # noqa: E402
import scan  # noqa: E402

WINDOW = 400


def read_ledgers(out_dir):
    rows = []
    for f in sorted(glob.glob(os.path.join(out_dir, "ledger-*.tsv"))):
        with open(f, encoding="utf-8") as fh:
            for line in fh:
                parts = line.rstrip("\n").split("\t")
                if len(parts) == 8:
                    rows.append(dict(zip(("time", "store", "location", "rule", "cls", "writer", "digest", "view"), parts)))
    return rows


def sum_reports(out_dir):
    total = collections.defaultdict(lambda: collections.Counter())
    for f in sorted(glob.glob(os.path.join(out_dir, "report-*.json"))):
        r = json.load(open(f))
        for k, v in r.items():
            if isinstance(v, dict):
                for a, b in v.items():
                    total[k][a] += b
    return total


def file_of(location):
    return re.split(r"[@#]", location, maxsplit=1)[0]


# ---------------------------------------------------------------------------- locate a finding and take its shape
def shannon(s):
    if not s:
        return 0.0
    c = collections.Counter(s)
    return -sum(n / len(s) * math.log2(n / len(s)) for n in c.values())


def len_bucket(n):
    return "len_lt8" if n < 8 else "len_8_11" if n < 12 else "len_12_15" if n < 16 else "len_16_23" if n < 24 else "len_24_39" if n < 40 else "len_40_plus"


def value_class(v):
    if re.fullmatch(r"[0-9a-fA-F]{8,}", v):
        return "hex"
    if re.fullmatch(r"[0-9]+", v):
        return "digits"
    if re.fullmatch(r"[A-Za-z]+", v):
        return "letters_only"
    if re.search(r"://|^[\w.-]+/[\w./-]+$|^~?/", v):
        return "path_or_url"
    if re.fullmatch(r"[A-Za-z]+(?:[-_.][A-Za-z]+)+", v):
        return "words_with_separators"
    if re.fullmatch(r"[a-z]+(?:[A-Z][a-z]+)+", v):
        return "camel_case_identifier"
    if re.fullmatch(r"[A-Za-z0-9+/_=-]+", v) and re.search(r"[A-Za-z]", v) and re.search(r"[0-9]", v):
        return "alnum_mixed"
    if re.search(r"[^A-Za-z0-9]", v):
        return "has_symbols"
    return "other"


def entropy_bucket(v):
    e = shannon(v)
    return "entropy_low" if e < 2.5 else "entropy_mid" if e < 3.4 else "entropy_high"


def context_kind(text, start, end):
    before = text[max(0, start - 80):start]
    after = text[end:end + 40]
    line_before = before.split("\n")[-1]
    if re.search(r"(?:curl|wget|ssh|scp|git|docker|export|sudo|-H|--[a-z-]+|\$\()\s", line_before + " "):
        return "ctx_shell_command"
    if re.search(r"(?:def |function |=>|import |const |let |var |return |\bif\b|\(\)|\{|\};?)", line_before + after):
        return "ctx_code"
    if re.search(r"[A-Za-z]{3,}\s+[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}", line_before):
        return "ctx_prose"
    if re.search(r"[=:]\s*[\"'`]?$", line_before):
        return "ctx_assignment"
    return "ctx_other"


def verdict(rule, vclass, ent, ln, ctx):
    """likely_real / likely_false_alarm / uncertain, from the shape only."""
    if vclass in ("letters_only", "words_with_separators", "camel_case_identifier", "path_or_url", "digits") or ent == "entropy_low":
        return "likely_false_alarm"
    if ln == "len_lt8":
        return "uncertain"
    if vclass in ("hex", "alnum_mixed") and ent == "entropy_high" and ln in ("len_16_23", "len_24_39", "len_40_plus"):
        return "likely_real"
    if vclass in ("alnum_mixed", "has_symbols") and ent in ("entropy_mid", "entropy_high") and ln != "len_lt8" and ctx in ("ctx_assignment", "ctx_shell_command"):
        return "likely_real"
    return "uncertain"


def locate(row, det):
    """-> (text, start, end, key_path) of the finding, or None. The text stays in memory."""
    loc = row["location"]
    view = row["view"]
    path = file_of(loc).replace("~", os.path.expanduser("~"), 1)
    if "<shaped>" in path or not os.path.exists(path):
        return None
    rule = row["rule"]
    try:
        if view in ("jsonl",):
            m = re.match(r"^(.*)@(\d+)#(.*)$", loc)
            off, kp = int(m.group(2)), m.group(3)
            with open(path, "rb") as f:
                f.seek(off)
                rec = json.loads(f.readline())
            for parts, s in scan.leaves(rec):
                if safeout.key_path(parts) == kp:
                    for sp in detect.detect(s, det):
                        if sp["rule"] == rule:
                            return s, sp["start"], sp["end"], kp
            return None
        if view in ("text", "raw", "wal"):
            m = re.match(r"^(.*)@(\d+)$", loc)
            off = int(m.group(2))
            with open(path, "rb") as f:
                f.seek(max(0, off - WINDOW))
                data = f.read(2 * WINDOW + 200)
            text = data.decode("latin-1" if view != "text" else "utf-8", "replace")
            for sp in detect.detect(text, det):
                if sp["rule"] == rule:
                    return text, sp["start"], sp["end"], "-"
            return None
        if view == "col":
            m = re.match(r"^(.*)#([A-Za-z0-9_.-]+)\.([A-Za-z0-9_.-]+)@(\d+)$", loc)
            table, col, rowid = m.group(2), m.group(3), int(m.group(4))
            uri = "file:%s?mode=ro" % path
            if os.path.exists(path + "-wal") and not os.path.exists(path + "-shm"):
                uri = "file:%s?immutable=1" % path
            con = sqlite3.connect(uri, uri=True, timeout=5)
            try:
                v = con.execute("SELECT %s FROM %s WHERE rowid = ?" % (scan.q(col), scan.q(table)), (rowid,)).fetchone()
            finally:
                con.close()
            if not v or v[0] is None:
                return None
            s = v[0].decode("utf-8", "replace") if isinstance(v[0], bytes) else str(v[0])
            for sp in detect.detect(s, det):
                if sp["rule"] == rule:
                    return s, sp["start"], sp["end"], "%s.%s" % (table, col)
    except Exception:  # noqa: BLE001 - an unlocatable row is counted, not fatal
        return None
    return None


def sample_shapes(rows, n, seed, det):
    l4 = [r for r in rows if r["cls"] == "L4"]
    rng = random.Random(seed)
    picked = rng.sample(l4, min(n, len(l4)))
    out = []
    for r in picked:
        found = locate(r, det)
        if not found:
            out.append((r, None))
            continue
        text, s, e, kp = found
        v = text[s:e]
        vc, eb, lb, cx = value_class(v), entropy_bucket(v), len_bucket(len(v)), context_kind(text, s, e)
        out.append((r, {"value_class": vc, "entropy": eb, "length": lb, "context": cx, "key_path": kp, "verdict": verdict(r["rule"], vc, eb, lb, cx)}))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("out_dir")
    ap.add_argument("--sample", type=int, default=50)
    ap.add_argument("--seed", type=int, default=20261127)
    a = ap.parse_args(argv)
    rows = read_ledgers(a.out_dir)
    sums = sum_reports(a.out_dir)
    path = os.path.join(a.out_dir, "SUMMARY.md")
    with open(path, "w", encoding="utf-8") as f:
        out = safeout.Out(f)
        out.counters("findings_total", {"all": len(rows)})
        by = collections.Counter(r["store"] + "|" + r["cls"] for r in rows)
        out.counters("findings_by_store_and_class", {k.replace("|", "_"): v for k, v in by.items()})
        out.counters("findings_by_rule", collections.Counter(r["rule"] for r in rows))
        out.counters("findings_by_view", collections.Counter(r["view"] for r in rows))
        out.counters("findings_by_class", collections.Counter(r["cls"] for r in rows))
        digests = collections.defaultdict(set)
        for r in rows:
            if r["digest"] != "-":
                digests[r["rule"]].add(r["digest"])
        out.counters("distinct_values_20_or_more_characters_by_rule", {k: len(v) for k, v in digests.items()})
        for key in ("store_files", "store_bytes_read", "store_text_chars", "store_seconds"):
            if key in sums:
                out.counters(key, sums[key])
        if "summary" in sums:
            out.counters("run_summary", sums["summary"])
        f.write("## top_files_by_findings\n")
        top = collections.Counter(file_of(r["location"]) for r in rows).most_common(15)
        for p, n in top:
            f.write("%s\t%d\n" % (safeout.safe_path(p.replace("~", os.path.expanduser("~"), 1)), n))
        f.write("\n## findings_per_database_file (path, view, count)\n")
        dbs = collections.Counter((file_of(r["location"]), r["view"]) for r in rows if r["store"] in ("databases", "engram") or r["view"] in ("col", "raw", "wal"))
        for (p, v), n in sorted(dbs.items(), key=lambda kv: -kv[1])[:40]:
            f.write("%s\t%s\t%d\n" % (safeout.safe_path(p.replace("~", os.path.expanduser("~"), 1)), v, n))
        f.write("\n")
        det = detect.load_detectors()
        sample = sample_shapes(rows, a.sample, a.seed, det)
        located = [(r, s) for r, s in sample if s]
        out.counters("l4_sample", {"drawn": len(sample), "located": len(located), "unlocated": len(sample) - len(located)})
        v = collections.Counter(s["verdict"] for _, s in located)
        out.counters("l4_sample_verdict", v)
        per_rule = collections.Counter((r["rule"] + "|" + s["verdict"]).replace("|", "_") for r, s in located)
        out.counters("l4_sample_verdict_by_rule", per_rule)
        f.write("## l4_sample_rows (rule, store, view, key path, shape, verdict; never the value)\n")
        for r, s in located:
            f.write(safeout.render(rule=r["rule"], store=r["store"], view=r["view"], name=s["context"], kind=s["value_class"], status=s["verdict"]) + "\t%s\t%s\t%s\n" % (s["length"], s["entropy"], s["key_path"] if re.match(r"^[A-Za-z0-9_.<>-]{1,120}$", s["key_path"]) else "-"))
        n = max(1, len(located))
        f.write("\n## l4_false_alarm_rate\n")
        f.write("likely_false_alarm\t%d of %d\nlikely_real\t%d of %d\nuncertain\t%d of %d\n" % (v["likely_false_alarm"], n, v["likely_real"], n, v["uncertain"], n))
    text = open(path, encoding="utf-8").read()
    if detect.detect(text, det):
        raise safeout.Unsafe("the summary holds a secret shape")  # fail closed, as every output of these tools does
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
