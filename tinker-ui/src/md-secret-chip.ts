// FORK 2026-11-29 — a redacted secret must LOOK redacted.
//
// The Secret Keeper's scrubber replaces a secret in a transcript by a handle, `[[SECRET:xxxxxxxx]]`
// (eight characters of a-z and 2-7; extensions/tinkerclaw-secret-keeper scrubber/adopt.py). The page
// drew that handle as plain text. Inside a 1,100-character sign-in address it read as one more
// random value, so a redacted page looked unredacted. The link maker also took the handle into the
// link and cut it one bracket short. Measured on the page snapshot of agent:main:tinker:mx1n1whm,
// 2026-11-29 13:48: `…authorization_code=[[SECRET:…]</a>]&amp;openid.ns.oa2=…`.
//
// Two parts, both on the markdown-it instance every chat bubble renders through:
//   1. an inline rule turns each handle into its own token, drawn as a lock and a row of dots;
//   2. the link maker never reads past a handle, so a link ends in front of it.
// A handle inside a code span or a fenced block stays as text: code is shown as written.
import type MarkdownIt from "markdown-it";

/** One handle. The scrubber's alphabet and length, nothing looser: a look-alike stays text. */
const HANDLE_AT_START = /^\[\[SECRET:([a-z2-7]{8})\]\]/;
const HANDLE_ANYWHERE = /\[\[SECRET:[a-z2-7]{8}\]\]/;
const HANDLE_LENGTH = "[[SECRET:xxxxxxxx]]".length;

/**
 * What a redacted secret looks like on the page. The handle is in the tooltip and in
 * `data-secret-handle`: it is what an undo needs, and it is not a secret.
 */
export function secretChipHtml(handle: string): string {
  return (
    `<span class="secret-chip" role="img" aria-label="Secret removed" data-secret-handle="${handle}" ` +
    `title="A secret was removed here. The original is in the key keeper's vault, handle ${handle}.">` +
    `<span class="secret-chip-lock" aria-hidden="true">🔒</span>` +
    `<span class="secret-chip-dots" aria-hidden="true">••••••••••••</span>` +
    `</span>`
  );
}

/** Draw every `[[SECRET:xxxxxxxx]]` this markdown-it instance renders as a chip. Call once. */
export function drawSecretHandlesAsChips(md: MarkdownIt): void {
  md.inline.ruler.before("link", "secret_handle", (state, silent) => {
    const { src, pos } = state;
    if (src.charCodeAt(pos) !== 0x5b /* [ */ || src.charCodeAt(pos + 1) !== 0x5b) {
      return false;
    }
    const found = HANDLE_AT_START.exec(src.slice(pos, pos + HANDLE_LENGTH));
    if (!found) {
      return false;
    }
    if (!silent) {
      state.push("secret_handle", "", 0).content = found[1];
    }
    state.pos = pos + HANDLE_LENGTH;
    return true;
  });
  // The handle is eight characters of a-z and 2-7 (checked above), so it needs no escaping.
  md.renderer.rules.secret_handle = (tokens, idx) => secretChipHtml(tokens[idx].content);

  // markdown-it 14 finds a bare address while it parses the line (rules_inline/linkify), reading the
  // raw text AHEAD of the rule above, so a handle inside an address was taken into the link before
  // that rule could see it. The link maker now reads only up to the first handle.
  const linkify = md.linkify;
  const matchAtStart = linkify.matchAtStart.bind(linkify);
  linkify.matchAtStart = (text: string) => {
    const at = text.search(HANDLE_ANYWHERE);
    return matchAtStart(at === -1 ? text : text.slice(0, at));
  };
}
