# Live voice for every mega-chat — rollout design

Status 2026-12-28: one prototype page (brain turn 1.7–3.1 s warm; whole turn ≈ 2.5–3.5 s from end of speech to first word, before streaming) (`/live/`) for one mega-chat at a time. This note says how it grows
to every mega-chat, what it is built from, and what would change the plan.

## 1. What Meta released, and why we do not run it

Muse Realtime Voice 1.0 (17 Dec 2026) is a speech-to-speech model: audio in, audio out, with a transcript.
Its main idea is **asynchronous delegation**. The voice keeps talking while a text model or your own agent
does the work. The answer comes in at the next pause, so it never talks over you. It is hosted only (no
weights) and costs US$0.02 per minute. The standing order is that Jarvis Live stays offline, so we copy the
idea and run everything on our own machines. The text brain is Luna, on the flat ChatGPT seat.

## 2. The pieces

| Piece                                                          | Where                                  | Measured                                                                                                           |
| -------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Ear: faster-whisper large-v3-turbo + vocabulary hint           | Desk1 GPU, :8774, audio in memory only | 0.29–0.35 s round trip on 2–5 s clips (CPU fallback 0.9–1.2 s)                                                     |
| Mouth: Piper (Alan en, Davefx es), plain and fast              | Desk1 CPU, :8774                       | 0.19–0.20 s per first sentence                                                                                     |
| Brain: GPT-6 Luna, one warm thread per talk session            | Codex app-server on the Pi             | 1.9 s to first token warm, 7.5 s cold                                                                              |
| Memory: the mega-chat brief (cards, steps, decisions, workers) | Pi, ticket CLI read calls, cached 60 s | no model call                                                                                                      |
| Fast helper ("fast Luna"): one worker's progress so far        | Pi, `read <key> 4` + one-shot Luna     | in background                                                                                                      |
| Full-duplex model (Haru-4B, Apache 2.0), int8 language model   | Desk1, installed, not served           | step 81 ms p50 / 86 ms max (limit 133 ms), warm first frame 176 ms, 7.6 GB; answered 2 of 3 test calls, 1 on topic |

Haru talks naturally and can be interrupted, but it is a base model. It cannot follow instructions and it
cannot be given new facts in the middle of a call. So it cannot tell him the truth about his workers. It
stays installed as the candidate for the "presence" layer (see 5).

## 3. How it knows each mega-chat (the memory wiring)

Three layers, cheapest first. The voice never waits for a big model.

1. **Brief** (always, free): the area's Tasks board, the waiting decisions, and each worker's title, state
   and first line of its last answer. Read with `list`, `card list`, `need list`. It never uses `sweep`,
   because `sweep` moves the butler's own read mark.
2. **Fast helper** (when he asks about one worker): reads that worker's last four answers and asks a
   separate Luna thread for two sentences. The voice says "Checking …" at once and speaks the result at
   the next pause.
3. **Recall** (phase 2): for a question the brief cannot answer ("what did we decide about the oak?"),
   the helper also runs the memory recall (`mcp__jarvis__recall` / wiki search) and the agent-memory
   index lines for that area, and adds the hits to the helper prompt. Not in the prototype.

## 4. Acting on workers

Only three kinds: progress (read only), send (a prompt to OUR worker chat), stop. Send and stop need a
confirmation that names the worker and the text. It must be a spoken yes or the Confirm button, within 60
s, and it is used once. The ticket must belong to that mega-chat. Guard holds are never approved by voice.
Nothing goes to another person.

## 5. Rollout to every mega-chat

1. **Prototype (today):** `/live/?chat=<root>`, a picker for any mega-chat. It needs no gateway change.
2. **A mic button in each mega-chat header** (tinker-ui): it opens the same talk session for that chat,
   inside the page. The talk transcript is posted into the mega-chat as one folded "🎙 Talk" note when the
   session ends, so the typing flow and the cards see what was said. The purple line and `jarvis` queue stay
   as they are. While a talk session is open, that chat's queued purple lines are not spoken, so there is
   one voice at a time.
3. **Events, not polling:** the brief refreshes when the megachat plugin sees a ticket wake, a card change
   or a new decision (a small hook that calls `POST /api/brief/dirty`), so "what changed?" is answered from
   fresh data.
4. **Presence layer (optional, measured first):** only if the cascade's gap from end of speech to first
   word stays above ~1.5 s. Then put Haru (or a successor that takes instructions) in front for
   backchannel and turn-taking, with the cascade's answers spoken in the same voice.
5. **Phone:** the same page works in the Jarvis app's web view on the https door. Phone voice rule: no
   effects, fast.

## 6. What would change this plan

- Meta publishes the weights → test it on Desk1 in place of the cascade.
- A full-duplex open model that follows instructions and takes text mid-call → it replaces ear + mouth.
- The Spark home again → move ear and mouth there (his own machine), and keep Desk1 as the fallback.
- He says the voice must stay on his own machines only → no Desk1, and the Spark becomes a requirement.

## 7. Known open items (2026-12-28)

- The turn number is taken after speech recognition, so in a rare race (a long utterance recognised after a
  short later one) a read-back can be created but not spoken. Its card still shows, and the next turn that is
  not a yes cancels it. Fix: number the turn when the request arrives (review 2, N1).
- The brain turn is 1.7–3.1 s warm, so "One moment." plays on most turns. Next step: stream Luna's `say` and
  start speech on its first sentence.
- One proxy test (`tinker-prod-ui.live.test.mjs`, page goes away mid-turn) can fail under heavy Pi load: it
  destroys the client 50 ms after sending, which may be before the proxy opened the upstream.
