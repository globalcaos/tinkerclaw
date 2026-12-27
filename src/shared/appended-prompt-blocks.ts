/**
 * Blocks the gateway appends AFTER the owner's words before a prompt reaches the model: the 🌿
 * FRACTAL reflection doctrine, and the tinker-bridge's chat-row contract (the bridge appends the
 * contract to every prose turn it forwards to claude-cli, so only the CLI's own copy carries it).
 * They are instructions to the model, never the request.
 *
 * FORK 2026-10-05 — one list instead of a copy per reader (session-rewind.ts kept its own). Since
 * 2026-10-09 the extensions read it through `prompt-envelope.ts` (plugin-sdk/fork-prompt-envelope),
 * which also takes off the wrappers in front of the owner's words.
 */

/**
 * FORK 2026-10-09 (Fractal v2, charter C4) — the neutral marker new prompts open the Fractal doctrine
 * with, in place of "**After your reply, append a 🌿 FRACTAL reflection section**" (the doctrine now
 * runs in its own background turn, so "after your reply" no longer describes it). Same seam position:
 * `\n\n---\n\n⟦FRACTAL-DOCTRINE⟧\n`. Old transcripts keep the old literal, so readers match both.
 */
export const FRACTAL_DOCTRINE_MARKER = "⟦FRACTAL-DOCTRINE⟧";

/** The bridge's chat-row contract, from its marker line to the end. CLI copies only. */
export const CHAT_ROW_CONTRACT_RE = /\n\s*<!-- TINKERCLAW chat-row contract -->/;

/**
 * FORK 2026-12-19 (big green helper notice) — the per-turn contracts the plugins put in FRONT of a prompt
 * (tinkerclaw-megachat butler-contract.ts: butler, ticket, master sheet; tinkerclaw-prefrontal slave-contract.ts) and
 * the front desk the mega-chat puts BEHIND it (tinkerclaw-megachat index.ts). The agent-RPC path stores them in the
 * turn, so a subagent's completion notice reached a mega-chat as a 36 KB row that opened with `<butler_contract>`, and
 * the page drew it as a green owner prompt. Only a whole block with its own closing tag, at the very start or the very
 * end, is cut: a contract quoted inside his words stays his.
 * FORK 2026-12-22: and the notes the prefrontal plugin puts in front (its index.ts and effort-router.ts). With recall and
 * the humor note off, one of them opens the turn.
 */
const TURN_CONTRACT_HEAD =
  /^\s*<(butler_contract|ticket_contract|slave_contract|master_sheet|effort_adaptation|branch_decompose|active_recipe|recipe_gap|recipe_low_confidence|corf_debate|forcing_questions)\b[^>\n]*>[\s\S]*?<\/\1>\s*/;
const FRONT_DESK_TAIL =
  /\s*<megachat_front_desk>(?:(?!<megachat_front_desk>)[\s\S])*<\/megachat_front_desk>\s*$/;

/** The prompt without the plugins' contracts in front and the front desk behind; the rest untouched. */
export function withoutTurnContracts(text: string): string {
  let out = text;
  for (let m = TURN_CONTRACT_HEAD.exec(out); m; m = TURN_CONTRACT_HEAD.exec(out)) {
    out = out.slice(m[0].length);
  }
  return out.replace(FRONT_DESK_TAIL, "");
}

/**
 * FORK 2026-10-10 — blocks the tinker-bridge puts IN FRONT of the owner's words in the CLI's copy of a
 * prompt: the per-turn `<turn_context>` (turn-context.ts, since 5bc62f2b020) and the Fractal result of
 * the reverted 2026-10-10 inject (`[Background Fractal reflection …]` … `---`, still in that day's CLI
 * transcripts). Symptom: large stray green bubbles of Fractal text — an imported CLI prompt
 * carrying them no longer matched his typed one and drew as a second, 12 KB green bubble.
 */
export const LEADING_PROMPT_BLOCKS: readonly RegExp[] = [
  /^\s*<turn_context>[\s\S]*?<\/turn_context>\s*/,
  /^\s*\[Background Fractal reflection on an earlier turn of this chat\.[\s\S]*?\n---\n\s*/,
  // FORK 2026-11-13 (bug-log.md `fresh-session-no-recap`): the chat's last turns as text, which the bridge puts in
  // front of the first prompt of a session that could not resume the chat's Claude session (tinker-bridge
  // fresh-start-recap.ts). The bridge wrote it; no word of it is the owner's request of this turn.
  /^\s*<earlier_conversation source="tinkerclaw-bridge">[\s\S]*?<\/earlier_conversation>\s*/,
  // total-recall's shared bank on a chat's first turn and on a subagent's prompt, and its session recall
  // (`## Retrieved Memory Context`), which comes first when both sit outside `<turn_context>` (2026-11-13: a gateway
  // restart report then kept 8 KB of memory in front of its `[System]` line, so the amygdala screened it as the owner's
  // request). No closing tag: it ends at the LAST line opening with a delivery stamp, so a stamp quoted inside a memory
  // stays out of the owner's words.
  // FORK 2026-12-13 (recall line): a cron turn has no stamp, so the pack also ends at the LAST cron mark line
  // (`[cron:<uuid> <job>]`), and a queued turn opens with the gateway's Queued line before the pack (both measured).
  // FORK 2026-12-13 (standing jobs): with recall off the humor plugin's block opens the turn instead; it is cut the same
  // way, and only up to a stamp or cron mark (the lookahead), so a text with no seam stays whole.
  /^\s*(?:\[Queued user message that arrived while the previous turn was still active\]\n)?\s*## (?:Retrieved Memory Context|From the Shared Memory Bank|Humor: the purple line only)\n[\s\S]*\n(?=\s*\[(?:[^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*|cron:[0-9a-f-]{36}[^\]\n]*)\])/,
  // FORK 2026-12-14 (green announce rows): Jev's advice tag in FRONT of the humor block or a stamp (agent-to-agent
  // announce turns). Cut only when one of those or a prefrontal note follows, so the cut for that one runs next.
  /^\s*<recipe_advice\b[^>]*>[\s\S]*?<\/recipe_advice>\s*(?=## Humor: the purple line only\n|<(?:corf_debate|forcing_questions)>|\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2}\b)/,
  // FORK 2026-12-19 (big green helper notice): the plugins' contracts in front (withoutTurnContracts above).
  TURN_CONTRACT_HEAD,
];

// FORK 2026-12-13 (recall line): the seam rule of the recall-line design, as one function. tinker-ui keeps its own
// copy (system-notice.ts), so both read a stored turn the same way.
/** The gateway's lead line on a prompt that arrived while the previous turn ran. */
export const QUEUED_LEAD =
  "[Queued user message that arrived while the previous turn was still active]";
const RECALL_PACK_OPEN = /^\s*## (?:Retrieved Memory Context|From the Shared Memory Bank)(?:\n|$)/;
/** FORK 2026-12-13 (standing jobs): turn context that opens a turn once recall is off; a seam must follow it. */
const CONTEXT_OPEN =
  /^\s*(?:<recipe_advice\b[^>]*>[\s\S]*?<\/recipe_advice>|## Humor: the purple line only(?:\n|$))/;
/** A line opening with a delivery stamp `[Sat 2026-12-12 20:43 GMT+1]` or a cron mark `[cron:<uuid> <job>]`. */
const RECALL_PACK_END =
  /^(?:\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2}\b[^\]\n]*\]|\[cron:[0-9a-f-]{36}[\s\]])/gm;

/**
 * Splits a user turn into the Queued `lead` ("" when absent), the recall `pack` (with every plugin block after it,
 * trimmed) and the `rest` from the LAST stamp or cron mark line on ("" when there is none). Null when the turn has no
 * pack. A turn opened by the humor block (recall off) splits the same way, but only when a stamp or mark follows. LAST, so a stamp or mark quoted inside an old memory stays inside the pack.
 */
export function splitRecallPack(text: string): { lead: string; pack: string; rest: string } | null {
  let body = text;
  let lead = "";
  const q = /^\s*/.exec(body)?.[0].length ?? 0;
  if (body.startsWith(`${QUEUED_LEAD}\n`, q)) {
    lead = QUEUED_LEAD;
    body = body.slice(q + QUEUED_LEAD.length + 1);
  }
  const recall = RECALL_PACK_OPEN.test(body);
  if (!recall && !CONTEXT_OPEN.test(body)) {
    return null;
  }
  let cut = -1;
  for (const m of body.matchAll(RECALL_PACK_END)) {
    cut = m.index;
  }
  if (cut < 0 && !recall) {
    return null;
  }
  if (cut < 0) {
    return { lead, pack: body.trim(), rest: "" };
  }
  return { lead, pack: body.slice(0, cut).trim(), rest: body.slice(cut) };
}

/** The owner's prompt without the leading blocks above (repeated: a prompt can carry both). */
export function withoutLeadingPromptBlocks(text: string): string {
  let out = text;
  for (let changed = true; changed; ) {
    changed = false;
    for (const re of LEADING_PROMPT_BLOCKS) {
      const m = re.exec(out);
      if (m) {
        out = out.slice(m[0].length);
        changed = true;
      }
    }
  }
  return out;
}

/** Every appended block, in the order a prompt carries them. Cut a prompt at the first match. */
export const APPENDED_PROMPT_BLOCKS: readonly RegExp[] = [
  /\n\s*-{3,}\s*\n+\s*\*\*After your reply, append a 🌿 FRACTAL/,
  /\n\s*-{3,}\s*\n+\s*⟦FRACTAL-DOCTRINE⟧/,
  CHAT_ROW_CONTRACT_RE,
];
