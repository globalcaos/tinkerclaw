// THE SPARRING PARTNER (2026-12-18, owner order). The main reasoner (Opus, or whatever default the owner picks) drives
// and does the work. Astra 6.3 at max thinking is its designer and sparring partner: ideas, design options, critique, a
// second opinion. It is called often, like a tool, and its answer comes back into the same turn.
//
// WHAT IT IS FOR. Two strong models from different labs disagree in useful places. Astra leads the independent boards
// on building, SRE and proofs (Vals Index, 2026-12-11) but states wrong facts with confidence (AA-Omniscience, 64 % of
// its misses are wrong rather than partial) and needs to be told what to improve (Every, 2026-12-11). So it advises,
// the main reasoner checks and decides.
//
// HOW AN ADVISOR IS TOLD APART FROM LABOUR. By what it can do, not by its name: an advisor holds only read tools
// (`ADVISOR_READ_TOOLS`), and the Codex harness runs such a turn in its `read-only` sandbox. A unit that cannot write
// cannot do code labour, so the code-on-Opus rule (thalamus-code-rule.ts) leaves it on Astra. Anything with a write,
// edit or exec tool is labour and keeps every rule it had.
//
// WHAT WOULD CHANGE IT. The owner's word; a newer Astra (change the keys here and in the CLI).

/** The runtime key. The openai-codex route is the one that puts `reasoning.effort: "max"` on the wire for GPT-6
 *  (proved 2026-12-18 14:24: `[openai-effort] provider=openai-codex model=gpt-6.3-astra level=max sent=max`). The
 *  `codex/` route runs embedded with no OpenAI thinking wrapper and sent xhigh (bug codex-gpt6-max-clamped). */
export const ASTRA_ADVISOR_KEY = "openai-codex/gpt-6.3-astra";
/** The board/picker name of the same model. */
export const ASTRA_ADVISOR_BOARD_KEY = "openai-codex/gpt-6.3-astra";
/** The owner's order: the advisor thinks at max. */
export const ASTRA_ADVISOR_THINKING = "max";
/** Spawn labels start with this, so the journal and the ledger can count the helpers. */
export const ADVISOR_LABEL_PREFIX = "astra-spar";

/** The only tools an advisor holds: it reads and looks things up, it never writes. */
export const ADVISOR_READ_TOOLS: readonly string[] = [
  "read",
  "web_search",
  "web_fetch",
  "memory_search",
];

/** True when a tool allow-list is set and holds nothing but read tools: such a unit can advise, not build. */
export function isReadOnlyToolSet(allow: readonly string[] | undefined): boolean {
  if (!allow || allow.length === 0) return false;
  return allow.every((name) => ADVISOR_READ_TOOLS.includes(name.trim().toLowerCase()));
}

/** Is this model Astra (any version)? The advisor never nudges itself. */
export function isAstraKey(key: string | undefined): boolean {
  return /(^|\/)gpt-[\d.]+-astra\b/i.test(key ?? "");
}
