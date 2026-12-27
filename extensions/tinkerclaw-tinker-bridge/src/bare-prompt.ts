// A prompt as the bridge gets it, without what the gateway, a channel and the plugins put around it. Two readers: the recap
// that quotes a chat's earlier turns (fresh-start-recap.ts), and the test for a wake (unprompted-turn.ts).
import { promptHead } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { CHAT_ROW_CONTRACT_MARKER } from "./cli-command.js";

/** The stamp, or stamps, right before the words. */
const STAMPS_IN_FRONT = /(?:\[[^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\]\s*)+$/;
/** A block a channel puts in front of a message (core's inbound-meta.ts): `Conversation info (untrusted metadata):`, … */
const CHANNEL_BLOCK =
  /^\s*[A-Z][^\n(]* \(untrusted(?: metadata|, for context)\):\s*```json\n[\s\S]*?\n```\s*/;
/** How a block that a plugin puts in front of a prompt opens: a tag, a heading, a label, a note on what follows. */
const PLUGIN_BLOCK = /^\s*(?:<[a-z]|## |\[(?!cron:)|Untrusted context \()/i;
/** The words behind such a block: a paragraph that opens with the gateway's stamp, or with the mark of a cron job. */
const WORDS_BEHIND =
  /\n[ \t]*\n(?=\[(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2}|cron:[0-9a-f-]{36})[^\]\n]*\])/g;

/**
 * The text without the chat-row contract stream.ts puts behind a prompt: the marker on a line of its own, one paragraph,
 * the end. FORK 2026-12-22 (bug id `quoted-comment-cut-the-request`): any `<!-- TINKERCLAW` used to end the prompt, so a
 * request that quoted a comment lost the rest.
 */
function withoutContract(text: string): string {
  const at = text.lastIndexOf(`\n${CHAT_ROW_CONTRACT_MARKER}\n`);
  return at >= 0 && !/\n\s*\n/.test(text.slice(at).trim()) ? text.slice(0, at) : text;
}

/**
 * A stored prompt without what was wrapped round it: the prelude before its stamp, the chat-row contract after it.
 *
 * FORK 2026-12-22 (bug id `quoted-stamp-cut-the-request`): the first dated bracket ANYWHERE used to be the stamp, so a
 * request without a stamp that names a time ("compare the failures before [2026-12-01 09:00] with …") lost every word
 * before it. What the gateway puts in front is known (promptHead, and a channel's blocks); the rest is the request.
 *
 * FORK 2026-12-22 (bug id `plugin-block-for-request`): but a turn of the gateway's `agent` call is stored with the
 * plugins' blocks in front of the stamp, and promptHead knows only some of them. The recap quoted the start of a long one
 * and no word of the request. The last stamped paragraph is the request: a block can quote older ones (splitRecallPack).
 */
export function barePrompt(raw: string): string {
  const prompt = withoutContract(raw);
  let words = prompt;
  for (let before = ""; words !== before; ) {
    before = words;
    words = promptHead(words.replace(CHANNEL_BLOCK, ""));
  }
  const stamps = STAMPS_IN_FRONT.exec(prompt.slice(0, prompt.length - words.length))?.[0] ?? "";
  const behind = !stamps && PLUGIN_BLOCK.test(words) && [...words.matchAll(WORDS_BEHIND)].at(-1);
  return behind ? words.slice(behind.index).trim() : (stamps + words).trim();
}
