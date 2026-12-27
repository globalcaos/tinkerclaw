import { playAudioToEnd } from "../voice-in-browser.js";
import { voiceLevel } from "../voice-level.js";
// The page side of the living butler (2026-12-22). Loaded by a dynamic import after the chat is usable, so it costs the
// first paint nothing. One canvas over the whole window that takes no clicks; one small hit area that follows his body
// (and only his body); one bubble. He lives on a free stretch of the bottom edge: the stretch is found by asking the page
// what lies under the bottom band, and any text box, button, link or text makes a column his no-go. Drawing stops when
// the tab is hidden; with "reduce motion" he stands still and only the bubble changes.
import { drawBody, restPose } from "./butler-body.js";
import {
  createDirector,
  rngOf,
  standIn,
  type Director,
  type Rect,
  type World,
} from "./butler-life.js";
import { DEFAULT_LOOKS, type ButlerLooks } from "./butler-looks.js";
import { OUTFITS, outfitFor } from "./butler-outfits.js";
import { checkScript, sentence, targetSelector, type Step, type Target } from "./butler-script.js";
import { toolById } from "./butler-tools.js";

export const BUTLER_API = "/tinker/api/butler";

export type ButlerArea = { id: string; name: string; icon: string };
/** An open decision of the area on screen, as the page's pending panel holds it. */
export type ButlerPending = { id: string; title: string; before: string | null };
/** What the page's "By the way" line did on a click: a line is under the chat now, nothing to bring up, or this
 *  is not a mega-chat. */
export type ByTheWay = "shown" | "none" | "elsewhere";
export type ButlerDeps = {
  fetch: typeof fetch;
  headers: () => Record<string, string>;
  area: () => ButlerArea;
  /** The open decisions of the area on screen (the pending panel's live list). */
  pending?: () => readonly ButlerPending[];
  /** Ask the page's own "By the way" line for its matter now (bring-up.ts). */
  byTheWay?: () => Promise<ByTheWay>;
  /** Open one decision card of the panel, where he can answer it. */
  openDecision?: (area: string, id: string) => void;
  /** How he looks now (the ⚙ card's choices); read every frame, so a change shows at once. */
  looks?: () => ButlerLooks;
};
export type ButlerStage = {
  stop: () => void;
  /** the architect asked to be shown something on the screen, in his words. False when nothing on screen matches. */
  show: (words: string) => boolean;
};

const BLOCK =
  "textarea,input,select,button,a,label,summary,[contenteditable=''],[contenteditable='true'],[role='button'],[role='textbox'],[role='tab'],[role='menuitem'],img,svg,video,canvas,iframe";
/** What takes a click made on him (the page stays usable under him): real controls only. A picture, an icon or a
 *  chart under him is not a control, so the click is his (s10); an icon inside a button still finds the button. */
export const CLICK_THROUGH =
  "textarea,input,select,button,a,label,summary,[contenteditable=''],[contenteditable='true'],[role='button'],[role='textbox'],[role='tab'],[role='menuitem'],iframe";
const SAMPLE_PX = 16;
const SPAN_EVERY_MS = 3000;
const PLAYED_KEY = "butler:played:";
const ACK_KEY = "butler:urgent-ack:";
/** A decision is urgent in the last two hours before its closing time (s9). */
export const URGENT_LEAD_MS = 2 * 3_600_000;

/** The urgent decision, if any: open, not acknowledged, closing within the lead (and not yet closed). Pure. */
export function urgentOf(
  items: readonly ButlerPending[],
  nowMs: number,
  acked: (key: string) => boolean,
): ButlerPending | null {
  let best: ButlerPending | null = null;
  let bestAt = Infinity;
  for (const it of items) {
    const at = it.before ? Date.parse(it.before) : NaN;
    if (!Number.isFinite(at) || at <= nowMs || at - nowMs > URGENT_LEAD_MS) continue;
    if (acked(ackKey(it))) continue;
    if (at < bestAt) {
      best = it;
      bestAt = at;
    }
  }
  return best;
}
export function ackKey(it: ButlerPending): string {
  return `${it.id}|${it.before ?? ""}`;
}
const INPUT = ".chat-input";
const OUTLINE_MS = 12_000;
/** Below this width the page is a phone. */
const PHONE_W = 700;
/** He sleeps until this long after the last key or text change (dictation included). */
export const QUIET_MS = 5000;
/** On a phone he comes back this long after the box lost focus and the keyboard went down. */
export const BACK_MS = 1200;

/** the architect is writing: a key or a change of the text less than QUIET_MS ago, or a draft in the focused box. Pure. */
export function typingNow(sinceInputMs: number, draftFocused: boolean): boolean {
  return draftFocused || sinceInputMs < QUIET_MS;
}
/** The phone's keyboard is up: the window or the visual viewport is clearly shorter than the tallest seen. Pure. */
export function keyboardUp(innerH: number, tallestH: number, viewportH: number | null): boolean {
  return tallestH - innerH > 120 || (viewportH !== null && innerH - viewportH > 120);
}

/** Words folded for matching: lower case, no accents, punctuation as spaces. */
export function foldWords(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
/** How well one of an element's names matches what the architect asked for: 3 equal, 2 starts with, 1 contains, 0 not. */
export function matchScore(want: string, names: readonly string[]): number {
  let best = 0;
  for (const n of names) {
    if (!n) continue;
    if (n === want) return 3;
    if (n.startsWith(want) || (want.startsWith(n) && n.length >= 3)) best = Math.max(best, 2);
    else if (n.includes(want)) best = Math.max(best, 1);
  }
  return best;
}

/** Dusk and night where the page is: 19:00 to 07:00 local time. */
export function duskNow(d = new Date()): boolean {
  const h = d.getHours();
  return h >= 19 || h < 7;
}

/** Where his feet stand. On a desktop the window's bottom edge; on a phone (under 700 px) the
 *  bottom is the text box, so he stands on the top edge of the input row and never over it. */
export function floorAt(winW: number, winH: number, inputTop: number | null): number {
  if (winW < 700 && inputTop !== null && inputTop > winH * 0.4 && inputTop <= winH)
    return inputTop - 3;
  return winH - 3;
}

/** Free stretches of the bottom band from a list of blocked columns. Pure, for tests. */
export function freeSpans(
  width: number,
  blocked: readonly boolean[],
  step: number,
): [number, number][] {
  const out: [number, number][] = [];
  let start = -1;
  for (let i = 0; i <= blocked.length; i++) {
    const free = i < blocked.length && !blocked[i];
    if (free && start < 0) start = i;
    if (!free && start >= 0) {
      out.push([start * step, Math.min(width, i * step)]);
      start = -1;
    }
  }
  return out;
}
/** The stretch to live on: the one he stands in if wide enough, else the widest; null when none fits him. */
/** The bubble's spot: the candidate with the least page text under it; on a tie, the earlier one. */
export function pickSpot(costs: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < costs.length; i++) if (costs[i] < costs[best]) best = i;
  return best;
}

/** Where his centre may stand inside a free stretch: half his width in from each end, so no part of him stands over
 *  the control beside it (2026-12-24: in the Zen look he stood half over Send). Null when he does not fit. */
export function standingRoom(
  span: readonly [number, number] | null,
  half: number,
): [number, number] | null {
  if (!span || span[1] - span[0] < 2 * half) return null;
  return [span[0] + half, span[1] - half];
}

export function pickSpan(
  spans: readonly [number, number][],
  x: number,
  need: number,
  avoid: number | null = null,
): [number, number] | null {
  const wide = spans.filter(([a, b]) => b - a >= need);
  if (!wide.length) return null;
  const inside = wide.find(([a, b]) => x >= a && x <= b);
  if (inside) return inside;
  if (avoid === null) return wide.reduce((m, s) => (s[1] - s[0] > m[1] - m[0] ? s : m));
  // Dropped over text while he keeps away from a spot: the nearest free floor on his own side of it, so he never
  // walks back across the spot he was taken from to reach the widest stretch.
  const entry = ([a, b]: readonly [number, number]) => Math.max(a, Math.min(b, x));
  const mine = wide.filter((s) => entry(s) < avoid === x < avoid);
  const pool = mine.length ? mine : wide;
  return pool.reduce((m, s) => (Math.abs(entry(s) - x) < Math.abs(entry(m) - x) ? s : m));
}

/** The boxes of an element's own words (not its whole box: a wide strip with one centred line is mostly free). */
function ownTextRects(el: Element): DOMRect[] {
  const rects: DOMRect[] = [];
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType !== 3 || !(n.textContent ?? "").trim()) continue;
    const r = document.createRange();
    r.selectNodeContents(n);
    rects.push(...Array.from(r.getClientRects()));
  }
  return rects;
}
const TEXT_PAD = 6;
function overText(el: Element, x: number, y: number, cache: Map<Element, DOMRect[]>): boolean {
  let rects = cache.get(el);
  if (!rects) cache.set(el, (rects = ownTextRects(el)));
  return rects.some(
    (r) =>
      x >= r.left - TEXT_PAD &&
      x <= r.right + TEXT_PAD &&
      y >= r.top - TEXT_PAD &&
      y <= r.bottom + TEXT_PAD,
  );
}

export function startButler(deps: ButlerDeps): ButlerStage {
  const reducedQ = matchMedia("(prefers-reduced-motion: reduce)");
  const canvas = document.createElement("canvas");
  canvas.id = "butler-canvas";
  canvas.setAttribute("aria-hidden", "true");
  // Above the page panels (z-index ≤ 80), below every menu and dialog (≥ 900).
  canvas.style.cssText = "position:fixed;left:0;top:0;pointer-events:none;z-index:85";
  const hit = document.createElement("div");
  hit.id = "butler-hit";
  hit.title = "Jarvis";
  hit.setAttribute("role", "img");
  hit.setAttribute("aria-label", "Jarvis");
  // His body takes the pointer so the architect can pick him up (2026-12-23): no scroll, no text selection, no focus change
  // under a drag. A plain click is handed on to the control under him (or pokes him), so the page stays clickable.
  hit.style.cssText =
    "position:fixed;left:0;top:0;width:0;height:0;z-index:86;pointer-events:auto;touch-action:none;" +
    "user-select:none;-webkit-user-select:none;cursor:grab";
  const bubble = document.createElement("div");
  let bubbleSource = "";
  bubble.id = "butler-bubble";
  bubble.setAttribute("role", "status");
  bubble.style.cssText =
    "position:fixed;left:0;top:0;z-index:86;pointer-events:none;max-width:230px;padding:5px 9px;border-radius:10px;" +
    "background:#fbf5e6;color:#3b2a1a;border:1px solid #c9a978;box-shadow:0 2px 6px rgba(60,40,20,.22);" +
    "font:500 12px/1.35 system-ui,sans-serif;opacity:0;transition:opacity .25s;white-space:normal";
  document.body.append(canvas, hit, bubble);
  const ctx = canvas.getContext("2d")!;

  let width = 0;
  let height = 0;
  let dpr = 1;
  const fit = () => {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    // Pixels from innerHeight: inside the phone app's WebView every vh unit is 0 (phone-mode.ts, syncPhoneVh).
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  fit();
  // About 84 px tall on a desktop, 56 px on a phone.
  const scaleNow = () => (width < 700 ? 0.8 : 1.2);

  // ── what lies under the bottom band ──
  let spans: [number, number][] = [];
  let spansAt = -Infinity;
  let lastBoxTop: number | null = null;
  const own = new Set<Element>([canvas, hit, bubble]);
  let floorY = height - 3;
  function inputTop(): number | null {
    let top: number | null = null;
    for (const el of document.querySelectorAll(".chat-input")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && (top === null || r.top < top)) top = r.top;
    }
    return top;
  }
  function spansOn(floor: number, sc: number): [number, number][] {
    // Up to his full height (about 90 x scale): a control at his head counts as much as one at his feet.
    const rows = [5, 31, 59, 85].map((d) => floor - d * sc);
    const blocked: boolean[] = [];
    hit.style.pointerEvents = "none";
    const texts = new Map<Element, DOMRect[]>();
    for (let x = SAMPLE_PX / 2; x < width; x += SAMPLE_PX) {
      let b = false;
      for (const y of rows) {
        const el = document.elementFromPoint(x, y);
        if (!el || own.has(el)) continue;
        if (el.closest(BLOCK) || overText(el, x, y, texts)) {
          b = true;
          break;
        }
      }
      blocked.push(b);
    }
    hit.style.pointerEvents = "auto";
    return freeSpans(width, blocked, SAMPLE_PX);
  }
  function measureSpans() {
    const sc = scaleNow();
    // While he holds or climbs the ladder the floor stays put, so body and ladder share one base.
    if (director.look.tool || director.look.lift > 0) {
      spans = spansOn(floorY, sc);
      return;
    }
    const top = inputTop();
    floorY = floorAt(width, height, top);
    spans = spansOn(floorY, sc);
    // A desktop page whose bottom edge has no stretch wide enough for him: he stands on top of the input row instead.
    const roomy = spans.some(([a, b]) => b - a >= 80 * sc);
    if (!roomy && width >= 700 && top !== null && top > height * 0.4 && top < height - 20) {
      floorY = top - 3;
      spans = spansOn(floorY, sc);
    }
  }

  // ── the architect's presence ──
  let pointer: { x: number; y: number } | null = null;
  let activeAt = performance.now();
  let bodyBox: { x: number; y: number; w: number; h: number } | null = null;
  const onBody = (x: number, y: number) =>
    Boolean(
      bodyBox &&
      x >= bodyBox.x &&
      x <= bodyBox.x + bodyBox.w &&
      y >= bodyBox.y &&
      y <= bodyBox.y + bodyBox.h,
    );
  let holding = false;
  const onMove = (e: PointerEvent) => {
    pointer = { x: e.clientX, y: e.clientY };
    activeAt = performance.now();
    const over = onBody(e.clientX, e.clientY);
    if (over !== holding) director.hold((holding = over));
  };
  const onTap = (e: MouseEvent) => {
    const t = e.target instanceof Element ? e.target : null;
    if (t === hit) return;
    if (onBody(e.clientX, e.clientY) && !t?.closest(BLOCK)) director.poke();
  };
  // ── picked up by the architect: a press on him that moves more than DRAG_PX is a drag, less is a click ──
  const DRAG_PX = 6;
  let press: {
    id: number;
    x0: number;
    y0: number;
    fx: number;
    fy: number;
    dragging: boolean;
  } | null = null;
  let noClickUntil = 0;
  const onDown = (e: PointerEvent) => {
    if (e.button > 0 || press || reducedQ.matches) return;
    // No focus change, no text selection, no scroll: the prompt box keeps its focus and its letters.
    e.preventDefault();
    try {
      hit.setPointerCapture(e.pointerId);
    } catch {
      /* a synthetic event has no capture; the window listeners still follow it */
    }
    const look = director.look;
    press = {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      fx: look.x,
      fy: floorY - look.lift - look.hop,
      dragging: false,
    };
  };
  const onDrag = (e: PointerEvent) => {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x0;
    const dy = e.clientY - press.y0;
    if (!press.dragging) {
      if (Math.hypot(dx, dy) < DRAG_PX) return;
      press.dragging = true;
      hit.style.cursor = "grabbing";
      director.grab();
    }
    director.drag(press.fx + dx, press.fy + dy);
  };
  const onUp = (e: PointerEvent) => {
    if (!press || e.pointerId !== press.id) return;
    const was = press.dragging;
    press = null;
    hit.style.cursor = "grab";
    if (was) {
      noClickUntil = performance.now() + 400;
      director.drop();
    }
  };
  // Lost pointer (a cancel, the window losing focus): whatever he was doing in the air, he lands.
  const onLost = () => {
    if (press?.dragging) director.drop();
    press = null;
    hit.style.cursor = "grab";
  };
  const onHitClick = (e: MouseEvent) => {
    if (performance.now() < noClickUntil) return;
    // The control under him gets the click; elsewhere on him, he stands up and repeats his news.
    hit.style.pointerEvents = "none";
    const under = document.elementFromPoint(e.clientX, e.clientY);
    hit.style.pointerEvents = "auto";
    const ctl =
      under && !own.has(under) ? (under.closest(CLICK_THROUGH) as HTMLElement | null) : null;
    if (ctl) {
      if (
        ctl.matches(
          "textarea,input,select,[contenteditable=''],[contenteditable='true'],[role='textbox']",
        )
      )
        ctl.focus();
      ctl.click();
      return;
    }
    // He stands and waves at once; then the "By the way" (s10): the page's line, else the decision that waits.
    director.poke();
    void clicked();
  };
  hit.addEventListener("pointerdown", onDown);
  hit.addEventListener("click", onHitClick);
  window.addEventListener("pointermove", onDrag, { passive: true });
  window.addEventListener("pointerup", onUp, { passive: true });
  window.addEventListener("pointercancel", onLost, { passive: true });
  hit.addEventListener("lostpointercapture", (e) => {
    if (press && e.pointerId === press.id && press.dragging) onLost();
  });
  window.addEventListener("blur", onLost);
  const onActive = () => {
    activeAt = performance.now();
  };
  // Writing: keys and changes in a text field, and any change of the box's text (dictation writes it from code).
  let inputAt = -Infinity;
  let boxText = "";
  const editable = (el: EventTarget | null): boolean =>
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement &&
      !["checkbox", "radio", "button", "submit", "range", "color", "file"].includes(el.type)) ||
    (el instanceof HTMLElement && el.isContentEditable);
  const onKey = (e: KeyboardEvent) => {
    activeAt = performance.now();
    if (editable(e.target)) inputAt = activeAt;
  };
  const onInput = (e: Event) => {
    if (editable(e.target)) inputAt = performance.now();
  };
  function writing(): { typing: boolean; focused: boolean } {
    let text = "";
    for (const ta of document.querySelectorAll<HTMLTextAreaElement>(`${INPUT} textarea`))
      text += ta.value;
    if (text !== boxText) {
      boxText = text;
      inputAt = performance.now();
    }
    const el = document.activeElement;
    const focused = editable(el);
    const draft =
      focused && el instanceof Element && el.closest(INPUT) !== null && text.trim() !== "";
    return { typing: typingNow(performance.now() - inputAt, draft), focused };
  }
  let writingNow = { typing: false, focused: false };
  // On a phone: hidden (not asleep) while he writes or the keyboard is up; back BACK_MS after, at the floor.
  let tallest = { w: 0, h: 0 };
  let veiledUntil = 0;
  let veiled = false;
  function veil(now: number) {
    const phone = width < PHONE_W;
    if (tallest.w !== width) tallest = { w: width, h: height };
    tallest.h = Math.max(tallest.h, height);
    const vv = window.visualViewport ? window.visualViewport.height : null;
    if (phone && (writingNow.typing || writingNow.focused || keyboardUp(height, tallest.h, vv)))
      veiledUntil = now + BACK_MS;
    const want = now < veiledUntil;
    if (want === veiled) return;
    veiled = want;
    if (veiled) {
      // At once, no fade: nothing of him may show while the keyboard rises.
      for (const el of [canvas, bubble, outline]) {
        el.style.transition = "none";
        el.style.opacity = "0";
      }
      hit.style.width = "0px";
    } else {
      // The keyboard has settled: measure the floor again before he fades back in.
      spansAt = -Infinity;
      bubble.style.transition = outline.style.transition = "opacity .25s";
      canvas.style.transition = "opacity .6s";
      canvas.style.opacity = "1";
    }
  }
  window.addEventListener("pointermove", onMove, { passive: true });
  window.addEventListener("keydown", onKey, { passive: true });
  document.addEventListener("input", onInput, { capture: true, passive: true });
  window.addEventListener("click", onTap, { passive: true });
  window.addEventListener("wheel", onActive, { passive: true });
  window.addEventListener("touchstart", onActive, { passive: true });

  // The first match that is drawn on screen: a phone page keeps the hidden desktop tab bar.
  const shown = (t: Target): DOMRect | null => {
    for (const el of document.querySelectorAll(targetSelector(t))) {
      const r = el.getBoundingClientRect();
      if (
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > 0 &&
        r.top < height &&
        r.right > 0 &&
        r.left < width
      )
        return r;
    }
    return null;
  };
  const onPage = (t: Target): boolean => shown(t) !== null;
  const rectOf = (t: Target): Rect | null => {
    const r = shown(t);
    return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
  };

  let area = deps.area();
  const looksNow = (): ButlerLooks => deps.looks?.() ?? DEFAULT_LOOKS;
  /** The clothes: pinned by the look, else the open area's. */
  const outfitNow = (): string => {
    const pinned = looksNow().clothes;
    return pinned !== "area" && Object.hasOwn(OUTFITS, pinned) ? pinned : outfitFor(area.id).id;
  };
  const director: Director = createDirector(rngOf((Date.now() ^ (Math.random() * 1e9)) >>> 0), {
    x: width * 0.72,
    outfit: outfitNow(),
  });
  const world = (): World => {
    const sc = scaleNow();
    return {
      floor: floorY,
      span: standingRoom(
        pickSpan(spans, director.look.x, 80 * sc, director.awayFrom()),
        standIn(sc),
      ),
      scale: sc,
      width,
      pointer,
      idleMs: performance.now() - activeAt,
      rectOf,
      outfit: outfitNow(),
      area: { name: area.name, icon: area.icon },
      typing: writingNow.typing,
      voice: voiceLevel(),
      dark: duskNow(),
      urgent: urgentNow() !== null,
    };
  };

  // ── something urgent (s9): an open decision of this area that closes within two hours ──
  const acked = (key: string) => {
    try {
      return localStorage.getItem(ACK_KEY + key) !== null;
    } catch {
      return false;
    }
  };
  let urgent: ButlerPending | null = null;
  let urgentAt = -Infinity;
  function urgentNow(): ButlerPending | null {
    const t = performance.now();
    if (t - urgentAt > 5000) {
      urgentAt = t;
      try {
        urgent = deps.pending ? urgentOf(deps.pending(), Date.now(), acked) : null;
      } catch (err) {
        console.error("[butler] pending not read", err);
        urgent = null;
      }
    }
    return urgent;
  }

  // ── a click on him (s10): the "By the way" line under the chat; else the area's open decisions ──
  let clicking = false;
  async function clicked(): Promise<void> {
    if (clicking) return;
    clicking = true;
    try {
      urgentAt = -Infinity; // read fresh: the cache may hold the area he just left
      const u = urgentNow();
      const from = area.id;
      const said = deps.byTheWay
        ? await deps.byTheWay().catch((err) => {
            console.error("[butler] by the way failed", err);
            return "none" as const;
          })
        : "none";
      // Meanwhile the page may have gone, the area changed, or he started typing: then nothing more happens.
      if (stopped || area.id !== from || writingNow.typing) return;
      if (said === "shown") {
        director.tell("By the way · it is under the chat");
        return;
      }
      if (u && deps.openDecision) {
        // Seen now: the hop stops for this decision (and comes back if its closing time changes).
        try {
          localStorage.setItem(ACK_KEY + ackKey(u), String(Date.now()));
        } catch {}
        urgentAt = -Infinity;
        deps.openDecision(area.id, u.id);
        director.tell("By the way · this one closes soon");
        return;
      }
      const open = deps.pending?.() ?? [];
      if (open.length && deps.openDecision) {
        deps.openDecision(area.id, open[0].id);
        director.tell(
          open.length > 1
            ? `${open.length} decisions wait for you here`
            : "A decision waits for you here",
        );
        return;
      }
      director.tell("Nothing waits for you here");
    } finally {
      clicking = false;
    }
  }

  // ── show: the architect asked where something is ──
  const SHOWABLE =
    "button,a,summary,label,h1,h2,h3,h4,[role='tab'],[role='button'],[role='menuitem'],[data-area-id],[data-tasks-card],[data-pending-id],[title],[aria-label]";
  let showSeq = 0;
  const outline = document.createElement("div");
  outline.id = "butler-outline";
  outline.setAttribute("aria-hidden", "true");
  outline.style.cssText =
    "position:fixed;left:0;top:0;width:0;height:0;z-index:86;pointer-events:none;border:2px solid #d4a017;" +
    "border-radius:7px;box-shadow:0 0 0 3px rgba(212,160,23,.28),0 0 14px rgba(212,160,23,.45);opacity:0;" +
    "transition:opacity .25s";
  document.body.append(outline);
  own.add(outline);
  let outlined: { el: Element; until: number; words: string; id: string } | null = null;
  // Drawn where the architect can see it: at its middle, or left or right of it, nothing of the page lies on top (2026-12-23:
  // on a phone the closed tool sheet's "New mega-chat" button sat under the chat text, and he pointed at the text).
  function onTop(el: Element, r: DOMRect): boolean {
    for (const fx of [0.5, 0.2, 0.8]) {
      const x = Math.min(width - 1, Math.max(1, r.left + r.width * fx));
      const y = Math.min(height - 1, Math.max(1, r.top + r.height / 2));
      const hit = document.elementFromPoint(x, y);
      if (!hit || own.has(hit) || hit === el || el.contains(hit) || hit.contains(el)) return true;
    }
    return false;
  }
  function findByWords(words: string): Element | null {
    const want = foldWords(words);
    if (!want) return null;
    let best: Element | null = null;
    let bestScore = 0;
    let bestArea = Infinity;
    for (const el of document.querySelectorAll(SHOWABLE)) {
      if (own.has(el) || el.closest(".messages, #messages, " + INPUT)) continue;
      const r = el.getBoundingClientRect();
      if (
        r.width <= 0 ||
        r.height <= 0 ||
        r.bottom <= 0 ||
        r.top >= height ||
        r.right <= 0 ||
        r.left >= width ||
        !onTop(el, r)
      )
        continue;
      const names = [
        foldWords(el.getAttribute("aria-label")),
        foldWords(el.getAttribute("title")),
        foldWords((el as HTMLElement).innerText?.slice(0, 160)),
      ];
      const score = matchScore(want, names);
      const sz = r.width * r.height;
      if (score > bestScore || (score > 0 && score === bestScore && sz < bestArea)) {
        best = el;
        bestScore = score;
        bestArea = sz;
      }
    }
    return best;
  }
  // The page may redraw the thing while he points at it (a tab strip, a panel): find it again by its words and tag
  // the new element, so his ladder and the outline follow it. The outline stays while he carries, climbs or points.
  function keepShown(now: number) {
    if (!outlined) return;
    if (!outlined.el.isConnected) {
      const again = findByWords(outlined.words);
      if (again) {
        again.setAttribute("data-butler-show-id", outlined.id);
        outlined.el = again;
      }
    }
    const look = director.look;
    if (look.act === "show" && (look.tool || look.lift > 0 || look.pose.point))
      outlined.until = Math.max(outlined.until, now + 1500);
  }
  function placeOutline() {
    if (!outlined) return;
    keepShown(performance.now());
    const r = outlined.el.isConnected ? outlined.el.getBoundingClientRect() : null;
    if (!r || performance.now() > outlined.until || r.width <= 0) {
      outlined = null;
      outline.style.opacity = "0";
      return;
    }
    outline.style.transform = `translate(${Math.round(r.left - 4)}px,${Math.round(r.top - 4)}px)`;
    outline.style.width = `${Math.round(r.width + 8)}px`;
    outline.style.height = `${Math.round(r.height + 8)}px`;
    outline.style.opacity = veiled ? "0" : "1";
  }
  function show(words: string): boolean {
    const text = words.replace(/\s+/g, " ").trim().slice(0, 60);
    if (!text) return false;
    const el = findByWords(text);
    if (!el) {
      outlined = null;
      outline.style.opacity = "0";
      const miss = `I cannot see “${text}” on this screen`;
      director.tell(miss);
      if (reducedQ.matches) {
        stillText = { text: miss, until: performance.now() + 8000 };
        drawStill();
      }
      return false;
    }
    const id = String(++showSeq);
    for (const old of document.querySelectorAll("[data-butler-show-id]"))
      old.removeAttribute("data-butler-show-id");
    el.setAttribute("data-butler-show-id", id);
    outlined = { el, until: performance.now() + OUTLINE_MS, words: text, id };
    placeOutline();
    if (reducedQ.matches) {
      stillText = { text: `Here: ${text}`, until: performance.now() + 8000 };
      drawStill();
    } else director.show({ kind: "show", id }, `Here: ${text}`);
    return true;
  }

  // ── the prepared script ──
  let script: { made: number; areas: Record<string, unknown> } | null = null;
  let scriptAt = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];
  async function loadScript(): Promise<void> {
    if (stopped) return;
    scriptAt = Date.now();
    try {
      const r = await deps.fetch(BUTLER_API, { headers: deps.headers() });
      if (!r.ok) throw new Error(`butler ${r.status}`);
      const d = (await r.json()) as {
        script?: { made?: number; areas?: Record<string, unknown> } | null;
      };
      script =
        d.script && typeof d.script.made === "number"
          ? { made: d.script.made, areas: d.script.areas ?? {} }
          : null;
    } catch (err) {
      console.error("[butler] script not loaded", err);
    }
  }
  function playedKey(id: string) {
    return PLAYED_KEY + id;
  }
  function maybePlay(tries = 0): void {
    if (stopped || !script) return;
    const raw = script.areas[area.id] as { made?: number } | undefined;
    if (!raw) return;
    const made = typeof raw.made === "number" ? raw.made : script.made;
    let seen = 0;
    try {
      seen = Number(localStorage.getItem(playedKey(area.id)) ?? 0);
    } catch {}
    if (seen >= made) return;
    const checked = checkScript(raw, onPage, { kind: "area", id: area.id });
    // A panel may still be drawing: try again three times before the script is dropped.
    if (!checked && tries < 3) {
      const at = area.id;
      timers.push(setTimeout(() => area.id === at && maybePlay(tries + 1), 2000));
      return;
    }
    try {
      localStorage.setItem(playedKey(area.id), String(made));
    } catch {}
    if (!checked) {
      console.info("[butler] script dropped: unknown act or a target not on the page", area.id);
      return;
    }
    // Seen up to the script's own time, so a change made after it is still news next time.
    void deps
      .fetch(BUTLER_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...deps.headers() },
        body: JSON.stringify({ seen: area.id, made }),
      })
      .catch((err) => console.error("[butler] seen not kept", err));
    // Never the ladder, a walk or a point by himself (the owner's orders, 2026-12-22 18:43 and 2026-12-23 07:53): the
    // prepared thought is said where he stands.
    const first = checked.steps.find((s) => s.say);
    if (!first?.say) return;
    if (reducedQ.matches) showStill(first);
    else director.tell(sentence(first.say, area));
  }
  let stillText: { text: string; until: number } | null = null;
  function showStill(step: Step) {
    if (step.say) stillText = { text: sentence(step.say, area), until: performance.now() + 8000 };
    drawStill();
  }

  // ── drawing ──
  let last = 0;
  let raf = 0;
  let stopped = false;
  let box: { x: number; y: number; w: number; h: number } | null = null;
  const stats = { frames: 0, drawMs: 0 };
  // How much page text a box would cover: a 5 x 3 grid of points, each counted when the first thing under it (not
  // his own drawing) holds text of its own or is a control. Asked a few times a second, never every frame.
  const TEXTY = /^(INPUT|TEXTAREA|BUTTON|SELECT|IMG|SVG)$/;
  function textUnder(x: number, y: number, w: number, h: number): number {
    let n = 0;
    for (let i = 1; i <= 5; i++)
      for (let j = 1; j <= 3; j++) {
        for (const e of document.elementsFromPoint(x + (w * i) / 6, y + (h * j) / 4)) {
          if (own.has(e) || e === document.body || e === document.documentElement) continue;
          const texty =
            TEXTY.test(e.tagName.toUpperCase()) ||
            [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent!.trim() !== "");
          if (texty) n++;
          if (texty || getComputedStyle(e).backgroundColor !== "rgba(0, 0, 0, 0)") break;
        }
      }
    return n;
  }
  let spot = { key: "", at: -Infinity, x: 0, y: 0 };

  function clearLast() {
    if (box) ctx.clearRect(box.x - 6, box.y - 6, box.w + 12, box.h + 12);
    box = null;
  }
  function paint(look = director.look) {
    const t0 = performance.now();
    clearLast();
    placeOutline();
    if (look.hidden) {
      bodyBox = null;
      hit.style.width = "0px";
      bubble.style.opacity = "0";
      return;
    }
    const sc = scaleNow();
    const floor = floorY;
    const base = floor - look.lift - look.hop;
    let x0 = look.x - 40 * sc;
    let x1 = look.x + 40 * sc;
    let y0 = base - 90 * sc;
    let y1 = floor + 8;
    const held = look.tool ? toolById(look.tool.id) : null;
    if (look.tool) {
      const s = look.tool.state;
      if (!held?.front) held?.draw(ctx, s, sc);
      const a = (1 - s.upright) * (Math.PI / 2) * s.facing;
      const ex = s.x + Math.sin(a) * s.length;
      const ey = s.y - Math.cos(a) * s.length;
      x0 = Math.min(x0, s.x - 16 * sc, ex - 8);
      x1 = Math.max(x1, s.x + 16 * sc, ex + 8);
      y0 = Math.min(y0, ey - 8);
    }
    const outfit = OUTFITS[look.outfit] ?? OUTFITS.butler;
    const b = drawBody(
      ctx,
      look.pose,
      outfit,
      look.x,
      base,
      sc,
      look.lift === 0 && look.hop === 0,
      looksNow(),
    );
    if (look.tool && held?.front) held.draw(ctx, look.tool.state, sc);
    x0 = Math.min(x0, b.x);
    x1 = Math.max(x1, b.x + b.w);
    y0 = Math.min(y0, b.y);
    if (look.zzz > 0) {
      ctx.save();
      ctx.globalAlpha = look.zzz * (0.6 + 0.4 * Math.sin(performance.now() / 600));
      ctx.fillStyle = "#6b5a8c";
      ctx.font = `600 ${Math.round(11 * sc)}px system-ui,sans-serif`;
      // Lying (he sleeps while the architect types): the Z stay still, low over him.
      const lying = look.pose.lie > 0.5;
      if (lying) ctx.globalAlpha = look.zzz * 0.75;
      const k = lying ? 0.3 : (performance.now() / 1800) % 1;
      const low = look.pose.lie * 30 * sc;
      ctx.fillText("z", look.x + 9 * sc, floor - look.lift - 48 * sc + low - k * 10 * sc);
      ctx.font = `600 ${Math.round(14 * sc)}px system-ui,sans-serif`;
      ctx.fillText("Z", look.x + 15 * sc, floor - look.lift - 60 * sc + low - k * 10 * sc);
      ctx.restore();
    }
    if (look.alert > 0) {
      // The quiet sign of s9: a small red "!" over him, the only sign while the architect types.
      const ax = look.x + (look.pose.lie > 0 ? 22 * sc : 0);
      const ay = Math.min(b.y, base - 20 * sc) - 10 * sc;
      ctx.save();
      ctx.fillStyle = "#c0392b";
      ctx.beginPath();
      ctx.arc(ax, ay, 7 * sc, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.font = `700 ${Math.round(11 * sc)}px system-ui,sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("!", ax, ay + 0.5);
      ctx.restore();
      y0 = Math.min(y0, ay - 9 * sc);
    }
    if (look.puff > 0) {
      ctx.save();
      ctx.globalAlpha = look.puff * 0.7;
      ctx.fillStyle = "#f3ead6";
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * Math.PI * 2;
        const r = (26 + (1 - look.puff) * 14) * sc;
        ctx.beginPath();
        ctx.arc(
          look.x + Math.cos(a) * r,
          floor - 34 * sc + Math.sin(a) * r * 0.9,
          5 * sc * look.puff + 2,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
      ctx.restore();
      x0 = Math.min(x0, look.x - 48 * sc);
      x1 = Math.max(x1, look.x + 48 * sc);
    }
    box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    if (veiled) {
      bodyBox = null;
      hit.style.width = "0px";
      bubble.style.opacity = "0";
      stats.frames++;
      stats.drawMs += performance.now() - t0;
      return;
    }
    // The hit area: his body, wherever he is (on the ladder or in the architect's hand too), so he can be picked up.
    // Walking side-on he is 13-24 px wide, too thin to catch while he moves: at least 32 px for a mouse, 44 px
    // for a finger, centred on him (a plain click on that edge still goes to the control under it).
    const feet = floor - look.lift;
    bodyBox = { x: b.x + 4, y: b.y + 4, w: b.w - 8, h: feet - b.y - 6 };
    const grabW = Math.max(
      b.w - 8,
      innerWidth < PHONE_W || matchMedia("(pointer: coarse)").matches ? 44 : 32,
    );
    hit.style.transform = `translate(${Math.round(b.x + b.w / 2 - grabW / 2)}px,${Math.round(b.y + 4)}px)`;
    hit.style.width = `${Math.max(0, Math.round(grabW))}px`;
    hit.style.height = `${Math.max(0, Math.round(feet - b.y - 6))}px`;
    const say =
      look.bubble ?? (stillText && performance.now() < stillText.until ? stillText : null);
    if (say) {
      // Compare the source so a translated bubble stays in the reader's language between frames.
      if (bubbleSource !== say.text) {
        bubbleSource = say.text;
        bubble.textContent = say.text;
      }
      const bw = bubble.offsetWidth;
      const bh = bubble.offsetHeight;
      const up = look.lift > 0;
      const key = `${say.text}|${Math.round(look.x / 24)}|${Math.round(look.lift / 24)}`;
      const t = performance.now();
      if (key !== spot.key || t - spot.at > 300) {
        // On the ladder the card is beside his head: first try the other side at head height, then lower on that
        // side, then above him, then under the card's side. On the floor: above his head, then either side.
        const head = floor - look.lift - 70 * sc;
        const away = Math.sin(look.pose.yaw) > 0 ? -1 : 1;
        const side = (d: number) => (d < 0 ? look.x - 22 * sc - bw : look.x + 22 * sc);
        const cands: [number, number][] = up
          ? [
              [side(away), head - bh / 2],
              [side(away), head + 34 * sc],
              [look.x - bw / 2, floor - look.lift - 104 * sc - bh],
              [side(-away), head + 52 * sc],
            ]
          : [
              [look.x - bw / 2, floor - 84 * sc - bh],
              [side(-1), floor - 64 * sc - bh],
              [side(1), floor - 64 * sc - bh],
            ];
        const fitted = cands.map(([x, y]) => [
          Math.max(6, Math.min(width - bw - 6, x)),
          Math.max(6, Math.min(floorY - bh - 3, y)),
        ]);
        const i = pickSpot(fitted.map(([x, y]) => textUnder(x, y, bw, bh)));
        spot = { key, at: t, x: fitted[i][0], y: fitted[i][1] };
      }
      const bx = spot.x;
      const by = spot.y;
      bubble.style.transform = `translate(${Math.round(bx)}px,${Math.round(by)}px)`;
      bubble.style.opacity = "1";
    } else if (bubble.style.opacity !== "0") {
      bubble.style.opacity = "0";
    }
    stats.frames++;
    stats.drawMs += performance.now() - t0;
  }
  function drawStill() {
    if (stopped) return;
    const now = performance.now();
    writingNow = writing();
    veil(now);
    if (now - spansAt > 300) {
      measureSpans();
      spansAt = now;
    }
    const w = world();
    const look = director.look;
    look.hidden = !w.span;
    if (w.span) look.x = Math.max(w.span[0], Math.min(w.span[1], look.x));
    look.pose = { ...restPose(), yaw: 0.35 };
    look.outfit = w.outfit;
    paint(look);
  }

  function frame(now: number) {
    raf = 0;
    if (stopped) return;
    const dt = last ? Math.min(now - last, 250) : 16;
    // 30 frames a second is plenty for a walk; a doze needs ten.
    const every = director.look.zzz > 0.5 ? 100 : 33;
    if (last && now - last < every - 2) {
      run();
      return;
    }
    last = now;
    writingNow = writing();
    veil(now);
    // The box moved (a send grows its strip of background processes above it): the floor is measured at once, not
    // up to SPAN_EVERY_MS later, so he does not stand on what just appeared (s19).
    const boxTop = inputTop();
    if (boxTop !== lastBoxTop) {
      lastBoxTop = boxTop;
      spansAt = -Infinity;
    }
    if (now - spansAt > SPAN_EVERY_MS) {
      measureSpans();
      spansAt = now;
    }
    const nextArea = deps.area();
    if (nextArea.id !== area.id) {
      area = nextArea;
      if (Date.now() - scriptAt > 60_000) void loadScript().then(() => maybePlay());
      else timers.push(setTimeout(() => maybePlay(), 1200));
    }
    paint(director.tick(dt, world()));
    run();
  }
  function run() {
    if (raf || stopped || document.hidden || reducedQ.matches) return;
    raf = requestAnimationFrame(frame);
  }
  const onVisible = () => {
    last = 0;
    if (reducedQ.matches) drawStill();
    run();
  };
  const onResize = () => {
    fit();
    box = null;
    spansAt = -Infinity;
    if (reducedQ.matches) drawStill();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("resize", onResize);
  reducedQ.addEventListener?.("change", onVisible);

  if (reducedQ.matches) drawStill();
  run();
  void loadScript().then(() => timers.push(setTimeout(() => maybePlay(), 1500)));
  // With reduce motion there are no frames: a slow timer notices a new area and takes the bubble away.
  const stillTimer = setInterval(() => {
    if (!reducedQ.matches || stopped || document.hidden) return;
    writingNow = writing();
    veil(performance.now());
    const next = deps.area();
    if (next.id !== area.id) {
      area = next;
      urgentAt = -Infinity;
      maybePlay();
    }
    drawStill();
  }, 1000);

  // For the proof driver and a curious reader: what he is doing and what drawing costs.
  (window as unknown as { __butler?: unknown }).__butler = {
    state: () => ({
      act: director.look.act,
      x: director.look.x,
      lift: director.look.lift,
      tool: director.look.tool?.id ?? null,
      bubble: director.look.bubble?.text ?? null,
      outfit: director.look.outfit,
      spans,
      hidden: director.look.hidden,
      mouth: director.look.pose.mouth,
      talk: director.look.pose.talk,
      hop: director.look.hop,
      alert: director.look.alert,
      urgent: urgentNow()?.id ?? null,
    }),
    /** The click path without a pointer (the proof driver): wave, then the By the way. */
    click: () => {
      director.poke();
      return clicked();
    },
    /** Speak one of Jarvis's own lines through the page's voice path (the lips follow it). */
    speak: (url: string) => playAudioToEnd(url),
    perform: (name: "sweep" | "lantern") => director.perform(name),
    play: (raw: unknown) => {
      const c = checkScript(raw, onPage, { kind: "area", id: area.id });
      if (c) director.play(c.steps);
      return Boolean(c);
    },
    resetStats: () => {
      stats.frames = 0;
      stats.drawMs = 0;
    },
    stats: () => ({
      frames: stats.frames,
      msPerFrame: stats.frames ? stats.drawMs / stats.frames : 0,
    }),
  };

  return {
    show,
    stop() {
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      for (const t of timers) clearTimeout(t);
      clearInterval(stillTimer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("input", onInput, { capture: true });
      window.removeEventListener("click", onTap);
      window.removeEventListener("pointermove", onDrag);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onLost);
      window.removeEventListener("blur", onLost);
      window.removeEventListener("wheel", onActive);
      window.removeEventListener("touchstart", onActive);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("resize", onResize);
      reducedQ.removeEventListener?.("change", onVisible);
      canvas.remove();
      hit.remove();
      bubble.remove();
      outline.remove();
      delete (window as unknown as { __butler?: unknown }).__butler;
    },
  };
}
