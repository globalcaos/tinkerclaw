#!/usr/bin/env python3
"""signing-env.py: turn the Jarvis signing properties into shell `export` text for jarvis-pi-publish.sh.

  eval "$(python3 -I signing-env.py ~/.config/jarvis/android-signing.properties)"

Why (2026-11-29): the release build can now run on another machine, which has no key, so the publish
script signs the APK itself with apksigner. apksigner takes passwords from the environment
(`--ks-pass env:NAME`), which keeps them off every command line. This prints ONLY the export line, meant
for `eval`; never run it bare in a chat or a log. It reads the file the way Gradle does (Java properties:
`key=value`, `key:value`, backslash escapes), so a password with a special character signs the same.
"""
import os
import shlex
import sys


def unescape(s):
    out, i = [], 0
    while i < len(s):
        c = s[i]
        if c == "\\" and i + 1 < len(s):
            n = s[i + 1]
            if n == "u" and i + 5 < len(s):
                out.append(chr(int(s[i + 2 : i + 6], 16)))
                i += 6
                continue
            out.append({"t": "\t", "n": "\n", "r": "\r", "f": "\f"}.get(n, n))
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


def load(path):
    props = {}
    for raw in open(path, encoding="utf-8"):
        line = raw.rstrip("\r\n").lstrip(" \t\f")
        if not line or line[0] in "#!":
            continue
        # The key ends at the first unescaped '=', ':' or whitespace.
        i, key = 0, []
        while i < len(line):
            c = line[i]
            if c == "\\" and i + 1 < len(line):
                key.append(line[i : i + 2])
                i += 2
                continue
            if c in "=: \t\f":
                break
            key.append(c)
            i += 1
        rest = line[i:].lstrip(" \t\f")
        if rest[:1] in ("=", ":"):
            rest = rest[1:].lstrip(" \t\f")
        props[unescape("".join(key))] = unescape(rest)
    return props


def main():
    path = os.path.abspath(sys.argv[1])
    p = load(path)
    missing = [k for k in ("storeFile", "storePassword", "keyAlias", "keyPassword") if not p.get(k)]
    if missing:
        sys.stderr.write("signing properties lack: %s\n" % ", ".join(missing))
        return 1
    store = p["storeFile"]
    if store.startswith("~/"):
        store = os.path.expanduser(store)
    elif not os.path.isabs(store):
        store = os.path.join(os.path.dirname(path), store)
    if not os.path.isfile(store):
        sys.stderr.write("the keystore named by the signing properties does not exist\n")
        return 1
    q = shlex.quote
    print(
        "export JARVIS_KS=%s JARVIS_KS_ALIAS=%s JARVIS_KS_PASS=%s JARVIS_KEY_PASS=%s"
        % (q(store), q(p["keyAlias"]), q(p["storePassword"]), q(p["keyPassword"]))
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
