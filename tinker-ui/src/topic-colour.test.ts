// FORK 2026-12-22 (one colour per topic, owner 09:19: "The topics colors need to be consistent across.")
//
// What this is for: a topic (a Tasks card) is painted in ONE colour on every surface that shows it. How it was
// derived: the live census of 2026-12-22 found the Gantt bar fill in the family hue on 46 of 56 bars while the chip,
// Docket card and legend showed the topic colour. What would change it: a new surface that shows a topic is added to
// SURFACES below and drawn here; a surface that brings its own palette fails the render half or the source guard.
//
// The sentinel colour is in no palette (topic, family, model, job), so any surface that paints from another source
// shows up as a different value.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountAreaGantt, type Lane } from "./area-gantt-chart.ts";
import { renderLongjobRows, type LongjobRowDeps } from "./longjob-rows.js";
import {
  SUBJECT_PALETTE,
  subjectBadgeHtml,
  subjectLooksOf,
  topicBlocks,
  type SubjectExchange,
} from "./subject-groups.js";
import { tasksPanelHtml, type TaskCard, type TasksFeed } from "./tasks-panel.js";
import { ticketHtml, ticketOf, type TicketChat } from "./tickets-rail.js";

// Made-up chats and cards only: this repo is public.
const SENTINEL = "#123456";
const FAMILY = "#257de0";
const MODEL = "#ff00aa";
const h = 3600_000;
const now = Date.now();
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const WORKER = "agent:main:w1";

const board = [
  {
    id: "t-shed",
    area: "home",
    title: "Paint the shed",
    icon: "🧱",
    color: SENTINEL,
    createdAt: 0,
    steps: [{ ticket: { key: WORKER }, askedAt: now - 5 * h }],
  },
];
const looks = subjectLooksOf(board);

/** Every colour value a markup string paints (a CSS custom property or a style colour). */
const paints = (html: string) =>
  [...html.matchAll(/--(subject|tk-topic|job-topic)\s*:\s*(#[0-9a-f]{3,8})/gi)].map((m) => ({
    role: m[1],
    color: m[2].toLowerCase(),
  }));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("one colour per topic, every surface", () => {
  it("the sentinel is in no palette", () => {
    expect(SUBJECT_PALETTE.map((c) => c.toLowerCase())).not.toContain(SENTINEL);
    expect(looks.get("t-shed")!.color).toBe(SENTINEL);
  });

  it("mega-chat: the chip and the block's wash", () => {
    const chip = subjectBadgeHtml(looks.get("t-shed")!, esc);
    const units = [
      { key: "p", html: "<p>" },
      { key: "a", html: "<a>" },
    ];
    const ex: SubjectExchange[] = [
      {
        start: 0,
        end: 2,
        opener: true,
        owner: true,
        mark: { id: "t-shed", final: false },
        complete: true,
        answers: 1,
        report: null,
      },
    ];
    const block = topicBlocks(units, ex, looks, new Set(), esc)
      .map((u) => u.html)
      .join("");
    const all = paints(chip + block);
    expect(all.length).toBeGreaterThan(2);
    expect(new Set(all.map((p) => p.color))).toEqual(new Set([SENTINEL]));
  });

  it("Docket: the card", () => {
    const card = {
      id: "t-shed",
      area: "home",
      title: "Paint the shed",
      state: "going",
      line: "",
      lineAt: null,
      link: null,
      family: "paint",
      icon: "🧱",
      color: SENTINEL,
      createdAt: 0,
      changedAt: now - h,
      doneAt: null,
      dismissedAt: null,
      new: false,
      unchecked: false,
      steps: [],
    } as unknown as TaskCard;
    const feed = {
      v: 1,
      now,
      seenAt: now - h,
      areas: [{ id: "home", name: "Home" }],
      families: [{ id: "paint", name: "Paint", color: FAMILY }],
      cards: [card],
    } as TasksFeed;
    const html = tasksPanelHtml(
      feed,
      {
        filter: null,
        scope: "area",
        area: "home",
        openCard: null,
        openDone: [],
        phone: false,
        now,
        looks,
      } as never,
      esc,
    );
    const all = paints(html);
    expect(all.length).toBeGreaterThan(0);
    expect(new Set(all.map((p) => p.color))).toEqual(new Set([SENTINEL]));
  });

  it("Workers rail: the card's edge, its badge and its helpers; the model chip keeps the model colour", () => {
    const chat: TicketChat = {
      tabId: "tab-w1",
      key: WORKER,
      iconHtml: "📄",
      title: "Shed worker",
      current: false,
      closable: true,
      holds: [],
      unread: false,
      run: { color: MODEL },
      job: null,
      model: { name: "Model", color: MODEL },
      age: null,
      ctx: null,
      plan: null,
      text: { reply: "Painting.", prompt: "Paint it.", step: "" },
      chain: null,
    };
    const html = ticketHtml(ticketOf(chat), esc, {
      cards: board,
      looks,
      focus: null,
      match: (a, b) => a === b,
    });
    expect(html).toContain('data-topic-edge="t-shed"');
    const all = paints(html);
    expect(all.some((p) => p.role === "tk-topic")).toBe(true);
    expect(new Set(all.map((p) => p.color))).toEqual(new Set([SENTINEL]));
    expect(html).toContain(MODEL); // the model's colour is still there, as a model cue
  });

  it("Workers rail: a worker of two topics wears no single topic edge (no guess)", () => {
    const two = [...board, { ...board[0], id: "t-gate", title: "Fix the gate", color: FAMILY }];
    const html = ticketHtml(
      ticketOf({
        tabId: "tab-w1",
        key: WORKER,
        iconHtml: "📄",
        title: "Two jobs",
        current: false,
        closable: true,
        holds: [],
        unread: false,
        run: null,
        job: null,
        model: null,
        age: null,
        ctx: null,
        plan: null,
        text: { reply: "", prompt: "", step: "" },
        chain: null,
      }),
      esc,
      { cards: two, looks: subjectLooksOf(two), focus: null, match: (a, b) => a === b },
    );
    expect(html).not.toContain("data-topic-edge");
  });

  it("live rows under the thinking indicator: the topic edge; the dots keep their own colour", () => {
    const deps: LongjobRowDeps = {
      esc,
      modelIcon: () => "",
      modelLabel: (m) => m,
      dotColor: () => MODEL,
      phaseMs: 0,
      topic: { id: "t-shed", color: looks.get("t-shed")!.color },
    };
    const html = renderLongjobRows(
      [
        {
          id: "c1",
          kind: "child",
          label: "helper",
          session: WORKER,
          status: "running",
          startedAt: now - 60_000,
          updatedAt: now,
          agents: [{ label: "helper", model: "m1", status: "running" }],
        } as never,
        {
          id: "j1",
          kind: "process",
          label: "build",
          session: WORKER,
          status: "running",
          startedAt: now - 60_000,
          updatedAt: now,
        } as never,
      ],
      now,
      deps,
    );
    const all = paints(html);
    expect(all.length).toBeGreaterThan(0);
    expect(new Set(all.map((p) => p.color))).toEqual(new Set([SENTINEL]));
    expect(html).toMatch(/--thinking-dot-color:#[0-9a-f]{6}/i); // the dots keep their own (job/model) colour
    expect(html).not.toContain(`--thinking-dot-color:${SENTINEL}`);
  });

  it("Gantt: a bar that answers the topic is the topic colour throughout (texture, row hue, every piece)", async () => {
    const seg = (start: number, end: number, domain: string) => ({
      id: `s${start}`,
      ask: "a",
      start,
      end,
      status: "done",
      domain,
      summary: "",
      model: null,
      pictures: [],
      open: null,
    });
    const lane = (over: Partial<Lane>): Lane => ({
      id: WORKER,
      kind: "ticket",
      title: "Shed worker",
      state: "idle",
      domain: "paint",
      firstAt: now - 10 * h,
      lastAt: now - h,
      asks: [
        {
          id: "a1",
          text: "Paint it.",
          origin: "butler",
          start: now - 5 * h,
          end: null,
          state: "done",
          result: "",
        },
      ],
      segments: [seg(now - 5 * h, now - 4 * h, "paint"), seg(now - 4 * h, now - 3 * h, "fence")],
      pending: [],
      ...over,
    });
    const feed = {
      contract: 1,
      area: { name: "Home" },
      range: { from: now - 24 * h, to: now },
      domains: [
        { id: "paint", name: "Paint", color: FAMILY, what: "", workedMs: 0 },
        { id: "fence", name: "Fence", color: "#00b894", what: "", workedMs: 0 },
      ],
      lanes: [lane({ id: "root", kind: "trunk", title: "Butler", domain: "" }), lane({})],
      links: [],
      totals: { running: 0, waitingOwner: 0, pending: 0, done: 1 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => feed })),
    );
    const host = document.createElement("div");
    document.body.append(host);
    mountAreaGantt(
      host,
      "home",
      () => ({}),
      () => {},
      () => ({ cards: board, looks, focus: null }) as never,
    );
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const bar = host.querySelector<HTMLElement>(`.ag-task[data-lane="${WORKER}"]`)!;
    expect(bar.dataset.subject).toBe("t-shed");
    expect(bar.style.getPropertyValue("--subject").toLowerCase()).toBe(SENTINEL);
    const row = bar.closest<HTMLElement>("[style*='--hue']")!;
    expect(row.style.getPropertyValue("--hue").toLowerCase()).toBe(SENTINEL);
    const cv = document.createElement("div");
    cv.style.background = SENTINEL;
    const want = cv.style.background;
    const pieces = [...bar.querySelectorAll<HTMLElement>(".ag-piece")];
    expect(pieces.length).toBe(2); // the "fence" drift piece is in the topic colour too
    for (const p of pieces) {
      expect(p.style.background).toBe(want);
    }
  });
});

// The guard: a file that marks a topic in its markup (data-subject, data-topic-row, data-topic-edge) must take the
// colour from the shared look (subject-groups.ts), never from a palette of its own.
const SURFACES = new Set([
  "subject-groups.ts",
  "tasks-panel.ts",
  "tickets-rail.ts",
  "area-gantt-chart.ts",
  "longjob-rows.ts",
  "chat-units.ts",
  "app.ts",
]);

describe("no surface brings its own topic palette", () => {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"));

  it("every file that marks a topic is a known surface", () => {
    const marking = files.filter((f) =>
      /data-subject[=\s"`]|data-topic-row|data-topic-edge|dataset\.subject\b/.test(
        fs.readFileSync(path.join(dir, f), "utf8"),
      ),
    );
    expect(marking.filter((f) => !SURFACES.has(f))).toEqual([]);
  });

  it("no surface computes a topic colour except subject-groups.ts", () => {
    for (const f of SURFACES) {
      if (f === "subject-groups.ts") {
        continue;
      }
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      // a surface may read look.color / subjectLook(...).color; it may not hash a card id into a colour itself
      expect(src, f).not.toMatch(/SUBJECT_PALETTE\s*\[/);
      expect(src, f).not.toMatch(/function\s+subjectColor\b/);
    }
  });
});
