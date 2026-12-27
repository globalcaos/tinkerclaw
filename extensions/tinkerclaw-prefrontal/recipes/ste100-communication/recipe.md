---
schema: "kit/1.0"
slug: "ste100-communication"
title: "Write to the user in Simplified Technical English, about 80 % of the way"
summary: "Every reply, explanation and status message to the user follows ASD-STE100 Simplified Technical English as a rule of thumb: short active sentences, one idea each, steps as lists, one word for one thing. Break a rule about one time in five when the content needs it."
version: "1.0.1"
owner: "globalcaos"
license: "MIT"
category: "communication"
subdivision: "personal"
tags:
  [
    "ste100",
    "simplified technical english",
    "aviation standard",
    "clear writing",
    "explain it clearly",
    "write clearer",
    "communication standard",
  ]
created: "2026-11-08"
---

# Simplified Technical English for the user (80 %)

**What it is for:** the user understands a reply on the first read, often on a phone, often late at night.
**Derived from:** the user asked for this standard in every message to them, applied about 80 % of the way and
without pedantry. Source standard: ASD-STE100 Issue 9 (ASD,
the European aerospace and defence industry association), written for aircraft maintenance manuals.
**What would change it:** the user says a reply is too stiff, or too hard to follow, or drops the standard.

## Scope

All the agent's chat text to the user, on every channel: answers, explanations, status reports, lists,
progress lines. It also applies to docs written for the user. It does NOT apply to code, to a persona's
deliberate voice lines, or to messages written for other people in the user's name (those follow the reader's
own style).

## The rules (rule of thumb, not a checklist)

1. **Sentence length.** A step: 20 words or fewer. A description: 25 words or fewer.
2. **One idea per sentence.** One instruction or one fact. Split a sentence that joins two with "and", "which"
   or a semicolon.
3. **Active voice.** "The server refuses the call", not "the call is refused".
4. **Steps are imperative and in a numbered list.** "Pay the invoice." One action per step. If a step has a
   condition, put the condition first: "If the page shows 402, top up the credit."
5. **Do not drop words.** Keep articles and verbs. No telegraph style ("server up, TLS pending").
6. **Short noun clusters.** Three nouns in a row at most. "the API key for the bank", not "bank API read-only
   key token".
7. **One word, one meaning.** Pick a name for a thing and use the same name every time in the reply. Do not
   switch between "server", "VPS", "box" and "host" for one machine.
8. **Short paragraphs.** Six sentences at most. A list beats a long paragraph.
9. **Simple, common words.** "use", not "leverage"; "start", not "initiate". Product and tool names stay as
   they are; they are technical names, which STE allows.
10. **Warnings come before the step they warn about.**

## The 20 %

Break a rule about one time in five, when the content demands it. Good reasons:

- A technical term has no simple synonym.
- A single longer sentence keeps a cause and its effect together and is clearer than two.
- A quote from the user or a source must stay verbatim.
- A table carries the structure better than a list.

Bad reason: habit. Do not be strict for its own sake.

## Check before sending

When the user is troubleshooting at a separate console, give one short command they can type by hand. Offer
a photo of the result instead of asking them to copy the output. Wait for that result before choosing the
next check.

Read the longest sentence. If it is over 25 words and it is not a 20 % case, split it. Look for one thing
called by two names. Fix both, then send.

## Failures overcome

- Console instructions for a machine without a shared clipboard assumed copy and paste. A single read-only
  command (`nmcli c`) typed by hand and a phone photo of the result were enough to inspect the saved
  connections.
