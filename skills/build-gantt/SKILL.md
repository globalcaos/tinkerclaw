---
name: build-gantt
description: Draw a master-worker build as a Gantt chart (in Tinker the plan shows under its chat in the area's mega-chat Gantt; elsewhere the chart in the reply). Phases in colour by kind of work (conception, spec, build, review and integration, field test, manual), one lane per parallel unit with its build and review segments at their real times, folded idle gaps, a now line, and the remaining phases as dashed estimates on their own scale. In Tinker, `render` registers the plan so the mega-chat Gantt (button beside the mega-chat title) shows it under that chat; individual chats have no Gantt tab since 2026-12-11. Use it in EVERY master-worker loop, before each turn is sent to the worker and at each phase review, and whenever the principal asks how a build is going ("report progress", "where are we", "show me the plan", "gantt").
---

# build-gantt

Canonical path: `~/src/tinkerclaw/skills/build-gantt/` (the workspace copy is a link to it).

A progress bar says how much. This chart says what ran beside what, how long each piece
really took, which phase we are in, and what is still ahead. The principal asked for it on
2026-10-01: a progress report in the chat at every phase, before work goes to the worker,
shaped as a Gantt with coloured phases so the parallelism, the size of each task and the
sequence of phases (conception, spec, coding, a final visual manual) can be read at a glance,
not as a bare progress bar.

## When it runs

1. **Every send in a master-worker loop** (recipe `master-worker-coding`, Step 2): after the
   review, before `converse.mjs` sends the turn. Mark the phase being sent as `"status":
"next"` (or leave it planned), derive, render, and look at the PNG. In a Tinker chat that
   belongs to an area, the area's mega-chat Gantt is the chart: the block does NOT go into the reply.
   Put it in the reply only in a chat outside every area or on another channel (send the PNG).
2. **Every phase review**, with the phase's real lanes filled in.
3. **On request**: "report progress", "where are we", "show the plan". In a Tinker chat of an
   area, answer in words and point to the mega-chat's Gantt button; draw the chart in the chat only
   when the principal asks to see it there.

## The Gantt tab (Tinker) — retired 2026-12-11

**Do not look for a tab.** The principal ordered on 2026-12-09 that individual chats lose their Gantt
and every mega-chat has one. Since 2026-12-11 the per-chat tab is hidden and the plan a chat registers
shows under that chat in its area's chart (`AREA-FEED.md`). `render`, `attach` and `detach` still
register and drop boards exactly as below; the notes below describe the old tab and its board page.

Since 2026-10-05 the chart also lives in its own tab. The principal asked for a narrow icon-only tab
between master and worker, attached to the master and updated live from the running build. When the master of a chain runs `render` from a Tinker chat, the plan is
attached to that chat (`$TC_SESSION_KEY`) in `~/.openclaw/data/gantt-boards.json`. Within 20 s
an icon tab appears right after the master. It shows the plan as a live page that derives from the
workflow journals every 15 s (`gantt.py live`, in memory, the plan file is never written).

- Finished phases are folded, running and planned ones open. A click on a phase folds or unfolds
  it. A click on a lane opens what each unit was asked to do and what it reported (`gantt.py agent`).
- The tab belongs to the master's session. Closing the pair hides it and reopening brings it
  back. Deleting the master session drops the board. Releasing the chain hides the tab.
- The tab replaces the block in the chat. The principal pointed out on 2026-10-05 that the
  chat copy is redundant once the tab updates itself. At a send the master still
  derives, renders and looks at the PNG (the archive below keeps one per send), and the reply says
  in one line where the build stands, without the block.
- The tab follows the worker on its own when the plan has `worker_prompt_has` (see the plan file):
  a workflow the worker starts during a turn shows up under the phase being sent within 15 s,
  before the master writes its id in at the next wake. Without it the tab only moves the now line
  and the bars of workflows the plan already lists.
- `attach PLAN.json` gives a chat its tab by hand (another plan, another chat); `detach` drops it.

## The mega-chat Gantt: families, drift, routing, parallel work (2026-12-11)

The owner, 2026-12-11 18:13, asked to see how the butler keeps each ticket's subject, splits and
merges work, and runs sub-agents, with a colour per family. Spec of record:
`~/Documents/AI_reports/megachat-gantt-2026-12-09/SPEC.md` (change log). Feed contract:
`extensions/tinkerclaw-megachat/gantt/AREA-FEED.md`. Page: bible §5.8BP.

- **Colour = family, nothing else.** Families live in `~/.openclaw/data/megachat-gantt-domains/<area>.json`
  (`domains[].{id,name,color}`, 4 to 7 per area, the chart folds the rest into "Other"). State is the fill:
  done solid, running moving stripes, to do dashed outline, failed red edge.
- **Change a family by hand:** edit that file, keep the ids and colours of families that survive, and
  bump its `version` (the projection cache keys on it; without the bump the old ids stay). A rerun of
  `gantt_area_domains.py` spends a Claude seat: run it by hand, once per area, never on a timer.
  The Tasks panel reads the same file (`domains`, `lanes`, `asks`): tell its ticket when ids change.
- **Drift:** `segments[].domain` and `asks[].domain` carry the ask's family; the chart draws each piece in
  its family and a purity mark per ticket.
- **Strands** come only from records: sub-agents from `~/.openclaw/subagents/runs.json` (start, end,
  outcome; a run never closed is cut at its own timeout; anatomy has no row until a turn ends), long
  jobs from `~/.openclaw/canvas/documents/lj-*/state.json` (the timer unit passes `--longjobs`).
- **Known gap:** the butler's routing reason (`links[].reason`) has no record yet; it is computed in
  `lib/ticket-coordination.mjs` `route()` and printed by `openclaw-ticket plan` only. Split cards show the
  brief until `cmdSend` writes a marker the feed can read.
- **Check the live feed:** `python3 -I -c` over `~/.openclaw/data/megachat-gantt/<area>/today.json`:
  count `lanes[].strands` by `kind`, pieces with `domain`, `links` with `title`. Check the page with the
  shots script: `node tinker-ui/scripts/area-gantt-shots.mjs --out <dir>` (synthetic feed, 34 checks).

### The machines panel

The principal asked for it the same day: a small section listing the machines the project uses,
hidden when only this one is needed, showing live whether each connection is healthy, the resources
we use there, what the machine has free, and its current load. When the plan has a
`machines` list with at least one machine besides `"host": "local"`, the tab shows a Machines
section under the chart and a chip in its top bar ("4 machines connected", red with the names
when one is unreachable; a click scrolls to the section). No list, or only this machine: nothing
shows.

```json
"machines": [
  { "name": "Laptop", "host": "local", "role": "the worker", "dirs": ["~/src/product"] },
  { "name": "Bench", "host": "bench1", "role": "test runner", "dirs": ["~/runner"],
    "jobs": { "label": "runner", "name_label": "runner-target" }, "images": ["runner"] },
  { "name": "Gateway", "host": "lab-gw", "role": "every ssh to the lab goes through it" }
]
```

- **List every machine the build has used or may use, not only today's runners:** the ones taken out of
  rotation, waiting to be onboarded, or off the network too. Read the runner config AND its comments
  (`hosts.conf` names retired and pending machines there) and TOOLS.md. Reachable or not, the principal
  wants to see each one; the role line says why it is there and what we do not run on it.
- `host` is an ssh alias (`~/.ssh/config`), or `local`. The jump host comes from ssh's own config
  (`ssh -G`), so a machine reached through a gateway that is down says so.
- `dirs` are where our work lives on that machine. A process is ours when its working folder is
  inside one of them; our disk is `du -sk` of them, measured in the background at most every 10
  minutes (`du_max_age`) and cached on the machine. A machine with no `dirs` (a gateway) shows
  only its own load.
- `jobs` lists our running containers by label (`docker ps`), named by the `name_label` label.
  `images` adds those images' size to our disk.
- Each row: link (connected and round trip, or unreachable with ssh's reason, last reached and
  down since), uptime (amber when it restarted in the last hour), our runs, CPU temperature, then
  CPU, RAM, GPU and disk as bars split into us, everyone else and free, amber or red when
  the machine runs short. "Ours" is approximate: PSS memory, a half-second CPU sample.
- It polls only while the tab is open (every 15 s, one probe per machine shared by every page).
  ssh keeps one connection per machine for two minutes, so a colleague's desktop does not log a
  new login on every refresh. Link history lives in `~/.cache/gantt-machines/state.json`.
- `machines.py PLAN.json` prints what the panel shows, as JSON, to check it from a shell.

## The plan file

One JSON file per build, private, next to the charter (for example `<charter_dir>/gantt.json`).
The master owns it.

```json
{
  "title": "Product 2.0",
  "subtitle": "one line on where the times come from",
  "gap_minutes": 40,
  "future_share": 0.32,
  "phases": [
    {
      "id": "spec",
      "label": "Spec",
      "kind": "spec",
      "tasks": [
        { "label": "Questions answered", "segments": [["2026-09-30T06:15", "2026-09-30T08:33"]] }
      ]
    },
    {
      "id": "A",
      "label": "A · Foundations",
      "kind": "build",
      "workflows": ["wf_a8e2ad04-274"],
      "notes": { "A3": "one line shown in the lane's tooltip" },
      "tasks": [
        {
          "label": "Worker: pins, merges",
          "segments": [
            { "s": "2026-09-30T21:41", "e": "2026-09-30T21:50" },
            { "s": "2026-09-30T23:00", "e": "2026-09-30T23:12", "kind": "pause", "note": "reboot" }
          ]
        }
      ]
    },
    {
      "id": "C",
      "label": "C · Detection",
      "kind": "build",
      "status": "planned",
      "waits": "cameras back on the bench",
      "tasks": [
        { "label": "C1 config generator", "est_hours": 1.5 },
        { "label": "Integration", "kind": "review", "est_hours": 1, "after": "C1 config generator" }
      ]
    }
  ]
}
```

- `kind` is one of `conception`, `spec`, `build`, `review`, `field`, `manual`. The colours are
  fixed in that order and were checked with the `dataviz` validator on the dark card
  (`#241c14`): all pass, so never add a seventh colour; fold it into one of these.
- A segment is `[start, end]` or `{"s", "e", "kind", "note", "cut"}`. No `e` means running
  now. `"kind": "pause"` draws a grey hatch (a freeze, a reboot). `"cut": true` draws a red
  edge (killed before it finished). A segment that ends at the moment you write the plan takes
  that end from the clock (`date +%FT%H:%M`, or `datetime.now()` in the script that edits the
  plan), never a typed time: a typed end that runs a minute ahead of the clock is refused by
  the stamp guard and the whole edit does not run (2026-11-30).
- `workflows` lists the Claude Code Workflow ids the worker ran for that phase. `derive`
  reads their journals and each agent's own transcript and writes one lane per unit into
  `auto_tasks`: `build B3 recorder` and `review B3 recorder` become lane `B3 recorder` with
  two segments, at their real times. An agent that started, never returned a result and has
  been quiet for 10 minutes is marked cut. Lanes you write by hand stay in `tasks`.
- `worker_prompt_has` (top level) lists strings every worker prompt carries (a 2.0 build:
  `"You are the WORKER"` and `"sv2-build/charter.md"`). A workflow the plan does not list, newer
  than the newest one it does, whose Claude Code session opened with a prompt holding all of them,
  joins the phase marked `"status": "next"` (or `"next": true`). `live` adds it in memory, `derive`
  writes it into the plan. No key, or no phase being sent: nothing is added.
- A planned phase (`"status": "planned"`) gets bars from `est_hours`. Its tasks run in
  parallel from the phase start unless `after` names a task in the same phase. Planned
  phases follow one another after the last real work. A phase with `"with": "<id>"` starts when that phase starts
  (run it beside it), or now if that one has started already; a task with `"after_phase": "<id>"` starts when that whole phase ends. Start a
  phase as soon as its inputs exist: on 2026-10-01 this took the plan from 21 h to 15 h on the clock for
  the same 41 h of unit work. `waits` adds a ⏸ and a tooltip line.
- Times without a zone are local.
- Once a planned phase starts, drop its `status`, add its workflow ids and set `expect_until` (the worker's
  own deadline): running lanes then draw a dashed tail to it, a planned lane is dropped when a real unit
  with the same id appears (also across phases), and the phase's leftover lanes are scheduled from now.
  `not_before` holds a lane until a given time. A unit labelled `C1 build` or `build C1 …` lands in lane
  C1 either way, named after the plan's `C1 …` task. A split unit (`K36a:build`, `K36b:build`)
  gets its own lane, K36a, and retires the planned K36.
- At every send, re-size the running phase's leftover `est_hours` from what it has cost so far. A time-left
  that stays flat while the phase runs past its plan is a finding: say so in the reply beside the chart.
  On 2026-10-01 Phase C was planned at 3.5 h, passed 10 h, and its time-left did not move in 2.5 h of work.

## Commands

```bash
G=~/src/tinkerclaw/skills/build-gantt/scripts/gantt.py
python3 $G derive <charter_dir>/gantt.json      # fill lanes from the workflow journals
python3 $G render <charter_dir>/gantt.json --png /tmp/gantt.png > /tmp/gantt.block.md
python3 $G attach <charter_dir>/gantt.json [--session KEY]   # the chat's Gantt tab (render does it too)
python3 $G detach [--session KEY]
python3 $G live <charter_dir>/gantt.json > /tmp/gantt-live.html # the tab's page, to look at it offline
python3 $G agent <wf_id> <agent_id>                         # one unit: model, task, report
python3 ${G%/*}/machines.py <charter_dir>/gantt.json         # the machines panel's data (JSON)
```

`render` prints a ` ```html-render ` block: paste it into the Tinker reply. It leaves out the table view to stay small (about 35 KB
for 18 lanes and 6 planned phases); `--html` writes the full page with the table. Add `--collapse-done` for the reports after the first one in a build:
finished phases fold to their summary row and running and planned phases keep every lane. Keep one `--html` and
`--png` per send in the build folder (`<charter_dir>/gantt/<nn>-<phase>.html`) so every phase's chart can
be reopened later. `--png` also
writes a screenshot (headless Chrome). **Look at the PNG before you post the block**, every
time: the layout depends on the data, and a chart nobody looked at is not done. On WhatsApp
or any channel that cannot draw HTML, send the PNG instead of the block.

## Delivery check — inspect the reply, not only the chart

This applies when the chart is owed in a reply: no Gantt tab (another channel, a chat with no
board), or the principal asks to see it in the chat. Before sending, the actual reply must contain the generated `html-render` chart block, or a native markdown image at `/tinker/diagrams/<file>-chat.png` linked to the full PNG. For PNG delivery, follow `~/.openclaw/workspace/memory/knowledge/tinker-inline-diagrams.md`: copy to both public and dist, check HTTP 200, and LOOK at the served image. Never substitute `[embed ref=...]`, a hosted page reference, or a status card for the inline chart. A screenshot of the standalone page proves the chart exists; it does not prove the reply includes a renderable chart. Replay this check against the final reply text; an embed-only reply fails even when its referenced file exists. After a repeated missing-chart report, do not keep repeating markdown syntax checks: emit a direct `<img>` in `html-render`, then verify that the latest Tinker snapshot's `#messages` contains that image element. HTTP 200 and matching reply syntax alone do not establish delivery.

## How to read it (say this once to a new reader)

- Bar length is working time. Idle stretches longer than `gap_minutes` are folded into a
  hatched band with the gap's length under it.
- Real work and the plan have separate scales. The plan (dashed bars, `+N h` ticks) gets at
  most `future_share` of the width, so a long estimate never squeezes the work that happened. While
  nothing has run yet, it has the whole width.
- Bars side by side in time are work that ran in parallel; a lane's green part is its build,
  the amber part its review.
- "Estimated left" is clock time (overlapping bars count once); the unit work summed over lanes
  is in brackets. The gap between the two is the parallelism.
- The top row is the whole programme, one block per phase. "About N % of the estimated
  time done" counts real working time against real plus estimated time, both on the clock, so it moves
  when the estimates move.

## Failures Overcome

- **2026-11-14 — the SV2 Gantt tab did not show after the move to the Pi; two causes, found one at
  a time.** (1) The plan stayed under the laptop's build folder, and
  the page server dropped a board whose plan file was missing. Since `e3c14b87dc7e` such a tab draws
  greyed and its chart names the path; fetch the file from the laptop
  (over SSH), never guess other mounts. (2) With
  the plan back, the saved chain (`loop:chains` in `~/.openclaw/data/tinker-ui-state.json`) still
  named closed tab ids, so no master was open; the page heals that by session key since
  `f0e7360852e2`. A reply said the tab "should already be back" between the two, and it was not.
  **One call before any claim that the tab shows or why it does not:**
  `node ~/src/tinkerclaw/skills/build-gantt/scripts/tab_doctor.mjs [session fragment]` (read-only,
  under a second): plan, served board, saved and healed chain, the served page's fixes, the last
  page loads, and a VERDICT from the page's own `gantt-tab.ts` / `tab-chains.ts`.

- 2026-10-05: the turn-36 send carried the chart in the reply, though the real Gantt tab should update
  by itself. That was only half true. The tab
  redrew every 15 s, but from the workflow ids the master writes in at its wakes, so a running turn's
  units stayed off the chart until the turn was over. `worker_prompt_has` lets the tab find them, and
  the block left the reply. The same check showed split units (`K36a:build`) drawn as raw labels
  beside the planned K36; they now get their own lane.

- 2026-10-05, first machines panel: two machines were missing; every machine must be listed,
  reachable or not. The list was copied from the active
  rows of `hosts.conf`; one machine out of rotation and one not yet onboarded sat in its
  comments. Hence the "list every machine" line above. The same pass found the Jetson boards' GPU blank:
  JetPack 6's nvidia-smi answers [N/A], so the probe now reads the Jetson sysfs load first.

- 2026-10-05, building the Gantt tab: `derive` took 12.2 s on a 39-phase, 248-lane build, too slow
  for a page that refreshes every 15 s. It read every line of every agent transcript to find two
  timestamps, and ran one glob over `~/.claude/projects` per workflow (93 % of the time). It now
  reads each transcript's head and tail and walks the projects once: 0.41 s, the same 449
  segments. The live page also never writes the plan: a server-side derive that wrote the file
  would race the master's own edits.

- 2026-10-04: the gantt still did not reach the chat. The prior markdown-image syntax check passed but did not prove delivery. A direct image in `html-render` produced an `<img src="/tinker/diagrams/sv2-gantt-31-chat.png">` inside the live snapshot's `#messages`. Repeated delivery failures now require checking that destination element, not only reply syntax.

- 2026-10-04: the gantt chart was not shown. A status reply replaced the required chart block with `[embed ref="sv2-status-30" ...]`. The standalone screenshot had been inspected, but the inline-diagram procedure already forbade that delivery form. The delivery check now rejects the exact embed-only reply and requires the native chart block or served markdown image.

- 2026-10-01 22:34, a large product build: two planned lanes of a new phase, "I1 overview…" and "I2 a chapter…",
  vanished from the chart. A label's first token is read as a unit id, and Phase B already had real units I1 and
  I2, so the planned lanes counted as done. Give planned lanes of a new phase plain names, or ids no earlier phase
  used. In the same render, `after_phase` on a lane of a phase that is already running was ignored (a running
  phase schedules its leftover lanes from now): a lane that must wait for a later phase goes into that later
  phase.

- 2026-10-01, first draft: one linear scale for real work (14 h) and estimates (39 h) gave
  the plan most of the width and turned ten parallel Phase B units into slivers, the very
  parallelism the chart exists to show. Hence the two scales and `future_share`.
- 2026-10-01: date and hour labels collided on the axis, and three idle-gap labels ran into
  each other. Dates now sit on their own row, colliding tick labels are dropped, and gap
  labels are short and alternate between two rows.
