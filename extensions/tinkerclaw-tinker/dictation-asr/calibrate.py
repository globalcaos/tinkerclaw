#!/usr/bin/env python3
"""Fit the composer's red/orange thresholds (tinker-ui/src/dictation-confidence.ts) on real speech.

Two sources of labelled words, both the owner's own voice:

  records  ~/.openclaw/data/dictation-calibration.jsonl, one line per dictated send: for each word
           the recognizer scored, its probability, whether a competing reading existed, and
           whether it reached Send unchanged. A word he corrected or deleted counts as misheard.
  --proxy  recorded clips (his voice notes). Each clip is scored by the served model and by a
           stronger reference (large-v3, beam 5); a served word the reference does not share is
           counted as misheard. The reference makes mistakes too, so this is a proxy: use it to
           start, and let the records replace it as they accumulate.

Rule: red where at least half the words below the threshold were wrong; orange where at least
15 % of the words between red and the threshold were wrong; a disputed word (a competing beam or
Chrome reading) is orange below `beamDoubt`, the highest probability at which disputed words
were still wrong at least 15 % of the time.

usage: calibrate.py [--proxy LANG CLIP ...] [--records FILE] [--json OUT]
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import sys
import urllib.request

CONFIG = os.path.expanduser("~/.openclaw/data/dictation-asr.json")
RECORDS = os.path.expanduser("~/.openclaw/data/dictation-calibration.jsonl")
RED_ERROR = 0.5
ORANGE_ERROR = 0.15
GRID = [round(x * 0.01, 2) for x in range(5, 100)]

_PUNCT = re.compile(r"[^\w'’-]+", re.UNICODE)


def norm(w: str) -> str:
    return _PUNCT.sub("", w.lower())


def score(clip: str, lang: str, model: str | None, beam: int) -> dict:
    cfg = json.load(open(CONFIG))
    q = f"lang={lang}&beam={beam}" + (f"&model={model}" if model else "")
    req = urllib.request.Request(
        f"{cfg['url']}/transcribe?{q}",
        data=open(clip, "rb").read(),
        headers={"Authorization": f"Bearer {cfg['token']}", "Content-Type": "audio/ogg"},
    )
    with urllib.request.urlopen(req, timeout=1800) as r:
        return json.load(r)


def proxy_rows(lang: str, clips: list[str]) -> tuple[list[dict], list[dict]]:
    rows, info = [], []
    for clip in clips:
        served = score(clip, lang, None, 4)
        ref = score(clip, lang, "large-v3", 5)
        a = [norm(w["w"]) for w in served["words"]]
        b = [norm(w["w"]) for w in ref["words"]]
        kept = [False] * len(a)
        for i, _j, n in difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks():
            for k in range(n):
                kept[i + k] = True
        for w, k in zip(served["words"], kept):
            rows.append({"p": w["p"], "dis": bool(w["dis"]), "kept": k})
        info.append(
            {
                "clip": os.path.basename(clip),
                "audio_s": served.get("audio_s"),
                "served": served.get("model"),
                "served_ms": served.get("ms", {}).get("asr"),
                "words": len(a),
                "differ": kept.count(False),
            }
        )
    return rows, info


def error_rate(rows: list[dict]) -> float | None:
    return sum(not r["kept"] for r in rows) / len(rows) if rows else None


def fit(rows: list[dict]) -> dict:
    low = 0.0
    for t in GRID:
        below = [r for r in rows if r["p"] < t]
        if len(below) >= 3 and error_rate(below) >= RED_ERROR:
            low = t
    doubt = low
    for t in GRID:
        if t <= low:
            continue
        band = [r for r in rows if low <= r["p"] < t]
        if len(band) >= 5 and error_rate(band) >= ORANGE_ERROR:
            doubt = t
    beam = doubt
    disputed = [r for r in rows if r["dis"] and r["p"] >= doubt]
    for t in GRID:
        if t <= doubt:
            continue
        band = [r for r in disputed if r["p"] < t]
        if len(band) >= 3 and error_rate(band) >= ORANGE_ERROR:
            beam = t
    flagged = [r for r in rows if r["p"] < doubt or (r["dis"] and r["p"] < beam)]
    errors = [r for r in rows if not r["kept"]]
    return {
        "words": len(rows),
        "errors": len(errors),
        "low": low,
        "doubt": doubt,
        "beamDoubt": beam,
        "error_rate_red": error_rate([r for r in rows if r["p"] < low]),
        "error_rate_orange": error_rate(
            [r for r in rows if low <= r["p"] < doubt or (r["dis"] and doubt <= r["p"] < beam)]
        ),
        "error_rate_sure": error_rate(
            [r for r in rows if r["p"] >= doubt and not (r["dis"] and r["p"] < beam)]
        ),
        "flagged_share": len(flagged) / len(rows) if rows else None,
        "errors_flagged": (
            sum(1 for r in flagged if not r["kept"]) / len(errors) if errors else None
        ),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--proxy", nargs="+", metavar=("LANG", "CLIP"))
    ap.add_argument("--records", default=RECORDS)
    ap.add_argument("--json")
    args = ap.parse_args()
    by_lang: dict[str, list[dict]] = {}
    report: dict = {"sources": []}
    if os.path.exists(args.records):
        n = 0
        for line in open(args.records, encoding="utf-8"):
            rec = json.loads(line)
            lang = rec["lang"].split("-")[0].lower()
            by_lang.setdefault(lang, []).extend(rec["rows"])
            n += 1
        report["sources"].append({"records": args.records, "sends": n})
    if args.proxy:
        lang, clips = args.proxy[0], args.proxy[1:]
        rows, info = proxy_rows(lang, clips)
        by_lang.setdefault(lang, []).extend(rows)
        report["sources"].append({"proxy": lang, "clips": info})
    report["fit"] = {lang: fit(rows) for lang, rows in by_lang.items()}
    out = json.dumps(report, indent=1, ensure_ascii=False)
    print(out)
    if args.json:
        open(args.json, "w").write(out)


if __name__ == "__main__":
    sys.exit(main())
