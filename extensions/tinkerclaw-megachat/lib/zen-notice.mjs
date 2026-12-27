/** Shared quiet marks for native pending decisions. The panel still owns decision state. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { rootedAreas } from "./megachat-reminder.mjs";
import { isAreaId, pendingDirFor, readArea } from "./pending-decisions.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const HOUR = 3_600_000;
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const digest = (v) => crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex");
const text = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const opts = (rows) => (Array.isArray(rows) ? rows.map((r) => [r?.label, r?.text]) : null);

function instant(v) {
  const match =
    typeof v === "string" &&
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      v,
    );
  if (!match) return NaN;
  const day = Date.parse(match[1]);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return NaN;
  return Date.parse(v);
}

function uniqueRow(rows, area, id) {
  const hits = rows.filter((row) => row?.area === area && row.id === id);
  return hits.length === 1 ? hits[0] : null;
}

function identity(row) {
  if (!row || row.state !== "open" || !isAreaId(row.area) || !ID.test(row.id)) return null;
  const revision = instant(row.at);
  const round = row.round ?? 0;
  const before = row.before == null ? null : instant(row.before);
  if (
    !Number.isFinite(revision) ||
    !Number.isSafeInteger(round) ||
    round < 0 ||
    (before !== null && !Number.isFinite(before)) ||
    !row.ticket
  )
    return null;
  return {
    key: `panel-notice:${row.area}:${row.id}`,
    id: row.id,
    revision,
    before,
    muted: row.quiet === true,
    evidence: digest([
      row.area,
      row.id,
      round,
      row.at,
      row.ticket,
      row.title,
      row.why,
      opts(row.options),
      row.recommended,
      row.before,
      row.zen,
      row.acct,
      row.link?.href,
      row.urgent,
      row.quiet,
    ]),
  };
}

/** The candidate must come from the panel in exactly the offered area's root, not merely from a matching title. */
export function nativeNoticeRef(rows, { area, sourceId, revision, before }) {
  const row = uniqueRow(rows, area, sourceId);
  const ref = identity(row);
  return ref && ref.revision === revision && ref.before === (before ?? null) ? ref : null;
}

/** A task step refers only to the same area's exact panel ID. No ticket, title or text matching. */
export function stepNotice(rows, area, need) {
  const row = typeof need === "string" && ID.test(need) && uniqueRow(rows, area, need);
  return row ? { ref: identity(row) } : null;
}

function worldRef(rows, area, record) {
  const d = record?.decision;
  if (
    record?.kind !== "decision" ||
    record.status !== "live" ||
    !d ||
    d.area !== area ||
    d.status !== "open" ||
    typeof d.id !== "string" ||
    record.id !== `decision:${d.id}`
  )
    return null;
  const row = uniqueRow(rows, area, d.id);
  const ref = identity(row);
  if (
    !ref ||
    ref.revision !== instant(record.at) ||
    (row.round ?? 0) !== d.round ||
    ref.before !== (d.before == null ? null : instant(d.before)) ||
    (text(row.title, 120) || "Decision") !== record.title ||
    text(row.why, 600) !== d.why ||
    JSON.stringify(opts(row.options)) !== JSON.stringify(opts(d.options)) ||
    (row.options?.[row.recommended]?.text ?? null) !== d.recommendation
  )
    return null;
  return ref;
}

const noticeLedgerFile = (deskFile) => path.join(path.dirname(deskFile), "bring-up", "ledger.json");

// Read and write synchronously in one event-loop turn. Both callers use the same local Tinker server.
// A missing fresh ledger is fine; an unreadable one is not an empty ledger and must not be overwritten.
export function readNoticeLedger(deskFile) {
  try {
    const doc = JSON.parse(fs.readFileSync(noticeLedgerFile(deskFile), "utf8"));
    if (doc?.v === 1 && isObj(doc.objectives)) return doc;
  } catch (e) {
    if (e.code === "ENOENT") return { v: 1, open: null, objectives: {} };
  }
  return null;
}

function writeNoticeLedger(deskFile, doc) {
  const file = noticeLedgerFile(deskFile);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const markOf = (ledger, ref) => ledger?.objectives?.[ref.key];

export function sharedQuiet(ledger, ref, now) {
  const mark = markOf(ledger, ref);
  return Boolean(
    mark?.chat?.evidence === ref.evidence ||
    (mark?.world?.evidence === ref.evidence &&
      (mark.world.until === null || (Number.isFinite(mark.world.until) && mark.world.until > now))),
  );
}

export function noticeStopped(ledger, ref, now, root) {
  if (!ledger || !ref || ref.muted || (ref.before !== null && ref.before <= now)) return true;
  // Legacy standalone Reads only tracked a numeric revision and the root; never infer a
  // Read from a former task-grouped objective with no exact evidence.
  const legacy = ledger.objectives[`decision:${ref.id}`];
  const read =
    root &&
    !legacy?.decisionEvidence &&
    legacy?.glimpsedIn === root &&
    legacy.glimpsed === ref.revision &&
    legacy.acked === ref.revision;
  return read || sharedQuiet(ledger, ref, now);
}

export function setChatQuiet(ledger, ref, now, token, undo = false) {
  if (!ref) return;
  const old = markOf(ledger, ref) ?? {};
  if (!undo) {
    ledger.objectives[ref.key] = { ...old, chat: { evidence: ref.evidence, token }, at: now };
  } else if (old.chat?.token === token && old.chat.evidence === ref.evidence) {
    delete old.chat;
    if (!old.world) delete ledger.objectives[ref.key];
  }
}

/** No writes or scans beyond this area's panel and the private desk's existing ledger. */
export function applyNoticeState({ deskFile, area, records, now = Date.now() }) {
  const rows = isAreaId(area) ? readArea(pendingDirFor(deskFile), area).items : [];
  const ledger = readNoticeLedger(deskFile);
  let root;
  try {
    root = rootedAreas(JSON.parse(fs.readFileSync(deskFile, "utf8"))).find(
      (r) => r.id === area,
    )?.rootKey;
  } catch {}
  return records.map((record) => {
    if (!record.decision) return record;
    const ref = worldRef(rows, area, record);
    const quiet =
      record.decision.quiet !== false ||
      !root ||
      ref?.before === null ||
      noticeStopped(ledger, ref, now, root);
    return quiet
      ? { ...record, decision: { ...record.decision, quiet: true, urgent: false } }
      : record;
  });
}

/** Acknowledge/snooze only an exact current panel revision, never the underlying decision or a mail send. */
export function onWorldQuiet({ deskFile, area, record, now = Date.now(), act }) {
  const refusal = {
    ok: false,
    error: "Decision changed or its deadline is unavailable. Refresh first.",
  };
  if (!isAreaId(area) || !["ack", "snooze"].includes(act)) return refusal;
  const ref = worldRef(readArea(pendingDirFor(deskFile), area).items, area, record);
  if (!ref || ref.before === null || ref.before <= now) return refusal;
  const ledger = readNoticeLedger(deskFile);
  if (!ledger) return { ok: false, error: "Read status is unavailable." };
  const old = markOf(ledger, ref) ?? {};
  const until =
    act === "ack" || (old.world?.evidence === ref.evidence && old.world.until === null)
      ? null
      : now + HOUR;
  ledger.objectives[ref.key] = { ...old, world: { evidence: ref.evidence, until }, at: now };
  // Release the existing chat quiet window only for the exact decision that opened it.
  const live = ledger.open && ledger.objectives[ledger.open.objective]?.decisionEvidence;
  if (live?.key === ref.key && live.evidence === ref.evidence) ledger.open = null;
  writeNoticeLedger(deskFile, ledger);
  return { ok: true };
}

/** A same-timestamp refile or answer-undo must not inherit generic numeric marks from its former content. */
export function noticeSelectionLedger(ledger, candidates) {
  const changed = candidates.filter((c) => {
    const old = ledger?.objectives?.[c.objective]?.decisionEvidence;
    return (
      c.noticeRef &&
      old?.revision === c.revision &&
      (old.key !== c.noticeRef.key || old.evidence !== c.noticeRef.evidence)
    );
  });
  if (!changed.length) return ledger;
  const out = { ...ledger, objectives: { ...ledger.objectives } };
  for (const c of changed) {
    const { acked, glimpsed, glimpsedAt, reminded, phoned, decisionEvidence, ...keep } =
      out.objectives[c.objective];
    out.objectives[c.objective] = keep;
    if (out.open?.objective === c.objective) out.open = null;
  }
  return out;
}
