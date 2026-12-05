#!/usr/bin/env python3
"""keeper-owned: root's way to make a sealed file an owned entry (turn 24). The value is then shown at the Door only.
FOR: logins sealed as files under /root (a machine's login, a disk's recovery key) are readable only by root on a
     terminal. Imported, they are shown to the owner at the Door after a passkey tap, and to nobody else.
HOW: the file is sent as it is (it is already age-encrypted to the keeper's recipients) over the keeper's socket, op
     `owned_import`; the keeper accepts that op from uid 0 only, checks the file opens with its own key, stores the
     ciphertext under /var/lib/keeper/owned/ and answers the name and the length. This tool never decrypts anything and
     prints no value. The original file is left where it is: removing it is the owner's word.
     `list` is op `owned_list`: each entry's name and whether it was shown today, no note and no value.
RUN (root): python3 -I /opt/keeper/keeper-owned.py import "test vm" /root/test-vm-login.age --note "test VM login"
            python3 -I /opt/keeper/keeper-owned.py list
"""
import argparse
import base64
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import keeper_client  # noqa: E402


def main(argv=None, call=None):
    call = call or (lambda req: keeper_client.call(req))
    ap = argparse.ArgumentParser(description="Import a sealed file as an owned entry (root), or list owned entries.")
    ap.add_argument("cmd", choices=["import", "list"])
    ap.add_argument("name", nargs="?")
    ap.add_argument("file", nargs="?")
    ap.add_argument("--note", default="")
    a = ap.parse_args(argv)
    if a.cmd == "list":
        owned = call({"op": "owned_list"})["owned"]["entries"]
        for e in owned:
            print("%-32s %s" % (e["name"], "shown today" if e.get("shown_today") else "-"))
        print("%d owned entr%s" % (len(owned), "y" if len(owned) == 1 else "ies"))
        return 0
    if not a.name or not a.file:
        sys.stderr.write("import needs NAME FILE\n")
        return 2
    with open(a.file, "rb") as f:
        data = f.read()
    if not data.startswith(b"age-encryption.org/v1\n"):
        sys.stderr.write("not an age file: nothing sent\n")
        return 2
    try:
        out = call({"op": "owned_import", "name": a.name, "note": a.note, "ciphertext": base64.b64encode(data).decode()})
    except keeper_client.KeeperError as e:
        sys.stderr.write("refused: %s\n" % e)
        return 1
    print("imported %r: %d bytes; shown at the Door only. The original %s is untouched." % (out["name"], out["length"], a.file))
    return 0


if __name__ == "__main__":
    sys.exit(main())
