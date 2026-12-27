---
file: panels.md
purpose: Spatial layout + visibility contract for every Tinker UI panel. Defines which panels live where, which can coexist, and what happens when the user switches modes/tabs. The contract is enforceable — bugs like "Control Panel stays visible when I click Sessions" are caught by the verify blocks in this frontmatter.
audience: AI
last_verified: 2026-06-10
last_verified_commit: HEAD
single_owner: yes — panel-layout facts live here, not in tinker-ui.md. tinker-ui.md owns the visual language (chip styles, fonts, colors); this file owns the SPATIAL contract.
see_also: tinker-ui.md (visual language, chip families, per-component design), flows.md (event flows that drive panel updates), topology.md (which process renders the UI), ui-persistence.md (which chrome state survives a reload — the collapse/flag/choice store)
verify:
  - name: hive door unit tests pass (tokens, forged headers, no gateway secret in the page, WebSocket rewrite, revocation, rate limit)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/door.test.mjs
  - name: hive door multi-user rules pass (own Main, who sees which chat, events, soft vs admin delete, admin API, per-person UI state)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/multiuser.test.mjs
  - name: tokens per person (2026-11-18) — who a model call belongs to, the usage day (07:00 in a named zone), who gets a row, the report command, the admin-only /tinker/door/api/usage route
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/usage.test.mjs
  - name: tokens per person with no door (2026-11-20) — the owner's own row from his ledger, other hosts' people joined by day name, a failed peer costs only its rows, /api/usage answers only its own page and keeps its answer
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/own-usage.test.mjs
  - name: a Pulse metric that stops is shown as stopped (2026-11-21) — health recorded for every poll failure including the quiet ones, stale marker and ONE owner task raised once and resolved on recovery, retired metrics not polled and shown "ended"
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && pnpm test extensions/tinkerclaw-pulse-panel/src/store/health.test.ts && cd tinker-ui && npx vitest run src/panels/presence-graph.test.ts
  - name: the Pulse graph header still paints the health marker, and the poll runner still records the quiet failures (2026-11-21)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 -c 'g=open("tinker-ui/src/panels/presence-graph.ts").read(); a=open("tinker-ui/src/app.ts").read(); p=open("extensions/tinkerclaw-pulse-panel/src/pollers/index.ts").read(); assert "pg-health pg-health-" in g, "chartHtml no longer paints the health marker"; assert "grp.marker = healthMarker(" in a, "the Pulse tab no longer hands each graph its health marker"; i=p.find("} catch (err) {", p.find("async function pollOne")); assert 0 < p.find("recordPollFailure(db, metric.id", i) < p.find("MissingLocalStateKeyError", i), "pollOne must record a failure BEFORE the quiet-skip branches, or a missing credential stops a graph silently again"'
  - name: GA4 website gaps refill at boot (2026-11-21) — an empty past day gets GA4's full-day total at 22:00 UTC, a day with a point is untouched, retired metrics are skipped, no credential is quiet
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && pnpm test extensions/tinkerclaw-pulse-panel/src/pollers/ga4-backfill.test.ts
  - name: hive door chat keys are case-folded (another person's Main in capitals is still theirs, never a new chat to claim)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/acl.case.test.mjs
  - name: hive door shared Main (DOOR_SHARED_MAIN, 2026-11-24) — one chat is everyone's Main when it is set, and "*" in visibleTo lets every seat see a chat
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/acl.shared-main.test.mjs
  - name: hive door revocation (2026-12-14) — a revoked or rotated token ends that person's open sessions and sockets, and an unparsable request target gets 400
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/door.revocation.test.mjs
  - name: hive door WebSocket upgrade is checked against the origin allow-list (2026-11-20) — an unlisted origin is refused before the gateway sees it
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && node --test scripts/hive-door/ws-allowlist.test.mjs
  - name: multi-user USERS panel sits at the bottom of the right rail, hidden by default, opened only for admins (2026-10-06)
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 -c 'a=open("tinker-ui/src/app.ts").read(); i=a.find("id=\"amygdala-panel\""); j=a.find("id=\"hive-users-panel\" hidden"); assert i>0 and j>i, "USERS panel missing, not hidden by default, or not after the Amygdala panel"; assert "if (me.admin && panel && body) initHiveUsersPanel" in a, "the USERS panel must open only for admins"'
  - name: single source of truth for "session busy" (FORK 2026-05-16 — chat/sending/sessions/prefrontal must not disagree)
    cmd: python3 -c 'import os,re; t=open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/app.ts")).read(); assert "function runBelongsToViewedSession" in t and "function scopedActiveRuns" in t and "function viewedSessionBusy" in t, "the shared busy/scope helpers were removed — the four panels will silently re-diverge (chat stuck on sending, prefrontal idle, sessions thinking)"; assert re.search(r"budgetScope ===\s*.all.\s*&&\s*latestTreeFromExtension", t, re.S), "buildPrefrontalTree no longer gates the extension-tree shortcut on budgetScope===all — the session/all toggle is being ignored by prefrontal again"; assert "if (sending && !viewedSessionBusy())" in t, "the sending pill no longer checks viewedSessionBusy — it will stick on sending forever whenever another tab has a run"'
  - name: every left-nav tab in app.ts is listed in this panel doc's tab matrix
    cmd: bash -lc 'cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && tabs_in_code=$(grep -oP "<button class=\"nav-btn[^\"]*\" data-tab=\"\K[a-z-]+" tinker-ui/src/app.ts | sort -u); tabs_in_doc=$(grep -oP "^\| +\`\K[a-z-]+" TINKER_UI_DESIGN_BIBLE/panels.md | sort -u); missing=$(comm -23 <(echo "$tabs_in_code") <(echo "$tabs_in_doc")); test -z "$missing" || (echo "tabs in code but not documented: $missing"; exit 1)'
  - name: exec-panel hide branch exists in switchTab
    cmd: bash -lc 'cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -q "exec-panel.*display\|hideExecPanel\|execPanel.*hidden\|applyExecPanelVisibility" tinker-ui/src/app.ts || (echo "exec-panel has no hide branch in app.ts — the bug this doc was written to catch is still present"; exit 1)'
  - name: prefrontal panel is render-always (no conditional return that suppresses it entirely)
    cmd: bash -lc 'cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && grep -q "renderPlanSection\\|renderInferredPlan\\|prefrontalCtrl.update" tinker-ui/src/app.ts || (echo "prefrontal panel render path is missing"; exit 1)'
  - name: prefrontal re-renders on user-driven view changes (FORK 2026-05-17 — session-switch + scope toggle, not only WS events)
    cmd: python3 -c 'import os,re; t=open(os.path.expanduser("~/src/tinkerclaw/tinker-ui/src/app.ts")).read(); assert "function setBudgetScope(" in t, "the single budgetScope setter is gone — the Models and Prefrontal scope toggles will re-diverge and one of them stops working"; _s=re.search(r"SCOPE_TOGGLE_IDS\s*=\s*\[(.*?)\]", t, re.S); assert _s and "budget-scope-toggle" in _s.group(1) and "prefrontal-scope-toggle" in _s.group(1) and re.search(r"of\s+SCOPE_TOGGLE_IDS", t), "both scope toggles must bind through the one SCOPE_TOGGLE_IDS -> setBudgetScope path — the prefrontal-scope-toggle was a dead control with no handler (2026-05-17 bug)"; assert re.search(r"function switchToTab\b[\s\S]{0,1600}(updatePrefrontalTree\(\)|refreshViewedSessionIndicators\(\))", t), "switchToTab no longer refreshes prefrontal (directly or via refreshViewedSessionIndicators, which calls updatePrefrontalTree) — it goes stale and shows the prior session thinking no matter which session you select (2026-05-17 / 2026-06-04 bug)"'
  - name: call-timeline-host-is-a-static-sibling — the CALL TIMELINE's #cache-timeline host is the next sibling of #cache-panel-body inside the CONTEXT WINDOW fold, the body renderer never emits it, and it is mounted once (context-window-panel.md P9 and its 6.4 gate timeline-outside-the-rewritten-body; FORK 2026-09-24, B5). Resolves paths like prompt-queue.md (BIBLE_DIR, else the shared checkout); FAILED as a CONTROL @b181d0a623f^
    cmd: cd "${BIBLE_DIR:-$HOME/src/tinkerclaw/TINKER_UI_DESIGN_BIBLE}/.." && python3 -c 'import re; q=chr(34); a=open("tinker-ui/src/app.ts").read(); c=open("tinker-ui/src/panels/context-cache.ts").read(); assert a.count("id="+q+"cache-timeline"+q)==1, "the #cache-timeline host is missing or declared twice in app.ts (panels.md, the CONTEXT WINDOW bullet)"; g=re.search("data-section=.cache. id=.cache-panel.>(.*?)data-section=.eeg.", a, re.S); assert g, "the CONTEXT WINDOW fold (data-section cache, id cache-panel) is gone, or no longer sits between THALAMUS and the EEG inside Models (panels.md)"; assert re.search("<div id=.cache-panel-body.[^>]*></div>[^<]*<div id=.cache-timeline.", g.group(1)), "#cache-timeline is no longer the static NEXT SIBLING of #cache-panel-body in the CONTEXT WINDOW fold. renderCachePanel() rewrites that body on every event, so a canvas inside it dies within one model call (context-window-panel.md P9)"; assert "cache-timeline" not in c, "context-cache.ts, the body renderer, now emits cache-timeline: every innerHTML rewrite would recreate the host (P9)"; assert a.count("mountCallTimeline(host")==1, "the call timeline must be mounted exactly ONCE, by syncCallTimeline: a re-mount throws away its store binding, focus and perf ring"'
---

# Tinker UI panel system

This file owns one fact: **for any given UI state, which DOM regions are visible, and which are hidden**. It is the contract every panel renderer and every event handler in `tinker-ui/src/` must satisfy. The verify blocks above turn the contract into merge-gate invariants — change the layout, change this doc, change the code, all three.

## Surface inventory

The Tinker UI is a single-page HTML app. The DOM has a small set of named regions, each with one purpose. Every panel lives in exactly one region.

```
┌────────────────────────────────────────────────────────────────────┐
│ topbar                                  (always present, mode-aware)│
├──┬─────────────────────────────────┬───────────────────────────────┤
│  │                                 │ right-panels                  │
│  │ chat-area                       │   ├─ sessions                 │
│ L│   (messages, input)             │   ├─ models (+ context window,│
│ E│                                 │   │  thalamus and EEG groups) │
│ F│                                 │   ├─ prefrontal               │
│ T├─────────────────────────────────┤   └─ amygdala                 │
│ N│ ctx-timeline                    │                               │
│ A│   (turn anatomy + call columns) │                               │
│ V├─────────────────────────────────┴───────────────────────────────┤
│  │ bottom-right                                                    │
│  │   (status, scope chips, version)                                │
└──┴─────────────────────────────────────────────────────────────────┘
```

Plus three **overlays** that can sit ON TOP of the layout:

- **alt-view** — full-pane replacement for the chat-mode layout. Mounted at the same place as `chat-area` + `right-panels` + `ctx-timeline` + `bottom-right`, but covers them. Activated by any left-nav tab other than `chat`.
- **exec-panel** — persistent left-edge HUD (FORK 2026-05-12; backed since 2026-07-24 by the split panel plugins: `tinkerclaw-pulse-panel` graphs, `tinkerclaw-task-panel` calendar strip + task board, `tinkerclaw-cron-panel` cron board — `tinkerclaw-control-panel` is a deprecated no-op shell). Three sections: graphs / 7-day calendar strip / live task board. Behind the hive door, an admin's Pulse **Graphs** section opens with a **Tokens per person** chart (2026-11-18, `panels/token-users.ts` drawn by `presence-graph.ts` like every Pulse graph): one coloured line per person, their running total of the week (cumulative, restarting every Monday at 07:00 on the viewer's clock; the owner's choice 2026-11-20), opening on the last two weeks, for everyone but the admin looking, every active person included even at zero, from the door's admin route `/tinker/door/api/usage` (`scripts/hive-door/usage.mjs`: LLM ledger, then chat owner); absent for regular people. With no door (one person's own agent, 2026-11-20) the same chart comes from the page's own server, `/api/usage` in `scripts/tinker-prod-ui.mjs`, which serves what `scripts/own-usage.mjs report` prints (run as a child process, answer kept 5 minutes per time zone, same-origin only): the owner's own row summed from his ledger, placed last, on the same axis as everyone, after the people of his other hosts when `data/usage-peers.json` names a command that fetches their report; a host with no ledger shows no chart. Mounted directly under `app`, NOT inside `.right-panels`. Controlled by the **Dev↔Exec** toggle in the topbar — orthogonal to tab nav.
  - **A metric that stops is shown as stopped** (2026-11-21, `tinkerclaw-pulse-panel` `src/store/health.ts`, `presence-graph.ts` `healthMarker`). _Purpose:_ a Pulse graph that stops receiving points must say so on the graph and to the owner, once. _Invariant:_ every poll outcome is recorded in `metric_health` (last success, last error cut short with anything credential-shaped masked, consecutive failures), including the two "quiet" failures (no credential configured, a localstate key that is gone), which still log at debug only. A poll without an answer within 45 s is a failed poll too, and a pass starts only when none is running (2026-12-22, `POLL_DEADLINE_MS`, `passRunning` in `src/pollers/index.ts`). So is a `localstate` file that its job has not written for 10 days plus the metric's own cadence (2026-12-22, `WRITTEN_WITHIN_MS` in `src/pollers/localstate.ts`): without a look at its age, its old number was a fresh point at every poll. A polled metric (SNAPSHOT with a cadence) is **stale** when its newest point is older than 3× its cadence, or `staleness.defaultDays` (3) without one; staleness reads the newest observation, so it does not matter which writer (gateway poller, external refresh script) stopped; a point later than now (a wrong clock) is not the newest one, and `pulsepanel.query` leaves it out. While the computer's own clock says a day before December 2026 (`NO_CLOCK_BEFORE_MS`: an empty clock battery) the timer polls nothing; the refresh button of a graph still does. A stale graph's header reads `⚠ no data since 19 Sep: <poller's reason>` (or `⚠ 4 of 44 lines: …` when only some lines stopped), with each line in the tooltip. A line whose points the page could not load reads `⚠ not loaded: <reason>` (2026-12-22), a graph whose source has failed since its start keeps its place and reads `⚠ no data yet: <reason>`, and a figure without a value shows the same texts; `pending first poll…` is only for a metric that has not been polled yet. While any metric is stale, ONE task (`pulse-stale-metrics`, source `pulse-panel`) sits on the shared task list, which the task panel shows and Zen Mail turns into a card; it is raised when a metric turns stale (per-metric turn-stale memory in the existing `alert_state` table, red/green), edited in place only when the list changes, resolved when the last line has data again, and if the owner dismisses it, it stays closed until another metric turns stale. A metric ended on purpose (`metric_definition.retired_at`, set by `seedMetrics[].retiredAt` or `pulsepanel.metrics.retire`) is not polled, never alarms, and its graph reads `ended <date>`. _Choices:_ a task on the shared list, not a Crons-tab card (those are bound to `jobs.json` cron ids and fed by report files) and not a log line (the refresh log carried `FAIL` lines for weeks and nothing read it); one aggregate task, not one per metric (20 stopped at once on 2026-11-21, 20 cards would bury the rest of the list); the task table is never created by Pulse (it belongs to the task panel; without it, the marker still shows). _Rejected:_ computing staleness in the browser (two copies of the rule), and alerting on consecutive failures alone (a metric fed by an outside writer can be fresh while the gateway poller fails).
  - **GitHub views and clones count one finished UTC day** (2026-12-22, `tinkerclaw-pulse-panel` `src/pollers/github-traffic.ts`). A poll takes yesterday's entry of GitHub's 14-day list; a day without visits has no entry and counts 0. The page adds up one count per UTC day, so taking the newest entry instead counted an old day again on every quiet day.
  - **GA4 website gaps refill at boot** (2026-11-21, `tinkerclaw-pulse-panel` `src/pollers/index.ts` `backfillGa4Timelines`, `src/pollers/ga4.ts` `fetchGa4DailySessions`). Each boot, one GA4 `runReport` per `ga4.sessions:*` metric (not retired) fetches the daily totals for the last 90 days; every past UTC day with no point at all gets that day's full total at 22:00 UTC, labelled `{"backfill":"ga4-daily"}`. A day that already has a point keeps it (the poller's intraday readings are never overwritten), so later boots write nothing new. With no GA4 credential configured it skips quietly.
  - **Where the website visits came from** (2026-11-21, `tinkerclaw-pulse-panel` `src/gateway.ts` `pulsepanel.ga4.report`, alias `control-panel.ga4.report`, read scope; `src/pollers/ga4.ts` `parseGa4ReportRequest` + `fetchGa4Report`). One read-only GA4 `runReport` with up to 3 dimensions from a fixed list (`sessionSource`, `sessionMedium`, `sessionDefaultChannelGroup`, `landingPage`, `pagePath`, `country`, `date`, `deviceCategory`) and metrics from another (`sessions` by default, `activeUsers`, `screenPageViews`, `engagedSessions`, `averageSessionDuration`), `limit` 50 by default and 200 at most; answers `{rows:[{dims, values}], rowCount}`. The property must be one a configured `ga4.sessions:*` metric already uses; anything else is refused before GA4 is called. Same service-account path and token as the poller.
  - **A cron card says what is not known** (2026-12-22, `tinkerclaw-cron-panel` `src/board-store.ts`, `src/cron-data.ts`, `src/gateway.ts`; `cronCardHtml` and `paintCronBoard` in `app.ts`). _Purpose:_ a card with a green dot and no number means "it ran, and everything was read", so whatever is not known must look different. _Invariant:_ a board that cannot be read gives its card a `?` and the reason stands above the cards, while the other boards keep their numbers; a damaged board file is put aside as `<job>.json.damaged-<time>` before a new one is written, and the card names that copy until it is gone; a job that reported once and then missed at least two runs in a row has the grey dot (the red one when its last run failed) and `last report N days ago`, while one that is switched off misses none; a job id that is neither registered nor has a report or a board answers `not_found`. The newest day is read again when its report changed, because some jobs write a first line at the start and the report at the end; a report in a folder that is no real day, or lies after tomorrow, is left out.
- **kit-modal** — ephemeral dialog overlay (FORK 2026-05-14). Appears on recipe card click in the `recipes` alt-view. Two tabs: View (markdown-it rendered body, strips frontmatter) + Edit (raw textarea). Save writes via `POST /tinker/api/save-file`: a `recipe.md` or `kit.md` goes to our own copy, `~/.openclaw/recipes/<slug>/recipe.md`, which wins over the shipped one; any other file is written in place. Allowed are `~/src/tinkerclaw`, `~/.openclaw/workspace/kits/` and `~/.openclaw/recipes/`. z-index 6000. CSS class `.kit-modal-backdrop` / `.kit-modal-dialog`.

## Two orthogonal state axes

The UI surface is the cartesian product of two axes, **not** a flat tab list.

### Axis A — left-nav tab (13 values)

One of `chat`, `overview`, `channels`, `sessions`, `usage`, `cron`, `agents`, `skills`, `nodes`, `config`, `debug`, `logs`, `recipes`. Default: `chat`. Persisted as choice `tab:active` — see `ui-persistence.md`.

| `tab`          | What it shows                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat`         | Default chat layout: chat-area + right-panels + ctx-timeline + bottom-right are visible; alt-view is hidden.                                                                                                                                                                                                                                                                                                              |
| `overview`     | alt-view: high-level dashboard.                                                                                                                                                                                                                                                                                                                                                                                           |
| `channels`     | alt-view: WhatsApp / Discord / Slack / etc. channel state.                                                                                                                                                                                                                                                                                                                                                                |
| `sessions`     | alt-view: list of all sessions across agents.                                                                                                                                                                                                                                                                                                                                                                             |
| `usage`        | alt-view: per-provider usage / cost graphs.                                                                                                                                                                                                                                                                                                                                                                               |
| `cron`         | alt-view: cron job inventory + last-status.                                                                                                                                                                                                                                                                                                                                                                               |
| `agents`       | alt-view: agents config + auth profiles.                                                                                                                                                                                                                                                                                                                                                                                  |
| `skills`       | alt-view: skill / kit catalog (see `recipes`; partially overlapping today, will converge).                                                                                                                                                                                                                                                                                                                                |
| `nodes`        | alt-view: prefrontal node tree across subagents.                                                                                                                                                                                                                                                                                                                                                                          |
| `config`       | alt-view: openclaw.json viewer + dotfiles.                                                                                                                                                                                                                                                                                                                                                                                |
| `debug`        | alt-view: gateway debug snapshots, run-state diagnostics.                                                                                                                                                                                                                                                                                                                                                                 |
| `logs`         | alt-view: rolling gateway logs.                                                                                                                                                                                                                                                                                                                                                                                           |
| `recipes`      | alt-view: kit / recipe library — browseable, searchable, source-aware (ours + downloaded from Journey).                                                                                                                                                                                                                                                                                                                   |
| `users`        | alt-view: people behind the hive door. Everyone sees who they are signed in as and Sign out; admins add people, make new tokens, copy a person's current token, revoke, delete (everything they made is kept; deleted people fold into their own list) and grant admin. The button stays hidden unless the door answers `/tinker/door/api/me` (2026-10-07).                                                               |
| `token-burner` | alt-view: what the token burner spends a subscription's spare weekly tokens on. One objective (radio cards, the chosen one as a headline), its strategy, a link to the governing prompt file, "Suggest from my chat history" (draft card, nothing saved until Accept), and a dashboard link when one is set. Gateway methods `tokenBurner.*` from the `tinkerclaw-token-burner` plugin (tinker-ui.md §5.8AO, 2026-11-03). |

### Axis B — Dev↔Exec mode (2 values)

A persistent topbar toggle, default `Dev`. Drives `<html>` or `<body>` class. Independent of tab nav. Persisted as flag `topbar:exec` — see `ui-persistence.md`.

| Mode | exec-panel visibility | Effect on the rest of the UI                                                                                 |
| ---- | --------------------- | ------------------------------------------------------------------------------------------------------------ |
| Dev  | hidden                | The plain chat-mode or alt-view-mode layout described above.                                                 |
| Exec | visible               | exec-panel slides in on the left edge over the chat-area's left margin; the rest stays as defined by Axis A. |

The two axes are **truly orthogonal**: Dev/Exec mode does not affect which tab is active, and tab switches do not affect Dev/Exec.

## Visibility matrix

The matrix below is the COMPLETE contract. Every panel maps `(tab, mode) → visible?`. Any other behavior is a bug.

| Panel        | `chat`+Dev | `chat`+Exec | `tab≠chat`+Dev | `tab≠chat`+Exec |
| ------------ | :--------: | :---------: | :------------: | :-------------: |
| topbar       |     ✓      |      ✓      |       ✓        |        ✓        |
| left-nav     |     ✓      |      ✓      |       ✓        |        ✓        |
| chat-area    |     ✓      |      ✓      |       ✗        |        ✗        |
| ctx-timeline |     ✓      |      ✓      |       ✗        |        ✗        |
| right-panels |     ✓      |      ✓      |       ✗        |        ✗        |
| bottom-right |     ✓      |      ✓      |       ✗        |        ✗        |
| alt-view     |     ✗      |      ✗      |       ✓        |        ✓        |
| exec-panel   |     ✗      |      ✓      |       ✗        |        ✓        |

### Why exec-panel hides when `tab ≠ chat`

The user-mental-model rule, decided 2026-05-14: **only the chat layout is "Exec-aware"**. When the user navigates to a full-pane view (sessions, agents, logs, recipes, …) they want the WHOLE pane — no HUD slicing off the left edge. Dev/Exec is a chat-layout concept; navigating away from chat-mode is implicitly a "Dev" act regardless of the toggle's last value. The toggle's state is preserved; it just doesn't render the exec-panel until the user returns to `chat`.

This rule was added to fix the bug "Control Panel wrongly still visible when I click Sessions/Config/etc." — the exec-panel had no hide-branch in `switchTab()` and persisted on top of alt-view.

## Mutual-exclusion rules

- **chat-area XOR alt-view.** Exactly one of these is visible at any time. The transition is `switchTab(tab)`: `tab==="chat"` → chat-area on, alt-view off; otherwise the inverse.
- **right-panels and bottom-right follow chat-area.** They are children-in-spirit of chat-mode and inherit its visibility. (They are _not_ DOM children — the layout is a CSS grid — but they MUST hide and show together with chat-area.)
- **exec-panel implies tab=chat.** If the exec-panel is visible, `tab` must be `chat`. The reverse is NOT true (chat + Dev still hides the exec-panel).
- **Sub-panels inside right-panels are always all-visible together.** When right-panels is on, all of {sessions, models, prefrontal, amygdala} render. Individual sub-panels do not toggle on/off independently — they manage their own internal "empty state" placeholders. Whether an individual sub-panel is _collapsed_ — and how any chrome state survives a reload — is a persistence fact, not a visibility fact; see also: ui-persistence.md.
- **The EEG is NOT one of them.** Until 2026-08-02 the seismograph was its own `.rpanel` (`#eeg-panel`, peer to Models). It is now a `.model-group` (`data-section="eeg"`) inside the **Models** panel, so it has no visibility row of its own — it inherits Models'. Where inside Models it may sit is not a free choice: it must be a sibling of `#budget-panel`, never a child, because `updateBudgetPanel()` rewrites that body's `innerHTML` wholesale. That constraint, why it matters, and the collapse ids it carries are recorded in `ui-persistence.md`.
- **The CONTEXT WINDOW is NOT one of them either, and neither is its CALL TIMELINE** (FORK 2026-09-24, B5; context-window-panel.md §6.3 C3). Until 2026-08-06 the panel was its own `.rpanel` below AMYGDALA. It is now a `.model-group` (`data-section="cache"`, `id="cache-panel"`, labelled `💾 CONTEXT WINDOW`) inside **Models**, a static sibling of `#budget-panel` like the EEG, placed after THALAMUS (which sits right under the groups `updateBudgetPanel()` generates, model picker last; 2026-10-04: the Thalamus panel moved directly above the context window panel) and above the EEG, so it has no visibility row of its own and inherits Models'. The CALL TIMELINE lives in a second static host, `#cache-timeline`, the NEXT SIBLING of `#cache-panel-body` inside that group's body, after the THIS SESSION numbers. That spot is not a free choice: `renderCachePanel()` rewrites `#cache-panel-body`'s `innerHTML` on every cache, anatomy and compaction event, so a canvas inside it would lose its node, observers, focus and tooltip within one model call (context-window-panel.md P9). It is mounted ONCE (`syncCallTimeline` → `mountCallTimeline`), and a viewed-session switch re-points it at that session's store rather than re-mounting it. Closing the `model:cache` fold, scrolling it off-screen or hiding the document pauses its animation loop; nothing in it shows or hides by itself. Visual language: tinker-ui.md §5.8Y. Data contract: context-window-panel.md §5. Gate: `call-timeline-host-is-a-static-sibling`.

## The prefrontal sub-panel is "always active"

FORK 2026-05-14: the prefrontal panel inside right-panels MUST always render content when right-panels is visible. There is no "panel is empty" mode. Three render levels, in priority order:

1. **Explicit plan** — `currentPlan` (from `prefrontal-plan-state` WS event) with `status: in_progress`. Render the full checklist. The rich recipe HEADER bar (`renderRecipeHeader` — recipe name + `step M/N` + parallelism) is now actually populated at runtime: as of 18e618d241 the recipe-runner emits `prefrontal-recipe-state` (producer mechanism owned by `subagents-and-recipes.md`), which previously it never did — so the header had no data source and the panel always fell through to the synthetic 2-step plan (level 2). That was the root cause of the "dull RECIPES panel" — the header was dead/empty, not the renderer.
2. **Implicit 2-step plan** — when no explicit plan but `tree.active === true` (an LLM run is alive). Render a synthetic 2-step plan: `▶ Thinking` while the run's phase is `thinking` / `reflecting`; `▶ Doing` once a tool call or text delta has fired. The two steps share the run's `runId` and `model`. Status transitions automatically: thinking ✓ when first tool/text fires; doing ✓ when the run reaches `state: final`.
3. **Idle** — no plan AND no active run. Show `○ Idle — waiting for the next turn` plus the last completed turn's summary if available. This is the only "nothing's happening" state, and it explicitly says so rather than rendering blank.

**Tree shape (FORK 2026-05-17).** `buildPrefrontalTree`'s fallback groups `scopedActiveRuns()` by owning session (subagents nest under their session). One session → that session's run is root with its subagents as children (this is always the shape under `"session"` scope — unchanged, no regression). Multiple top-level sessions (only reachable under `"all"` scope) → a synthetic `All sessions (N)` root whose children are one labelled node per session, so the user can see which session is doing what instead of one arbitrary session silently winning the single root slot.

The implicit and idle states are derived from the same data the call-tree block already consumes — no new WS event needed. They use the same `.pf-plan` CSS family (with an additional `.pf-plan-synthetic` class for visual distinction).

**Decision-trail provenance chip (FORK 2026-06-01, 18e618d241).** The recipe decision trail now carries an ALWAYS-VISIBLE provenance chip in its collapsed `<summary>`: `<recipe> · conf <x> · step M/N`, built from the latest matched/merged/composed trail-event payload plus the live recipe state. This raises the panel's information content (the summary was a generic "N decisions"). The chip lives in the decision trail, which already survives ~5 min post-completion — so the matched recipe stays visible briefly even when idle WITHOUT regressing the idle-blank rule: the recipe HEADER bar (level 1, `renderRecipeHeader`) is still hidden when idle by design; only the trail chip persists. Chip styling is owned by `tinker-ui.md`.

**Per-subagent task sub-line (FORK 2026-06-01).** Each subagent row now renders a `↳ <task>` sub-line ("what this subagent is doing") above its vitals, sourced from the tree node summary.

**New decision-trail event kinds (FORK 2026-06-01).** Three kinds now appear in the decision trail: `recipe-apply` / `recipe-reject` / `recipe-supersede` — provenance for the autonomous recipe-evolution loop. Their emission is owned by `subagents-and-recipes.md`; this file only records that the trail RENDERS them.

**RECIPES panel is the SOLE owner of the per-run / per-subagent breakdown (FORK 2026-06-04).** The chat thinking-indicator went **binary**: it renders ONE consolidated row when the viewed session is busy (with a small `▸N` subagent-count badge), NOT one row per active run + per subagent. The full per-run / per-subagent decomposition — which run is in which phase, what each subagent is doing — now lives ONLY here in the right-panels RECIPES area (the prefrontal render ladder + decision trail + per-subagent vitals with their `↳ <task>` sub-lines), plus the collapsible subagent chat bubbles. This is a deliberate split of responsibility: the chat indicator answers "is the viewed session busy? (one bit + a count)"; the RECIPES panel answers "what exactly is each run/subagent doing?". A single session-level Stop is correct because it already calls the session-level `abort()`. The precedence contract that lets one binary chat bit and the detailed RECIPES decomposition stay derived from the SAME scoped run set without disagreeing is owned by `done-signals.md` (the §147 helpers feed both; `scopedActiveRuns()` is the one set both read — see also done-signals.md §2 and panels.md §147 above). The binary-indicator visuals (the consolidated row, the `▸N` badge) are owned by `tinker-ui.md`.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Explicit: prefrontal-plan-state (status:in_progress)
  Idle --> Implicit: tree.active===true (run alive, no plan)
  Explicit --> Idle: plan.close / chat.final & no run
  Implicit --> Explicit: prefrontal-plan-state arrives
  Implicit --> Idle: chat.final/aborted (authoritative) empties activeRuns
  state Implicit {
    [*] --> Thinking
    Thinking --> Doing: first tool/text delta
    Doing --> [*]: run state:final
  }
  note right of Idle
    FORK 2026-05-30 stuck-bug fix: under "all" scope the
    global ext-tree shortcut is gated on activeRuns.size>0,
    and the extension clears active-main 4s after agent_end
    (< the UI's 6s ext-tree cache) — so the panel goes Idle
    in lockstep with chat.final instead of a frozen-clock
    "thinking". The decision-trail collapsible (now with an
    always-visible provenance chip) + per-subagent vitals (now
    with a ↳ task sub-line) render on top of whichever state is active.
  end note
```

The "no active recipe" placeholder text used until 2026-05-14 is REMOVED — it conflicts with this contract. The recipe header collapses into the plan header now (recipe = source kit; plan = live instance).

## Event-driven transitions

```mermaid
stateDiagram-v2
  [*] --> chat_dev: page load, default state
  chat_dev --> chat_exec: topbar Dev→Exec
  chat_exec --> chat_dev: topbar Exec→Dev
  chat_dev --> alt_view: left-nav click (any tab ≠ chat)
  chat_exec --> alt_view: left-nav click (any tab ≠ chat) — exec-panel auto-hides
  alt_view --> chat_dev: left-nav chat (and mode was Dev)
  alt_view --> chat_exec: left-nav chat (and mode was Exec)
  note right of alt_view
    Dev/Exec toggle is preserved
    in state but has no visible
    effect while in alt_view.
  end note
```

The single function authoritative for ALL these transitions is `switchTab(tab)` in `tinker-ui/src/app.ts`. Any other place that toggles visibility on chat-area / alt-view / exec-panel is a bug.

## The session-activity single source of truth (FORK 2026-05-16)

This section is the worked instance of `design-principles.md` #18 ("one canonical derivation per concept"). It is the meta-code: read it before you touch anything that asks "is this session busy / which runs count / does the session-scope toggle apply". Do not re-derive any of this inline — extend the helper instead.

**The concept.** "Is the session the user is looking at active, and which active runs belong to it (under the current session/all toggle)?" Before 2026-05-16 this was computed four divergent ways and they silently disagreed on every long turn (chat stuck on `sending...`, prefrontal `idle`, sessions/models `thinking`). The fix collapsed them to three named helpers in `tinker-ui/src/app.ts`, deliberately co-located with the state they read (`activeRuns`, `sessionKey`, `budgetScope`) rather than extracted to a module — colocation is intentional (#18); moving them re-fragments the concept.

| Helper                            | Answers                                                                                | Every consumer that must route through it                                            |
| --------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `runBelongsToViewedSession(info)` | "is this run the viewed tab's?" (canonical/short key match + subagent descendants)     | chat thinking-indicator, `abort()`                                                   |
| `scopedActiveRuns()`              | "the runs in scope of the session/all toggle" — the ONE place `budgetScope` is applied | model count (`getAuthKeyCounts`), prefrontal tree (`buildPrefrontalTree`), indicator |
| `viewedSessionBusy()`             | "is the VIEWED tab busy" — independent of other tabs                                   | every `sending = …` turn-end site                                                    |

**Load-bearing rules (do not regress — the frontmatter verify enforces all three):**

1. There are exactly THREE helpers and exactly one place each filter lives. A fourth "is busy" computation anywhere is the bug class returning. New panels consume a helper; they never scan `activeRuns` with their own predicate.
2. `sending` reflects the **viewed tab only** (`viewedSessionBusy()`), never `activeRuns.size === 0`. The global-size check is what made `sending` stick forever when a _different_ tab still had a run.
3. The prefrontal extension-tree shortcut in `buildPrefrontalTree` is gated on `budgetScope === "all"`. The gateway extension tree is the GLOBAL orchestration view with no per-session filter; returning it under `"session"` scope is exactly how prefrontal silently ignored the toggle. Under `"session"` scope, prefrontal always builds from `scopedActiveRuns()`.
4. `chat.final` / `chat.aborted` is **authoritative** — it removes the finished run immediately, not via a delayed timer. This is what closes a turn whose `lifecycle:end` never arrives ("Jarvis already answered but the run hung in `processing`"); it pairs with the 2026-05-14 watchdog deletion (`tool-loop.md`) which made the UI trust lifecycle/final events instead of a UI-side timer.
5. Per-tab `TabState.messages` is sliced on save AND load — never aliased. Two tabs sharing one array is what made history "disappear" on switch.
6. **The panel re-renders on user-driven view changes, not only on WS events (FORK 2026-05-17).** `budgetScope` is mutated in exactly ONE place — `setBudgetScope(next)` — which syncs BOTH scope switches' chrome (`#budget-scope-toggle` Models + `#prefrontal-scope-toggle` Prefrontal; they are two views of one state) and re-renders BOTH panels. Both switches' click handlers bind through `SCOPE_TOGGLE_IDS` → `setBudgetScope`; a switch with no handler is the "dead toggle" bug returning. Independently, every site that changes the **viewed** session (`switchToTab`, the alt-view session-row switch) MUST call `updatePrefrontalTree()` — the panel filters by the viewed `sessionKey` under `"session"` scope, and before this it only re-rendered on gateway WS events, so switching sessions left the prior session's "thinking" on screen. The frontmatter verify enforces the setter + both-toggle binding + `switchToTab`→`updatePrefrontalTree`.

7. **One helper applies the FULL indicator set on EVERY viewed-session change — `refreshViewedSessionIndicators()` (FORK 2026-06-04).** Rule 6 named the requirement ("re-render on user-driven view changes") but each viewed-session-change site was still hand-rolling its own subset of the five updates and they drifted apart: `switchToTab` updated the prefrontal tree but forgot `updateBudgetPanel()`, so the MODELS glow kept indicating after a tab switch under `"session"` scope; `attachSessionToTab` forgot both `updateBudgetPanel()` AND `updatePrefrontalTree()`, so prefrontal froze on "thinking" until a scope toggle forced a re-render. The fix collapses the subset to ONE function — `refreshViewedSessionIndicators()` = `updateChat()` + `updateBtn()` + `updateSessionsPanel()` + `updateBudgetPanel()` + `updatePrefrontalTree()` — called from BOTH `switchToTab` and `attachSessionToTab` (and any future site that changes which session is viewed). This is the §147 single-source rule for view-change indicator refresh: a viewed-session-change site that updates only a subset is the drift bug returning. The five constituent updaters each still own their panel's content; this helper owns the _invariant that they all fire together on a view change_. (root-cause detail owned by `bug-log.md`; visuals — the MODELS glow, the prefrontal "thinking" — owned by `tinker-ui.md`.)

If you are adding a panel or a status readout that needs "busy/active/which runs": call a helper. If none fits, widen a helper and document the widening here — do not add a fifth derivation. That is the whole point of #18. Likewise, if you add a panel that must refresh when the viewed session changes, add its updater to `refreshViewedSessionIndicators()` — do not re-hand-roll the subset at each call site (rule 7).

## Verify (the merge gate)

The frontmatter's `verify:` block already enforces four of these:

1. Every `data-tab` attribute in `app.ts` is listed in the tab matrix above.
2. `switchTab` (or a sibling function it calls) contains a branch that hides `exec-panel` when `tab !== "chat"`. The specific code shape doesn't matter — only that some such branch exists in `tinker-ui/src/app.ts`.
3. The prefrontal panel render is wired (no conditional return that would render NOTHING when right-panels is visible).
4. The CALL TIMELINE host is the static next sibling of `#cache-panel-body`, never emitted by the body's renderer, and mounted once (`call-timeline-host-is-a-static-sibling`, 2026-09-24).

Future invariants worth adding (defer until first regression):

- The persisted `tab:active` choice and `topbar:exec` flag (owned by `ui-persistence.md`) are read at page-load and applied via `switchTab` exactly once.
- `prefrontal.plan.get` returning `null` does NOT crash the panel — the implicit 2-step or idle render takes over.

## How to evolve this doc

1. **Add a new tab** → append a row to the Axis A table AND add a column to the visibility matrix (or, more practically, add a note "renders alt-view" to keep the matrix tight). The first verify will fail until the matrix has it.
2. **Add a new overlay** (a third axis or another full-pane state) → add an axis section + extend the matrix. Make the contract explicit; don't smuggle it into app.ts as ad-hoc display toggles.
3. **Change Dev/Exec semantics** → update the orthogonality rule and the matrix. The "exec-panel implies tab=chat" rule is load-bearing; if you change it, audit every caller of `switchTab` and update.

## Cross-file responsibilities

- `tinker-ui.md` — visual language of each panel's content (chips, fonts, colors, animations). Does NOT redefine which panels are visible when.
- `flows.md` — event flows that update panel data (e.g. F-PLAN-RESUME drives the prefrontal panel). Does NOT define visibility.
- `topology.md` — which process owns the renderer. Does NOT define layout.
- `ui-persistence.md` — which chrome state (collapse/pressed/choice) survives a reload, and how. Does NOT define visibility.
- `panels.md` — **this file** — spatial + visibility contract.

## Multi-user mode (hive door, 2026-10-06)

**What it is for:** several people share one agent behind `scripts/hive-door/` (opt-in; off for personal installs). The need: an admin panel at the bottom of the right rail to create a token for a new user, revoke or regenerate tokens, or remove a user's access.

- **USERS panel** (`#hive-users-panel`, module `tinker-ui/src/panels/hive-admin.ts`): the last panel of `right-panels`, after Amygdala. Hidden by default. At boot the page asks the door `GET /tinker/door/api/me`; only when the answer says `admin: true` does `initHiveUsersPanel` unhide and fill it. Single-user mode (no door) answers nothing and the panel never shows.
- **Sessions panel for admins:** the main list keeps open tabs on top in tab order, then groups the remaining chats under owner headers (`.session-owner-head`: Mine, each user by name, Shared (before multi-user), System), from the `hiveOwner*` tags the door adds to `sessions.list` rows (`tinker-ui/src/panels/hive-owner-groups.ts`). Regular users see only their own and shared chats, with no headers.
- Which chats a person sees at all is decided by the door, not by the page (`scripts/hive-door/acl.mjs`).
