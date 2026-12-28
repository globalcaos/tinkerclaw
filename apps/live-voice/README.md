# Live voice

Talk to a mega-chat by voice at `https://<pi>/live/?chat=<root key>` (tinker-prod-ui proxies `/live/*` to 127.0.0.1:18832).
The page records one utterance at a time, Desk1 turns it into text (`~/.openclaw/data/live-voice.json`), GPT-6 Luna answers
from a brief of that mega-chat's workers, cards and waiting decisions, and Desk1 speaks the answer sentence by sentence.
"How is X doing" starts a background read of that worker; its answer is spoken at the next silence, never over you.
Sending to or stopping a worker is read back first and runs only after "yes" or the Confirm button, once, within 60 s.
The spoken yes must be the very next turn and a bare yes; any other turn, a hush or an abandoned request cancels it.
Luna's threads are ephemeral, carry no tools (`THREAD_CONFIG` in `lib/luna.mjs`, measured on Codex 0.180), and a turn
that starts any tool item or asks for an approval is stopped and declined. Only 127.0.0.1/localhost Host and Origin get answers.
Nothing is sent to any person, audio is never written to disk, and the metrics file holds timings only (a live talk session, 120 lines a minute).
Run: `node server.mjs` (env `LIVE_VOICE_PORT`, `LIVE_VOICE_TICKET_CLI`, `LIVE_VOICE_CONFIG`, `LIVE_VOICE_TEXT_TURNS=1` for test turns).
Service: `live-voice.service` (systemd --user). Tests: `node --test 'apps/live-voice/test/*.test.mjs' scripts/tinker-prod-ui.live.test.mjs`.
Design: ticket my6wrh61, SPEC in the lane folder; the Desk1 side is `desk/` (lane D).
