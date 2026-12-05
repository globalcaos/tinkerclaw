#!/usr/bin/env python3
"""keeper-registry: root's way to load cards into the secret registry (turn 25).
FOR: the first cards describe many secrets at once; typing them into the page one by one is not realistic. A card holds
     no value, and the keeper refuses a file with anything secret-shaped in any field, all or nothing.
HOW: the cards go over the keeper's socket, op `registry_import`, which the keeper accepts from uid 0 only. Cards that
     already exist are kept unless --replace is given (the owner's own edits are not overwritten by an old file). This
     tool reads no card back: no op does.
RUN (root): python3 -I /opt/keeper/keeper-registry.py import /root/registry-seed.json [--replace]
FILE: {"cards": [{"id": "bound:example", "kind": "bound", "name": "...", "level": "high", ...}]} or the bare list;
      install/registry-seed.json shows the shape.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import keeper_client  # noqa: E402


def main(argv=None, call=None):
    call = call or (lambda req: keeper_client.call(req))
    ap = argparse.ArgumentParser(description="Import secret registry cards (root).")
    ap.add_argument("cmd", choices=["import"])
    ap.add_argument("file")
    ap.add_argument("--replace", action="store_true", help="overwrite cards that already exist")
    a = ap.parse_args(argv)
    try:
        with open(a.file, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        sys.stderr.write("cannot read the cards file (%s): nothing sent\n" % type(e).__name__)
        return 2
    cards = data.get("cards") if isinstance(data, dict) else data
    if not isinstance(cards, list) or not cards:
        sys.stderr.write("no list of cards in the file: nothing sent\n")
        return 2
    try:
        out = call({"op": "registry_import", "cards": cards, "replace": a.replace})
    except keeper_client.KeeperError as e:
        sys.stderr.write("refused: %s\n" % e)
        return 1
    print("registry: %d added, %d replaced, %d already there and kept" % (out["added"], out["replaced"], out["kept"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
