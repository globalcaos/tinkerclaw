// FORK 2026-12-13 (need: see why the read-aloud reader stopped mid-answer; Spark Chrome logged a V8 OOM 9 s after ▶
// on a long answer). The voice's failures went only to the browser console, so the server kept no record of which
// path failed or how full the page's heap was. Each failure now also posts one line to tinker-prod-ui
// (POST /api/voice-log), which writes `[voice] …` to its journal; the reader posts a heap line at ▶ and every 10th
// paragraph, so a climb toward the limit shows. Logging only: nothing here changes what is spoken.

/** Which path was speaking: the browser's speechSynthesis, the in-page Piper worker, the Pi, the phone app. */
export type VoiceVia = "speech" | "piper" | "pi" | "phone" | "page" | "queue" | "none";

export type VoiceLogLine = {
  kind: "error" | "heap" | "route";
  via: VoiceVia | string;
  msg: string;
  textLen: number | null;
  heapUsed: number | null;
  heapLimit: number | null;
  /** Optional context: which paragraph of the reading, how it started. */
  extra?: string;
};

const MAX_MSG = 600;
/** At most this many posts a minute: a poll that fails every few seconds must not flood the server. */
const PER_MINUTE = 30;
let windowStart = 0;
let sent = 0;

function heap(): { used: number | null; limit: number | null } {
  const m = (
    globalThis.performance as Performance & {
      memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number };
    }
  )?.memory;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return { used: n(m?.usedJSHeapSize), limit: n(m?.jsHeapSizeLimit) };
}

function describe(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  // A worker's onerror hands over an Event (an ErrorEvent when the script ran); JSON gives only {"isTrusted":true}.
  if (typeof Event !== "undefined" && arg instanceof Event) {
    const e = arg as Partial<ErrorEvent>;
    const at = e.filename ? `${e.filename}:${e.lineno ?? "?"}` : "";
    return [`Event(${arg.type})`, e.message, at].filter(Boolean).join(" ");
  }
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && "message" in arg) return String(arg.message);
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

/** The line as posted (exported for the test). */
export function voiceLogLine(
  kind: VoiceLogLine["kind"],
  via: VoiceLogLine["via"],
  parts: unknown[],
  textLen: number | null = null,
  extra?: string,
): VoiceLogLine {
  const h = heap();
  return {
    kind,
    via,
    msg: parts.map(describe).join(" ").replace(/\s+/g, " ").slice(0, MAX_MSG),
    textLen: Number.isFinite(textLen) ? textLen : null,
    heapUsed: h.used,
    heapLimit: h.limit,
    ...(extra ? { extra: extra.slice(0, 120) } : {}),
  };
}

function post(line: VoiceLogLine): void {
  if (typeof fetch !== "function") return;
  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    sent = 0;
  }
  if (++sent > PER_MINUTE) return;
  try {
    void fetch("/api/voice-log", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json", "X-Tinker-Action": "voice-log" },
      body: JSON.stringify(line),
    }).catch(() => undefined); // a log that cannot be sent is not a second failure
  } catch {
    /* no network here */
  }
}

/** console.error as before, and the same line to the server's journal. */
export function voiceError(
  via: VoiceLogLine["via"],
  textLen: number | null,
  ...parts: unknown[]
): void {
  console.error(...parts);
  post(voiceLogLine("error", via, parts, textLen));
}

/** One heap reading while the reader reads (no console output). */
export function voiceHeap(via: VoiceLogLine["via"], textLen: number | null, extra: string): void {
  post(voiceLogLine("heap", via, [], textLen, extra));
}

/** Test hook: forget the per-minute count. */
export function resetVoiceLogLimit(): void {
  windowStart = 0;
  sent = 0;
}

/**
 * Why an automatic line left the air (FORK 2026-12-25: a phone line stopped after 3.9 s of 10.6 s and the log could
 * not say why). ended = played to its end; chat = another chat opened; hidden = the page lost focus or went to the
 * background; presence = 30 s without a touch at this device; stopped = ⏹; held = paused by the reader; muted = the
 * voice switch went off; cap = played past its cap and was cut; error = the player failed.
 */
export type VoiceClearReason =
  | "ended"
  | "chat"
  | "hidden"
  | "presence"
  | "stopped"
  | "held"
  | "muted"
  | "cap"
  | "error";

/** The `clear` details: why, seconds on the air, the line's length in characters. */
export type VoiceClearInfo = {
  why: VoiceClearReason;
  playedS: number | null;
  chars: number | null;
};

/** The route line as posted (exported for the test). */
export function voiceRouteText(
  stage: "start" | "clear",
  client: "phone" | "web",
  id: string,
  session: string,
  info?: VoiceClearInfo,
): string | null {
  if (!/^\d+\.wav$/.test(id) || !/^[a-z0-9:_-]+$/i.test(session)) return null;
  const base = `${stage} ${client} ${id} ${session}`;
  if (stage !== "clear" || !info) return base;
  const played = info.playedS === null ? "?" : info.playedS.toFixed(1);
  return `${base} why=${info.why} played=${played}s chars=${info.chars ?? "?"}`;
}

/** Automatic playback attribution, using only the queue and session IDs. */
export function voiceRoute(
  stage: "start" | "clear",
  client: "phone" | "web",
  id: string,
  session: string,
  info?: VoiceClearInfo,
): void {
  const text = voiceRouteText(stage, client, id, session, info);
  if (text) post(voiceLogLine("route", "queue", [], null, text));
}

/** Media events describe what the browser did before audio reaches the system output. */
export function voiceMedia(
  via: "piper" | "pi",
  id: string,
  event: string,
  audio: HTMLAudioElement,
): void {
  if (!/^\d+\.wav$/.test(id)) return;
  const device = /Android|iPhone|iPad/i.test(globalThis.navigator?.userAgent ?? "")
    ? "mobile"
    : "desktop";
  post(
    voiceLogLine("route", via, [
      "automatic media",
      event,
      device,
      id,
      `volume=${audio.volume} muted=${audio.muted} time=${audio.currentTime} duration=${audio.duration}`,
      `ready=${audio.readyState} error=${audio.error?.code ?? 0}`,
    ]),
  );
}
