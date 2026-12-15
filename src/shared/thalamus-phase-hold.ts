/**
 * PHASE HOLD (2026-12-13, goal: more work per subscription allowance). Auto re-judges the model at every
 * prompt from that prompt's words and the seats' room. Inside one working phase that re-judging flips a warm
 * chat between models, and every flip re-sends the whole context uncached on the new model. Measured on the
 * Pi's transcripts for 2026-12-06..13: 2,490 model changes within 5 minutes on a context above 20k tokens, and
 * the first call after them carried 260M tokens of uncached input and cache writes (checkpoint copies not yet
 * removed; see scripts/thalamus-economy-report.py for the deduplicated figure).
 *
 * The unit of decision is therefore the PHASE, not the prompt: while the chat's provider cache is warm and the
 * owner's settings that chose the model (bias stop, picker row model and effort) are unchanged, the model that
 * ran the chat's last turn keeps running, provided it can still run now (it is in the ranked candidates, so
 * every seat, allowlist, cooling, spend and context check already passed). Auto picks afresh when the cache is
 * cold, when the owner changed the row or bias, after a gateway restart (no ledger entry), or when the
 * incumbent cannot run.
 *
 * A same-seat switch whose saving over the measured rest of the phase repays the rebuild still goes through, by
 * the existing v4 arithmetic (thalamus-switch.ts decideSwitch, N*). What it never does: touch a pinned or directive turn (the caller only reaches this on Auto), widen the role
 * pair, invent a model, or change effort. It only reorders candidates the ranker already approved.
 * Off switch: OPENCLAW_THALAMUS_PHASE_HOLD=off.
 *
 * Pure apart from the in-process ledger, which holds only model keys, setting names and a time: no prompt text.
 */
import { toGptBoardKey } from "./gpt-runtime.js";
import { decideSwitch, switchRatios } from "./thalamus-switch.js";

/**
 * How long a provider keeps a prompt prefix after the last call, conservatively.
 * Claude Code requests use a 1-hour prompt-cache TTL (stated in the CLI's own system prompt, 2026-12-13).
 * OpenAI keeps prefixes for "5 to 10 minutes of inactivity" by default; 5 is the floor. Anything else: 5.
 */
export function cacheTtlMs(runtimeProvider: string): number {
  if (runtimeProvider === "claude-code") return 60 * 60_000;
  return 5 * 60_000;
}

/**
 * Model calls still to come in a phase once a prompt lands on a warm chat: the MEDIAN measured on the Pi's
 * transcripts 2026-12-06..13 (4,650 warm prompts, median 18, mean 40.7). The median is the cautious side.
 */
export const PHASE_EXPECTED_RUN = 18;

/** Below this cached context a rebuild costs about one ordinary call, so re-picking is free enough. */
export const PHASE_HOLD_MIN_WARM_TOKENS = 16_000;

export type PhaseSettings = { biasIdx?: number; rowKey?: string; rowEffort?: string };

type LedgerRow = PhaseSettings & { key: string };

const ledger = new Map<string, LedgerRow>();
const LEDGER_MAX = 2_000;

/** Record what Auto ran for this session and under which settings. */
export function recordPhasePick(sessionKey: string, key: string, settings: PhaseSettings): void {
  if (!sessionKey || !key) return;
  ledger.delete(sessionKey);
  ledger.set(sessionKey, { key: toGptBoardKey(key), ...settings });
  if (ledger.size > LEDGER_MAX) {
    const oldest = ledger.keys().next().value;
    if (oldest !== undefined) ledger.delete(oldest);
  }
}

/** Test hook. */
export function resetPhaseLedger(): void {
  ledger.clear();
}

export type PhaseHoldInput<T extends { key: string; runtimeKey?: string }> = {
  sessionKey?: string;
  ranked: readonly T[];
  /** The model the chat's last turn ran on, as stored on the session (`modelProvider` / `model`). */
  incumbentProvider?: string;
  incumbentModel?: string;
  /** When the session last ran (ms epoch), and its last run's cached prefix (cacheRead + cacheWrite). */
  lastRunAtMs?: number;
  warmTokens?: number;
  settings: PhaseSettings;
  nowMs: number;
  enabled?: boolean;
};

export type PhaseHoldResult<T> =
  | {
      held: true;
      ranked: T[];
      heldKey: string;
      insteadOf: string;
      warmTokens: number;
      ageMs: number;
    }
  | { held: false; ranked: readonly T[]; why: string };

const sameSettings = (a: PhaseSettings, b: PhaseSettings) =>
  a.biasIdx === b.biasIdx && a.rowKey === b.rowKey && a.rowEffort === b.rowEffort;

/**
 * Decide whether this turn continues the phase on the incumbent model. Returns the candidates reordered with
 * the incumbent first when it holds, untouched otherwise (with the reason, for the log).
 */
export function phaseHold<T extends { key: string; runtimeKey?: string }>(
  i: PhaseHoldInput<T>,
): PhaseHoldResult<T> {
  const no = (why: string): PhaseHoldResult<T> => ({ held: false, ranked: i.ranked, why });
  if (i.enabled === false) return no("off");
  const pick = i.ranked[0];
  if (!pick || !i.sessionKey) return no("no-pick");
  if (!i.incumbentProvider || !i.incumbentModel) return no("new-chat");
  const incumbentBoard = toGptBoardKey(`${i.incumbentProvider}/${i.incumbentModel}`);
  if (toGptBoardKey(pick.key) === incumbentBoard) return no("same-model");
  const row = ledger.get(i.sessionKey);
  if (!row) return no("no-ledger");
  if (row.key !== incumbentBoard) return no("last-turn-not-auto");
  if (!sameSettings(row, i.settings)) return no("settings-changed");
  const warm = i.warmTokens ?? 0;
  if (warm < PHASE_HOLD_MIN_WARM_TOKENS) return no("small-context");
  if (i.lastRunAtMs === undefined) return no("no-last-run");
  const ageMs = i.nowMs - i.lastRunAtMs;
  if (ageMs < 0 || ageMs > cacheTtlMs(i.incumbentProvider)) return no("cache-cold");
  const at = i.ranked.findIndex((c) => toGptBoardKey(c.key) === incumbentBoard);
  if (at < 0) return no("incumbent-cannot-run");
  // A switch that pays for its own cache rebuild over the rest of the phase goes through (paper P§5.4, the v4
  // switch policy). List prices only compare models on ONE seat; across seats they say nothing about quota, so a
  // cross-seat re-rank is held rather than priced.
  const sameSeat = toGptBoardKey(pick.key).split("/")[0] === incumbentBoard.split("/")[0];
  if (sameSeat) {
    const decision = decideSwitch({
      incumbentKey: incumbentBoard,
      pickKey: toGptBoardKey(pick.key),
      handPicked: false,
      fresh: false,
      expectedRun: PHASE_EXPECTED_RUN,
      incumbentCold: false,
      ratios: switchRatios(
        incumbentBoard,
        toGptBoardKey(pick.key),
        i.incumbentProvider === "claude-code" ? "1h" : "5m",
      ),
    });
    if (decision.kind === "switch") return no("switch-pays");
  }
  const ranked = [i.ranked[at], ...i.ranked.filter((_, n) => n !== at)];
  return {
    held: true,
    ranked,
    heldKey: incumbentBoard,
    insteadOf: toGptBoardKey(pick.key),
    warmTokens: warm,
    ageMs,
  };
}
