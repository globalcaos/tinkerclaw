// Which path a ```html-render block takes in the chat. Inline = DOMPurify-sanitized HTML
// (no reload flicker); frame = sandboxed iframe. DOMPurify keeps no <script> and drops a
// <style> block, so a block carrying either must render in the frame or it arrives
// unstyled (2026-10-12: the owner saw such a block still unstyled, hover effects missing).
export function htmlRenderNeedsFrame(raw: string): boolean {
  return /<(script|style)[\s>]/i.test(raw);
}

// FORK 2026-12-06 (choice buttons): how the inline path cleans a card (app.ts htmlRenderInline). The
// defaults keep `<button>`, `class` and `data-*`, so a card could forge a choice button whose tap
// speaks for the owner. Without these two attributes a forged one carries no text and settleChoices
// never makes it live; the tap delegate also refuses any button inside `.chat-html-inline`.
export const HTML_CARD_PURIFY = {
  ADD_ATTR: ["target"],
  FORBID_ATTR: ["data-choices", "data-choice-send"],
};

// FORK 2026-12-23: renderMarkdown (app.ts) goes on rewriting tags in a message's HTML after the cards are in it, and each
// rewrite writes a quote. A tag spelled inside a card's attribute was rewritten too: the quote ended the attribute and the
// rest of its value became markup of the chat page. A newer browser writes < and > as entities there by itself (tried:
// Chrome 157); Firefox 136 does not. `html` is the cleaner's own output, so every value stands between double quotes.
export function escapeTagsInAttributes(html: string): string {
  return html.replace(/<[a-z][^<>"]*(?:"[^"]*"[^<>"]*)+>/gi, (tag) =>
    tag.replace(/"[^"]*"/g, (value) => value.replace(/</g, "&lt;").replace(/>/g, "&gt;")),
  );
}

// What the page really drew, for the snapshot sidecar: a card can sit in the DOM with no height (a closed
// fold, a clipped parent), or stay as source when its fence was cut. The text alone proves neither.
export function htmlCardCensus(root: Pick<ParentNode, "querySelectorAll">): {
  cards: number;
  zeroHeight: number;
  rawFences: number;
} {
  const cards = [...root.querySelectorAll(".chat-html-inline, iframe.chat-html-frame")];
  return {
    cards: cards.length,
    zeroHeight: cards.filter((c) => c.getBoundingClientRect().height < 1).length,
    rawFences: root.querySelectorAll("code.language-html-render").length,
  };
}
