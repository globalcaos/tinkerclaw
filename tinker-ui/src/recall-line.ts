// FORK 2026-12-13 (recall line): total-recall's pack is stored IN FRONT of a user turn's text, and other plugins' context
// rides after it, so the turn drew as a ~10k green owner bubble (cron turns carry no delivery stamp, and the old cut
// needed one). Here the pack is cut by the seam rule shared with the gateway (DESIGN.md "THE SEAM RULE"), drawn as one
// blue system line on the right, and a cron prompt left behind it is the system's voice too. Also the 🧠 Recall
// switch: its markup and the per-chat cache of `recall.switch.get`. Pure: app.ts owns the DOM and the calls.

export type RecallSplit = {
  /** The Queued lead line that stood in front of the pack, "" when none. */
  lead: string;
  /** The pack and every plugin context after it, trimmed. */
  pack: string;
  /** The text from the last stamp or cron mark line on; "" when none (the whole text is context). */
  rest: string;
  /** Pack entry lines (`[ISO] [kind] …`). 0 = the shared bank only. */
  items: number;
  /** True when the preamble opens with total-recall's pack; false when it is only other turn context ("Humor…"). */
  recall: boolean;
};

const QUEUED_LEAD_RE =
  /^\s*(\[Queued user message that arrived while the previous turn was still active\])[ \t]*\n/;
const PACK_HEAD_RE = /^\s*## (?:Retrieved Memory Context|From the Shared Memory Bank)\b/;
// FORK 2026-12-13 (standing jobs): with recall off (round 3) a turn opens with the humor plugin's block instead, and
// it drew raw as a long green bubble (one area's cron turns 12:27, 12:29). It opens a preamble too, but only up to
// a stamp or cron mark: with no seam after it the text stays whole.
// FORK 2026-12-14 (green announce rows): an agent-to-agent announce turn opens with Jev's `<recipe_advice>` tag in front
// of the humor block, so it missed this head and drew whole as a ~2.3k green owner bubble after every announce step
// (TinkerClaw mega-chat, owner report 2026-12-14 03:50). The tag opens a preamble too.
const CONTEXT_HEAD_RE =
  /^\s*(?:<recipe_advice\b[^>]*>[\s\S]*?<\/recipe_advice>|## Humor: the purple line only\b)/;
const SEAM_LINE_RE =
  /^\[(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2}\b[^\]\n]*|cron:[0-9a-f-]{36}(?:[ \t][^\]\n]*)?)\]/gm;
const ITEM_RE = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\] \[[a-z_]+\]/gm;
const LEADING_STAMP_RE =
  /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2}\b[^\]\n]*\][ \t]*\n?/;
const CRON_MARK_RE = /^\s*\[cron:([0-9a-f-]{36})(?:[ \t]+([^\]\n]*))?\][ \t]*\n?/;

/** The seam rule: null when the text (past an optional Queued lead) does not open with a pack head. */
export function splitRecallPack(text: string): RecallSplit | null {
  const q = QUEUED_LEAD_RE.exec(text);
  const lead = q ? q[1]! : "";
  const body = q ? text.slice(q[0].length) : text;
  const recall = PACK_HEAD_RE.test(body);
  if (!recall && !CONTEXT_HEAD_RE.test(body)) {
    return null;
  }
  // LAST seam line: a stamp or mark quoted inside an old memory stays inside the pack.
  let seam = -1;
  for (const m of body.matchAll(SEAM_LINE_RE)) {
    seam = m.index;
  }
  if (seam < 0 && !recall) {
    return null;
  }
  const pack = (seam < 0 ? body : body.slice(0, seam)).trim();
  const rest = seam < 0 ? "" : body.slice(seam);
  return { lead, pack, rest, items: recall ? (pack.match(ITEM_RE)?.length ?? 0) : 0, recall };
}

/** The text a caller that only wants the turn reads: Queued lead and rest, the delivery stamp after the pack dropped. */
export function recallRestText(s: RecallSplit): string {
  const rest = s.rest.replace(LEADING_STAMP_RE, "");
  return s.lead && rest ? `${s.lead}\n${rest}` : rest || s.lead;
}

/** `[cron:<uuid> <job name>] body` → the job name (the uuid when unnamed) and the body; null for anything else. */
export function parseCronPrompt(text: string): { job: string; body: string } | null {
  const m = CRON_MARK_RE.exec(text);
  if (!m) {
    return null;
  }
  return { job: m[2]?.trim() || m[1]!, body: text.slice(m[0].length).trim() };
}

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** The `📝 source ↗` link of a recall line, "" while the source is unknown. */
export function recallSourceLinkHtml(source: string): string {
  return source
    ? `<code class="fs-link user-prompt-link" data-path="${esc(source)}" title="Open ${esc(source)}">📝<span class="recall-src-word"> source</span> ↗</code>`
    : "";
}

/** The pack's line in the transcript; every inserted string is escaped, `packHtml` is the page's own md(). */
export function recallLineHtml(o: {
  idx: number;
  uid: string;
  items: number;
  source: string;
  packHtml: string;
  foldAttrs: (key: string) => string;
}): string {
  return (
    `<div class="msg user msg-agent msg-longjob-line msg-recall-line" data-msg-idx="${esc(String(o.idx))}">` +
    `<span class="msg-agent-badge">🧠 Memory recall</span>` +
    `<span class="msg-longjob-headline">· ${o.items > 0 ? `${o.items} item${o.items === 1 ? "" : "s"}` : "shared bank"}</span>` +
    recallSourceLinkHtml(o.source) +
    `<details class="msg-system-auto-detail"${o.foldAttrs(o.uid ? `rc:${o.uid}` : "")}>` +
    `<summary>show what was sent to the model</summary>` +
    `<div class="msg-system-auto-body">${o.packHtml}</div>` +
    `</details>` +
    `</div>`
  );
}

/** A cron job's prompt as the same blue line: badge, job name, the prompt folded. */
export function cronLineHtml(o: {
  idx: number;
  uid: string;
  job: string;
  bodyHtml: string;
  foldAttrs: (key: string) => string;
}): string {
  return (
    `<div class="msg user msg-agent msg-longjob-line msg-cron-line" data-msg-idx="${esc(String(o.idx))}">` +
    `<span class="msg-agent-badge">⏱ Cron</span>` +
    `<span class="msg-longjob-headline">· ${esc(o.job)}</span>` +
    `<details class="msg-system-auto-detail"${o.foldAttrs(o.uid ? `cr:${o.uid}` : "")}>` +
    `<summary>show what was sent to the model</summary>` +
    `<div class="msg-system-auto-body">${o.bodyHtml}</div>` +
    `</details>` +
    `</div>`
  );
}

// ── The 🧠 Recall switch (DESIGN.md "The recall switch") ──

/** `recall.switch.get` / `.set` as the gateway answers. */
export type RecallSwitchState = {
  global: boolean;
  chat: boolean | null;
  on: boolean;
  file: string;
  source: string;
};

/** The answer, or null when it is of another shape or `ok` is not true. */
export function parseRecallSwitch(v: unknown): RecallSwitchState | null {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  if (o.ok !== true || typeof o.global !== "boolean" || typeof o.on !== "boolean") {
    return null;
  }
  return {
    global: o.global,
    chat: typeof o.chat === "boolean" ? o.chat : null,
    on: o.on,
    file: typeof o.file === "string" ? o.file : "",
    source: typeof o.source === "string" ? o.source : "",
  };
}

/**
 * The switch's tooltip. FORK 2026-12-13 (one Auto-remind: recall and the reminder are one
 * feature, so one switch): in a chat that is not a mega-chat the one Auto-remind switch is memory recall alone (no
 * reminder is sent to a ticket).
 */
export function recallHint(state: RecallSwitchState | null): string {
  if (!state) {
    return "Auto-remind: memory recall in this chat";
  }
  const file = state.file ? ` · settings file ${state.file}` : "";
  return state.global
    ? `Auto-remind: memory recall in this chat is ${state.on ? "on" : "off"}${file}`
    : `Auto-remind: memory recall is off for every chat${file}`;
}

/**
 * The switch in a chat that is not a mega-chat: the Auto-remind look (`.area-remind`), toggle only. `data-recall-scope`
 * rides on the input for the page's change listener. Off and disabled while unread or while the file's global is off.
 */
export function recallSwitchHtml(o: {
  id: string;
  state: RecallSwitchState | null;
  phone?: boolean;
}): string {
  const disabled = !o.state || !o.state.global;
  return (
    `<label class="area-remind recall-switch${o.phone ? " phone-recall" : ""}" data-hint="${esc(recallHint(o.state))}">` +
    `<input type="checkbox" role="switch" id="${esc(o.id)}" data-recall-scope="chat" aria-label="Auto-remind"` +
    `${o.state?.on ? " checked" : ""}${disabled ? " disabled" : ""}>` +
    `<span class="area-remind-track" aria-hidden="true"></span>` +
    `</label>`
  );
}

export type RecallSwitches = {
  /** The cached state of a chat, null before its first good read. */
  stateOf(sessionKey: string): RecallSwitchState | null;
  /** The global switch as last read from any chat, null before any read. */
  globalState(): RecallSwitchState | null;
  /** The recall line's md source, "" until a read names one (cached for the page load). */
  source(): string;
  /** The chat on screen: read it once each time it becomes the viewed chat. */
  viewing(sessionKey: string): void;
  /** Turn a switch: drawn at once, sent, put back when the call fails. Resolves true when the gateway took it. */
  set(scope: "chat" | "global", sessionKey: string, on: boolean): Promise<boolean>;
};

/** Effective state after the global switch moved: a chat's own `false` still holds. */
function withGlobal(s: RecallSwitchState, global: boolean): RecallSwitchState {
  return { ...s, global, on: global && s.chat !== false };
}

export function recallSwitches(deps: {
  req(method: string, params: unknown): Promise<unknown>;
  /** States changed (one chat's, or every chat's when sessionKey is null): redraw the switches. */
  changed(sessionKey: string | null): void;
  /** A change the gateway refused, in words for a toast. */
  failed?(why: string): void;
}): RecallSwitches {
  const cache = new Map<string, RecallSwitchState>();
  let viewed = "";
  let global: RecallSwitchState | null = null;
  let source = "";

  const take = (sessionKey: string, s: RecallSwitchState): void => {
    if (s.source && !source) {
      source = s.source;
    }
    const globalMoved = global !== null && global.global !== s.global;
    global = s;
    if (sessionKey) {
      cache.set(sessionKey, s);
    }
    if (globalMoved) {
      for (const [k, v] of cache) {
        if (k !== sessionKey) cache.set(k, withGlobal(v, s.global));
      }
    }
    deps.changed(globalMoved || !sessionKey ? null : sessionKey);
  };
  const call = async (method: string, params: unknown): Promise<RecallSwitchState | null> => {
    try {
      return parseRecallSwitch(await deps.req(method, params));
    } catch {
      return null;
    }
  };

  return {
    stateOf: (k) => cache.get(k) ?? null,
    globalState: () => global,
    source: () => source,
    viewing(k) {
      if (!k || k === viewed) {
        return;
      }
      viewed = k;
      void call("recall.switch.get", { sessionKey: k }).then((s) => {
        if (s) take(k, s);
      });
    },
    async set(scope, k, on) {
      const before = new Map(cache);
      const beforeGlobal = global;
      if (scope === "chat") {
        const cur = cache.get(k);
        if (cur) cache.set(k, { ...cur, chat: on, on: cur.global && on });
        deps.changed(k);
      } else {
        for (const [key, v] of cache) cache.set(key, withGlobal(v, on));
        if (global) global = withGlobal(global, on);
        deps.changed(null);
      }
      const s = await call(
        "recall.switch.set",
        scope === "chat"
          ? { scope, sessionKey: k, on }
          : { scope, on, ...(k ? { sessionKey: k } : {}) },
      );
      if (s) {
        take(k, s);
        return true;
      }
      cache.clear();
      for (const [key, v] of before) cache.set(key, v);
      global = beforeGlobal;
      deps.changed(null);
      deps.failed?.("Memory recall: the gateway did not take the change");
      return false;
    },
  };
}
