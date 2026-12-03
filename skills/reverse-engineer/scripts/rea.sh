#!/usr/bin/env bash
# Runs the official REA command line (npm package `rea-agents`, repo morluto/rea)
# at one pinned version, with npm install scripts off.
#
# Static commands (they read the files you name) run as given.
# Commands that launch a program, attach to a process, drive a phone or a
# browser, or serve a port are refused until REA_ALLOW_LIVE=1 is set for that
# call. Commands that edit agent or system configuration are always refused.
#
# When you move the pin: read `rea.sh --help` again and add any new command
# that launches, attaches or serves to the list below.
set -euo pipefail

REA_VERSION="${REA_VERSION:-6.10.1}"
REA_NPX="${REA_NPX:-npx}"

cmd=""
for arg in "$@"; do
  case "$arg" in
    --update | --mcp)
      echo "rea.sh: refused: '$arg' changes this installation or starts a server. The owner runs it by hand." >&2
      exit 2
      ;;
    --json | --help | -h | --version) ;;
    -*)
      # `--some-option value setup` would hide the command behind the value, so only the plain
      # flags above may stand before it.
      if [ -z "$cmd" ]; then
        echo "rea.sh: refused: put '$arg' after the command name, so the command can be checked first." >&2
        exit 2
      fi
      ;;
    *) [ -n "$cmd" ] || cmd="$arg" ;;
  esac
done

case "$cmd" in
  setup | update | uninstall | mcp)
    echo "rea.sh: refused: 'rea $cmd' edits agent or system configuration. The owner runs it by hand." >&2
    exit 2
    ;;
  *adb* | capture-* | observe-* | instrument-* | debug-* | *frida* | *cutter* | *jeb* | \
    list-browser-targets | list-electron-targets | list-javascript-runtime-targets | \
    inspect-web-page | inspect-electron-page | inspect-web-event-listeners | \
    discover-webmcp-tools | analyze-web-bundle | environment-serve | \
    execute-rizin-command | annotate-native-function)
    if [ "${REA_ALLOW_LIVE:-0}" != "1" ]; then
      echo "rea.sh: refused: 'rea $cmd' launches, attaches to or changes something live." >&2
      echo "rea.sh: ask the owner for this exact action, then run it once with REA_ALLOW_LIVE=1." >&2
      exit 3
    fi
    ;;
esac

# Optional engines installed in user space (see SKILL.md § Engines). Only set when present.
REA_ENGINES="${REA_ENGINES:-$HOME/.local/opt/rea}"
# Ghidra 12.2 needs a full JDK 25+; JADX runs on it too. jre/ (JDK 21) is the fallback.
if [ -x "$REA_ENGINES/jdk25/bin/java" ] || [ -x "$REA_ENGINES/jre/bin/java" ]; then
  if [ -x "$REA_ENGINES/jdk25/bin/java" ]; then REA_JDK="$REA_ENGINES/jdk25"; else REA_JDK="$REA_ENGINES/jre"; fi
  export JAVA_HOME="${JAVA_HOME:-$REA_JDK}"
  export PATH="$JAVA_HOME/bin:$PATH"
fi
if [ -z "${REA_JADX_MCP_JAR:-}" ] && [ -f "$REA_ENGINES/jadx-headless-mcp-0.7.1-all.jar" ]; then
  export REA_JADX_MCP_JAR="$REA_ENGINES/jadx-headless-mcp-0.7.1-all.jar"
fi

if [ -z "${GHIDRA_INSTALL_DIR:-}" ]; then
  for g in "$REA_ENGINES"/ghidra_*_PUBLIC; do
    [ -x "$g/support/analyzeHeadless" ] && export GHIDRA_INSTALL_DIR="$g"
  done
fi

# REA asks to be run from a trusted directory outside the target. Pass absolute paths.
cd "${REA_WORKDIR:-${TMPDIR:-/tmp}}"
export npm_config_ignore_scripts=true
exec "$REA_NPX" -y "rea-agents@${REA_VERSION}" "$@"
