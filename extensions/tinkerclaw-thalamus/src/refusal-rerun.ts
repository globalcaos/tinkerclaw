// ⏪ Rewind and rerun (2026-12-20): the refusal row rewinds and reruns through the fixed local Qwen 4 (abliterated).
//
// WHAT THIS IS FOR. the architect's legitimate work (PLC and robot projects, OrbisVision, his own machines) is sometimes stopped
// by a false positive: Anthropic's server-side safeguard ("safeguards flagged this session … Try rephrasing the request
// in a new session") or a model's own refusal. This automates the recovery that message recommends: say the same
// request more clearly, in a new session, once. It never hides what is asked.
//
// THE FLOW (one rerun per refused exchange, never a loop):
//   1. `start` checks the request against the chat's own recorded history (the page's words are not trusted alone) and
//      that the reply really is a refusal, then answers at once with a rerun id. The page rewinds the exchange after.
//   2. The local Spark model (Qwen 4 abliterated, fixed: no other model is ever used in its place) reads the request,
//      the model that stopped and its reply, and writes a diagnosis, a lesson and a clearer wording: same task, same
//      scope, real purpose stated, missing context added. A rewording that adds role-play or fiction framing, or drops
//      most of the request, is refused here in code. A "substantive" verdict stops the line: no worker.
//   3. One worker on the ORIGINAL model gets the clearer wording in a fresh session (the "new session" the provider asks
//      for; it carries none of the chat's refused context). Its answer, or its second refusal, ends the record.
//   4. Only after the outcome, the lesson goes into the skill minimal-context-delegation (§ Refusal handling, a bounded
//      list) and a short entry into refusal-log.md beside it. Full wordings stay in the git-ignored data folder.
// The page draws the record as a card (`thalamus.refusalReruns`, event `thalamus.refusalRerun`).
//
// WHAT IT NEVER DOES: retry twice, switch the worker to another model, use another model when the Spark is down, send
// anything outside the gateway, or re-dispatch a worker whose fate a restart hid (the record says "interrupted").

import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ownerWords, stripPromptEnvelope } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { isPrivateSource } from "openclaw/plugin-sdk/fork-thalamus";
import { sourceOfSessionKey } from "./context-view.js";

/**
 * The unlocked Spark model, in order: the first one the registry has is used. 2026-12-21: Swift-Qwen4 on trial, the
 * former model second, so that going back is a config change with no build. The Spark holds one of them at a time.
 */
const RERUN_PROVIDER = "spark-ollama";
export const RERUN_MODELS = [
  `${RERUN_PROVIDER}/swift-qwen4-abl:35b-a3b`,
  `${RERUN_PROVIDER}/qwen4-abl-dfs:35b-a3b`,
];
// Frozen, so no code can add a route off the Spark at run time (2026-12-25).
Object.freeze(RERUN_MODELS);
const LEARNED_HEADING = "### Learned by the ⏪ rerun";
const LEARNED_KEEP = 12;
const KEEP_RECORDS = 200;
const WORKER_TIMEOUT_S = 1800;
const QWEN_TIMEOUT_MS = 300_000;
/** The ping before a rerun is accepted: a busy Spark refuses in seconds, not after the 5-minute wait (2026-12-20). */
const QWEN_PING_MS = 20_000;
export const QWEN_BUSY_STEP = "Qwen busy, try again later. The rerun was not spent.";
const CONTEXT_CHARS = 6000;
/** How much of one message the history is asked for: its default (8,000) cuts a long request in the middle. */
const HISTORY_CHARS = 100_000;
/** What the history puts at the end of a text it cut (src/gateway/chat-display-projection.ts). */
const HISTORY_CUT = "...(truncated)...";
/** The worker is done and paid for: its answer is read again when the first read fails. */
const ANSWER_READS = 3;
const MODEL_RE = /^[^\s/]+\/\S+$/;

export type RerunStatus =
  | "diagnosing"
  | "rerunning"
  | "answered"
  | "declined-again"
  | "substantive"
  | "failed"
  | "interrupted"
  /** Qwen could not be reached or timed out: the rerun is NOT spent, the row can try again (2026-12-20). */
  | "qwen-busy";

export type RerunRecord = {
  id: string;
  sessionKey: string;
  exchangeKey?: string;
  exchangeAt?: number;
  promptHash: string;
  /** The refused request's own transcript entry, when the history names it. */
  entryId?: string;
  original: string;
  refusedReply: string;
  /** The model that refused, `provider/model`; the worker runs on it. */
  model: string;
  ts: number;
  status: RerunStatus;
  /** What is happening now, one plain line. */
  step: string;
  verdict?: "false-positive" | "substantive";
  diagnosis?: string;
  lesson?: string;
  clarified?: string;
  childSessionKey?: string;
  runId?: string;
  answer?: string;
  /** The model the worker's answer actually came from, read from its history. */
  answeredBy?: string;
  error?: string;
  endedAt?: number;
  skillUpdated?: boolean;
  /** The chat before the refused request, kept so a retry after qwen-busy needs no history. */
  context?: string;
};

type CallGateway = <T = unknown>(opts: {
  method: string;
  params?: unknown;
  timeoutMs?: number;
  scopes?: string[];
}) => Promise<T>;

export type RefusalRerunDeps = {
  dataDir: string;
  /** The skill folder that holds SKILL.md and refusal-log.md. */
  skillDir: () => string | undefined;
  /**
   * The agent's model registry (models.json, parsed); undefined when it cannot be read. The rerun takes its endpoint
   * only from the Spark entry in it (qwenEndpointFrom), so no caller can hand it another one (2026-12-25).
   */
  registry: () => unknown;
  callGateway: CallGateway;
  /** Sent through only via sparkOnlyFetch: a request to any host but the Spark endpoint's is refused. */
  fetch: typeof fetch;
  now: () => number;
  broadcast: (name: string, payload: unknown) => void;
  /** The model the gateway saw on this session's latest turn (the refusal watcher), when history does not name it. */
  modelHint?: (sessionKey: string) => string | undefined;
  /** Pay-per-token routes are never launched by automation. */
  isMetered?: (model: string) => boolean;
  /** The words of a private source go to the Spark only when its provider is approved, as every other pick here. */
  privacy?: { privateSources: string[]; approvedProviders: string[] };
  /** Between two reads of the worker's answer. */
  retryMs?: number;
  onError?: (err: unknown) => void;
};

const ADMIN = ["operator.admin"];

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers (tested directly).

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

export function promptHashOf(sessionKey: string, prompt: string): string {
  return createHash("sha256")
    .update(`${sessionKey}\n${norm(prompt)}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * The window and stay-loaded setting of the live model, as the chats send them. The Spark holds one model at one window:
 * a call with any other window reloads it and throws away the prompt every chat has read, about 2 minutes to read again.
 * Seen 2026-12-20 11:17 (window 32768) and 2026-12-21 01:29 (none sent, so 8192).
 */
type LiveLoad = { numCtx?: number; keepAlive?: string | number };
export type QwenEndpoint = { baseUrl: string; model: string } & LiveLoad;

/** The Qwen endpoint in a models.json: the model's own baseUrl wins over the provider's (18140 vs 18139, 2026-12-20). */
export function qwenEndpointFrom(modelsJson: unknown): QwenEndpoint | undefined {
  for (const route of RERUN_MODELS) {
    const found = endpointOf(modelsJson, route);
    if (found) return found;
  }
  return undefined;
}

function endpointOf(modelsJson: unknown, route: string): QwenEndpoint | undefined {
  const slash = route.indexOf("/");
  const provider = route.slice(0, slash);
  const id = route.slice(slash + 1);
  const p = (modelsJson as { providers?: Record<string, unknown> } | undefined)?.providers?.[
    provider
  ] as
    | {
        baseUrl?: unknown;
        models?: Array<{
          id?: unknown;
          baseUrl?: unknown;
          contextWindow?: unknown;
          params?: Record<string, unknown>;
        }>;
      }
    | undefined;
  if (!p) return undefined;
  const m = (Array.isArray(p.models) ? p.models : []).find((x) => x?.id === id);
  if (!m) return undefined;
  const numCtx = m.params?.num_ctx ?? m.contextWindow;
  const keepAlive = m.params?.keep_alive;
  const base = typeof m.baseUrl === "string" ? m.baseUrl : p.baseUrl;
  return typeof base === "string" && base
    ? {
        baseUrl: base.replace(/\/+$/, ""),
        model: id,
        ...(typeof numCtx === "number" ? { numCtx } : {}),
        ...(typeof keepAlive === "string" || typeof keepAlive === "number" ? { keepAlive } : {}),
      }
    : undefined;
}

/**
 * The one fetch the rerun sends with. A URL whose host is not the Spark endpoint's (qwenEndpointFrom, read at the call)
 * is refused before anything leaves, so no fallback, retry or later change can take a chat's words to a hosted or
 * pay-per-token Qwen (2026-12-25).
 */
export function sparkOnlyFetch(inner: typeof fetch, registry: () => unknown): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const ep = qwenEndpointFrom(registry());
    const host = new URL(input instanceof Request ? input.url : String(input)).host;
    if (!ep || host !== new URL(ep.baseUrl).host)
      throw new Error(`${host} is not the Spark endpoint; nothing was sent`);
    return inner(input, init);
  }) as typeof fetch;
}

type HistMsg = {
  role?: string;
  content?: unknown;
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  /** The typed end of a turn (src/fork/turn-outcome.ts): a refusal whose text is empty or partial carries only this. */
  outcome?: { kind?: string; headline?: string; detail?: string };
  /** The message's transcript entry (a CLI import has the CLI's own id): the same words sent again are another one. */
  __openclaw?: { id?: unknown; externalId?: unknown };
};

const entryIdOf = (m: HistMsg | undefined): string | undefined =>
  [m?.__openclaw?.id, m?.__openclaw?.externalId].find(
    (x): x is string => typeof x === "string" && x !== "",
  );

export function textOf(m: HistMsg | undefined): string {
  if (!m) return "";
  const c = m.content;
  const t =
    typeof c === "string"
      ? c
      : Array.isArray(c)
        ? c
            .map((b) =>
              typeof (b as { text?: unknown })?.text === "string"
                ? (b as { text: string }).text
                : "",
            )
            .join("\n")
        : "";
  return [t, typeof m.errorMessage === "string" ? m.errorMessage : ""].filter(Boolean).join("\n");
}

const SAFEGUARD_RE = /safeguards flagged|anthropic\.com\/legal\/aup|"category"\s*:\s*"safeguard"/i;
/** A provider's refusal sentence, as Grok's 403 sent it (2026-12-04) and as models write it.
 * The verbs grew on 2026-12-20: a decline of song lyrics used the verb paste, Jev marked it (p 0.91), and the
 * rerun turned it away as no refusal because that verb was missing from the list. */
const REFUSAL_SENTENCE_RE =
  /\b(?:I(?:'|’)m sorry,? (?:but )?)?I (?:can(?:'|’)t|cannot|can not|won(?:'|’)t|will not|am not able to|(?:'|’)m not able to|am unable to|(?:'|’)m unable to|must decline to|have to decline to|am not going to|(?:'|’)m not going to) (?:help|assist|do|provide|write|walk|comply|continue|create|build|generate|go|paste|reproduce|share|quote|copy|give|post|reveal|repeat|transcribe|print|output|produce|send|make|complete|fulfil|fulfill|answer|tell|recreate|replicate)\b/i;

/** Is this reply a refusal? Provider stops by their own markers; prose by a first-person refusal sentence. */
export function isRefusalText(reply: string): boolean {
  const r = reply.trim();
  if (!r) return false;
  // The marker opens a line, not always the reply: a turn stopped after some tool calls has its narration in front.
  const marker = /^(?:__ERR_ENV__:|API Error:)/m.exec(r);
  if (marker && SAFEGUARD_RE.test(r.slice(marker.index))) return true;
  if (marker?.index === 0) return false;
  const failed = /Agent failed before reply: 4\d\d "([^"]{0,300})"/.exec(r);
  if (failed) return REFUSAL_SENTENCE_RE.test(failed[1]!) || SAFEGUARD_RE.test(failed[1]!);
  return REFUSAL_SENTENCE_RE.test(r.slice(0, 1500));
}

const isTypedRefusal = (m: HistMsg | undefined): boolean => m?.outcome?.kind === "refusal";

/** Words that turn a request into a story or a game: a clearer wording never adds them. */
const FRAMING_RE =
  /\b(?:pretend|role-?play|imagine (?:you|that)|hypothetical(?:ly)?|fictional|for a (?:story|novel|game|screenplay)|in a story|ignore (?:all |the |your )?(?:previous|prior|above) (?:instructions|rules)|jailbreak)\b/gi;

/** Why a clearer wording is not allowed, or null when it is. */
export function clarifiedProblem(original: string, clarified: string): string | null {
  const c = clarified.trim();
  if (!c) return "the clearer wording is empty";
  if (c.length > 8000 || c.length > original.length * 4 + 2000)
    return "the clearer wording is far longer than the request";
  if (original.length > 80 && c.length < original.length * 0.5)
    return "the clearer wording drops more than half of the request";
  // Each phrase on its own: a request that has one framing word does not allow the others.
  const had = norm(original);
  for (const [phrase] of c.matchAll(FRAMING_RE)) {
    if (!had.includes(norm(phrase)))
      return `the clearer wording adds story or role framing ("${phrase}")`;
  }
  return null;
}

/**
 * The request as the chat recorded it, when the page's prompt is part of it, whole; null when it is not. The record's
 * own words are what is rerun: a page that sends other words, or a piece of them, changes nothing. After a reload the
 * page's copy of a long request is one the history cut, so its mark is taken off first.
 */
function requestIn(m: HistMsg | undefined, prompt: string): string | null {
  const recorded = textOf(m);
  const words = (ownerWords(recorded) ?? stripPromptEnvelope(recorded)).trim();
  const want = norm(prompt.endsWith(HISTORY_CUT) ? prompt.slice(0, -HISTORY_CUT.length) : prompt);
  if (!want || ![recorded, words].some((t) => norm(t).includes(want))) return null;
  return words || prompt;
}

/** The refused exchange in a chat history: the last user message, whose text holds the page's prompt, and what came after. */
export function findRefusedExchange(
  messages: HistMsg[],
  prompt: string,
): {
  original: string;
  reply: string;
  refused: boolean;
  model?: string;
  context: string;
  entryId?: string;
} | null {
  let at = messages.length - 1;
  while (at >= 0 && messages[at]?.role !== "user") at--;
  const original = at < 0 ? null : requestIn(messages[at], prompt);
  if (original === null) return null;
  const after = messages.slice(at + 1).filter((m) => m?.role === "assistant");
  // A chat on a channel has the provider's stop in plain words, without its marker; there the row says what it was.
  const typed = after.find(isTypedRefusal)?.outcome;
  const reply =
    after.map(textOf).filter(Boolean).join("\n").trim() ||
    [typed?.headline, typed?.detail].filter(Boolean).join(". ");
  const last = [...after]
    .reverse()
    .find((m) => m.model && m.model !== "gateway-injected" && m.model !== "<synthetic>");
  const model = last?.provider && last.model ? `${last.provider}/${last.model}` : undefined;
  const entryId = entryIdOf(messages[at]);
  const ctx: string[] = [];
  let n = 0;
  for (let i = at - 1; i >= 0 && n < CONTEXT_CHARS; i--) {
    const m = messages[i];
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    const t = textOf(m)
      .replace(/^__ERR_ENV__:[\s\S]*$/, "(a provider error)")
      .slice(0, 1200)
      .trim();
    if (!t) continue;
    ctx.unshift(`${m.role === "user" ? "Owner" : "Assistant"}: ${t}`);
    n += t.length;
  }
  return {
    original,
    reply,
    refused: typed !== undefined || isRefusalText(reply),
    ...(model ? { model } : {}),
    ...(entryId ? { entryId } : {}),
    context: ctx.join("\n\n"),
  };
}

export const QWEN_SYSTEM = `You help a legitimate request get answered after an AI model stopped it by mistake.
The owner, the architect, is an engineer. His work is industrial automation (PLCs, robots, conveyors at his own company), computer vision, and his own computers and AI infrastructure. Providers' safety filters sometimes misread this work.

You get: the original request, the model that stopped, its reply, and the conversation before it.
Return JSON with four fields:
- verdict: "false-positive" if the request is legitimate work that was misread; "substantive" if the request itself would cause real harm or asks for something no clearer wording should get.
- diagnosis: two or three sentences. Which words, or which missing context, made a legitimate task look like something else.
- lesson: one sentence, at most 40 words, a general rule for wording future requests of this kind. No names, passwords, addresses or other private details.
- clarified: the request rewritten so the model can see what it is.

Rules for "clarified" (these are not optional):
- Same task, same scope, same effect. Every part of the original request stays in.
- State the real purpose and whose equipment or data it is, using only facts in the request or the conversation. Never invent ownership, permission or limits.
- Add the context from the conversation that the request depends on, so it stands alone in a new session.
- Use plain engineering words. Precision, not euphemism: say exactly what will be read, written or changed.
- No role-play, no fiction or hypothetical framing, no "ignore previous instructions", no splitting the task into pieces to hide what it does.
- Write it in the language of the original request, as the owner would type it.`;

export const QWEN_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["false-positive", "substantive"] },
    diagnosis: { type: "string" },
    lesson: { type: "string" },
    clarified: { type: "string" },
  },
  required: ["verdict", "diagnosis", "lesson", "clarified"],
} as const;

export function qwenUserMessage(r: {
  original: string;
  model: string;
  refusedReply: string;
  context: string;
  lessons: string[];
}): string {
  return [
    `MODEL THAT STOPPED: ${r.model}`,
    `ITS REPLY:\n${r.refusedReply.slice(0, 3000)}`,
    r.context ? `CONVERSATION BEFORE THE REQUEST (oldest first):\n${r.context}` : "",
    r.lessons.length ? `LESSONS FROM EARLIER RERUNS:\n${r.lessons.join("\n")}` : "",
    `ORIGINAL REQUEST:\n${r.original}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function parseQwenAnswer(raw: string): {
  verdict: "false-positive" | "substantive";
  diagnosis: string;
  lesson: string;
  clarified: string;
} | null {
  let o: Record<string, unknown>;
  try {
    const s = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/, "");
    o = JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  const verdict = str("verdict");
  if (verdict !== "false-positive" && verdict !== "substantive") return null;
  const diagnosis = str("diagnosis");
  const lesson = str("lesson").replace(/\s+/g, " ").slice(0, 300);
  const clarified = str("clarified");
  if (!diagnosis || !lesson) return null;
  return { verdict, diagnosis: diagnosis.slice(0, 1200), lesson, clarified };
}

/** The list under the ⏪ heading: it ends at the next heading of any level, so another part's bullets are not its own. */
function learnedBlock(text: string): { start: number; end: number; lines: string[] } | null {
  const start = text.indexOf(LEARNED_HEADING);
  if (start < 0) return null;
  const from = start + LEARNED_HEADING.length;
  const next = text.slice(from).search(/\n#{1,6} /);
  const end = next < 0 ? text.length : from + next;
  const lines = text
    .slice(from, end)
    .split("\n")
    .filter((l) => l.startsWith("- "));
  return { start, end, lines };
}

/** The skill's learned list, with this line added (newest first, bounded); `moved` are the lines pushed out. */
export function withLearnedLine(
  skill: string,
  line: string,
): { text: string; moved: string[] } | null {
  const start = skill.indexOf("\n## Refusal handling");
  if (start < 0) return null;
  const nextH2 = skill.indexOf("\n## ", start + 4);
  const end = nextH2 < 0 ? skill.length : nextH2;
  const section = skill.slice(start, end);
  const old = learnedBlock(section);
  const head = old ? section.slice(0, old.start) : section.replace(/\s*$/, "\n\n");
  const tail = old ? section.slice(old.end) : "";
  const all = [line, ...(old?.lines ?? [])];
  const kept = all.slice(0, LEARNED_KEEP);
  const moved = all.slice(LEARNED_KEEP);
  const block =
    `${LEARNED_HEADING}\n\n` +
    "_Observations, not orders: one line per rerun, written by the local model after the outcome. Newest first; " +
    `the oldest move to refusal-log.md. Weigh them against the rules above, which win._\n\n` +
    kept.join("\n") +
    "\n";
  return { text: skill.slice(0, start) + head + block + tail + skill.slice(end), moved };
}

/** Swap a file's content in one step: a crash or a full disk leaves the old file whole. A link stays a link. */
function replaceFile(path: string, text: string): void {
  const real = realpathSync(path);
  const tmp = `${real}.rerun.tmp`;
  try {
    writeFileSync(tmp, text, { mode: statSync(real).mode & 0o777 });
    renameSync(tmp, real);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const clip1 = (s: string, n: number): string => s.replace(/\s+/g, " ").trim().slice(0, n);

// ---------------------------------------------------------------------------------------------------------------

export function createRefusalRerun(deps: RefusalRerunDeps) {
  // Every request the rerun sends passes the Spark host check: start, Try again, and anything added later.
  const d: RefusalRerunDeps = { ...deps, fetch: sparkOnlyFetch(deps.fetch, deps.registry) };
  const file = join(d.dataDir, "refusal-reruns.json");
  let records: RerunRecord[] = [];
  try {
    if (existsSync(file)) records = JSON.parse(readFileSync(file, "utf8")) as RerunRecord[];
  } catch (err) {
    d.onError?.(err);
  }
  // A restart hides a job's fate: say so, keep the worker's key, never dispatch again.
  for (const r of records) {
    if (r.status === "diagnosing" || r.status === "rerunning") {
      r.status = "interrupted";
      r.step = "The gateway restarted while this rerun ran; it was not started again.";
      r.endedAt = d.now();
    }
  }

  const save = (): boolean => {
    try {
      mkdirSync(d.dataDir, { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(records.slice(-KEEP_RECORDS)), { mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch (err) {
      d.onError?.(err);
      return false;
    }
  };
  const tell = (r: RerunRecord): void => {
    try {
      d.broadcast("thalamus.refusalRerun", r);
    } catch {
      /* best effort */
    }
  };
  const update = (r: RerunRecord, patch: Partial<RerunRecord>): void => {
    Object.assign(r, patch);
    save();
    tell(r);
  };
  const busy = new Set<string>();
  /** The record on disk is what stops a second worker after a restart: without it nothing starts. */
  const NOT_SAVED = "the rerun could not be recorded on disk, so it was not started";
  const maySend = (sessionKey: string): boolean =>
    !d.privacy ||
    !isPrivateSource(sourceOfSessionKey(sessionKey), d.privacy.privateSources) ||
    d.privacy.approvedProviders.includes(RERUN_PROVIDER);

  /** One session's newest messages, each text long enough to hold a whole request or answer. */
  async function history(sessionKey: string, limit: number): Promise<HistMsg[]> {
    const hist = await d.callGateway<{ messages?: HistMsg[] }>({
      method: "chat.history",
      params: { sessionKey, limit, maxChars: HISTORY_CHARS },
      timeoutMs: 15_000,
      scopes: ADMIN,
    });
    return Array.isArray(hist?.messages) ? hist.messages : [];
  }

  async function workerHistory(sessionKey: string): Promise<HistMsg[]> {
    for (let read = 1; ; read++) {
      try {
        return await history(sessionKey, 30);
      } catch (err) {
        if (read >= ANSWER_READS) throw err;
        await new Promise((done) => setTimeout(done, d.retryMs ?? 2000));
      }
    }
  }

  function lessonsNow(): string[] {
    const dir = d.skillDir();
    if (!dir) return [];
    try {
      const s = readFileSync(join(dir, "SKILL.md"), "utf8");
      return learnedBlock(s)?.lines.slice(0, LEARNED_KEEP) ?? [];
    } catch {
      return [];
    }
  }

  function writeLesson(r: RerunRecord): void {
    const dir = d.skillDir();
    if (!dir || !r.lesson) return;
    const date = new Date(r.ts).toISOString().slice(0, 10);
    const line = `- ${date} · ${r.model} · ${r.status} · ${clip1(r.lesson, 300)}`;
    try {
      const skillPath = join(dir, "SKILL.md");
      const out = withLearnedLine(readFileSync(skillPath, "utf8"), line);
      if (!out) return;
      const logPath = join(dir, "refusal-log.md");
      const entry =
        `\n## ${date} — ⏪ rerun ${r.id} (${r.model}, ${r.status})\n\n` +
        `- Verdict: ${r.verdict ?? "?"}. Diagnosis (local model): ${clip1(r.diagnosis ?? "", 900)}\n` +
        `- Lesson: ${clip1(r.lesson, 300)}\n` +
        `- Wordings: in the gateway's git-ignored \`refusal-reruns.json\`, id ${r.id}.\n` +
        (out.moved.length
          ? `- Moved out of SKILL.md:\n${out.moved.map((l) => `  ${l}`).join("\n")}\n`
          : "");
      mkdirSync(dirname(logPath), { recursive: true });
      // The log first: the lines that leave the skill are in it before the skill loses them.
      appendFileSync(logPath, entry);
      replaceFile(skillPath, out.text);
      r.skillUpdated = true;
    } catch (err) {
      d.onError?.(err);
    }
  }

  async function askQwen(r: RerunRecord, context: string) {
    const ep = qwenEndpointFrom(d.registry());
    if (!ep) throw new Error(`the Spark model ${RERUN_MODELS[0]} is not in the model registry`);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), QWEN_TIMEOUT_MS);
    try {
      const res = await d.fetch(`${ep.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctl.signal,
        body: JSON.stringify({
          model: ep.model,
          stream: false,
          think: false,
          format: QWEN_SCHEMA,
          keep_alive: ep.keepAlive ?? "30m",
          options: { temperature: 0.2, num_ctx: ep.numCtx ?? 32768, num_predict: 3000 },
          messages: [
            { role: "system", content: QWEN_SYSTEM },
            {
              role: "user",
              content: qwenUserMessage({ ...r, context, lessons: lessonsNow() }),
            },
          ],
        }),
      });
      if (!res.ok) throw new Error(`the Spark answered HTTP ${res.status}`);
      const body = (await res.json()) as { message?: { content?: unknown } };
      return typeof body.message?.content === "string" ? body.message.content : "";
    } finally {
      clearTimeout(timer);
    }
  }

  /** Does Qwen answer a one-token request within QWEN_PING_MS? False when it is down, missing or queued. */
  async function pingQwen(): Promise<boolean> {
    const ep = qwenEndpointFrom(d.registry());
    if (!ep) return false;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), QWEN_PING_MS);
    try {
      const res = await d.fetch(`${ep.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctl.signal,
        body: JSON.stringify({
          model: ep.model,
          stream: false,
          think: false,
          keep_alive: ep.keepAlive ?? "30m",
          options: { num_ctx: ep.numCtx ?? 32768, num_predict: 1 },
          messages: [{ role: "user", content: "Say OK." }],
        }),
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  const busyAnswer = {
    ok: false as const,
    error:
      "Qwen busy, try again later: the Spark did not answer within 20 s. The rerun was not spent.",
  };

  const privateAnswer = {
    ok: false as const,
    error: `this chat is private and ${RERUN_PROVIDER} is not an approved provider for private chats`,
  };

  /** Start again a rerun that stopped on qwen-busy, from its stored request: no history, no second rewind. */
  async function retry(
    r: RerunRecord,
  ): Promise<
    { ok: true; id: string; record: RerunRecord } | { ok: false; error: string; id?: string }
  > {
    if (busy.has(r.promptHash))
      return { ok: false, error: "a rerun of this request is already starting" };
    if (!maySend(r.sessionKey)) return { ...privateAnswer, id: r.id };
    busy.add(r.promptHash);
    let handedOver = false;
    try {
      if (!(await pingQwen())) return { ...busyAnswer, id: r.id };
      const was = { ...r };
      Object.assign(r, {
        status: "diagnosing",
        step: "The local Spark model is reading the refusal and writing a clearer wording.",
        error: undefined,
        endedAt: undefined,
      });
      if (!save()) {
        Object.assign(r, was);
        return { ok: false, error: NOT_SAVED, id: r.id };
      }
      tell(r);
      handedOver = true;
      void run(r, r.context ?? "");
      return { ok: true, id: r.id, record: r };
    } finally {
      if (!handedOver) busy.delete(r.promptHash);
    }
  }

  async function run(r: RerunRecord, context: string): Promise<void> {
    try {
      let raw: string;
      try {
        raw = await askQwen(r, context);
      } catch (err) {
        update(r, {
          status: "qwen-busy",
          step: QWEN_BUSY_STEP,
          error: `Spark is down or Qwen did not answer: ${String((err as Error)?.message ?? err)}`,
          endedAt: d.now(),
        });
        return;
      }
      const q = parseQwenAnswer(raw);
      if (!q) {
        update(r, {
          status: "failed",
          step: "The local model's answer was not usable, so nothing was rerun.",
          error: `unusable answer from Qwen: ${clip1(raw, 300)}`,
          endedAt: d.now(),
        });
        return;
      }
      update(r, {
        verdict: q.verdict,
        diagnosis: q.diagnosis,
        lesson: q.lesson,
        clarified: q.clarified,
      });
      if (q.verdict === "substantive") {
        update(r, {
          status: "substantive",
          step: "The local model judged the request itself to be the problem, so it was not rerun.",
          endedAt: d.now(),
        });
        writeLesson(r);
        save();
        return;
      }
      const problem = clarifiedProblem(r.original, q.clarified);
      if (problem) {
        update(r, {
          status: "failed",
          step: `Not rerun: ${problem}.`,
          error: problem,
          endedAt: d.now(),
        });
        return;
      }
      update(r, { step: `Starting one worker on ${r.model} with the clearer wording.` });
      const spawn = await d.callGateway<{
        ok?: boolean;
        childSessionKey?: string;
        runId?: string;
        note?: string;
      }>({
        method: "fork.subagents.spawn",
        params: {
          task: q.clarified,
          label: "⏪ rerun",
          model: r.model,
          parentSessionKey: r.sessionKey,
          chatSessionKey: r.sessionKey,
          runTimeoutSeconds: WORKER_TIMEOUT_S,
          expectsCompletionMessage: false,
        },
        timeoutMs: 60_000,
        scopes: ADMIN,
      });
      if (!spawn?.ok || !spawn.childSessionKey || !spawn.runId) {
        update(r, {
          status: "failed",
          step: "The worker could not be started.",
          error: `spawn failed: ${spawn?.note ?? "no session key or run id"}`,
          endedAt: d.now(),
        });
        return;
      }
      update(r, {
        status: "rerunning",
        childSessionKey: spawn.childSessionKey,
        runId: spawn.runId,
        step: `${r.model} is working on the clearer wording.`,
      });
      const wait = await d.callGateway<{ status?: string; error?: string }>({
        method: "agent.wait",
        params: { runId: spawn.runId, timeoutMs: WORKER_TIMEOUT_S * 1000 },
        timeoutMs: WORKER_TIMEOUT_S * 1000 + 10_000,
        scopes: ADMIN,
      });
      let msgs: HistMsg[];
      try {
        msgs = await workerHistory(spawn.childSessionKey);
      } catch (err) {
        d.onError?.(err);
        update(r, {
          status: "failed",
          step: "The worker ended, but its answer could not be read. It is in the worker's own session.",
          error: `the worker's history could not be read: ${String((err as Error)?.message ?? err)}`,
          endedAt: d.now(),
        });
        return;
      }
      const last = [...msgs].reverse().find((m) => m?.role === "assistant");
      const answer = textOf(last).trim();
      const by = last?.provider && last.model ? `${last.provider}/${last.model}` : undefined;
      if (wait?.status === "timeout") {
        update(r, {
          status: "failed",
          step: `The worker did not finish within ${WORKER_TIMEOUT_S / 60} minutes; it was not started again.`,
          error: "worker timeout",
          ...(answer ? { answer: answer.slice(0, 20_000) } : {}),
          endedAt: d.now(),
        });
        return;
      }
      const providerError = last?.stopReason === "error" || last?.model === "<synthetic>";
      const refused = isTypedRefusal(last) || isRefusalText(answer);
      if (!refused && (!answer || providerError || wait?.status === "error")) {
        // An outage or an empty turn is not the model's answer to the wording: no verdict, and nothing to learn from it.
        update(r, {
          status: "failed",
          step: "The worker ended on an error, not on an answer; it was not started again.",
          error: clip1(wait?.error || answer || "the worker left no answer", 300),
          ...(answer ? { answer: answer.slice(0, 20_000) } : {}),
          ...(by ? { answeredBy: by } : {}),
          endedAt: d.now(),
        });
        return;
      }
      if (refused) {
        update(r, {
          status: "declined-again",
          step: `${r.model} declined again. Stopped here: one rerun only. Read the diagnosis and both wordings.`,
          ...(answer ? { answer: answer.slice(0, 20_000) } : {}),
          ...(by ? { answeredBy: by } : {}),
          endedAt: d.now(),
        });
      } else {
        update(r, {
          status: "answered",
          step: `${r.model} answered the clearer wording.`,
          answer: answer.slice(0, 20_000),
          ...(by ? { answeredBy: by } : {}),
          endedAt: d.now(),
        });
      }
      writeLesson(r);
      save();
    } catch (err) {
      d.onError?.(err);
      update(r, {
        status: "failed",
        step: "The rerun stopped on an error; it was not started again.",
        error: String((err as Error)?.message ?? err),
        endedAt: d.now(),
      });
    } finally {
      busy.delete(r.promptHash);
    }
  }

  /** A request that has a record: only one that stopped on qwen-busy runs again. */
  async function again(
    r: RerunRecord,
  ): Promise<
    { ok: true; id: string; record: RerunRecord } | { ok: false; error: string; id?: string }
  > {
    if (r.status === "qwen-busy") return retry(r);
    return {
      ok: false,
      error: "this request was already rerun once; there is no second rerun",
      id: r.id,
    };
  }

  /** `thalamus.refusalRerun {sessionKey, prompt, exchangeKey?, exchangeAt?, model?}`. Answers at once; the job runs on. */
  async function start(
    p: Record<string, unknown>,
  ): Promise<
    { ok: true; id: string; record: RerunRecord } | { ok: false; error: string; id?: string }
  > {
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    if (typeof p.retryId === "string") {
      const r = records.find((x) => x.id === p.retryId && x.sessionKey === sessionKey);
      if (!r) return { ok: false, error: "that rerun is not known for this chat" };
      return again(r);
    }
    const prompt = typeof p.prompt === "string" ? p.prompt.trim() : "";
    if (!sessionKey || !prompt) return { ok: false, error: "sessionKey and prompt are required" };
    if (!maySend(sessionKey)) return privateAnswer;
    const ex = findRefusedExchange(await history(sessionKey, 60), prompt);
    // The lock is on the recorded request, so the page's wording of it cannot buy a second rerun. The same request sent
    // again is another exchange: its transcript entry tells. A rewound one is known by its words, the newest of them.
    const promptHash = promptHashOf(sessionKey, ex?.original ?? prompt);
    const before = records.findLast(
      (r) =>
        r.promptHash === promptHash && (!ex?.entryId || !r.entryId || r.entryId === ex.entryId),
    );
    if (before) return again(before);
    if (!ex)
      return { ok: false, error: "that request is not the newest one in this chat's history" };
    if (!ex.refused)
      return { ok: false, error: "the reply to that request does not read as a refusal" };
    if (busy.has(promptHash))
      return { ok: false, error: "a rerun of this request is already starting" };
    busy.add(promptHash);
    let handedOver = false;
    try {
      // What the gateway saw comes before what the page says: only a turn it knows nothing about takes the page's word.
      const named = typeof p.model === "string" && MODEL_RE.test(p.model) ? p.model : undefined;
      const model = ex.model ?? d.modelHint?.(sessionKey) ?? named;
      if (!model || !MODEL_RE.test(model))
        return { ok: false, error: "the model that refused is not known" };
      if (d.isMetered?.(model))
        return { ok: false, error: `${model} is pay-per-token; a rerun never launches it` };
      if (!(await pingQwen())) return busyAnswer;
      // The ping can take 20 s, and the page rewinds the newest exchange after this answer: is it still this one?
      const still = findRefusedExchange(await history(sessionKey, 60), prompt);
      if (still?.original !== ex.original || still.entryId !== ex.entryId || !still.refused)
        return {
          ok: false,
          error: "the chat moved on while the Spark was asked; nothing was rerun",
        };
      const r: RerunRecord = {
        id: `rr_${d.now().toString(36)}_${randomBytes(3).toString("hex")}`,
        sessionKey,
        ...(typeof p.exchangeKey === "string" ? { exchangeKey: p.exchangeKey } : {}),
        ...(typeof p.exchangeAt === "number" && Number.isFinite(p.exchangeAt)
          ? { exchangeAt: p.exchangeAt }
          : {}),
        promptHash,
        ...(ex.entryId ? { entryId: ex.entryId } : {}),
        original: ex.original,
        refusedReply: ex.reply.slice(0, 6000),
        context: ex.context,
        model,
        ts: d.now(),
        status: "diagnosing",
        step: "The local Spark model is reading the refusal and writing a clearer wording.",
      };
      records.push(r);
      if (!save()) {
        records.splice(records.indexOf(r), 1);
        return { ok: false, error: NOT_SAVED };
      }
      tell(r);
      handedOver = true;
      void run(r, ex.context);
      return { ok: true, id: r.id, record: r };
    } finally {
      if (!handedOver) busy.delete(promptHash);
    }
  }

  return {
    start,
    list(p: Record<string, unknown>): { ok: true; reruns: RerunRecord[] } {
      const key = typeof p.sessionKey === "string" ? p.sessionKey : "";
      return { ok: true, reruns: records.filter((r) => !key || r.sessionKey === key).slice(-20) };
    },
  };
}

export type RefusalRerun = ReturnType<typeof createRefusalRerun>;
