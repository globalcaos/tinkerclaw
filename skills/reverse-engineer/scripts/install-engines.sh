#!/usr/bin/env bash
# Installs REA's optional engines in user space (no sudo), each download checked
# against its published SHA-256. Safe to re-run: an installed part is skipped.
#   jdk25/                            Temurin JDK 25 (Ghidra 12.2 refuses older; JADX runs on it)
#   jadx-headless-mcp-0.7.1-all.jar   the JADX bridge at the version REA 6.10.1 pins
#   ghidra_<ver>_PUBLIC/              latest Ghidra release; on ARM its native decompiler is compiled
# Usage: install-engines.sh [jdk|jadx|ghidra ...]   (no argument = all three)
set -euo pipefail
DEST="${REA_ENGINES:-$HOME/.local/opt/rea}"
mkdir -p "$DEST" && cd "$DEST"
parts=("$@"); [ ${#parts[@]} -gt 0 ] || parts=(jdk jadx ghidra)
case "$(uname -m)" in aarch64 | arm64) ARCH=aarch64 ;; x86_64) ARCH=x64 ;; *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;; esac
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT

jdk() {
  [ -x jdk25/bin/java ] && { echo "jdk: present ($(jdk25/bin/java -version 2>&1 | head -1))"; return; }
  meta="$(curl -fsSL "https://api.adoptium.net/v3/assets/latest/25/hotspot?architecture=$ARCH&image_type=jdk&os=linux&vendor=eclipse")"
  url="$(python3 -I -c 'import json,sys;print(json.load(sys.stdin)[0]["binary"]["package"]["link"])' <<<"$meta")"
  sum="$(python3 -I -c 'import json,sys;print(json.load(sys.stdin)[0]["binary"]["package"]["checksum"])' <<<"$meta")"
  curl -fsSL -o "$work/jdk.tgz" "$url"
  echo "$sum  $work/jdk.tgz" | sha256sum -c -
  mkdir -p jdk25 && tar -xzf "$work/jdk.tgz" -C jdk25 --strip-components=1
  echo "jdk: installed"
}

jadx() {
  local jar=jadx-headless-mcp-0.7.1-all.jar
  local sum=6e5eacf500b64292bfb73c49797c1958f6ee44646e43e868039ae7feb573ff75
  if [ ! -f "$jar" ]; then
    curl -fsSL -o "$work/$jar" "https://github.com/1013503897/jadx-headless-mcp/releases/download/v0.7.1/$jar"
    echo "$sum  $work/$jar" | sha256sum -c - && mv "$work/$jar" "$jar"
  fi
  echo "$sum  $jar" | sha256sum -c - >/dev/null && echo "jadx: present and verified"
}

ghidra() {
  local g; g="$(ls -d ghidra_*_PUBLIC 2>/dev/null | tail -1 || true)"
  if [ -z "$g" ]; then
    rel="$(curl -fsSL https://api.github.com/repos/NationalSecurityAgency/ghidra/releases/latest)"
    read -r name url dig < <(python3 -I -c '
import json,sys
a=[x for x in json.load(sys.stdin)["assets"] if x["name"].endswith(".zip")][0]
print(a["name"],a["browser_download_url"],a["digest"].split(":",1)[1])' <<<"$rel")
    curl -fsSL -o "$work/$name" "$url"
    echo "$dig  $work/$name" | sha256sum -c -
    unzip -q "$work/$name" -d . && g="$(ls -d ghidra_*_PUBLIC | tail -1)"
  fi
  [ "$ARCH" = aarch64 ] || { echo "ghidra: $g (prebuilt decompiler)"; return; }
  local os="$g/Ghidra/Features/Decompiler/os/linux_arm_64"
  [ -x "$os/decompile" ] && [ -x "$os/sleigh" ] && { echo "ghidra: $g (ARM decompiler present)"; return; }
  # Ghidra ships no ARM Linux decompiler. Its Makefile picks -m32 for unknown CPUs (ARCH_TYPE= clears it);
  # zlib.h comes from the Debian package unpacked in scratch; overriding LNK drops -lz, so it is put back.
  local z="$work/zlib"
  if [ -f /usr/include/zlib.h ]; then zinc=/usr/include; zlib=""; else
    (cd "$work" && apt-get download zlib1g-dev >/dev/null) && dpkg-deb -x "$work"/zlib1g-dev_*.deb "$z"
    zinc="$z/usr/include"; zlib="-L$z/usr/lib/$(uname -m)-linux-gnu"
  fi
  local src="$g/Ghidra/Features/Decompiler/src/decompile/cpp"
  (cd "$src" && mkdir -p ghi_opt sla_opt com_opt &&
    nice -n 15 make -j3 ARCH_TYPE= ADDITIONAL_FLAGS="-I$zinc" LNK="$zlib -lz" ghidra_opt sleigh_opt >"$work/build.log" 2>&1) ||
    { tail -20 "$work/build.log" >&2; exit 1; }
  mkdir -p "$os" && cp "$src/ghidra_opt" "$os/decompile" && cp "$src/sleigh_opt" "$os/sleigh"
  (cd "$src" && make clean >/dev/null 2>&1; rm -f ghidra_opt sleigh_opt)
  echo "ghidra: $g (ARM decompiler built)"
}

for p in "${parts[@]}"; do "$p"; done
echo "next: bash $(dirname "$0")/rea.sh doctor   # jadx and ghidra should read healthy"
