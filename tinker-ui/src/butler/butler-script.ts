// The prepared script (2026-12-22). A background job (scripts/butler-mind.mjs) thinks ahead with the free local model
// and writes, per area, a short list of steps; the page plays the open area's list once when the architect opens it. The acts
// are a fixed list checked here before anything plays: a script that names an unknown act or a sentence kind we do not
// know is dropped whole; a target that is not drawn becomes the area's tab, or the script is dropped. Sentences are made HERE from a kind and a count, never taken
// from the model or a message, so the bubble shows only the topic (the area) and what changed: the page may be shown
// to other people. Each one is tied to the card or ticket it points at.

export const ACTS = ["ladder", "point", "say", "wave", "read", "sit", "stroll", "think"] as const;
export type ActName = (typeof ACTS)[number];
/** Acts that must name something on the page. */
const NEEDS_TARGET: ReadonlySet<string> = new Set(["ladder", "point"]);

export const SAY_KINDS = ["finished", "waiting", "new", "moved"] as const;
export type SayKind = (typeof SAY_KINDS)[number];

// "area" is the area's own tab in the top bar (on a phone: the open area's name in the phone header). A script never names it; the page uses it as the stand-in when the card
// or panel item a script names is not drawn (the Tasks board is often closed), so a prepared thought still plays.
// "show" is an element the page tagged when the architect asked to be shown it (data-butler-show-id); a script never names it.
export type Target = { kind: "card" | "pending" | "area" | "show"; id: string };
export type Step = { act: ActName; target?: Target; say?: { kind: SayKind; n?: number } };
export type AreaScript = { steps: Step[]; source: "qwen" | "code"; made: number };

/** The page element a target names; null when it is not on the page. */
export function targetSelector(t: Target): string {
  const id = t.id.replace(/["\\]/g, "");
  if (t.kind === "area")
    return `#tab-bar-scroll [data-area-id="${id}"], #phone-header:not([hidden]) #phone-chat-btn`;
  if (t.kind === "show") return `[data-butler-show-id="${id}"]`;
  return t.kind === "card" ? `[data-tasks-card="${id}"]` : `[data-pending-id="${id}"]`;
}

const ID_RE = /^[A-Za-z0-9:_.-]{1,80}$/;

/** Checks one area's script. Null = drop it whole. `onPage(target)` says whether the target is on screen now; a target
 *  that is not takes `stand` (the area's tab) when that one is on screen. */
export function checkScript(
  raw: unknown,
  onPage: (t: Target) => boolean,
  stand?: Target,
): AreaScript | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { steps?: unknown; source?: unknown; made?: unknown };
  if (!Array.isArray(r.steps) || r.steps.length === 0 || r.steps.length > 6) return null;
  const steps: Step[] = [];
  for (const s of r.steps) {
    if (!s || typeof s !== "object") return null;
    const st = s as { act?: unknown; target?: unknown; say?: unknown };
    if (typeof st.act !== "string" || !(ACTS as readonly string[]).includes(st.act)) return null;
    const step: Step = { act: st.act as ActName };
    if (st.target !== undefined) {
      const t = st.target as { kind?: unknown; id?: unknown };
      if (
        (t?.kind !== "card" && t?.kind !== "pending") ||
        typeof t.id !== "string" ||
        !ID_RE.test(t.id)
      )
        return null;
      step.target = { kind: t.kind, id: t.id };
      if (!onPage(step.target)) {
        if (!stand || !onPage(stand)) return null;
        step.target = stand;
      }
    } else if (NEEDS_TARGET.has(step.act)) {
      return null;
    }
    if (st.say !== undefined) {
      const y = st.say as { kind?: unknown; n?: unknown };
      if (typeof y?.kind !== "string" || !(SAY_KINDS as readonly string[]).includes(y.kind))
        return null;
      // A sentence must be tied to the thing it is about.
      if (!step.target) return null;
      const n =
        typeof y.n === "number" && Number.isInteger(y.n) && y.n > 0 && y.n < 1000 ? y.n : undefined;
      step.say = { kind: y.kind as SayKind, ...(n ? { n } : {}) };
    }
    if (step.act === "say" && !step.say) return null;
    steps.push(step);
  }
  return {
    steps,
    source: r.source === "qwen" ? "qwen" : "code",
    made: typeof r.made === "number" ? r.made : 0,
  };
}

/** The sentence for a kind, about an area. No names, no message text. */
export function sentence(
  say: { kind: SayKind; n?: number },
  area: { name: string; icon: string },
): string {
  const n = say.n ?? 1;
  const many = n > 1;
  const what = {
    finished: many ? `${n} workers finished` : "A worker finished",
    waiting: many ? `${n} questions wait for you` : "A question waits for you",
    new: many ? `${n} new cards` : "A new card",
    moved: many ? `${n} cards moved on` : "This card moved on",
  }[say.kind];
  return `${area.icon} ${area.name} · ${what}`;
}
