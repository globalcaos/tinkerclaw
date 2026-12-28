# live-voice-desk — Desk1 half of the mega-chat live voice (ticket my6wrh61)
Fast speech recognition (faster-whisper, vocabulary prompt) and plain speech (Piper en/es) for the Pi's live-voice service.
Install or update: rsync this folder to `build1:~/live-voice-desk/app/`, run `install.sh`, then `systemctl --user restart live-voice-desk`.
Device: `~/live-voice-desk/env` holds `LIVE_VOICE_DEVICE=auto|cpu|cuda` (cpu while another job owns the card).
Audio and text stay in memory; the journal has sizes and times only. Token: `~/.config/live-voice/token` (mode 600).
