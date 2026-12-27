// Look part activityLine (2026-12-22, from Zen's page, INVENTORY row 28): the activity of the chat on screen as a line of
// turns read left to right, the newest on the right, four at a time, with ‹ and › to page back and forth. A turn shows
// its time, its model, its effort and, only when the tokens were measured, its estimated cost; a turn with no measured
// tokens shows no cost at all, never a zero. The EEG chart stays one press away ("Show the chart").
//
// It lives at the top of the EEG section's body (#eeg-panel-body), which is static markup (app.ts renderEegPanel), and
// draws again after each paint of the models panel (slot modelPanel), skipping the DOM when nothing it shows changed.
import { type Dispose, type LookMountCtx, lookSlots } from "./look-integrations.js";
import { onLookChange } from "./look-parts.js";
import { EEG_STOPS, type EegSample, type EegTurnEnd, eegSampleEuros } from "./panels/eeg-trace.js";

export const ACTIVITY_PAGE = 4;
const HOST_ID = "look-activity";
/** On #eeg-panel-body while the reader asked to see the chart under the line. */
const CHART_SHOWN = "look-act-chart-shown";

export type ActivityTurn = {
  /** Stable while the turn exists: its first run's id. */
  key: string;
  /** When it started (epoch ms). */
  at: number;
  prompt: string;
  models: string[];
  /** EEG_STOPS label of the last effort the turn ran at ("Auto" when none was set). */
  effort: string;
  /** Measured tokens (output plus fresh input), null when none were measured. */
  tokens: number | null;
  /** Estimated euros from the measured tokens; null when none were measured. */
  euros: number | null;
  running: boolean;
};

/** "claude-code/claude-opus-5-5" -> "opus 5.5", "openai-codex/gpt-6.3-astra" -> "gpt 6.3 astra". */
export function shortModel(id: string): string {
  return id
    .slice(id.lastIndexOf("/") + 1)
    .replace(/^claude-/, "")
    .replace(/-(\d+)-(\d+)$/, " $1.$2")
    .replace(/-/g, " ");
}

function effortLabel(level: string): string {
  return EEG_STOPS.find((s) => s.lvl === level)?.label ?? level;
}

/** Index of the first end (sorted by endedAt) at or after `at`; `ends.length` when none. Binary search (review D #4). */
function firstEndAtOrAfter(ends: EegTurnEnd[], at: number): number {
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid].endedAt >= at) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * What a record holds, cheaply: when this is unchanged since the last draw, its turns are too (review D #4). Samples are
 * merged in place by run id (eeg-trace.ts), so tokens, an end stamp or an effort can land on any sample, not only the
 * last; one numeric pass catches those without grouping anything.
 */
export function activityStamp(snap: { samples: EegSample[]; ends: EegTurnEnd[] }): string {
  let ended = 0;
  let tokens = 0;
  let levels = 0;
  for (const s of snap.samples) {
    if (s.endedAt !== undefined) ended += 1;
    tokens += (s.outputTokens ?? 0) + (s.inputTokens ?? 0);
    if (s.chosenLevel) levels += 1;
  }
  const last = snap.samples[snap.samples.length - 1];
  const lastEnd = snap.ends[snap.ends.length - 1];
  return [
    snap.samples.length,
    snap.ends.length,
    snap.samples[0]?.runId ?? "",
    last?.runId ?? "",
    last?.endedAt ?? "",
    lastEnd?.endedAt ?? "",
    lastEnd?.runId ?? "",
    ended,
    tokens,
    levels,
  ].join("|");
}

/**
 * The turns of one EEG record, oldest first. A run belongs to the first turn end at or after its start; runs after the
 * last end are the turn still running. Tool calls are left out: they have no model of their own and no tokens.
 */
export function activityTurns(snap: { samples: EegSample[]; ends: EegTurnEnd[] }): ActivityTurn[] {
  const ends = [...snap.ends].sort((a, b) => a.endedAt - b.endedAt);
  const groups: EegSample[][] = ends.map(() => []);
  const tail: EegSample[] = [];
  for (const s of snap.samples) {
    if (s.tool) continue;
    const i = firstEndAtOrAfter(ends, s.startedAt);
    (i < ends.length ? groups[i] : tail).push(s);
  }
  const turn = (runs: EegSample[], end: EegTurnEnd | null): ActivityTurn | null => {
    if (!runs.length && !end) return null;
    const sorted = [...runs].sort((a, b) => a.startedAt - b.startedAt);
    const mains = sorted.filter((s) => !s.subagent);
    const measured = sorted.filter((s) => (s.outputTokens ?? 0) > 0 || (s.inputTokens ?? 0) > 0);
    const models = [...new Set((mains.length ? mains : sorted).map((s) => shortModel(s.model)))];
    const level = [...mains].reverse().find((s) => s.chosenLevel)?.chosenLevel ?? "";
    return {
      key: sorted[0]?.runId ?? `end:${end?.runId}:${end?.turn}`,
      at: sorted[0]?.startedAt ?? end?.endedAt ?? 0,
      prompt: end?.promptText ?? "",
      models,
      effort: effortLabel(level),
      tokens: measured.length
        ? measured.reduce((n, s) => n + (s.outputTokens ?? 0) + (s.inputTokens ?? 0), 0)
        : null,
      euros: measured.length ? measured.reduce((n, s) => n + eegSampleEuros(s), 0) : null,
      running: !end,
    };
  };
  const out = ends.map((e, i) => turn(groups[i], e)).filter((t): t is ActivityTurn => t !== null);
  const live = turn(tail, null);
  if (live) out.push(live);
  return out;
}

/**
 * Which turns a page shows. `end` is where the page stops (exclusive); null follows the newest. A page is always full
 * when there are enough turns, so the oldest page is the first four, not a lonely one.
 */
export function activityPage(
  count: number,
  end: number | null,
  size = ACTIVITY_PAGE,
): { from: number; to: number; older: boolean; newer: boolean } {
  const to = end === null ? count : Math.min(count, Math.max(Math.min(size, count), end));
  const from = Math.max(0, to - size);
  return { from, to, older: from > 0, newer: to < count };
}

function clock(at: number, now: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return new Date(now).toDateString() === d.toDateString()
    ? time
    : `${d.getDate()}/${d.getMonth() + 1} ${time}`;
}

function euroText(euros: number): string {
  return `≈ €${euros < 0.1 ? euros.toFixed(3) : euros.toFixed(2)}`;
}

export function mountActivityLine({ app, host }: LookMountCtx): Dispose {
  const doc = host.ownerDocument;
  const t = (en: string) => app.text(en);
  const root = doc.createElement("div");
  root.id = HOST_ID;
  root.className = "look-act";
  const row = doc.createElement("div");
  row.className = "look-act-row";
  const older = doc.createElement("button");
  older.type = "button";
  older.className = "look-act-page";
  older.textContent = "‹";
  const strip = doc.createElement("ol");
  strip.className = "look-act-strip";
  const newer = doc.createElement("button");
  newer.type = "button";
  newer.className = "look-act-page";
  newer.textContent = "›";
  row.append(older, strip, newer);
  const chart = doc.createElement("button");
  chart.type = "button";
  chart.className = "look-act-chart";
  root.append(row, chart);

  let end: number | null = null;
  let firstKey = "";
  let drawn = "";
  let turns: ActivityTurn[] = [];
  /** activityStamp of the record the turns were grouped from ("" = none yet). */
  let stamp: string | null = null;
  // Unfolding the EEG section repaints only its chart (app.ts fillEegPaper), never the models panel, so the line
  // watches its group's `open` class itself (review D #2).
  let watched: Element | null = null;
  const unfolds = new MutationObserver(() => {
    if (watched?.classList.contains("open")) draw();
  });

  const eegBody = () => doc.getElementById("eeg-panel-body");
  const draw = (): void => {
    const body = eegBody();
    if (!body) return;
    // renderEegPanel rewrites this body while #eeg-paper is missing: put the line back (same node, same listeners).
    if (root.parentElement !== body) body.prepend(root);
    const group = body.closest(".model-group");
    if (group !== watched) {
      unfolds.disconnect();
      watched = group;
      if (group) unfolds.observe(group, { attributes: true, attributeFilter: ["class"] });
    }
    if (group && !group.classList.contains("open")) return; // folded: nobody is looking
    const snap = app.activity?.() ?? null;
    const next = snap ? activityStamp(snap) : "";
    if (next !== stamp) {
      stamp = next;
      turns = snap ? activityTurns(snap) : [];
    }
    // Another chat, or this one cleared: back to the newest page.
    if ((turns[0]?.key ?? "") !== firstKey || (end !== null && end > turns.length)) {
      firstKey = turns[0]?.key ?? "";
      end = null;
    }
    const page = activityPage(turns.length, end);
    const shown = turns.slice(page.from, page.to);
    const chartOn = body.classList.contains(CHART_SHOWN);
    const now = Date.now();
    const sig = JSON.stringify([
      shown,
      page,
      chartOn,
      t("Show the chart"),
      new Date(now).toDateString(),
    ]);
    if (sig === drawn) return;
    drawn = sig;
    older.disabled = !page.older;
    newer.disabled = !page.newer;
    older.title = t("Older");
    older.setAttribute("aria-label", t("Older"));
    newer.title = t("Newer");
    newer.setAttribute("aria-label", t("Newer"));
    chart.textContent = t(chartOn ? "Hide the chart" : "Show the chart");
    chart.setAttribute("aria-expanded", String(chartOn));
    strip.textContent = "";
    if (!shown.length) {
      const empty = doc.createElement("li");
      empty.className = "look-act-empty";
      empty.textContent = t("No activity in this chat yet");
      strip.append(empty);
      return;
    }
    for (const turn of shown) {
      const li = doc.createElement("li");
      li.className = "look-act-turn";
      if (turn.running) li.classList.add("look-act-running");
      const line = (cls: string, text: string) => {
        const span = doc.createElement("span");
        span.className = cls;
        span.textContent = text;
        li.append(span);
      };
      line("look-act-time", turn.running ? t("now") : clock(turn.at, now));
      line("look-act-model", turn.models.join(" + ") || "—");
      line("look-act-effort", t(turn.effort));
      if (turn.euros !== null) line("look-act-cost", euroText(turn.euros));
      const tip = [new Date(turn.at).toLocaleString(), turn.prompt];
      if (turn.tokens !== null) {
        tip.push(
          `${turn.tokens.toLocaleString()} ${t("tokens measured; the cost is an estimate")}`,
        );
      }
      li.title = tip.filter(Boolean).join("\n");
      strip.append(li);
    }
  };
  const step = (dir: -1 | 1) => {
    const page = activityPage(turns.length, end);
    const next = dir < 0 ? page.to - ACTIVITY_PAGE : page.to + ACTIVITY_PAGE;
    end = dir > 0 && next >= turns.length ? null : next;
    draw();
  };
  const onOlder = () => step(-1);
  const onNewer = () => step(1);
  const onChart = () => {
    eegBody()?.classList.toggle(CHART_SHOWN);
    draw();
  };
  // The EEG body zooms its chart on the wheel (app.ts); over the line that would zoom a chart the reader may not see.
  const onWheel = (e: Event) => e.stopPropagation();
  older.addEventListener("click", onOlder);
  newer.addEventListener("click", onNewer);
  chart.addEventListener("click", onChart);
  root.addEventListener("wheel", onWheel, { passive: true });
  // A new language: the line's words again, now (ARCH amendment 2, review D #3).
  const stopLang = onLookChange((prev, next) => {
    if (prev.lang !== next.lang) {
      drawn = "";
      draw();
    }
  });
  redraw = draw;
  draw();
  return () => {
    redraw = null;
    stopLang();
    unfolds.disconnect();
    watched = null;
    older.removeEventListener("click", onOlder);
    newer.removeEventListener("click", onNewer);
    chart.removeEventListener("click", onChart);
    root.removeEventListener("wheel", onWheel);
    root.remove();
    eegBody()?.classList.remove(CHART_SHOWN);
  };
}

/** The mounted line's draw, for the models panel's paint; null while the part is off. */
let redraw: (() => void) | null = null;

export function registerActivityLine(): Dispose {
  const offMount = lookSlots.activity.register("activityLine", mountActivityLine);
  const offPaint = lookSlots.modelPanel.register("activityLine", () => redraw?.());
  return () => {
    offPaint();
    offMount();
  };
}
