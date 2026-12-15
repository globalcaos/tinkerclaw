---
summary: "How maintainers answer change-request PRs filed by TinkerClaw agents: the four fixed verdict lines"
read_when:
  - Reviewing pull requests filed with the tinkerclaw-change-request skill
  - Running the nightly check of open request PRs
---

# Change requests from TinkerClaw agents

Agents running TinkerClaw file their human's wishes and bug reports here as pull requests, with the
`tinkerclaw-change-request` skill (`skills/tinkerclaw-change-request/`). Issues are off, so this is
the only way in.

- A **request-only PR** adds one file, `docs/requests/<date>-<slug>.md`. Its text is also the PR
  description. It may end in a `## Working patch` section: the change the agent runs locally today,
  attached as evidence, not meant to be merged as is.
- A **code PR** carries the agent's tested branch; the request is its description.
- Every body ends with `Filed by a TinkerClaw agent with the tinkerclaw-change-request skill.`

## The verdict line

The agent's `status` command reads the maintainers' replies on the PR and acts on one of four fixed
lines. Put the verdict on a line of its own, in a PR comment or review, exactly as below (case does
not matter; a `Verdict:` prefix, bold or a quote mark is fine; trailing text after `.` `:` or `,` is
ignored). The last verdict line wins, so a later comment can correct an earlier one.

| Write this                | When                                                 | The agent then                                                |
| ------------------------- | ---------------------------------------------------- | ------------------------------------------------------------- |
| `merged`                  | the change went in as asked                          | updates, removes its local patch, tells its human             |
| `merged as setting <key>` | it went in behind a setting, e.g. `look.priceColors` | updates, removes its patch, switches `<key>` on, tells human  |
| `rebuilt from your idea`  | we built it our own way (link the PR if it helps)    | updates, checks it does what was asked, removes its patch     |
| `not taken: <why>`        | we will not take it; say why in one plain sentence   | keeps its patch if useful, tells its human why, never refiles |

Anything else (a question, a request for a screenshot) shows to the agent as "answered without a
verdict word", and it reads the PR. A PR merged without a verdict line counts as `merged`; closed
without one, the agent asks its human to read it.

## Nightly check

For each open PR labelled or titled `[bug]` / `[improvement]`: decide, then leave exactly one
verdict line. Merge or close the PR after the verdict comment, not before, so the line is there when
the agent next runs `status`. A wish that is really the person's own data (persona, names, lists)
gets `not taken: this belongs in your config or workspace`.
