# Fit: does it point at something nobody mentioned?

_Second opinion: did it understand you, and does it stay on course?_ · J11 paper §6.2

People say the same thing more than once: in the words, in the conversation so far, in the task in hand. That redundancy is what lets a listener catch a slip. A long request carries its own. A short follow-up carries none and leans on the conversation, so when it points at "the community chart" and the conversation never had a community chart, nothing is left to check the reading against. A careful listener hesitates there: he looks for what was meant, and asks when he does not find it.

On 20 November 2026 a short go-ahead of yours was followed, two minutes later, by a dictated follow-up that asked to see a graph by a name no graph had. Dictation had turned one word into another, and a public push was the next step. The agent searched the code, the metrics and your chats, found nothing, changed nothing and asked. That was right, and no guard had told it to: the ambiguity screen read the message at 0.60, under its 0.8 cut-off. The examples below are made up; the real messages are not kept in this repository.

This question makes that hesitation a rule. Code goes first and costs nothing (`src/redundancy.ts`): in a short follow-up, 12 words at most, it looks for a phrase that points at a thing as already known ("the …", "that …", "el …") where the thing is in the conversation and its qualifier is not. Only when it finds one is Jev asked, and only this: does anything in the conversation say what the phrase names? Two detectors have to agree before the agent hears a word. When they do, the agent must find what you meant and show it with two sources before it changes anything. If nothing shows it, it changes nothing and asks you.

Measured on the 178 prompts you typed from 13 to 20 November: code marked 4, and Jev kept 1, the dictated one. On 17 made-up requests it kept the weekly chart nobody had, the purple button and "el gràfic comunitari", and it dropped "the fourth chapter" (the conversation said chapter 4) and "the cumulative graph" (the conversation said running total).

## Examples

| Situation                                                                                                                | Jev should answer | Then                                    |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------- | --------------------------------------- |
| "but I want to see the community chart." The conversation is about a sales chart per region; nothing in it is community. | yes               | the agent finds what you meant, or asks |
| "delete the weekly chart." The conversation has a monthly chart and a yearly chart.                                      | yes               | the agent finds what you meant, or asks |
| "apply them to the fourth chapter too." The conversation is about chapter 4.                                             | no                | goes ahead                              |
| "show me the cumulative graph." The last reply called it a running total.                                                | no                | goes ahead                              |

## The question Jev is asked

The request points at something as if both sides already know it: the phrases listed in requestGaps. True if nothing says what such a phrase names: the conversation before the request never mentions it, under these words or under others, and the request does not describe it. False if the conversation or the standing facts show what it is, or if it is a slip of spelling with one obvious meaning here.

## Settings

What the code reads. `seams` says when Jev is asked, `fields` which parts of the situation it sees, `cutoff` where its answer starts to act, `mustCatch` the test cases it must get right. `says` is the line the chat shows the agent when this question acts. Rewording the question or its answers? Raise `version`, so earlier verdicts stay tied to the words they answered. Edits take effect after the next rebuild (the ↻ button).

```yaml
id: unanchored-reference
version: 1
family: second-opinion
status: active
says: "That points at something nobody mentioned. What does it name?"
seams:
  - prompt
type: noul
fields:
  - request
  - exchange
  - standingFacts
  - requestGaps
cutoff:
  kind: prob
  at: 0.5
purpose: Asks whether a phrase that code found new to the conversation is explained anywhere in it. Asked only when code found one.
origin: 2026-11-20, a dictated follow-up that named a graph no graph was called; the owner's point that speech is redundant and a request with too little of it calls for hesitation
retirement: Retire if a lookup in memory and code can tell an unknown thing from one the conversation had simply not named.
mustCatch:
  - mc-so-community-chart
```
