/**
 * FRACTAL STATE OF EVERY PROMPT (owner report, 2026-12-13 14:10: some prompts showed a Fractal, others showed
 * nothing at all, no Fractal prompt and no answer).
 *
 * A prompt that shows no 🌿 card was never simply skipped. Its Fractal is one of:
 *   - its own card, as before;
 *   - the task Fractal under another prompt (the chat waited for its long jobs: fractal-defer.ts), or the Fractal of
 *     the turn it was steered into: a line "🌿 in the task Fractal under HH:MM ↓" that scrolls to that card;
 *   - held for the end of the task: "🌿 waits for the task to end";
 *   - refused by the gate: "🌿 gate: no reason to reflect".
 * And a card cut by a gateway restart says so ("cut by a gateway restart, sent again at HH:MM"), never a bare
 * "Open to load the reflection.".
 *
 * The state comes from the gateway (`fractal.promptStates`, src/infra/fractal/prompt-state.ts), so it is the same
 * after a reload and on another device. The page adds what it knows live (a card it fired, a deferral it holds).
 *
 * Pure: no DOM, no network. app.ts owns the map, the fetch and the render hook.
 */

export type FractalRestartNote = {
  interruptedAt?: number;
  resentAt?: number;
  lostAt?: number;
  refiredAt?: number;
};

export type FractalPromptState =
  | { state: "own"; sessionKey?: string; restart?: FractalRestartNote }
  | {
      state: "covered";
      parentRunId: string;
      via: "task" | "steered" | "backlogged";
      sessionKey?: string;
    }
  | { state: "waiting"; since: number; sessionKey?: string }
  | { state: "gate-skip"; reasons: string[]; parentRunId?: string; sessionKey?: string };

/** A lost Fractal older than this is not fired again (an arm lives 6 hours: fractal-turn.ts FRACTAL_ARM_TTL_MS). */
export const FRACTAL_REFIRE_MAX_AGE_MS = 6 * 60 * 60_000;

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function restartOf(v: unknown): FractalRestartNote | undefined {
  if (!v || typeof v !== "object") {
    return undefined;
  }
  const r = v as Record<string, unknown>;
  const out: FractalRestartNote = {};
  for (const k of ["interruptedAt", "resentAt", "lostAt", "refiredAt"] as const) {
    const n = num(r[k]);
    if (n !== undefined) {
      out[k] = n;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** One state from the wire, or null when it is not one this page knows. */
export function parseFractalPromptState(v: unknown): FractalPromptState | null {
  if (!v || typeof v !== "object") {
    return null;
  }
  const r = v as Record<string, unknown>;
  const sessionKey = str(r.sessionKey);
  const sk = sessionKey ? { sessionKey } : {};
  switch (r.state) {
    case "own": {
      const restart = restartOf(r.restart);
      return { state: "own", ...sk, ...(restart ? { restart } : {}) };
    }
    case "covered": {
      const parentRunId = str(r.parentRunId);
      const via = r.via === "steered" || r.via === "backlogged" ? r.via : "task";
      return parentRunId ? { state: "covered", parentRunId, via, ...sk } : null;
    }
    case "waiting": {
      const since = num(r.since);
      return since === undefined ? null : { state: "waiting", since, ...sk };
    }
    case "gate-skip": {
      const reasons = Array.isArray(r.reasons)
        ? r.reasons.filter((x): x is string => typeof x === "string")
        : [];
      const parentRunId = str(r.parentRunId);
      return { state: "gate-skip", reasons, ...(parentRunId ? { parentRunId } : {}), ...sk };
    }
    default:
      return null;
  }
}

/** `fractal.promptStates`' answer as a map; anything malformed is left out. */
export function parseFractalPromptStates(res: unknown): Map<string, FractalPromptState> {
  const out = new Map<string, FractalPromptState>();
  const states = (res as { states?: unknown } | null)?.states;
  if (!states || typeof states !== "object") {
    return out;
  }
  for (const [runId, v] of Object.entries(states as Record<string, unknown>)) {
    const s = parseFractalPromptState(v);
    if (s) {
      out.set(runId, s);
    }
  }
  return out;
}

export function clockHHMM(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

/** What a restart did to a card, in one phrase, or null when nothing. */
export function fractalRestartLabel(
  r: FractalRestartNote | undefined,
  clock: (ms: number) => string = clockHHMM,
  now: number = Date.now(),
): string | null {
  if (!r) {
    return null;
  }
  if (r.refiredAt !== undefined) {
    return `lost to a gateway restart, fired again at ${clock(r.refiredAt)}`;
  }
  if (r.lostAt !== undefined) {
    // Past the refire window nothing fires it again (shouldRefireLost), so the line must not promise it.
    return now - r.lostAt <= FRACTAL_REFIRE_MAX_AGE_MS
      ? "lost to a gateway restart, firing it again"
      : `lost to a gateway restart at ${clock(r.lostAt)}`;
  }
  if (r.resentAt !== undefined) {
    return `cut by a gateway restart, sent again at ${clock(r.resentAt)}`;
  }
  if (r.interruptedAt !== undefined) {
    return `cut by a gateway restart at ${clock(r.interruptedAt)}`;
  }
  return null;
}

/** A lost Fractal this page should fire again now: lost, not fired again yet, and not too old. */
export function shouldRefireLost(r: FractalRestartNote | undefined, now: number): boolean {
  return (
    r?.lostAt !== undefined &&
    r.refiredAt === undefined &&
    now - r.lostAt <= FRACTAL_REFIRE_MAX_AGE_MS
  );
}

export type FractalAnchor = {
  /** The prompt bubble the card is drawn under. */
  key: string;
  /** Its time, when the row has one. */
  at?: number;
  /** Its position in the view, to say whether the card is above or below. */
  index: number;
};

export type FractalStateLineInput = {
  state: FractalPromptState;
  /** Covered: the bubble that carries the card, when it is in the view. */
  anchor?: FractalAnchor | null;
  /** This prompt's position in the view. */
  index: number;
  esc: (s: string) => string;
  clock?: (ms: number) => string;
  /** For tests; the page passes nothing (Date.now()). */
  now?: number;
};

/**
 * The one line under a prompt that has no card of its own; "" when there is nothing to say (its own card is drawn,
 * or will be).
 */
export function fractalStateLineHtml(p: FractalStateLineInput): string {
  const clock = p.clock ?? clockHHMM;
  const line = (kind: string, inner: string, title?: string): string =>
    `<div class="fractal-state-line fractal-state-${kind}"${title ? ` title="${p.esc(title)}"` : ""}>${inner}</div>`;
  const s = p.state;
  switch (s.state) {
    case "covered": {
      const a = p.anchor;
      const name = s.via === "task" ? "the task Fractal" : "the Fractal of the turn it joined";
      if (!a) {
        return line("covered", `🌿 in ${p.esc(name)} (not in view)`);
      }
      const arrow = a.index < p.index ? "↑" : "↓";
      const at = a.at !== undefined ? ` under ${clock(a.at)}` : "";
      return line(
        "covered",
        `<a class="fractal-state-jump" href="#" data-fractal-jump="${p.esc(s.parentRunId)}">` +
          `🌿 in ${p.esc(name)}${p.esc(at)} ${arrow}</a>`,
      );
    }
    case "waiting":
      return line("waiting", "🌿 waits for the task to end", `held since ${clock(s.since)}`);
    case "gate-skip":
      return line(
        "gate-skip",
        "🌿 gate: no reason to reflect",
        s.reasons.length > 0 ? s.reasons.join("; ") : undefined,
      );
    case "own": {
      // Its card is drawn by the card path. Only a lost one with no card yet says something here.
      const label =
        s.restart?.lostAt !== undefined ? fractalRestartLabel(s.restart, clock, p.now) : null;
      return label ? line("lost", `🌿 ${p.esc(label)}`) : "";
    }
  }
}

/**
 * The bubble a Fractal's card is drawn under: the prompt whose run it is, when that prompt is in the view; else (a
 * follow-up run answers queued prompts, its run id is no bubble) the newest prompt it covers.
 */
export function fractalAnchorFor(
  parentRunId: string,
  rows: ReadonlyArray<{ keys: readonly string[]; parent?: string; at?: number; index: number }>,
): FractalAnchor | null {
  let newest: FractalAnchor | null = null;
  for (const r of rows) {
    if (r.keys.includes(parentRunId)) {
      return { key: parentRunId, index: r.index, ...(r.at !== undefined ? { at: r.at } : {}) };
    }
    if (r.parent === parentRunId && r.keys[0]) {
      newest = { key: r.keys[0], index: r.index, ...(r.at !== undefined ? { at: r.at } : {}) };
    }
  }
  return newest;
}
