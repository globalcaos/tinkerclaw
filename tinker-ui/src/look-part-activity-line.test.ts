import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest } from "./look-integrations.js";
import {
  activityPage,
  activityTurns,
  registerActivityLine,
  shortModel,
} from "./look-part-activity-line.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";
import type { EegSample, EegTurnEnd } from "./panels/eeg-trace.js";

// Look part activityLine (row 28, from Zen's page): the chat's turns left to right, four at a time, ‹ › to page, the
// cost only when the tokens were measured, the EEG chart one press away.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
}

/** `n` finished turns, one main run each; the even ones have measured tokens, the odd ones none. */
function record(n: number): { samples: EegSample[]; ends: EegTurnEnd[] } {
  const samples: EegSample[] = [];
  const ends: EegTurnEnd[] = [];
  for (let i = 0; i < n; i++) {
    samples.push({
      runId: `r${i}`,
      model: "claude-code/claude-opus-5-5",
      provider: "anthropic",
      chosenLevel: "high",
      subagent: false,
      startedAt: 1_000_000 + i * 1000,
      endedAt: 1_000_000 + i * 1000 + 500,
      ...(i % 2 === 0 ? { outputTokens: 2000, inputTokens: 1000 } : {}),
    });
    ends.push({
      turn: i,
      runId: `r${i}`,
      endedAt: 1_000_000 + i * 1000 + 600,
      promptText: `prompt ${i}`,
    });
  }
  return { samples, ends };
}

let snap = record(10);
/** The page's words in the reader's language now, as app.ts's uiText does. */
const app = {
  text: (s: string) => lookText(now.lang, s),
  activity: () => snap,
} as unknown as LookApp;
const shown = () =>
  // A turn's tooltip: its date and time, then its prompt, then the measured tokens.
  [...document.querySelectorAll<HTMLElement>("#look-activity .look-act-turn")].map(
    (li) => li.title.split("\n")[1],
  );
const button = (i: 0 | 1) =>
  document.querySelectorAll<HTMLButtonElement>("#look-activity .look-act-page")[i];
const PAGE = `<div class="right-panels"><div class="model-group open" data-section="eeg"><div id="eeg-panel-body"><div class="eeg-paper" id="eeg-paper"></div></div></div></div>`;
/** MutationObserver callbacks run as a microtask. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  publishLook(now, true);
  snap = record(10);
  document.body.innerHTML = PAGE;
  registerActivityLine();
  lookSlots.modelPanel.ready(vi.fn());
  lookSlots.activity.ready({ app, host: document.querySelector<HTMLElement>(".right-panels")! });
});
afterEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("activityTurns", () => {
  it("puts each run in the first turn that ended after it started, and leaves tools out", () => {
    const r = record(2);
    r.samples.push({
      runId: "tool1",
      model: "grep",
      provider: "local",
      chosenLevel: "",
      subagent: false,
      tool: true,
      startedAt: 1_000_100,
    });
    r.samples.push({
      runId: "sub1",
      model: "anthropic/claude-sonnet-5-6",
      provider: "anthropic",
      chosenLevel: "",
      subagent: true,
      startedAt: 1_000_200,
      outputTokens: 10,
    });
    const turns = activityTurns(r);
    expect(turns.map((t) => t.key)).toEqual(["r0", "r1"]);
    expect(turns[0].models).toEqual(["opus 5.5"]); // the main run's model; a helper does not take its place
    expect(turns[0].effort).toBe("High");
    expect(turns[0].prompt).toBe("prompt 0");
    expect(turns[0].tokens).toBe(3010);
  });

  it("shows no cost and no tokens for a turn whose tokens were not measured, never a zero", () => {
    const [even, odd] = activityTurns(record(2));
    expect(even.euros).not.toBeNull();
    expect(even.euros!).toBeGreaterThan(0);
    expect(odd.tokens).toBeNull();
    expect(odd.euros).toBeNull();
  });

  it("adds the turn still running, after the last end", () => {
    const r = record(1);
    r.samples.push({
      runId: "live",
      model: "openai-codex/gpt-6.3-astra",
      provider: "openai",
      chosenLevel: "max",
      subagent: false,
      startedAt: 2_000_000,
    });
    const turns = activityTurns(r);
    expect(turns.at(-1)).toMatchObject({ key: "live", running: true, models: ["gpt 6.3 astra"] });
    expect(turns.at(-1)!.effort).toBe("Max");
  });

  it("an empty record has no turns", () => {
    expect(activityTurns({ samples: [], ends: [] })).toEqual([]);
  });
});

describe("activityPage and shortModel", () => {
  it("shows the newest four, then pages back in fours, the oldest page full", () => {
    expect(activityPage(10, null)).toEqual({ from: 6, to: 10, older: true, newer: false });
    expect(activityPage(10, 6)).toEqual({ from: 2, to: 6, older: true, newer: true });
    expect(activityPage(10, 2)).toEqual({ from: 0, to: 4, older: false, newer: true });
    expect(activityPage(3, null)).toEqual({ from: 0, to: 3, older: false, newer: false });
    expect(activityPage(0, null)).toEqual({ from: 0, to: 0, older: false, newer: false });
  });

  it("names models short", () => {
    expect(shortModel("claude-code/claude-opus-5-5")).toBe("opus 5.5");
    expect(shortModel("xai/grok-4.6")).toBe("grok 4.6");
  });
});

describe("look part activityLine", () => {
  it("is not on the page while off", () => {
    expect(document.getElementById("look-activity")).toBeNull();
    expect(document.body.innerHTML).toBe(PAGE);
  });

  it("ON -> OFF -> ON: draws the newest four, one page per press each time, and OFF gives the page back", () => {
    setParts({ activityLine: true });
    expect(shown()).toEqual(["prompt 6", "prompt 7", "prompt 8", "prompt 9"]);
    expect(button(1).disabled).toBe(true);
    button(0).click();
    expect(shown()).toEqual(["prompt 2", "prompt 3", "prompt 4", "prompt 5"]);
    button(0).click();
    expect(shown()).toEqual(["prompt 0", "prompt 1", "prompt 2", "prompt 3"]);
    expect(button(0).disabled).toBe(true);

    setParts({});
    expect(document.body.innerHTML).toBe(PAGE);

    setParts({ activityLine: true });
    expect(shown()).toEqual(["prompt 6", "prompt 7", "prompt 8", "prompt 9"]);
    button(0).click();
    expect(shown()).toEqual(["prompt 2", "prompt 3", "prompt 4", "prompt 5"]);
    button(1).click();
    expect(shown()).toEqual(["prompt 6", "prompt 7", "prompt 8", "prompt 9"]);
  });

  it("shows a cost only on the turns with measured tokens", () => {
    setParts({ activityLine: true });
    const costs = [...document.querySelectorAll(".look-act-turn")].map(
      (li) => li.querySelector(".look-act-cost")?.textContent ?? null,
    );
    expect(costs.map((c) => c !== null)).toEqual([true, false, true, false]);
    expect(costs[0]).toMatch(/^≈ €/);
  });

  it("follows a new turn at the end after the models panel paints", () => {
    setParts({ activityLine: true });
    snap = record(11);
    lookSlots.modelPanel.paint({ panel: document.body });
    expect(shown()).toEqual(["prompt 7", "prompt 8", "prompt 9", "prompt 10"]);
  });

  it("hides the EEG chart under the line and shows it on a press; OFF leaves the chart as it was", () => {
    setParts({ activityLine: true });
    const body = document.getElementById("eeg-panel-body")!;
    const chart = document.querySelector<HTMLButtonElement>(".look-act-chart")!;
    expect(chart.textContent).toBe("Show the chart");
    chart.click();
    expect(body.classList.contains("look-act-chart-shown")).toBe(true);
    expect(chart.textContent).toBe("Hide the chart");
    setParts({});
    expect(body.classList.contains("look-act-chart-shown")).toBe(false);
  });

  it("comes back after the page rewrote the EEG body", () => {
    setParts({ activityLine: true });
    document.getElementById("eeg-panel-body")!.innerHTML = '<div id="eeg-paper"></div>';
    lookSlots.modelPanel.paint({ panel: document.body });
    expect(shown()).toHaveLength(4);
  });

  it("says so when the chat has no activity", () => {
    snap = { samples: [], ends: [] };
    setParts({ activityLine: true });
    expect(document.querySelector(".look-act-empty")?.textContent).toBe(
      "No activity in this chat yet",
    );
  });

  it("fills itself when the reader unfolds a folded EEG section, with no models paint (review D #2)", async () => {
    const group = document.querySelector(".model-group")!;
    group.classList.remove("open");
    setParts({ activityLine: true });
    expect(shown()).toEqual([]);
    group.classList.add("open");
    await settle();
    expect(shown()).toEqual(["prompt 6", "prompt 7", "prompt 8", "prompt 9"]);
    expect(button(0).disabled).toBe(false);
    expect(button(1).disabled).toBe(true);
    expect(document.querySelector(".look-act-chart")!.textContent).toBe("Show the chart");
  });

  it("stops watching the fold when switched off", async () => {
    const group = document.querySelector(".model-group")!;
    group.classList.remove("open");
    setParts({ activityLine: true });
    setParts({});
    group.classList.add("open");
    await settle();
    expect(document.getElementById("look-activity")).toBeNull();
    expect(document.body.innerHTML).toBe(PAGE);
  });

  it("puts its words in the new language at once when the reader switches it (review D #3)", () => {
    setParts({ activityLine: true });
    expect(document.querySelector(".look-act-chart")!.textContent).toBe("Show the chart");
    now = { ...now, lang: "es" };
    publishLook(now, false);
    expect(document.querySelector(".look-act-chart")!.textContent).toBe(
      lookText("es", "Show the chart"),
    );
    expect(button(0).title).toBe(lookText("es", "Older"));
    setParts({});
    now = { ...now, lang: "en" };
    publishLook(now, false);
    expect(document.getElementById("look-activity")).toBeNull();
  });

  it("does not group the record again when nothing in it changed (review D #4)", () => {
    let reads = 0;
    const first = snap.samples[0];
    const at = first.startedAt;
    Object.defineProperty(first, "startedAt", {
      get: () => {
        reads += 1;
        return at;
      },
    });
    setParts({ activityLine: true });
    const afterMount = reads;
    expect(afterMount).toBeGreaterThan(0);
    lookSlots.modelPanel.paint({ panel: document.body });
    lookSlots.modelPanel.paint({ panel: document.body });
    expect(reads).toBe(afterMount);
  });

  it("sees tokens merged into an older run in place", () => {
    setParts({ activityLine: true });
    const cost = () =>
      [...document.querySelectorAll(".look-act-turn")].map(
        (li) => li.querySelector(".look-act-cost") !== null,
      );
    expect(cost()).toEqual([true, false, true, false]);
    snap = {
      samples: snap.samples.map((s) =>
        s.runId === "r7" ? { ...s, outputTokens: 50, inputTokens: 10 } : s,
      ),
      ends: snap.ends,
    };
    lookSlots.modelPanel.paint({ panel: document.body });
    expect(cost()).toEqual([true, true, true, false]);
  });

  it("keeps the wheel over the line from zooming the EEG chart", () => {
    let zooms = 0;
    document.getElementById("eeg-panel-body")!.addEventListener("wheel", () => (zooms += 1));
    setParts({ activityLine: true });
    document
      .querySelector(".look-act")!
      .dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaX: 30 }));
    expect(zooms).toBe(0);
    document.getElementById("eeg-paper")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    expect(zooms).toBe(1);
  });
});
