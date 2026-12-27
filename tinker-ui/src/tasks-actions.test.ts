import { describe, expect, it } from "vitest";
import { lastReminderIdx, reminderLineHtml } from "./reminder-line.js";
import {
  DAA_TEXT,
  daaPlan,
  type DaaInput,
  isTaskId,
  openNeedIdsOf,
  reminderStepLinksHtml,
  reminderStepRefs,
  stepNoteHtml,
  stepStatus,
  stepTarget,
  viewForStep,
} from "./tasks-actions.js";
import {
  tasksCardSections,
  tasksPanelHtml,
  type TaskCard,
  type TaskStep,
  type TasksFeed,
} from "./tasks-panel.js";

// FORK 2026-12-13 (tasks outcomes): Daa, the step note and the reminder's step links. Invented cards only.
const NOW = new Date(2026, 11, 13, 12, 0).getTime();
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function step(over: Partial<TaskStep> = {}): TaskStep {
  return {
    id: "s1",
    label: "Pick the paint",
    ask: "Choose a colour for the shed",
    askedAt: NOW - 3_600_000,
    asked: 1,
    state: "needs-you",
    dropped: null,
    waitsFor: null,
    until: null,
    need: "p-1",
    ticket: { key: "agent:main:t-shed", title: "Shed" },
    proof: null,
    changedAt: NOW - 600_000,
    ...over,
  };
}

function card(over: Partial<TaskCard> = {}): TaskCard {
  return {
    id: "c9",
    area: "home",
    title: "Paint the shed",
    state: "needs-you",
    line: "Waits for a colour.",
    lineAt: NOW - 600_000,
    link: null,
    family: null,
    createdAt: NOW - 7_200_000,
    changedAt: NOW - 600_000,
    doneAt: null,
    dismissedAt: null,
    new: false,
    unchecked: false,
    steps: [step()],
    ...over,
  };
}

function daa(over: Partial<DaaInput> = {}): DaaInput {
  return {
    needId: "p-1",
    cardId: "c9",
    stepId: "s1",
    rootArea: "home",
    card: card(),
    openNeedIds: ["p-1", "p-7"],
    butlerKey: "agent:main:tinker:home-root",
    done: new Set(),
    ...over,
  };
}

describe("daaPlan", () => {
  it("sends one scoped line to the area's butler, keyed on the decision", () => {
    const p = daaPlan(daa());
    expect(p).toEqual({
      ok: true,
      area: "home",
      key: "agent:main:tinker:home-root",
      text: `${DAA_TEXT}\n\nCard c9 · step s1 · decision p-1`,
      idempotencyKey: "tasks-daa-p-1",
    });
    // Never an answer or an approval.
    expect(DAA_TEXT).toMatch(/not permission to spend, send, delete or override approvals/);
  });

  it.each([
    ["a bad id", { needId: "p 1" }, /ids are not valid/],
    ["a second tick", { done: new Set(["p-1"]) }, /Already sent/],
    ["a card gone", { card: undefined }, /no longer on the board/],
    ["another area's card", { rootArea: "work" }, /another area/],
    ["no mega-chat on screen", { rootArea: null }, /another area/],
    ["a switch to another area during the read", { panelArea: "work" }, /another area/],
    ["a card dismissed during the read", { card: card({ dismissedAt: NOW }) }, /was dismissed/],
    ["a step gone", { stepId: "s5" }, /no longer on the card/],
    [
      "a step that moved on",
      { card: card({ steps: [step({ state: "going" })] }) },
      /no longer waits/,
    ],
    [
      "another decision on the step",
      { card: card({ steps: [step({ need: "p-2" })] }) },
      /no longer waits/,
    ],
    ["a failed re-read", { openNeedIds: null }, /could not be read again/],
    ["a decision closed meanwhile", { openNeedIds: ["p-7"] }, /no longer open/],
    ["no butler chat", { butlerKey: null }, /butler chat is not open/],
  ] as const)("refuses %s with a plain sentence", (_n, over, why) => {
    const p = daaPlan(daa(over as Partial<DaaInput>));
    expect(p.ok).toBe(false);
    expect(p.ok ? "" : p.why).toMatch(why);
  });
});

describe("openNeedIdsOf", () => {
  it("lists one area's open ids; null stays null", () => {
    expect(openNeedIdsOf({ home: [{ id: "p-1" }], work: [{ id: "p-9" }] }, "home")).toEqual([
      "p-1",
    ]);
    expect(openNeedIdsOf({ work: [{ id: "p-9" }] }, "home")).toEqual([]);
    expect(openNeedIdsOf(null, "home")).toBeNull();
  });
});

const REMINDER = [
  "2 dropped asks",
  "Prompt file: /home/someone/.openclaw/data/megachat-reminder.md",
  "",
  "Steps to look at (card · step · level · quiet):",
  "- c9 · s1 · red · 3 h · pick the paint",
  "- t-abc · s2 · gold · 1 h · water the ferns",
  "- <img> · s3 · red · 1 h · refused id",
].join("\n");

describe("reminder step lines", () => {
  it("reads only valid card · step lines", () => {
    expect(reminderStepRefs(REMINDER)).toEqual([
      {
        card: "c9",
        step: "s1",
        rest: "red · 3 h · pick the paint",
        level: "red",
        quiet: "3 h",
        label: "pick the paint",
      },
      {
        card: "t-abc",
        step: "s2",
        rest: "gold · 1 h · water the ferns",
        level: "gold",
        quiet: "1 h",
        label: "water the ferns",
      },
    ]);
    expect(isTaskId("<img>")).toBe(false);
  });

  it("shows the step's words, never its ids, and escapes every string", () => {
    const out = reminderStepLinksHtml([
      { card: "c9", step: "s1", rest: "", level: '"x', quiet: "<b>", label: '"><script>' },
    ]);
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<b>");
    expect(out).toContain('data-tasks-open-card="c9" data-tasks-open-step="s1"');
    const el = document.createElement("div");
    el.innerHTML = reminderStepLinksHtml(reminderStepRefs(REMINDER));
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "pick the paint · quiet 3 h",
      "water the ferns · quiet 1 h",
    ]);
    expect(reminderStepLinksHtml([])).toBe("");
  });

  it("keeps the reminder's line one line: the links sit in the fold, above the body", () => {
    const el = document.createElement("div");
    el.innerHTML = reminderLineHtml({
      idx: 1,
      uid: "u",
      headline: "2 dropped asks",
      path: null,
      bodyHtml: "<p>body</p>",
      steps: reminderStepRefs(REMINDER),
      foldAttrs: () => "",
    });
    const line = el.firstElementChild!;
    const direct = [...line.children].map((c) => c.className);
    expect(direct.some((c) => c.includes("reminder-steps"))).toBe(false);
    const fold = line.querySelector("details")!;
    expect(fold.querySelector(".reminder-steps + .msg-system-auto-body")).not.toBeNull();
    // No raw ids outside the fold's body.
    const outsideBody = line.cloneNode(true) as HTMLElement;
    outsideBody.querySelector(".msg-system-auto-body")?.remove();
    expect(outsideBody.textContent).not.toMatch(/t-abc|c9 ·/);
  });

  it("finds the newest reminder that names the card and step, and nothing else", () => {
    const texts = [
      `⟦AGENT:⏰ Reminder⟧ ${REMINDER}`,
      "- c9 · s1 · typed by him, not a reminder",
      null,
      `⟦AGENT:⏰ Reminder⟧ 1 dropped ask\n- c9 · s1 · red · 4 h · pick the paint`,
      `⟦AGENT:⏳ Longjob⟧ - c9 · s1 · x`,
    ];
    expect(lastReminderIdx(texts, "c9", "s1")).toBe(3);
    expect(lastReminderIdx(texts, "t-abc", "s2")).toBe(0);
    expect(lastReminderIdx(texts, "c9", "s9")).toBe(-1);
  });
});

describe("stepNoteHtml", () => {
  it("shows status, blocker, ask and the prompt file, escaped", () => {
    const parked = step({ state: "parked", need: null, waitsFor: "Ana & co" });
    const out = stepNoteHtml({
      card: card({ title: "Shed <b>", state: "going", steps: [parked] }),
      step: parked,
      promptFile: "/home/someone/.openclaw/data/megachat-reminder.md",
    });
    expect(out).toContain("Shed &lt;b&gt;");
    expect(out).toContain("Status: blocked");
    expect(out).toContain("Why: Ana &amp; co");
    expect(out).toContain("Ask: Choose a colour for the shed");
    expect(out).toContain('data-path="/home/someone/.openclaw/data/megachat-reminder.md"');
    expect(out).toContain('data-note-card="c9" data-note-step="s1"');
  });
});

describe("stepStatus", () => {
  it("prefers the step's own outcome and reason", () => {
    const s = step({ state: "going", outcome: "blocked", reason: "the disk is full", need: null });
    expect(stepStatus(card({ state: "going", steps: [s] }), s)).toEqual({
      words: "blocked",
      why: "the disk is full",
    });
  });

  it("takes the card's derived blocked for the step its blocker box names, not 'in progress'", () => {
    const s = step({ state: "going", need: null, dropped: { quietMs: 3_600_000, level: "red" } });
    const c = card({ state: "dropped", reason: "no answer from the shop", steps: [s] });
    expect(stepStatus(c, s)).toEqual({ words: "blocked", why: "no answer from the shop" });
    const out = stepNoteHtml({ card: c, step: s, promptFile: null });
    expect(out).toContain("Status: blocked");
    expect(out).not.toContain("in progress");
  });

  it("never prints the raw decision id", () => {
    const out = stepNoteHtml({ card: card(), step: step(), promptFile: null });
    expect(out).toContain("Status: waits for your call");
    expect(out).not.toContain("p-1");
  });

  it("a verified outcome without proof reads 'to check'", () => {
    const s = step({ state: "done", outcome: "verified", need: null });
    expect(stepStatus(card({ state: "done", steps: [s] }), s).words).toBe("to check");
  });
});

describe("viewForStep", () => {
  const base = {
    filter: "done" as const,
    scope: "all" as const,
    area: "home",
    openCard: null,
    openDone: [],
    phone: false,
    now: NOW,
  };
  it("clears the filter and unfolds what hides the step", () => {
    expect(viewForStep(base, "going", "c9")).toEqual({
      ...base,
      filter: null,
      openCard: "c9",
      openSteps: ["c9"],
      openDone: ["c9"],
      openMore: ["going"],
    });
    expect(viewForStep(base, "earlier", "c9")?.openEarlier).toBe(true);
    expect(viewForStep(base, "dismissed", "c9")).toBeNull();
    expect(viewForStep(base, undefined, "c9")).toBeNull();
  });

  it("draws the step when it was behind a filter, a section's Show more and the card's +N more", () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      step({ id: `s${i}`, label: `step ${i}`, state: "todo", need: null }),
    );
    const target = card({ id: "cz", state: "going", steps: many, changedAt: NOW - 9e9 });
    const others = Array.from({ length: 12 }, (_, i) =>
      card({ id: `c${i}`, state: "going", steps: [step({ state: "todo", need: null })] }),
    );
    const f: TasksFeed = {
      v: 1,
      now: NOW,
      seenAt: NOW,
      areas: [],
      families: [],
      cards: [...others, target],
    };
    const sel = 'li[data-tasks-step="s8"][data-card-id="cz"]';
    const before = document.createElement("div");
    before.innerHTML = tasksPanelHtml(f, base, esc);
    expect(before.querySelector(sel)).toBeNull();
    const next = viewForStep(base, tasksCardSections(f, base)["cz"], "cz")!;
    const after = document.createElement("div");
    after.innerHTML = tasksPanelHtml(f, next, esc);
    expect(after.querySelector(sel)).not.toBeNull();
  });

  // FORK 2026-12-18 (subjects weave): the Docket lists ALL a subject's tasks, a finished single one too; a step the
  // board does not draw still lands on its card.
  it("a finished single ask draws its row; a step not drawn lands on the card", () => {
    const one = card({
      id: "cd",
      state: "done",
      doneAt: NOW - 60_000,
      steps: [step({ state: "done", need: null, proof: "seen on the page" })],
    });
    const two = card({
      id: "cm",
      state: "going",
      steps: [
        step({ id: "s1", state: "todo", need: null }),
        step({ id: "s2", state: "done", need: null, proof: "ok" }),
      ],
    });
    const f: TasksFeed = {
      v: 1,
      now: NOW,
      seenAt: NOW,
      areas: [],
      families: [],
      cards: [one, two],
    };
    const host = document.createElement("div");
    const v1 = viewForStep(base, tasksCardSections(f, base)["cd"], "cd")!;
    host.innerHTML = tasksPanelHtml(
      f,
      viewForStep(v1, tasksCardSections(f, base)["cm"], "cm")!,
      esc,
    );
    expect(host.querySelector('li[data-tasks-step="s1"][data-card-id="cd"]')).not.toBeNull();
    expect(stepTarget(host, "cd", "s1")?.dataset.tasksStep).toBe("s1");
    expect(stepTarget(host, "cd", "s9")?.dataset.tasksCard).toBe("cd");
    expect(stepTarget(host, "cm", "s1")?.dataset.tasksStep).toBe("s1");
    expect(stepTarget(host, "cm", "s2")?.dataset.tasksStep).toBe("s2");
    expect(stepTarget(host, "gone", "s1")).toBeNull();
    expect(stepTarget(host, 'cd"]', "s1")).toBeNull();
    expect(stepTarget(null, "cd", "s1")).toBeNull();
  });
});

describe("fixture clicks", () => {
  const feed = (cards: TaskCard[]): TasksFeed => ({
    v: 1,
    now: NOW,
    seenAt: NOW,
    areas: [{ id: "home", name: "Home" }],
    families: [],
    cards,
  });
  const view = {
    filter: null,
    scope: "area" as const,
    area: "home",
    openCard: "c9",
    openDone: [],
    phone: false,
    now: NOW,
  };

  it("the panel's Daa box and ⏰ button carry what the handlers read", () => {
    const host = document.createElement("div");
    host.innerHTML = tasksPanelHtml(
      feed([card()]),
      view,
      esc,
      () => `<div class="tasks-need">x</div>`,
    );
    const seen: Partial<DaaInput>[] = [];
    host.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement && t.dataset.tasksDaa !== undefined) {
        seen.push({
          needId: t.dataset.tasksDaa,
          cardId: t.dataset.cardId,
          stepId: t.dataset.stepId,
        });
      }
    });
    const box = host.querySelector<HTMLInputElement>("input[data-tasks-daa]")!;
    // A tap on the label's text clicks the box itself.
    host.querySelector<HTMLElement>(".ts-daa span")!.click();
    expect(box.checked).toBe(true);
    expect(seen).toEqual([{ needId: "p-1", cardId: "c9", stepId: "s1" }]);
    expect(daaPlan(daa(seen[0])).ok).toBe(true);

    const note = host.querySelector<HTMLElement>("[data-tasks-note]")!;
    expect([note.dataset.tasksNote, note.dataset.stepId]).toEqual(["c9", "s1"]);
    const row = note.closest<HTMLElement>("li[data-tasks-step]")!;
    expect([row.dataset.tasksStep, row.dataset.cardId]).toEqual(["s1", "c9"]);
  });

  it("a reminder line's step link names a row the panel draws", () => {
    const chat = document.createElement("div");
    chat.innerHTML = reminderLineHtml({
      idx: 4,
      uid: "u1",
      headline: "2 dropped asks",
      path: null,
      bodyHtml: "<p>body</p>",
      steps: reminderStepRefs(REMINDER),
      foldAttrs: () => "",
    });
    const opened: string[][] = [];
    chat.addEventListener("click", (e) => {
      const l = (e.target as HTMLElement).closest<HTMLElement>("[data-tasks-open-card]");
      if (l) opened.push([l.dataset.tasksOpenCard ?? "", l.dataset.tasksOpenStep ?? ""]);
    });
    chat.querySelector<HTMLElement>(".reminder-step-link")!.click();
    expect(opened).toEqual([["c9", "s1"]]);
    const panel = document.createElement("div");
    panel.innerHTML = tasksPanelHtml(feed([card()]), view, esc);
    expect(
      panel.querySelector(
        `li[data-tasks-step="${opened[0]![1]}"][data-card-id="${opened[0]![0]}"]`,
      ),
    ).not.toBeNull();
  });
});
