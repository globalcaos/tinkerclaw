/**
 * FORK 2026-12-25 (repeated wake rows): a run of 2+ ADJACENT identical agent wake rows (`msg-agent`) or automated
 * system rows (`msg-system-auto`) draws as its first row with a quiet "×N" badge; the rest of the run draws as
 * nothing. Folded, never deleted: the transcript is untouched, only this paint changes.
 *
 * Adjacent is decided on the final chat units, the list the page actually draws: any unit that draws something and
 * is not part of the run (an answer, his prompt, a subject bar, an act row) breaks it; a unit that draws nothing
 * (an overtaken longjob, a hidden Fractal boundary) does not.
 */

export type RepeatKind = "agent" | "system" | "other";
export type RepeatRow = { idx: number; kind: RepeatKind; text: string };
export type RepeatFold = { counts: Map<number, number>; hidden: Set<number> };

/** The pure decision: rows in drawn order, each already known to draw something. */
export function foldRepeatedRows(rows: readonly RepeatRow[]): RepeatFold {
  const counts = new Map<number, number>();
  const hidden = new Set<number>();
  let i = 0;
  while (i < rows.length) {
    const head = rows[i];
    let j = i + 1;
    if (head.kind !== "other" && head.text !== "") {
      while (j < rows.length && rows[j].kind === head.kind && rows[j].text === head.text) {
        j++;
      }
    }
    if (j - i >= 2) {
      counts.set(head.idx, j - i);
      for (let k = i + 1; k < j; k++) {
        hidden.add(rows[k].idx);
      }
    }
    i = j;
  }
  return { counts, hidden };
}

const BUBBLE_RE = /<div class="msg user (msg-agent|msg-system-auto)\b[^"]*"/g;
const HIDDEN_EL_RE = /<(\w+)\b[^>]*style="display:none"[^>]*>\s*<\/\1>/g;

/** True when a unit's HTML draws nothing: empty, or only `display:none` markers. */
export function drawsNothing(html: string): boolean {
  return html.replace(HIDDEN_EL_RE, "").trim() === "";
}

/** Everything the row says, folded parts included, so a fold never hides a row whose words differ. */
function rowText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A unit's kind and text: `agent`/`system` when it holds such a bubble, else `other`. */
export function repeatRowOf(html: string, idx: number): RepeatRow {
  let kind: RepeatKind = "other";
  for (const m of html.matchAll(BUBBLE_RE)) {
    kind = m[1] === "msg-agent" ? "agent" : "system";
  }
  return { idx, kind, text: kind === "other" ? "" : rowText(html) };
}

/** The badge goes after the badge span of the unit's last such bubble (a recall line may come first). */
export function withRepeatBadge(html: string, n: number): string {
  let at = -1;
  for (const m of html.matchAll(BUBBLE_RE)) {
    at = m.index ?? -1;
  }
  if (at < 0) {
    return html;
  }
  const badge = `<span class="msg-repeat-count" title="${n} identical rows in a row, folded into this one">×${n}</span>`;
  const span = /<span class="msg-(?:agent|system-auto)-badge">[\s\S]*?<\/span>/.exec(
    html.slice(at),
  );
  const insertAt = span ? at + span.index + span[0].length : html.indexOf(">", at) + 1;
  return html.slice(0, insertAt) + badge + html.slice(insertAt);
}

/** Applies the fold to the chat units: a hidden unit keeps its key and draws "". */
export function foldRepeatUnits<U extends { key: string; html: string }>(units: U[]): U[] {
  const rows: RepeatRow[] = [];
  units.forEach((u, idx) => {
    if (!drawsNothing(u.html)) {
      rows.push(repeatRowOf(u.html, idx));
    }
  });
  const { counts, hidden } = foldRepeatedRows(rows);
  if (counts.size === 0) {
    return units;
  }
  return units.map((u, idx) => {
    if (hidden.has(idx)) {
      return { ...u, html: "" };
    }
    const n = counts.get(idx);
    return n ? { ...u, html: withRepeatBadge(u.html, n) } : u;
  });
}

/** A folded body (a topic's bar, a dismissed block): its rows joined, with the same fold inside. */
export function joinFolded(units: { key: string; html: string }[]): string {
  return foldRepeatUnits(units)
    .map((u) => u.html)
    .join("");
}
