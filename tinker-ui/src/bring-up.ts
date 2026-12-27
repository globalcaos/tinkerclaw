// FORK 2026-12-13 (one butler: a quiet "By the way" in the private mega-chat).
//
// One line at a time, under the messages of the owner's own mega-chat, never a window or a toolbar. It is asked for
// only at a natural pause: an answer has just ended in this chat (onAnswerEnded) or he came back to the settled chat
// (onChatSettled), someone is really at the page (voice-presence.ts), he is not typing, the chat is the area's
// mega-chat, on screen and idle. The server (POST /api/bring-up, same origin, the page's owner headers) decides what,
// if anything, to bring up; this file only asks once per pause and never in a loop.
//
// Safety: the line is text only (textContent, no HTML, no URL from the server). Open goes only to an internal place
// named by a validated id: a Zen Mail card (/zen/?card=<id>), a card on the area's Tasks board (sourceId is the task
// card id, never a ticket key), or a decision card in the panel. A named item's area must be the area on screen.
// The server (bring-up-api.mjs) offers only the chat's own area and gives a private item a redacted line, keeping its
// id. A withheld id (sourceId "", an older or stricter server) is still taken: the line shows as it is and Open goes
// only to the Zen Mail home (a Zen item) or to the other area's own mega-chat when the page says it can open it
// (openTarget); otherwise the line has no Open. Nothing here invents an id or a detail. Dismiss marks it read (op "ack") with an Undo;
// Discuss writes a draft into the composer, keeping what he typed; nothing approves or sends. A missing backend, an
// error or a stale answer (other chat, hidden page, typing, a named item of another area) shows nothing.
//
// Glimpse: op "glimpse" is posted once per line, after the line stayed at least 60 % visible for 2.5 s of continuous
// dwell while the page is visible and focused and the same chat is active, or at once when he acts on it (Open,
// Discuss, Dismiss): a tap is proof he saw it. The server takes an ack only after a glimpse, so Dismiss waits for the
// glimpse, and Undo waits for the ack; a failed post puts the line back.

import type { VoicePresence } from "./voice-presence.js";

export type BringUpSource = "zen" | "task" | "decision";
export type BringUpItem = {
  token: string;
  line: string;
  source: BringUpSource;
  /** The native id; "" when the server redacted it (then `redacted` is true). */
  sourceId: string;
  area: string;
  redacted: boolean;
};

/** Where Open goes, worked out from the item alone; null = no Open on this line. */
export type BringUpTarget =
  | { kind: "zen"; id: string }
  | { kind: "zen-home" }
  | { kind: "task"; area: string; id: string }
  | { kind: "decision"; area: string; id: string }
  | { kind: "area"; area: string };

/** What the page tells the controller about the chat on screen; null when it is not the owner's mega-chat. */
export type BringUpChat = { sessionKey: string; area: string };

export type BringUpDeps = {
  /** Static host under the messages (app.ts #bring-up). */
  host: () => HTMLElement | null;
  /** The mega-chat on screen, or null (a ticket, another view, the area switch off). */
  chat: () => BringUpChat | null;
  /** A turn is running in the chat on screen. */
  busy: () => boolean;
  presence: Pick<VoicePresence, "fresh" | "typing" | "onChange">;
  /** The page's owner headers for its own /api calls (megachatApiHeaders). */
  headers: () => Record<string, string>;
  open: {
    /** The card on the area's Tasks board, over the chat on screen (chat and draft stay). */
    task: (area: string, cardId: string) => void;
    decision: (area: string, id: string) => void;
    /** Another area's own mega-chat, for a redacted line of that area. Absent = never. */
    area?: (area: string) => void;
  };
  /** That area can be opened now (known, has a mega-chat, not the one on screen). Absent = no. */
  canOpenArea?: (area: string) => boolean;
  /** The composer's text now, and the setter that puts a draft and the caret in it. */
  draft: () => string;
  setDraft: (text: string, caret: number) => void;
  fetch?: typeof fetch;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** Viewport visibility of the line; default IntersectionObserver. Calls back with the visible ratio. */
  observe?: (el: Element, cb: (ratio: number) => void) => () => void;
  /** Page visible and focused now. */
  onScreen?: () => boolean;
  /** Touch layout: bigger tap targets (pointer: coarse). */
  touch?: () => boolean;
  /** Open of a page of its own (Zen Mail) was tapped, with its address; the link opens it (btw-open-log.ts records how). */
  onOpenPage?: (href: string) => void;
};

export const BRING_UP_PAUSE_MS = 2_500;
export const GLIMPSE_DWELL_MS = 2_500;
export const GLIMPSE_RATIO = 0.6;
export const UNDO_MS = 8_000;
const MAX_LINE = 280;

const SOURCES = new Set<BringUpSource>(["zen", "task", "decision"]);
const TOKEN_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ZEN_ID_RE = /^[A-Za-z0-9_.-]{1,40}:[A-Za-z0-9_.-]{1,80}$/;
// The task card ids the boards write (tasks-actions.ts isTaskId), e.g. "t-mxj9h8us0abc".
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NEED_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const AREA_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The server's offer, checked field by field; null for anything else. Never throws. */
export function parseOffer(raw: unknown): BringUpItem | null {
  const item = (raw as { item?: unknown } | null)?.item;
  if (!item || typeof item !== "object") return null;
  const r = item as Record<string, unknown>;
  const { token, line, source, sourceId, area } = r;
  if (
    typeof token !== "string" ||
    typeof line !== "string" ||
    typeof source !== "string" ||
    typeof sourceId !== "string" ||
    typeof area !== "string"
  ) {
    return null;
  }
  if (!TOKEN_RE.test(token) || !AREA_RE.test(area) || !SOURCES.has(source as BringUpSource)) {
    return null;
  }
  // "" is the server's redaction; any other id must have its source's shape.
  const redacted = sourceId === "";
  if (!redacted && !validSourceId(source as BringUpSource, sourceId)) return null;
  // One plain line: whitespace folded, control characters out, length capped.
  // The server's line (bring-up.mjs lineFor) starts "By the way: "; the page draws its own lead, so it goes.
  const text = line
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^by the way\s*[:,]\s*/i, "")
    .trim();
  if (!text) return null;
  return {
    token,
    line: text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 1)}…` : text,
    source: source as BringUpSource,
    sourceId,
    area,
    redacted,
  };
}

export function validSourceId(source: BringUpSource, id: string): boolean {
  if (source === "zen") return ZEN_ID_RE.test(id);
  if (source === "task") return TASK_ID_RE.test(id) && !id.startsWith("agent:"); // a card, never a ticket key
  return NEED_ID_RE.test(id);
}

/**
 * Where Open may go for this item in the chat of `chatArea`. A named item: its own place, only in its own area. A
 * redacted one: the Zen Mail home for a Zen line, the other area's mega-chat when the page can open it, else nothing.
 */
export function openTarget(
  item: BringUpItem,
  chatArea: string,
  canOpenArea: (area: string) => boolean = () => false,
): BringUpTarget | null {
  if (item.redacted) {
    if (item.source === "zen") return { kind: "zen-home" };
    return item.area !== chatArea && canOpenArea(item.area)
      ? { kind: "area", area: item.area }
      : null;
  }
  if (item.area !== chatArea || !validSourceId(item.source, item.sourceId)) return null;
  if (item.source === "zen") return { kind: "zen", id: item.sourceId };
  if (item.source === "task") return { kind: "task", area: item.area, id: item.sourceId };
  return { kind: "decision", area: item.area, id: item.sourceId };
}

/** The address of a target that is a page of its own (Zen Mail); null for a place inside this page. */
export function targetHref(target: BringUpTarget): string | null {
  if (target.kind === "zen") return `/zen/?card=${encodeURIComponent(target.id)}`;
  return target.kind === "zen-home" ? "/zen/" : null;
}

/** The Discuss draft: his text kept, the line quoted, the caret at the end. */
export function bringUpDraft(line: string, draft: string): { text: string; caret: number } {
  const kept = draft.replace(/\s+$/, "");
  const text = `${kept ? `${kept}\n\n` : ""}About "${line}": `;
  return { text, caret: text.length };
}

export type BringUp = {
  /** An answer ended in this chat (a final terminal). */
  onAnswerEnded: (sessionKey: string) => void;
  /** He came back to a settled mega-chat (tab switch, page shown again). */
  onChatSettled: () => void;
  /** The chat or area on screen changed: a line that no longer belongs here goes. */
  sync: () => void;
  /** He clicked the Jarvis figure (2026-12-22): ask for the line now, no pause wait (a click proves he is here).
   *  "shown" = a line is under the chat (it was there already, or it came now); "none" = nothing to bring up;
   *  "elsewhere" = the chat on screen is not a mega-chat. */
  now: () => Promise<"shown" | "none" | "elsewhere">;
  stop: () => void;
};

type Shown = {
  item: BringUpItem;
  chat: BringUpChat;
  el: HTMLElement;
  glimpsed: boolean;
  unobserve: (() => void) | null;
  dwell: unknown;
  undoTimer: unknown;
  dismissed: boolean;
  /** The glimpse post, once: true when the server took it. */
  glimpsing: Promise<boolean> | null;
  /** The ack post of the current Dismiss: true when the server took it. */
  acking: Promise<boolean> | null;
  undoing: boolean;
};

export function createBringUp(deps: BringUpDeps): BringUp {
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const onScreen =
    deps.onScreen ??
    (() =>
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus());
  const observe =
    deps.observe ??
    ((el: Element, cb: (ratio: number) => void) => {
      if (typeof IntersectionObserver === "undefined") return () => undefined;
      const io = new IntersectionObserver((es) => es.forEach((e) => cb(e.intersectionRatio)), {
        threshold: [0, GLIMPSE_RATIO, 1],
      });
      io.observe(el);
      return () => io.disconnect();
    });

  let seq = 0; // every ask and every chat change bumps it: an older answer is stale
  let pauseTimer: unknown = null;
  let waitTyping: (() => void) | null = null;
  let inFlight = false;
  let shown: Shown | null = null;
  let stopped = false;

  const sameChat = (a: BringUpChat | null, b: BringUpChat | null) =>
    !!a && !!b && a.sessionKey === b.sessionKey && a.area === b.area;

  const post = async (body: Record<string, unknown>): Promise<unknown> => {
    const res = await doFetch("/api/bring-up", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...deps.headers(),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`bring-up ${String(body.op)}: HTTP ${res.status}`);
    return res.json();
  };

  /** Every condition of a natural pause, read now. */
  const ready = (): BringUpChat | null => {
    if (stopped || !onScreen() || !deps.presence.fresh() || deps.presence.typing() || deps.busy()) {
      return null;
    }
    return deps.chat();
  };

  const clearPause = () => {
    if (pauseTimer !== null) clearTimer(pauseTimer);
    pauseTimer = null;
    waitTyping?.();
    waitTyping = null;
  };

  const ask = () => {
    clearPause();
    if (shown || inFlight) return; // one line at a time
    const chat = ready();
    if (!chat) {
      // Typing is the only wait worth keeping: the pause he leaves ends it, once.
      if (deps.presence.typing() && deps.chat()) {
        waitTyping = deps.presence.onChange(() => {
          if (!deps.presence.typing()) ask();
        });
      }
      return;
    }
    const mine = ++seq;
    inFlight = true;
    void post({ op: "offer", sessionKey: chat.sessionKey })
      .then((raw) => {
        const item = parseOffer(raw);
        // Stale or out of place: another ask, another chat or area, the page hidden, him typing, a turn started.
        if (!item || mine !== seq || shown) return;
        const now = ready();
        if (!now || !sameChat(now, chat)) return;
        // A named item shows only in its own area; a redacted one names nothing and may come from another.
        if (!item.redacted && item.area !== chat.area) return;
        show(item, chat);
      })
      .catch((err) => console.error("[bring-up] no offer", err))
      .finally(() => {
        inFlight = false;
      });
  };

  const schedule = () => {
    if (stopped || shown) return;
    clearPause();
    pauseTimer = setTimer(() => {
      pauseTimer = null;
      ask();
    }, BRING_UP_PAUSE_MS);
  };

  const remove = () => {
    if (!shown) return;
    stopDwell();
    shown.unobserve?.();
    if (shown.undoTimer !== null) clearTimer(shown.undoTimer);
    shown.el.remove();
    const host = deps.host();
    if (host && !host.childElementCount) host.hidden = true;
    shown = null;
  };

  const stopDwell = () => {
    if (shown && shown.dwell !== null) {
      clearTimer(shown.dwell);
      shown.dwell = null;
    }
  };

  /** The one glimpse of this line, posted now if not yet; a failed one may be tried again by his next tap. */
  const ensureGlimpse = (s: Shown): Promise<boolean> => {
    if (s.glimpsing) return s.glimpsing;
    if (s.dwell !== null) {
      clearTimer(s.dwell);
      s.dwell = null;
    }
    s.glimpsed = true;
    s.unobserve?.();
    s.unobserve = null;
    const p = post({ op: "glimpse", sessionKey: s.chat.sessionKey, token: s.item.token }).then(
      () => true,
      (err) => {
        console.error("[bring-up] glimpse not recorded", err);
        if (s.glimpsing === p) s.glimpsing = null;
        return false;
      },
    );
    s.glimpsing = p;
    return p;
  };

  const glimpse = (s: Shown) => {
    s.dwell = null;
    if (s !== shown || s.glimpsed || s.dismissed) return;
    if (!onScreen() || !sameChat(deps.chat(), s.chat) || !s.el.isConnected) return;
    void ensureGlimpse(s);
  };

  const button = (label: string, act: string, hint: string): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "bring-up__btn";
    b.dataset.bringUp = act;
    b.textContent = label;
    b.setAttribute("aria-label", hint);
    return b;
  };

  const drawLine = (s: Shown) => {
    const { el, item } = s;
    el.replaceChildren();
    const text = document.createElement("span");
    text.className = "bring-up__text";
    const lead = document.createElement("span");
    lead.className = "bring-up__lead";
    lead.textContent = "By the way, ";
    text.append(lead, document.createTextNode(item.line));
    const acts = document.createElement("span");
    acts.className = "bring-up__acts";
    const target = openTarget(item, s.chat.area, deps.canOpenArea);
    if (target) {
      const hint =
        target.kind === "zen"
          ? "Open the mail card this is about"
          : target.kind === "zen-home"
            ? "Open Zen Mail"
            : target.kind === "task"
              ? "Open the task this is about"
              : target.kind === "decision"
                ? "Open the decision this is about"
                : "Open that area";
      // FORK 2026-12-20: a page of its own is a real link, so a long press or a right click can open it in a new tab.
      // The browser follows the link; in the phone app leave-guard.ts shows it over the chat.
      const href = targetHref(target);
      if (href) {
        const a = document.createElement("a");
        a.className = "bring-up__btn";
        a.dataset.bringUp = "open";
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = "Open";
        a.setAttribute("aria-label", hint);
        acts.append(a);
      } else {
        acts.append(button("Open", "open", hint));
      }
    }
    acts.append(
      button("Discuss", "discuss", "Discuss this in the composer"),
      button("Dismiss", "dismiss", "Mark read and dismiss"),
    );
    el.append(text, acts);
  };

  const drawDismissed = (s: Shown) => {
    s.el.replaceChildren();
    const note = document.createElement("span");
    note.className = "bring-up__text bring-up__text--done";
    note.textContent = "Dismissed.";
    s.el.append(note, button("Undo", "undo", "Undo dismiss"));
  };

  const show = (item: BringUpItem, chat: BringUpChat) => {
    const host = deps.host();
    if (!host) return;
    host.querySelectorAll(".bring-up").forEach((n) => n.remove()); // never two
    const el = document.createElement("div");
    el.className = `bring-up${deps.touch?.() ? " bring-up--touch" : ""}`;
    el.setAttribute("role", "note");
    el.setAttribute("aria-label", "By the way");
    el.dataset.bringUpToken = item.token;
    const s: Shown = {
      item,
      chat,
      el,
      glimpsed: false,
      unobserve: null,
      dwell: null,
      undoTimer: null,
      dismissed: false,
      glimpsing: null,
      acking: null,
      undoing: false,
    };
    shown = s;
    drawLine(s);
    el.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-bring-up]")?.dataset
        .bringUp;
      if (act && !onAct(s, act)) e.preventDefault(); // a line that no longer belongs here opens nothing
    });
    host.append(el);
    host.hidden = false;
    s.unobserve = observe(el, (ratio) => {
      if (s !== shown || s.glimpsed) return;
      if (ratio >= GLIMPSE_RATIO && onScreen()) {
        if (s.dwell === null) s.dwell = setTimer(() => glimpse(s), GLIMPSE_DWELL_MS);
      } else {
        stopDwell();
      }
    });
  };

  /** false: the line is stale, so a link in it must not open either. */
  const onAct = (s: Shown, act: string): boolean => {
    if (s !== shown) return false;
    // The item must still belong to the chat on screen.
    if (!sameChat(deps.chat(), s.chat)) {
      remove();
      return false;
    }
    const { item } = s;
    if (act === "open") {
      const target = openTarget(item, s.chat.area, deps.canOpenArea);
      if (!target) return false;
      void ensureGlimpse(s);
      if (target.kind === "task") deps.open.task(target.area, target.id);
      else if (target.kind === "decision") deps.open.decision(target.area, target.id);
      else if (target.kind === "area") deps.open.area?.(target.area);
      // zen, zen-home: the link itself opens the page
      else {
        const href = targetHref(target);
        if (href) deps.onOpenPage?.(href);
      }
    } else if (act === "discuss") {
      void ensureGlimpse(s);
      const d = bringUpDraft(item.line, deps.draft());
      deps.setDraft(d.text, d.caret);
    } else if (act === "dismiss" && !s.dismissed && !s.acking) {
      s.dismissed = true;
      stopDwell();
      drawDismissed(s);
      // The server takes an ack only after a glimpse: a Read before the dwell posts the glimpse first.
      const acking = ensureGlimpse(s)
        .then((seen) => {
          if (!seen) throw new Error("glimpse not recorded");
          return post({ op: "ack", sessionKey: s.chat.sessionKey, token: item.token });
        })
        .then(
          () => true,
          (err) => {
            console.error("[bring-up] dismiss not recorded", err);
            if (s.acking === acking) s.acking = null;
            if (s.undoTimer !== null) clearTimer(s.undoTimer);
            s.undoTimer = null;
            if (s === shown && s.dismissed) {
              s.dismissed = false;
              drawLine(s);
            }
            return false;
          },
        );
      s.acking = acking;
      s.undoTimer = setTimer(() => {
        s.undoTimer = null;
        // Gone only once the ack is really recorded and no Undo is on its way.
        void acking.then((done) => {
          if (done && s === shown && s.dismissed && !s.undoing && s.acking === acking) remove();
        });
      }, UNDO_MS);
    } else if (act === "undo" && s.dismissed && !s.undoing) {
      if (s.undoTimer !== null) clearTimer(s.undoTimer);
      s.undoTimer = null;
      s.undoing = true;
      const acking = s.acking;
      // An Undo before the ack landed waits for it: the server can only take back what it took.
      void (acking ?? Promise.resolve(false))
        .then((done) => {
          if (!done) return; // nothing recorded: the failed ack already put the line back
          return post({ op: "undo", sessionKey: s.chat.sessionKey, token: item.token }).then(() => {
            s.acking = null;
            if (s === shown) {
              s.dismissed = false;
              drawLine(s);
            }
          });
        })
        .catch((err) => {
          console.error("[bring-up] undo not recorded", err);
          if (s === shown) remove();
        })
        .finally(() => {
          s.undoing = false;
        });
    }
    return true;
  };

  return {
    onAnswerEnded: (sessionKey) => {
      const chat = deps.chat();
      if (chat && chat.sessionKey === sessionKey) schedule();
    },
    onChatSettled: () => {
      if (deps.chat()) schedule();
    },
    sync: () => {
      const chat = deps.chat();
      if (shown && !sameChat(chat, shown.chat)) remove();
      if (!chat) {
        clearPause();
        seq++; // an ask in flight for the chat that left is now stale
      }
    },
    now: async () => {
      const chat = stopped ? null : deps.chat();
      if (!chat) return "elsewhere";
      if (shown) {
        shown.el.scrollIntoView?.({ block: "nearest" });
        return "shown";
      }
      if (inFlight) return "none";
      clearPause();
      const mine = ++seq;
      inFlight = true;
      try {
        const item = parseOffer(await post({ op: "offer", sessionKey: chat.sessionKey }));
        if (shown) return "shown";
        if (!item || mine !== seq || !sameChat(deps.chat(), chat)) return "none";
        if (!item.redacted && item.area !== chat.area) return "none";
        show(item, chat);
        (shown as Shown | null)?.el.scrollIntoView?.({ block: "nearest" });
        return "shown";
      } catch (err) {
        console.error("[bring-up] no offer on the figure's click", err);
        return "none";
      } finally {
        inFlight = false;
      }
    },
    stop: () => {
      stopped = true;
      clearPause();
      seq++;
      remove();
    },
  };
}
