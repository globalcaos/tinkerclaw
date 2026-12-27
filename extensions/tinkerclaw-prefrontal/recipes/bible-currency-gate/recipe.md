---
schema: "kit/1.0"
slug: "bible-currency-gate"
title: "Bible-currency gate (design docs stay current after a code change)"
summary: "After a task that changed the codebase's design/structure/behavior, keep the project's design docs current BEFORE claiming done. Route each changed fact to its single owner, run the docs-invariants gate, and only then claim. Judgment-edit — never auto-dump."
version: "1.0.0"
owner: "globalcaos"
license: "MIT"
category: "coding"
subdivision: "release"
tags:
  [
    "bible",
    "design docs",
    "update docs",
    "as-built",
    "keep docs current",
    "after change",
    "currency",
    "done",
    "single owner",
  ]
testedHarnesses: ["OpenClaw", "Claude Code"]
authoredBy: "jarvis-on-the-fly"
parallelism:
  groups:
    - [0]
    - [1]
    - [2]
    - [3]
    - [4]
params:
  repo_root: { type: "string", default: ".", description: "The repository that the task changed." }
  design_docs_dir:
    {
      type: "string",
      default: "",
      description: "The folder with the design docs of the project. Leave empty to find it from the repo (its agent instructions, an INDEX.md).",
    }
  invariants_cmd:
    {
      type: "string",
      default: "",
      description: "The command that checks the design docs. Leave empty to find it from the repo (package manifest scripts, CI config).",
    }
---

# Bible-currency gate (design docs stay current after a code change)

> A task that changed how the system works leaves the design docs stale unless you update them in the SAME task. Run this gate before claiming done.

## Goal

Keep the project's design docs (`{{design_docs_dir}}`) current with what the task just changed, then prove it with the invariants gate — before claiming done.

## When to Use

- The last step of ANY BROCA task (you ran/composed/authored a recipe) that CHANGED `{{repo_root}}` code, structure, config, or runtime behavior.
- NOT for read-only / research / marketing recipe runs that changed no code — there the gate is a no-op (Step 2 passes).
- Run ONCE, by the task-owning (orchestrator) agent — not by every leaf subagent.

## Steps

### 1. Detect the change-set

**Done when:** you know exactly what this task changed under `{{repo_root}}`.

`git -C {{repo_root}} diff --stat` over `src/`, `extensions/`, `tinker-ui/`, and config — plus your own commits this task. List the design/structure/behavior facts that changed.

### 2. No-change shortcut

**Done when:** if the task changed no `{{repo_root}}` code/structure/behavior, record "no bible-relevant change" and PASS the gate.

### 3. Route each fact to its single owner

**Done when:** every changed fact is reflected in the ONE bible file that owns it.

- The design docs are in `{{design_docs_dir}}`; find the folder from the repo when none is named. A repo without design docs → update its README and the docs this change made stale instead.
- A **new design principle, feature, or requirement** → annotate the owning optic in this same task. The architect does not have to ask (design-principles #21, ORCA `DOC_REQUIREMENT`). A chat-visible feature with only a bug-log aside is unfinished.
- A bug fix → append a tagged entry to `bug-log.md` (root-cause line required).
- A structural/behavioral fact → update the OWNING optic per `INDEX.md` (single-owner-per-fact) AND add/adjust an executable `verify:` block so the new behavior is gated.
- A decision / intent / don't-regress → a `bible.md` §sub-letter next to what it supersedes.
- **Old entries this change makes wrong or incomplete → update them now.** A stale optic is worse than a missing one. This is a duty, not an also-consider.
- **Code vs prompt:** if the change is user-visible behavior, record which you chose (framework vs md prompt) and why (design-principles #22). Code buys consistency, prompt buys plasticity; prefer code whenever possible. The bible entry is the WANT even if RUN is later dead (#23).
- Judgment-edit only: write the correct fact in the correct place. NEVER auto-dump a changelog into the bible.

### 4. Run the invariants gate

**Done when:** `{{invariants_cmd}}` is green (pre-existing/environmental failures — e.g. the daily-cron model-rank check — are called out, not silently absorbed).

Run `{{invariants_cmd}}` from `{{repo_root}}`. Fix any verify block your change broke. Find the command from the repo when none is named; a repo without such a gate has nothing to run, and the claim says so.

The full suite outlasts one five-minute tool call. Run it through skill `longjob`, or name the optics
your change touched (one call, about a second for two optics on 2026-11-14):

```
BIBLE_DIR=<checkout>/TINKER_UI_DESIGN_BIBLE node scripts/test-invariants.mjs <optic>.md [<optic>.md …]
```

Never send the suite to the Spark with `minion test`: a minion job has its own home folder, the script looks for
the bible under `$HOME/src/tinkerclaw`, and the run ends with exit 2 after a 20-minute install, having checked
nothing (2026-12-06). The named form on the Pi takes under two minutes.

Name `pii-boundary.md` beside your optics every time: its privacy scan reads every optic in about a second, and the named form skips it otherwise. The pre-commit hook also runs that scan on any commit that stages an optic (2026-12-02).

Named files run only their own verify blocks; the meta-verify still reads the whole bible, so a
named run is green or red for real (no scope folder, nothing to remove afterwards). Point
`BIBLE_DIR` at the worktree that holds your edit. A worktree checked out sparse fails a check that
reads a path outside its sparse set (ENOENT): that line is not yours; run the same names on the
shared checkout to see it pass.

To tell your red checks from ones already red, run the same names on the shared checkout's develop
(`BIBLE_DIR` unset) before you merge, and compare the two `✗` lists. Only the lines that are new are
yours to fix; name the rest as pre-existing.

### 5. Claim

**Done when:** "done" is stated WITH the bible updated + invariants evidence — or the actual gap is reported honestly.

## Constraints

- JUDGMENT-EDIT, never an auto-writer — the bible is single-owner curated + gated.
- Single-owner-per-fact: a fact lives in exactly one optic (`INDEX.md` decides which).
- Orchestrator-level, once per task — leaf subagents (billing-stripped, partial context) do NOT run this.
- The gate is a NO-OP when the task changed no code — never invent a bible edit.

## Failures Overcome

- 2026-12-06: a mail-triage fix added a bug-log entry and merged it before any invariants run; the recipe was not opened (fourth sighting). The full suite was cut at 110 s on the Pi, then sent to the Spark through `minion test`, where it died with exit 2 after 24 minutes without checking anything. The named run (`node scripts/test-invariants.mjs bug-log.md`) then showed the real fault in under two minutes: the entry's header used a chip the taxonomy table does not define. Two rules: a new bug-log entry takes its chip FROM the table (`## Failure-class taxonomy`), and the named run comes BEFORE the merge. Proposed, not applied (it is a system-prompt line, the owner's to change): in `extensions/tinkerclaw-tinker-bridge/prompts/orchestration-disposition.md` § Bible currency, replace "confirm `pnpm bible:invariants` is green" with "open the recipe and run its named form for the files you touched"; the present wording sends every reader to the full suite.
- 2026-12-02: a panel change ran the full suite under a 200 s limit (cut, nothing printed), then one hand-run check of its own entry; the recipe was not opened. A full run afterwards was cut at 570 s on the Pi before its last optics and showed the privacy scan red: three commits of the day before had put four refused lines into two optics, and the scan had been red since. Fix: step 4 names `pii-boundary.md` on every named run, and the pre-commit hook runs the scan when an optic is staged.
- 2026-11-14: the unread-glow fix (three optics, a sparse worktree) could not use the scope folder: removing a folder made inside the repo through a shell variable is held by the delete guard. The turn wrote its own runner for the three optics' verify blocks, then a second one for six checks that read paths outside the sparse set, then the full suite (12 red checks, all already red). `test-invariants.mjs` now takes optic names; Step 4 is one call with a whole-bible meta-verify, and the scope folder is gone.
- 2026-10-16: two bible entries (bug-log, tinker-ui §5.8AE) were checked without this recipe being opened: the full suite was cut at 280 s again, a second run took 7 min, and 13 red checks had to be sorted by hand into 1 mine and 12 already there. Step 4 now covers several optics and the `HEAD` baseline; next time 2 runs of minutes become 2 scoped runs of seconds.

- 2026-10-07: after authoring a recipe, the full suite was cut at 280 s with no output, and a retry scoped to a folder in `/tmp` failed three recipe checks that pass in the repo (they `cd` to the bible folder's parent). Step 4 now says how to run one optic in seconds and which failures that scope always shows.
- 2026-06-19: a chat-rendering fix changed the §5.8 grouping behavior, but the owning optic (`tinker-ui.md`) still described the old position-only collapse — drift caught only on review. This gate makes the bible update a REQUIRED completion step of any code-changing BROCA task.
- 2026-08-28 / 2026-09-01: a chat-visible recipe notice shipped as a bug-log aside; the skill line never made the bible; the architect had to ask where the spec was. ORCA's `DOC_REQUIREMENT` treated stale-entry updates as "also consider". Widened to a duty (annotate new principles/features/requirements; update old entries in the same run) and added `MECHANISM_REQUIREMENT` — programmatic rules beat prompting for chat consistency. design-principles #21/#22.
