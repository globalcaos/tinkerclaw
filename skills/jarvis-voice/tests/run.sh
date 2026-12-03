#!/bin/bash
# Tests for bin/jarvis and bin/jarvis-lang. No sound, no network, no real key:
# Jev is tests/mock_jev.py on localhost and the players are stubs that write a
# marker file. Rendering tests need the voice models; they are skipped (and
# counted) when a model is missing.
#
#   bash tests/run.sh            exit 0 = every test passed

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$HERE/../bin"
REAL_TTS="${SHERPA_ONNX_TTS_DIR:-$HOME/.openclaw/tools/sherpa-onnx-tts}"

T="$(mktemp -d "${TMPDIR:-/tmp}/jarvis-test.XXXXXX")"
export TMPDIR="$T/tmp"; mkdir -p "$TMPDIR"
python3 "$HERE/mock_jev.py" "$T/port" & MOCK=$!
trap 'kill $MOCK 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 50); do [ -s "$T/port" ] && break; sleep 0.1; done
PORT="$(cat "$T/port")"

# Isolate everything that reads $HOME: ledger, mute files, key file.
export HOME="$T/home"; mkdir -p "$HOME/.openclaw/data"
export SHERPA_ONNX_TTS_DIR="$REAL_TTS"
export JEV_BASE_URL="http://127.0.0.1:$PORT"
export JARVIS_JEV_TIMEOUT=1
export JARVIS_AUDIO_LOCK="$T/audio.lock"
unset JARVIS_MUTE JARVIS_CHANNEL TC_SESSION_KEY TC_VOICE_CHANNEL JARVIS_ALLOW_ANY_CHANNEL \
      JARVIS_LANG JARVIS_LANG_DETECT JARVIS_ALSA_DEVICE JARVIS_DEBUG JARVIS_LANG_LEDGER TYPESAFE_API_KEY

# Stub players: record that something would have played, make no sound.
mkdir -p "$T/stubs"
for p in paplay aplay; do
  printf '#!/bin/bash\necho "%s $*" >> "%s/played"\n' "$p" "$T" > "$T/stubs/$p"
  chmod +x "$T/stubs/$p"
done
export PATH="$T/stubs:$PATH"

pass=0; fail=0; skip=0
ok()   { pass=$((pass + 1)); echo "  ok    $1"; }
bad()  { fail=$((fail + 1)); echo "  FAIL  $1"; }
eq()   { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', want '$3')"; fi; }
have() { [ -f "$REAL_TTS/models/vits-piper-$1/$1.onnx" ]; }
last_outcome() { tail -1 "$HOME/.openclaw/data/jarvis-voice/lang.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["outcome"])'; }

lang() { TYPESAFE_API_KEY="$1" python3 "$BIN/jarvis-lang" --voices "${2:-en,es,ca}" "Bon dia, tot és a punt."; }

echo "jarvis-lang: every failure lands on English"
eq "no key"                    "$(lang '')"            en; eq "  outcome" "$(last_outcome)" no-key
eq "Jev answers ca"            "$(lang ok-ca)"         ca; eq "  outcome" "$(last_outcome)" ok
eq "401 key refused"           "$(lang http-401)"      en; eq "  outcome" "$(last_outcome)" http-401
eq "402 out of credit"         "$(lang http-402)"      en; eq "  outcome" "$(last_outcome)" http-402
eq "429 rate limited"          "$(lang http-429)"      en
eq "500 server error"          "$(lang http-500)"      en
eq "timeout"                   "$(lang slow)"          en; eq "  outcome" "$(last_outcome)" error-TimeoutError
eq "not JSON"                  "$(lang garbage)"       en; eq "  outcome" "$(last_outcome)" error-JSONDecodeError
eq "unsure (p 0.40)"           "$(lang unsure)"        en; eq "  outcome" "$(last_outcome)" unsure
eq "language with no voice"    "$(lang ok-ja)"         en; eq "  outcome" "$(last_outcome)" no-voice
eq "voice not installed"       "$(lang ok-ca en)"      en; eq "  outcome" "$(last_outcome)" no-voice
eq "answer outside the list"   "$(lang ok-xx)"         en; eq "  outcome" "$(last_outcome)" bad-answer
eq "nothing listening"         "$(JEV_BASE_URL=http://127.0.0.1:9 lang ok-ca)" en
eq "another host is refused"   "$(JEV_BASE_URL=https://jev.example.com lang ok-ca)" en; eq "  outcome" "$(last_outcome)" error-ValueError
if grep -q 'Bon dia' "$HOME/.openclaw/data/jarvis-voice/lang.jsonl"; then bad "ledger holds no text"; else ok "ledger holds no text"; fi

echo "jarvis: English unless you name a language or turn detection on"
voice_of() { TYPESAFE_API_KEY="$1" JARVIS_LANG_DETECT="${DETECT-1}" JARVIS_DEBUG=1 bash "$BIN/jarvis" --out "$T/out.wav" "${@:2}" 2>&1 >/dev/null | sed -n 's/^jarvis: voice \([a-z]*\) .*/\1/p'; }
if have ca_ES-upc_pau-x_low; then
  eq "detection is off by default" "$(DETECT= voice_of ok-ca 'Bon dia a tothom.')" en
  eq "--lang ca -> Catalan voice"  "$(DETECT= voice_of '' --lang ca 'Bon dia a tothom.')" ca
  eq "Jev says ca -> Catalan voice" "$(voice_of ok-ca 'Bon dia a tothom.')" ca
  [ -s "$T/out.wav" ] && ok "  wav written" || bad "  wav written"
else skip=$((skip + 1)); echo "  skip  Catalan voice not installed"; fi
eq "402 -> English voice"         "$(voice_of http-402 'Bon dia a tothom.')" en
eq "timeout -> English voice"     "$(voice_of slow 'Bon dia a tothom.')" en
eq "--lang beats Jev"             "$(voice_of ok-ca --lang en 'Hello.')" en
eq "--lang with no voice -> en"   "$(voice_of ok-ca --lang ja 'Hello.')" en
if have de_DE-miro-high; then
  out="$(TYPESAFE_API_KEY=ok-ca bash "$BIN/jarvis" --lang de --out "$T/note.ogg" 'Guten Abend.')"
  eq "--out prints the path" "$out" "$T/note.ogg"
  eq "  .ogg is Opus" "$(ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "$T/note.ogg")" opus
else skip=$((skip + 1)); echo "  skip  German voice not installed"; fi
bash "$BIN/jarvis" --out "$T/x.wav" "   " 2>/dev/null; eq "--out with no text is an error" "$?" 2

echo "jarvis: gates keep the speaker quiet"
# The script answers at once and renders in a session of its own, so a "plays" test waits for the player
# (up to a minute on a slow machine) and for the temp dir to go. A gate stops before that session exists:
# one second later there must be no player call and no render in progress.
rendering() { [ -n "$(find "$TMPDIR" -maxdepth 1 -name 'jarvis.*')" ]; }
speak() { rm -f "$T/played"; TYPESAFE_API_KEY=http-402 bash "$BIN/jarvis" "$@" "Testing."; local rc=$?
          for _ in $(seq 600); do [ -f "$T/played" ] && ! rendering && break; sleep 0.1; done
          echo "$rc:$([ -f "$T/played" ] && echo played || echo silent)"; }
quiet() { rm -f "$T/played"; TYPESAFE_API_KEY=http-402 bash "$BIN/jarvis" "Testing."; local rc=$?
          sleep 1; echo "$rc:$({ [ -f "$T/played" ] || rendering; } && echo played || echo silent)"; }
eq "home session plays"            "$(TC_SESSION_KEY=agent:main:tinker:abc speak)" 0:played
eq "no session key plays"          "$(speak)" 0:played
eq "JARVIS_MUTE"                   "$(JARVIS_MUTE=1 quiet)" 0:silent
eq "mute file"                     "$(touch "$HOME/.openclaw/jarvis-voice.mute"; quiet; rm -f "$HOME/.openclaw/jarvis-voice.mute")" 0:silent
eq "Tinker UI mute"                "$(echo '{"muted": true}' > "$HOME/.openclaw/data/jarvis-muted.json"; quiet)" 0:silent
eq "Tinker UI unmuted plays"       "$(echo '{"muted":false}' > "$HOME/.openclaw/data/jarvis-muted.json"; speak)" 0:played
eq "WhatsApp session key"          "$(TC_SESSION_KEY=agent:main:whatsapp:+34 quiet)" 0:silent
eq "JARVIS_CHANNEL=cron"           "$(JARVIS_CHANNEL=cron quiet)" 0:silent
eq "ALLOW_ANY_CHANNEL lifts it"    "$(JARVIS_ALLOW_ANY_CHANNEL=1 TC_SESSION_KEY=agent:main:whatsapp:x speak)" 0:played
eq "--out ignores mute"            "$(JARVIS_MUTE=1 TYPESAFE_API_KEY=http-402 bash "$BIN/jarvis" --out "$T/m.wav" 'Hi.' >/dev/null; [ -s "$T/m.wav" ] && echo written)" written
eq "empty text is a quiet no-op"   "$(bash "$BIN/jarvis" '  '; echo $?)" 0
sleep 0.5
leftover="$(find "$TMPDIR" -maxdepth 1 -name 'jarvis.*' | wc -l)"
eq "temp dirs cleaned up"          "$leftover" 0
kept="$(cd "$HOME/.openclaw/data/jarvis-voice" 2>/dev/null && ls | grep -v '^lang.jsonl$')"
eq "nothing else is written"       "$kept" ""

echo
echo "passed $pass, failed $fail, skipped $skip"
[ "$fail" -eq 0 ]
