// FORK 2026-12-06 (report acts) — what a Discuss button types into the mega-chat's composer: a report's Discuss
// (report-acts.ts reportDiscuss). FORK 2026-12-08 (needs undo): the pending panel's Discuss builds its own fuller draft
// (pending-panel.ts pendingDiscussDraft) and shares only the DiscussDraft type. One setter puts either in the box
// (app.ts setComposerText): the text, the caret and the focus. Nothing is sent.

/** The composer's new text and where the caret goes in it. */
export type DiscussDraft = { text: string; caret: number };

/**
 * `Regarding <subject>, I would like to discuss it further: ` with the caret at its end; with two or more topics, one
 * numbered line per topic ending in `: `, the caret after the first one, so his first decision is typed at once. A
 * draft already in the box is kept and the text starts a new paragraph after it.
 */
export function discussDraft(
  subject: string,
  topics: readonly string[],
  draft: string,
): DiscussDraft {
  const kept = draft.replace(/\s+$/, "");
  const head = kept ? `${kept}\n\n` : "";
  if (topics.length < 2) {
    const text = `${head}Regarding ${subject}, I would like to discuss it further: `;
    return { text, caret: text.length };
  }
  const lines = topics.map((t, i) => `${i + 1}. ${t}: `);
  const lead = `${head}Regarding ${subject}, I would like to discuss it further:\n`;
  return { text: lead + lines.join("\n"), caret: lead.length + lines[0].length };
}
