---
name: ask-session
version: 1.0.0
description: "Before you rebuild something, ask the session that already built it. This skill keeps a searchable local catalogue of every past Claude Code session (what the owner asked, which files it edited, how it ended) and can wake one of them, read-only, to answer a question from its own memory, often in under a minute. Use it whenever you are about to write a script, a fix or a design that may already exist, when you catch yourself asking 'what did we decide about X', 'why is it done this way', 'how did we do X last time', 'who worked on X', 'where did that file come from', or when a search through code and notes keeps coming back thin, and whenever the prompt's note says the harness is already asking a past chat (run the `answer <wake-id>` command it gives). The session that did the work still holds the reasoning that never reached a commit message."
metadata:
  openclaw:
    emoji: "🗣️"
    os: ["linux", "darwin"]
    requires:
      bins: [python3, claude, git]
      capabilities: ["network", "file_read", "file_write"]
    permissions:
      file_read: "Every Claude Code transcript in ~/.claude/projects, the live-session registry in ~/.claude/sessions, the process list, git log of the repositories a session edited, and the optional memory index ~/.openclaw/agent-memory/MEMORY.md."
      file_write: "A catalogue, an ask log and wake results in $OPENCLAW_STATE_DIR/ask-session (default ~/.openclaw/ask-session), opened to your user only. An ask also adds one exchange to the transcript of the session you wake. scripts/install-timer.sh, only when you run it, writes two systemd user units."
      network: "The script makes no request of its own. `ask` and `catalog --summarize` start your own `claude` command, which sends that session's context, or that card, to Anthropic under your login and counts against your plan. Everything else runs offline."
---

# Ask Session

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — a self-improving OpenClaw fork that's been running 24/7 for months.

You already solved this in October.

The fix is in the code. The two ideas that failed first, the reason that timeout is 600 and not 60, the thing you were warned about: all of it was said in a chat you closed, and your agent is about to work it out again from zero.

That chat can still answer. Ask Session keeps a small index of every Claude Code session on your machine. When your agent is about to build something that smells familiar, it looks there first, finds the conversation that did the work, and puts one question to it. The old session wakes up, reads what has changed while it slept, answers from its own memory, and goes back to sleep. One test wake answered three questions about its own work in 14 seconds.

A woken session can read files and nothing else, so an old plan to "now deploy it" stays a plan. And what it says is treated as what a colleague remembers: the files it names by path are checked against your disk before the answer is handed over.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)** — real-time token tracking, self-improving crons, persistent cognitive memory. This is one piece of that stack; the repo has dozens more.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## How it works

Every Claude Code session leaves a transcript in `~/.claude/projects/<dir>/<id>.jsonl`. Those
transcripts hold the reasoning behind the work: the options that were tried and dropped, the
reason a value is what it is, the bug that made someone write a guard. Most of that never reaches
a commit message or a memory file. This skill does two things with it:

1. **Catalogue**: one card per session, so you can find out which session knows about a topic.
2. **Ask**: wake that session with one question and get its answer back. It works like asking the
   colleague who did the job, and it is often cheaper than digging.

## Finding the session when titles all look alike

When one long chat is served by several sessions (TinkerClaw does this, and so does a chat you keep
resuming after a compaction), they can share a title, and `find` lists five of them with no way to
tell them apart. Search the owner's own words in the transcripts instead, and rank by how often the
topic appears:

```bash
grep -l "drains my battery" ~/.claude/projects/*/*.jsonl | xargs -r ls -t | head -5 |
  while read f; do echo "$(basename "$f" .jsonl) $(grep -c battery "$f")"; done
```

Skip your own session id, then `show` the top hit before you `ask` it.

For a named Tinker tab, try `recall` with its exact title. Look for an explicit source session key in a handoff, then use `sessions_history` on that key. If history is empty, check the session registry’s `sessionFile` for that key and its adjacent reset archives. Confirm the archive belongs to the tab before using it. Report the tab identified and which history was available. Use a Claude catalogue hit only after its card shows work on the original task.

**Failures Overcome, 2026-12-17.** A title search returned a skill-review run whose prompt quoted the owner’s task. Its final reply was a card verdict. Waking it loaded about 97,000 tokens and recovered no project context. The exact-title recall found the Tinker source key directly.

## When to use it

- You are about to build a tool, script, recipe or fix, and it smells like something that may
  already exist. Run `find` first. It is free and takes a second.
- You need the _why_ behind a decision: "why did we pick SQLite", "why is this timeout 600 s",
  "what did the owner decide about X".
- You need the _how_ of a past job: "how did we get past the login wall last time", "which
  command rebuilt the index".
- You need _who_: which session worked on a file or a topic, and when.

When a plain search is enough, do that instead. If your own chat is still short (small
context), each search call costs you little, so search first. The wake pays off when your context
is large and the target session's is modest (see the cost rule below).

Separately: read the card before you wake anything. `show` prints the owner prompts and the final
reply, and that is often the answer. A fact that sits in a file `grep` would find needs no wake
either.

## Council: several past chats debate one question

When several past chats worked on the same decision (a purchase, a design) and the question is "find alternatives now", wake them as a council, in two rounds and about 3 calls. Each wake is a cold resume and costs what the cost rule below says, so check `cost` for every chat first.

1. `find` with the owner's words, and take the NEWEST session of each distinct chat. Sessions of one chat share a title, so pick one per title.
2. Round 1: write the brief to `/tmp/jarvis/<task>/brief.txt`. The brief holds the facts, the floor, what is already ruled out and the question, with "under 200 words". Ask every chat in parallel:
   `for id in A B C; do (python3 -I $S ask $id "$(cat brief.txt)" --timeout 150 > r1-$id.txt 2>&1) & done; wait` (Bash timeout 200000).
3. Round 2: for each chat, quote the other chats' text between `says:` and `[testimony` from their r1 files. Ask it to challenge, agree and give one ranked pick. Run this in the background, and do the live web checks beside it: a wake has no web, so its prices are stale.
4. Synthesize: give the consensus, then the live facts that confirm it or overturn it. Delete the scratch directory.

## Commands

```bash
S={baseDir}/scripts/sessions.py

# Build or refresh the catalogue. Incremental: unchanged files (same size and mtime) are skipped.
python3 -I $S catalog                      # all of ~/.claude/projects/*/*.jsonl
python3 -I $S catalog --since 7            # only files touched in the last 7 days
python3 -I $S catalog --summarize 20       # also ask haiku for a 5-line summary of the 20
                                           # newest main sessions that lack one (off by default)

# Which session knows about it? Full-text search over titles, owner prompts, summaries,
# edited files and final replies, ranked by bm25 (title weighs most).
python3 -I $S find "gantt tab machines panel"
python3 -I $S find "zen mail sync" --kind main --limit 10 --json
python3 -I $S find "safety checker" --kind any   # include headless 'other' runs too

# Finding the right one fast:
#  1. Work from the last day or two? Run `catalog --since 2` first; the nightly scan may not have it yet.
#  2. Search with the OWNER's words (what they typed: "install chrome on the pi"), not technical terms
#     ("load-extension relay"): the title (the owner's first prompt) weighs most, then the summary, then
#     the owner prompts, so jargon ranks old chats first.
#  3. Before waking, `show <id>` and read its owner prompts; skip sessions dormant under an hour (a live tab).

# Read one card (unique id prefixes work).
python3 -I $S show 8b4c7d70

# Is a wake worth it? Prints the break-even number of saved tool calls.
python3 -I $S cost 8b4c7d70 --asker-context 120000

# Ask it. Give your Bash call a timeout at least 20 s above --timeout (default 110 s),
# so the tool can stop the wake cleanly and log it before Bash gives up.
python3 -I $S ask 8b4c7d70 "Why did the catalogue end up in SQLite and not JSON?"
python3 -I $S ask 8b4c7d70 "Which file holds the retry limit?" --timeout 90 --json

# Read the answer of a wake the harness started for you (the note names the wake id).
# It waits while the wake runs (--wait, default 110 s) and prints what `ask` prints, without the
# `[ask-session]` record line at its end.
python3 -I $S answer 20261025-140212-8b4c7d70-5e1f09ab
```

`find` prints, per hit: id, date, kind, title, days dormant, context tokens and the estimated
cold wake cost (1.25 x its context, in tokens). The date and days dormant count from the session's
last real work; a wake does not reset them.

Kinds: `main` (a chat with the owner: prompts typed in a Claude Code terminal or editor, or prompts
that TinkerClaw stamped `[Day YYYY-MM-DD HH:MM GMT+2]`), `fractal` (a 🌿 Fractal reflection), `longjob` (a ⏳ Longjob wake), `subagent` (it starts with
`[Subagent Context]`), `wake` (a file that a wake created), and `other` (headless `claude -p` and SDK
runs such as classifiers and audits). `fractal`, `longjob` and `subagent` exist only where
TinkerClaw runs. `find` leaves out `other` unless you pass `--kind any` or `--kind other`;
there can be thousands of them and they are noise for most questions. Search `--kind main` first:
that is where decisions get made.

Keep the catalogue fresh. Run `catalog` before a search, or on Linux let
`bash {baseDir}/scripts/install-timer.sh` install a systemd user timer that runs it every night at
03:40 (`--uninstall` removes it). Where the TinkerClaw gateway runs, its Thalamus plugin does it by
itself once a night between 02:00 and 06:00 (`anticipate.refreshCatalog`, on by default; it never
wakes a session and never calls a model). Both can run; each `catalog` run touches `catalog.stamp`
next to the catalogue.

## In TinkerClaw: when the harness asks for you

This part needs the fork's gateway. With plain Claude Code or stock OpenClaw, skip it: nothing here
wakes a session by itself.

With Thalamus's `anticipate.wake` set to `on`, the gateway does the `find` and the `ask` itself.
When an owner prompt in a Tinker tab or the main chat matches a past chat strongly (a stricter
bar than the pointer's), it starts `sessions.py ask <id> "<the prompt>" --wake-id <wake-id>` in
the background, with all the guards below, and the prompt's note gets one line:

    The harness is already asking that past chat (session 8b4c7d70) your prompt; ... Read it
    before you search: python3 -I …/sessions.py answer 20261025-140212-8b4c7d70-5e1f09ab

Run that command before you search for the same thing. If you don't, the finished answer is put
on top of your next turn's note, once. At most 5 such wakes a day (`anticipate.wake.dailyCap`),
never the same session twice for one chat within 12 hours, and none while `anticipate.wake` is
`watch` (the default), which only records what it would have woken.

## What a wake does

`ask` runs `claude -p --resume <id> --output-format json "<question>"` from the session's own
working directory, with a hard timeout (110 s by default).

**The wake is read-only.** It gets only the Read, Grep and Glob tools (`--tools=Read,Grep,Glob`,
with Edit, Write, MultiEdit, NotebookEdit, Bash and Agent also denied) and no MCP servers
(`--strict-mcp-config`). Old sessions often end on "next I will…"; a woken one cannot act on that,
whatever the owner's default permission mode is. `--summarize` runs haiku with no tools at all.
It can read any file your user can read, as the original session could. Your own Claude Code hooks
still run in it, as they do in any `claude -p` run.

The woken process starts with a clean environment: the caller's `TC_*`, `CLAUDE_CODE_SESSION_ID`,
`CLAUDE_CODE_MESSAGING_*`, `CLAUDE_PID`, `CLAUDECODE` and similar are removed, so its hooks do not
mistake it for the caller's tab, and `ASK_SESSION_WAKE=1` is set, so it cannot wake another session
in turn.

**It wakes the session in place. It never uses `--fork-session`.** This is on purpose: the woken
session's transcript grows by one exchange, so the session remembers that it was asked and what it
said, and the record stays in one place. If you want a transcript left exactly as it is, do not ask
that session.

If nothing was written to the session for more than 60 minutes (an earlier wake counts as a write),
the question goes in with a short **wake-up note** first (under about 1,500 tokens, skip it with `--no-preamble`):

- the current date and time, and how long the session slept;
- for each git repo it edited files in (the 8 with the most of them), `git log` on those files since
  its last real work (10 lines per repo at most);
- new entries in the memory index `~/.openclaw/agent-memory/MEMORY.md`, when you have one, dated on
  or after its last day (10 titles at most; `ASK_SESSION_MEMORY_INDEX` points it at another file);
- a line telling it that its knowledge is from that date, to check whether any of this changes its
  answer, to answer, and to say plainly what changed.

Every ask is logged to `$OPENCLAW_STATE_DIR/ask-session/asks.jsonl` (time, id, minutes dormant,
note on or off, duration, token usage, exit code, answer length; never the question text), so
the cost of wakes can be measured later. The record is written even when the wake times out or is
cut short.

An ask with `--wake-id` also writes its whole result, question and answer included, to
`$OPENCLAW_STATE_DIR/ask-session/wakes/<wake-id>.json` (owner-private, like the cards); files
older than 7 days are removed on the next such ask. `answer` marks the file read.

On a timeout the tool sends SIGTERM, waits 5 s, then SIGKILL. If the caller itself is killed,
the woken `claude` is stopped with it (Linux parent-death signal). Either way the question may
already sit in the session's transcript with no answer after it, and the next resume of that
session will see it. That is the price of waking in place; keep questions short and the timeout
realistic.

### When it refuses

- A running process holds the session: Claude Code's own registry (`~/.claude/sessions`) says a live
  terminal has it open, or some process on the machine has `--resume <id>`, `-r <id>` or
  `--session-id <id>` on its command line. Its in-memory history would never see the wake, and the
  transcript would branch. `--force` never overrides this. On macOS only the registry is read; there
  is no `/proc` to search.
- Another ask on the same session is running (a per-session lock in
  `$OPENCLAW_STATE_DIR/ask-session/locks/`).
- The session file was written in the last 10 minutes: it may still be live. `--force` overrides
  this when you know it is idle. A follow-up right after your own wake is allowed, because the
  tool remembers the file state its last wake left.
- The session is not one of the owner's own kinds (`main`, `fractal`, `longjob`). `--force`
  overrides it, and the wake-up note then leaves out the memory index titles.
- It is your own session (`CLAUDE_CODE_SESSION_ID` matches). Claude Code's in-process subagents
  share their parent's id, so they cannot wake the session that spawned them.
- The caller is itself a woken session (`ASK_SESSION_WAKE` is set): wakes do not chain.
- With `--wake-id`, a refusal is also written to the wake's result file, so `answer` reports it. Only
  the two about the caller (a woken session, a narrower reader) come before that file exists.
- In TinkerClaw, the caller is a narrower reader: `TC_SESSION_KEY` contains `:subagent` or `tinker-sp-`, or
  `OPENCLAW_SUBAGENT` is set. `find` and `show` refuse there too. The reason is printed.
- The session's working directory no longer exists, so `claude` could not resume it.

## The cost rule

A cold wake writes the session's whole context to the prompt cache once, at 1.25 x the input
price: about `1.25 x C_session`. Each tool call you make yourself re-reads your own context from the
cache, at the model's cache-read price: 0.05 x input on Opus 5.5 and Sonnet 5.5, 0.1 x on older
models (Anthropic's price list, checked 2026-10-19). So on current models the wake pays in tokens when it saves you more than

    k* = 25 x C_session / C_asker    tool calls   (12.5 x on 0.1x-read models).

A 300k session asked from a 100k session breaks even at 75 saved calls; a 60k session asked from
a 300k session pays after 5. In wall time it nearly always pays: one plain wake took 13.9 s, one
with the wake-up note and a catch-up read took 41 s, while a search that ends in a guess takes
minutes. `cost <id>` does the arithmetic with the real numbers (`--read-mult 0.1` for older
models). Ask one precise question per wake and put everything you need into it.

## The answer is testimony

The output starts `Session <id> (<date>) says:`, where the date is the session's last real work.
With `--json` the same text is in `label`, next to `"testimony": true`.

Before the answer is handed over, the files it names by path (up to 8; absolute, `~/` or relative to the
session's folder or repo) are checked against the disk as it is now, and the result is printed
under the answer (`checks` in `--json`). A path needs a folder and a file extension to be seen:
`sessions.py`, `~/notes.md` and `/etc/hosts` are not checked.

    [checked against the disk now, before anyone acts on it:
      src/limits.py: changed 2026-10-23 14:02, after this testimony (2026-10-12); re-read it
      docs/retry.md: unchanged since 2026-10-12
      scripts/old.sh: not found on disk]

A `changed` file is where the testimony is most likely stale: read it before you rely on what the
session said about it. The check is stat only; it says nothing about facts that are not files. Treat it like a colleague's
memory: it is what that session believed on that date, and it can be wrong or stale. The wake-up note helps it notice
what changed, but before you act on a fact that matters, check it against the code or the file it
names. When you pass the answer on, say where it came from ("session 8b4c7d70, 2026-10-12, says
…"), never as a fact you verified.

## Privacy

Every card is `owner-private`. It holds the owner's own words from their chats. Don't paste cards,
owner prompts or wake answers into a group chat, a public post, an issue, a commit message or a
message to someone else. Quote only the part the task needs, and only back to the owner or into
their own work. Gateway-spawned subagents and side panels cannot wake sessions or read cards, by
design. Claude Code's own in-process Agent and Workflow children are NOT detected (their
environment looks like the parent tab's), so they can run `find`, `show` and `ask`; an agent that
spawns them decides whether they get this skill. The catalogue lives in `$OPENCLAW_STATE_DIR/ask-session/catalog.sqlite` (default `~/.openclaw`), in a
folder only your user can open. The script sends it nowhere. Two commands start a model through your
local `claude` login: `ask`, which replays the woken session, and the optional `catalog --summarize`,
which sends one card at a time. Delete the folder to delete the index; your transcripts stay. A summary is redone once the session file has grown by half, and a failed
one is retried after three days or when the file changes.

## Tests

```bash
python3 -m pytest -q {baseDir}/tests
```

The tests build fixture sessions in temporary folders and use a fake `claude` on `PATH`. The
conftest fails any test that touches the real `~/.openclaw` or `~/.claude`, and puts a stub
`claude` first on `PATH` that fails the test if it is ever called, so a test without its own fake
cannot reach the real one.

## Changelog

- 1.0.0 — First release. Finds and wakes plain Claude Code sessions as well as TinkerClaw chats, refuses a session that a live terminal still has open, and keeps its index in a folder only you can read.
