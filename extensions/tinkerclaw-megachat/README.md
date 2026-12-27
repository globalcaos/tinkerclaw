# Mega-chat (`tinkerclaw-megachat`)

Each area of the Tinker page has a root chat, its mega-chat. The root chat works as a butler. It sends each ask to one of the area's other chats (its tickets), reads the result, and brings the owner its opinion. A question that only the owner can answer waits as a card on the panel of pending decisions at the top of the mega-chat. A per-area Gantt shows the work.

## What this plugin holds

| Part                                                                                                    | File                                              | Runs in                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------- |
| Butler and ticket contracts, added to each turn of a root or ticket chat                                | `index.ts`, `butler-contract.ts`, `chain-role.ts` | the gateway                       |
| The ticket tool: `sweep`, `list`, `open`, `send`, `read`, `wake`, `need add/drop/list`, `close`, `stop` | `cli/openclaw-ticket.mjs`                         | the agent's shell                 |
| The panel's store and its HTTP API (`/api/pending*`)                                                    | `lib/pending-decisions.mjs`                       | page server, gateway              |
| The Tasks panel's store: one board of task cards per area                                               | `lib/task-cards.mjs`                              | ticket tool, page server, gateway |
| The Tasks panel's HTTP API (`/api/tasks*`), one module for both servers                                 | `lib/task-cards-api.mjs`                          | page server, gateway              |
| The per-area Gantt route (`/api/gantt/area/*`), one handler for both servers                            | `lib/gantt-area-route.mjs`                        | page server, gateway              |
| The gateway's routes for a page the gateway serves                                                      | `gateway-routes.ts`                               | the gateway                       |
| An area's own standing text (`~/.openclaw/data/megachat-area-notes/<area>.md`), added to both contracts | `area-notes.ts`                                   | the gateway                       |
| Which tickets of an area work at the same time                                                          | `lib/ticket-coordination.mjs`                     | the ticket tool                   |
| The per-area Gantt feed: publisher, plans, synthetic tests                                              | `gantt/` (read `gantt/AREA-FEED.md`)              | an owner process                  |

The page itself (cards, report buttons, ticket heads, the Gantt button) is part of the Tinker UI. Two servers answer its `/api/pending*`, `/api/tasks*` and `/api/gantt/area/*`, with the same code from this folder:

- The Tinker page server (`scripts/tinker-prod-ui.mjs`), on the owner's machine. It serves them only while this plugin is on in `openclaw.json`, and reads that setting again every 10 s, so a disable applies without restarting it.
- The gateway itself, for a page the gateway serves (`/tinker/` of `tinkerclaw-tinker`, or a hosted agent whose page and `/api/*` go to the gateway port). These routes exist while this plugin is loaded. They want the house token, as Bearer or the door's `tinker_gateway` cookie, like `tinkerclaw-tinker`'s `/tinker/api/*`; the page sends its token as Bearer. They read the desk that `/tinker/api/ui-state` writes: `X-Tinker-Seat` picks `~/.openclaw/data/seats/<seat>/`, none picks `~/.openclaw/data/` (a hive, `TINKER_REQUIRE_SEAT=1`, refuses a seat-less request). The per-area Gantt stays closed unless the gateway runs with `TINKER_OWNER_AREA_HISTORY=1`, and then answers only the token holder with no seat. The gateway has no event stream for the page, so a new card shows at the page's next read (every 20 s, and when the window gets focus or shows again), not at once.

If another plugin already owns one of these paths, the gateway keeps that owner and logs an error for ours. The page server is a separate process on its own port, so it is never affected.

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
- the Tasks panel's boards (`task-cards/` beside each desk file);
- the desk file (`~/.openclaw/data/tinker-ui-state.json`);
- the Gantt snapshots (`~/.openclaw/data/megachat-gantt/`).

## Tests

```bash
node --test extensions/tinkerclaw-megachat/lib/*.test.mjs extensions/tinkerclaw-megachat/cli/*.test.mjs
pnpm vitest run extensions/tinkerclaw-megachat
python3 -m unittest discover -s extensions/tinkerclaw-megachat/gantt -p 'test_gantt_area_*.py'
node --test scripts/tinker-prod-ui.area.test.mjs
```

## Private data

This plugin ships code and synthetic tests only. It never ships desk files, decisions, task boards (`task-cards/`), the butler's master sheet (`butler-master-sheet.md`), Gantt snapshots or manifests, device enrollment, or credentials. They all live under the owner's `~/.openclaw/data`.
