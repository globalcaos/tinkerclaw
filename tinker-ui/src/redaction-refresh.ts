// FORK 2026-11-29 (secret keeper turns 20 and 21) — redaction must reach an open page.
//
// The scrubber rewrites a transcript line in place (a pasted key becomes `[[SECRET:…]]`). The page keeps each tab's
// rows in memory and only ever ADDS rows it lacks ("paper": gap-fill by identity, never replace), so the old text
// stayed on screen until a reload (2026-11-29: pasted sign-in codes were still visible on an open tab).
//
// applyRedactedRows patches the rows a page holds from a chat.history reply. app.ts calls it in two places:
//   - after `session.redacted {sessionKey}` (the gateway's signal), on a read made for it, for every tab on that
//     session;
//   - inside every ordinary history merge, so a page that was asleep or disconnected when the signal went out is
//     patched by its next read (a rewrite changes the transcript's epoch, and a stale cursor is answered with a tail).
//
// THE RULES
// 1. A row the page holds is paired with the server's row by transcript identity, or, for the page's own prompt
//    bubbles (written at send time, before the server knew them), by the send id: the bubble's `_clientMsgId` is the
//    server row's `idempotencyKey`. Nothing is added and nothing removed, so no hole and no double.
// 2. A pair is compared AFTER the server row is shaped as a first write shapes it (`settle`: app.ts renames tool
//    blocks and folds an injected prompt away, once, when it writes a row). Raw against held would differ for every
//    tool call and every injected prompt, and writing the raw shape back is the 2026-06-22 bug (tool rows gone, every
//    bubble of a turn in one).
// 3. A row is patched only when the server's copy SHOWS A REDACTION THE PAGE LACKS: a label the page does not hold,
//    or more `#` fill (the scrubber writes `#` over a secret shorter than a label). Any other difference is left.
// 4. The patch is in place, on the row object: every holder of the row sees it. It covers `_fullPrompt` too, because
//    app.ts derives the bubble from `_fullPrompt` again at every merge; a patch that left it would be undone.
// 5. A row the page watched being written (a tool call, the answer) has no identity, so no pair. The value removed
//    from a paired row is replaced in those rows as the same text (`sweep`). Only when no turn is being written:
//    a bubble on screen may only grow while its turn streams.
//
// Pure and DOM-free.

import { historyRowIdentity } from "./history-reconcile.js";

type Row = Record<string, unknown>;

const LABEL_SOURCE = "\\[\\[SECRET:[a-z2-7]{8}\\]\\]";
/** The scrubber uses a label only for a value at least this long (scrubber/adopt.py HANDLE_LEN). */
const LABEL_LENGTH = "[[SECRET:xxxxxxxx]]".length;

/** What the reader sees of a row. */
const SEEN_FIELDS = ["content", "text", "errorMessage"] as const;
/** The raw text of a prompt whose injected block the page folded away (app.ts reconstructInjectionFields). */
const FULL_PROMPT = "_fullPrompt";

function asRow(m: unknown): Row | null {
  return m !== null && typeof m === "object" && !Array.isArray(m) ? (m as Row) : null;
}

function sendIdOf(m: Row): string | null {
  const k = m._clientMsgId ?? m.idempotencyKey;
  return typeof k === "string" && k.length > 0 ? k : null;
}

function seenBlob(r: Row): string {
  let s = "";
  for (const f of SEEN_FIELDS) {
    if (r[f] !== undefined) {
      s += `\u0000${f}:${JSON.stringify(r[f])}`;
    }
  }
  return s;
}

function fullPromptOf(r: Row): string | null {
  const v = r[FULL_PROMPT];
  return typeof v === "string" ? v : null;
}

function hashCount(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 35) {
      n++;
    }
  }
  return n;
}

function holdsLabelNotIn(server: string, page: string): boolean {
  for (const label of server.match(new RegExp(LABEL_SOURCE, "g")) ?? []) {
    if (!page.includes(label)) {
      return true;
    }
  }
  return false;
}

/** Does `server` show a redaction that `page` lacks: a label the page does not hold, or more `#` fill? */
export function showsNewRedaction(server: string, page: string): boolean {
  return holdsLabelNotIn(server, page) || hashCount(server) > hashCount(page);
}

/**
 * The value a label replaced, read off one text before and after: `[value, label]`, or null. Only for a text with
 * exactly ONE label, where the two texts are equal before it and after it: with two labels, where the first value
 * ends is not known. A value shorter than a label is not one the scrubber labels.
 */
export function learnRedaction(before: string, after: string): [string, string] | null {
  const parts = after.split(new RegExp(`(${LABEL_SOURCE})`));
  if (parts.length !== 3) {
    return null;
  }
  const [head, label, tail] = parts;
  if (!before.startsWith(head) || !before.endsWith(tail)) {
    return null;
  }
  const value = before.slice(head.length, before.length - tail.length);
  if (value.length < LABEL_LENGTH || value === label || before.length < head.length + tail.length) {
    return null;
  }
  return [value, label];
}

/** A row's text as one string: the string itself, or its text blocks. */
function plainText(v: unknown): string {
  if (typeof v === "string") {
    return v;
  }
  if (Array.isArray(v)) {
    return v
      .map((b) => {
        const t = asRow(b)?.text;
        return typeof t === "string" ? t : "";
      })
      .filter((t) => t.length > 0)
      .join("\n");
  }
  return "";
}

/** Every pair of strings that sit at the same place in `before` and `after` and differ. */
function changedStrings(before: unknown, after: unknown, out: Array<[string, string]>): void {
  if (typeof before === "string" && typeof after === "string") {
    if (before !== after) {
      out.push([before, after]);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    for (let i = 0; i < after.length; i++) {
      changedStrings(before[i], after[i], out);
    }
    return;
  }
  const b = asRow(before);
  const a = asRow(after);
  if (b && a) {
    for (const k of Object.keys(a)) {
      changedStrings(b[k], a[k], out);
    }
    return;
  }
  // Different shapes (the page's own bubble holds a string, the server row holds blocks): compare the text.
  const bt = plainText(before);
  const at = plainText(after);
  if (bt && at && bt !== at) {
    out.push([bt, at]);
  }
}

/** Replace `value` with `label` in every string of `node`, in place. True when anything changed. */
function replaceDeep(node: unknown, value: string, label: string): boolean {
  let changed = false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v: unknown = node[i];
      if (typeof v === "string") {
        if (v.includes(value)) {
          node[i] = v.split(value).join(label);
          changed = true;
        }
      } else if (replaceDeep(v, value, label)) {
        changed = true;
      }
    }
    return changed;
  }
  const row = asRow(node);
  if (!row) {
    return false;
  }
  for (const k of Object.keys(row)) {
    const v = row[k];
    if (typeof v === "string") {
      if (v.includes(value)) {
        row[k] = v.split(value).join(label);
        changed = true;
      }
    } else if (replaceDeep(v, value, label)) {
      changed = true;
    }
  }
  return changed;
}

export type RedactionDeps = {
  identityOf?: (m: unknown) => string | null;
  /**
   * A COPY of the server row, shaped as a first write from history shapes it (app.ts: normalizeHistoryRenderBlocks
   * and settleHistoryRowFields). Default: a plain copy.
   */
  settle?: (serverRow: Row) => Row;
  /** Rule 5. Pass true only when no turn of this session is being written. */
  sweep?: boolean;
};

/** Shorter old text could sit inside an unrelated answer. */
const MIN_SUPERSEDED_LENGTH = 40;

/**
 * FORK 2026-12-21 (bug id `local-status-grounding`): the gateway replaced an answer this page had
 * already drawn. The server row names the text it replaces (`supersedes`); a row drawn from the
 * stream has no identity, so that text is swapped in every assistant row that holds it.
 */
function sweepSuperseded(page: unknown[], incoming: readonly unknown[]): Row[] {
  const changed: Row[] = [];
  for (const m of incoming) {
    const server = asRow(m);
    if (!server || !Array.isArray(server.supersedes)) {
      continue;
    }
    const text = plainText(server.content);
    for (const old of server.supersedes) {
      if (typeof old !== "string" || old.length < MIN_SUPERSEDED_LENGTH || !text) {
        continue;
      }
      for (const p of page) {
        const row = asRow(p);
        if (!row || row === server || String(row.role ?? "").toLowerCase() !== "assistant") {
          continue;
        }
        for (const f of SEEN_FIELDS) {
          const v = row[f];
          if (typeof v === "string" && v.includes(old)) {
            row[f] = v.split(old).join(text);
            changed.push(row);
          } else if (replaceDeep(v, old, text)) {
            changed.push(row);
          }
        }
      }
    }
  }
  return changed;
}

/**
 * Patch, in `page`, every row whose server copy in `incoming` (a chat.history reply) shows a redaction the page
 * lacks. Returns how many rows changed.
 */
export function applyRedactedRows(
  page: unknown[],
  incoming: readonly unknown[],
  deps: RedactionDeps = {},
): number {
  const identityOf = deps.identityOf ?? historyRowIdentity;
  const settle = deps.settle ?? ((r: Row) => structuredClone(r));
  const byId = new Map<string, Row>();
  const bySend = new Map<string, Row>();
  for (const m of incoming) {
    const r = asRow(m);
    if (!r) {
      continue;
    }
    const id = identityOf(r);
    if (id) {
      byId.set(id, r);
    }
    const send = sendIdOf(r);
    if (send && String(r.role ?? "").toLowerCase() === "user") {
      bySend.set(send, r);
    }
  }
  const changedRows = new Set<Row>();
  const learnt = new Map<string, string>();
  if (deps.sweep) {
    for (const row of sweepSuperseded(page, incoming)) {
      changedRows.add(row);
    }
  }
  for (const m of page) {
    const row = asRow(m);
    if (!row) {
      continue;
    }
    const id = identityOf(row);
    const send = sendIdOf(row);
    const raw = (id && byId.get(id)) || (send && bySend.get(send)) || null;
    // `raw === row`: the merge has just written this very object to the page; there is nothing to compare.
    if (!raw || raw === row) {
      continue;
    }
    const rawSeen = seenBlob(raw);
    if (!rawSeen.includes("[[SECRET:") && !rawSeen.includes("#")) {
      continue; // no redaction of any kind in the server's copy: not worth a copy and a shaping
    }
    const server = settle(raw);
    const serverFull = fullPromptOf(server);
    const rowFull = fullPromptOf(row);
    // Labels are looked for in everything either side holds. `#` fill is counted like with like: what is seen
    // against what is seen, and a full prompt only against a full prompt. The page's own bubble has no full
    // prompt until a merge gives it one, and an injected block is full of `#` (headings, comments).
    const serverSeen = seenBlob(server);
    const rowSeen = seenBlob(row);
    const news =
      holdsLabelNotIn(serverSeen + (serverFull ?? ""), rowSeen + (rowFull ?? "")) ||
      hashCount(serverSeen) > hashCount(rowSeen) ||
      (serverFull !== null && rowFull !== null && hashCount(serverFull) > hashCount(rowFull));
    if (!news) {
      continue;
    }
    if (deps.sweep) {
      const pairs: Array<[string, string]> = [];
      for (const f of SEEN_FIELDS) {
        if (f in server && f in row) {
          changedStrings(row[f], server[f], pairs);
        }
      }
      if (serverFull !== null && rowFull !== null && serverFull !== rowFull) {
        pairs.push([rowFull, serverFull]);
      }
      for (const [before, after] of pairs) {
        const got = learnRedaction(before, after);
        if (got) {
          learnt.set(got[0], got[1]);
        }
      }
    }
    for (const f of [...SEEN_FIELDS, FULL_PROMPT]) {
      if (f in server) {
        row[f] = server[f];
      } else {
        delete row[f];
      }
    }
    // What a first write adds beside the text (the fold's label, a recipe chip): taken when the row has none.
    for (const k of Object.keys(server)) {
      if (k.startsWith("_") && !(k in row)) {
        row[k] = server[k];
      }
    }
    changedRows.add(row);
  }
  for (const [value, label] of learnt) {
    for (const m of page) {
      const row = asRow(m);
      if (row && replaceDeep(row, value, label)) {
        changedRows.add(row);
      }
    }
  }
  return changedRows.size;
}

/**
 * Turn 21: a `session.redacted` that arrives while that session's turn is live WAITS, as a chat.history reload does
 * (app.ts `pendingHistoryReload`, the 2026-08-05 rule): a bubble on screen may only grow while its turn streams, and
 * a replacement can shorten it. One retry timer per session, however many events arrive; each retry asks again.
 */
export function makeRedactionGate(deps: {
  isBusy: (sessionKey: string) => boolean;
  run: (sessionKey: string) => void;
  schedule: (fn: () => void, ms: number) => void;
  retryMs: number;
}): (sessionKey: string) => void {
  const owed = new Set<string>();
  const gate = (sessionKey: string): void => {
    if (!deps.isBusy(sessionKey)) {
      deps.run(sessionKey);
      return;
    }
    if (owed.has(sessionKey)) {
      return;
    }
    owed.add(sessionKey);
    deps.schedule(() => {
      owed.delete(sessionKey);
      gate(sessionKey);
    }, deps.retryMs);
  };
  return gate;
}
