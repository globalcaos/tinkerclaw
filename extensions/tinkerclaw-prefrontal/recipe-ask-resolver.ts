import { ownerWords } from "openclaw/plugin-sdk/fork-prompt-envelope";
import type { RecipeParamSpec } from "./recipe-author.js";
import { SECRET_MASK, type VarStore } from "./recipe-var-store.js";

// ─── BROCA P1.1 durable ASK resolver (Seam 5 #3 / Wiring-B of the ask-for-missing micro-design) ──
//
// When the P0 precedence merge + the CONTEXT/MEMORY tiers all leave a declared
// param unresolved, BROCA ASKS the operator durably: it emits the ask (the
// caller's job) and then this resolver POLLS the conversation until the answer
// arrives or the deadline passes. It mirrors spawnRecipeRewrite's spawn→wait→
// history seam (recipe-rpcs.ts) — same `chat.history` poll — but as a
// deadline-bounded poll LOOP rather than a single wait, because the human reply is
// asynchronous.
//
// WHICH MESSAGES COUNT (FORK 2026-12-22): only what a person wrote after the ask,
// oldest first and each message once. An answer or a "yes" from before the ask, or a
// "yes" from before the value it would confirm, decides nothing.
//
// SECRETS (PII boundary, the load-bearing invariant): a `secret:true` param is
// NEVER persisted on the first answer. The operator must send an explicit CONFIRM
// turn ('yes' / 'save' / 'confirm' / 'ok') AFTER giving the value before it is
// written to the VarStore; a 'no' takes the value back. Until confirmed the raw
// secret is held only in memory, never persisted, and is ALWAYS returned MASKED
// (SECRET_MASK) in the answer map — so a secret value can never leak through this
// resolver's return value or any log line. A non-secret value is persisted
// immediately (secret=false) and returned verbatim.
//
// BEST-EFFORT: the whole resolver is wrapped in try/catch and returns `null` on
// ANY error (and on a deadline with no parseable reply). It never throws into the
// run; `null` tells the caller "the ask did not resolve" so it can clear-fail.

/** A minimal loopback shape so this module does not couple to the full callGateway type (and tests can fake it trivially). */
export type AskGatewayCall = <T = Record<string, unknown>>(args: {
  method: string;
  params?: unknown;
  timeoutMs?: number;
}) => Promise<T>;

/** One conversation message, as returned by chat.history. */
export interface AskMessage {
  role?: string;
  content?: unknown;
  /** Epoch ms, or an ISO string. */
  timestamp?: number | string;
  /** Whose row it is: `id` names one of the chat itself; `importedFrom` marks a copy from the CLI's own record. */
  __openclaw?: { id?: string; externalId?: string; importedFrom?: string };
}

/** The ASK event the resolver consumes: which vars are still missing + how long to wait. */
export interface AskEvent {
  sessionKey: string;
  kitRef: string;
  missingVars: { name: string; prompt: string }[];
  timeoutMs: number;
}

export interface MakeAskResolverDeps {
  /** The gateway loopback (injected — keeps the runner gateway-decoupled). */
  callGateway: AskGatewayCall;
  /** The private value store; answered vars are persisted here (secrets only after confirm). */
  varStore: VarStore;
  /** Declared param specs (name → spec); `secret:true` drives the confirm gate + masking. */
  declaredParams?: Record<string, RecipeParamSpec>;
  /** Poll cadence in ms (default ~3000, mirroring spawnRecipeRewrite's history cadence). Injectable for tests. */
  pollIntervalMs?: number;
  /** Clock seam (default Date.now). Injectable so tests drive the deadline without real waits. */
  now?: () => number;
  /** Sleep seam (default real setTimeout). Injectable so tests run instantly. */
  sleep?: (ms: number) => Promise<void>;
}

/** The resolver: returns the answered `{name: value}` map (secrets MASKED), or `null` on timeout/error. */
export type AskResolver = (ev: AskEvent) => Promise<Record<string, string> | null>;

/** Words that open an explicit confirm turn for persisting a secret, and words that take the secret back. */
const CONFIRM_WORDS = "yes|y|save|confirm|ok|okay|sure";
const DENY_WORDS = "no|n|cancel";
/** "yes", "Yes. Save it.", "ok, go": but not "ok-123", which can be a value. */
const turnOpenedBy = (words: string) =>
  new RegExp(`^(?:${words})(?=[\\s,;]|[.!]+(?:\\s|$)|$)`, "i");
const CONFIRM_TURN = turnOpenedBy(CONFIRM_WORDS);
const DENY_TURN = turnOpenedBy(DENY_WORDS);
const YES_OR_NO_ALONE = new RegExp(`^(?:${CONFIRM_WORDS}|${DENY_WORDS})[.!]*$`, "i");

const DEFAULT_POLL_INTERVAL_MS = 3_000;

/** How far apart the gateway, too, takes a row and its imported copy for the same message. */
const COPY_WINDOW_MS = 5 * 60_000;

/** A busy chat hands its queued messages over as one row: a title, then each message under a line of its own. */
const QUEUED_TITLE = /^\[Queued? [^\]\n]*\]/;
const QUEUED_ITEM = /\n\n---\nQueued #\d+[^\n]*\n/;

/** Extract plain text from a chat.history message's `content` (string or content-block array). */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (
          block &&
          typeof block === "object" &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          return (block as { text: string }).text;
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join(" ");
  }
  return "";
}

/** Is this an operator/user-authored message (the side that answers the ask)? */
function isOperatorRole(role: unknown): boolean {
  return role === "user" || role === "operator" || role === "human";
}

/** One row of the chat with something a person wrote. */
interface OperatorRow {
  key: string;
  time: number | undefined;
  imported: boolean;
  words: string;
}

/** The rows with a person's own words, in the order of the chat. Tool results and agents' turns have none. */
function operatorRows(messages: AskMessage[]): OperatorRow[] {
  const rows: OperatorRow[] = [];
  for (const message of messages) {
    const words = isOperatorRole(message?.role)
      ? ownerWords(messageText(message.content))
      : undefined;
    if (words === undefined) {
      continue;
    }
    const at =
      typeof message.timestamp === "string" ? Date.parse(message.timestamp) : message.timestamp;
    const time = Number.isFinite(at) ? at : undefined;
    const meta = message.__openclaw;
    const sameBefore = rows.filter((row) => row.time === time && row.words === words).length;
    rows.push({
      key: meta?.id ?? meta?.externalId ?? JSON.stringify([time, sameBefore, words]),
      time,
      imported: meta?.importedFrom !== undefined,
      words,
    });
  }
  return rows;
}

/** Is one of these rows the imported copy of the other? */
function isCopy(a: OperatorRow, b: OperatorRow): boolean {
  const plain = (row: OperatorRow) => row.words.replace(/\s+/g, " ");
  return (
    a.imported !== b.imported &&
    plain(a) === plain(b) &&
    (a.time === undefined || b.time === undefined || Math.abs(a.time - b.time) <= COPY_WINDOW_MS)
  );
}

/** The messages in one row's words: several when they were queued, none when they cannot be told apart. */
function messagesIn(words: string): string[] {
  const [first = "", ...queued] = words.split(QUEUED_ITEM);
  return QUEUED_TITLE.test(first) ? queued.flatMap((text) => ownerWords(text) ?? []) : [words];
}

/**
 * Can a reply without a name in front be this var's value? A "yes" or an "ok" is rather a word about the question, so
 * it is a value only where the declaration knows it, and never a secret's.
 */
function canBeValue(reply: string, spec: RecipeParamSpec | undefined): boolean {
  if (spec?.secret) {
    return !CONFIRM_TURN.test(reply) && !DENY_TURN.test(reply);
  }
  if (!YES_OR_NO_ALONE.test(reply)) {
    return true;
  }
  return spec?.type === "boolean"
    ? /^(?:yes|no)\b/i.test(reply)
    : spec?.type === "enum" && spec.enum?.includes(reply) === true;
}

/**
 * PURE. The `name: value` (or `name = value`) lines of one operator reply, for the vars that were asked for. The case
 * of a name does not matter, because a phone starts a reply with a capital. Any other line is left out.
 */
export function parseNamedValues(text: string, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([^:=]+?)\s*[:=]\s*(.+?)\s*$/);
    if (!m) {
      continue;
    }
    const [, written, value] = m;
    const name =
      names.find((n) => n === written) ??
      names.find((n) => n.toLowerCase() === written.toLowerCase());
    if (name !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Build the durable-ASK resolver. The returned async fn polls `chat.history` every
 * `pollIntervalMs` until the deadline (`now() + ev.timeoutMs`), takes the operator's
 * new messages oldest first as the answer to the ask, persists each answered var to the
 * VarStore (secrets only after an explicit confirm turn), and returns the answer
 * map with secrets MASKED. Returns `null` on deadline-with-no-reply or any error.
 *
 * A reply answers with `name: value` lines, or, when only one var is still open, with
 * the bare value.
 */
export function makeAskResolver(deps: MakeAskResolverDeps): AskResolver {
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return async function resolveAsk(ev: AskEvent): Promise<Record<string, string> | null> {
    try {
      const names = (ev.missingVars ?? []).map((v) => v.name);
      if (names.length === 0) {
        return null;
      }

      const askedAt = now();
      const deadline = askedAt + ev.timeoutMs;
      const specOf = (name: string) => deps.declaredParams?.[name];
      const isSecret = (name: string): boolean => specOf(name)?.secret === true;
      const values: Record<string, string> = {}; // raw; a secret leaves here only for the store
      const unconfirmed = new Set<string>(); // secrets given but NEVER persisted yet

      const take = (name: string, reply: string): void => {
        const value = specOf(name)?.type === "boolean" ? reply.replace(/[.!]+$/, "") : reply;
        if (values[name] === value) {
          return; // said again: a confirmed secret stays confirmed
        }
        values[name] = value;
        if (isSecret(name)) {
          unconfirmed.add(name);
        } else {
          deps.varStore.set(ev.kitRef, name, value, false);
        }
      };
      const read = (reply: string): void => {
        const named = Object.entries(parseNamedValues(reply, names));
        if (named.length > 0) {
          named.forEach(([name, value]) => take(name, value));
        } else if (unconfirmed.size > 0 && CONFIRM_TURN.test(reply)) {
          unconfirmed.forEach((name) => deps.varStore.set(ev.kitRef, name, values[name], true));
          unconfirmed.clear();
        } else if (unconfirmed.size > 0 && DENY_TURN.test(reply)) {
          unconfirmed.forEach((name) => delete values[name]);
          unconfirmed.clear();
        } else {
          // The bare value of the one var it can be for: the last open one, else the secret to confirm, given anew.
          const open = names.filter((name) => values[name] === undefined);
          const [name, ...others] = open.length > 0 ? open : [...unconfirmed];
          if (name !== undefined && others.length === 0 && canBeValue(reply, specOf(name))) {
            take(name, reply);
          }
        }
      };

      const seen = new Set<string>();
      const counted: OperatorRow[] = [];
      let first = true;
      let firstRead = true;
      // Poll until every missing var is resolved or the deadline passes.
      while (now() < deadline) {
        if (!first) {
          await sleep(pollIntervalMs);
        }
        first = false;

        let rows: OperatorRow[];
        try {
          const hist = await deps.callGateway<{ messages?: AskMessage[] }>({
            method: "chat.history",
            params: { sessionKey: ev.sessionKey, limit: 30 },
            timeoutMs: 10_000,
          });
          rows = operatorRows(Array.isArray(hist?.messages) ? hist.messages : []);
        } catch {
          continue; // a transient history error → keep polling within the deadline
        }

        for (const row of rows) {
          if (seen.has(row.key)) {
            continue;
          }
          seen.add(row.key);
          // A row without a time is old when the first successful read already has it.
          const old = row.time === undefined ? firstRead : row.time < askedAt;
          const originals = row.imported ? [...rows, ...counted] : counted;
          if (!old && !originals.some((other) => isCopy(row, other))) {
            counted.push(row);
            messagesIn(row.words).forEach(read);
          }
        }
        firstRead = false;

        // Done when every missing var has its value and no secret waits for its confirm turn.
        if (unconfirmed.size === 0 && names.every((name) => values[name] !== undefined)) {
          break;
        }
      }

      // If we parsed at least one var (incl. a masked secret), return what we have; a
      // fully-empty result means "no reply" → null.
      const answered: Record<string, string> = {};
      for (const [name, value] of Object.entries(values)) {
        answered[name] = isSecret(name) ? SECRET_MASK : value; // never return the raw secret
      }
      return Object.keys(answered).length > 0 ? answered : null;
    } catch {
      return null; // best-effort — never throws into the run
    }
  };
}
