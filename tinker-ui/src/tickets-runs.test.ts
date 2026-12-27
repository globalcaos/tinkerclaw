// FORK 2026-12-22: the worker card's "runs on" line (owner 12:47), the helper's own stop, and the strip rule (12:14).
import { describe, expect, it } from "vitest";
import { helperStripLineHtml, helperStripMode, helperStripWords } from "./helper-strip.js";
import {
  effortOfBridgeRecord,
  effortOfStreamEvent,
  helpersHtml,
  HELPER_STOP_HINT,
  jobTicketOf,
  runsOnHtml,
  runsOnWords,
  type RunsOn,
  type TicketChat,
  ticketHtml,
  ticketOf,
  type TicketJob,
} from "./tickets-rail.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const NOW = 1_800_000_000_000;

const OPUS: RunsOn = {
  iconHtml: '<span class="model-provider-icon"><svg data-logo="anthropic"></svg></span>',
  name: "Opus 5.5",
  effort: "High",
  hint: "Running on Opus 5.5, effort High.",
};
const ASTRA: RunsOn = {
  iconHtml: '<span class="model-provider-icon"><svg data-logo="openai"></svg></span>',
  name: "GPT-6.3 Astra",
  effort: "Max",
  hint: "Last ran on GPT-6.3 Astra, effort Max.",
};

function chat(over: Partial<TicketChat> = {}): TicketChat {
  return {
    tabId: "tab-a",
    key: "k:a",
    iconHtml: "📄",
    title: "Chat a",
    current: false,
    closable: true,
    holds: [],
    unread: false,
    run: null,
    job: null,
    model: { name: "Opus", color: "#c15f3c" },
    age: null,
    ctx: null,
    plan: null,
    text: { reply: "reply", prompt: "prompt", step: "step" },
    chain: null,
    ...over,
  };
}

function job(id: string, over: Partial<TicketJob> = {}): TicketJob {
  return {
    id,
    kind: "child",
    status: "running",
    label: `Job ${id}`,
    iconHtml: "🤖",
    color: "#c15f3c",
    startedAt: NOW - 5 * 60_000,
    endedAt: null,
    stall: "",
    text: null,
    progress: "",
    pct: null,
    agents: null,
    models: [{ name: "Opus", color: "#c15f3c" }],
    parent: null,
    hint: "",
    ...over,
  };
}

describe("the worker card's runs-on line", () => {
  it("shows the logo, the name with its version and the effort, and drops the plain model chip", () => {
    const html = ticketHtml(ticketOf(chat({ runs: OPUS })), esc);
    expect(html).toContain('class="tk-runs"');
    expect(html).toContain('data-logo="anthropic"');
    expect(html).toContain("Opus 5.5");
    expect(html).toContain("effort High");
    expect(html).not.toContain("tk-chip--model");
  });

  it("names an Astra worker the same way", () => {
    const html = ticketHtml(ticketOf(chat({ runs: ASTRA })), esc);
    expect(html).toContain("GPT-6.3 Astra");
    expect(html).toContain("effort Max");
    expect(html).toContain('data-logo="openai"');
  });

  it("says plainly when no model is known yet, and never guesses one", () => {
    const html = ticketHtml(ticketOf(chat({ runs: null, model: null })), esc);
    expect(html).toContain("Model not known yet");
    expect(html).not.toContain("tk-runs-name");
  });

  it("shows no effort words when no run reported one, rather than inventing a level", () => {
    const r = { ...OPUS, effort: "" };
    expect(runsOnWords(r)).toBe("Opus 5.5");
    expect(runsOnHtml(r, esc)).not.toContain("tk-runs-eff");
    expect(runsOnHtml(r, esc)).not.toContain("not known");
  });

  it("names an earlier turn's effort as the last one used", () => {
    const r = { ...OPUS, effort: "Medium", last: true };
    expect(runsOnWords(r)).toBe("Opus 5.5 · last effort Medium");
    expect(runsOnHtml(r, esc)).toContain("last effort Medium");
  });

  it("draws no line when the page gives none (the old chip stays)", () => {
    const html = ticketHtml(ticketOf(chat()), esc);
    expect(html).not.toContain("tk-runs");
    expect(html).toContain("tk-chip--model");
  });
});

describe("a helper inside its worker", () => {
  const draw = (list: TicketJob[]) =>
    helpersHtml(
      "tab-a",
      list.map((j) => jobTicketOf(j, NOW)),
      true,
      esc,
    );

  it("a helper stopped by its own button reads stopped, not done, and has no stop left", () => {
    const stopped = job("c2", { status: "stopped", endedAt: NOW - 60_000 });
    const t = jobTicketOf(stopped, NOW);
    expect(t.state).toBe("stop");
    expect(t.time?.text).toBe("stopped after 4m");
    const html = draw([stopped, job("c3")]);
    expect(html).toContain("2 helpers · 1 running · 1 stopped");
    expect(html).toContain("Job c2, stopped");
    expect(html).not.toContain('data-tk-hstop="c2"');
  });

  it("a running child carries its own stop and its model and effort", () => {
    const html = draw([job("c1", { runs: ASTRA })]);
    expect(html).toContain('data-tk-hstop="c1"');
    expect(html).toContain(esc(HELPER_STOP_HINT));
    const row = document.createElement("div");
    row.innerHTML = html;
    const runs = row.querySelector(".tk-h-runs")!;
    expect(runs.textContent).toBe("GPT-6.3 Astra · effort Max");
    expect(runs.querySelector("[data-no-translate]")?.textContent).toBe("GPT-6.3 Astra");
    expect(html).toContain("5m");
  });

  it("a running long job can be stopped alone too", () => {
    const html = draw([job("lj", { kind: "process", models: [] })]);
    expect(html).toContain('data-tk-hstop="lj"');
  });

  it("a background task of the worker's shell has no stop of its own", () => {
    const html = draw([job("bg", { kind: "background", models: [] })]);
    expect(html).not.toContain("data-tk-hstop");
  });

  it("an ended helper keeps its × and has no stop; a failed one stays visible", () => {
    const html = draw([
      job("f1", { status: "failed", endedAt: NOW - 60_000 }),
      job("d1", { status: "done", endedAt: NOW - 30_000 }),
    ]);
    expect(html).not.toContain("data-tk-hstop");
    expect(html).toContain('data-tk-rm="f1"');
    expect(html).toContain("tk-jst-fail");
  });
});

describe("the strip rule", () => {
  it("draws no helper rows where the rail on screen holds them", () => {
    expect(helperStripMode({ railOn: true, railShown: true, chatInRail: true })).toBe("rail");
  });

  it("puts one line that opens the rail when the rail is closed or on the phone drawer", () => {
    expect(helperStripMode({ railOn: true, railShown: false, chatInRail: true })).toBe("open-rail");
  });

  it("folds in an ordinary chat, and in a chat the rail's area does not hold", () => {
    expect(helperStripMode({ railOn: false, railShown: false, chatInRail: false })).toBe("fold");
    expect(helperStripMode({ railOn: true, railShown: true, chatInRail: false })).toBe("fold");
  });

  it("counts in one line and says nothing when there is nothing", () => {
    expect(helperStripWords({ running: 6, done: 0, failed: 1 })).toBe("6 running · 1 failed");
    expect(helperStripWords({ running: 0, done: 0, failed: 0 })).toBe("");
    expect(helperStripLineHtml("", "fold", false, esc)).toBe("");
  });

  it("the line is one button that says what a tap does", () => {
    const closed = helperStripLineHtml("6 running", "fold", false, esc);
    expect(closed).toContain('data-helper-strip="fold"');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain("Helpers: 6 running");
    expect(helperStripLineHtml("6 running", "fold", true, esc)).toContain('aria-expanded="true"');
    expect(helperStripLineHtml("2 running", "open-rail", false, esc)).toContain("in Workers");
  });
});

describe("effortOfBridgeRecord", () => {
  it("prefers the level the worker confirmed", () => {
    expect(
      effortOfBridgeRecord("r1:effort", {
        selected: { level: "high" },
        applied: { effort: "high" },
      }),
    ).toEqual({ level: "high", confirmed: true });
  });
  it("falls back to the level set for the turn, never host-default or none", () => {
    expect(
      effortOfBridgeRecord("r1:effort", { selected: { level: "medium" }, applied: null }),
    ).toEqual({ level: "medium", confirmed: false });
    expect(
      effortOfBridgeRecord("r1:effort", {
        selected: { level: "max" },
        applied: { effort: "host-default" },
      }),
    ).toEqual({ level: "max", confirmed: false });
    expect(effortOfBridgeRecord("r1:effort", { selected: { level: "none" } })).toBeNull();
  });
  it("ignores every other lifecycle event", () => {
    expect(effortOfBridgeRecord("r1", { selected: { level: "high" } })).toBeNull();
    expect(effortOfBridgeRecord("r1:effort", { phase: "start" })).toBeNull();
    expect(effortOfBridgeRecord(undefined, null)).toBeNull();
  });
});

describe("effortOfStreamEvent", () => {
  it("reads the turn's effort with the model that runs it", () => {
    expect(
      effortOfStreamEvent({ model: "claude-opus-5-5", effort: "high", thinkLevel: "high" }),
    ).toEqual({
      level: "high",
      model: "claude-opus-5-5",
    });
    expect(effortOfStreamEvent({ model: "gpt-6.3-astra", thinkLevel: "max" })).toEqual({
      level: "max",
      model: "gpt-6.3-astra",
    });
  });
  it("takes off only from a pin, and nothing from an empty event", () => {
    expect(effortOfStreamEvent({ model: "m", effort: "", thinkLevel: "off" })).toBeNull();
    expect(effortOfStreamEvent({ model: "m", thinkLevel: "off", thinkSource: "pin" })).toEqual({
      level: "off",
      model: "m",
    });
    expect(effortOfStreamEvent({ model: "m", thinkLevel: "" })).toBeNull();
    expect(effortOfStreamEvent(null)).toBeNull();
  });
});
