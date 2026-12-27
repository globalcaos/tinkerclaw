import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { panelHtml, type PanelEntry } from "./pending-panel.js";
import type { TasksFeed, TasksView } from "./tasks-panel.js";
import {
  feedOfArea,
  parseTaskDiscussLinks,
  pendingCardsOf,
  parseReminderState,
  popoverLeft,
  REMINDER_REREAD_MS,
  reminderEveryPopover,
  reminderEveryPopoverHtml,
  reminderHint,
  reminderHold,
  reminderSwitchHtml,
  reminderToggles,
  reminderUrl,
  taskDiscussDraft,
  taskLinksAnsweredBy,
  tasksBadgeHtml,
  tasksUrl,
  tasksViewAfter,
  withTaskDiscussLink,
} from "./tasks-wiring.js";

// FORK 2026-12-11 (tasks panel): the pure parts of the page wiring. Invented cards and keys only.
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const view = (over: Partial<TasksView> = {}): TasksView => ({
  filter: null,
  scope: "area",
  area: "garden",
  openCard: null,
  openDone: [],
  phone: false,
  now: 1000,
  ...over,
});

describe("tasks wiring", () => {
  it("asks for one area's board, encoded", () => {
    expect(tasksUrl("garden")).toBe("/api/tasks?area=garden");
    expect(tasksUrl("a b&c")).toBe("/api/tasks?area=a%20b%26c");
  });

  it("narrows a feed to one area, and keeps null", () => {
    const feed = {
      v: 1,
      now: 0,
      seenAt: 0,
      areas: [],
      families: [],
      cards: [
        { id: "t-1", area: "garden" },
        { id: "t-2", area: "kitchen" },
      ],
    } as unknown as TasksFeed;
    expect(feedOfArea(feed, "garden")?.cards.map((c) => c.id)).toEqual(["t-1"]);
    expect(feedOfArea(null, "garden")).toBeNull();
  });

  it("draws the badge: the number of open tasks (0 too), bright while some are new, and the dot", () => {
    const none = tasksBadgeHtml({ count: 0, dot: null });
    expect(none).toContain(">0<");
    expect(none).not.toContain("tasks-btn-count--new");
    const html = tasksBadgeHtml({ count: 3, dot: "red", total: 9 });
    expect(html).toContain(">9<");
    expect(html).toContain("tasks-btn-count--new");
    expect(html).toContain('aria-label="9 topics waiting for you, 3 new"');
    expect(html).toContain("tasks-btn-dot--red");
    const one = tasksBadgeHtml({ count: 0, dot: "gold", total: 1 });
    expect(one).toContain('aria-label="1 topic waiting for you"');
    expect(one).toContain("tasks-btn-dot--gold");
  });

  it("puts the reference in front, on its own line, and keeps what he typed", () => {
    const empty = taskDiscussDraft("", "Paint the fence", null);
    expect(empty.text).toBe('Regarding the topic "Paint the fence": ');
    expect(empty.caret).toBe(empty.text.length);
    expect(empty.marker).toBe('Regarding the topic "Paint the fence":');
    const kept = taskDiscussDraft("  use the blue one\n", "Paint the fence", "Buy paint");
    expect(kept.text).toBe(
      'Regarding the task "Buy paint" of "Paint the fence":\nuse the blue one',
    );
    expect(kept.caret).toBe(kept.text.length);
  });

  it("keeps the links of a good shape, one per card and root", () => {
    const a = { area: "garden", cardId: "t-1", stepId: null, root: "agent:main:r", marker: "M1" };
    const b = { ...a, stepId: "s2", marker: "M2" };
    const links = withTaskDiscussLink([a], b);
    expect(links).toEqual([b]);
    expect(parseTaskDiscussLinks(JSON.stringify([b, { area: "x" }, 7]))).toEqual([b]);
    expect(parseTaskDiscussLinks("{bad")).toEqual([]);
    expect(parseTaskDiscussLinks(null)).toEqual([]);
  });

  it("a prompt answers a link only in its root and while it still holds the reference", () => {
    const l = {
      area: "garden",
      cardId: "t-1",
      stepId: null,
      root: "agent:main:r",
      marker: 'Regarding the task "X":',
    };
    const same = (x: string, y: string) => x === y;
    expect(
      taskLinksAnsweredBy([l], "agent:main:r", 'Regarding the task "X":\nok', same).hit,
    ).toEqual([l]);
    expect(
      taskLinksAnsweredBy([l], "agent:main:other", 'Regarding the task "X":', same).hit,
    ).toEqual([]);
    expect(taskLinksAnsweredBy([l], "agent:main:r", "just ok", same).rest).toEqual([l]);
  });

  it("takes the pending panel's own card, without its head", () => {
    const entry: PanelEntry = {
      kind: "store",
      item: {
        area: "garden",
        id: "p-1",
        ticket: "agent:main:t1",
        title: "Which colour?",
        why: "",
        options: [
          { label: "Blue", text: "Blue" },
          { label: "Green", text: "Green" },
        ],
        before: null,
        recommended: null,
        by: "agent:main:t1",
        at: "2026-12-11T10:00:00Z",
        state: "open",
        round: 0,
      },
    };
    const panel = panelHtml(
      {
        entries: [entry],
        folded: false,
        now: 0,
        look: () => ({ iconHtml: "", name: "Fence" }),
        errors: new Map(),
        sent: null,
      },
      esc,
    );
    const cards = pendingCardsOf(panel);
    expect(cards.startsWith("<article")).toBe(true);
    expect(cards).toContain('data-pending-id="p-1"');
    expect(cards).toContain('data-pending-option="1"');
    expect(cards).not.toContain("pd-head");
    expect(pendingCardsOf("<p>other</p>")).toBe("");
  });

  it("changes the view on a tap", () => {
    expect(tasksViewAfter(view(), { kind: "filter", filter: "going" }).filter).toBe("going");
    expect(
      tasksViewAfter(view({ filter: "going" }), { kind: "filter", filter: "" }).filter,
    ).toBeNull();
    expect(tasksViewAfter(view(), { kind: "filter", filter: "bogus" }).filter).toBeNull();
    expect(tasksViewAfter(view({ filter: "done" }), { kind: "scope", scope: "all" })).toMatchObject(
      {
        scope: "all",
        filter: null,
      },
    );
    expect(tasksViewAfter(view(), { kind: "scope", scope: "nope" }).scope).toBe("area");
    const open = tasksViewAfter(view(), { kind: "card", id: "t-1" });
    expect(open.openCard).toBe("t-1");
    expect(tasksViewAfter(open, { kind: "card", id: "t-1" }).openCard).toBeNull();
    const done = tasksViewAfter(view(), { kind: "done-open", id: "t-1" });
    expect(done.openDone).toEqual(["t-1"]);
    expect(tasksViewAfter(done, { kind: "done-open", id: "t-1" }).openDone).toEqual([]);
    expect(tasksViewAfter(view(), { kind: "earlier" }).openEarlier).toBe(true);
    expect(tasksViewAfter(view(), { kind: "dismissed-open" }).openDismissed).toBe(true);
    expect(tasksViewAfter(view(), { kind: "more", section: "going" }).openMore).toEqual(["going"]);
    expect(tasksViewAfter(view(), { kind: "steps-more", id: "t-2" }).openSteps).toEqual(["t-2"]);
  });
});

// app.ts cannot be imported by a test, so its wiring is read from the source (the method of pending-tap.test.ts).
describe("app.ts and phone-mode.ts wire the Tasks panel (source check)", () => {
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  const read = (f: string) =>
    srcRoot ? readFileSync(join(srcRoot, f), "utf8").replace(/^\s*\/\/.*$/gm, "") : "";
  const app = read("app.ts");
  const phone = read("phone/phone-mode.ts");
  const slice = (src: string, from: string, to = "\n}\n") => {
    const at = src.indexOf(from);
    return at < 0 ? "" : src.slice(at, src.indexOf(to, at) + to.length);
  };

  it("draws Tasks right after the Gantt button, under the same condition", () => {
    const head = slice(app, "function renderChatHead(");
    const gantt = head.indexOf('id="desktop-area-gantt"');
    const tasks = head.indexOf('id="desktop-area-tasks"');
    expect(gantt).toBeGreaterThan(0);
    expect(tasks).toBeGreaterThan(gantt);
    expect(head.slice(head.lastIndexOf("(desktopAreaGantt", gantt), tasks)).not.toContain(': "")');
    expect(app).toContain('act === "area-tasks"');
    expect(app).toContain('id="desktop-area-tasks-pane"');
    expect(app).toContain('id="phone-tasks-pane"');
  });

  it("shows the phone's Tasks with the Gantt's own rule", () => {
    expect(phone).toContain("gantt.hidden = !group || !deps.toggleChart;");
    expect(phone).toContain("tasks.hidden = !group || !deps.toggleTasks;");
    expect(phone).toContain('btn.id === "phone-tasks"');
    expect(phone).toMatch(/deps\.closeTasks\?\.\(\) \|\| deps\.closeChart\?\.\(\)/);
  });

  it("opening one closes the other", () => {
    expect(slice(app, "function openDesktopTasks(")).toContain(
      "closeDesktopAreaChart(true, false)",
    );
    expect(slice(app, "function openDesktopAreaChart(")).toContain(
      "closeDesktopTasks(true, false)",
    );
    expect(slice(app, "function openPhoneTasks(")).toContain("closePhoneChart(true)");
    expect(slice(app, "function openPhoneChart(")).toContain("closePhoneTasks(true, true)");
  });

  it("a Daa that was not sent says why in words (the gateway's error is a plain object, 2026-12-14)", () => {
    const daa = slice(app, "async function tasksDaa(");
    expect(daa).toContain("showToast(`Not sent: ${describeHistoryError(err)}`");
    expect(daa).not.toContain("String(err)");
    expect(slice(app, "function describeHistoryError(")).toContain(
      "const m = (err as { message?: unknown } | null)?.message;",
    );
  });

  it("opens a path through the socket read, never on the gateway's machine", () => {
    const open = slice(app, "function openTaskLink(");
    // Since 2026-12-23 the read goes through readFileForPage, which shows the file in the page's language
    // (doc-in-spanish.ts); the socket read itself sits there.
    expect(open).toContain("readFileForPage(path, tab)");
    expect(open).toContain("viewerBlob(");
    expect(open).not.toContain("openExternalFile");
    const helper = slice(app, "function readFileForPage(");
    expect(helper).toContain("readDocInPageLang(");
    expect(helper).not.toContain("openExternalFile");
    const docs = read("doc-in-spanish.ts");
    expect(docs).toContain('"config.readExternalFile"');
    expect(docs).not.toContain("openExternalFile");
    // the tab is opened inside the click, before the read
    expect(open.indexOf("claimTab()")).toBeGreaterThan(0);
    expect(open.indexOf("claimTab()")).toBeLessThan(open.indexOf("readFileForPage("));
  });

  it("tells the card it was discussed only after the gateway took the prompt", () => {
    expect(app).toMatch(
      /notePendingDiscussSent\(discussReplies\);\s*noteTaskDiscussed\(taskDiscussed\);/,
    );
    expect(app).toContain("noteTaskDiscussed(entry.taskDiscussed);");
    expect(app).toContain("...(taskDiscussed.length ? { taskDiscussed } : {}),");
    expect(slice(app, "function noteTaskDiscussed(")).toContain('"/api/tasks/discussed"');
  });

  it("reads with the pending panel's headers, and a needs-you option goes to the pending panel's own handler", () => {
    const r = slice(app, "async function readTasks(");
    expect(r).toContain("...pendingSeatHeaders()");
    expect(r).toContain("res.status === 404");
    expect(app).toContain('onUiEvent("tasks"');
    expect(app).toContain('onPendingAct(opt, opt.closest<HTMLElement>(".tasks-need"))');
  });

  // FORK 2026-12-18 (topics weave s10): a failed read emptied the board and every topic chip read "Topic".
  it("any failed read keeps the last good board and logs its kind and caller", () => {
    const r = slice(app, "async function readTasks(");
    for (const kind of [
      'failed = "shape"',
      'failed = "404"',
      "failed = `http-${res.status}`",
      'failed = "network"',
    ]) {
      expect(r).toContain(kind);
    }
    expect(r).toMatch(/if \(failed\) \{\s*feed = kept;\s*tasksReadFailed\(failed, source,/);
    expect(app).not.toMatch(/readTasks\(\)/);
    expect(slice(app, "function tasksReadFailed(")).toContain("[tasks] read failed kind=");
    expect(slice(app, "function noteChatSubjects(")).toContain(
      "noteMissingLooks(areaId, states.messages.keys())",
    );
  });
});

// FORK 2026-12-12 (mega-chat reminder): the Auto-remind switch. Invented areas and paths; fetch is mocked.
describe("the Auto-remind switch", () => {
  const answer = (status: number, body: unknown = {}) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const setup = (reply: (url: string, init: RequestInit) => Response) => {
    let t = 1_000_000;
    const fetch = vi.fn(async (url: string, init: RequestInit) => reply(url, init));
    const changed = vi.fn();
    const failed = vi.fn();
    const r = reminderToggles({
      headers: () => ({ "X-Seat": "seat-1" }),
      changed,
      failed,
      now: () => t,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    return { r, fetch, changed, failed, tick: (ms: number) => (t += ms) };
  };
  const on = { ok: true, area: "garden", on: true, file: "/tmp/garden.md", lastAt: null };

  it("reads an area once, caches it, and reads again only after 60 s", async () => {
    const { r, fetch, changed, tick } = setup(() => answer(200, on));
    expect(r.stateOf("garden")).toBeNull();
    r.refresh("garden");
    r.refresh("garden"); // a burst of head redraws asks once
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(reminderUrl("garden"));
    expect(fetch.mock.calls[0][0]).toBe("/api/tasks/reminder?area=garden");
    expect((fetch.mock.calls[0][1].headers as Record<string, string>)["X-Seat"]).toBe("seat-1");
    expect(r.stateOf("garden")).toEqual({ on: true, everyMin: 60, file: "/tmp/garden.md" });
    expect(changed).toHaveBeenCalledWith("garden");
    tick(REMINDER_REREAD_MS - 1);
    r.refresh("garden");
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    r.refresh("kitchen"); // another area is its own read
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    tick(1);
    r.refresh("garden");
    await flush();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps no state from a bad answer", async () => {
    const { r } = setup(() => answer(404));
    r.refresh("garden");
    await flush();
    expect(r.stateOf("garden")).toBeNull();
  });

  it("a turn POSTs {area, on}, is drawn at once and kept on a 200", async () => {
    const { r, fetch, changed, failed } = setup((_url, init) =>
      init.method === "POST"
        ? answer(200, { ok: true, area: "garden", on: false })
        : answer(200, on),
    );
    r.refresh("garden");
    await flush();
    const done = r.set("garden", false);
    expect(r.stateOf("garden")?.on).toBe(false); // optimistic
    expect(await done).toBe(true);
    const post = fetch.mock.calls[1];
    expect(post[0]).toBe("/api/tasks/reminder");
    expect(post[1].method).toBe("POST");
    expect(JSON.parse(post[1].body as string)).toEqual({ area: "garden", on: false });
    expect(r.stateOf("garden")).toEqual({ on: false, everyMin: 60, file: "/tmp/garden.md" });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(failed).not.toHaveBeenCalled();
  });

  it("puts the switch back and says so on a 500", async () => {
    const { r, failed } = setup((_url, init) =>
      init.method === "POST" ? answer(500) : answer(200, on),
    );
    r.refresh("garden");
    await flush();
    expect(await r.set("garden", false)).toBe(false);
    expect(r.stateOf("garden")).toEqual({ on: true, everyMin: 60, file: "/tmp/garden.md" });
    expect(failed).toHaveBeenCalledWith(expect.stringContaining("HTTP 500"));
  });

  it("draws checked from the cache, disabled while unread, the md file in its tooltip", () => {
    const html = reminderSwitchHtml({
      id: "desktop-area-remind",
      state: { on: true, everyMin: 60, file: `/tmp/"a".md` },
    });
    const el = document.createElement("div");
    el.innerHTML = html;
    const input = el.querySelector<HTMLInputElement>("#desktop-area-remind")!;
    expect(input.getAttribute("role")).toBe("switch");
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(false);
    expect(el.querySelector(".area-remind-group")!.getAttribute("data-hint")).toBe(
      `Auto-remind: reminds the butler every 1 h when asks drop, and sends memory recall · hold or right-click for the interval · prompt: /tmp/"a".md`,
    );
    expect(el.querySelector("label")!.textContent).toBe("");
    el.innerHTML = reminderSwitchHtml({ id: "x", state: { on: false, everyMin: 60, file: null } });
    expect(el.querySelector<HTMLInputElement>("#x")!.checked).toBe(false);
    el.innerHTML = reminderSwitchHtml({ id: "x", state: null });
    expect(el.querySelector<HTMLInputElement>("#x")!.disabled).toBe(true);
  });
});

// FORK 2026-12-13 (reminder interval; compact head): the long press, its popover and the interval in the cache.
describe("the reminder interval", () => {
  const answer = (status: number, body: unknown = {}) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const read = {
    ok: true,
    area: "garden",
    on: true,
    everyMin: 15,
    file: "/tmp/garden.md",
    lastAt: null,
  };

  it("reads everyMin; an older server or a value off the list reads as 60", () => {
    expect(parseReminderState(read)).toEqual({ on: true, everyMin: 15, file: "/tmp/garden.md" });
    expect(parseReminderState({ ok: true, on: false })?.everyMin).toBe(60);
    expect(parseReminderState({ ok: true, on: false, everyMin: 45 })?.everyMin).toBe(60);
    expect(parseReminderState({ ok: true, on: false, everyMin: "30" })?.everyMin).toBe(60);
  });

  it("the tooltip names the interval, the long press and the prompt file", () => {
    expect(reminderHint({ on: true, everyMin: 15, file: null })).toBe(
      "Auto-remind: reminds the butler every 15 min when asks drop, and sends memory recall · hold or right-click for the interval",
    );
    expect(reminderHint(null)).toContain("every 1 h");
    expect(reminderHint({ on: false, everyMin: 240, file: "/tmp/r.md" })).toContain(
      "every 4 h when asks drop",
    );
  });

  it("the switch alone: no word, no ⏰ button, the group is what a long press opens", () => {
    for (const phone of [false, true]) {
      const el = document.createElement("div");
      el.innerHTML = reminderSwitchHtml({
        id: phone ? "phone-remind" : "desktop-area-remind",
        state: phone ? null : { on: true, everyMin: 30, file: "/tmp/r.md" },
        phone,
        hidden: phone,
      });
      const group = el.querySelector<HTMLElement>(".area-remind-group")!;
      expect(group.hasAttribute("data-remind-hold")).toBe(true);
      expect(group.getAttribute("aria-haspopup")).toBe("menu");
      expect(group.classList.contains("phone-remind")).toBe(phone);
      expect(group.hidden).toBe(phone);
      expect(group.textContent).toBe("");
      expect(el.querySelector("button")).toBeNull();
      expect(el.querySelector("[data-remind-every]")).toBeNull();
      expect(group.querySelector("label")!.hasAttribute("data-hint")).toBe(false);
    }
  });

  it("a long press opens the panel without turning the switch; a short tap turns it; right-click opens it", () => {
    vi.useFakeTimers();
    document.body.innerHTML = reminderSwitchHtml({
      id: "desktop-area-remind",
      state: { on: false, everyMin: 60, file: null },
    });
    const group = document.querySelector<HTMLElement>(".area-remind-group")!;
    const input = document.querySelector<HTMLInputElement>("#desktop-area-remind")!;
    const open = vi.fn();
    const stop = reminderHold({ open });
    const press = (x = 5, y = 5) =>
      input.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: y }),
      );
    const up = () => input.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    // long press
    press();
    vi.advanceTimersByTime(600);
    up();
    input.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(group);
    expect(input.checked).toBe(false);
    // short tap
    press();
    vi.advanceTimersByTime(100);
    up();
    input.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(input.checked).toBe(true);
    // a finger that moves is scrolling
    press(5, 5);
    input.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 5, clientY: 40 }));
    vi.advanceTimersByTime(600);
    expect(open).toHaveBeenCalledTimes(1);
    // right-click
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    input.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    // unread (disabled): nothing opens
    input.disabled = true;
    press();
    vi.advanceTimersByTime(600);
    expect(open).toHaveBeenCalledTimes(2);
    stop();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("the popover lists the five intervals, the current one marked", () => {
    const el = document.createElement("div");
    el.innerHTML = reminderEveryPopoverHtml(60);
    const opts = [...el.querySelectorAll<HTMLElement>("[data-every]")];
    expect(opts.map((o) => o.textContent)).toEqual(["15 min", "30 min", "✓1 h", "2 h", "4 h"]);
    expect(opts.map((o) => o.dataset.every)).toEqual(["15", "30", "60", "120", "240"]);
    expect(opts.map((o) => o.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(el.querySelectorAll(".is-current")).toHaveLength(1);
  });

  it("the popover stays inside a 390 px screen", () => {
    expect(popoverLeft({ left: 300, right: 340 }, 140, 390)).toBe(200);
    expect(popoverLeft({ left: 40, right: 80 }, 140, 390)).toBe(8);
    expect(popoverLeft({ left: 360, right: 400 }, 140, 390)).toBe(242);
  });

  it("opens under the switch, a tap on an interval saves and closes; Escape and a tap outside close", () => {
    document.body.innerHTML = reminderSwitchHtml({
      id: "desktop-area-remind",
      state: { on: true, everyMin: 60, file: null },
    });
    const btn = document.querySelector<HTMLElement>(".area-remind-group")!;
    const setEvery = vi.fn();
    const pop = reminderEveryPopover({ setEvery });
    pop.toggle(btn, "garden", 60);
    expect(pop.isOpen()).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.getAttribute("data-every")).toBe("60");
    document.querySelector<HTMLElement>('.area-remind-pop [data-every="15"]')!.click();
    expect(setEvery).toHaveBeenCalledWith("garden", 15);
    expect(pop.isOpen()).toBe(false);
    expect(document.querySelector(".area-remind-pop")).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    pop.toggle(btn, "garden", 15);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(pop.isOpen()).toBe(false);
    expect(document.activeElement).toBe(document.querySelector("#desktop-area-remind"));
    pop.toggle(btn, "garden", 15);
    document
      .querySelector(".area-remind-pop")!
      .dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(pop.isOpen()).toBe(true); // a tap inside keeps it
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(pop.isOpen()).toBe(false);
    pop.toggle(btn, "garden", 15);
    pop.toggle(btn, "garden", 15); // the same switch again closes it
    expect(pop.isOpen()).toBe(false);
    pop.show(btn, "garden", 15);
    pop.show(btn, "garden", 15); // a long press and its contextmenu: still open
    expect(pop.isOpen()).toBe(true);
    pop.close();
    expect(setEvery).toHaveBeenCalledTimes(1);
    document.body.innerHTML = "";
  });

  it("setEvery POSTs {area, everyMin}, keeps the switch, and puts it back on a refusal", async () => {
    let postStatus = 200;
    const fetch = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === "POST" ? answer(postStatus, { ok: postStatus === 200 }) : answer(200, read),
    );
    const failed = vi.fn();
    const r = reminderToggles({
      headers: () => ({}),
      changed: () => {},
      failed,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    r.refresh("garden");
    await flush();
    const done = r.setEvery("garden", 120);
    expect(r.stateOf("garden")).toEqual({ on: true, everyMin: 120, file: "/tmp/garden.md" });
    expect(await done).toBe(true);
    expect(JSON.parse(fetch.mock.calls[1][1].body as string)).toEqual({
      area: "garden",
      everyMin: 120,
    });
    await r.set("garden", false);
    expect(r.stateOf("garden")).toEqual({ on: false, everyMin: 120, file: "/tmp/garden.md" });
    postStatus = 400;
    expect(await r.setEvery("garden", 15)).toBe(false);
    expect(r.stateOf("garden")?.everyMin).toBe(120);
    expect(failed).toHaveBeenCalledWith("The reminder interval was not saved (HTTP 400)");
  });
});

describe("app.ts draws the Auto-remind switch only where the Tasks button is (source check)", () => {
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  const app = srcRoot ? readFileSync(join(srcRoot, "app.ts"), "utf8") : "";
  const head = app.slice(app.indexOf("function renderChatHead("));

  it("right after Tasks, inside the same desktopAreaGantt branch, from the cache", () => {
    const tasks = head.indexOf('id="desktop-area-tasks"');
    const remind = head.indexOf('reminderSwitchHtml({ id: "desktop-area-remind"');
    expect(tasks).toBeGreaterThan(0);
    expect(remind).toBeGreaterThan(tasks);
    expect(head.slice(tasks, remind)).not.toContain(': "")');
    expect(head.slice(remind, remind + 200)).toContain(': "")');
    expect(head.slice(remind, remind + 120)).toContain("reminders.stateOf(area.id)");
    expect(app.match(/id="desktop-area-remind"|id: "desktop-area-remind"/g)).toHaveLength(1);
  });
});
