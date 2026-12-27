import { stripInternalRuntimeContext } from "../agents/internal-runtime-context.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readStringValue,
} from "../shared/string-coerce.js";

const DEDUPE_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

// FORK 2026-07-28 — PER-MESSAGE MEMOISATION. This is the single hottest path in chat.history.
//
// The merge below is `for (imported) { merged.some((existing) => isEquivalent(existing, imported)) }`
// with `merged` GROWING as imports are appended — quadratic by construction. That is tolerable;
// what was not is that every pair re-derived BOTH sides' comparable text from scratch, joining and
// whitespace-collapsing strings up to 28 KB, with no caching. Measured on a real transcript:
// 1,587,479 pair comparisons drove 1,785,742 extraction calls over 1,911 messages = 8,576 ms.
// Extracting once per message instead: 59.6 ms — a 144x reduction, and the live p90 for
// chat.history was 5,947 ms with a 20,283 ms max, which is what made tab switching feel broken.
//
// A WeakMap keyed on the message object is safe here: these are plain parsed-JSON objects that
// live only for the duration of one merge, the derivation is pure, and nothing mutates a message
// between comparisons. Memoising does NOT change any decision — identical inputs, identical
// outputs, just computed once. The quadratic shape is left alone deliberately: it is not the cost
// driver at these sizes, and changing the comparison order risks the dedup semantics that four
// separate FORK comments in this file were written to protect.
const comparableTextCache = new WeakMap<object, string | undefined>();
const comparableRoleCache = new WeakMap<object, string | undefined>();
const importedExternalIdCache = new WeakMap<object, string | undefined>();

function memoised<T>(
  cache: WeakMap<object, T | undefined>,
  message: unknown,
  compute: () => T | undefined,
): T | undefined {
  if (!message || typeof message !== "object") {
    return compute();
  }
  const key = message as object;
  if (cache.has(key)) {
    return cache.get(key);
  }
  const value = compute();
  cache.set(key, value);
  return value;
}

/**
 * FORK 2026-09-23 (bug on a work tab: the injected ethical rules showed as if the user had typed
 * them) — the PREFIX twin of the `<!-- TINKERCLAW -->` suffix rule below.
 *
 * When the tinker-bridge resumes a claude-cli session that does not yet carry the moral code, it
 * prefixes the pack to the next message it forwards (tinker-bridge worker.ts,
 * `pendingMoralCodePrefix`). The claude-cli JSONL therefore stores
 * `<moral_code source="tinkerclaw">…40k…</moral_code>` + the prompt, while the local transcript
 * holds the prompt alone. The texts differed, the dedup below kept both, and the 65k import row
 * rendered as a second, giant "user prompt" right under the real one. Measured on
 * agent:main:tinker:mtshq738 rows 940 (local) / 941 (claude-cli import), 2026-09-23 08:56.
 *
 * Only a block that OPENS the message is stripped, and only for comparison — nothing is rewritten.
 */
const BRIDGE_CONTEXT_BLOCK_RE = /^\s*<(moral_code) source="tinkerclaw">[\s\S]*?<\/\1>\s*/;

export function stripBridgeDeliveredContext(text: string): string {
  return text.replace(BRIDGE_CONTEXT_BLOCK_RE, "");
}

/**
 * FORK 2026-11-29 (each pasted prompt showed twice after a redaction) — a redacted secret is the
 * same secret whichever handle it got.
 *
 * The Secret Keeper's scrubber replaces a secret by `[[SECRET:xxxxxxxx]]` in each store on its own,
 * and a handle is drawn at random per place (extensions/tinkerclaw-secret-keeper scrubber/adopt.py:
 * eight characters of a-z and 2-7). The local transcript and the claude-cli JSONL therefore hold
 * different handles for one pasted value. The texts differed, the dedup below kept both, and the
 * import rendered as a second copy of the prompt. Measured on agent:main:tinker:mx1n1whm, rows
 * seq 9 and 11 with their imports, 2026-11-29 13:48.
 *
 * Only for comparison: nothing is rewritten. LIMIT: while one copy is redacted and the other is not
 * yet, the two still differ and both are served; that ends when the scrubber reaches the second
 * store (minutes).
 */
const SECRET_HANDLE_RE = /\[\[SECRET:[a-z2-7]{8}\]\]/g;

export function withoutSecretHandleIds(text: string): string {
  return text.includes("[[SECRET:") ? text.replace(SECRET_HANDLE_RE, "[[SECRET]]") : text;
}

/**
 * FORK 2026-12-13 (each cron turn in one area drew twice) — a value the log redactor masks is the same value
 * masked or not. A stored row can carry `TC_SESSION_KEY=agent:…7y75` (the redactor's ENV-style rule,
 * src/logging/redact.ts, keeps 6 + … + 4) while the claude-cli copy keeps `agent:main:tinker:mxaz7y75`, so the texts
 * differed and the import drew as a second copy (agent:main:tinker:mxaz7y75, rows 12:27:08 and 12:27:13). Running the
 * redactor on both sides does not help: it is not idempotent (a masked value under 18 chars becomes `***`). So every
 * value of that rule reads as one placeholder. Only for comparison: nothing is rewritten.
 */
const ENV_SECRET_VALUE_RE =
  /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD))\b\s*[=:]\s*(["']?)[^\s"'\\]+\2/g;

export function withoutRedactableValues(text: string): string {
  return text.replace(ENV_SECRET_VALUE_RE, "$1=…");
}

function extractComparableText(message: unknown): string | undefined {
  return memoised(comparableTextCache, message, () => extractComparableTextUncached(message));
}

function extractComparableTextUncached(message: unknown): string | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const record = message as { role?: unknown; text?: unknown; content?: unknown };
  const role = readStringValue(record.role);
  const parts: string[] = [];
  const text = readStringValue(record.text);
  if (text !== undefined) {
    parts.push(text);
  }
  const content = readStringValue(record.content);
  if (content !== undefined) {
    parts.push(content);
  } else if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (block && typeof block === "object" && "text" in block) {
        const blockText = readStringValue(block.text);
        if (blockText !== undefined) {
          parts.push(blockText);
        }
      }
    }
  }
  if (parts.length === 0) {
    return undefined;
  }
  const joined = parts.join("\n").trim();
  if (!joined) {
    return undefined;
  }
  // FORK 2026-10-05 — the local reader strips the internal runtime-context envelope before the merge
  // (session-utils.fs.ts), while the claude-cli import arrives raw, so an injected prompt (a
  // subagent's completion announce, the enhancements advice) never matched its own local row and
  // was served twice: 131 pairs since 2026-09-23, 17 rows in one day's live merges. Both sides
  // normalise alike, which is this rule's stated intent.
  let visible =
    role === "user"
      ? stripInboundMetadata(stripInternalRuntimeContext(stripBridgeDeliveredContext(joined)))
      : joined;
  // FORK 2026-06-20: cc-bridge appends "<!-- TINKERCLAW … -->" narration-contract
  // blocks to every user message before forwarding to claude-cli. The JSONL therefore
  // stores a longer version of each user message than the OpenClaw local session file,
  // causing the role+text dedup to always fail (different strings → no match → both
  // copies land in the merged result and the UI shows the prompt twice).
  // Truncate at the first HTML-comment boundary so both sides normalize to the same
  // user-visible text regardless of which injected suffix each store carries.
  if (role === "user") {
    const htmlInjectionStart = visible.indexOf("\n<!--");
    if (htmlInjectionStart !== -1) {
      visible = visible.slice(0, htmlInjectionStart);
    }
  }
  const normalized = withoutRedactableValues(withoutSecretHandleIds(visible))
    .replace(/\s+/g, " ")
    .trim();
  return normalized || undefined;
}

function resolveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resolveComparableTimestamp(message: unknown): number | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  return resolveFiniteNumber((message as { timestamp?: unknown }).timestamp);
}

// FORK 2026-08-05 — SORT-ONLY timestamp resolution. Some stores keep `timestamp` as an
// ISO string rather than epoch ms. Accept that form HERE ONLY: resolveComparableTimestamp
// also feeds the dedup window (isEquivalentImportedMessage), where a missing timestamp is
// deliberately treated as "equivalent", so widening it there would silently change which
// messages collapse. Ordering is a separate question from identity.
function resolveSortTimestamp(message: unknown): number | undefined {
  const numeric = resolveComparableTimestamp(message);
  if (numeric !== undefined) {
    return numeric;
  }
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const raw = (message as { timestamp?: unknown }).timestamp;
  if (typeof raw !== "string") {
    return undefined;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

type HistoryMergeEntry = { message: unknown; order: number; sortTimestamp?: number };

// FORK 2026-08-05 — POSITIONAL FALLBACK FOR UNTIMESTAMPED MESSAGES.
// compareHistoryMessages sorts a message with no resolvable timestamp AFTER every
// timestamped one. The claude-cli importer OMITS `timestamp` entirely whenever the JSONL
// entry carries none it can parse (cli-session-history.claude.ts spreads
// `...(timestamp !== undefined ? { timestamp } : {})`), so those messages were dragged to
// the very tail of the served transcript. Live symptom: the LAST user message in a served
// history was not the prompt the user typed last.
//
// An unknown timestamp is not "infinitely late", it is UNKNOWN. The only honest information
// left is the message's POSITION in the array it arrived in. So each untimestamped entry
// inherits the timestamp of the nearest timestamped entry BEFORE it in its own source
// segment (forward carry) or, failing that, the nearest one AFTER it (backward fill).
// `order` still breaks ties, so an inherited timestamp reproduces source order exactly
// instead of jumping to the end. If a whole segment has no timestamps at all there is
// nothing to inherit, its entries keep `undefined`, and the old undefined-sorts-last rule
// applies — which for that segment is identical to plain `order`.
function assignPositionalSortTimestamps(segment: HistoryMergeEntry[]): void {
  let carried: number | undefined;
  for (const entry of segment) {
    const own = resolveSortTimestamp(entry.message);
    if (own !== undefined) {
      carried = own;
    }
    entry.sortTimestamp = own ?? carried;
  }
  let upcoming: number | undefined;
  for (let index = segment.length - 1; index >= 0; index -= 1) {
    const entry = segment[index];
    if (!entry) {
      continue;
    }
    if (entry.sortTimestamp !== undefined) {
      upcoming = entry.sortTimestamp;
      continue;
    }
    entry.sortTimestamp = upcoming;
  }
}

function resolveComparableRole(message: unknown): string | undefined {
  return memoised(comparableRoleCache, message, () => {
    if (!message || typeof message !== "object") {
      return undefined;
    }
    return readStringValue((message as { role?: unknown }).role);
  });
}

function resolveImportedExternalId(message: unknown): string | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const meta =
    "__openclaw" in message &&
    (message as { __openclaw?: unknown }).__openclaw &&
    typeof (message as { __openclaw?: unknown }).__openclaw === "object"
      ? ((message as { __openclaw?: Record<string, unknown> }).__openclaw ?? {})
      : undefined;
  return normalizeOptionalString(meta?.externalId);
}

// FORK 2026-05-26 (task-mpkw1a0b-9jsfy): long-text dedup threshold.
// Messages with text shorter than this fall back to the 5-min
// timestamp window (so legit short repeats — "yes", "ok", "done"
// — aren't collapsed). Messages at or above this length are
// considered effectively unique by content, and any same-role text
// match is taken as a re-import regardless of timestamp distance.
// Hit on the duplicate-prompt bug: cli-session jsonl + local
// sessionFile both held the same user prompts, but timestamps
// differed by hours across tinker-bridge respawns, so the 5-min window
// failed for every long historical message and chat.history
// returned the entire conversation twice.
const LONG_TEXT_DEDUP_MIN_LEN = 50;

// FORK 2026-10-05 — an injected prompt that NAMES its child (a subagent's completion announce, whose
// runtime-context envelope carries `session_key:`) pairs with a local row by that child, never by
// text. With the envelope stripped, two different children's bare announces reduce to the same short
// remnant and would pair on the time window alone, hiding one of them.
const envelopeChildCache = new WeakMap<object, string | undefined>();
function resolveEnvelopeChildSessionKey(message: unknown): string | undefined {
  return memoised(envelopeChildCache, message, () => {
    if (!message || typeof message !== "object") {
      return undefined;
    }
    if (readStringValue((message as { role?: unknown }).role) !== "user") {
      return undefined;
    }
    const c = (message as { content?: unknown }).content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .map((b) =>
                b && typeof (b as { text?: unknown }).text === "string"
                  ? (b as { text: string }).text
                  : "",
              )
              .join("\n")
          : "";
    const begin = text.indexOf("<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>");
    if (begin === -1) {
      return undefined;
    }
    const end = text.indexOf("<<<END_OPENCLAW_INTERNAL_CONTEXT>>>", begin);
    const region = text.slice(begin, end === -1 ? undefined : end);
    return /^session_key: (\S+)$/m.exec(region)?.[1];
  });
}
function resolveProvenanceChildSessionKey(message: unknown): string | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const p = (message as { provenance?: unknown }).provenance;
  if (!p || typeof p !== "object") {
    return undefined;
  }
  return normalizeOptionalString((p as { sourceSessionKey?: unknown }).sourceSessionKey);
}

/**
 * FORK 2026-12-03 (a hosted agent's GPT answers were missing from its chat) — the provider ids of
 * the answers a claude-cli transcript can hold: the tinker-bridge (claude-code), the CLI backend
 * (claude-cli) and the id a CLI-run turn keeps under its runtime alias (anthropic). The gateway's
 * own rows (openclaw) stay with them, and so do rows without a provider.
 */
const CLI_TRANSCRIPT_PROVIDERS = new Set(["claude-code", "claude-cli", "anthropic", "openclaw"]);

/**
 * True for an answer of another model (GPT, Grok, Gemini, …). Its turn ran outside claude-cli, so no
 * import is a copy of it, however close in time or equal in text. The coverage filters and the
 * dedup judged by time and text alone: in a chat that used Claude and GPT within five minutes, the
 * GPT answers were on disk and not in chat.history.
 */
export function isOtherModelAnswer(message: unknown): boolean {
  const provider = normalizeOptionalLowercaseString(
    (message as { provider?: unknown } | null)?.provider,
  );
  return provider !== undefined && !CLI_TRANSCRIPT_PROVIDERS.has(provider);
}

function isEquivalentImportedMessage(existing: unknown, imported: unknown): boolean {
  const importedChild = resolveEnvelopeChildSessionKey(imported);
  if (importedChild !== undefined) {
    const importedId = resolveImportedExternalId(imported);
    if (importedId && resolveImportedExternalId(existing) === importedId) {
      return true;
    }
    if (resolveProvenanceChildSessionKey(existing) !== importedChild) {
      return false;
    }
    const a = resolveComparableTimestamp(existing);
    const b = resolveComparableTimestamp(imported);
    return a === undefined || b === undefined || Math.abs(a - b) <= DEDUPE_TIMESTAMP_WINDOW_MS;
  }
  const importedExternalId = resolveImportedExternalId(imported);
  if (importedExternalId && resolveImportedExternalId(existing) === importedExternalId) {
    return true;
  }

  const existingRole = resolveComparableRole(existing);
  const importedRole = resolveComparableRole(imported);
  if (!existingRole || existingRole !== importedRole || isOtherModelAnswer(existing)) {
    return false;
  }

  const existingText = extractComparableText(existing);
  const importedText = extractComparableText(imported);
  if (!existingText || !importedText) {
    return false;
  }
  if (existingText !== importedText) {
    // FORK 2026-06-22: claude-cli records an assistant turn's LEADING text segment
    // (the narration emitted before the turn's first tool call, stop_reason:"tool_use")
    // as a standalone JSONL entry, while the local OpenClaw session coalesces the whole
    // turn into ONE assistant message that BEGINS with that same narration. The imported
    // segment is therefore a strict PREFIX of the local message — never text-equal — so it
    // slips past the equality check and renders as a duplicated, thinking-less echo of the
    // answer (the recurring report of an answer shown twice). Dedup an imported ASSISTANT
    // message whose visible text is a strict prefix of a LONGER existing message. Direction
    // is one-way: we only drop the shorter import (local always carries the full coalesced
    // turn), never the fuller text. Min-length guard avoids collapsing legit short repeats
    // ("ok", "done"); user messages are excluded — "ok" vs "ok do it" are distinct prompts.
    if (
      importedRole === "assistant" &&
      importedText.length >= LONG_TEXT_DEDUP_MIN_LEN &&
      importedText.length < existingText.length &&
      existingText.startsWith(importedText)
    ) {
      return true;
    }
    return false;
  }

  // FORK 2026-05-26: long matched text → unconditional dedup. Short
  // matched text falls through to the original timestamp-window logic
  // below so legit short repeats survive.
  if (existingText.length >= LONG_TEXT_DEDUP_MIN_LEN) {
    return true;
  }

  const existingTimestamp = resolveComparableTimestamp(existing);
  const importedTimestamp = resolveComparableTimestamp(imported);
  if (existingTimestamp === undefined || importedTimestamp === undefined) {
    return true;
  }

  return Math.abs(existingTimestamp - importedTimestamp) <= DEDUPE_TIMESTAMP_WINDOW_MS;
}

/** Sorted ascending: is there a value in [t - w, t + w]? */
export function hasValueWithin(sorted: readonly number[], t: number, w: number): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] ?? 0) < t - w) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < sorted.length && (sorted[lo] ?? 0) <= t + w;
}

/** Sorted ascending: is there a value in (lo, hi)? Empty when hi <= lo. */
export function hasValueStrictlyBetween(
  sorted: readonly number[],
  lo: number,
  hi: number,
): boolean {
  if (hi <= lo) {
    return false;
  }
  let left = 0;
  let right = sorted.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if ((sorted[mid] ?? 0) <= lo) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  return left < sorted.length && (sorted[left] ?? 0) < hi;
}

/**
 * FORK 2026-12-04 (agent:main:tinker:mx96ymob): a 5-minute window is one TURN, not one
 * five-minute clock. A later user prompt starts a new turn, so an import (or a local
 * answer) on the other side of that prompt is not a re-providing of the earlier one.
 * Time alone dropped a 10 kB design study that sat 3 minutes before the next prompt;
 * the later spawn's tool-loop then "covered" it, and both copies vanished from chat.history.
 */
export function coversAssistantSlot(
  sortedUserTs: readonly number[],
  a: number,
  b: number,
  windowMs: number,
): boolean {
  if (Math.abs(a - b) > windowMs) {
    return false;
  }
  return !hasValueStrictlyBetween(sortedUserTs, Math.min(a, b), Math.max(a, b));
}

/** True when some timestamp in `sortedOtherTs` covers `t` in the same turn. */
export function hasCoveringAssistantTimestamp(
  sortedOtherTs: readonly number[],
  sortedUserTs: readonly number[],
  t: number,
  windowMs: number,
): boolean {
  let lo = 0;
  let hi = sortedOtherTs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sortedOtherTs[mid] ?? 0) < t - windowMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  for (let i = lo; i < sortedOtherTs.length; i++) {
    const other = sortedOtherTs[i] ?? 0;
    if (other > t + windowMs) {
      break;
    }
    if (coversAssistantSlot(sortedUserTs, t, other, windowMs)) {
      return true;
    }
  }
  return false;
}

function insertSorted<T extends number | string>(sorted: T[], value: T): void {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  sorted.splice(lo, 0, value);
}

type TimedGroup = { anyUntimed: boolean; times: number[] };

function addToGroup(groups: Map<string, TimedGroup>, key: string, ts: number | undefined): void {
  let group = groups.get(key);
  if (!group) {
    group = { anyUntimed: false, times: [] };
    groups.set(key, group);
  }
  if (ts === undefined) {
    group.anyUntimed = true;
  } else {
    insertSorted(group.times, ts);
  }
}

/** A member within the dedup window of `ts` (an untimed member, or an untimed `ts`, always is). */
function groupHasWithin(group: TimedGroup | undefined, ts: number | undefined): boolean {
  if (!group) {
    return false;
  }
  if (ts === undefined || group.anyUntimed) {
    return group.anyUntimed || group.times.length > 0;
  }
  return hasValueWithin(group.times, ts, DEDUPE_TIMESTAMP_WINDOW_MS);
}

/**
 * FORK 2026-11-28 — `merged.some((existing) => isEquivalentImportedMessage(existing, imported))`
 * answered from indexes instead of a scan. The merge asked that for every import against every row
 * merged so far, quadratic: 5.7 s for 6,256 local rows against a 50 MB claude-cli transcript (on
 * spark; several times that on the Pi). isEquivalentImportedMessage is an OR over a few exact
 * conditions, each of which an index answers exactly:
 *   - an import with an externalId: some row has that externalId;
 *   - an import whose envelope names a child: some row whose provenance names that child, within
 *     the timestamp window (or either side untimed);
 *   - otherwise: some row of the same role (never another model's answer) and the same comparable
 *     text that is long, or within the window (or untimed); or, for an assistant import of 50+
 *     characters, some assistant row whose text is strictly longer and starts with it (assistant
 *     texts bucketed by their first 50 characters, which such a row must share).
 * The same extraction functions (memoised) feed both, so the answer is the scan's.
 */
class EquivalenceIndex {
  /**
   * FORK 2026-11-29: the roles whose comparable text is indexed: those some import has. A text
   * match needs the same role on both sides, so a row of another role can never match by text and
   * its text is never extracted. Its text was extracted, memoised and so held for as long as the
   * row lived: every local tool result's whole output, flattened, about a third of the memo's heap
   * with 17 open tabs. The scan reference compares roles before texts, so it never extracted them.
   */
  constructor(private readonly textRoles: ReadonlySet<string>) {}

  private externalIds = new Set<string>();
  private byChild = new Map<string, TimedGroup>();
  /** role → comparable text → its rows' timestamps (no concatenated keys: texts run to 15 KB). */
  private byRoleText = new Map<string, Map<string, TimedGroup & { long: boolean }>>();
  /** Assistant texts longer than the floor, by their first LONG_TEXT_DEDUP_MIN_LEN characters. */
  private assistantByHead = new Map<string, string[]>();

  add(message: unknown): void {
    const externalId = resolveImportedExternalId(message);
    if (externalId) {
      this.externalIds.add(externalId);
    }
    const ts = resolveComparableTimestamp(message);
    const child = resolveProvenanceChildSessionKey(message);
    if (child !== undefined) {
      addToGroup(this.byChild, child, ts);
    }
    const role = resolveComparableRole(message);
    if (!role || !this.textRoles.has(role) || isOtherModelAnswer(message)) {
      return;
    }
    const text = extractComparableText(message);
    if (!text) {
      return;
    }
    let byText = this.byRoleText.get(role);
    if (!byText) {
      byText = new Map();
      this.byRoleText.set(role, byText);
    }
    let group = byText.get(text);
    if (!group) {
      group = { anyUntimed: false, times: [], long: text.length >= LONG_TEXT_DEDUP_MIN_LEN };
      byText.set(text, group);
    }
    if (ts === undefined) {
      group.anyUntimed = true;
    } else {
      insertSorted(group.times, ts);
    }
    if (role === "assistant" && text.length > LONG_TEXT_DEDUP_MIN_LEN) {
      const head = text.slice(0, LONG_TEXT_DEDUP_MIN_LEN);
      const bucket = this.assistantByHead.get(head);
      if (bucket) {
        bucket.push(text);
      } else {
        this.assistantByHead.set(head, [text]);
      }
    }
  }

  hasEquivalent(imported: unknown): boolean {
    const importedId = resolveImportedExternalId(imported);
    if (importedId && this.externalIds.has(importedId)) {
      return true;
    }
    const importedTs = resolveComparableTimestamp(imported);
    const importedChild = resolveEnvelopeChildSessionKey(imported);
    if (importedChild !== undefined) {
      return groupHasWithin(this.byChild.get(importedChild), importedTs);
    }
    const role = resolveComparableRole(imported);
    const text = extractComparableText(imported);
    if (!role || !text) {
      return false;
    }
    const same = this.byRoleText.get(role)?.get(text);
    if (same && (same.long || groupHasWithin(same, importedTs))) {
      return true;
    }
    if (role !== "assistant" || text.length < LONG_TEXT_DEDUP_MIN_LEN) {
      return false;
    }
    // Strict prefix of a longer assistant text: such a text starts with this text's first
    // LONG_TEXT_DEDUP_MIN_LEN characters, so only that bucket can hold one.
    const bucket = this.assistantByHead.get(text.slice(0, LONG_TEXT_DEDUP_MIN_LEN));
    if (bucket) {
      for (const candidate of bucket) {
        if (candidate.length > text.length && candidate.startsWith(text)) {
          return true;
        }
      }
    }
    return false;
  }
}

/** Rows prewarmMergeMemos has been through: a chat's rows are the same objects from read to read. */
const prewarmedRows = new WeakSet<object>();
/** What a slice of new rows may take before the event loop gets its turn. */
const PREWARM_SLICE_MS = 20;

/**
 * FORK 2026-11-28 — fill the per-message memos the merge reads (comparable text and role) ahead of
 * a merge, in slices that give the event loop back. Extracting the comparable text of 18k rows of
 * 12-15 KB each is the merge's cold cost (~230 ms on spark); after this the merge finds it memoised.
 * Pure: the memos hold what the merge would compute itself.
 *
 * FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): only rows it has not seen, and the loop
 * gets a turn after `sliceMs` of them. It went through every row at every read, 1,000 a turn: a poll
 * of an unchanged chat of 23,700 rows waited for 23 turns of a busy event loop, and a slice of long
 * new rows had no bound in time.
 */
export async function prewarmMergeMemos(
  messages: readonly unknown[],
  opts: {
    sliceMs?: number;
    pause?: () => Promise<void>;
    runSlice?: <T>(fn: () => T) => T;
  } = {},
): Promise<void> {
  const sliceMs = opts.sliceMs ?? PREWARM_SLICE_MS;
  const pause = opts.pause ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const runSlice = opts.runSlice ?? (<T>(fn: () => T): T => fn());
  let next = 0;
  const slice = (): void => {
    const until = performance.now() + sliceMs;
    while (next < messages.length) {
      const message = messages[next];
      next += 1;
      if (!message || typeof message !== "object" || prewarmedRows.has(message)) {
        continue;
      }
      const role = resolveComparableRole(message);
      // FORK 2026-11-29: claude-cli imports are user and assistant rows, so only those roles'
      // texts are ever compared (EquivalenceIndex.textRoles); another role's text would only be
      // held. A merge that does need one extracts it itself.
      if (role === "user" || role === "assistant") {
        extractComparableText(message);
      }
      resolveEnvelopeChildSessionKey(message);
      prewarmedRows.add(message);
      if (performance.now() >= until) {
        return;
      }
    }
  };
  while (next < messages.length) {
    runSlice(slice);
    if (next < messages.length) {
      await pause();
    }
  }
}

/** Test seam: the merge's dedup as it was, one scan per import (the index's reference). */
export let __mergeDedupByScanForTest = false;
export function __setMergeDedupByScanForTest(value: boolean): void {
  __mergeDedupByScanForTest = value;
}

function compareHistoryMessages(a: HistoryMergeEntry, b: HistoryMergeEntry): number {
  const aTimestamp = a.sortTimestamp;
  const bTimestamp = b.sortTimestamp;
  if (aTimestamp !== undefined && bTimestamp !== undefined && aTimestamp !== bTimestamp) {
    return aTimestamp - bTimestamp;
  }
  if (aTimestamp !== undefined && bTimestamp === undefined) {
    return -1;
  }
  if (aTimestamp === undefined && bTimestamp !== undefined) {
    return 1;
  }
  return a.order - b.order;
}

// FORK 2026-06-22: When local messages are present, the JSONL spans the entire
// cc-bridge worker's lifetime — often several compaction cycles and multiple gateway
// restarts. Each restart spawns a fresh cc-bridge instance that re-answers already-
// covered prompts, so the JSONL accumulates hundreds of assistant messages that are
// NOT text-equivalent to local (different spawn → different wording), all of which
// pass the text-dedup check and flood into the merged history.
//
// Two-layer defence:
//   1. Timestamp floor: drop any imported message whose timestamp predates the
//      local session's earliest message by more than IMPORT_PREHISTORY_GRACE_MS.
//      This excludes pre-compaction history that the local session never saw.
//   2. Assistant-slot coverage: if local already has an assistant message within
//      ASSISTANT_SLOT_COVER_MS of an imported assistant message AND no user prompt
//      sits between them, the import is a redundant spawn response — suppress it even
//      when the texts differ. Another model's answer covers nothing (isOtherModelAnswer).
//      FORK 2026-12-04: a later user prompt starts a new turn; time alone is not enough.
//      User-role messages are intentionally left to text-dedup only (we still
//      want to pull in cc-bridge gateway injections like "Continue from where you
//      left off." for context continuity).
const IMPORT_PREHISTORY_GRACE_MS = 15 * 60 * 1000; // 15 min before first local msg
const ASSISTANT_SLOT_COVER_MS = 5 * 60 * 1000; // 5 min around each local assistant

/** The earliest timestamp layer 1 of the merge below measures its prehistory floor from. */
export function resolveEarliestLocalTimestamp(
  localMessages: readonly unknown[],
): number | undefined {
  let earliest: number | undefined;
  for (const msg of localMessages) {
    const ts = resolveComparableTimestamp(msg);
    if (ts !== undefined && (earliest === undefined || ts < earliest)) {
      earliest = ts;
    }
  }
  return earliest;
}

/**
 * FORK 2026-10-05 — the prompts a cursor slice must not serve. chat.history merges a seq slice
 * against the slice's own local rows, so a prompt's claude-cli copy whose local row sat OUTSIDE the
 * slice found no partner and was served: a delta anchored at the prompt, or a prompt sent during a
 * turn that the CLI recorded only when it was delivered. The page drew the prompt twice until a
 * refresh read the whole store (bug-log `cursor-slice-prompt-twin`). The rule is the merge's own
 * pairing, given the local rows the whole-store read pairs against; only imported USER rows are
 * judged, because assistant coverage depends on which local blobs the import merge dropped first.
 */
export function dropImportedPromptsPairedOutsideSlice(params: {
  /** The slice's served rows: its merge, bounded to the window. */
  served: unknown[];
  /** Every local row of the transcript. */
  allLocal: readonly unknown[];
  /** The local rows the slice merged against (the same references). */
  sliceLocal: readonly unknown[];
}): unknown[] {
  let outside: unknown[] | undefined;
  const kept = params.served.filter((row) => {
    if (resolveComparableRole(row) !== "user" || !isImportedRow(row)) {
      return true;
    }
    if (outside === undefined) {
      const inSlice = new Set(params.sliceLocal);
      outside = params.allLocal.filter(
        (local) => !inSlice.has(local) && resolveComparableRole(local) === "user",
      );
    }
    return !outside.some((local) => isEquivalentImportedMessage(local, row));
  });
  return kept.length === params.served.length ? params.served : kept;
}

function isImportedRow(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const meta = (message as { __openclaw?: unknown }).__openclaw;
  return (
    meta !== null &&
    typeof meta === "object" &&
    (meta as { importedFrom?: unknown }).importedFrom != null
  );
}

export function mergeImportedChatHistoryMessages(params: {
  localMessages: unknown[];
  importedMessages: unknown[];
  /**
   * FORK 2026-09-23 (chat.history rehaul, plan task 5) — a local timestamp layer 1 counts as if
   * its row were in `localMessages`. chat.history's seq cursors merge a SLICE of the local store
   * and pass the whole store's earliest timestamp (resolveEarliestLocalTimestamp), so the floor
   * sits where the whole-store merge puts it. Measured from the slice, the floor rises to the
   * slice's first row and drops imports the whole-store window serves: every step of a tool loop
   * longer than the grace, before an afterSeq delta's first row.
   */
  earliestLocalTs?: number;
}): unknown[] {
  if (params.importedMessages.length === 0) {
    return params.localMessages;
  }

  const wholeStoreEarliest =
    typeof params.earliestLocalTs === "number" && Number.isFinite(params.earliestLocalTs)
      ? params.earliestLocalTs
      : undefined;
  let filteredImports = params.importedMessages;
  if (params.localMessages.length > 0 || wholeStoreEarliest !== undefined) {
    // --- layer 1: timestamp floor ---
    const givenEarliest = resolveEarliestLocalTimestamp(params.localMessages);
    const localTsMin = Math.min(
      givenEarliest ?? Number.POSITIVE_INFINITY,
      wholeStoreEarliest ?? Number.POSITIVE_INFINITY,
    );
    const importFloor = Number.isFinite(localTsMin)
      ? localTsMin - IMPORT_PREHISTORY_GRACE_MS
      : -Infinity;

    // --- layer 1 SAFETY VALVE (FORK 2026-08-05) ---
    // The floor may TRIM a transcript's head; it must never DELETE the whole transcript.
    // It fires on "older than the local store's earliest message", which is evidence of
    // already-covered pre-compaction prehistory only when the two spans OVERLAP. When the
    // local store has been rotated or reset (fresh sessionFile, gateway restart, the 4am
    // wipe) its earliest message is NEWER than every imported one, the floor matches all of
    // them, and the session's only surviving record of that period is dropped — the same
    // "config deleted my history" shape as the provider gate this path just lost. If nothing
    // survives the floor then the import is not redundant prehistory, it IS the history.
    const importOverlapsLocalSpan = params.importedMessages.some((imported) => {
      const ts = resolveComparableTimestamp(imported);
      return ts === undefined || ts >= importFloor;
    });

    // --- layer 2: local assistant timestamps for slot-coverage check ---
    //
    // FORK 2026-08-23 (B043 — an answer seen one day was missing from the tab the next):
    // ONLY a local assistant that actually HAS TEXT may cover an imported one. Coverage means
    // "the local store already provides this turn"; a content-empty assistant provides nothing,
    // so letting it match deletes the turn from both sides and renders an empty bubble.
    //
    // This filter and `dropImportCoveredLocalAssistants` are symmetric and run in SEQUENCE on the
    // same data. That one already ignores no-text messages, so an empty placeholder (left behind
    // by a turn that died before emitting text) SURVIVES it — and then, here, covered the import's
    // real answer. Net: filter A deleted the local copy as "the import has it", filter B deleted
    // the imported copy as "the local store has it", and the answer existed in both stores while
    // appearing in neither response. Observed live on session c4786af3, Sat 2026-08-22 22:27, a
    // 9,526-char answer present in BOTH the session JSONL and the cc-bridge transcript and absent
    // from chat.history. The asymmetry was the whole bug; the two filters must agree on what
    // "covers" means.
    const localAssistantTs: number[] = [];
    for (const msg of params.localMessages) {
      if (resolveComparableRole(msg) === "assistant" && !isOtherModelAnswer(msg)) {
        const text = extractComparableText(msg);
        if (text === undefined || text.trim().length === 0) {
          continue;
        }
        const ts = resolveComparableTimestamp(msg);
        if (ts !== undefined) {
          localAssistantTs.push(ts);
        }
      }
    }

    const localAssistantTsSorted = localAssistantTs.toSorted((a, b) => a - b);
    const localUserTsSorted: number[] = [];
    for (const msg of params.localMessages) {
      if (resolveComparableRole(msg) !== "user") {
        continue;
      }
      const userTs = resolveComparableTimestamp(msg);
      if (userTs !== undefined) {
        localUserTsSorted.push(userTs);
      }
    }
    localUserTsSorted.sort((a, b) => a - b);
    filteredImports = params.importedMessages.filter((imported) => {
      const ts = resolveComparableTimestamp(imported);
      // layer 1: prehistory gate (messages without a timestamp always pass; skipped
      // entirely when the floor would swallow the whole import — see the valve above)
      if (importOverlapsLocalSpan && ts !== undefined && ts < importFloor) {
        return false;
      }
      // layer 2: assistant slot coverage (FORK 2026-11-28: a binary search, same answer as the scan;
      // FORK 2026-12-04: a later user prompt starts a new turn)
      if (resolveComparableRole(imported) === "assistant" && ts !== undefined) {
        if (
          hasCoveringAssistantTimestamp(
            localAssistantTsSorted,
            localUserTsSorted,
            ts,
            ASSISTANT_SLOT_COVER_MS,
          )
        ) {
          return false;
        }
      }
      return true;
    });
  }

  const merged: HistoryMergeEntry[] = params.localMessages.map((message, index) => ({
    message,
    order: index,
  }));
  const localCount = merged.length;
  let nextOrder = merged.length;
  if (__mergeDedupByScanForTest) {
    for (const imported of filteredImports) {
      if (merged.some((existing) => isEquivalentImportedMessage(existing.message, imported))) {
        continue;
      }
      merged.push({ message: imported, order: nextOrder });
      nextOrder += 1;
    }
  } else {
    const importRoles = new Set<string>();
    for (const imported of filteredImports) {
      const role = resolveComparableRole(imported);
      if (role) {
        importRoles.add(role);
      }
    }
    const index = new EquivalenceIndex(importRoles);
    for (const entry of merged) {
      index.add(entry.message);
    }
    for (const imported of filteredImports) {
      if (index.hasEquivalent(imported)) {
        continue;
      }
      merged.push({ message: imported, order: nextOrder });
      index.add(imported);
      nextOrder += 1;
    }
  }
  // Resolve the positional fallback PER SOURCE SEGMENT — the local block first, then the
  // appended imports — so an untimestamped import never inherits a local message's clock
  // (and vice versa); each segment's unknown timestamps stay anchored to their own array.
  // `slice` hands back the same entry objects, so assigning in place is visible on `merged`.
  assignPositionalSortTimestamps(merged.slice(0, localCount));
  assignPositionalSortTimestamps(merged.slice(localCount));
  merged.sort(compareHistoryMessages);
  return merged.map((entry) => entry.message);
}
