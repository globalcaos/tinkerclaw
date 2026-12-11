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
