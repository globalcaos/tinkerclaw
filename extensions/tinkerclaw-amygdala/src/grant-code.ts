import { ownerWords } from "openclaw/plugin-sdk/fork-prompt-envelope";

/**
 * The owner's one-click release of a held step (2026-10-29: copying a confirmation code into the chat was slow;
 * a button under the reply now sends the same words). A proof hold carries a short code derived from the step's goal
 * fingerprint, so a retry of the same step (rephrased or not) maps to the same code. The release is the owner's own
 * message containing `allow <code>`: the page's Allow button sends exactly that as his prompt, the same evidence the
 * AEGIS hard rules already accept for `allow AEGIS-…`. An agent cannot put words in the owner's prompt.
 *
 * FORK 2026-12-23: a stop that an upload meets only because it now reads as a send (decide.ts, step 6) has a code of
 * another shape, `JEV-UP-XXXXXX`. That stop did not exist before, so its Allow answers it and opens nothing else. Whoever
 * reads any press as "carry on" knows the old shape only: `ownerAllowTurn` (families/common.ts) and hooks/hard-rules.mjs.
 */

/** `JEV-` (`JEV-UP-` for an upload stopped only as a send) and six base-36 characters from the goal fingerprint. */
export function proofGrantCode(goalFp: string, upload = false): string {
  const n = Number.parseInt(goalFp.slice(0, 10), 16);
  const body = (Number.isFinite(n) ? n : 0).toString(36).toUpperCase().padStart(6, "0").slice(-6);
  return `JEV-${upload ? "UP-" : ""}${body}`;
}

/** The code this prompt allows, of either shape. */
export function grantIn(prompt: string | null | undefined): string | undefined {
  return /\ballow\s+(JEV-(?:UP-)?[0-9A-Z]{6})\b/i.exec(prompt ?? "")?.[1];
}

/** His prompt is nothing but the Allow of an upload stopped only as a send, as the button sends it. */
export function onlyAllowsUpload(prompt: string | null | undefined): boolean {
  return /^(?:allow\s+JEV-UP-[0-9A-Z]{6}\b\s*)+$/i.test(ownerWords(prompt ?? undefined) ?? "");
}

/** The owner's request says `allow <code>` (any case, as a whole word). */
export function requestAllows(request: string | null | undefined, code: string): boolean {
  if (!request || !code) return false;
  const esc = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\ballow\\s+${esc}\\b`, "i").test(request);
}
