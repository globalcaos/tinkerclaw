// FORK 2026-12-26 (card t-mxw5q2yplczv s1): the first real use of a by-the-way Open of a page of ours (Zen Mail) has
// to be seen without the architect telling us. Two journal lines through the page-load report (scripts/tinker-prod-ui.mjs
// logs `[page-load] cause=btw-open <detail>`), yes/no only: no line text, no draft text, no ids.
//   step=open  over=yes|no inApp=yes|no      did the page open over the chat (the phone app) or go elsewhere
//   step=open  over=no left=yes              the page itself was being left (the fault this record exists to catch)
//   step=back  toChat=yes|no sameChat=yes|no draftKept=yes|no   when that layer closed: the chat on screen again (no
//              layer left over it), the same chat, the same draft. A layer replaced by another (showPdfReader) is toChat=no.
// On a computer the link opens a new tab, so `over=no inApp=no` is the expected open there and no back line follows.

export type BtwOpenDeps = {
  /** The chat on screen (session key), or null. Compared, never sent. */
  chatKey: () => string | null;
  /** The composer's text now. Compared, never sent. */
  draft: () => string;
  /** The page runs inside the one-window phone app. */
  inApp: () => boolean;
  /** Posts one detail line (page-load report, cause btw-open). */
  report: (detail: string) => void;
  /** A page-over layer (the PDF reader layer) is still open. */
  layerOpen: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** Calls back once when `layer` leaves the page; default MutationObserver on its parent. */
  onRemoved?: (layer: Element, cb: () => void) => void;
  /** Calls back once if the page is being left (default: window pagehide). */
  onLeave?: (cb: () => void) => void;
};

/** An Open that has not opened over the chat by then went elsewhere (a new tab, or the page left). */
export const BTW_OVER_WAIT_MS = 3_000;

export type BtwOpenLog = {
  /** By-the-way Open of a page of ours was tapped; `href` is that link (compared here, never sent). */
  opened: (href: string) => void;
  /** A page of ours was laid over the chat at `url` (leave-guard openHere). */
  over: (layer: Element, url: string) => void;
};

type Pending = {
  href: string;
  chat: string | null;
  draft: string;
  at: number;
  over: boolean;
  settled: boolean;
};

/** Path and query of an address of ours, so a relative link and the absolute navigation compare equal. */
function where(url: string): string {
  try {
    const u = new URL(url, "http://x/");
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

const yn = (b: boolean) => (b ? "yes" : "no");

function watchRemoval(layer: Element, cb: () => void): void {
  const parent = layer.parentNode;
  if (!parent) {
    cb();
    return;
  }
  const mo = new MutationObserver(() => {
    if (layer.isConnected) return;
    mo.disconnect();
    cb();
  });
  mo.observe(parent, { childList: true });
}

export function createBtwOpenLog(deps: BtwOpenDeps): BtwOpenLog {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const onRemoved = deps.onRemoved ?? watchRemoval;
  const onLeave =
    deps.onLeave ?? ((cb: () => void) => window.addEventListener("pagehide", cb, { once: true }));
  let pending: Pending | null = null;

  const send = (detail: string) => {
    try {
      deps.report(detail);
    } catch (err) {
      console.error("[btw-open] report failed", err);
    }
  };

  return {
    opened: (href) => {
      const p: Pending = {
        href: where(href),
        chat: deps.chatKey(),
        draft: deps.draft(),
        at: now(),
        over: false,
        settled: false,
      };
      pending = p;
      setTimer(() => {
        if (p.over || p.settled) return;
        p.settled = true;
        if (pending === p) pending = null;
        send(`step=open over=no inApp=${yn(deps.inApp())}`);
      }, BTW_OVER_WAIT_MS);
      onLeave(() => {
        if (p.over || p.settled) return;
        p.settled = true;
        if (pending === p) pending = null;
        send(`step=open over=no left=yes inApp=${yn(deps.inApp())}`);
      });
    },
    over: (layer, url) => {
      const p = pending;
      if (!p || p.over || p.settled || now() - p.at > BTW_OVER_WAIT_MS) return; // not a by-the-way Open
      if (where(url) !== p.href) return; // another page of ours, not the one that Open named
      p.over = true;
      send(`step=open over=yes inApp=${yn(deps.inApp())}`);
      onRemoved(layer, () => {
        p.settled = true;
        if (pending === p) pending = null;
        send(
          `step=back toChat=${yn(!deps.layerOpen())} sameChat=${yn(deps.chatKey() === p.chat)} draftKept=${yn(deps.draft() === p.draft)}`,
        );
      });
    },
  };
}
