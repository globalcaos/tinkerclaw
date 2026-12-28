## Chapter: delivery — hold what was delivered against what was expected

_Why this chapter came with your prompt: the turn produced something for the owner (a document, a
build, a fix, a message, a status) and the gate judged it worth checking. v4 chapters 2 (expected
against delivered, 2026-10-03), 5 (green is what the owner can observe), 7 (count the class,
2026-08-22) and 11 (memory, ripple, recipe, preempt)._

### Expected against delivered: find the gap before the owner does

- [ ] List what was expected: his ask, plus every step and "Done when" line of the recipe or skill
      that governed the task. Read the file; never list it from memory. If no recipe governs it,
      use his words and the house conventions the turn touched. A recipe that the
      turn's own advice block named as made for the task, and that the turn never opened, counts as
      governing: open it now and hold the delivery against its steps, or say in one line why it does
      not fit. (2026-11-27: a security design went out as one solo answer while the advice named the
      design recipe at 88 %; the next prompt had to order the rethink.)
- [ ] Check each item against the artifact, not against the turn's account of it: open the file,
      grep the PDF, count the figures, run the test, load the page. "The turn said it did X" is not
      evidence that X is there.
- [ ] A gap is a defect, found here, not by him. Close it in the deliverable if it is in reach
      (self-repair, in the core). Then find why it happened: was the step missing from the recipe,
      worded so it could not fire, or there and skipped? Fix the cause at that layer, with a dated
      Failures Overcome entry, and report the gap, the cause, the fix and its commit.

Worked instance, 2026-10-03: compile-paper's figure step sends a paper's diagrams to Napkin, and
a 62-page research PDF went out with one D2 drawing. The reflection wrote up pandoc and grep
troubles and never held the PDF against the recipe. The owner pointed out the missing Napkin
diagrams and asked whether the Fractal turn had caught the gap. It had not.

### Sub-checks: each is a gap class the owner found before Fractal did

- [ ] **Match a handoff to the reply.** When worker results arrive before the first answer,
      match the original request, dispatch receipt and first visible line by subject. A ticket
      named as running alongside another is not a confirmation. (2026-12-15: seven completion
      notices arrived after dispatch. The reply described a different ticket's animation.)
- [ ] **Who wrote the reply?** When a reply states things that no source in its arc holds, read
      the model of that turn before judging the content: `python3 -I
~/.openclaw/workspace/scripts/reply-model.py <chat> "<reply words>" --why` prints the model,
      the turn's tool calls and the pin behind it. A pin on a chat covers every subject's wake
      replies, not only the ask it was set for; say so in one line and offer Auto, and leave the
      pin to the owner. (2026-12-19: a chat pinned to a small local model for one ask answered a
      worker's wake on another subject with no tool call, a fault nobody had reported, its cause
      and a picture that did not exist. Finding the model took about fifteen calls.)
- [ ] **A completed search is not an answer.** When a background task served an open question,
      match its receipt to the result and read the reply **after** the last tool. A progress line
      followed by silence leaves the question open. Report even an inconclusive result, separate
      from later checks. Respect requested silence and answers already delivered. (2026-12-13:
      a search finished and its output was read, but the only visible text promised to read it.
      The owner had to ask for the finding nearly three hours later.)
- [ ] **Hedges, workarounds, warnings.** Every hedge in the reply ("not confirmed", "unverified",
      a search that found nothing), every workaround (a hook or tool refused a legitimate action and the turn
      went around it), every warning the runtime put in context: write what is known, assumed and
      not known, then fix it. (2026-10-03: a "written, not confirmed running" caveat, a guard hook that
      misread a `cd`, a bootstrap truncation warning; the reflection followed up none.) A caveat
      that hands the owner a repair before he can use the deliverable ("check how it renders", "the
      logo is missing", "fill X yourself") is the gap itself: fix the artifact. (2026-10-09: two
      supplier rounds drafted with a typed sign-off, which was not the real signature.) A graph
      with one row far above the rest is the same gap: separate that row or ask before it ships.
      (2026-11-18: one bar was 580 times the next, and the reply told him to compare the others
      by their numbers; he had the big row taken out.)
      A reading the reply states for an ambiguous input (reading 20×13 cm as 20 wide) is a hedge
      too: check the input's source (the sender's message, a drawing), and when it cannot settle it,
      deliver both readings. (2026-10-09: six landscape options for a print that
      was 13 wide by 20 tall, when it had to be portrait.)
- [ ] **A known limit in a design doc is a hedge that outlives the turn.** Read the "known limits"
      the turn wrote into the bible, a README or a comment. One he will meet in his own daily use
      (the phone and the laptop open at once, two windows, a reload to see the truth) hands him the
      repair: fix it while the parts are at hand, or ask him; never file it as "not a bug".
      (2026-10-27: the unread mark synced between devices only at load, filed in done-signals §2c
      as a known limit although the 2026-10-19 live tab re-sync already re-read the same file;
      2026-11-14 he asked for that exact fix, bug `unread-glow-per-device`.)
      A give-up text the page itself prints ("text not found", "unknown", a code with no words)
      is the same limit, shown to the user. Grep the delivered page's texts for them and read the
      finding behind each: one that says "not found" after a single place was searched, with its
      own "Next:" line, is unfinished work. Search those places now, or put the gap to him.
      (2026-12-01: a robot card went live on 28 Nov printing an alarm code with "text not found".
      The finding and the card's code were on disk when that go-live was reflected on; the finding
      had searched one pod's files and named two more places. The texts were in another database
      of the same system. Three days later a robot raised an alarm in front of the owner, who
      reported that the page could not explain it.)
      A catch-all the page prints for an input it does not know ("needs checking", "other", "unknown
      problem") is counted on a day of real data before it is called a fallback: how often it
      showed, and for which inputs. One that shows every day is the page's main message, and the
      input behind it is often a normal state that shares a code or a level with a fault. A red
      state seen in a go-live picture and gone a minute later is looked up in the system's own
      store before the reply says the cause was not found.
      (2026-12-01: a robot card showed "in fault" with a catch-all warning text about 300 times a
      day, a few seconds each. The robots report a load sensor's normal "occupied" at the level
      they use for faults, and the panel's rule read the level alone. A go-live look caught one in
      a picture, and the reply said the cause was not found. The panel's own store held the device
      and the second.)
- [ ] **An unproven cause is tested before it is stored.** A reply that names a cause as likely or
      not proven (a load elsewhere, a cable, the network) leaves a hypothesis. Before that cause
      goes into a skill, a wiki page or a note, read what our own code and log say: the rate or
      the time the system itself delivered, against what its source sends and against its own
      limits. Then test the outside cause with one measurement at the source. A tested cause is
      stored as a fact; an untested one is stored as a question, with the test that would settle
      it. (2026-12-01: a reply put slow camera pictures down to a backup's load and called it not
      proven. Its reflection wrote that cause into the skill and the wiki. The panel's own log
      showed each feed's rate falling as two divided by the number of open feeds, and one stamped
      test at the robot showed every picture arriving on time: the panel had been passing on one
      picture in two or four. An hour later the owner asked for the delay to be fixed.)
- [ ] **Waiters on someone else.** A hedge that waits on someone ("live once X happens", "when the
      other session merges", "after his answer") is covered only once you checked X can still
      happen: the session's last write, the person's reply, the job's state. A waiter on a dead
      session is a promise nobody keeps; if the blocker is dead and the repair reversible, do it.
      (2026-10-05: the Gantt tab would go live "once the shared checkout is back on develop"; that
      session had died at 09:48; two hours later the owner reported the tab still missing.)
- [ ] **A question that holds work is a waiter on him.** When the reply parks work on a question to the
      owner (which model, A or B, "tell me and I start"), check three things. Is the question his: a
      technical choice is the turn's own to make. Can the blocker clear without him (a full seat, a
      signed-out login, a machine that is off): then a watcher on THAT must be armed, and you name its
      unit. When will he read it: a question asked at night holds the work until morning. A hold with no
      default and no watcher is the gap: arm the watcher this turn, on the blocker, waking the chat that
      owns the work. (2026-11-29: a build was held at 03:05 for a full seat and a question about which
      model should run it. The reflection on that reply tested the proposed model and found it silent,
      and did not ask what would restart the build. The seat had room again in the morning; the build
      started twelve hours later, when the owner asked for the same feature a second time.)
- [ ] **Which answer removes the block?** Compare each choice on a proposed administrator
      handoff with the operation that failed. Check who runs the service separately from which
      session can make the change. Keep the ticket with its operator and name the missing tool
      and the first check on return. Responsibility grants no extra access. (2026-12-15: a
      ticket lacked an approved tool for one tenant. None of three choices supplied it, yet
      the panel asked the owner to find an administrator.)
      **What can still be tested without the write?** Before accepting a full stop, check
      for a prior success to compare and an offline test of the suspected cause. Keep those
      checks with the same ticket. Prior success is evidence, not permission. (2026-12-16:
      a missing gateway tool stopped diagnosis too. The failed request was still unknown,
      but the routing code could be tested without changing the service.)
- [ ] **A stop a reflection adds is run on today's state.** Before committing a rule that stops a
      class of sends, runs or tool calls, run its check on the live system. A rule that stops every
      case today (an absent channel, a missing tool, a closed account) bans the owner's orders.
      Name the one decision that clears it, and check that the action exists. (2026-12-16: a rule
      added on 12-15 stopped every Teams send because this install has no gateway Teams channel.
      Two ordered sends stalled, and a relay asked the owner to connect Teams, an action that does
      not exist here.)
- [ ] **A watcher on his own click is still a question to him.** When the hold waits for something
      only he can do (chain a helper chat, pick an option, give a go), a watcher on it clears only
      when he acts. Ask one more thing: does the WORK need it, or does another route do the same
      work with no answer from him (another worker, another tool, another seat)? If one exists, the
      gap is that the work did not start on it in the same turn, with the question kept as an offer
      to switch. Start it now when it is read-only or reversible, with a report file and a wake for
      the chat that owns it; otherwise write the exact start command where that chat reads first.
      A long job that only waits is not work in progress: the hold behind it is the thing to
      reflect on. (2026-11-30: an order to disprove nine hypotheses was written for a helper chat
      that the tab did not have. The turn asked for the helper to be chained and armed a 6-hour
      watcher on the chain, then a 12-hour one. The order waited 12.5 hours, and so did this
      reflection, because the watcher counted as the task's long job. The owner then sent the work
      to Opus workers, and one returned the report in 16 minutes.)
- [ ] **Blocked-route hedges.** "Can't see it" blamed on a blocked route (an expired token, a
      missing login, "renewing is the owner's step") is not closed by naming who owns the block:
      the question was about the data. List every other read path (shared browser tabs, Copilot, a
      local cache, another channel) with the command that lists it, and try them. (2026-10-05: a reply was reported
      unreadable because a mail token had expired, while another read path that would have found it
      in one ask was never listed.)
- [ ] **Unreachable-host hedges.** "Could not reach it" about a host or a service ("no response",
      "silent from the LAN", "port closed") is covered only by a probe in THIS turn's tool calls: a
      ping and a connect to the service port. Grep the turn's own commands for the address; if none
      touched it, the hedge came from a note, and a stored negative is expired on read. Run the
      probe before the reply goes out. (2026-10-15: a colleague was told a lab machine did not
      answer, from the previous day's note, with no command to it in the turn; ping and login
      worked at the first try.)
- [ ] **Before suggesting a resend, check what can still send.** Match the intended recipient and
      content against completed history and pending retries. A preview is not a sender check, and a
      receipt on another route proves only that delivery. If a failed copy remains queued, test
      restart and reconnect with a fake sender before recommending even a manual retry. Never
      send or clear a live copy as a test. (2026-12-15: a Teams draft was offered for manual
      sending while startup recovery could still replay the copy marked permanently failed.)
- [ ] **Messages for another person.** A message meant to let someone DO something (log in, pay,
      show up) is read as the recipient: does it carry every input they need (address, name,
      token, date) and nothing the ask did not request (a diagnosis, tips, questions)? (2026-10-05:
      a colleague needed a token and got a note about an outage instead.) Every physical fact it depends on (a button, a port, a menu path) is checked against
      the vendor's spec for the exact model; a sibling model or a forum post is not evidence.
      (2026-10-09: a colleague was told to press a BIOS button his motherboard model does not have.)
- [ ] **Whose account is it?** For a draft written in someone's voice, trace each claim that they
      agreed, approved or signed to their own words. If only a record says so, attribute it to the
      record. Keep a differing recollection separate; do not decide validity from the discrepancy.
      (2026-12-13: a draft turned a vote reported in minutes into personal assent. The earlier
      review could have caught the change of speaker without knowing the sender would dispute it.)
- [ ] **Class listings.** A delivery that lists the members of a class (machines, files, people) is
      held against a census of that class from every source that names a member, retired, pending
      and commented-out entries included; name each one left out and why. (2026-10-05: the machines
      panel copied only the active rows of a hosts file and left out two machines listed in its
      comments.) A view built from DATA rows (usage, logins, activity) lists only who has data:
      build its rows from the roster and join the data on, so a member with no data shows as a
      zero. Read each name as he will: a lowercase or id-shaped name among written-out ones is a
      data defect. (2026-11-18: a tokens-per-person graph built from ledger rows left out an active
      colleague with no calls and showed another colleague's name in lowercase; its reflection had
      the people table in context, checked neither, and the owner named both.)
- [ ] **A design serves the needs that were stated.** A design or plan handed over (a network
      layout, an architecture, a list of phases) is held against what was asked. Every component
      and phase names the stated need it serves; one that serves a need nobody stated (office
      access, internet, a backup path) is drawn OPTIONAL, and the assumption behind it is asked in
      one line instead of built in. (2026-10-19: asked to keep robot traffic apart from office
      traffic, a target diagram drew a new cable from the main router to the robot switches and
      made its phase mandatory, for a need nobody had stated; the colleague asked why the switches
      needed that link at all.)
- [ ] **Can a newcomer follow one case?** For a guide that teaches a process, set the summary
      aside. At each step, use the page to explain what changes, who gets the result and how
      the proposed improvement helps. Flag any step that needs insider knowledge to connect
      the example to the figures. (2026-12-15: a guide put four stages on page 2 and eight
      categories of work on page 8. The reader had to work out which hours belonged where.)
- [ ] **What work disappears?** For an automation estimate, check whether even the optimistic
      case keeps every handoff. Compare it with one job redesigned through acceptance. Count
      setup, reuse, review and rework. Keep hours saved on that job separate from hours saved
      across the team. Which dependency actually moves delivery? (2026-12-15: three scenarios
      varied the speed of design tasks. The model was already in the first review. It missed
      reuse of a whole assembly and converted labour savings directly into days.)
- [ ] **Compare the reference workflow before the redesign.** When a named product is the
      model, try the same example in both. Which actions or objects does the new version
      require that the original does not? Make one edit that changes the result. Compare
      what each saves and what each does after reopening, using the same inputs.
      (2026-12-15: an editor passed its own tests but required separate AND and OR blocks.
      In the original, the connections themselves combined the conditions.)
- [ ] **A generator is tested on a second input.** When the ask is a repeatable method, check
      a different input with the same code and no hand tuning. Compare each requested output
      with its starting template. Count preparation, retries and repairs per accepted result.
      A tuned example is a baseline, not evidence that the method scales. (2026-12-13: repeated
      work on one illustrated face did not test the cast. The two-person trial then fitted both
      bodies but left one face unchanged and the other without fitted controls.)
- [ ] **A rebuilt or copied artifact re-inherits every old correction.** When a turn rewrites
      content into a new artifact (a new layout, a merged version, a copy for another audience),
      list the dated corrections in the note or recipe that governs that content and grep the new
      artifact for each one before "clean". Checking only the new ask lets an error that was
      already corrected ride along into the copy. (2026-10-28: a field guide rebuilt into linear
      steps still told the reader to press a power button his robot model does not have; the
      governing note had already ruled that step out.)
- [ ] **A replaced value leaves its old sources in the same turn.** When a turn replaces a value
      that other work builds on (a count, a name, an address, a price), grep for the old value
      and list every file that still states it: the older record, and each list or page made
      from it. Each one is corrected now, or marked as replaced on its first line. A note that
      the rebuild comes in a later unit does not stop the next reader, who takes the old file as
      the source. A question that a worker sends up for the owner is held against the newest
      record of that value before it is passed on. (2026-12-06: a plan cut a town's census from
      80 households to 32 families and recorded the new count. The older record and two lists
      made from it kept the 80, left for a later unit. A day later a builder read one of those
      lists as the source, its question reached the owner on that number, and the owner had to
      correct the size of the town a third time.)
- [ ] **A move leaves no copy behind, and a picture is one window.** When a delivery gives content
      a new home (a panel becomes a tab, a card becomes a popup, a list moves to another column),
      the old home leaves in the same delivery. Read the ask for every "put X there" and check
      that X is gone from where it was: look for the same data shown twice, on real data, below
      the first screen too. A page whose columns scroll inside it hides a block under the window's
      edge from every plain picture, and a picture of a switched-off page shows nothing of it.
      (2026-11-28: a plant's panels were to go onto the map and the robot details into a card. The
      plan gave the new homes and no fate for the old card under the map, two turns went live with
      both, and their reflections read pictures that stopped at the window's edge, one of them of
      a page that was switched off. The old panels were found on the live page by its owner.)
- [ ] **A live presentation fits one viewport.** In the unmodified file, check the opening and
      busiest views at laptop size with browser bars. Measure the actual inner dimensions, each
      pane's overflow and the bounds of its labels. Read adjacent values in an unscaled screenshot.
      (2026-12-14: layer clicks passed while the graph and its inspector scrolled separately. At
      1280×620 the opening graph extended 1,049 px beyond its pane.)
      When a view gets smaller, compare the primary actions on the old and new opening screens.
      For each editor moved into a panel, look for a visible button named for what it edits. Use
      it without a shortcut, change a value and check the result. (2026-12-14: a redesign kept
      all 12 controls behind Settings but lost the visible way to edit network parameters.)
      **Measure the fitted picture.** On each viewport, compare the visible image with its
      frame. If the picture must grow, compare the same source before and after. Check for
      cropping and stretching. (2026-12-15: all six views fit on screen. At 1280×720 a
      690 px player showed only 384 px of video. The smaller player showed 512 px.)
- [ ] **An asked-for control is found cold, as a control.** When the ask names a control or another
      visible thing (a button on a named card, a switch, a field), open the picture and look for it
      without the source and without knowing where it is. Its presence in the page, a passing click
      test, or the right words somewhere in the picture do not count: text with no border, no fill
      and no icon reads as a caption. Check every named item of the ask this way, not only the item
      the last correction was about. (2026-11-29: a "turn the map 90°" button went live as
      borderless grey text at the end of a card's title row. The review and its reflection opened
      the same full-window picture to check that an old card was gone; neither looked for the
      button. Two hours later the owner reported that the button was still not there.)
- [ ] **An asked-for look is judged on the view the page opens with.** When the ask is about how a
      page looks (a background, stripes, a colour scheme, a layout), open the picture of the view
      the page opens with, then one per preset it offers (each zoom, each tab). For each, name the
      strongest shapes before you look for the asked-for thing: which stripes, blocks and lines, and
      in which direction. Then list what sits on any new layer (rails, bars, neutral fills) against
      its darkest tone. A picture the main turn already called fine is read again, cold: its verdict
      is not evidence. (2026-11-29: day tones behind a timeline went live after a look at the 7-day
      picture. The opening 24-hour view was one tone crossed by light row rails: horizontal stripes
      where vertical ones were asked for. That picture was in the turn and in its reflection, and
      neither flagged it. The owner reported the stripes thirteen minutes after go-live.)
- [ ] **Like items are compared with each other.** When a picture or a table shows several items of
      one kind (modules, cards, rows), list for each item the lines and parts it carries. An item that
      lacks what its neighbours show, or prints a dash where they print a value, is a gap, whatever the
      reason in the data: the reader cannot see the reason. An oddity the main turn noticed and passed
      as "known" is the first to check. The repair shows what is known in the same place (a floor with
      its sign, a band, a value computed from the others and marked), never a guess; then read the
      correction itself for the next hole of the same kind. Do the same on every surface that shows
      the items (the mouseover or detail card and any list, not only the picture), and hold the repair
      to the same test: it looks like its neighbours, and what differs is said in its text, not drawn
      as a style of its own. (2026-11-30: a battery of six modules went
      live with five charge bars. The lead module announces no charge of its own, the build's rule said
      never to guess, and its bar, its percent and often its current were left out. The review read the
      enlarged picture, saw the gap and passed it, and the reflection had the same picture. The owner
      reported the missing bar twenty minutes later. The bus had held a floor for that charge all
      along, and the first correction still left the same module's temperature blank, ordered a striped
      bar for it and left its mouseover unopened: four rows where the others had twelve. The owner
      reported the module a second time before the first repair was live.)
- [ ] **An ability given to one kind of item is checked on the kinds beside it.** When the ask adds
      an ability (close, dismiss, fold, rename, drag) to one kind of item, list the other kinds of
      item the same surface shows, and say for each whether the reason for the ability reaches it.
      Build only what was asked. In the delivery, name each kind the reason reaches and offer the
      ability for it as one choice: the owner answers with a tap and does not have to find the gap.
      A rule about one counter or one list (what counts, what is shown) is held the same way against
      the other counters of the same thing. (2026-12-06: a Dismiss was ordered for the report rows of
      a chat window and went live there. The decision cards at the top of the same window could
      still be closed by the owner only with an answer. The brief did not name them, and the owner
      asked for the same button on the cards two hours after the first order.)
- [ ] **A feature built here is a feature shipped.** TinkerClaw is a public fork: anything merged
      into `develop` reaches clones without our keys, seats or services. Hold a new capability
      against a fresh clone: bundled on, dormant or off; which key or paid service it needs; what it
      does without it (dormant, no calls, no error lines); how the user learns it needs one; what
      switches it on. An unanswered row is a gap. (2026-10-06, Broca retrieval v2, seven
      reflections, none asked how the Jev-dependent capabilities would ship; the owner had to.)
- [ ] **A moved trigger keeps its old flaws, without the old cover.** When a turn changes where or
      when something runs (same session → own session, in line → queued, one process → two),
      re-read every firing condition it inherited. (2026-10-09: the background Fractal kept firing
      on any `final`, including the early final of a prompt folded into a running turn, and started
      blind while the turn ran.)
- [ ] **The scope he named.** A class ask with no bound ("our saved X", "does X work") covers the
      whole class over its whole history; a reply that checked a slice without saying so in its
      first line is a gap. (2026-10-09: five sessions checked, he wanted every fractal turn ever
      run; the census covered 2,675; recipe `fractal-census`.)
- [ ] **Fractal waits until the longjob ends.** A job that spans turns is one task. Do not start
      a reflection on an early `final` while the card is still running; the thinking line stays
      below until the work is over. (2026-10-25, raised twice in one night.) Sister of the
      2026-10-09 moved-trigger miss above. The gate is code. This line is the doctrine so the next
      reflection does not re-derive it.
- [ ] **Long jobs need the card, in this chat, before the work.** A job that outlives the turn is
      unfinished until he can see it running: start the longjob card (skill `longjob`), then end
      the turn and let the wake come back. A question about progress, about whether the wake will
      come, or a missing progress bar is a gap: the recipe already exists, skipping it is the miss.
      (2026-09-29; 2026-10-06; 2026-10-18.)
- [ ] **A named-file delete is one inode.** `ls -li` before, delete that inode, `ls -li` after. A
      sweep, a glob or a "while I am here" tidy is a gap. (2026-10-07: an ask to delete one
      corrupted file became ~10 GB gone, two datasets among them.)
- [ ] **A status answer is a delivery too.** "Where are we", "what is pending": the recipe that
      governs that work shapes the answer, and its report artifact (a commit diagram, a Gantt, a
      test sheet) is part of what was expected. (2026-10-05: the coding recipe's diagram step never
      ran; the owner noted both the missing diagram and the wrong recipe.)
      For each feature marked ready, read what the test actually checked. For a visible feature,
      match the claim to the opening screenshot before any test action. (2026-12-15: a calendar
      test checked seeking and page width. The opening view showed a date field and clip cards,
      not a month grid or a timeline with labelled events.)
- [ ] **The delivered reply is the artifact too (2026-10-04).** When a chart or image is owed
      inline, check the reply text against the channel's rendering procedure. In Tinker an
      `[embed ref=...]` alone fails the inline-diagram contract even when the file exists; a
      screenshot of a separately hosted page never satisfies it. (Origin: a Gantt chart that never
      appeared in the chat.) Grep the reply for a raw HTML tag outside a fenced block: the Tinker chat
      renders markdown with raw HTML off, so a bare `<img …>` line reaches the reader as a line of
      code. A picture is `![title](/tinker/diagrams/<file>)`, or an `<img>` inside an `html-render`
      block. (2026-11-21: two replies in one evening carried a bare `<img>` line; nobody saw a
      picture, and the reflection on the first one did not read the reply against the procedure.)
      A page, a document or a picture he asked to be shown belongs in the mega-chat reply itself.
      The Full answer button, a ticket send, or a panel card is extra, not a substitute.
      (2026-12-08: a page rewrite sat on disk and the butler answered a missing-delivery report by
      sending another brief; this chat still did not hold the page.)
- [ ] **Check the first document reply before a complaint.** In the rendered reply, find the
      action for the requested version. If a local copy is the fallback, compare the full path
      in the reply with the verified path on the reader's machine. (2026-12-15: the PDF marker
      rendered as text. The retry gave the server path and only the folder on the other machine.)
- [ ] **A complaint about what he SEES is measured where he sees it (2026-11-21).** When the ask
      is "I see X" (duplicates, too many rows, a wrong number on a page), check that the turn
      counted X on that page or on the API the page reads, before it built or briefed a fix. A
      count from the store behind the page includes what the page hides. (A "duplicated cards"
      complaint was counted in the database, where two thirds of the open rows were hidden noise;
      the first fix folded those, and the list he looks at went from 263 rows to 259. The real
      cause, one matter spread over several cards, was found only when the page was loaded.)

### Green is what the OWNER can observe

- [ ] No "fixed" / "wired" / "works" survives without re-running the failing operation and
      watching it come back green. A build that compiles, a file that saves, a test that passes:
      none is the change appearing where he looks. Climb only as far as the claim needs, never
      claim above where you climbed:

  | claim about…                                | valid green                                                                                                                                                                                       |
  | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | text / wiring / a value being present       | find the string in the SERVED output of the URL he named, loaded as him                                                                                                                           |
  | how something LOOKS (colour, logo, spacing) | a render you actually LOOK at: screenshot or drive the browser                                                                                                                                    |
  | a motion / blink / pulse / animation        | the same LOOK: a screenshot or a driven UI. Sound is not green                                                                                                                                    |
  | a control that appears only after an action | DRIVE the interaction first, then look in THAT state                                                                                                                                              |
  | code you edited but did not deploy          | say **written, not running**: source ≠ built ≠ restarted                                                                                                                                          |
  | a file / document he should open            | a clickable path or a media attachment that opens on HIS machine; naming it is not a link. A path that was hard to click (2026-10-18 11:29, the Ink & Switch PDF) is the same miss as 2026-09-16. |
  | a file he RUNS (macros, a script, a tool)   | the delivered file, unpatched, run in HIS program                                                                                                                                                 |
  | a physical result (a print, a robot move)   | the device's own record of THAT attribute (pages per colour, a position), read before and after. A job list's "completed" proves the hand-off only                                                |
  | a fault that comes and goes (model, link)   | a count of real use before and after the repair: tries, and how many failed. One good try or a replay clears nothing                                                                              |

- [ ] **A fault that comes and goes is cleared by a count, not by a good try.** Count real use
      before and after the repair (a model: `python3 -I
~/.openclaw/workspace/scripts/model-turn-outcomes.py <model> --since <day> --split <repair
time>`). Too few tries after it: the claim is "not proven yet", with the count so far. Then
      look for a result that speaks against the claim, in the worker's own folder and in every
      earlier ticket on the same ask, another area's too. And see who closed the step: a model
      does not close its own repair.
      (2026-12-20: a small local model was reported as repaired on four replayed prompts and one
      live turn. The replay that had "stopped halfway" had hit the replay's own round limit; none
      of 45 real turns had. A blind comparison had scored the new prompt lower on 11 of 15
      answers. It was reported two hours before, in a ticket of another area: the answering chat
      was refused that ticket, and its brief to a fresh worker named neither the ticket nor its
      folder. The turn that closed the step ran on the model under repair.)
- [ ] **What did the passing test prove?** For an automatic action, trace one real selection
      from the click to the input the calculation actually read. Compare the requested result
      before, after and on reload. Separate a correct refusal, manual assistance and a test
      fixture from success on that input. (2026-12-15: the browser suite passed because a test
      scene worked and the real one failed safely. The click read zero samples despite three
      visible feeds. None of the three positions changed.)
- [ ] **Does the affected account need a new login?** Compare the recommended panel action
      with the original request. A selector can prove a seat is unavailable, not that the
      machine lost its login. For a switch alone, report the refusal and the active account.
      Do not turn it into a sign-in request or a credential search. (2026-12-16: one incomplete
      record led to a sign-in button on a seat switch.) Before recommending a sign-in or a
      seat, check that account's existing allowance and the route the failing request uses.
      Neither proves the other. If either check is blocked, say which. (2026-12-15: a host
      CLI reported Free. The hosted gateway later showed a weekly allowance, but its saved
      settings lacked the subscription endpoint. The original error was not captured.)
- [ ] **Can the recipient sign in?** A working preview and a saved browser test do not prove
      access. Check that the reply names a private sign-in action verified on the recipient's
      device, or says what blocks it. Do not read, print or use a saved password to test delivery.
      (2026-12-15: the reply pointed to a line in a test script instead of a usable control.)
- [ ] **The page he named, not the page behind it (2026-10-07).** Asked to add an item to a named
      wiki page, a turn decided that page was an alias, edited a neighbouring page, and called it
      done because that file grew. The named page renders a static one-pager and never shows that
      file; the colleague saw no change. File size on a neighbour is not green: load the exact URL
      from the ask, with his login, and find the new string there.
- [ ] **A link that opens on his machine, not on ours (2026-10-08).** Asked for an HTML index to
      open, a turn sent it as a media attachment plus a path. The gateway sends host-local files as
      media only when they are images, audio, video, PDF or Office files
      (`HOST_READ_ALLOWED_DOCUMENT_MIMES` in `src/media/web-media.ts`), and a path opens on the
      gateway host, while the colleague's browser reached the chat through a tunnel: he saw "media
      failed". Before calling a file delivered, check its type against that list and ask where the
      reader's browser runs. Anything else goes out as an http URL he can reach, fetched once with
      curl: 200, the right content type, the same md5 as the source.
      A type on that list is necessary, not sufficient (2026-12-22): the page must also render the
      directive. The Tinker UI showed every `MEDIA:` line as dead text until `24ec523f15`, and a
      turn told a colleague to click a re-attached PDF she could not open. Check the served bundle
      (`command grep -c 'MEDIA:' tinker-ui/dist/assets/index-*.js`) before calling it delivered.
- [ ] **The delivered file, in the program he runs it with (2026-11-03).** A macro workbook was
      "verified" by a harness that swapped its Excel-only calls for stand-ins and called inner
      functions instead of the buttons. The user opened the delivered file and every button raised
      a runtime error; that day's reflection had the patched lines in front of it and wrote
      nothing. A harness that edits the artifact under test proves another program: run the
      delivered file in the user's program (the download log's user agent says which), press the
      real entry points, stub only modal dialogs, and assert nothing else changed.
- [ ] **Green on one mode is green on one mode (2026-12-01).** When the thing claimed to work has
      several modes of one kind (a camera's colour and depth views, both directions of a belt, each
      robot of a fleet, each language of a page), take the list of modes from the product itself and
      prove each one, or name in the claim the ones not proven. A check that tests one mode at the
      source does not clear the others either. (A camera that answered for the first time was
      reported as working on two colour pictures. The page lists a depth view beside the colour
      one, and that view gave no picture. The owner met it on the page fifteen minutes later, and
      the first answer to his question again tested colour only and called the cameras fine.)
- [ ] **Check every output, not just the active window.** For automatic playback, use muted
      fixtures with two chats, a missing source and a switch during a delayed start. Check which
      reply is highlighted and which players receive a start. Test independent outputs with
      stub players and default settings. (2026-12-15: a presence check missed lines without a
      source chat, and the host could play a second copy without checking the selected chat.)
- [ ] A precondition in his report IS the test setup. If you cannot render it, the appearance is
      UNVERIFIED; never upgrade a string match into a claim about what he will see.
- [ ] **A write to shared data is not finished until you LOOKED at what reads it.** Count what the
      reading surface shows now (rows, chips, options, dots) against before. A count that moved by
      an order of magnitude is the finding, in either direction. Cheap count (an RPC, `grep -c`, a
      `querySelectorAll` in the live page): get it; otherwise say UNVERIFIED.
- [ ] **Find readers by the stored key, not the new helper.** When a stored value changes form,
      check every direct reader, including apps outside the migration test's folders. Replay the new
      form with synthetic data through each distinct read path. (2026-12-15: a test compared copies
      of a resolver. The mail-triage view had no copy, sent the reference as the value and lost Dismiss.)
- [ ] **A threshold in someone else's units is a hostage to their rescaling.** An absolute cut on a
      vendor score, price, token count or benchmark index will one day mean something else without
      anyone editing it. Prefer an ordinal or relative cut; where an absolute one is unavoidable,
      the refresh pipeline owes it a population check that fails closed.

Each row was bought with a repeat failure: stale dist after a source edit, three times on
2026-07-30; a correct hex colour in the served DOM that rendered as nothing (2026-08-04); a control
behind an expander "verified" twice without expanding (2026-08-11, the owner's report named the expand
step as the setup); a "blink" shipped as a sound (2026-09-06); sixty sheets reported as printed in
colour from a printer's job list, which records no colour, came out grey; the printer's own page
counters per colour would have shown it (2026-12-18; on 2026-09-16 a print sent from a dialog had
already failed silently, with nothing reaching the printer). The shared-data rule (2026-09-05): Artificial
Analysis rebased its index, scores fell ~15–25 %, the cron wrote them correctly, and the literal gate
`53` cut SMART MODELS from 23 to 2. Every check was green; the owner found it in the model picker.

### Count the class: one instance is a sample, not an incident

When a defect is found in ONE instance of a class, ask how many others are like it, and count. A fix
to the one instance he noticed leaves the rest broken and fakes a repair. Trigger: any sentence of
the form "this one was in the wrong form / place / state".

- [ ] **1. Define the class** (all recipes, all routes that read a path, all outbound numbers, all
      memory files claimed but unverified).
- [ ] **2. Enumerate it** mechanically: `ls`, `grep`, an RPC listing, a query. Never from memory;
      memory produced the defect.
- [ ] **3. Report found / fixed / left.** "1 fixed" is a status; "18 found, 1 fixed, 17 left, here
      is why" is a finding.

(2026-08-22: one recipe in the wrong form; the census showed the matcher's catalog held 29 entries
while the library listed 73, because the scanner reads only `<dir>/<slug>/recipe.md` one level
deep. The owner had to ask for that count.)

### Memory, ripple, recipe, preempt

One word each when there is no signal. These sit under the core's action ladder: a recipe or code
change beats a note.

- [ ] **RECIPE: does a recipe govern this task class?** Check the real inventory, never memory.
      One fits: follow it. One nearly fits: use it AND improve it this turn. None fits a task that
      will recur: create it now in the canonical form the engine can match. A lesson about HOW to do
      a recurring task goes into the governing recipe as a step, a constraint or a Failures Overcome
      entry; a lesson parked as a "memory candidate" is the deferral this kills.
- [ ] **A named host is a catalog lookup (2026-09-03; SharePoint 2026-09-23).** A prompt naming a
      site, host, format or skill (YouTube, Gmail, Amazon, Copilot, SharePoint, a torrent, the
      programming wiki, a URL) makes the inventory check mandatory; a prompt that names the skill IS
      the scan, so run it. ("Did you forget we have a youtube skill?" 2026-04-23 and 2026-09-03;
      `sharepoint-download` shouted four times on 2026-09-23.)
- [ ] **MEMORY: does the next session need something no recipe or code can carry?** A preference,
      a decision, a correction, a hard-won gotcha: write it now and name the path. Never a one-off
      fact. A lesson he taught twice goes to high prominence in the memory index, and you say so.
- [ ] **An order keeps the scope of the prompt it came from.** Before a brief, a new card or a
      memory note restates an order of his, find the prompt it came from. A prompt that opens
      `Regarding "<title>"` is his answer on that card: its general words ("from now on", "no X",
      "we use Y") are read inside the card's subject. A brief or note that makes them a house rule
      is the gap: correct it, never store it. (2026-12-17: an answer on a judge's fallback card was
      briefed as a reroute of all light model work, and the reflection on that turn stored it in
      memory as a standing order. The owner narrowed it to the card 48 minutes later.)
- [ ] **RIPPLE: what did this make stale?** Code, docs, memory, and public surfaces you cannot edit
      from here (READMEs, sites, posts, store listings). Staleness you merely noticed counts the
      same as staleness you caused. Follow fixed cascades to their end. Under two minutes: fix it
      now; larger: a tracker entry; external: a bookmark naming the surface, what went stale and
      how to update it.
- [ ] **PREEMPT: done this twice?** Encode the trigger so it fires unasked: "When [trigger], do
      [action]" if reversible, "When [trigger], PROPOSE [action]" if not. The test: could a future
      session, reading only the stored rules, do it automatically? Never auto-encode anything that
      deletes, sends, publishes, restarts or spends.
- [ ] **A "gone" or "fixed" claim about what he SEES is checked where he sees it.** When the turn
      says a bubble, block or text is gone from his chat, read `chat.history` for that chat and count
      the user rows that still carry it, before writing "nothing to report". (2026-10-10: a turn said
      "the Fractal block is gone" at 18:28; history was already serving a 12 KB `<turn_context>` row
      as his prompt, and at 19:36 the large green blocks were still showing.)
