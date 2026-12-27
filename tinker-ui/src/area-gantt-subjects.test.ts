import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SUBJECTS,
  mountAreaGantt,
  subjectsInView,
  taskOf,
  type GanttSubjects,
  type Lane,
} from "./area-gantt-chart.ts";
import { subjectLooksOf } from "./subject-groups.js";

// Made-up chats and cards only: this repo is public.
const h = 3600_000;
const now = Date.now();
const lane = (over: Partial<Lane> = {}): Lane => ({
  id: "agent:main:w1",
  kind: "ticket",
  title: "Paint the shed",
  state: "idle",
  domain: "paint",
  firstAt: now - 10 * h,
  lastAt: now - 1 * h,
  asks: [],
  segments: [],
  pending: [],
  ...over,
});
const seg = (start: number, end: number | null, status = "done") => ({
  id: `s${start}`,
  ask: "a",
  start,
  end,
  status,
  domain: "paint",
  summary: "",
  model: null,
  pictures: [],
  open: null,
});
const butlerAsk = (start: number, text = "Paint it blue.") => ({
  id: `a${start}`,
  text,
  origin: "butler",
  start,
  end: null,
  state: "done",
  result: "",
});
/** A worker that got one ask `hoursAgo` and worked one hour on it. */
const worker = (id: string, hoursAgo: number, over: Partial<Lane> = {}) =>
  lane({
    id: `agent:main:${id}`,
    title: `Job ${id}`,
    asks: [butlerAsk(now - hoursAgo * h)],
    segments: [seg(now - hoursAgo * h, now - (hoursAgo - 1) * h)],
    ...over,
  });
const card = (id: string, title: string, steps: [string, number][], color = "#257de0") => ({
  id,
  title,
  icon: "🧱",
  color,
  createdAt: 0,
  steps: steps.map(([w, hoursAgo]) => ({
    ticket: { key: `agent:main:${w}` },
    askedAt: now - hoursAgo * h,
  })),
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  document.body.className = "";
});

async function mount(lanes: Lane[], subjects: () => GanttSubjects | undefined) {
  const feed = {
    contract: 1,
    area: { name: "Home" },
    range: { from: now - 24 * h, to: now },
    domains: [{ id: "paint", name: "Paint", color: "#257de0", what: "", workedMs: 0 }],
    lanes: [lane({ id: "root", kind: "trunk", title: "Butler", domain: "" }), ...lanes],
    links: [],
    totals: { running: 0, waitingOwner: 0, pending: 0, done: lanes.length },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => feed })),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const chart = mountAreaGantt(
    host,
    "home",
    () => ({}),
    () => {},
    subjects,
  );
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return { chart, host };
}

const bar = (host: HTMLElement, w: string) =>
  host.querySelector<HTMLElement>(`.ag-task[data-lane="agent:main:${w}"]`)!;
const badges = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLElement>(".ag-subjects .subject-badge")].map((b) => ({
    id: b.dataset.subjectFocus ?? b.getAttribute("data-subject-focus"),
    count: b.querySelector(".subject-badge-count")?.textContent,
    focus: b.classList.contains("is-focus"),
  }));

describe("subjectsInView", () => {
  it("counts bars per subject, most recent bar first, and skips bars with none", () => {
    expect(
      subjectsInView([
        { subject: "t-old", end: 10 },
        { subject: "t-new", end: 50 },
        { subject: null, end: 99 },
        { subject: "t-old", end: 20 },
      ]),
    ).toEqual([
      { id: "t-new", tasks: 1, last: 50 },
      { id: "t-old", tasks: 2, last: 20 },
    ]);
  });
});

describe("taskOf askAt", () => {
  it("is the first split's time, else the brief ask's start", () => {
    const l = worker("w1", 5);
    expect(taskOf(l, [], now).askAt).toBe(now - 5 * h);
    const split = {
      kind: "dispatch",
      from: { lane: "root", at: now - 6 * h },
      to: { lane: l.id, at: now - 5 * h },
      note: "Sent to w1: paint the shed.",
      evidence: "",
      group: null,
    };
    expect(taskOf(l, [split], now).askAt).toBe(now - 6 * h);
  });
});

describe("the chart's subjects", () => {
  const cards = [
    card("t-shed", "Shed", [["w1", 5]]),
    card("t-fence", "Fence", [
      ["w2", 3],
      ["w3", 2],
    ]),
  ];
  const subjects = (focus: string | null = null): GanttSubjects => ({
    looks: subjectLooksOf(cards),
    cards,
    focus,
  });
  const lanes = () => [worker("w1", 5), worker("w2", 3), worker("w3", 2), worker("w4", 4)];

  it("gives a bar its subject's texture and icon, and leaves a bar with no subject plain", async () => {
    const { chart, host } = await mount(lanes(), () => subjects());
    const shed = bar(host, "w1"),
      fence = bar(host, "w2"),
      plain = bar(host, "w4");
    expect(shed.dataset.subject).toBe("t-shed");
    // Same colour, same age: textures by id, so the fence is solid and the shed dotted.
    expect(fence.dataset.texture).toBe("solid");
    expect(shed.dataset.texture).toBe("dots");
    expect(shed.querySelector(".ag-texture")).not.toBeNull();
    expect(shed.querySelector(".ag-subject-icon")?.textContent).toBe("🧱");
    expect(shed.ariaLabel).toContain("Shed");
    // The texture layer sits over the pieces; the hue is still the family's.
    const kids = [...shed.children].map((c) => c.className);
    expect(kids.indexOf("ag-texture")).toBeGreaterThan(kids.indexOf("ag-piece"));
    expect(plain.dataset.texture).toBeUndefined();
    expect(plain.querySelector(".ag-texture, .ag-subject-icon")).toBeNull();
    chart();
  });

  it("lists the subjects with bars in view, with task counts, most recent first, above the families", async () => {
    const { chart, host } = await mount(lanes(), () => subjects());
    expect(badges(host)).toEqual([
      { id: "t-fence", count: "2 tasks", focus: false },
      { id: "t-shed", count: "1 task", focus: false },
    ]);
    const row = host.querySelector(".ag-subjects")!;
    expect(row.nextElementSibling?.classList.contains("ag-families")).toBe(true);
    expect(host.querySelectorAll(".ag-fam").length).toBeGreaterThan(0);
    chart();
  });

  it("dims the other rows and lights the subject's bars while a subject is in focus", async () => {
    let focus: string | null = null;
    const { chart, host } = await mount(lanes(), () => subjects(focus));
    expect(host.querySelectorAll(".ag-row.ag-dim").length).toBe(0);
    focus = "t-fence";
    chart.repaint();
    const dimmed = (w: string) => bar(host, w).closest(".ag-row")!.classList.contains("ag-dim");
    expect(dimmed("w2")).toBe(false);
    expect(dimmed("w3")).toBe(false);
    expect(dimmed("w1")).toBe(true);
    expect(dimmed("w4")).toBe(true);
    expect(bar(host, "w2").classList.contains("ag-lit")).toBe(true);
    expect(bar(host, "w1").classList.contains("ag-lit")).toBe(false);
    expect(badges(host).find((b) => b.id === "t-fence")?.focus).toBe(true);
    // The butler's row is never dimmed by a subject.
    expect(host.querySelector(".ag-trunk")?.classList.contains("ag-dim")).toBe(false);
    chart();
  });

  it("keeps the focused subject's badge when none of its bars is in view", async () => {
    const { chart, host } = await mount(lanes(), () => subjects("t-elsewhere"));
    expect(badges(host).at(-1)).toEqual({ id: "t-elsewhere", count: "none in view", focus: true });
    chart();
  });

  it("names the subject in a bar's card, above the ask", async () => {
    const { chart, host } = await mount(lanes(), () => subjects());
    bar(host, "w1").dispatchEvent(new Event("focus"));
    const tip = document.querySelector<HTMLElement>(".ag-tip")!;
    expect(tip.hidden).toBe(false);
    const sub = tip.querySelector(".ag-tip-subject")!;
    expect(sub.querySelector(".subject-badge")?.getAttribute("data-subject-focus")).toBe("t-shed");
    expect(sub.previousElementSibling?.tagName).toBe("STRONG");
    expect(sub.nextElementSibling?.textContent).toBe("Paint it blue.");
    chart();
  });

  it("shows 12 subjects, then +N that opens the rest", async () => {
    const many = Array.from({ length: MAX_SUBJECTS + 2 }, (_, i) => `m${i}`);
    const manyCards = many.map((w, i) => card(`t-${w}`, `S${i}`, [[w, 20 - i]]));
    const { chart, host } = await mount(
      many.map((w, i) => worker(w, 20 - i)),
      () => ({ looks: subjectLooksOf(manyCards), cards: manyCards, focus: null }),
    );
    expect(badges(host).length).toBe(MAX_SUBJECTS);
    expect(badges(host)[0].id).toBe(`t-m${many.length - 1}`);
    const more = host.querySelector<HTMLButtonElement>(".ag-subjects-more")!;
    expect(more.textContent).toBe("+2");
    more.click();
    expect(badges(host).length).toBe(MAX_SUBJECTS + 2);
    expect(host.querySelector(".ag-subjects-more")?.textContent).toBe("Fewer");
    chart();
  });

  it("draws as before when the page passes no subjects", async () => {
    const { chart, host } = await mount(lanes(), () => undefined);
    expect(host.querySelector(".ag-subjects")).toBeNull();
    expect(host.querySelector(".ag-task[data-texture]")).toBeNull();
    expect(host.querySelectorAll(".ag-task").length).toBe(4);
    chart();
  });
});
