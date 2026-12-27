# Subjects as the unit of work: one look across the mega-chat, Docket, Gantt and Workers

**For:** the four lanes that build it and the reviewer who merges them. **From:** the owner's order of 2026-12-18 08:28
(TinkerClaw mega-chat) and the code on develop `50ced8a374e0`. **Changes when:** the owner corrects a name or a view,
or a lane finds a rule here that the real data breaks; the change is dated at the end.

## 1. The subject

A subject is a Tasks card (`t-…`, `extensions/tinkerclaw-megachat/lib/task-cards.mjs`). Nothing new is stored. Its
**look** is the same everywhere:

| part    | source                                                  | rule                                                                                                                                                              |
| ------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| title   | `card.title`                                            | unchanged                                                                                                                                                         |
| icon    | `card.icon`, else 🔖                                    | unchanged                                                                                                                                                         |
| colour  | the card's Gantt family colour, else `subjectColor(id)` | unchanged (12-17)                                                                                                                                                 |
| texture | NEW, page-side                                          | `subjectLooksOf(cards)` gives subjects of the same colour different textures, oldest card first; a subject the board does not know falls back to a hash of its id |
| counts  | `card.steps`                                            | tasks, open, needs-you, done                                                                                                                                      |

Seven textures, none of them a diagonal stripe (the Gantt draws a running bar with moving diagonal stripes): `solid`,
`dots`, `rows`, `cols`, `grid`, `checks`, `zigzag`. CSS lives in `tinker-ui/src/styles/report-acts.css` under
`.subject-swatch[data-texture]` and `[data-texture]` on any element that sets `--subject`.

One shared module, `tinker-ui/src/subject-groups.ts`, owns the look: `subjectLooksOf`, `subjectTexture`,
`subjectBadgeHtml`, `subjectCounts`, `subjectsOfWorker`, `subjectOfAsk`. Every view draws a subject with
`subjectBadgeHtml`: swatch (colour + texture), icon, title, optional count. No view invents its own.

## 2. Names (the owner asked me to choose)

- **Docket**: the Tasks view. A docket is the list of matters still to be dealt with, which is its purpose
  (completeness). "Subjects" was refused by the owner (kings and subjects).
- **Workers**: what the owner sees for tickets (rail title, phone tab, card words, the butler's words to him). Code
  and the `openclaw-ticket` CLI keep "ticket".
- **Helpers**: what a worker spawns (sub-agents, fan-out units, long jobs). The rail already says "helper"; any
  visible "worker" that meant a spawned run becomes "helper".
- **Topic**: what the owner sees for a subject (chips, filter line, fold bars, Docket, Gantt legend, Workers cards, the butler's words). He refused "subject" itself (kings and subjects). Code names, the card store and the `⟦subject:<card>⟧` marker keep "subject", as tickets keep "ticket".

## 3. One pane, two faces (the combination)

The Docket and the Gantt become two faces of ONE pane over the mega-chat, with a two-way switch at the pane's top
(`Docket | Gantt`). The header does not change: the Gantt glyph opens the pane on the Gantt face, the count opens it
on the Docket face, the phone header stays icon, count, toggle. The Workers rail stays apart (it is for nerds).

**Why:** both views answer "what is the state of my subjects", one by completeness, one by time. One pane lets a
subject move between them: a subject's `Gantt` link on the Docket opens the Gantt face lit on that subject, a bar's
card on the Gantt names its subject and opens its Docket entry.

## 4. The shared subject filter (the weave)

One page state per area, `subjectFocus: string | null`. Set by a tap on any subject badge in any view; cleared by
`Put back`, Esc, or a second tap on the same badge. While set:

- **mega-chat**: the subject is GATHERED (owner's correction, 11:33: one bundle of the topic's messages, side by
  side, with the unrelated messages above). Every exchange of it moves to one bundle at the bottom, under a head
  line with `Dismiss topic` and `Put back`; everything else stays above, in order; nothing is hidden. Inside the
  bundle his prompts and the final answers stay open; the blue wake lines and the interim answers fold into
  "N interim messages" bars. A thin line at the top says `<badge> gathered below · N unread · Put back`;
- **Docket**: that subject is lit and scrolled into view, the others dim;
- **Gantt**: its bars are lit, the others dim (the family legend's tap does the same for a family, as today);
- **Workers**: workers that served it are lit, the rest dim.

Nothing is hidden and nothing is written to the server.

**Dismiss topic** (the foot of every block and gathered topic) folds the whole topic to one line, per area, kept in
the page. It does not stop the topic's work. Anything written after dismissal, including a worker's answer, reopens
the topic with that new input at the end. A tap on the line opens and gathers it.

## 5. Each view against its purpose

- **Mega-chat (the OS: tell apart, filter, collapse, never miss).** Since the owner's order of 2026-12-18 17:01 ("Only
  the bare minimum of messages should be visible by default") the chat is ONE BLOCK PER TOPIC, blocks in the order of
  their last activity, newest at the bottom (`subject-groups.ts topicBlocks`). Each block sits on a faint wash of the
  topic's colour: a head (badge, message count, unread), one closed bar with everything older, his latest prompt about
  it, and the latest answer (a run being written shows whole). A final is not needed to fold or to show Dismiss.
  Dismiss is one button at the foot of EVERY block, finished or not, old or Unsorted (owner 17:50; it was only on a
  closed topic until then); the per-answer Dismiss is gone, Read and Discuss stay. A dismissed topic is one line in its
  order; anything written in it after the dismissal, an answer as much as a new prompt of his, opens it again with the
  new input at its end (owner 17:51). A chip's badge gathers the whole topic at the bottom on its wash (latest answer open).
  Phone and web share the dismissal time by desk, area and topic. The existing pending stream and GET carry
  `topicDismissals`. POST `/api/pending/dismiss` changes one topic without touching its reports or task. Reopening
  records zero so an old browser importing its local folds cannot close it again. Focus stays on the page that tapped.
  The history from before the markers is placed by a backfill map (`~/.openclaw/data/megachat-topics/<area>.json`, row
  id of the opening row → card id, filled by a classifier pass, served as `feed.topics`); what no topic claims is the
  Unsorted block. A chat where nothing has a topic draws exactly as before. A chip on an unread row carries a dot; the
  head and the bar say how many are unread. The chip's fold caret is gone (every block is folded).
- **Docket (completeness).** (2026-12-22, bible §5.8CB) With no chip on it opens on "Your call" and "Running", seven
  entries at most; other open topics, quiet ones (3 days untouched), done ones and "Cleared for you" (closed or
  joined on proof, each with Undo) are folds with a count. One entry per subject, in the existing sections (Needs you, Dropped, Going, Parked,
  Done). An entry shows the badge, the butler's line as its explanation, the count pill (`6 tasks · 2 open · 1 needs
you`) with a small stacked bar by state, and ALL its tasks (done ones dim, folded after 5). Its links: `Chat`
  (gather), `Gantt` (other face), its workers. Dismiss, Discuss, Full answer, Daa, reminders unchanged.
- **Gantt (what we did and plan; burn readiness).** A bar with a subject is painted in the subject's colour, fill
  and every piece (owner 2026-12-22 09:19: one colour per topic on every surface); a bar with none keeps its family
  hue. It takes its subject's texture and icon (`subjectOfAsk`: the card step whose ticket is the lane and whose ask time is nearest). The legend
  gains a subjects row (badge + task count). Burn rows keep their look.
- **Workers (nerds).** Each worker card shows the badges of the subjects it served. Visible word "ticket" becomes
  "worker".

## 6. Must keep working

Subject chips and the fold under the final answer; Read, Discuss and Full answer under answers; Dismiss at every topic's foot; choice buttons
and points blocks; the unread count; the Gantt in every mega-chat; card steps with states and proofs; the pending
panel; Dismiss/Discuss on cards; the auto-reminder switch; the phone header (icon, count, toggle).

## 7. Lanes

| lane    | owns                                                                                    | must not touch           |
| ------- | --------------------------------------------------------------------------------------- | ------------------------ |
| base    | `subject-groups.ts` look API + swatch CSS (landed first, `feat/subjects-weave`)         | —                        |
| chat    | `chat-units.ts`, `subject-groups.ts` regroup, chat parts of `app.ts`, `report-acts.css` | tasks-panel, gantt, rail |
| docket  | `tasks-panel.ts`, its CSS, the pane shell and face switch in `app.ts` / `phone-mode.ts` | gantt drawing, rail      |
| gantt   | `area-gantt-chart.ts` + its CSS                                                         | pane shell, tasks-panel  |
| workers | `tickets-rail.ts`, `job-tickets.ts`, phone tab label, `butler-contract.ts` wording      | the three views above    |

## Change log

- 2026-12-22, ticket: DOCKET CLEARING (owner 09:19: the Docket only grew): a clearing pass closes a topic on
  dated proof or joins it into the topic that asks the same, code only, with Undo; the Docket opens on what needs him
  and what moves, seven at most, the rest folded (bible §5.8CB).

- 2026-12-18 17:36, ticket: TOPIC BLOCKS (owner 17:01, Astra consulted, design partly taken): one block per
  topic by last activity, wash of its colour, bare minimum in view, Dismiss only at the foot of a closed topic, the
  whole history backfilled (7 areas, 401 of 434 untagged exchanges placed, 33 Unsorted).
- 2026-12-18 17:51, ticket: DISMISS ON EVERY TOPIC (owner 17:50/17:51): Dismiss at the foot of every block and every
  gathered topic; a dismissed topic reopens by itself when an answer is written after the dismissal.

- 2026-12-18 11:50, ticket: the chip's filter becomes a GATHER (his correction at 11:33): bundle at the bottom, interim
  and wake lines folded, prompts and finals open, Dismiss topic folds the whole topic to one line, a new prompt of his
  reopens it.

- 2026-12-18 10:51, ticket: the unit is a "topic" in every word the owner sees (his question at 10:48, butler's call).

- 2026-12-18 08:45, ticket: v1.
