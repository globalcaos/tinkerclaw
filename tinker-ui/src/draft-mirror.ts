// FORK 2026-12-11 — the composer's unsent draft, mirrored to the gateway (`tinker.draft.*`).
//
// FOR: a draft kept only in this browser's localStorage was lost when the machine restarted before the browser
//      flushed it (a nine-minute prompt, recovered by hand cut mid-word), and it never reached a second device.
// HOW: app.ts keeps writing the local copy on every keystroke; this module (1) mirrors the chat's text to the
//      gateway with ONE debounce, sent at once on blur / hidden / pagehide, nothing while the socket is down, the
//      latest text once on reconnect when it differs from what the gateway acked; (2) decides, when a chat is
//      opened, whether the gateway's copy replaces the local one (chooseDraft). Keyed by session key, so two tabs
//      or two devices on one chat share one draft.
// Pure: the clock, the timer and the transport are injected; app.ts wires them.

export const DRAFT_MIRROR_DEBOUNCE_MS = 2_000;

/** The local copy and its meta (`tinker-draft-at:<tabId>`). `at` is null for a draft written before the meta. */
export type LocalDraft = { text: string; at: number | null; ackedUpdatedAt: number | null };
/** `tinker.draft.get`'s answer; `now` is the gateway's clock at the answer (absent on a gateway without it). */
export type RemoteDraft = { text: string; updatedAt: number; now?: number };

/**
 * "remote" only when the gateway's text is newer than the local copy's last change AND the owner is not typing
 * in the composer. Newer is judged by age (the gateway's `now - updatedAt` against this page's
 * `clientNow - at`), so the two clocks never have to agree.
 */
export function chooseDraft(
  local: LocalDraft,
  remote: RemoteDraft,
  opts: { typing: boolean; clientNow: number },
): "local" | "remote" {
  if (!(remote.updatedAt > 0) || opts.typing || remote.text === local.text) {
    return "local";
  }
  // The gateway's record is the one this page wrote (or older): the local copy holds that or a later edit.
  if (local.ackedUpdatedAt !== null && remote.updatedAt <= local.ackedUpdatedAt) {
    return "local";
  }
  if (local.at === null) {
    return "remote";
  }
  if (typeof remote.now === "number") {
    const remoteAge = remote.now - remote.updatedAt;
    const localAge = opts.clientNow - local.at;
    return remoteAge < localAge ? "remote" : "local";
  }
  return remote.updatedAt > local.at ? "remote" : "local";
}

/** The local timestamp written beside the draft as JSON; a missing or unreadable value is null. */
export function parseDraftMeta(raw: string | null): {
  at: number | null;
  ackedUpdatedAt: number | null;
} {
  if (!raw) {
    return { at: null, ackedUpdatedAt: null };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const o = (typeof parsed === "number" ? { at: parsed } : (parsed ?? {})) as {
      at?: unknown;
      ackedUpdatedAt?: unknown;
    };
    return {
      at: typeof o.at === "number" && Number.isFinite(o.at) ? o.at : null,
      ackedUpdatedAt:
        typeof o.ackedUpdatedAt === "number" && Number.isFinite(o.ackedUpdatedAt)
          ? o.ackedUpdatedAt
          : null,
    };
  } catch {
    // Not JSON at all.
    const n = Number(raw);
    return { at: Number.isFinite(n) && n > 0 ? n : null, ackedUpdatedAt: null };
  }
}

/** An older gateway answers this for `tinker.draft.*`; the mirror goes quiet for that connection. */
export function isUnknownMethodError(err: unknown): boolean {
  const msg =
    typeof err === "string"
      ? err
      : err && typeof err === "object" && "message" in err
        ? String((err as { message: unknown }).message)
        : "";
  return /unknown method|no such method|method not found/i.test(msg);
}

export type DraftMirrorDeps = {
  isConnected: () => boolean;
  send: (sessionKey: string, text: string, clientAt: number) => Promise<{ updatedAt: number }>;
  onAcked?: (sessionKey: string, text: string, updatedAt: number) => void;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

export class DraftMirror {
  /** Off after an "unknown method" answer, until the next connection. */
  private disabled = false;
  private timer: unknown = null;
  /** Texts waiting for the debounce, per session. */
  private readonly pending = new Map<string, string>();
  /** The latest text this page saw per session, for the reconnect send. */
  private readonly latest = new Map<string, string>();
  /** The last text the gateway acked per session. */
  private readonly acked = new Map<string, string>();

  constructor(private readonly deps: DraftMirrorDeps) {}

  get enabled(): boolean {
    return !this.disabled;
  }

  /** A local write of the chat's draft: restart the one debounce. */
  schedule(sessionKey: string, text: string): void {
    this.latest.set(sessionKey, text);
    if (this.disabled) {
      return;
    }
    this.pending.set(sessionKey, text);
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
    }
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.flush();
    }, DRAFT_MIRROR_DEBOUNCE_MS);
  }

  /** Blur, hidden, pagehide: send what waits now and cancel the debounce. */
  flush(): void {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.disabled || !this.deps.isConnected()) {
      return; // the reconnect sends the latest text
    }
    const batch = [...this.pending];
    this.pending.clear();
    for (const [key, text] of batch) {
      this.post(key, text);
    }
  }

  /** Send one chat's text now (restore found the local copy newer, or a confirmed send cleared it). */
  sendNow(sessionKey: string, text: string): void {
    this.latest.set(sessionKey, text);
    this.pending.delete(sessionKey);
    if (!this.disabled && this.deps.isConnected()) {
      this.post(sessionKey, text);
    }
  }

  /**
   * A confirmed send of `sentDraft`: the gateway dropped its copy (chat.send does that for a composer). A pending
   * mirror of that same text must not bring it back; a newer text typed since stays pending.
   */
  sent(sessionKey: string, sentDraft: string): void {
    if (this.pending.get(sessionKey) === sentDraft) {
      this.pending.delete(sessionKey);
    }
    if (this.latest.get(sessionKey) === sentDraft) {
      this.latest.set(sessionKey, "");
    }
    this.acked.set(sessionKey, "");
    if (!this.pending.has(sessionKey) && (this.latest.get(sessionKey) ?? "") === "") {
      this.sendNow(sessionKey, "");
    }
  }

  /** The gateway's copy was taken (restore): it is what the gateway holds. */
  noteRemote(sessionKey: string, text: string): void {
    this.acked.set(sessionKey, text);
    this.latest.set(sessionKey, text);
    this.pending.delete(sessionKey);
  }

  /** A new connection: the mirror is on again, and each chat's latest text goes once if the gateway lacks it. */
  connected(): void {
    this.reset();
    this.resendUnacked();
  }

  /** The mirror is on again for a new connection (an older gateway turns it off at its first answer). */
  reset(): void {
    this.disabled = false;
  }

  /** Each chat's latest text, once, where it differs from what the gateway acked. */
  resendUnacked(): void {
    if (this.disabled || !this.deps.isConnected()) {
      return;
    }
    for (const [key, text] of this.latest) {
      if (this.acked.get(key) !== text) {
        this.pending.delete(key);
        this.post(key, text);
      }
    }
  }

  /** An answer to a `tinker.draft.*` call failed; an unknown method turns the mirror off, quietly. */
  noteError(err: unknown): void {
    if (isUnknownMethodError(err)) {
      this.disabled = true;
      this.pending.clear();
      if (this.timer !== null) {
        this.deps.clearTimer(this.timer);
        this.timer = null;
      }
    }
  }

  private post(sessionKey: string, text: string): void {
    this.deps.send(sessionKey, text, this.deps.now()).then(
      (res) => {
        this.acked.set(sessionKey, text);
        this.deps.onAcked?.(sessionKey, text, res.updatedAt);
      },
      (err: unknown) => {
        this.noteError(err);
      },
    );
  }
}
