#!/usr/bin/env python3
"""Rank `amazon-account search` output by price per kilo (or litre).

Usage: for q in "phrase 1" "phrase 2"; do node scripts/amazon-account.mjs search "$q" --n 30; done \
         | python3 -I scripts/rank-per-kg.py [--must REGEX] [--skip REGEX] [--top 15]

Reads one or more concatenated JSON results on stdin, dedupes by ASIN, reads the pack size from the
title (the largest "N kg / N g / N l / N ml" it finds; "4 x 5 kg" counts as 20), and prints the
cheapest per unit first. Titles with no size sort last. Check that the top rows are the right KIND of
product: a search for chlorine also returns pool salt and pH reducer.
"""
import argparse, json, re, sys

ap = argparse.ArgumentParser()
ap.add_argument("--must", help="keep only titles matching this regex")
ap.add_argument("--skip", help="drop titles matching this regex")
ap.add_argument("--top", type=int, default=15)
a = ap.parse_args()

dec = json.JSONDecoder(); s = sys.stdin.read(); i = 0; seen = {}
while i < len(s):
    rest = s[i:].lstrip()
    if not rest:
        break
    o, n = dec.raw_decode(rest); i = len(s) - len(rest) + n
    for r in o.get("results", []):
        seen[r.get("asin")] = r

UNIT = {"kg": 1, "kilo": 1, "kilos": 1, "g": 0.001, "gr": 0.001, "l": 1, "litro": 1, "litros": 1, "ml": 0.001}

def size(t):
    best = None
    for cnt, v, u in re.findall(r"(?:(\d+)\s*[x×]\s*)?(\d+(?:[.,]\d+)?)\s*(kg|kilos?|gr?|l|litros?|ml)\b", t, re.I):
        q = float(v.replace(",", ".")) * UNIT[u.lower()] * (int(cnt) if cnt else 1)
        best = max(best or 0, q)
    return best

rows = []
for asin, r in seen.items():
    t = r.get("title") or ""; p = r.get("price")
    if not p or (a.must and not re.search(a.must, t, re.I)) or (a.skip and re.search(a.skip, t, re.I)):
        continue
    q = size(t)
    rows.append((p / q if q else float("inf"), q, p, asin, t[:90], r.get("prime"), (r.get("delivery") or "")[:40]))
for x in sorted(rows)[: a.top]:
    per = f"{x[0]:7.2f}" if x[1] else "    n/a"
    print(f"{per}/unit | {x[1]} | {x[2]} EUR | {x[3]} | prime={x[5]} | {x[4]} | {x[6]}")
