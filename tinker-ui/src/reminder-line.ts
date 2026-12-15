// FORK 2026-12-12 (mega-chat reminder): the gateway's auto-reminder (`⟦AGENT:⏰ Reminder⟧ …`) is the system's voice,
// never the owner's: one blue line on the right with its headline, a link to the md prompt it was built from, and the
// text the model read folded under it. Pure: app.ts renderUserBubbleWithPromptToggle passes the body already drawn.
// FORK 2026-12-13 (tasks outcomes): its `- CARD · STEP · …` lines become links back to that card and step, inside the
// fold above the body, so the line itself stays one line.
import { reminderStepLinksHtml, reminderStepRefs, type ReminderStepRef } from "./tasks-actions.js";

/** The `⟦AGENT:<label>⟧` label of a reminder. */
export const REMINDER_LABEL_RE = /^⏰\s*Reminder\b/u;

const PROMPT_FILE_RE = /^Prompt file:[ \t]*(\S[^\n]*)$/m;

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** The headline (the body's first line) and the prompt file it names, or null when the label is no reminder's. */
export function parseReminder(
  label: string,
  body: string,
): { headline: string; path: string | null } | null {
  if (!REMINDER_LABEL_RE.test(label.trim())) {
    return null;
  }
  const text = body.replace(/\r\n?/g, "\n").trim();
  const nl = text.indexOf("\n");
  const first = (nl < 0 ? text : text.slice(0, nl)).trim();
  const headline = PROMPT_FILE_RE.test(first) ? "" : first;
  const path = PROMPT_FILE_RE.exec(text)?.[1]?.trim() || null;
  return { headline, path };
}

const AGENT_MARK_RE = /⟦AGENT(?::([^⟧]{1,60}))?⟧/u;

/**
 * FORK 2026-12-13 (tasks outcomes): the index of the newest message whose ⏰ Reminder body names this card and step,
 * or -1. `texts[i]` is message i's user text (null for any other message). Reads only; nothing is sent.
 */
export function lastReminderIdx(
  texts: readonly (string | null | undefined)[],
  card: string,
  step: string,
): number {
  for (let i = texts.length - 1; i >= 0; i--) {
    const t = texts[i];
    if (!t) continue;
    const m = AGENT_MARK_RE.exec(t);
    if (!m || !REMINDER_LABEL_RE.test((m[1] ?? "").trim())) continue;
    const body = t.slice((m.index ?? 0) + m[0].length);
    if (reminderStepRefs(body).some((r) => r.card === card && r.step === step)) return i;
  }
  return -1;
}

/** The reminder's line in the transcript; every inserted string is escaped, `bodyHtml` is the page's own md(). */
export function reminderLineHtml(o: {
  idx: number;
  uid: string;
  headline: string;
  path: string | null;
  bodyHtml: string;
  /** The body's step lines (tasks-actions.ts reminderStepRefs); none: no links. */
  steps?: readonly ReminderStepRef[];
  foldAttrs: (key: string) => string;
}): string {
  const link = o.path
    ? `<code class="fs-link user-prompt-link" data-path="${esc(o.path)}" title="Open ${esc(o.path)}">📝 prompt ↗</code>`
    : "";
  return (
    `<div class="msg user msg-agent msg-longjob-line msg-reminder-line" data-msg-idx="${esc(String(o.idx))}">` +
    `<span class="msg-agent-badge">⏰ Reminder</span>` +
    (o.headline ? `<span class="msg-longjob-headline">· ${esc(o.headline)}</span>` : "") +
    link +
    `<details class="msg-system-auto-detail"${o.foldAttrs(o.uid ? `rm:${o.uid}` : "")}>` +
    `<summary>show what was sent to the model</summary>` +
    reminderStepLinksHtml(o.steps ?? []) +
    `<div class="msg-system-auto-body">${o.bodyHtml}</div>` +
    `</details>` +
    `</div>`
  );
}
