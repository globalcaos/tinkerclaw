#!/usr/bin/env bash
# Installs the JADX engine for REA in user space, no sudo:
#   $REA_ENGINES/jre  = Eclipse Temurin JDK 21 (a full JDK: REA refuses a JRE, it needs jdk.compiler)
#   $REA_ENGINES/jadx-headless-mcp-0.7.1-all.jar = the JAR REA 6.10.1 pins
# Both are checked against their published SHA-256. Safe to re-run: present parts are skipped.
# rea.sh picks both up by itself. Verify with: rea.sh doctor (jadx: healthy).
set -euo pipefail
D="${REA_ENGINES:-$HOME/.local/opt/rea}"
JAR=jadx-headless-mcp-0.7.1-all.jar
JAR_SHA=6e5eacf500b64292bfb73c49797c1958f6ee44646e43e868039ae7feb573ff75
mkdir -p "$D" && cd "$D"

if [ -x jre/bin/java ] && jre/bin/java --list-modules 2>/dev/null | grep -q '^jdk.compiler'; then
  echo "JDK present: $D/jre"
else
  case "$(uname -m)" in aarch64 | arm64) arch=aarch64 ;; x86_64) arch=x64 ;; *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;; esac
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=mac ;; *) echo "unsupported OS" >&2; exit 1 ;; esac
  meta=$(curl -fsSL "https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=$arch&image_type=jdk&os=$os&vendor=eclipse")
  url=$(printf '%s' "$meta" | python3 -I -c "import json,sys;print(json.load(sys.stdin)[0]['binary']['package']['link'])")
  sum=$(printf '%s' "$meta" | python3 -I -c "import json,sys;print(json.load(sys.stdin)[0]['binary']['package']['checksum'])")
  curl -fsSL -o jdk.tgz "$url"
  echo "$sum  jdk.tgz" | sha256sum -c -
  rm -rf jre.new && mkdir jre.new && tar -xzf jdk.tgz -C jre.new --strip-components=1 && rm -f jdk.tgz
  [ "$os" = mac ] && [ -d jre.new/Contents/Home ] && { mv jre.new/Contents/Home jre.home && rm -rf jre.new && mv jre.home jre.new; }
  rm -rf jre && mv jre.new jre
  echo "JDK installed: $D/jre"
fi

if [ -f "$JAR" ] && echo "$JAR_SHA  $JAR" | sha256sum -c - >/dev/null 2>&1; then
  echo "JAR present: $D/$JAR"
else
  curl -fsSL -o "$JAR" "https://github.com/1013503897/jadx-headless-mcp/releases/download/v0.7.1/$JAR"
  echo "$JAR_SHA  $JAR" | sha256sum -c -
fi
