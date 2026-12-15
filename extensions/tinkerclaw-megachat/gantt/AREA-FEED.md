# Private mega-chat Gantt feed (v1)

This component supplies recorded history and planned work to the mega-chat chart. It is not a public archive. The package ships code and synthetic tests only, with no scheduled job and no enabled HTTP route.

## Publisher

Run `gantt_area_update.py` in a separate process as the owner. Its required inputs are `--membership` (private owner manifest), `--anatomy` (read-only anatomy SQLite), `--cache` (private local SQLite file), and `--out` (private snapshot directory). The manifest maps area IDs to `{name, root, members}`; each `members` entry maps a session key to `{title, parent, paths}`. Paths must be owner-approved transcript files. Keep this manifest current when lanes or files move. It is not bundled and must not be writable by clients.

Optional `--seed` points to the existing area record exports for initial reconciliation only. `--boards` supplies the board registration index and `--recovered` supplies recorded spawn links. The first run reads each approved file once to establish its safe offset; subsequent runs seek to that position and leave partial records for the next pass. Renamed files resume by inode. New timing rows and late duration updates are included. Cached lane projections avoid replaying the old records of unchanged lanes.

`--out` must be a dedicated private directory on the Pi. The service reads four independently atomic snapshots per area from `$HOME/.openclaw/data/megachat-gantt/<area>/<range>.json` only when explicitly enabled (`TINKER_OWNER_AREA_HISTORY=1`) and while the `tinkerclaw-megachat` plugin is on. Cache, manifest, exports, snapshots, credentials and enrollment configuration are not package assets. Do not copy them to test machines.

## Serving

The owner UI and phone door each default to off. Access requires both opt-ins, an active device credential, and an operator-verified device ID in the UI allowlist. The action header is not authentication. Hive and non-enrolled paired devices are denied. Changing enrollment or enabling the service is a separate operator action, not an installer or test action.

Plan durations are independent of dates. A calendar field is present only if recorded. Missing `planCoverage` means the registry could not be read; zero registered means absent, not a read error. The old worker Gantt endpoints are unchanged.

## Synthetic verification

- `node --test scripts/tinker-prod-ui.area.test.mjs scripts/phone-door/door.test.mjs`
- `python3 -m unittest discover -s extensions/tinkerclaw-megachat/gantt -p 'test_gantt_area_*.py'`

Synthetic tests cannot establish actual handset access. Verify the enrolled handset, signed-out denial, and paired non-owner denial before declaring a live rollout.

## Live service (2026-12-11)

`--live` builds the membership from the desk state on every pass (`gantt_area_members.py`): the area
book in `tinker-ui-state.json`, recorded spawns, and, for chats that ran on a Claude worker, that
worker's Claude Code logs, found through the bridge's session map. The owner's Pi runs it every 30 s
from a private systemd user timer; that unit is local configuration, not a package asset.
The code lives in this folder since 2026-12-11 (plugin `tinkerclaw-megachat`). The old paths
`skills/build-gantt/scripts/gantt_area_*.py` and `AREA-FEED.md` are links into it, so a unit whose
working directory is the old folder keeps running. Edit the files here, not through the links.

**Cues** (`segments[].cues`, additive to contract v1: `{kind, at, label, ref}`) are recorded only from
a result, never from an attempt: a git commit (its `[branch sha] message` line, or a `-q` commit whose
call succeeded), a merge (`merged into develop: …` or git's own merge line), a finished Tinker
rebuild (`✅ … rebuild done` from a `full`/`frontend` run, or a finished deploy longjob), a document
written (pdf, docx, pptx, xlsx, odt anywhere; md or html under `~/Documents`). Pictures published to
`/tinker/diagrams/` fill `pictures`. A cue sits on the piece whose time holds it, else the nearest
piece within two hours.

**Domains** come from `gantt_area_domains.py`, run by hand (it spends a Claude seat; never on a
timer). It writes `<domains>/<area>.json`, which the owner may edit; a rerun keeps every domain,
colour and assignment and places only new asks. New chats take a domain from their title keywords
until the next run. Colours: skill palette-gap against the Tinker backgrounds, text and reserved colours.

**Links**: a ticket prompt marked with its area's name is a `dispatch` from the mega-chat; a
mega-chat prompt carrying `⟦FROM⟧ <key>` is that ticket's `report`. Both are `evidence: record`.

## Burn queues (`--burn`, 2026-12-11)

With `--burn`, each pass also reads the burners' own queues (`gantt_area_burn.py`, read-only) and adds one
to-do lane per source that has ready jobs: `burn:gpt`, `burn:grok` (the lanes of `scripts/burn/lanes.py`) and
`burn:claude` (the token burner's `queue.jsonl` against `state.db`). Ready means what that burner would start
next: no result yet, or a `bad`/`error` result with fewer than 2 tries; the job a working tick runs is left out.
A lane is `kind: "ticket"`, `source: "burn-queue"`, no asks, no segments, so the chart draws it as a "Not
started" row with its jobs in TO DO NEXT. Items are `planned`, `unscheduled`, `estimateMs: null` (the queues hold
no dates or estimates) and carry `ref`, the job id. Area: the job's repository (`tinkerclaw`, `the-business` →
`business`); anything else goes to `tinkerclaw`. No lane is added when a queue is empty or unreadable. The
existing lanes, links and pending items are not touched. Test: `test_gantt_area_burn.py`.

## Additions of 2026-12-11 evening (still `contract: 1`, all additive)

**`asks[].domain`**: the family of that ask, by the same rule as `segments[].domain` (`domain_of`).

**Pieces from the transcript** (`segments[].evidence: "transcript"`): an ask that no timed (anatomy) run covers
but whose window holds assistant replies gets one piece, ask start to last reply: a Claude-worker turn still
running (its anatomy row comes only at the end), a turn cut by a gateway restart, an attempt a guard stopped.
`done` when a final reply (`stop`/`end_turn`) exists (the ask is then done too); `running` (`end: null`) when it is
the lane's last ask and the last reply is younger than six hours; else `cut` (a later ask came, or it is old).
Model and summary come from the replies. An ask a run covers gets no extra piece. Timed pieces have no `evidence`.
Test: `test_gantt_area_pieces.py`.

**`links[].title`** (reports): the report's title as the page folds it (`lib/pending-decisions.mjs` titleOf): the
first line of the answer's last `points` block, else its first heading, else its first plain line, markup off,
≤ 120 characters. Reply rows keep these candidates; the chat transcripts are read once more from the start when
`MESSAGES_VERSION` changes, so old reports get titles too. **`links[].reason`** (dispatches) is never set: no record
keeps the butler's routing reason (`openclaw-ticket plan` prints it, `send` does not store it). Test:
`test_gantt_area_links.py`.

**`lanes[].strands`** (present only when not empty): child runs that worked for the lane. `subagent`: a sub-agent
lane of the area whose parent is this lane (runs.json `requesterSessionKey`, else `chatSessionKey`, else the
session's `spawnedBy`), timed by its run record (`startedAt`/`createdAt` to `endedAt`, `outcome.status` ok →
`done`, timeout/killed → `cut`, else `failed`; no end yet → `running`, or `cut` at start + `runTimeoutSeconds`
once that has passed), because anatomy writes a row only when a turn ends; with no run record, by its own anatomy
rows; label = the run's label, else the chat title. `longjob`:
with `--longjobs <dir>` (the owner passes `~/.openclaw/canvas/documents`), each `lj-*/state.json` whose `session`
is the lane; `done/failed/stopped/running` → `done/failed/cut/running`; a `running` record not updated for six hours
is shown `cut`. A pass stats each record once and reads only those changed since the area's widest range began,
each at most once. Strands outside a range are dropped like segments. Test: `test_gantt_area_strands.py`.

`PROJECTION_VERSION` is 4: cached lanes are projected again once so they carry the new fields.

## Context events (`lanes[].contextEvents`, 2026-12-13, still `contract: 1`, additive)

Each chat's compactions and tool evictions, read by `gantt_area_context.py` from the existing events database
(`~/.openclaw/logs/events.sqlite`, read-only; `--events`/`--salt`, defaults with `--live`). Rows `compaction.run`
(only `label=completed`) and `context.evict` (only `label=tool-evict`); a lane is joined by `session_hash` (HMAC of its key with
`events.salt`). Never inferred from a token drop, and the two kinds are never merged. Item:
`{at, action: compaction|eviction, reason, before, after, beforeScope, afterScope, freed, unit: "tokens", estimated, kept, removed, recoverable}`.
Scopes: a compaction with `fields.trigger=cli-internal` (whatever its `reason`) has `beforeScope: "prompt"`, `afterScope:
"messages"` (the CLI's before counts the whole prompt, its after only messages); other compactions have both null. A
compaction's `freed` is always null: before minus after is not what it freed. An eviction has both scopes `"messages"` and
keeps its recorded `freed`.
`reason` is one word from a fixed list (`auto`, `manual`, the compaction triggers, `cache-cold`), else null.
`before`/`after` and recorded `freed` refer to context size, not billed tokens; `estimated` is their provenance. `kept`: `systemTokens`;
`removed`: compaction `toolResults` (count), `toolResultTokens`, `conversationTokens`, `injectedTokens` (`shed_injected`); eviction `toolResults`,
`trimmed`, `cleared` (counts), `tokens`. The `*Tokens`/`tokens` figures in kept/removed are always estimates.
`recoverable: true` only when the source says the transcript keeps the originals, else null. A missing figure is
absent or null, never 0. Only these allowlisted fields leave the module: no ids, hashes, labels or text.

Dedupe is by source row (id and time) per lane, so two events at the same time with the same figures stay two.
Known lanes read only rows above the saved high id; a lane seen for the first time is backfilled once. Presets
keep the events whose `at` lies in their window; the `all` window starts no later than a lane's first event.
An absent or unreadable source adds nothing. `PROJECTION_VERSION` is 5. The item shape has its own version
(`SHAPE`, setting `context_shape`, now 2): on a change every lane is backfilled once and its stored items are
rewritten in place by source row, so no duplicates; the next pass does nothing. Test: `test_gantt_area_context.py`.
