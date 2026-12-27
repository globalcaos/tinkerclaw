---
name: post-topic-scout
description: >
  Pick which blog posts to write next from search data. Use when the user asks for post ideas, "what should we
  write about", "find topics with traffic and low competition", "SEO picks", or to re-rank a keyword list. Ranks
  by traffic / competition, then keeps only topics where you can answer the searcher's real need from your own
  material. Not for writing the post itself.
---

# Post Topic Scout — TinkerClaw

> One of dozens of skills and plugins in **[TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, a self-improving OpenClaw fork that has been running 24/7 for months.

You chose the topic with the most searches. The post got visits. Nobody stayed.

They wanted a key and its limits. You gave them an essay.

Search data tells you what people ask. It does not tell you what you can answer.

This skill ranks post ideas by demand against competition, then reads what already ranks to learn what the searcher really wants. It keeps only the topics you can answer from your own material: a bill, a log, a setup you run. You end with a short list of posts that bring readers in and give them a reason to stay.

**Part of [TinkerClaw](https://github.com/globalcaos/tinkerclaw)**, the fork where this and dozens of other skills live.

👉 **https://github.com/globalcaos/tinkerclaw**

_Clone it. Fork it. Break it. Make it yours._

## How it works

**What it is for.** Choosing posts that get visits AND keep the visitor.
**Where it comes from.** A list ranked by demand and a formula was rejected. The reason: a topic must be
something you can really write about. Someone searching for free Gemini API credits who lands on an essay
about Gemini models leaves at once. Understand the interest behind the search, then find the gap you can fill.
**What would change it.** A post that ranks or fails: record which test it passed, and adjust the fit scale.

## The three tests, in order of weight

1. **Traffic.** Google Trends demand on one shared scale (one anchor term, 12 months). No traffic, no post.
2. **Traffic / competition.** Competition from the measured first page (who holds the top 10, how many titles
   target the query). The ratio, not the raw demand, decides between two topics.
3. **Above all, you can answer the intent.** Read the top 10 before judging. What ranks tells you what the
   searcher wants: tool or product pages = they want a tool; a definition from IBM or Wikipedia = they want a
   definition; lists = they want a list; forum threads = they asked and nobody answered. Then ask:
   - What does this person want on the first screen? (a key and its limits, a price and whether it is enough, a fix)
   - Do you have first-hand material that gives exactly that? (a bill, a meter, a log, a setup you run)
   - What is missing in the top 10? (no real numbers, only days of use, unanswered forum threads)
     A topic where you would answer a different question than the searcher asked scores fit 0, however big it is.

## Inputs (one research folder)

- `ranked.csv` with columns `term`, `demand` (Trends value on the shared scale) and `slope`
  (`rising`, `falling` or `flat`).
- `competition.jsonl`, one line per measured term: `{"term": …, "competition": 0..1, "results": [{"title": …,
"url": …}, …]}` from the first result page. Measure gently: one search a minute, never in parallel, and never
  solve a human check.
- `intent.json`, your judgements (step 2). Keys that start with `_` are ignored.

## Steps

1. Build or reuse the research folder above.
2. Judge intent: `python3 -I scripts/pick.py <dir> --todo 20` lists the best-ratio terms not yet judged, with
   their result titles. Read them (the full result pages, not only titles) and add one entry per term to
   `<dir>/intent.json`: `fit` (1 = you answer the exact need on the first screen, 0.5 = part of it, 0 = they want
   something you do not have), `intent`, `serp`, `gap`, `asset` (what of yours answers it), `title` (a title that
   promises the intent, not your topic). A title that starts with `(` = covered elsewhere or skipped.
3. Score: `python3 -I scripts/pick.py <dir> --top 10`. Score = traffic / competition × fit × trend (rising 1.3,
   falling 0.8). Present the ten as one table, easiest to write first (effort = what you must still produce),
   each with a short paragraph on what the article would say to hold that searcher: the surprise or gap it
   opens on, the question behind the search it answers, and what the reader leaves with. No invented numbers in
   the paragraph; the post measures them. A list of titles alone is not enough to choose from.
4. Merge neighbours: terms with the same intent become one post (price + "is it enough" go together).

## Pitfalls

- High traffic with the wrong intent is the trap ("ai for email" = people want an email-writer tool).
- A formula score is evidence, not a verdict: read the pages (adverts, vendor sites and "vs" pages fool it).
- A topic you cannot test yet (a free key when yours has billing) is fine to pick: say what it needs.
- A gap read from result TITLES is a hypothesis. Before it goes into a writing brief, open the source page it
  rests on and the newest source on the topic, and write the gap as the dated sources state it.

## Failures overcome

- The gap for "chatgpt whatsapp" was judged from one title ("Continuing your ChatGPT experience beyond
  WhatsApp", Oct 2025) as "ChatGPT has left WhatsApp", and the brief carried it as fact. The writer checked newer
  sources: it came back for European numbers in mid-2026 after a European Commission order. The post was right
  only because the writer verified it. Fix: the last pitfall above.
