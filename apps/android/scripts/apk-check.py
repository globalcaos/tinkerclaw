#!/usr/bin/env python3
"""apk-check.py: two checks on a finished Jarvis APK before it is published.

  python3 -I apk-check.py <apk> <google-services.json>        exit 0 = both hold

1. Push configuration. The build reads the Firebase client file at configuration time. Without it the app
   builds, installs, and never registers for a wake. The app id from that file must be inside the APK's
   resource table.
2. Alignment. Android refuses to install an APK (target 30 and up) whose resources.arsc is compressed or
   not on a 4-byte boundary, and loads stored native libraries only from a page boundary. Gradle aligns
   while it packages; this proves it for an APK that was built on one machine and signed on another.

Why (2026-11-29): the release build moved off the Pi (memory), so the APK now arrives unsigned from
another machine and is signed here. Both checks are cheap and catch a build that would look fine and fail
on the phone. What would change it: another package name, or Android's alignment rules.
"""
import json
import struct
import sys
import zipfile

PACKAGE = "ai.tinkerclaw.jarvis"


def data_offset(f, info):
    f.seek(info.header_offset)
    h = f.read(30)
    if h[:4] != b"PK\x03\x04":
        raise ValueError("bad local header for " + info.filename)
    name_len, extra_len = struct.unpack("<HH", h[26:30])
    return info.header_offset + 30 + name_len + extra_len


def main():
    apk, services = sys.argv[1], sys.argv[2]
    ok = True

    try:
        j = json.load(open(services, encoding="utf-8"))
        app_id = next(
            c["client_info"]["mobilesdk_app_id"]
            for c in j["client"]
            if c["client_info"]["android_client_info"]["package_name"] == PACKAGE
        )
    except Exception as err:
        print("push configuration: cannot read the Firebase client file (%s)" % type(err).__name__)
        return 1

    with zipfile.ZipFile(apk) as z, open(apk, "rb") as f:
        names = {i.filename: i for i in z.infolist()}
        arsc = names.get("resources.arsc")
        if arsc is None:
            print("no resources.arsc in the APK")
            return 1
        table = z.read("resources.arsc")
        present = app_id.encode("utf-8") in table or app_id.encode("utf-16-le") in table
        print("push configuration: %s" % ("present" if present else "MISSING (the app would never register for a wake)"))
        ok = ok and present

        if arsc.compress_type != zipfile.ZIP_STORED:
            print("alignment: resources.arsc is compressed")
            ok = False
        elif data_offset(f, arsc) % 4:
            print("alignment: resources.arsc is not on a 4-byte boundary")
            ok = False
        bad, libs, page = [], 0, 16384
        for info in z.infolist():
            if info.compress_type != zipfile.ZIP_STORED or info.file_size == 0:
                continue
            off = data_offset(f, info)
            if info.filename.endswith(".so"):
                libs += 1
                if off % 4096:
                    bad.append(info.filename)
                elif off % 16384:
                    page = 4096
            elif off % 4:
                bad.append(info.filename)
        if bad:
            print("alignment: %d stored entr%s misaligned, e.g. %s" % (len(bad), "y" if len(bad) == 1 else "ies", bad[0]))
            ok = False
        else:
            print("alignment: ok (%d stored native librar%s on %d-byte pages)" % (libs, "y" if libs == 1 else "ies", page))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
