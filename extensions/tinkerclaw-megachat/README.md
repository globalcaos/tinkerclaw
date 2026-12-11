# Mega-chat (`tinkerclaw-megachat`)

Each area of the Tinker page has a root chat, its mega-chat. The root chat works as a butler. It sends each ask to one of the area's other chats (its tickets), reads the result, and brings the owner its opinion. A question that only the owner can answer waits as a card on the panel of pending decisions at the top of the mega-chat. A per-area Gantt shows the work.

## What this plugin holds

| Part                                                                                                    | File                                              | Runs in                |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------- |
| Butler and ticket contracts, added to each turn of a root or ticket chat                                | `index.ts`, `butler-contract.ts`, `chain-role.ts` | the gateway            |
| The ticket tool: `sweep`, `list`, `open`, `send`, `read`, `wake`, `need add/drop/list`, `close`, `stop` | `cli/openclaw-ticket.mjs`                         | the agent's shell      |
| The panel's store and its HTTP API (`/api/pending*`)                                                    | `lib/pending-decisions.mjs`                       | the Tinker page server |
| Which tickets of an area work at the same time                                                          | `lib/ticket-coordination.mjs`                     | the ticket tool        |
| The per-area Gantt feed: publisher, plans, synthetic tests                                              | `gantt/` (read `gantt/AREA-FEED.md`)              | an owner process       |

The page itself (cards, report buttons, ticket heads, the Gantt button) is part of the Tinker UI. The Tinker page server (`scripts/tinker-prod-ui.mjs`) loads the store from this folder. It serves `/api/pending*` and `/api/gantt/area/*` only while this plugin is on in `openclaw.json`. It reads that setting again every 10 s, so a disable applies without restarting the page server.

Two parts stay in the host:

- `src/gateway/tab-chain-contract.ts` lets an area's root and its tickets write to each other. It uses the same rule as `butler-contract.ts`, because a plugin cannot import gateway code.
- The wake runs `skills/conversation-loop/scripts/wake-on-finish.mjs` from the TinkerClaw checkout. An installed copy finds that checkout from `OPENCLAW_TINKERCLAW_ROOT`, or from the bundled plugins folder. With no checkout, `send` stops with that message, and `send --no-wake` still works.

`scripts/openclaw-ticket.mjs`, `scripts/pending-decisions.mjs` and `scripts/ticket-coordination.mjs` are links to the files here. They exist because older chats and tools still use those paths.

## Install, switch, remove

In a TinkerClaw checkout the plugin is bundled and on by default; the mega-chat itself still starts only in an area whose mega-chat switch is on. If your config has a `plugins.allow` list, add `"tinkerclaw-megachat"` to it. To switch it:

```bash
openclaw plugins enable tinkerclaw-megachat
openclaw plugins disable tinkerclaw-megachat
```

On another OpenClaw install, use this folder or its packed archive. The plugin runs commands (the ticket tool starts the wake with `systemd-run`, and the contract can start the owner's `butler-master-sheet.refresh`), so the install scanner blocks a copy from outside the OpenClaw checkout until you pass its flag. Read the code first, then:

```bash
openclaw plugins install /path/to/extensions/tinkerclaw-megachat --dangerously-force-unsafe-install
openclaw plugins inspect tinkerclaw-megachat --json
openclaw plugins uninstall tinkerclaw-megachat --force
```

Restart the gateway after any of these. Uninstall deletes no data. These files stay in place:

- the area's decisions (`pending-decisions/` beside each desk file);
- the desk file (`~/.openclaw/data/tinker-ui-state.json`);
- the Gantt snapshots (`~/.openclaw/data/megachat-gantt/`).

## Tests

```bash
node --test extensions/tinkerclaw-megachat/lib/*.test.mjs extensions/tinkerclaw-megachat/cli/*.test.mjs
pnpm vitest run extensions/tinkerclaw-megachat/butler-contract.test.ts
python3 -m unittest discover -s extensions/tinkerclaw-megachat/gantt -p 'test_gantt_area_*.py'
node --test scripts/tinker-prod-ui.area.test.mjs
```

## Private data

This plugin ships code and synthetic tests only. It never ships desk files, decisions, the butler's master sheet (`butler-master-sheet.md`), Gantt snapshots or manifests, device enrollment, or credentials. They all live under the owner's `~/.openclaw/data`.
