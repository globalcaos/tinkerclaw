---
schema: "kit/1.0"
slug: "master-worker-coding"
title: "Master–worker coding — a long build run by two chained tabs, one building, one reviewing"
summary: "Run a coding task that takes hours as a loop between two chained Tinker tabs: a worker model builds one phase per turn in its own worktree, and a stronger master model checks each phase against a charter, re-runs the tests itself, writes the next turn and ends its own turn, woken by the worker's finish. Works with the principal away."
version: "1.0.0"
owner: "globalcaos"
license: "MIT"
category: "coding"
subdivision: "orchestration"
tags:
  [
    "master worker",
    "master-slave",
    "master slave loop",
    "co-coding",
    "long coding task",
    "unattended build",
    "build while I'm away",
    "loop with the worker",
    "worker tab",
    "slave tab",
    "phase by phase build",
  ]
antiTriggers: ["review the paper", "one-line fix", "typo", "single file", "quick question"]
testedHarnesses: ["Claude Code"]
authoredBy: "jarvis-on-the-fly"
parallelism:
  groups:
    - [0]
    - [1]
    - [2, 3]
    - [4]
    - [5]
    - [6]
  notes: |
    One master review per wake, one send per turn. A turn fans out every unit whose inputs are merged,
    from as many phases as that covers (Step 2); the master's checks are independent reads and run
    together, and its full re-run overlaps the next send (Step 3).
params:
  charter_dir:
    {
      type: "string",
      description: "Private folder for the charter, turn files and status files (never the public repo).",
    }
  worktree:
    {
      type: "string",
      description: "The worker's own git worktree on a feature branch, with its own installed dependencies.",
    }
  wake_timeout:
    {
      type: "number",
      default: 14400,
      description: "Seconds the watcher waits for one worker turn.",
    }
---

# Master–worker coding

> The worker builds, the master checks. The master never trusts a report it has not re-run, and it never
> waits idle: after the send it works the pipeline in parallel, ends its turn when that work is done, and the
> worker's finish wakes it.

## Goal

Finish a long coding task (hours, many files, several phases) with review quality that does not depend on the
principal watching. The worker model does the volume; the master model (the stronger one) holds the plan,
catches what a builder misses at the edges of the live system, and keeps the record honest.

## When to Use

- A build with a plan already made (for example the output of `big-software-design-by-phases`), split into
  phases that each end in something testable.
- The principal will be away or only glancing in, and wants the work to keep moving safely.
- A cheaper or faster model can build, and a stronger one should review.

## When NOT to use

- A task that fits in one turn, or a single file: do it directly.
- Reviewing a paper: use `writing/papers/adversarial-review-loop`, the same loop shaped for referees.
- No plan yet: design first (`big-software-design-by-phases`), then build with this.

## Steps

### 0. Pair the tabs and write the charter

**Done when:** `loop-partner.mjs` returns `role: master` for this tab, a charter exists in `charter_dir`, and `charter_dir/gantt.json` exists with the phases and the real times so far and has been rendered once (`gantt.py render`), so the principal's Gantt tab is attached BEFORE the first send. A first send with no plan file shows him nothing.

The principal chains the two tabs in the Tinker UI (right-click a tab, **Set conversation slave**), or the master
creates the worker and the chain in one call: `python3 -I ~/.openclaw/workspace/scripts/slave-chat.py create "<label>" --master-model <own model>`
(skill `master-slave`: the worker runs one tier below the master, and each send carries Thalamus's effort for the
order; 2026-12-01). Resolve the
worker's session key with `loop-partner.mjs` (see `adversarial-review-loop` Step 0); never guess from titles. One call:
`node ~/.openclaw/workspace/skills/conversation-loop/scripts/loop-partner.mjs --session "$TC_SESSION_KEY" --json`
(the same folder holds `converse.mjs` and `wake-on-finish.mjs`; 2026-11-27 a master searched the repo for it and lost a call).

The charter is the worker's memory. It re-reads it every turn, and it is the only thing that survives a gateway
restart. It holds: the sources (plan, design, paper); the worktree and branch; the principal's decisions (apply,
do not re-ask); the **defaults taken while the principal is away** (the live system does not change, new code ships
switched off); a phases table (phase, deliverable, done-when; the last phase is the merge: in the principal's own repo a merge into its integration branch is pre-authorized, but into a product
branch someone else ships from it is the principal's go only, never the master's, and the charter says which);
the rules below; the **Speed tactics** below, copied in as rules; the reporting contract; and the master's
checklist for every wake.

**A decision that moves content names what leaves.** When a charter decision gives content a new home (a card
becomes a tab, a panel becomes a popup, a list moves to another column), the same decision names the old home and
says it is removed in the same phase, and that phase's done-when counts it: the old block's elements read 0 on the
page, and each datum shows once. A decision that only describes the new home is half a decision: the worker builds
the new home and keeps the old one, and its tests go on asserting that the old one is there. When the old home has
to stay for a time, the charter says why and the reply tells the principal. (2026-11-28: a charter moved a plant's
panels onto the map and the robot details into a card, and gave the old card under the map no fate; two turns went
live with both.)

**A picture of a machine is the principal's own, and the charter names its file.** When the charter asks for a
picture of one of his machines (a robot, a conveyor, a cell), it names the file the picture is made from: the CAD
drawing, the predecessor system's rendered pictures, the picture he already uses. It writes "none exists" only with
the places searched. The order is: his picture, made sharper or vector, plus the marks the new page needs. "Start
from X and draw our own in the vendor's class" orders a new look, and "the real proportions" with no drawing named
cannot be checked. The phase's done-when measures the result against the named file (length over width, the parts
that show) and puts the two side by side; a comparison with the vendor's sprites checks the style, not the machine.
(2026-11-29: a charter told the worker to start from the predecessor's small icon and to draw the fleet's own
vehicle "with the real proportions of the drawings", in the visual class of the vendor's sprites, to be judged
beside those sprites. It did not name the drawing. The worker drew a new look with stripes and lamps, and a card
drawing 2.18 times longer than wide against the real 1.83. The principal's CAD drawing, and the six sizes rendered
from it, were in the predecessor's `models/` folder; he asked for his own picture back.)

**A part of his machine carries the name his documents give it.** When a page names a part (a camera, a scanner,
a drawer), the charter takes the name from the principal's drawing or parts table and says which document. A name
made from what the part's output shows is a description, and it changes with where the machine stands. The charter
also takes the COUNT of a part from that document: a part the machine should have and the system does not list is a
finding for the page, not a smaller count.
(2026-11-29: a charter told the worker to name each camera "from what its picture shows". The rear camera is tilted
upward, so it became the "upward camera", and a robot whose front camera did not answer was shown as a robot with
one camera. The parts table already said front camera and rear camera; the principal corrected both the same day.)

**A place or a device of his plant is "not known" only after his documents were searched.** When a page shows where
a fixed thing of the plant stands, or lists which of them exist (routers, antennas, chargers, stations), the charter
names the drawing or table each fact is read from. A finding writes "not known", and a charter orders an estimate,
only with the places searched, and the plant's own documentation folder is the first of them: a supplier's list is
not the principal's drawing. The list of devices is counted against that drawing, and a device more or fewer is a
finding. An estimate that is still needed stays labelled as one, and each place carries its kind (measured, drawing,
assumed).
(2026-11-30: a finding wrote the places of a plant's road routers as not known after two of the supplier's lists, and
the charter built on it let the page estimate them from where the robots had stood. The list of routers it read held
one address that does not exist and lacked one that was alive. The principal answered that the routers stand along
the robots' route and that he had drawn them. His layout drawing, seven places marked by hand beside the robots'
corridor, was in the plant's documentation folder; the next turn fitted it to the map and corrected the list.)

The reporting contract separates two kinds of open question. **Decisions for the principal** are only the
ones he keeps: product, customer, money, safety, people. **Technical choices** go to the master, each with the
worker's recommendation, and the master decides them in the charter. A worker left alone escalates every
fork in the road to the principal, and a master that forwards them spends his attention on calls he delegated.

### 1. Give the worker its own worktree

**Done when:** `worktree` exists on a feature branch from the integration branch, its own dependencies installed,
tree clean.

Install the worktree's dependencies from the package store (`CI=true pnpm install --frozen-lockfile`, `uv sync`):
it takes seconds. Symlink a `node_modules` into a worktree only when nothing in the run calls the package
manager's install (a `make test` with a `deps` prerequisite does). pnpm treats a linked `node_modules` it did
not create as a folder to purge, and the folder it purges is the shared checkout's. The same holds for the
master's own re-run worktree.

Never let the worker build in the shared checkout. Other sessions keep work in progress there, and builds there
break them.

### 2. Send a phase, then end the turn

**Done when:** the Gantt is drawn and looked at, the watcher is armed, the turn file is sent, the worker is
running exactly one process, the Gantt is where the principal watches it (in Tinker the master's Gantt tab, not
the reply; on other channels the PNG in the reply), and the master either works the parallel track
below or has ended its turn.

Write the turn file in `charter_dir/turns/<nn>-<phase>.md`: corrections from the last review first, then the
phase.

**Start every worker turn in a fresh session.** Check the chain first (the `loop-partner.mjs` line of the block
below): a reset before that check empties the worker's tab for a turn that is then never sent (2026-11-28). Then,
before arming, reset the worker session
(`openclaw gateway call sessions.reset --params '{"key":"<worker key>","reason":"reset"}'`; the old transcript stays
on disk). **Check its answer before arming:** it must carry a new `sessionId`. A session the gateway still counts
as active (a turn that just ended, or an idle worker process you have just stopped) is refused after 15 s with
`UNAVAILABLE … still active; try again in a moment`. Wait a few seconds and retry; never send on a refused reset,
because the turn then lands in the old session with all its context (2026-10-01 23:52: the master stopped the idle
worker, reset at once, filtered the answer for a `sessionId`, saw nothing, and sent anyway). A resumed session drags
the whole build into every model call: on a product build each call
carried about 565k tokens resumed and 216k fresh. So the turn file opens with what to read, in order (charter,
the last status or progress file, the last pins and turn file), and never says "as before" without naming the
file. Past 8 MB the bridge would not resume the transcript anyway.

**Send every unit whose inputs exist, not only the next phase's.** Phases are a reading aid, not a queue: a
unit of a later phase that needs only what is already merged goes into this turn's fan-out, beside the
current phase. Leave for later only what spans units not yet built (a full translation pass, a test of every
screen). A track that waits on the principal (a spec that needs his answers) goes to him as early as
possible, because his time is the slowest resource in the build. A phase that cannot start yet is listed, not
used as a reason to stop: send the next unit whose inputs already exist, even when it only prepares a later
phase (a measurement, scaffolding, a watcher for the machine that is off). The loop ends only when the
principal says stop. (2026-10-03: the principal objected that a long-running task should not stop; an earlier review had ended the loop
while phases waited on him.)

CPU is the ceiling, not agents: agent units
mostly wait on the model, so fan them out freely. The machine that runs the principal's chat UI and the gateway is
not a test runner: whole suites go to the build's other machines first, a queue there is waited for inside the deadline, and
the master's own machine is the last fallback, pinned to a few cores at the lowest priority (`taskset`, `nice 19`; a
`CPUQuota` on a user scope is ignored unless the cpu controller is delegated). Never write "don't wait, use this machine" into
a turn. Tests get a **core budget**, not a suite count: the charter
names the most test processes allowed at once (pytest workers, Playwright workers, browsers; 12 of 16 cores on
the build laptop), and every suite runs parallel inside itself. "Two suites at once" let two
single-process suites use 1.4 of 16 cores while the worker waited. Timing tests (a latency bound, a real-time
rate) carry a marker and run alone after the parallel pass. If the project's suites cannot run parallel yet
(one shared database, one mock server), making them parallel is the first track of the next turn.

**Before the send, draw the Gantt** (skill `build-gantt`, `~/src/tinkerclaw/skills/build-gantt/SKILL.md`).
In `charter_dir/gantt.json`, add the workflow ids the worker ran since the last send to their phase, mark
the phase you are about to send `"status": "next"`, and keep the estimates of the phases after it current.
Then `python3 ~/src/tinkerclaw/skills/build-gantt/scripts/gantt.py derive charter_dir/gantt.json` and
`… render charter_dir/gantt.json --png /tmp/<build>-gantt.png > /tmp/<build>-gantt.block.md`. Look at the
PNG. In Tinker, `render` gives the master's chat its Gantt tab, which redraws itself every 15 s and, with
`worker_prompt_has` in the plan, picks up the worker's new workflows while the turn runs: the block does NOT
go into the reply (set 2026-10-05: the live Gantt tab updates itself, so the chart is not repeated in the
reply). The reply says in one line where the build stands. A feature the principal did not
name himself gets a plain gloss the first time a reply mentions it: what it is, who sees it, and whether it runs
anywhere yet. On a channel with
no tab, the PNG goes into the reply, every phase, never a bare progress bar. A plan without
a `gantt.json` gets one now: conception and spec from the build's own dated files, past phases from their
workflow ids, the rest as estimates sized on the phases already measured.

Then:

```bash
S=~/.openclaw/workspace/skills/conversation-loop/scripts
[ "$TC_SESSION_KEY" = "<master key>" ] || { echo "not the master tab: never arm from the worker"; exit 1; }
node $S/loop-partner.mjs --session "$TC_SESSION_KEY" --json | grep -q '"role": *"master"' \
  || { echo "tabs not chained: ask the principal to re-chain, send nothing"; exit 1; }   # a lost chain also loses the wake
# The clock, from `date` in this same call, never typed (write {{SENT}}, {{REPORT_BY}}, {{HARD_STOP}} in the turn file):
NOW=$(date +%s); hm() { date -d "@$1" +%H:%M; }
sed -i "s/{{SENT}}/$(hm $NOW)/g; s/{{REPORT_BY}}/$(hm $((NOW+9000)))/g; s/{{HARD_STOP}}/$(hm $((NOW+9900)))/g" <turn-file>
grep -qiE "hard stop[^0-9]{0,20}$(hm $((NOW+9900)))" <turn-file> \
  || { echo "typed or missing hard stop: the clock says $(hm $((NOW+9900))). Fix the turn file, send nothing"; exit 1; }
READY=/tmp/<build>-wake.ready                  # one file per build
systemctl --user is-active <build>-wake && { echo "watcher already running"; exit 1; }
rm -f "$READY"
systemd-run --user --unit=<build>-wake --collect node $S/wake-on-finish.mjs --watch "$WORKER" \
  --wake "$TC_SESSION_KEY" --ready-file "$READY" --timeout {{wake_timeout}}
for i in $(seq 1 240); do [ -s "$READY" ] && break; sleep 0.25; done
[ -s "$READY" ] || { echo "watcher not armed"; exit 1; }   # never send unarmed
node $S/converse.mjs --session "$WORKER" --say-file <turn-file> --no-wait --json > <turn-file>.sent.json
```

Then count the worker's processes in one call: `bash $S/worker-procs.sh "$WORKER" --wait 180` (exit 0 = one worker,
1 = none, 2 = more than one). It counts the `claude` processes whose `/proc/<pid>/environ` holds
`TC_SESSION_KEY=<worker key>` and prints each one's age and what feeds its stdin. A process fed by the gateway (stdin
under `$XDG_RUNTIME_DIR/tinkerclaw-workers/`) is a worker; one that reads a brief file on stdin is a helper lane the
worker started itself, which inherits the key: the script lists it as "other" and does not count it. Never write
this count by hand with `pgrep -f`: it matches the shell that runs it and the guard refuses the call. Do not match `--resume <session-id>` in the command line: file-transport workers
start without it and that count reads 0 while the worker runs. **A zero is not a lost send until the gateway has had
time:** on a loaded gateway the dispatch lags (2026-10-09: sent 19:24:46, the worker's first `llm_input` at 19:26:41, so a
60 s count read 0 and the master wrongly concluded the turn never ran). Count until the journal shows the worker's
`llm_input` or 3 minutes pass; only a zero after that, with no transcript, is a lost send. More than one working process is a twin: stop and
investigate before anything else. **After a gateway restart the count can read 2 with no twin:** the new gateway
adopts a mid-turn worker, lets it finish, then spawns a fresh worker for the next prompt and leaves the adopted one
idle (2026-09-30, J19). Check `readlink /proc/<pid>/fd/0`: a FIFO under a worker dir whose gateway pid is dead
cannot be fed, so it is a leak, not a twin. Step 3.3's test (one prompt copy, one reply chain) decides. **A real
twin** (two live processes, two prompt copies): stop the unit whose `$XDG_RUNTIME_DIR/tinkerclaw-workers/<unit>/meta.json`
reads `turn: null`, because the gateway no longer tracks it and its turn end wakes nobody. Then check every worktree
and branch it made, and tell the survivor by SendMessage (its `cc-socks/<pid>.sock`) that it owns the turn, so it does
not stand down for a dead twin's leftovers. **Count once before the send too** (the same script, without `--wait`): the principal may have typed in
the worker's tab between turns, and that turn's process stays alive after it ends. A process that is already
there before the send, whose `meta.json` reads `turn: null`, whose gateway pid is gone and whose last output
line is a `result`, is a finished leftover, not part of this send: read what it did (it may have committed
somewhere), then stop its unit so the count after the send reads clean. Then end the turn with one line to the
principal.
Never wait in the turn, never `--wait`, never spawn a subagent or a side CLI instead.

**A recovery send owes a fresh watcher (2026-10-04).** Before resuming a worker after a provider failure, restart or manual handoff, inspect the watcher itself. A watcher that already emitted `slave failed` has finished; it does not watch a later successful continuation. Re-arm and confirm the ready file before EVERY recovery send, including a continuation sent manually from the worker tab. At the next master status request, compare the latest worker completion with the latest charter review and next-turn sent artifact. If a completion is unreviewed and the worker is idle, review it and dispatch the next eligible unit now; do not report a long-running build as active merely because its last unit passed. Evidence: turn 29 completed at 00:40 after the watcher had reported failure; at 08:20 no turn 30 existed and the loop had been idle overnight.

**A wake can be lost while the master is busy (2026-11-27).** The watcher's wake is a prompt into the master's chat. When
it lands while the master is in the middle of another turn (the principal typed, a long job reported), it can be dropped,
and the watcher has already exited. So every master turn that was NOT started by the watcher ends with one check, whatever
the turn was about: `systemctl --user is-active <build>-wake; ls -t charter_dir/status | head -1`. Watcher inactive and a
status file newer than the last line of the review log means the worker finished and nobody reviewed it: review now
(Step 3) and send the next turn in this same turn.

**A lost chain does not stop the build (2026-11-28).** When the block above answers "tabs not chained" and the
principal is away, the turn still runs: as ONE long job outside the gateway, with the turn file as its brief (in
this house `run-briefs.sh` under `longjob`, on the worker's model, its end waking the master's chat). Nothing is
sent to the worker tab and its session is not reset, so the turn has exactly one worker; this is the only case
where a side CLI stands in for the worker tab. The turn file's first lines say how it runs (no watcher, no tab; the
status file is still owed), the review log records the change, and the reply asks the principal to chain the tabs
again. **Ask the chain again at every later wake before saying it is lost:** the list can come back without a
word (a chain missing at 23:10 was in the file again by 01:10, and the 01:06 reply still called it missing).

**A turn that cannot be sent waits on its blocker, not on the principal (2026-11-29).** When the send is held for
something that can change without him (the seat's week is full, a login is signed out, a model does not answer its
proof, a machine is off), the same turn does three things. (1) The master decides what runs when the blocker
clears and writes it in the review log: which model and which seat build a turn is a technical choice (Step 0),
not a question for him. (2) It arms a watcher ON THE BLOCKER: a long job that repeats the check, wakes the
master's chat when the check passes, and wakes it anyway when its time runs out (in this house `wait-until.sh`
under `longjob`, with `seat-has-room.sh` as the check for a seat; both in `~/.openclaw/workspace/scripts/`, the
one call is in the first file's header). (3) The reply's first line says the turn is NOT running, what it waits
for, that it starts by itself, and what he can do to start it sooner. A question may ride along. It is never the
only thing that can restart the build, and a question asked late at night holds the build until he is back. At
that wake: read the blocker again, then run the block above. The check that ends every master turn (the lost-wake
paragraph above) asks this too: is a turn file written and not sent, and does its blocker still hold?

**Then work in parallel, never sleep (principal, 2026-10-02).** A worker turn takes hours. After the send the
master uses them on what makes the next turns faster or safer: test machines and runners, test speed, the next
phase's inputs, the review checklist, platform defects in their own tab. Three limits: never touch the worker's
branch, worktrees, lock or turn files (prepare changes elsewhere and hand them over in the next turn file); never
take the CPU, memory or test stacks the worker's charter budget counts on (use other machines, or tell the worker
in the next turn file what moved); never poll the worker (the watcher wakes the master). Log what the parallel
track did in the review log, and end the turn when it is done.

### 3. Review at every wake

**Done when:** every claim in the status file is re-checked by the master, the review is logged in the charter, and
the next turn is sent (Step 2) or the loop is stopped.

0. **The status file marks the end of a phase, not the wake.** No status file means the worker's turn ended
   mid-phase (a background job finishes later): re-arm, send nothing, end the turn. **But a notification to an idle
   worker can be lost** (bug-log `monitor-notify-idle-session-lost`): when the worker's last message says it is
   waiting for a background job (a Workflow, a Monitor) to wake it, nothing may ever wake it, or you. Send a short
   continuation instead: wait inside this turn on the report files, then carry on. Each wait call is the full
   590 s, because every call re-reads the whole context (167 loops of about 500k tokens on 2026-10-01), and the
   loop also ends when the job's holder process is gone (`kill -0 <pid>`): report files alone never say the job
   died (a dead holder went unnoticed for 43 min). That send resumes the session
   in a NEW process beside the one holding the job, so two processes are expected: the holder (`turn: null`, its
   job still streaming) and the new tracked one. Stop only an untracked newcomer (a gateway retry), never the
   holder, or the job dies with it; tell both by SendMessage which one merges. Prevent it in the charter: a worker
   never ends its turn while something it started still runs. **Exception, a gateway restart:**
   it gives the worker a fresh session that never read the charter. If the tree is clean, the phase's commits are
   there and the worker says it is done, verify it yourself, accept it, and ask for the status file first thing
   next turn. **Exception, a killed turn:** if the worker's last message is an "interrupted" error (SIGTERM, the
   gateway's run limit) and no process of the worker is left, nothing will finish later, and a silent re-arm
   stalls the loop until the watcher times out. Read where it stopped (its worktrees, the workflow journals) and
   send a continuation turn. **Exception, a provider quota:** if the worker's last message is a weekly or rate
   limit (Claude: "You've hit your weekly limit"), stop every extra worker on that session (the gateway retries
   the same exhausted provider), keep any uncommitted worktree, write the pause into the charter and tell the
   principal. Do not move the worker or the master to another provider family: the loop pauses until its own
   provider answers again, unless the principal names a substitute himself. Paid extra usage on the same provider
   is not a limit: keep going. On resume, the first turn re-checks, with that provider, whatever another model
   built in between (2026-10-05). The master shares the limit: a wake that lands on it is refused, not received.
   Since 2026-10-09 `wake-on-finish.mjs` waits for the reset when the worker's turn ended on a limit, and sends the
   wake again when the master's answer to it is a limit envelope (`test-wake-limit.mjs`). Before that, the five-hour
   window ran out at about 19:30 and refused the worker, the restart notice and the watcher's wake; nothing woke
   the master after the 20:30 reset and the principal had to nudge at 20:53. Tell the worker the run limit in the charter, plan turns to end well inside it, and
   write it into every turn file as clock times computed when you send: report by send + 2 h 30, hard stop by send +
   2 h 45, the gateway's cut at send + 3 h. The send block in this step fills the three times from `date` and refuses a turn file whose
   hard stop is not send + 2 h 45 by that clock (until 2026-11-28 this line named a send script that did not exist). Then
   give it a progress file to write when it has to stop mid-phase at a clean point. That stop includes its own
   Workflow: stop it by id (TaskStop) and check its processes are gone before writing the file. A Workflow lives as
   long as the worker process, not the turn. If one is still running at the wake anyway, the send's unit stop ends
   it: check its pids are gone right after the send, and trash the temp folders it left. The same holds for a
   Workflow the MASTER runs (a paper, a review): a gateway restart carries busy chats over but replaces an idle one,
   and an idle master tab with a Workflow in the background counts as idle, so the Workflow dies (2026-10-03 07:25,
   the paper's assembly step). Wait for it inside the turn, in 560 s calls, and at any wake where it shows as
   stopped, relaunch it with `resumeFromRunId`: finished agents come back from the cache.
   **Size the turn to the usage window, and write the width into the turn file (2026-10-09).** Master, worker and
   every unit share one subscription window; when it runs out, every unit in flight dies and so does the master's
   chat. Before the send, read it (`python3 ~/.openclaw/workspace/scripts/claude-usage.py`: `five_hour`, its reset
   time, `extra_usage`) and write into the turn file how many agents may run at once until the reset (seven Opus
   units moved a five-hour window about 1 % a minute), the width after it, and the level at which the worker starts
   nothing new and writes its progress file (85 %). The master's own planning turn counts too: on 2026-10-09 the
   26-minute master turn that wrote turn 48 (66 calls, 12.5M tokens sent) ran while the window went from 21 % to 34 %.
   Width = (100 − `five_hour` %) ÷ minutes to its reset ÷ 0.15, with the master and the worker counted as one unit
   each (turn 48 measured about 0.15 % of the window a minute per unit). **The week (2026-10-10, ruled 2026-10-12).** The same call prints `seven_day` and its reset. The principal runs TWO Claude 20x
   seats with different weekly resets; spending the active seat's week is fine,
   the other one takes over. So: no weekly stop level in turn files and no pause between turns for the week. Only the five-hour
   width and its 85 % stop bound a turn. When a worker or the master hits a weekly-limit error, the CLI moves to the other seat
   (on 2026-10-09 a re-login, not automatic): say so in one line, move it if you can, else ask for that one step, then resend.
   The principal confirmed on 2026-10-12 that exhausting the active seat is fine, because the other seat has a fresh
   7-day budget.
   **A wake you armed on the live state comes before the worker's report (2026-11-30).** When the principal waits
   to see a change, the master may arm its own watcher on the live server and review the live page as soon as the
   change is there. The worker is then still inside its turn: its status file is not written, and its branch is
   already ahead of live. Review the live page by your own acts, as the rest of this step says. Then, before you
   send a finding or tell the principal what is "not done", read what the worker already holds past the live
   commit: `git log --oneline <live commit>..<the worker's newest branch>`, and any status file newer than your
   last line in the review log. A finding those commits cover is not sent, and in the reply that work reads
   "built, not live", never "ordered". Look for the status file once more right before the reply: it can appear
   while you review.
1. Read the status file. **Do not re-run the suites the worker already ran on the same tip.** The worker's
   final-run logs are saved outside `/tmp` and start with the SHA they ran on: check that SHA is the tip you
   accept, compare the counts with the status file, and re-run alone (as a longjob) only what was red,
   timing-flaky, or changed after the worker's run. A full re-run of five suites on an unchanged tip costs
   20 to 40 min and, run beside the next worker turn, produces load failures instead of evidence (2026-10-01:
   two timing tests the worker had passed failed at load 42). Do the cheap checks (status file, git, AI lines,
   nothing running, prompt copies, screenshots), then send the next turn. A red targeted re-run becomes the
   first unit of that turn, by SendMessage to the worker's socket, never as a second chat prompt. `git log` and the diff stat
   since the last phase, with THREE dots (`git diff --stat <integration>...HEAD`, from the merge base): two dots
   also list every commit the integration branch gained since the cut, reversed, as if the worker had made them. Spot-read new code against the charter's lines not to cross. `stat` every claimed artifact.
   Open the screenshots behind every UI claim and check each shows the loaded screen: a spinner, "Loading…",
   "Connecting…" or an empty frame means the test took its picture too early, and a manual built from it
   shows nothing. The fix is a capture helper that waits for the screen's own content and fails on a spinner.
   **A picture is one window of the page.** For a phase that adds, moves or removes a block, look below the
   window's edge too: list every scrolling area that hides content and open a picture with those areas at their
   end, on real data, with the system's connection on. A whole-page capture is not enough where the columns
   scroll inside a page that is exactly one window high: it returns the same picture. A picture of a switched-off
   page (a "connection off" card) shows nothing of the page and is not evidence for it. Then read the page for
   the same data shown twice. (2026-11-28: an old card stood under the map through two reviews; the picture
   taken of that very page shows none of it.)
   Then run the EXISTING suites of every live file the phase changed, not only the worker's new tests: the worker names
   what it wrote. A red there is compared against the integration branch's tip in a scratch worktree before it is
   blamed on the branch; if the tip is red too, fix it on the integration branch, and the worker merges it in.
   The linter works the same way: the integration branch is not lint-clean, so a raw count says nothing. Run the
   repo's own lint command on the changed files in both trees and count only what the branch adds, by file and rule
   (2026-10-06, Jev: develop gave 223 on the same files, the branch added 29, all `curly` plus one spread).
2. Check the live side is untouched (config and cron files' mtimes, no data folder created, nothing enabled), and
   that nothing the worker started is still running (units, mock servers, background shells).
3. Count prompt copies in the worker's transcript by `type == "user"` lines only. A plain `grep -c` also hits the
   queue and last-prompt bookkeeping lines. One copy and one reply chain means no twin, whatever the process count. Pick the
   worker's transcript by time and session, never by grepping the turn file's first line: the master's own
   transcript holds that line too once the master has read the file, because a tool result is a `type == "user"`
   line (2026-10-01 21:06: the master's 5.6 MB transcript showed "2 copies"; the worker's fresh one held 1).
4. Log one line in the charter's review log with `review-log.sh <charter> "<text>"` (the folder of
   `loop-partner.mjs`): it stamps the line from the clock and refuses a text that starts with a date or a time of
   its own. A wake checklist kept outside this recipe (in the charter, in a memory note) names this command in
   its log step: a session that starts without the recipe open follows that checklist, and "log the review" alone
   gets a `printf` with a typed time (2026-11-30). Then write the next turn. The time in
   a log line or a block header is generated by the command that writes it (`$(date +%H:%M)`, `datetime.now()`);
   a literal in that command is a typed time, even when `date` ran a minute before (2026-10-03 01:12: a block and
   a log line stamped "01:20", eight minutes ahead, the third such slip). A rule
   decided in the charter at this review that would serve any build (a speed tactic, a review check, a safety
   line) goes into this recipe in the same review, with the number that justified it: the charter dies with the
   build, the recipe runs the next one.

**Scope that arrives while the worker is mid-phase** (the principal adds to the spec): never send it into the busy
worker, because a second prompt on a running session is how twins start. Change the charter (sources, a dated
decision, the phase rows the new scope lands in), write `turns/pending-<nn>.md` for the next turn to open with, and
make sure the charter's wake checklist tells whichever master session reviews next to prepend it.

**A correction to the unit the worker is building right now is the exception (2026-11-30).** When the principal
corrects the very thing in flight (he looked at the page before the turn was live), holding it for the next turn
ships the wrong thing first. Write his words and the amending rule into the charter, then tell the running worker by
SendMessage to its local session, never by a second chat prompt: what changes, what stands, the new clock. The local
session is the newest CLI session the bridge holds for the worker's chat, matched to the live process that has it
(`~/.claude/sessions/<pid>.json`); check that its transcript holds the turn file's first line before you send. On the
home setup one call does the lookup: `slave-chat.py local <workerKey>`. New scope in the same message of his (another
view, another feature) still waits: charter, findings, the next turn file.

**Find each asked-for thing cold (2026-11-29).** For every thing the principal asked for by name in the phase under
review (a button, a switch, a panel, a field), open the full-window picture and find it the way he will: without the
source, and without knowing where it is. A control is there only when it LOOKS like a control: a border or a fill, and
an icon when there is room. Text with no border, no fill and no icon is a caption, however well its click test passes.
Do this for every named item of his request, not only for the one the last correction was about. A miss goes first
into the next turn file; when the repair is two files, the master makes it at once and puts the rule into the charter.

**An asked-for look is judged on the view the page opens with, and at every preset (2026-11-30).** When the phase
under review changes how a page looks (a background, a colour scheme, a layout), open one picture per view the page
offers, the opening view first. For each, say what a stranger sees first: which stripes, blocks and lines, and in
which direction. Then list what sits on any new layer (rails, bars, neutral fills) and look at each against the
layer's darkest tone. A picture that shows the asked-for thing somewhere is not the test; the strongest shape in the
opening view is. Before go-live, try the change on the live page in a test browser (for OrbisMove:
`fleet/preview.sh` in the build folder). The steps are in recipe `visual-feedback-loop`, Step 5.

**Like items are compared with each other (2026-11-30).** When a picture shows several items of one kind (six
battery modules, four robot cards, the rows of a table), read them side by side and list, for each item, the lines
and parts it carries. An item that lacks what its neighbours show (a bar, a number, a unit), or prints a dash where
they print a value, is a defect on the page, whatever the reason in the data. The reader cannot see the reason and
reads the item as broken. The master knowing the reason is the trap: an oddity it can explain is the one it passes.
The test for any oddity in a picture is whether a reader who knows nothing of the data would see a fault. The repair
is never a guess: show in the same place what IS known (a floor with its sign, a band, a value computed from the
others and marked as computed), and say why it differs in the item's own text and in its mouseover. Then read the rule
that made the hole: a rule that forbids filling a value with a guess must also say what stands in its place.
The repair LOOKS like its neighbours: the same shape, the same fill, the same lines. What differs is said by a sign
in the item's own text (`≥`, a range) and in its mouseover, not by a drawing style of its own: stripes, a hatch or a
legend line under the picture are the master's improvement on a request that said the item must look like the rest.
And the picture is one surface of several: open the mouseover or detail card of the odd item beside a neighbour's and
count the rows, and do the same in every list that names the items. (The first order for the missing bar asked for a
striped one, and no review had opened that module's mouseover, which had four rows where its neighbours had twelve.
The principal reported both before the first repair was live.)

**A fault state is rendered and read before it ships (2026-12-01).** A page that shows the state of a machine also
shows its faults, and a healthy lab never draws them. For a phase that shows state, list every fault text the code can
print: grep the page's text tables and the server's notes for give-up words (`not found`, `unknown`, `not
understood`, `no encontrado`, `desconocido`, a code with no words). For each one, open a picture of the page in that
state, made from a fixture when the lab has no such fault today, and read it as the person standing at the machine:
does it say what is wrong and what to do next? A give-up text on a fault path is a defect, not a fallback. Its usual
cause is a finding that says "not found" after one place was searched. Read that finding's own "Next:" line and
search those places first (every database of the system, not one pod's files); what is still unknown after that goes
to the principal as a question before go-live, never onto the page as a text. (A robot card went live with an alarm
code and the words "text not found". The finding behind it had searched one pod's files and named two more places to
look, and nobody looked. Every review had opened pictures of healthy robots. The texts, 485 alarms with a cause and a
solution, were in another database of the same system.)

### 4. Final testing on what the merge will produce

**Done when:** the integration branch is merged into the feature branch, the suites pass on that tree, and
`scripts/deploy-worktree.sh --sha <tip> --dry-run` exits 0.

Merge the integration branch in first, so the last phase tests what the merge will produce. Pass `--sha`,
because without it the dry-run builds the integration branch, not yours. Host long jobs on a `systemd-run` unit
with `PATH` passed through, and wait in the foreground with bounded waits (≤ 590 s per call, repeated). Any live
external call (a paid judge, an API) runs on synthetic cases only, with a spend cap written in the turn file.
Misses that need a wording or threshold change go to the principal as decisions; code defects get fixed.

**Plan the fix turn from the start.** The charter's phases table carries a fix phase after final testing (H2 / G2):
both builds run with this recipe needed one, because live calls find what mocks cannot (J11 2026-09-29: replay
without its command, raw scores against whole-number cut-offs; J19 2026-10-01: fractional scores, reads that threw on
missing fields, true/false answers with no confidence). Budget the live run for two passes, before and after.

**Start the feature switched ON from the built `dist` once, before calling it done.** A feature that ships off
is inert by design, so every gate (tests, the dry-run, the inert comparison) passes with it never loaded. Build
with `--keep-worktree`, then load it enabled from that `dist`: missing data folders, hook scripts or assets only
show there.

**Run it once as a fresh clone without our keys.** Start the built `dist` with every private key unset
(`TYPESAFE_API_KEY` for Jev, any model seat or API token the feature reads) and a fresh state folder. The feature must
stay dormant: zero calls to the keyed service, zero error lines in the log, one status line that says what it needs.
Then add a key (a mock endpoint is enough) and see it switch itself on. A build that only ever ran on this machine
has proven nothing about what the public fork ships.

### 5. Merge and clean up

**Only on the principal's go when the target is a product branch another person ships from** (Step 0). Planning the
merge is not deciding it: the charter's phases table names who gives the go.

**Done when:** the branch is merged into the integration branch, its content is proven there, and the branch,
worktree and backup refs are gone.

Check the shared checkout **before** promising the merge: `git diff --cached --name-only` must be empty, because
`git merge` refuses while anything is staged, and no file the branch changes may be dirty with someone else's
work. A file staged with its working copy equal to `HEAD` is a phantom left by the pre-commit formatter after a
pathspec commit: `git restore --staged -- <path>` clears it losslessly (prove `git diff HEAD -- <path>` is empty
first). Real foreign work is the principal's to commit or drop. Never stash it, and never commit it as your own.
Strip any AI co-author trailer from the branch before merging: back up the tip in a ref, filter only
`<integration>..<branch>`, and prove the tree is identical, with the same count, authors and dates.

### 6. Report

**Done when:** the principal has one message with the phases done, what was re-checked, the defaults taken while
he was away, the decisions that are his (one line each, pointing at the status file that holds them), and the
merge and delete status stated plainly.

## Speed tactics

Measured on a product build (2026-10-01, the principal's review of its first 20 hours): building units
took 51 %, end-of-turn integration and test runs 27 %, incidents 11 %, setup and review 11 %. The model was not
the bottleneck; serial and repeated testing, waiting at full context and late integration were. Every charter
takes these tactics at Step 0, and the first phase builds the test environment to fit them: that build ran
20 hours on single-process suites before a turn went to retrofitting them.

**The test environment, built this way in the first phase:**

- Every suite runs parallel from day one. Unit tests under xdist. Integration tests with one database per
  worker (a Redis index, a MariaDB schema, an SQLite file) and the few tests that share one external service in
  a `serial` group. Browser mock tests with several Playwright workers, one mock server per worker on a free
  port. A suite that cannot run parallel is a defect of the test environment and is fixed first. Measured on
  product build after its speed phase: integration 28 min down to 7 min 48 s, browser mock 11.5 min down to 4.
- Timing tests (a latency bound, a real-time rate) carry a marker and run alone after the parallel pass. They
  are never loosened to pass under load; every flaky failure on 2026-10-01 was one of them, at load 13 to 42.
- Fakes do only the work a test reads: a fake camera draws a flat image wherever no test reads pixels (measured
  0.67 core per camera down to 0.33, with a cheaper filter graph for its counter strip and overlay).
- Costly production settings get test settings: password hashing at the cheapest parameters in tests (measured
  146 ms down to 0.04 ms a hash), and one test that checks the production parameters.
- Tests own everything their result depends on, so it is the same on any machine: a disk share of their own,
  sized under the free space of every test machine (never "the machine's free space minus a budget", which other
  writers move); ports picked free; the fonts the UI draws shipped with the UI, because a font the machine happens
  to have makes pictures, capture checks and label placement machine-dependent. A test that passes on one machine
  and fails on another has found a hidden dependency and is a red like any other. Moving the product build's suites
  to a second machine found five (an absolute-path filter, the real disk in a retention test, a missing make
  prerequisite, a recorder floor read off the machine's disk, the fonts) and one product fault: labels placed as
  if every glyph were 0.6 em wide.
- Re-run state survives a new worktree: the pytest cache dir outside it (for `--lf`), Playwright
  `--last-failed`.
- Final-run logs are saved outside `/tmp` and outside every folder a tool empties, each starting with the SHA it
  ran on, so the master can accept from them.

**The turn** (details in Steps 2 and 3 and the Constraints): integrate after every merge and turn a red into a
fix unit in the same turn; a core budget, not a suite count; re-run only what failed; accept from the logs on
the tip SHA; one lock and one fresh session per worker turn; platform fixes in their own tab. Reviewers reuse
the builder's evidence (the unit's own test output on its SHA) instead of rebuilding an old copy with its own
services. The worker's fan-out should run where the pool's idle sweep and the run limit cannot kill it (its own
systemd unit, as `longjob` does), and the worker should end its turn and be woken. Until the platform does that
(bug-log `monitor-notify-idle-session-lost`), Step 3.0's 590 s wait with a holder-alive check is the fallback;
retire it when the fix is live.

- **Suite order.** The fast suites together (unit, lint, UI unit), then the stack suites together (integration,
  browser mock), then the real-stack browser suite alone, with nothing heavy beside it. Under time pressure a unit
  moves to the next turn; the order never changes. On product build turn 10 the real suite failed 6 of 47 beside
  the integration suite at load 26 and passed alone.
- **A merge that changes a shared component** (a date input, a capture helper, a fixture) runs the whole browser
  mock suite, not only the specs that look near. It takes 4 min; on turn 10 the nearby check passed and the full
  run found 8 reds.
- **A red seen twice becomes a unit.** One flaky failure is re-run alone. The same test red twice in one run, or
  in two turns running, gets its unit: a `timing` marker if it asserts a rate or a latency, otherwise a fix.
- **The model per unit, by weight.** The strongest model for a trace across the system or a unit that already
  failed once; a cheaper one for scoped units (product build turn 16: Opus for the real-suite trace, Sonnet for test
  fixes and pictures).
- **Small items ride along.** Low-priority fixes go into the next turn that exists anyway, never a turn of their
  own.
- **Say what comes first.** The turn file names what moves to the next turn if time runs short, so a clean stop
  at the 2 h 30 min point keeps the work that matters.

**A contract-first fleet for work that splits by file (2026-11-27).** When a build has many pieces that each own their
own files (tabs, sections, server modules), do not queue them as phases for one worker. (1) The master writes a
`contract.md`: the seams every piece plugs into, the files each piece owns, the frozen files nobody edits, and the data
shapes two pieces share. (2) One builder goes first and builds only the seams, with stubs for every section. (3) Every
other piece gets a brief (what to read, its files, what to build, done-when, a report path) and runs as a plain
`claude -p` process in its own worktree of a bare repo under `/tmp`, started by one driver script inside a `longjob`,
outside the gateway. Pieces that must agree build against the contract's shapes with their own fixtures. (4) The worker
integrates: merges each branch, replaces stand-ins by the real neighbour, rules on the builders' "Contract requests".
Before integration the master greps every branch for AI signatures, secret-shaped strings and edits to frozen files.
Measured on a four-tab product build on a Pi with 3 builders at once: the seams unit 35 min, eleven pieces of 8 to
33 min each, twelve of twelve finished with clean trees in 120 min, no piece touched a frozen file; the same work had
been planned as about 37 h of serial phases. The driver waits while `MemAvailable` is under 1.5 GB. Each builder needs a
signed-in Claude CLI on its machine: check that with a one-line `claude -p` before choosing the machine (two idle
machines with 16 and 30 cores could not be used that day for lack of a sign-in). The longjob's progress line must move
during a unit (a commit count, not only "start" and "end" lines), or the stall alarm fires on a healthy builder.

**Spread the suites over every machine at hand.** One laptop running every suite is the bottleneck the
2026-10-01 numbers show. A runner image with the laptop's toolchain, a bare mirror on each test machine and one
container and worktree slot per suite run turns any Docker host into extra cores: the product build does this with
`<build>/remote/<build>-remote` (2026-10-02). Runs use the host network and every stack picks free ports, so two
runs coexist (a container's own network broke the mDNS tests). Push only to the test machine's own mirror, never
to the shared remote, and make the push succeed when the ref already holds the commit (two runs of one commit
raced on it and one died). Keep a log per run that starts with the SHA, so the master accepts from it as from the
laptop's. Then:

- **A machine list, fastest first**, each with its cap (runs at once, CPUs, memory), and an `auto` target that
  takes the first free slot and waits when all are busy. The units' own runs and the integration runs after each
  merge go there, so the units stop competing for the laptop's CPU.
- **The final runs start all at once** (`<build>-remote fan`): every suite on its machine, one table at the end, the
  exit status the worst run's, while the laptop keeps only what still needs it. The unit suite also runs on the
  architecture that ships (an ARM box, capped so it keeps its own work).
- **A machine that ships to a customer, or runs production, is never a test machine** (2026-10-02: the ARM box was the
  controller due to ship in a week). Its runner footprint goes before it ships.
- **Respect each machine's owner:** nice, a CPU and memory cap, never log out a desktop session, and the owner's
  hours written in the charter (e.g. a desktop: three runs and no GPU before 14:00 on a working day, five runs and the GPU
  after).
- Measured 2026-10-02: the unit suite 10 min on the loaded laptop, 1 min 19 s on a 16-worker desktop; the
  browser mock suite 7.1 min against 1.9 min; six suites on three machines in 10.3 min of wall time, the ARM unit
  suite the long pole.

**Planning and measuring:**

- A phase's estimate includes its test time and a budget for one red result, not only the units' build time.
  Phase C was planned at 3.5 h of units and passed 10 h, most of it integration and re-runs.
- At every wake, split the time since the last send into building, testing, incidents and review (the Gantt
  lanes and the review log give it). When testing and incidents together pass building, fix the pipeline
  before the next phase.
- A time-left estimate that does not move while the phase runs past its plan is a finding: re-size it from what
  the phase has cost so far and say so (Phase C's stayed flat through 2.5 h of work).

## Constraints

- Every clock time the master writes (a review-log line, a §4b block header, a turn file's heading) comes from
  `date` inside the same command that writes it, never typed. Typed times drift ahead of the real clock, and once a
  sent turn file names a block by its time, that time cannot be corrected without breaking the worker's lookup.
- A reason written into an order is a claim about the code. A charter line or a turn file that says why ("because
  X cannot be reached on a tablet") names the file and the function the reason rests on, read in this turn. When
  the master has not read it, the order goes without a reason. The worker builds on the reason as much as on the
  order: a wrong one sends it to repair what works.
- One send per worker turn; a turn may carry units of several phases. The worker never starts work the turn did
  not send.
- The worker commits per unit by pathspec, never `git add -A`, with no AI signature of any kind.
- Before a worker turn ends, every background shell, loop, unit or server it started is stopped. A leftover loop
  made the bridge start twin workers on one session.
- A phase is accepted on evidence tied to the tip SHA the master accepts: the worker's saved run logs on that
  SHA, read by the master, plus the master's own targeted re-runs of what was red. Never on the report's prose.
- **Integrate after every merge, not at the end of the turn.** When a unit merges into the integration branch,
  its integration and real-stack tests and the cross-unit ones run at once, and a red becomes a fix unit in the
  same turn. Leaving them to the end made every red result cost a whole extra turn of 2.5 to 3 h.
- **Re-run only what failed** (`pytest --lf` with a cache dir that survives the worktree, Playwright
  `--last-failed`). A whole suite run again after one flaky failure costs 6 to 19 min, several times a turn.
- **One run per turn.** The worker takes a lock file per turn (`turns/<nn>.lock`, its PID) before launching a
  Workflow; a second process that finds a live lock stands down. A duplicated resume must not start a second
  fan-out.
- **Platform fixes go to their own tab.** A defect in TinkerClaw found during the build is fixed in a separate
  platform tab, never in the master or worker tab, and goes live only between worker turns.
- Evidence the master must look at (screenshots, reports, logs, the manual's pictures) lives outside every folder a
  tool empties on its own: Playwright's `outputDir` at each run, `/tmp` at a reboot. Name the folder in the charter.
- A status or health line reports the running component, and a failed start must say so. Before
  shipping, test the down path: start with a required file missing and check the status says it is not
  running (2026-09-30: the amygdala read "Shadow: watching" for 13 minutes while its runtime was dead).
- "Applied" is proven by behaviour, not by a stored flag: a learned value, a config switch or a toggle needs a
  test that the behaviour changes, end to end.
- Code merged into the integration branch must be inert while its feature is off: prove it with a comparison
  against the integration branch in that state.

- An edit that lowers what a test demands (a smaller count, a removed assertion, a wider tolerance) is held for the
  principal by the guard rule `weakens-own-check`, in every project except the agent's own code. Read a count from the
  fixture before you write it, so that the first version is the right one. Never put such an edit in the same command
  as a commit: the hold stops the whole command, and a held command is not redone in parts.

## Safety Notes

- The live system does not change during the loop: no gateway restart, no config edit, no plugin enabled, no
  build in the shared checkout, nothing on the production UI port.
- Mocks for every write-capable interface the UI calls. A test UI never talks to the live gateway.
- Secrets are loaded into one process's environment and never printed, logged, committed or written. Scan the
  branch (`git log -p <integration>..HEAD`) and the status files for them before the merge. `git log --all -p`
  over a large repo takes minutes, so limit the range.
- No `rm -rf` (use `trash` or `mktemp -d` scratch). No `pkill -f` or `pgrep -f`: they match your own shell.
  `trash` frees nothing on the same disk: on a nearly full machine a turn reuses one output folder and overwrites
  it, instead of trashing one per run (product build 2026-10-03: about 590 MB a run went to the Trash and pushed the
  laptop under the real stack's free-space floor).

## Failures Overcome

- **2026-12-01, OrbisMove robot card: a fault text nobody had ever seen on a screen.** The card built on 28 Nov showed a robot's alarm as a code with the words "text not found". The worker's finding had looked for the alarm texts in one pod's files, written "not in the rcms pod. Next: the AMS pod or the web bundle", and the build turned the gap into a text of the page. The reviews opened pictures of healthy robots only. On 1 Dec a forklift raised alarm 16-2 and the principal reported that the page could not say what was wrong or how to solve it. The texts were in the shared database of the same system (485 alarms, most with a cause and a solution), and the robot stood 133 mm beside its line, a number the page already held. Step 3 now renders every fault state from a fixture and reads it as the person at the machine; a give-up text on a fault path is a defect, and a finding's "Next:" is followed or put to the principal before go-live.

- **2026-11-30, Customer-plant map build, turns 10 and 11: the plant's road routers were drawn at estimated places while the principal's own drawing marked them.** Finding B6 listed "the place of each router on the floor" under what it did not know, after the fleet's own list and the supplier's sequence of July 2025. Charter D34 then let the panel draw its own estimate from where the robots had stood, and read a list of seven addresses: one of them does not exist, and a live one was missing. Four hours later the principal wrote that the routers stand along the robots' route and that he had drawn them on a map. The drawing (the SCADA layout, seven places marked by hand) was in the plant's documentation folder on the lab server, which the finding did not name among its sources. Turn 11 fitted it to the laser map, named each router from the signal along the route, and put the live address in the list. It is the third correction of one kind in three days, after the robot's picture and the cameras' names. Rule: Step 0, "A place or a device of his plant is 'not known' only after his documents were searched". Replayed on B6 and D34: neither names the documentation folder, and D34 orders the estimate with no search named, so both fail the new line.

- **2026-11-30, Customer-plant map build, turn 10: a go-live watcher woke the master five minutes before the worker's status file existed, and the reply called built work "ordered".** The principal asked to see the motor drives view, so the master had that lane put live first and armed its own watcher on the live server. The wake came at 19:03; the worker wrote its status file at 19:09. The master reviewed the live page by its own clicks, found the fault list in English on one long line and "what to do" only inside a mouseover, sent four findings to the running worker at 19:10 and told the principal these were ordered. The worker had committed the fault panel in plain sight, the current fault first and the count line at 18:54, and the page's words for the fault list at 19:08, on its next branch. The master had printed that this branch "holds work develop lacks" and had not listed the work. Step 3's sub-step 0 now says: at a wake armed on the live state, list the worker's commits past the live commit and its newer status files before a finding is sent or "not done" is said. Run on that case, the command shows the four commits. The same order had given a reason nobody had read in the code ("a mouseover does not exist on a tablet"; the worker's code pins the card at a tap). A fact check caught it and the charter was corrected three minutes later. Constraints now say: a reason in an order names the file and function it rests on, or is left out.

- **2026-11-30, Customer-plant battery turns, half an hour on: the repair of that module was ordered with a look of its own, and its mouseover had never been opened.** The order for the missing bar asked for a striped bar and a line under the drawing, to mark that the value is a floor. Before it was live the principal reported the module again: it still did not look like the rest, and its mouseover lacked information. It had four rows where the five others had twelve, because the charter's rule about the lead module covered the tile only; and the pack's own facts (firmware, serial number, accumulated capacity), which are that module's facts, stood nowhere on it. The master changed the running turn by SendMessage: a solid bar, the temperature band, every mouseover row as a value, a bound or a value by elimination. Finding the worker's local session name took three calls, as it had three hours earlier. **Fix:** the like-items check in Step 3 now covers every surface and says the repair looks like its neighbours; a paragraph beside "Scope that arrives while the worker is mid-phase" tells a correction to the unit in flight (now, by SendMessage) from new scope (the next turn), with the one call that names the session.

- **2026-11-30, Customer-plant battery turns: one of six battery modules was drawn without its charge bar, and two reviews passed it.** The lead module of the pack announces no charge of its own. The charter's rule for it forbade filling its values with a guess and did not name the charge, so the answer carried none, and the drawing left out its bar and its percent; its current printed as a dash in most reads. In the review of the next turn the master read the enlarged live picture, saw the gap and passed it as known. Twenty minutes later the principal reported the module without its green line. The bus had held a floor for that charge all along (the pack announces the lowest remaining capacity of all modules), and enough to compute the current (18.07 A computed against 18.06 A announced on one robot). The correction as first written still left the module's temperature blank beside five that show one, against the same charter rule, which asks for the band. Step 3 now compares like items with each other: a missing part is a defect whatever the data says, and the repair shows what is known in its place.

- **2026-11-30, Customer-plant battery turn: the worker count was written by hand, refused once, and would have called a helper lane a twin.** Step 2 described the count in words. The master wrote it with `pgrep -f claude`; the guard refused it, because that pattern matches the calling shell (the Constraints already forbid `pgrep -f`, and the step gave no command to use instead). The send cost five calls: a count, the reset, the send, a refused count, a count. Twenty minutes later two processes carried the worker's key: the worker, and a `claude -p` helper lane it had started, which inherits the key. A count of two reads as a twin. **Fix:** `worker-procs.sh` in the conversation-loop scripts does the count in one call and tells a worker (fed by the gateway) from anything else by its stdin; Step 2 names it for the count before the send and the count after it.

- **2026-11-30, Customer-plant map build: a day-tone background went live on one flattering picture.** The master built the request itself (a tone per day behind the Diagnóstico timeline, weekdays alternating, the weekend darker) and accepted it on the 7-day picture. The page opens at 24 hours. That night the window was all weekend, and each row's light rail crossed the dark tone, so the opening view showed horizontal stripes (the background changed 56 times more from row to row than from column to column). At 30 days the weekday tones flipped from week to week, because the master took the tone from the date's parity where the request named the weekdays. The principal reported it thirteen minutes after go-live. Step 3 now judges an asked-for look on the opening view and at every preset, and `fleet/preview.sh` tries a change on the live page before it ships.

- **2026-11-30, Customer-plant map build: one lowered test count held the whole correction.** The master wrote a new assertion (more than three state bars) and, one command later, lowered it to "at least one" together with a README edit and the commit. The guard rule `weakens-own-check` held that command for the principal, who did not answer within the guard's wait. Nothing ran, and the corrected page stayed off the panel until his Allow. The count could have been read from the fixture before it was written. Constraints now say so, and that such an edit never shares a command with a commit.

- **2026-11-30, Customer-plant map build: charter lines were stamped by `printf` with a typed time (22:40 written at 22:38, 00:25 written at 00:11).** The fifth sighting in this recipe's builds. `review-log.sh` had existed since the fourth, and the session did not use it: it had started without this recipe open and followed the wake checklist in the build's memory note, which named no tool for the log line. A cure that only this recipe names does not reach a session that never opens it. The check is now a session guard for every session (`jarvis-icu/scripts/session-guard/guard-future-stamp.py`): a write command whose line starts with a date and a time ahead of the clock is refused.

- **2026-11-29, Customer-plant map build: a turn that could not be sent waited twelve hours on a question.** Turn 04 was written at 02:55 and held: the seat's week read 96 % and the other login was signed out. The 03:05 reply asked the principal which model should build it, and the master ended its turn with nothing watching the seat. He did not answer. The seat had room again during the morning and nothing looked. At 15:00 he asked for the same button a second time, and the turn went out six minutes later. Step 2 now makes a held send wait on its blocker: the master picks the default, arms a watcher on the blocker that wakes its chat, and says in the reply's first line that the turn is not running.

- **2026-11-29, Customer-plant map build: the robot pictures were invented while the principal's own drawing existed.** The charter of turn 01 named the predecessor's small icon as a start, then ordered the fleet's own vehicle drawn in the visual class of the vendor's sprites, "with the real proportions of the drawings", and judged beside those sprites. The drawing itself was not named, so nothing measured the result against it: the card's drawing came out 2.18 times longer than wide for a machine that is 1.83. The principal's CAD drawing and the six sizes rendered from it were in the predecessor's repository; he asked for his own picture back. Step 0 now makes a machine picture his own picture made sharper, names its file, and has the done-when measure the result against that file.

- **2026-11-29, Customer-plant map build: the acceptance line in the review log was stamped 01:15 by a command that ran at 01:06.** The fourth typed time after 2026-10-02, 2026-10-03 and 2026-11-28, and the rule to take the time from `date` stood in Step 3 each time. A rule that asks for care at the moment of writing had failed four times, so the time is no longer an argument: `review-log.sh` (conversation-loop skill) stamps the line itself and refuses a text that begins with a date or a time.

- **2026-11-29, Customer-plant map build: a button the principal asked for by name went live as grey text.** The turn that
  added "turn the map 90°" drew it as borderless grey text at the end of a card's title row. The bench clicked it in
  four orientations and passed. The master's review opened the full-window picture to check that an old card was gone,
  saw the words, and accepted the turn; the review of that review read the same picture for the same single item. Two
  hours later the principal reported that he still could not see the button. The fix was two files (a border, a fill,
  an icon), live 16 minutes after the report. Step 3 now finds each asked-for thing cold, and a control must look like
  one.
- **2026-11-28, Customer-plant map build: the old panels stayed on the page beside their new homes, through two accepted turns.** The charter's first decisions put the playas on the map, the robot details in a card and the tasks in the right column, and none of them said what happened to the old card under the map. The worker built the new homes and kept the old card, and its suite asserted that the old card was there. The master's reviews could not see it: a picture stops at the window's edge and the panel's columns scroll inside the page, so the card under the map was in no picture (the picture taken of that very page shows none of it), and the live page was switched off when the turn 02 pictures were taken, so they show a "connection off" card. The principal switched the page on and found both. Step 0 now makes a decision that moves content name what leaves, with a count in the done-when, and Step 3 looks below the window's edge on real data. The build's picture script got an option that lists what each scrolling area hides and photographs their ends; on the live page after the fix it lists the two side columns and nothing for the map's column.

- **2026-11-28, same build: the chain was gone again, the worker tab was emptied for a send that never happened, and a later reply repeated the loss after the chain had come back.** Second sighting after 2026-11-27. The master reset the worker session first (Step 2's prose stood before the chain check in its block), then the check refused the send. The turn ran as one Opus long job outside the gateway and went live in 110 minutes. At the next wake the reply said the chain was still missing without asking again; the state file held it again by then. Step 2 now checks the chain before the reset, describes the long-job turn, and asks the chain again at every wake. The cause of the loss is not known: the chain list is one value that every open page overwrites whole, and nothing recorded which page wrote the shorter list. The production UI server now logs every write that removes a chain (bug-log `loop-chain-dropped-by-stale-page`).

- **2026-11-28, Customer-plant map build: a turn file's times were typed 13 minutes ahead of the clock, and the guard this recipe named did not exist.** The master wrote "sent about 21:02, report by 23:20, hard stop 23:45" into turn 01, the charter's review log and its reply; the send receipt reads 20:49:20, so the hard stop stood 2 h 56 after the send, past the 2 h 50 this recipe said "the send script" refuses. No such script existed (`grep -i "hard stop"` over the conversation-loop scripts: nothing), and the Constraint "every clock time comes from `date`" sits 300 lines below the send block, in a part a master that reads Steps 0 to 2 does not reach. Second recurrence after 2026-10-02. Now the send block itself takes the clock: the turn file carries `{{SENT}}`, `{{REPORT_BY}}`, `{{HARD_STOP}}`, the block fills them from `date` and stops when the file's hard stop is not that time.

- **2026-11-27, secret-keeper build: the chain was lost between two turns.** The worker tab was renamed and the master–slave chain disappeared. The watcher armed for turn 03 never woke the master, so a finished turn sat unseen for 68 minutes until the principal nudged, and the turn 04 send was then refused. The send block now checks `loop-partner.mjs` before arming: no master role, no watcher and no send, and the principal is asked to re-chain.

- **2026-11-27, four-tab product build: the worker sat idle for two hours after its first turn.** It finished at about
  12:05; the watcher's wake landed while the master was answering the principal's next prompts and never produced a
  turn. The master noticed at 13:56, when an unrelated long job woke it. Three master turns in between had ended without
  looking at the watcher or the status folder. Step 2 now ends every non-wake master turn with that check.

- **2026-10-12, product build.** At the wake after turn 54 the week stood at 73 %, the stop level the master had written into
  turns 53 and 54, and the master sent no turn 55 and reported the build "paused until Monday" without asking. The principal rejected the weekly
  pause. A self-chosen threshold had become an unasked pause. 10:03: two 20x seats, exhausting one is fine.
  Step 2 now has no weekly stop at all; only the five-hour width and its 85 % stop remain.

- **2026-10-06 21:18, product build: the principal noticed TinkerClaw slowing down and pointed to the other
  machines available.** Turn 41's final suites (edge unit tests, two Playwright suites, Vitest) ran on the
  laptop at full width for 23 minutes, load about 19 on 16 cores, because the master's turn text said to use the laptop rather
  than wait more than 10 minutes for a runner. Hence the paragraph on the master's machine in Step 2.

- **2026-10-06, Broca retrieval v2.** Seven phases, every test green, merged and deployed, and no step ever started
  it the way a clone would: no Jev key. The principal asked how the Jev-dependent capabilities ship to a clone.
  Step 4 now runs the build once keyless and once with a key.

- **2026-10-05 23:31, product build.** Turn 36's file said "report by 00:29; hard stop 00:59", four and a half hours
  after its 20:29 send. The gateway cut it at three hours, mid-unit, with no status file, and the morning wake had to
  reconstruct the turn from its reports and branches. The run-limit rule was already in Step 3 as advice ("plan turns
  to end well inside it") and turn 35 had also set a hard stop past it. Now the deadline is a computed clock time and
  the send script refuses a turn whose hard stop is past 2 h 50.

- 2026-10-06 (Broca retrieval v2): phases A+B were sent with no `gantt.json`, because Step 2's "draw the Gantt" reads as an update and Step 0 never created the plan. No long-job progress bar or progress indicator showed. Step 0 now requires the plan and one render before the first send.

- **2026-10-05: the Gantt need not be pasted in the reply; the real one should update by
  itself.** Step 2 still pasted the chart block into every send's reply,
  written before the Gantt tab existed. And the tab was only half live: it redrew from the workflow ids the master
  writes in at its wakes, so turn 36's units were missing from it while they ran. In Tinker the tab is now the
  chart and the reply carries no block; the plan's `worker_prompt_has` lets the tab pick up the worker's
  workflows by itself (skill `build-gantt`).

- **2026-10-03 21:02, product build.** Turn 29's worker died mid-unit with Claude's weekly limit ("You've hit your
  weekly limit · resets Oct 8, 6pm"). The gateway then started four more Claude workers on the same session, all
  hitting the same wall. A provider quota is a killed turn, not a reason to wait until the reset date. Step 3 now:
  stop the twins, pin the worker session to another family (`sessions.patch` `{key, model}`), keep any uncommitted
  worktree, and send a continuation that forbids a Workflow of the exhausted provider. The 19:07 "do not stop"
  rule covers quota the same way it covers a dark machine. **Superseded 2026-10-05, next entry.**

- **2026-10-05, product build: the principal stopped the loop until the build's own provider had quota again,
  trusting the other model families less for this work.** The 21:02 rule moved the worker to GPT-5.6-Sol while a Grok master
  reviewed it, and four turns (29b to 32) of research were built and accepted outside Claude, though at 21:20 the build was
  known to be running on extra usage. A quota now pauses the loop; switching family needs his say-so; the
  first turn after the pause has the build's own provider re-check the other models' work (turn 34, unit RC1).

- **2026-10-03, the principal objected to the loop stopping: a long-running task should not stop.** Turn 26 had
  finished and a machine was off the network, so the 15:48 review followed the
  old line ("when every phase left waits on the principal, send no turn and end"), stopped the worker and told him
  the build was paused. He had asked for a loop that keeps working. Step 2 now sends the next unit whose inputs
  exist anyway, and a phase that cannot start is listed, not used as a reason to stop. The loop ends only when he
  says stop. A provider limit is not: it pauses the loop (2026-10-05 entry).

- 2026-09-29, wake at 18:08, real end at 19:12: the worker launched a background workflow and its turn ended
  early, so the watcher fired on a half-done phase. The status-file rule in Step 3.0 exists because of it.
- 2026-09-29 20:19: one send produced three worker processes on one session, two of them writing, because a
  33-minute background poll left the worker looking busy. Hence the stop-everything rule and the process count.
- 2026-09-29 21:58: a gateway restart replaced the worker's session. It finished the phase but, never having read
  the charter, skipped the status file. Hence the restart exception.
- 2026-10-01 02:39: a 10-unit phase hit the gateway's 3-hour run limit (`configuredRunTimeoutMs`) one integration
  branch short of done. The worker and every workflow agent in it were killed: no status file, nothing running.
  "Send nothing" would have left the loop waiting 8 h for a turn that could never end. Hence the killed-turn
  exception and the progress file.
- 2026-10-01 02:44: the continuation send produced a twin. The resumed CLI returned an empty result in 220 ms, the
  gateway retried the prompt on a fresh bridge session, and the first CLI kept working (bug-log, same date). The
  30 s count caught it. The survivor found the stopped twin's two empty worktrees and was about to stand down for
  them. Hence the real-twin steps in Step 2.
- 2026-10-01 07:52, the principal asked for a progress report in the master chat before every send: not a bare
  progress bar but phases, in colours, Gantt-style, showing parallelism, task length and the phase structure.
  Until then the master reported in prose plus a longjob bar, and the
  parallelism of ten units lived only in the workflow journals. Hence the Gantt before every send and skill
  `build-gantt`.
- 2026-10-01 08:09: the count after the Phase C send read 2. The extra process was a continuation prompt the
  principal had typed in the worker tab at 07:38: finished at 08:07 (a fix merged into another repo's develop), its
  gateway gone after a 07:58 restart, still alive. One prompt copy proved no twin. Hence the count before the
  send and the finished-leftover case in Step 2.
- 2026-10-01 08:18, the principal questioned whether the work was as parallel as it could be. Inside a
  phase, yes: ten units started together. But phases ran one after another although D's screens needed only
  Phase B, the master's 25-minute re-run ran its five suites one by one, unit tests used one core, and the
  worker sat idle for 38 minutes while the master reviewed. Widening turn 05 to 14 units (C, D's screens, the
  manual generator, parallel tests) took the plan from 21 h to 15 h on the clock for the same work. Hence
  "send every unit whose inputs exist", the side-by-side re-run and the overlap with the next send.
- 2026-09-29: the charter told the worker to add an AI co-author trailer. 46 of 50 commits carried it and were
  rewritten before the merge. The charter's commit rule now forbids any signature.
- 2026-09-29, final testing: the new extension was missing from the lockfile, so a frozen-lockfile deploy would
  have failed. The deploy dry-run with `--sha` caught it before the merge.
- 2026-09-29: the dry-run unit exited 3 because `systemd-run` had no `pnpm` on its `PATH`.
- 2026-09-29: two UI tests failed with `DOMParser is not defined` under the package's own runner and passed
  under the repo runner (`node scripts/run-vitest.mjs`). Check the runner before blaming the change.
- 2026-09-29 22:52: the build was green, but the merge was blocked by two stale staged files (formatter phantoms)
  and by four sessions' uncommitted work in the shared checkout. Hence Step 5's check, done before the merge
  phase, not at it.

- 2026-09-30 06:30: the amygdala went live in shadow mode and failed to start (`ENOENT … questions`). The
  build copied only a plugin's `skills` folder, so its questions, cases and hooks never reached `dist`, while
  its status line still said "Shadow: watching". Every gate had passed with the plugin off. Fixed with a
  manifest `runtimeAssets` list the build copies; Step 4 now starts the feature ON from `dist`.
- 2026-09-30 06:58, J19 Thalamus build: the Step 2 twin check matched `--resume <session-id>` and counted 0 for
  30 s while the Sonnet worker was running. File-transport workers (live since that morning) start with no
  `--resume`. Step 2 now counts by `TC_SESSION_KEY` in the process environment.
- 2026-09-30 18:59, same build: after a thaw the worker resumed as a fresh session, followed the charter's master
  block and armed a watcher on its own key (it would have woken itself). It stopped it within seconds. The
  Step 2 block now refuses to run unless `$TC_SESSION_KEY` is the master's.
- 2026-10-01 02:27, J19 build: final testing's live Jev run found three read defects and a short-list floor the design
  never asked for. As in J11 (G2), a fix phase was added by hand; Step 4 now plans it from the start.
- 2026-09-30 07:44, same build, review of Phase B: `git diff --stat develop..HEAD` showed 32 files and a UI chart the
  worker never touched; the branch really held 16 new files. Develop had moved. Step 3 now says three dots.
- 2026-09-30 15:45, same build, review of D1: the worker's 587 tests were green, but the runner's own `attempt*` suites,
  which the worker had not named, had 8 red. The same 8 failed on develop's tip: a mock missing an export since
  2026-07-28, two months unnoticed. Fixed on develop (`67d8e6ddc55`). Step 3 now runs the touched files' own suites.
- 2026-09-30 07:26, same build: the principal asked for paper v4.1 (Jev ranks the enhancements) while the worker was
  mid-Phase B. Nothing said how new scope reaches a busy worker; the pending-turn rule in Step 3 is how it went.

- 2026-09-30 07:16, J19 Thalamus build: the twin check counted 2 worker processes after the Phase B send. One was
  the Phase A worker, adopted by the gateway that restarted at 07:06 and left idle with its stdin in the dead
  gateway's worker dir; the other was the fresh worker. One prompt copy, no forked chain: no twin. Step 2 now says
  how to tell them apart.

- 2026-09-30 23:31, product build, Phase A: the worker's status file listed five decisions it reserved
  for the owner (recorder capture time, Docker for tests, session length, a column name, migrations in the binary).
  All five were technical; the principal had already left the sync problem to the master's judgement.
  The master decided them in the charter. Step 0 now splits the reporting contract into principal decisions
  and technical choices for the master.

- 2026-10-01 11:05, product build, review of turn 05: the mock run's `admin-logic.png` and
  `admin-floor.png` showed "Loading…" and "Connecting…", an empty frame, while every spec around them was
  green. Phase H builds the user manual from these captures. Step 3 now checks screenshots for the loaded state.

- 2026-10-01 13:55, product build, review of turn 06: the 27 screen pictures were gone. The capture
  helper wrote them inside Playwright's `outputDir`, which the next run emptied, so the master could look at none.
  The second loss of this kind in one day: at 06:35 a reboot wiped `/tmp` and the reports with it. Hence the
  constraint on where evidence lives. The same review found the worker's transcript at 8.7 MB, past the resume
  limit; turn 07 was written for a fresh session and started in a new transcript. Hence the size check in Step 2.

- 2026-10-01 13:59, product build, turn 07: the worker, a fresh session, launched six units as a
  background Workflow and ended its turn to wait for a Monitor. Step 3.0 said re-arm and send nothing, but
  Monitor events to an idle worker are lost here, so the loop would have stalled until the watcher's 4 h timeout.
  The master sent a "wait in the turn" continuation. The resume printed an early empty result, the gateway retried
  on a second process, and three processes shared one session: the holder of the Workflow, the tracked worker and
  an untracked twin. The twin was stopped before it changed anything (bug-log `event-ordering+cleanup-race`, fixed
  the same day in worker.ts). Hence the exception in Step 3.0 and the charter rule.

- 2026-10-01 18:54, product build, master re-run of Phases C and D in its own worktree: the worktree's
  `ui/node_modules` was a symlink to the worker's checkout, and the Makefile's `ui-deps` ran `pnpm install`. pnpm
  tried to remove that modules folder and stopped only because the job had no TTY
  (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`); with `CI=true` it would not have asked. Nothing was lost; the
  worktree now installs its own from the store in 1 s. Hence Step 1's install rule.

- 2026-10-01 19:50, product build, the principal's review of the first 20 hours: the
  same build could take about half the wall-clock time with far fewer tokens and less CPU, and the model was not
  the bottleneck. Building units took 51 %, end-of-turn integration and final runs 27 % (each red result
  cost a whole extra turn), incidents 11 %, setup and review 11 %; Phase C was planned at 3.5 h and passed 10 h.
  Only `make test` ran parallel; the charter allowed "two heavy suites", which used 1.4 of 16 cores; the master
  re-ran all five suites at every acceptance on the tip the worker had just run; the worker spent 768 min in 167
  sleep-and-check loops at full context; every turn resumed the same session (565k tokens a call). Hence the
  fresh session and core budget in Step 2, the wait rule in Step 3.0, evidence reuse in Step 3.1, and the
  integrate-after-merge, re-run-only-failures, lock-per-turn and platform-tab constraints.

- **2026-10-02, product build: the master slept while the worker worked.** After each send the master ended
  its turn and stayed idle for two to three hours, while the laptop ran every suite alone and three other
  machines sat unused. The principal asked the master to use the hours a worker turn takes for optimizations
  and rebalancing workloads instead of going idle after each send. Step 2 now gives the
  master a parallel track with three limits, and Speed tactics adds remote runners.

- **2026-10-02, product build: five typed clock times in one day, all ahead of the clock.** Block headers and
  review lines read 09:55, 11:45, 12:15, 12:40 and 12:45 when the shell said 09:51, 11:40, 12:12, 12:34 and 12:35.
  Three of them had already been sent to the worker as block names, so they had to stay wrong. A memory rule
  ("a time comes from date, never typed", 2026-09-28) existed and did not bind. Now a Constraint: the time comes
  from `date` inside the writing command.

- **2026-10-02 14:54, product build, the principal asked that every speed optimization reach the
  recipe.** The build's speed rules had gone into its charter (§4b) turn by turn, and only some reached this
  recipe. Checking the charter against it found ten missing: the suite order, the full mock run after a
  shared-component merge, a red seen twice becoming a unit, the model per unit, small items riding along, what
  comes first when a turn runs short, tests that own their disk, ports and fonts, the machine list with `auto`,
  the all-at-once final runs, and the owner's hours. One line was stale: runner containers had moved to the host
  network. Speed tactics now holds all of them, with measured numbers in place of the targets. A speed rule
  decided in a charter goes into this recipe in the same review.

- **2026-10-02 22:26, product build: the principal stopped a planned merge into the product's main branch,
  because another person ships from it and a stable build was due for a field install.** The charter,
  copied from Step 0, ended in "merge into the main branch after the master's go", and planned the field test on a
  machine due to ship that week, which also served as the ARM test runner. The person who ships the product had
  not accepted the rewrite yet. Step 0 and Step 5 now make the merge into someone else's product branch the principal's go,
  and Speed tactics keeps shipping machines out of the runner pool.

- **2026-10-02 22:43, product build turn 19.** The worker stopped at its 2 h 30 min point, wrote a progress file,
  removed PF1's worktree and wrote that PF1's fix stage was "left to die with the turn". It did not die: at the
  wake it was still running a real walkthrough suite on the laptop (an e2e stack, two fake cameras, Chrome) from the
  removed `/tmp/<build>-pf1`, which would have collided with the next turn's real suite. Step 3 now has the worker stop
  its Workflow before the progress file, and the master check the pids after the send.

- **2026-10-07 13:40, product build: the principal had to ask what "the certificate warning" was.** Four wake replies
  (turns 45 to 47) reported "the certificate warning" as built, failed or open for his call, and none said what it was: a
  platform-panel notice that a site controller's 90-day client certificate ends within 14 days, in a phase
  that runs nowhere yet. The worker's status files use the build's own words, and the master copied them. Step 2 now
  glosses any feature the principal did not name himself the first time a reply mentions it.

- **2026-10-09 18:47, product build.** Turn 48 went out at five units with the five-hour window at 34 %; 38 minutes
  later it read 67 %, on course to run out at about 19:25, an hour before its reset. The master held the worker at
  18:52 (units not started answer "usage hold", running ones commit and stop), and the window still ran out at 19:26
  with a deploy restart burning beside the units; the principal's own chat got the rate-limited card at 19:37. The
  send now sizes the width from the window and its reset, with the master and the worker counted as units.

## Worked instance

The J11 digital amygdala, 2026-09-29: eight phases (design, foundations, seams, families, learning, UI, final
testing, fixes) between a Sonnet worker and an Opus master in one evening. Reviews caught a shadow mode that
would have seen no traffic, a learned cut-off stored as "applied" that changed nothing, a replay built without
its commands, and a score compared raw against whole-number cut-offs. The worker found the lockfile gap.
