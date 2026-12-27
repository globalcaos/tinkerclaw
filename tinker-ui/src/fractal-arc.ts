/**
 * FRACTAL ON A SUBJECT'S ARC — a mega-chat root reflects once per subject, on its result (2026-12-17).
 *
 * The need (owner, 2026-12-17 21:47): in a mega-chat, a reflection runs only when a subject's final answer lands, and
 * its context is that subject's arc alone, from the owner's prompt to the result with every delegation between, and
 * nothing of the other subjects.
 *
 * Before this, a root fired a Fractal on every armed prompt's run: the butler's hand-over line ("Added, sir...") got a
 * reflection 11 s after the ticket wake was armed (journal 21:48:09, run afb1bcb3), and each reflection was a fork of
 * the root's whole CLI conversation, which carries every subject. A fork also copies the session as it is when the
 * side-run slot is granted (slots waited 20-30 min that night), so `fractal-430b11c4` saw three later subjects.
 *
 * Now, in a mega-chat root (an area's root chat, the area switch on; the gateway gives exactly those the butler
 * contract), the butler ends each answer with one marker on its last non-empty line (contract rule 6c-bis):
 *   `⟦subject:<card id>⟧`        an interim answer about that subject: no Fractal;
 *   `⟦subject:<card id> final⟧`  the answer that brings the result: ONE Fractal, idempotency `fractal-<runId>`.
 * An answer with no marker starts none. The final may close a run a ticket's wake started, which nobody armed.
 *
 * The reflection gets the subject's ARC instead of the chat: the runs tagged with that subject after its previous final
 * (or from the start of the history read) up to this final, each with its opening row (his prompt or the agent's wake
 * row), its tool calls and results, and its answer. Runs of other subjects and untagged runs are left out. The bridge
 * starts it as a fresh session (FRACTAL_ARC_MARKER, fork-parent.ts), so nothing else rides along.
 *
 * Pure: no DOM, no network. app.ts reads `chat.history` and sends the turn.
 */

import { trailDigestLines, type FractalTrail } from "./fractal-turn.js";

export { FRACTAL_ARC_MARKER } from "./fractal-run-id.js";

// ─── The marker ───

export interface SubjectMark {
  /** The Tasks board card id, `t-…`. */
  id: string;
  /** The answer that brings the subject's result. */
  final: boolean;
}

const SUBJECT_MARK_RE = /^⟦subject:(t-[0-9a-z]{4,24})(\s+final)?⟧$/;

/** The marker on the LAST non-empty line of `text`, or null. A marker on any other line is plain text. */
export function parseSubjectMark(text: unknown): SubjectMark | null {
  if (typeof text !== "string") {
    return null;
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    const m = SUBJECT_MARK_RE.exec(line);
    return m ? { id: m[1], final: m[2] !== undefined } : null;
  }
  return null;
}

export type ArcDecision = "fire" | "skip-interim" | "skip-unmarked";

/** What a root's run end decides from its answer: fire only on a `final` marker. */
export function arcDecisionOf(mark: SubjectMark | null): ArcDecision {
  return !mark ? "skip-unmarked" : mark.final ? "fire" : "skip-interim";
}

/**
 * Which way a chat terminal goes. `ordinary`: as before this change (arm at send, fire on the armed run's final, fork),
 * for every chat that is not a mega-chat root, and for a root's error, abort or folded prompt (whose arms are dropped).
 * A root's final goes by its answer's marker.
 */
export function fractalPathFor(t: {
  state: unknown;
  /** chatTerminalScope's kind: "prompt" for a steered or queued prompt's early final. */
  scopeKind?: string;
  megaRoot: boolean;
  reply: string;
}): { path: "ordinary"; mark: null } | { path: ArcDecision; mark: SubjectMark | null } {
  if (!t.megaRoot || t.state !== "final" || t.scopeKind === "prompt") {
    return { path: "ordinary", mark: null };
  }
  const mark = parseSubjectMark(t.reply);
  return { path: arcDecisionOf(mark), mark };
}

// ─── History rows → runs ───

/** A `chat.history` row, as the gateway serves it (only the fields read here). */
export interface ArcRow {
  role?: unknown;
  content?: unknown;
  idempotencyKey?: unknown;
  toolName?: unknown;
  isError?: unknown;
  __openclaw?: unknown;
}

export type ArcRole = "owner" | "agent" | "assistant" | "tool" | "result";

interface Block {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  arguments?: unknown;
  input?: unknown;
  content?: unknown;
  is_error?: unknown;
}

const TOOL_CALL_TYPES = new Set(["toolcall", "tool_call", "tooluse", "tool_use"]);
const TOOL_RESULT_TYPES = new Set(["toolresult", "tool_result"]);

function blocksOf(row: ArcRow): Block[] {
  if (typeof row.content === "string") {
    return [{ type: "text", text: row.content }];
  }
  return Array.isArray(row.content)
    ? (row.content.filter((b) => b && typeof b === "object") as Block[])
    : [];
}

function typeOf(b: Block): string {
  return typeof b.type === "string" ? b.type.trim().toLowerCase() : "";
}

function textOf(row: ArcRow): string {
  return blocksOf(row)
    .filter((b) => typeOf(b) === "text" && typeof b.text === "string")
    .map((b) => (b.text as string).trim())
    .filter((t) => t !== "")
    .join("\n\n");
}

function roleOf(row: ArcRow): string {
  return typeof row.role === "string" ? row.role.toLowerCase() : "";
}

/** A row that opens a run: a user row with text, not one that only carries tool results. */
function isOpener(row: ArcRow): boolean {
  if (roleOf(row) !== "user") {
    return false;
  }
  const blocks = blocksOf(row);
  if (blocks.length > 0 && blocks.every((b) => TOOL_RESULT_TYPES.has(typeOf(b)))) {
    return false;
  }
  return textOf(row) !== "";
}

/** The row's stable name for a log line: the gateway's row id, the imported CLI row id, its seq, else its index. */
export function arcRowKey(row: ArcRow, index: number): string {
  const o = (row.__openclaw && typeof row.__openclaw === "object" ? row.__openclaw : {}) as Record<
    string,
    unknown
  >;
  if (typeof o.id === "string" && o.id) {
    return o.id;
  }
  if (typeof o.externalId === "string" && o.externalId) {
    return o.externalId.slice(0, 8);
  }
  if (typeof o.seq === "number") {
    return `seq${o.seq}`;
  }
  return `#${index}`;
}

export interface ArcRun {
  /** The run ids of its opening rows (their idempotencyKey), oldest first. */
  runIds: string[];
  /** Row indices, in order, openers included. */
  rows: number[];
  /** The marker of its answer (the last assistant row with text), or null. */
  mark: SubjectMark | null;
  /** Whether any assistant row or tool result is in it (an answered run). */
  answered: boolean;
}

/**
 * Split history rows into runs, as the page does: a run opens at a user row with text. A prompt with no answer of its
 * own (folded into the turn after it, or still queued) joins the run that follows it.
 */
export function segmentRuns(rows: readonly ArcRow[]): ArcRun[] {
  const runs: ArcRun[] = [];
  let cur: ArcRun | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const opener = isOpener(row);
    if (!cur || (opener && cur.answered)) {
      cur = { runIds: [], rows: [], mark: null, answered: false };
      runs.push(cur);
    }
    cur.rows.push(i);
    if (opener) {
      if (typeof row.idempotencyKey === "string" && row.idempotencyKey) {
        cur.runIds.push(row.idempotencyKey);
      }
      continue;
    }
    cur.answered = true;
    if (roleOf(row) === "assistant") {
      const text = textOf(row);
      if (text) {
        cur.mark = parseSubjectMark(text);
      }
    }
  }
  return runs;
}

// ─── The arc ───

export interface ArcTool {
  name: string;
  args: string;
}

export interface ArcMessage {
  key: string;
  role: ArcRole;
  /** The run this message belongs to (its newest opener's id), when known. */
  runId?: string;
  text: string;
  tools: ArcTool[];
  isError?: boolean;
  /** The final answer of the arc. */
  final?: boolean;
}

export interface SubjectArc {
  decision: ArcDecision;
  /** The subject (card id) of the final run's marker; undefined when it has none. */
  subject?: string;
  /** The final run's id. */
  runId: string;
  /** The arc's runs, oldest first: their opener run ids and kind. */
  runs: Array<{ runId: string; kind: "prompt" | "wake" }>;
  messages: ArcMessage[];
  /** History rows read (the arc starts no earlier than the first). */
  rowsRead: number;
}

function argsText(v: unknown): string {
  if (v === undefined || v === null) {
    return "";
  }
  if (typeof v === "string") {
    return v;
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function resultText(row: ArcRow): string {
  const out: string[] = [];
  for (const b of blocksOf(row)) {
    const t = typeOf(b);
    if (t === "text" && typeof b.text === "string") {
      out.push(b.text);
    } else if (TOOL_RESULT_TYPES.has(t)) {
      out.push(typeof b.content === "string" ? b.content : argsText(b.content));
    }
  }
  return out.join("\n").trim();
}

function messageOf(row: ArcRow, index: number, runId: string | undefined): ArcMessage {
  const key = arcRowKey(row, index);
  const role = roleOf(row);
  const base = runId ? { key, runId } : { key };
  if (role === "user" && isOpener(row)) {
    const text = textOf(row);
    return { ...base, role: text.startsWith("⟦AGENT:") ? "agent" : "owner", text, tools: [] };
  }
  if (role === "assistant") {
    const tools = blocksOf(row)
      .filter((b) => TOOL_CALL_TYPES.has(typeOf(b)))
      .map((b) => ({
        name: typeof b.name === "string" ? b.name : "?",
        args: argsText(b.arguments ?? b.input),
      }));
    const text = textOf(row);
    return { ...base, role: text || tools.length === 0 ? "assistant" : "tool", text, tools };
  }
  const isError =
    row.isError === true || blocksOf(row).some((b) => b.is_error === true) ? true : undefined;
  return {
    ...base,
    role: "result",
    text: resultText(row),
    tools: typeof row.toolName === "string" ? [{ name: row.toolName, args: "" }] : [],
    ...(isError ? { isError } : {}),
  };
}

/**
 * The arc of the subject that run `runId`'s answer is about. `reply` is the run's final text as the chat final carried
 * it (authoritative: history may not hold it yet); without it, the run's last answer in `rows` decides. The decision
 * is `fire` only when that answer ends with a `final` marker; every other case returns no messages.
 */
export function buildSubjectArc(
  rows: readonly ArcRow[],
  final: { runId: string; reply?: string },
): SubjectArc {
  const runs = segmentRuns(rows);
  let fi = -1;
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].runIds.includes(final.runId)) {
      fi = i;
      break;
    }
  }
  const fromReply = final.reply !== undefined ? parseSubjectMark(final.reply) : undefined;
  const mark = fromReply !== undefined ? fromReply : fi >= 0 ? runs[fi].mark : null;
  const decision = arcDecisionOf(mark);
  const none: SubjectArc = {
    decision,
    ...(mark ? { subject: mark.id } : {}),
    runId: final.runId,
    runs: [],
    messages: [],
    rowsRead: rows.length,
  };
  if (!mark || decision !== "fire") {
    return none;
  }
  // The final's run, or (history does not hold it yet) an empty one at the end that the reply fills.
  const finalRun: ArcRun =
    fi >= 0 ? runs[fi] : { runIds: [final.runId], rows: [], mark, answered: false };
  const picked: ArcRun[] = [finalRun];
  for (let j = (fi >= 0 ? fi : runs.length) - 1; j >= 0; j--) {
    const m = runs[j].mark;
    if (!m || m.id !== mark.id) {
      continue; // another subject, or untagged: not this arc
    }
    if (m.final) {
      break; // the previous cycle of this subject ended here
    }
    picked.unshift(runs[j]);
  }
  const messages: ArcMessage[] = [];
  const arcRuns: SubjectArc["runs"] = [];
  for (const run of picked) {
    const runId = run === finalRun ? final.runId : run.runIds[run.runIds.length - 1];
    const first = run.rows[0] !== undefined ? rows[run.rows[0]] : undefined;
    const firstText = first && isOpener(first) ? textOf(first) : "";
    if (runId) {
      arcRuns.push({ runId, kind: firstText.startsWith("⟦AGENT:") ? "wake" : "prompt" });
    }
    for (const i of run.rows) {
      messages.push(messageOf(rows[i], i, runId));
    }
  }
  // The final answer: the last assistant text of the final run, or the reply when history does not hold it.
  let finalIdx = -1;
  for (let k = messages.length - 1; k >= 0; k--) {
    if (messages[k].runId === final.runId && messages[k].role === "assistant" && messages[k].text) {
      finalIdx = k;
      break;
    }
  }
  if (finalIdx < 0 && final.reply) {
    messages.push({
      key: `final:${final.runId.slice(0, 8)}`,
      role: "assistant",
      runId: final.runId,
      text: final.reply.trim(),
      tools: [],
    });
    finalIdx = messages.length - 1;
  }
  if (finalIdx >= 0) {
    messages[finalIdx] = { ...messages[finalIdx], final: true };
  }
  return { ...none, runs: arcRuns, messages };
}

/** The arc's first owner prompt, for the gate (what he asked); "" when the arc has none. */
export function arcPromptText(arc: SubjectArc): string {
  return arc.messages.find((m) => m.role === "owner")?.text ?? "";
}

/** `<row key>:<role>` per message, for the journal line. */
export function arcLogEntries(arc: SubjectArc): Array<{ key: string; role: ArcRole }> {
  return arc.messages.map((m) => ({ key: m.key, role: m.role }));
}

// ─── The digest the reflection reads ───

/** The arc digest aims under this many characters; past it, tool results and middle answers are cut harder. */
export const FRACTAL_ARC_DIGEST_CAP = 40_000;

interface Limits {
  head: number;
  answer: number;
  final: number;
  args: number;
  result: number;
}

/** Three levels, tried in order until one fits the cap. The last keeps every message's head whatever it costs. */
const ARC_LEVELS: readonly Limits[] = [
  { head: 2_000, answer: 3_000, final: 8_000, args: 400, result: 600 },
  { head: 800, answer: 800, final: 8_000, args: 160, result: 160 },
  { head: 240, answer: 240, final: 4_000, args: 80, result: 0 },
];

function clip(s: string, n: number): string {
  const t = s.trim();
  return t.length <= n ? t : `${t.slice(0, n)} … [+${t.length - n} chars]`;
}

/** Head and tail: a final answer ends with its points block and the subject marker. */
function clipEnds(s: string, n: number): string {
  const t = s.trim();
  if (t.length <= n) {
    return t;
  }
  const half = Math.floor(n / 2);
  return `${t.slice(0, half)}\n… [${t.length - n} chars cut] …\n${t.slice(-half)}`;
}

function indent(s: string): string {
  return s
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

function renderArc(arc: SubjectArc, lim: Limits): string[] {
  const out: string[] = [];
  let runNo = 0;
  let lastRun: string | undefined;
  for (const m of arc.messages) {
    if (m.runId !== lastRun) {
      lastRun = m.runId;
      runNo++;
      const kind = arc.runs.find((r) => r.runId === m.runId)?.kind;
      out.push(
        `Run ${runNo}${kind ? ` · ${kind === "wake" ? "an agent's wake" : "his prompt"}` : ""}${m.runId ? ` (run ${m.runId})` : ""}:`,
      );
    }
    const tag = `[${m.key}]`;
    if (m.role === "owner" || m.role === "agent") {
      out.push(
        `  ${tag} ${m.role === "owner" ? "HE WROTE" : "AGENT ROW"}:`,
        indent(clip(m.text, lim.head)),
      );
      continue;
    }
    if (m.role === "result") {
      const name = m.tools[0]?.name ? ` of ${m.tools[0].name}` : "";
      const err = m.isError ? " (FAILED)" : "";
      out.push(
        lim.result > 0
          ? `  ${tag} result${name}${err}:\n${indent(clip(m.text || "(empty)", lim.result))}`
          : `  ${tag} result${name}${err} (${m.text.length} chars)`,
      );
      continue;
    }
    if (m.text) {
      const body = m.final ? clipEnds(m.text, lim.final) : clip(m.text, lim.answer);
      out.push(`  ${tag} ${m.final ? "FINAL ANSWER" : "answer"}:`, indent(body));
    }
    for (const t of m.tools) {
      out.push(`  ${tag} tool ${t.name}: ${clip(t.args, lim.args) || "(no args)"}`);
    }
  }
  return out;
}

/**
 * The arc as the reflection reads it: every message with its row key, oldest first, cut to the first level that fits
 * FRACTAL_ARC_DIGEST_CAP. The last level keeps every message's head even past the cap.
 */
export function arcDigestLines(arc: SubjectArc, cap = FRACTAL_ARC_DIGEST_CAP): string[] {
  let lines: string[] = [];
  let level = 0;
  for (; level < ARC_LEVELS.length; level++) {
    lines = renderArc(arc, ARC_LEVELS[level]);
    if (lines.join("\n").length <= cap) {
      break;
    }
  }
  const cut =
    level === 0
      ? ""
      : ` Cut to fit about ${cap} characters: long texts and tool results are shortened (level ${Math.min(level, ARC_LEVELS.length - 1)}).`;
  const head = `Subject ${arc.subject}: ${arc.messages.length} messages in ${arc.runs.length} run${arc.runs.length === 1 ? "" : "s"}, oldest first, read from the last ${arc.rowsRead} rows of the chat. Runs about other subjects are left out.${cut}`;
  return [head, ...lines];
}

/** What the page measured for each of the arc's turns (the call timeline), oldest first. */
export function arcTrailDigestLines(
  runs: ReadonlyArray<{ kind: "prompt" | "wake"; trail: FractalTrail | null }>,
  opts: { seenFrom?: number } = {},
): string[] {
  if (runs.length <= 1) {
    return trailDigestLines(runs[0]?.trail ?? null, opts);
  }
  const out = [`- The arc has ${runs.length} turns of this subject, oldest first.`];
  runs.forEach((r, i) => {
    out.push(`- Turn ${i + 1} (${r.kind === "wake" ? "an agent's wake" : "his prompt"}):`);
    for (const line of trailDigestLines(r.trail, i === 0 ? opts : {})) {
      out.push(`  ${line}`);
    }
  });
  return out;
}

/** The `arc` record `fractal.clientLog` writes as one `[fractal-arc]` journal line (gateway fractal.ts). */
export interface ArcLogRecord {
  decision: ArcDecision;
  subject?: string;
  messages: Array<{ key: string; role: ArcRole }>;
  rowsRead?: number;
}

export function arcLogRecord(arc: SubjectArc): ArcLogRecord {
  return {
    decision: arc.decision,
    ...(arc.subject ? { subject: arc.subject } : {}),
    messages: arcLogEntries(arc),
    rowsRead: arc.rowsRead,
  };
}
