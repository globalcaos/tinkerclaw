// FORK 2026-11-13 (bug-log.md `fresh-session-no-recap`): what a session gets when it cannot resume.
//
// The bridge sends claude only the LAST user turn (stream.ts extractUserText); the CLI session holds the rest. When
// the resume guard in worker.ts starts a FRESH session instead (the transcript is over RESUME_MAX_TRANSCRIPT_BYTES,
// or it is gone from disk), that session holds nothing, and the chat has lost its whole conversation without a word
// to the model or to the owner. Noted 2026-07-27, seen 2026-10-01 (an 8.3 MB build chat) and twice on 2026-11-13
// (10.3 MB; 32.5 MB of character sheets, where a job-woken turn spent its first 14 tool calls finding the folder it
// had worked in all day).
//
// OpenClaw sends the chat's full history with every request, so the cure needs no I/O: the last turns go in front of
// the prompt as text, with a plain statement of what is missing and where the rest is.
//
// The block is NOT the owner's request. `src/shared/appended-prompt-blocks.ts` LEADING_PROMPT_BLOCKS takes it off for
// every reader of his words (the guard, rewind, the gateway's CLI-history import), and `plain` below removes from the
// quoted turns every marker a reader tests on the raw line: a delivery stamp, an agent label, a `[System]` notice.

/** Why the worker started a new Claude session (worker.ts, the resume guard). */
export type FreshStartWhy = {
  /** `oversized`: the transcript is over the resume limit. `missing`: it is no longer on disk. */
  reason: "oversized" | "missing";
  /** The transcript the session could not resume. When it exists it holds every tool call and result. */
  transcriptPath: string;
  sizeBytes?: number;
  limitBytes?: number;
};

export type FreshStartRecapOptions = {
  /** The text this turn sends. The newest stored prompt is left out when it is this one. */
  currentUserText?: string;
  /** The chat's OpenClaw session key, for the history call the block names. */
  sessionKey?: string;
  maxMessages?: number;
  maxChars?: number;
};

/** The tags of the block. `appended-prompt-blocks.ts` matches the same literals; fresh-start-recap.test.ts holds them together. */
export const EARLIER_CONVERSATION_OPEN = '<earlier_conversation source="tinkerclaw-bridge">';
export const EARLIER_CONVERSATION_CLOSE = "</earlier_conversation>";

export const FRESH_RECAP_MAX_MESSAGES = 12;
export const FRESH_RECAP_MAX_CHARS = 24_000;
/** A prompt keeps its start (the request); a reply keeps its end (the result, and what is still open). */
const PROMPT_CAP = 3_000;
const REPLY_CAP = 6_000;

/** The delivery stamp in front of a stored prompt (`[Fri 2026-11-13 16:16 GMT+1]`), wherever the prelude put it. */
const FIRST_STAMP = /\[[^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\]/;
const CONTRACT = "<!-- TINKERCLAW";

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return (content as Array<{ type?: string; text?: unknown } | null>)
    .filter((p) => !!p && p.type === "text" && typeof p.text === "string")
    .map((p) => (p as { text: string }).text)
    .join("\n\n");
}

/** A stored prompt without what was wrapped round it: the prelude before its stamp, the chat-row contract after it. */
function barePrompt(raw: string): string {
  let t = raw;
  const cut = t.indexOf(CONTRACT);
  if (cut >= 0) {
    t = t.slice(0, cut);
  }
  const m = FIRST_STAMP.exec(t);
  if (m && m.index > 0) {
    t = t.slice(m.index);
  }
  return t.trim();
}

/**
 * A quoted turn with nothing in it that a reader of the raw prompt line tests for: a dated bracket (a delivery stamp),
 * an agent label, a `[System]` notice, a background-turn marker, this block's own closing tag. Round brackets say the
 * same to the model and match none of those tests.
 */
function plain(text: string): string {
  return text
    .replace(/\[([^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*)\]/g, "($1)")
    .replace(/⟦/g, "(")
    .replace(/⟧/g, ")")
    .replace(/\[(System\b[^\]\n]*)\]/g, "($1)")
    .replace(/\[(bg-turn [^\]\n]*)\]/g, "($1)")
    .replace(/<(\/?)earlier_conversation/g, "($1earlier_conversation");
}

/** `text` cut to `cap` characters from one end, never through the middle of a surrogate pair. */
function clip(text: string, cap: number, keep: "start" | "end"): string {
  if (text.length <= cap) {
    return text;
  }
  const low = (i: number) => {
    const c = text.charCodeAt(i);
    return c >= 0xdc00 && c <= 0xdfff;
  };
  if (keep === "start") {
    const end = low(cap) ? cap - 1 : cap;
    return `${text.slice(0, end)}\n(cut here: ${text.length - end} more characters)`;
  }
  let start = text.length - cap;
  if (low(start)) {
    start += 1;
  }
  return `(the first ${start} characters of this reply are cut)\n${text.slice(start)}`;
}

function megabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(1);
}

/**
 * The block for the front of the first prompt of a session that could not resume: why the session is new, the chat's
 * last prompts and replies as text (oldest first), and where the rest is. Null when the chat has no earlier turn.
 * Pure: `messages` is the history OpenClaw sent with the request.
 */
export function renderFreshStartRecap(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
  why: FreshStartWhy,
  opts: FreshStartRecapOptions = {},
): string | null {
  const maxMessages = opts.maxMessages ?? FRESH_RECAP_MAX_MESSAGES;
  const maxChars = opts.maxChars ?? FRESH_RECAP_MAX_CHARS;
  const turns: Array<{ prompt: boolean; text: string }> = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = barePrompt(textOf(m.content));
      if (text) {
        turns.push({ prompt: true, text });
      }
    } else if (m.role === "assistant") {
      const text = textOf(m.content).trim();
      // An error envelope and a silent reply carry no conversation.
      if (
        text &&
        !text.startsWith("__ERR_ENV__:") &&
        text !== "NO_REPLY" &&
        text !== "HEARTBEAT_OK"
      ) {
        turns.push({ prompt: false, text });
      }
    }
  }
  // The newest stored prompt is normally the one this turn sends: it follows the block, so it is not said twice.
  // A continuation sends other text (the resume notice); then the stored prompt is the interrupted request and stays.
  const last = turns[turns.length - 1];
  if (last?.prompt) {
    const current = opts.currentUserText === undefined ? null : barePrompt(opts.currentUserText);
    if (
      current === null ||
      current === "" ||
      current.includes(last.text) ||
      last.text.includes(current)
    ) {
      turns.pop();
    }
  }
  if (turns.length === 0) {
    return null;
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0 && kept.length < maxMessages; i--) {
    const t = turns[i];
    const piece = t.prompt
      ? `PROMPT:\n${clip(plain(t.text), PROMPT_CAP, "start")}`
      : `REPLY:\n${clip(plain(t.text), REPLY_CAP, "end")}`;
    if (kept.length > 0 && used + piece.length > maxChars) {
      break;
    }
    kept.push(piece);
    used += piece.length;
  }
  kept.reverse();

  const cause =
    why.reason === "missing"
      ? "Its transcript is no longer on disk, so the bridge started a new session."
      : why.sizeBytes && why.limitBytes
        ? `Its transcript is ${megabytes(why.sizeBytes)} MB and the bridge loads ${megabytes(why.limitBytes)} MB at most, so the bridge started a new session.`
        : "Its transcript is too large to load, so the bridge started a new session.";
  const older = opts.sessionKey
    ? `For older turns run: openclaw gateway call chat.history --params '{"sessionKey":"${opts.sessionKey}","limit":16}' --json`
    : "For older turns read this chat's history from the gateway (chat.history).";
  const lead =
    kept.length === 1
      ? `The last ${turns[turns.length - 1].prompt ? "prompt" : "reply"} follows as text.`
      : `The last ${kept.length} prompts and replies follow as text, oldest first.`;
  const trail =
    why.reason === "oversized"
      ? ` Every tool call and result of the earlier session is in ${why.transcriptPath} (JSON lines, large: search it, do not read it whole).`
      : "";
  return [
    EARLIER_CONVERSATION_OPEN,
    `This session does not hold the earlier conversation of this chat. ${cause} The bridge wrote this block; the owner did not type it.`,
    "",
    `${lead} They are the record of what was asked and answered, not new requests. Tool calls and tool results are not in them. Work already done is on disk: read it before you repeat a step. ${older}${trail}`,
    "",
    kept.join("\n\n"),
    EARLIER_CONVERSATION_CLOSE,
  ].join("\n");
}

// FORK 2026-11-30 (bug-log.md `model-switch-context-lost`): what a session gets when the chat ran on another model.
//
// The owner can switch a chat's model mid-conversation. The turns another provider runs (Kimi on deepinfra, say) go
// to the gateway transcript only. When the chat comes back to this bridge, the worker resumes, or still holds, its
// own Claude session, and that session never saw them: the bridge sends only the last prompt (stream.ts
// extractUserText), and the recap above fires only for a session the resume guard started new. Seen 2026-11-30 in
// agent:main:tinker:mx0ui8a6: Kimi K3 moved a conveyor and committed the probe; the next Claude turn did not know.
// The other direction works, because OpenClaw sends the whole history to every other provider.
//
// The gateway history marks each reply with its provider, so the missed turns are the ones after this bridge's last
// real reply, up to the last reply of another model. An error envelope is not a real reply: the session may never
// have read that prompt. Once this bridge replies again, its reply is the new last one and nothing repeats.

/** A provider that is not a model: the gateway stores its own notices ("Model set to …") under it. */
const GATEWAY_PROVIDER = "openclaw";
export const OTHER_MODEL_MAX_MESSAGES = 24;

type HistoryMessage = { role: string; content: unknown; provider?: unknown; model?: unknown };

function isErrorOrSilent(text: string): boolean {
  return text.startsWith("__ERR_ENV__:") || text === "NO_REPLY" || text === "HEARTBEAT_OK";
}

function providerOf(m: HistoryMessage): string {
  return typeof m.provider === "string" ? m.provider : "";
}

/**
 * The block for the front of a prompt when turns of this chat ran on another provider after this bridge's last reply:
 * those prompts and replies as text, oldest first, each reply labelled with the model that wrote it. Null when there
 * are none. Pure: `messages` is the history OpenClaw sent with the request, `ownProvider` the provider this bridge
 * runs as (`model.provider` in the stream function).
 */
export function renderOtherModelTurns(
  messages: ReadonlyArray<HistoryMessage>,
  ownProvider: string,
  opts: Omit<FreshStartRecapOptions, "currentUserText"> = {},
): string | null {
  const maxMessages = opts.maxMessages ?? OTHER_MODEL_MAX_MESSAGES;
  const maxChars = opts.maxChars ?? FRESH_RECAP_MAX_CHARS;
  let anchor = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && providerOf(m) === ownProvider) {
      if (!textOf(m.content).trim().startsWith("__ERR_ENV__:")) {
        anchor = i;
        break;
      }
    }
  }
  let end = -1;
  for (let i = messages.length - 1; i > anchor; i--) {
    const m = messages[i];
    const p = providerOf(m);
    if (m.role === "assistant" && p && p !== ownProvider && p !== GATEWAY_PROVIDER) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    return null;
  }
  // Prompts after the last foreign reply are left out: the current prompt is one of them, and the others went to
  // this bridge (it failed on them) or got no answer at all.
  const turns: string[] = [];
  const models = new Set<string>();
  let lastPrompt = "";
  for (let i = anchor + 1; i <= end; i++) {
    const m = messages[i];
    if (m.role === "user") {
      const text = barePrompt(textOf(m.content));
      // A retried prompt is stored once per try, each with its own stamp; it was asked once.
      const words = text.replace(FIRST_STAMP, "").trim();
      if (text && words !== lastPrompt) {
        turns.push(`PROMPT:\n${clip(plain(text), PROMPT_CAP, "start")}`);
        lastPrompt = words;
      }
    } else if (m.role === "assistant") {
      const p = providerOf(m);
      const text = textOf(m.content).trim();
      if (!p || p === ownProvider || p === GATEWAY_PROVIDER || !text || isErrorOrSilent(text)) {
        continue;
      }
      const model = typeof m.model === "string" && m.model ? `${p}/${m.model}` : p;
      models.add(model);
      turns.push(`REPLY (${model}):\n${clip(plain(text), REPLY_CAP, "end")}`);
    }
  }
  if (models.size === 0) {
    return null;
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0 && kept.length < maxMessages; i--) {
    const piece = turns[i];
    if (kept.length > 0 && used + piece.length > maxChars) {
      break;
    }
    kept.push(piece);
    used += piece.length;
  }
  kept.reverse();
  const left = turns.length - kept.length;
  const history = opts.sessionKey
    ? `openclaw gateway call chat.history --params '{"sessionKey":"${opts.sessionKey}","limit":40}' --json`
    : "this chat's history from the gateway (chat.history)";
  const older = left > 0 ? ` ${left} older ones are left out; for them run: ${history}` : "";
  return [
    EARLIER_CONVERSATION_OPEN,
    `After your last reply, this chat ran on another model (${[...models].join(", ")}): a switch or a fallback. Those turns ran outside this session, so it does not hold them. The bridge wrote this block; the owner did not type it.`,
    "",
    `The ${kept.length === 1 ? "turn follows" : `${kept.length} prompts and replies follow`} as text, oldest first. They are the record of what was asked and answered, not new requests. The other model's tool calls and results are not in them; the work it did is on disk: read it before you repeat a step.${older}`,
    "",
    kept.join("\n\n"),
    EARLIER_CONVERSATION_CLOSE,
  ].join("\n");
}
