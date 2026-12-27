// FORK 2026-12-21. What a local model is told when its answer fails the check (local-model-scaffold.ts).
// The run sends one of these as the retry's prompt, so the transcript holds it as a user message. Nobody typed it:
// the chat hides a user row whose whole text is one of these (chat-display-projection.ts); the model still reads it.
// CHANGE: when a sentence is reworded, keep the old one in the set below, or old chats show it again.

export const RETRY_TEXT: Record<string, string> = {
  "no-answer":
    "Your last reply did not answer his message. Answer it now: the first sentence is the direct answer or the exact blocker, then at most four short sentences of evidence from tool results you actually got.",
  "hidden-answer":
    "Your last reply had no visible text: whatever you wrote stayed in your hidden thinking. Write the answer to his message now as visible text, from the tool results you already have. Do not call a tool and do not repeat any action.",
  loop: "Your last reply repeated itself. Answer his message once, in at most five short sentences, the first one being the direct answer.",
  "continue-without-work":
    "He asked you to continue and your last reply did no work. Take the next concrete tool action on the task now. If something blocks it, name the exact blocker in one sentence.",
  "yes-no-unanswered":
    "He asked a yes-or-no question. Start your reply with yes, no, or partly if a tool result shows which; if none does, start by saying that you could not find out and what stopped you. Then give the evidence in at most four short sentences.",
  "narrated-actions":
    "Your last reply says you are checking, asking or sending things, but no tool call in this reply did that. Do not describe work as done or in progress. Either call the tool now, or answer with only what a tool result in this conversation shows, and say plainly what you did not check.",
  "unchecked-status":
    "Your last reply reported how things stand (parked, running, live, done, agreed), but no tool result in this turn showed it: the reads failed, read program code, or there were none. Do not repeat any action. Say plainly that you could not check the current status, name what you tried and what came back, and report only what a tool result of this turn actually showed.",
  "claimed-change-without-change":
    "Your last reply says something was sent, marked, fixed or saved, but this turn only read: no tool call changed anything. Do not report a change you did not make. Either make it now with the right tool, or answer with only what your tool results showed, and say plainly what is still not done or not found.",
  "copied-history-label":
    "Your last reply began with a bracketed note saying an earlier reply was written by another model. That note is added by the system to old turns; it is not part of your answer. Write your answer again without it, in your own voice, from the tool results you actually got.",
  "metaphor-for-answer":
    "Your last reply answered with a comparison instead of facts. Answer his message again in plain words: first the result, then the evidence. No metaphor.",
};

/** Earlier wordings, still in old transcripts. */
const PAST_RETRY_TEXT = [
  "He asked a yes-or-no question. Start your reply with yes, no, or partly, then give the evidence in at most four short sentences.",
];

const ALL_RETRY_TEXT = new Set([...Object.values(RETRY_TEXT), ...PAST_RETRY_TEXT]);

/** True when the text is exactly a retry instruction, never when someone quotes one inside a message. */
export function isLocalRetryInstruction(text: string): boolean {
  return ALL_RETRY_TEXT.has(text.trim());
}
