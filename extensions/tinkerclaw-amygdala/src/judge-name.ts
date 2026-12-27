/**
 * FORK 2026-12-05: the name the chat, the status and the reviews show for the model that judged a step in Jev's place
 * (stand-in.ts): `claude-code/claude-sonnet-5-5` reads "Sonnet". Its own file so the event and review builders can name
 * it without importing the stand-in's run code.
 */
export function judgeName(model: string): string {
  const m = /(sonnet|opus|haiku|fable|luna|grok)/i.exec(model);
  return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase() : model;
}

/** What the explainer and the reviewer read after a stand-in's answer, so they never take it for Jev's; "" for Jev's own. */
export function byStandIn(v: { standIn?: string }): string {
  return v.standIn ? ` (answered by ${judgeName(v.standIn)} in Jev's place)` : "";
}
