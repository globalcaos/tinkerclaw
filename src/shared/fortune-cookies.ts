/**
 * FORK 2026-05-24 (fourth pass) — shared fortune-cookie phrase pool.
 *
 * Bug task-mpjhzu3j-ma9ts ("Tabs behavior" part 1): the burned-in name
 * for every non-main session. The data lives in ./fortune-cookies.json
 * — 218 curated poetic greetings with emoji, all client-curated, used
 * for tab.title at addTab() / /clear AND for the server-side lazy-mint
 * at sessions.list.
 *
 * Single source of truth. Both client (`tinker-ui/src/app.ts`) and
 * server (`src/gateway/session-cookie-phrase.ts`) import from here.
 * Adding/removing phrases means editing the JSON; both sides pick up
 * the change at the next build.
 *
 * See bible session-naming.md for the full naming contract.
 */
import data from "./fortune-cookies.json" with { type: "json" };

export const FORTUNE_COOKIES: readonly string[] = data;

export function randomFortune(): string {
  if (FORTUNE_COOKIES.length === 0) return "(no fortune)";
  return FORTUNE_COOKIES[Math.floor(Math.random() * FORTUNE_COOKIES.length)];
}

/**
 * Deterministic phrase picker: the SAME sessionKey always maps to the
 * SAME phrase from FORTUNE_COOKIES. Used by both the client
 * (`tinker-ui/src/app.ts` createTab) and the server
 * (`src/gateway/session-cookie-phrase.ts` generateCookiePhrase via the
 * lazy-mint path) so that the client-side tab.title and the
 * server-side cookiePhrase converge automatically for any given key —
 * no patches, no race, no divergence on tab close.
 *
 * Canonicalisation 2026-05-25 (second pass): the client creates tabs
 * with short keys like `tinker:mpkXXX`, but the server stores them
 * under canonical keys like `agent:main:tinker:mpkXXX`. The first
 * deterministic pass hashed the raw key on each side and STILL
 * diverged because the two strings were different. We now strip a
 * leading `agent:<id>:` namespace before hashing, so both forms map
 * to the same suffix (`tinker:mpkXXX`) and produce the same phrase.
 * Symmetric for `agent:main:heartbeat` vs `:heartbeat` etc.
 *
 * Bug pre-2026-05-25: both sides called randomFortune() independently
 * and got different phrases for the same logical session. The tab
 * showed phrase X while the side-panel row showed phrase Y the moment
 * the tab closed (tab.title fell out of the priority chain, exposing
 * the server's cookiePhrase). With canonicalised fortuneForKey, X
 * === Y by construction.
 *
 * Hash: FNV-1a (32-bit, unseeded, well-distributed for short ASCII
 * strings — sessionKey tokens are exactly this).
 */
const AGENT_PREFIX_RE = /^agent:[^:]+:/;

export function fortuneForKey(key: string): string {
  if (FORTUNE_COOKIES.length === 0) return "(no fortune)";
  const canonical = key.replace(AGENT_PREFIX_RE, "");
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < canonical.length; i++) {
    h ^= canonical.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return FORTUNE_COOKIES[h % FORTUNE_COOKIES.length];
}

export const DEFAULT_NEW_CHAT_NAME = "New chat";

/**
 * FORK 2026-12-03: the name a chat wears until it has one of its own: one plain text for every chat
 * (config `ui.newChatName`), or its fortune when the install sets that to an empty text. The page (createTab, /clear) and the server
 * (the mint in listSessionsFromStore) both ask here, so they show the same name for the same key.
 */
export function provisionalChatName(key: string, plainName = DEFAULT_NEW_CHAT_NAME): string {
  return plainName.trim() || fortuneForKey(key);
}
