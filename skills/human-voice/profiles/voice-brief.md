# The voice brief: measure one writer's habits from their own messages

Give this to an agent (or a subagent) that may read the writer's message archive. It uses local data
only and no web. The report goes next to the writer's private profile, never into this folder. Then
fill a copy of `example.json` and `example.md` from it. Replace what is in `<angle brackets>`.

```
RESEARCH UNIT: THE OWNER'S OWN WRITING FINGERPRINT (local data only, no web; private — never quote other people).
The owner writes in <languages, e.g. Catalan, Spanish and English>. Build their style fingerprint per language from their OWN sent messages.
Data: <the owner's message archive>. Example: a WhatsApp history export in SQLite, opened read-only (file:...?mode=ro, uri=True), with a table messages(chat_jid, from_me, timestamp, message_type, text_content, chat_name); use from_me=1 AND message_type='text'. EXCLUDE texts starting with "🤖" (sent by the agent from their account), texts starting with the agent's name (prompts to the agent), and the owner's self/assistant chats (chats where only they and the agent write). Detect language per message with simple heuristics (Catalan markers: "què","perquè","doncs","molt","també","avui","gràcies","bon dia","vull","però" ; Spanish: "que","porque","pues","muy","también","hoy","gracias","buenos","quiero","pero" with ñ/á; English otherwise). Sample at least 150 messages per language if available (prefer longer ones, >8 words, mixed DMs and groups).
Deliver (write to <the private folder that holds the owner's voice profile>/voice.report.md): per language: (1) typical length (median words), sentence shape; (2) greetings and sign-offs they actually use; (3) how they ask, thank, apologise, disagree, and give instructions (5 short paraphrased patterns each, with 1 short real example max 15 words, no names of third parties); (4) punctuation/casing habits (question marks, exclamations, lowercase starts, ellipses, emoji — which ones and how often); (5) contractions and formality; (6) recurring phrases/fillers; (7) non-native quirks they have (list them, but note: do NOT copy errors into drafts, only keep their plainness); (8) what they NEVER do (e.g. em dashes? bold? bullet lists in chat?) with counts. Include the counts you measured (e.g. "em dash in 0 of 412 messages"). Keep all example snippets short and strip any third-party names or numbers. Finish by proposing the habits block of a voice profile JSON (template: profiles/example.json in this skill).
Write your full report to that file and finish.
```
