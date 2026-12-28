#!/usr/bin/env bash
# Install or update the Desk1 live-voice service. Safe to run again: each step skips what is done.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$HOME/live-voice-desk"
UV="$HOME/.local/bin/uv"
VOICES="$ROOT/voices"
HF="https://huggingface.co/rhasspy/piper-voices/resolve/main"

mkdir -p "$ROOT" "$VOICES" "$HOME/.config/live-voice" "$HOME/.config/systemd/user"
[ -x "$ROOT/.venv/bin/python" ] || "$UV" venv --python 3.12 "$ROOT/.venv"
VIRTUAL_ENV="$ROOT/.venv" "$UV" pip install --quiet -r "$HERE/requirements.txt"

for v in en/en_GB/alan/medium/en_GB-alan-medium es/es_ES/davefx/medium/es_ES-davefx-medium; do
  name="$(basename "$v")"
  for ext in onnx onnx.json; do
    if [ ! -s "$VOICES/$name.$ext" ]; then
      curl -fsSL -o "$VOICES/$name.$ext.part" "$HF/$v.$ext"
      mv "$VOICES/$name.$ext.part" "$VOICES/$name.$ext"
    fi
  done
done

TOKEN="$HOME/.config/live-voice/token"
if [ ! -s "$TOKEN" ]; then
  (umask 077; python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > "$TOKEN")
fi
chmod 600 "$TOKEN"

# The device choice lives outside the unit so a GPU hold can switch it without editing the unit.
[ -f "$ROOT/env" ] || echo "LIVE_VOICE_DEVICE=auto" > "$ROOT/env"

install -m 644 "$HERE/live-voice-desk.service" "$HOME/.config/systemd/user/live-voice-desk.service"
systemctl --user daemon-reload
echo "installed; start with: systemctl --user enable --now live-voice-desk"
