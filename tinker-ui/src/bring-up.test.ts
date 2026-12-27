import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The server modules run on plain Node, as in production, not through Vite: Vite cannot resolve the collector's
// node:sqlite in a jsdom test. Node 22.12+ loads these ES modules with require (none uses top-level await).
const nodeRequire = (process as any).getBuiltinModule("node:module").createRequire(import.meta.url);
const SERVER = "../../extensions/tinkerclaw-megachat/lib/";
const { createBringUpApi } = nodeRequire(`${SERVER}bring-up-api.mjs`);
const { collectBringUps } = nodeRequire(`${SERVER}bring-up-sources.mjs`);
const { addItem, answerItem, pendingDirFor } = nodeRequire(`${SERVER}pending-decisions.mjs`);
import {
  BRING_UP_PAUSE_MS,
  GLIMPSE_DWELL_MS,
  UNDO_MS,
  bringUpDraft,
  createBringUp,
  openTarget,
  parseOffer,
  type BringUpChat,
  type BringUpDeps,
} from "./bring-up.js";

// Fixture only: no real mail, chat or network. fetch is a stub that records bodies.
const ITEM = {
  token: "t-1",
  line: "Lena answered the quote mail.",
  source: "zen",
  sourceId: "work:c063cfec45df0d06",
  area: "orbis",
};

type Rig = ReturnType<typeof rig>;
function rig(
  layout: "desk" | "touch",
  reply: (body: any) => Response | Promise<Response>,
  { chat: chat0, ...over }: Partial<Omit<BringUpDeps, "chat">> & { chat?: BringUpChat } = {},
) {
  document.body.innerHTML = `<div id="bring-up" class="bring-up-host" hidden></div><textarea id="ta"></textarea>`;
  const bodies: any[] = [];
  let chat: BringUpChat | null = chat0 ?? { sessionKey: "agent:main:tinker:root1", area: "orbis" };
  let typing = false;
  let present = true;
  let busy = false;
  let visible = true;
  let ratioCb: ((r: number) => void) | null = null;
  const subs = new Set<() => void>();
  const opened: string[] = [];
  const fetchStub = vi.fn(async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return reply(body);
  });
  const deps: BringUpDeps = {
    host: () => document.getElementById("bring-up"),
    chat: () => chat,
    busy: () => busy,
    presence: {
      fresh: () => present,
      typing: () => typing,
      onChange: (cb) => {
        subs.add(cb);
        return () => subs.delete(cb);
      },
    },
    headers: () => ({ "X-Tinker-Seat": "s1" }),
    open: {
      task: (a, id) => opened.push(`task:${a}:${id}`),
      decision: (a, id) => opened.push(`decision:${a}:${id}`),
      area: (a) => opened.push(`area:${a}`),
    },
    draft: () => (document.getElementById("ta") as HTMLTextAreaElement).value,
    setDraft: (t) => {
      (document.getElementById("ta") as HTMLTextAreaElement).value = t;
    },
    fetch: fetchStub as unknown as typeof fetch,
    onScreen: () => visible,
    touch: () => layout === "touch",
    observe: (_el, cb) => {
      ratioCb = cb;
      return () => {
        ratioCb = null;
      };
    },
    ...over,
  };
  // Zen Mail is a link: what the browser is told to follow is what opened (a cancelled click opens nothing).
  document.getElementById("bring-up")!.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a");
    if (a && !e.defaultPrevented) opened.push(`${a.target}:${a.getAttribute("href")}`);
    if (a) e.preventDefault();
  });
  const bu = createBringUp(deps);
  return {
    bu,
    bodies,
    fetchStub,
    opened,
    set: (o: {
      chat?: BringUpChat | null;
      typing?: boolean;
      present?: boolean;
      busy?: boolean;
      visible?: boolean;
    }) => {
      if ("chat" in o) chat = o.chat!;
      if (o.typing !== undefined) typing = o.typing;
      if (o.present !== undefined) present = o.present;
      if (o.busy !== undefined) busy = o.busy;
      if (o.visible !== undefined) visible = o.visible;
    },
    fireChange: () => subs.forEach((cb) => cb()),
    ratio: (r: number) => ratioCb?.(r),
    lines: () => document.querySelectorAll(".bring-up"),
    btn: (a: string) => document.querySelector<HTMLButtonElement>(`[data-bring-up="${a}"]`),
  };
}
const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
const offerThen = (item: unknown) => (b: any) =>
  b.op === "offer" ? ok({ item }) : ok({ ok: true });

async function settle(r: Rig) {
  r.bu.onAnswerEnded("agent:main:tinker:root1");
  await vi.advanceTimersByTimeAsync(BRING_UP_PAUSE_MS + 10);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("parseOffer", () => {
  it("accepts a clean item and refuses anything off-shape", () => {
    expect(parseOffer({ item: ITEM })?.token).toBe("t-1");
    expect(parseOffer({ item: null })).toBeNull();
    expect(parseOffer({ item: { ...ITEM, source: "mail" } })).toBeNull();
    expect(parseOffer({ item: { ...ITEM, sourceId: "https://evil.example/x" } })).toBeNull();
    expect(parseOffer({ item: { ...ITEM, source: "task", sourceId: "../../etc" } })).toBeNull();
    expect(parseOffer({ item: { ...ITEM, area: "a b" } })).toBeNull();
    expect(parseOffer({ item: { ...ITEM, line: "  \n " } })).toBeNull();
    expect(parseOffer("<b>x</b>")).toBeNull();
    // A task is a board card id, never an agent ticket key.
    expect(
      parseOffer({ item: { ...ITEM, source: "task", sourceId: "t-mxj9h8us0abc" } })?.sourceId,
    ).toBe("t-mxj9h8us0abc");
    expect(
      parseOffer({ item: { ...ITEM, source: "task", sourceId: "agent:main:tinker:mxj9h8us" } }),
    ).toBeNull();
    expect(parseOffer({ item: { ...ITEM, sourceId: 7 } })).toBeNull();
    expect(parseOffer({ item: { ...ITEM, source: "", sourceId: "" } })).toBeNull();
  });

  it("keeps a redacted line (empty sourceId) as redacted, for every source", () => {
    for (const source of ["zen", "task", "decision"]) {
      const it = parseOffer({ item: { ...ITEM, source, sourceId: "", area: "home" } });
      expect(it).toMatchObject({ source, sourceId: "", area: "home", redacted: true });
    }
    expect(parseOffer({ item: ITEM })?.redacted).toBe(false);
  });

  it("drops the server's own 'By the way:' lead so it is not said twice", () => {
    expect(
      parseOffer({ item: { ...ITEM, line: "By the way: one item in Home needs you." } })?.line,
    ).toBe("one item in Home needs you.");
  });
});

describe("openTarget", () => {
  const item = (o: object) => parseOffer({ item: { ...ITEM, ...o } })!;
  it("named items open only in their own area; redacted ones only at a safe home", () => {
    expect(openTarget(item({}), "orbis")).toEqual({ kind: "zen", id: "work:c063cfec45df0d06" });
    expect(openTarget(item({}), "home")).toBeNull();
    expect(openTarget(item({ source: "task", sourceId: "t-c1" }), "orbis")).toEqual({
      kind: "task",
      area: "orbis",
      id: "t-c1",
    });
    expect(openTarget(item({ sourceId: "" }), "orbis")).toEqual({ kind: "zen-home" });
    expect(openTarget(item({ sourceId: "", area: "home" }), "orbis")).toEqual({ kind: "zen-home" });
    const crossTask = item({ source: "task", sourceId: "", area: "home" });
    expect(openTarget(crossTask, "orbis")).toBeNull();
    expect(openTarget(crossTask, "orbis", (a) => a === "home")).toEqual({
      kind: "area",
      area: "home",
    });
    // A redacted item of the area on screen has no other place to go.
    expect(openTarget(item({ source: "decision", sourceId: "" }), "orbis", () => true)).toBeNull();
  });
});

describe("bringUpDraft", () => {
  it("keeps his draft and quotes the line", () => {
    expect(bringUpDraft("X", "half typed  ").text).toBe('half typed\n\nAbout "X": ');
  });
});

for (const layout of ["desk", "touch"] as const) {
  describe(`bring-up (${layout})`, () => {
    it("shows one plain line after a pause, with accessible buttons", async () => {
      const r = rig(layout, offerThen({ ...ITEM, line: "<img src=x onerror=alert(1)> hi" }));
      await settle(r);
      expect(r.bodies[0]).toEqual({ op: "offer", sessionKey: "agent:main:tinker:root1" });
      const init = r.fetchStub.mock.calls[0][1] as RequestInit;
      expect((init.headers as Record<string, string>)["X-Tinker-Seat"]).toBe("s1");
      expect(r.lines()).toHaveLength(1);
      expect(document.querySelector("img")).toBeNull();
      expect(r.lines()[0].textContent).toContain("By the way, <img");
      expect(r.lines()[0].classList.contains("bring-up--touch")).toBe(layout === "touch");
      for (const a of ["open", "discuss", "dismiss"]) {
        expect(r.btn(a)?.getAttribute("aria-label")).toBeTruthy();
      }
      for (const a of ["discuss", "dismiss"]) expect(r.btn(a)?.type).toBe("button");
      // Zen Mail is a page of its own: a real link, so a long press offers "open in new tab".
      expect(r.btn("open")?.outerHTML).toContain(
        'href="/zen/?card=work%3Ac063cfec45df0d06" target="_blank"',
      );
      expect(document.getElementById("bring-up")!.hidden).toBe(false);
    });

    it("missing backend or an error shows nothing and does not retry", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const r = rig(layout, () => new Response("nope", { status: 404 }));
      await settle(r);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(r.lines()).toHaveLength(0);
      expect(r.fetchStub).toHaveBeenCalledTimes(1);
      const r2 = rig(layout, () => Promise.reject(new TypeError("offline")));
      await settle(r2);
      expect(r2.lines()).toHaveLength(0);
      err.mockRestore();
    });

    it("asks nothing without presence, while busy, hidden, or off the mega-chat", async () => {
      const r = rig(layout, offerThen(ITEM));
      r.set({ present: false });
      await settle(r);
      r.set({ present: true, busy: true });
      await settle(r);
      r.set({ busy: false, visible: false });
      await settle(r);
      r.set({ visible: true, chat: null });
      r.bu.onChatSettled();
      await vi.advanceTimersByTimeAsync(BRING_UP_PAUSE_MS + 10);
      expect(r.fetchStub).not.toHaveBeenCalled();
    });

    it("the figure's click asks at once, without the pause, and says what it did", async () => {
      const r = rig(layout, offerThen(ITEM));
      r.set({ present: false });
      await expect(r.bu.now()).resolves.toBe("shown");
      expect(r.bodies[0]).toEqual({ op: "offer", sessionKey: "agent:main:tinker:root1" });
      expect(r.lines()).toHaveLength(1);
      await expect(r.bu.now()).resolves.toBe("shown");
      expect(r.fetchStub).toHaveBeenCalledTimes(1);
      const r2 = rig(layout, offerThen(null));
      await expect(r2.bu.now()).resolves.toBe("none");
      r2.set({ chat: null });
      await expect(r2.bu.now()).resolves.toBe("elsewhere");
    });

    it("waits for the typing pause, then asks once", async () => {
      const r = rig(layout, offerThen(ITEM));
      r.set({ typing: true });
      await settle(r);
      expect(r.fetchStub).not.toHaveBeenCalled();
      r.set({ typing: false });
      r.fireChange();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.fetchStub).toHaveBeenCalledTimes(1);
      r.fireChange();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.fetchStub).toHaveBeenCalledTimes(1);
      expect(r.lines()).toHaveLength(1);
    });

    it("drops a stale answer: chat changed, area changed, or he started typing", async () => {
      let release!: (v: Response) => void;
      const r = rig(layout, (b) =>
        b.op === "offer" ? new Promise((res) => (release = res)) : ok({ ok: true }),
      );
      await settle(r);
      r.set({ chat: { sessionKey: "agent:main:tinker:other", area: "orbis" } });
      release(ok({ item: ITEM }));
      await vi.advanceTimersByTimeAsync(0);
      expect(r.lines()).toHaveLength(0);

      const r2 = rig(layout, offerThen({ ...ITEM, area: "home" }));
      await settle(r2);
      expect(r2.lines()).toHaveLength(0);

      let rel3!: (v: Response) => void;
      const r3 = rig(layout, (b) =>
        b.op === "offer" ? new Promise((res) => (rel3 = res)) : ok({ ok: true }),
      );
      await settle(r3);
      r3.set({ typing: true });
      rel3(ok({ item: ITEM }));
      await vi.advanceTimersByTimeAsync(0);
      expect(r3.lines()).toHaveLength(0);
    });

    it("one line at a time; later pauses and sync do not duplicate it", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      await settle(r);
      r.bu.onChatSettled();
      await vi.advanceTimersByTimeAsync(BRING_UP_PAUSE_MS + 10);
      r.bu.sync();
      expect(r.lines()).toHaveLength(1);
      expect(r.fetchStub).toHaveBeenCalledTimes(1);
      r.set({ chat: { sessionKey: "agent:main:tinker:root2", area: "home" } });
      r.bu.sync();
      expect(r.lines()).toHaveLength(0);
    });

    it("glimpse only after 60% visible for 2.5 s of continuous dwell, once", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      r.ratio(0.5);
      await vi.advanceTimersByTimeAsync(GLIMPSE_DWELL_MS * 2);
      r.ratio(0.7);
      await vi.advanceTimersByTimeAsync(GLIMPSE_DWELL_MS - 500);
      r.ratio(0.2); // scrolled away: dwell restarts
      r.ratio(0.9);
      await vi.advanceTimersByTimeAsync(GLIMPSE_DWELL_MS - 100);
      expect(r.bodies.filter((b) => b.op === "glimpse")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(r.bodies.filter((b) => b.op === "glimpse")).toEqual([
        { op: "glimpse", sessionKey: "agent:main:tinker:root1", token: "t-1" },
      ]);
      r.ratio(1);
      await vi.advanceTimersByTimeAsync(GLIMPSE_DWELL_MS * 2);
      expect(r.bodies.filter((b) => b.op === "glimpse")).toHaveLength(1);
    });

    it("no glimpse when the page loses focus or the chat changes during the dwell", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      r.ratio(1);
      r.set({ visible: false });
      await vi.advanceTimersByTimeAsync(GLIMPSE_DWELL_MS + 10);
      expect(r.bodies.filter((b) => b.op === "glimpse")).toHaveLength(0);
    });

    it("Dismiss acks with Undo; Undo restores; Undo window closes the line", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.at(-1)).toEqual({
        op: "ack",
        sessionKey: "agent:main:tinker:root1",
        token: "t-1",
      });
      r.btn("undo")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.at(-1)).toEqual({
        op: "undo",
        sessionKey: "agent:main:tinker:root1",
        token: "t-1",
      });
      expect(r.btn("open")).not.toBeNull();
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(UNDO_MS + 10);
      expect(r.lines()).toHaveLength(0);
      expect(document.getElementById("bring-up")!.hidden).toBe(true);
    });

    it("Open goes only to the validated internal place; Discuss keeps the draft and sends nothing", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      (document.getElementById("ta") as HTMLTextAreaElement).value = "my half thought";
      r.btn("discuss")!.click();
      expect((document.getElementById("ta") as HTMLTextAreaElement).value).toBe(
        'my half thought\n\nAbout "Lena answered the quote mail.": ',
      );
      r.btn("open")!.click();
      expect(r.opened).toEqual(["_blank:/zen/?card=work%3Ac063cfec45df0d06"]);
      await vi.advanceTimersByTimeAsync(0);
      // A tap is proof he saw it: one glimpse, nothing sent, nothing acked.
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse"]);

      const t = rig(layout, offerThen({ ...ITEM, source: "task", sourceId: "t-mxj9h8us0abc" }));
      await settle(t);
      (document.getElementById("ta") as HTMLTextAreaElement).value = "keep me";
      t.btn("open")!.click();
      const d = rig(layout, offerThen({ ...ITEM, source: "decision", sourceId: "n-mxkmj7a7seen" }));
      await settle(d);
      d.btn("open")!.click();
      expect(t.opened).toEqual(["task:orbis:t-mxj9h8us0abc"]);
      expect(d.opened).toEqual(["decision:orbis:n-mxkmj7a7seen"]);
    });

    it("a Zen line left over from another chat opens nothing", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      const open = r.btn("open")!;
      r.set({ chat: { sessionKey: "agent:main:tinker:other", area: "home" } });
      open.click();
      expect(r.opened).toEqual([]);
      expect(r.lines()).toHaveLength(0);
    });

    it("a redacted Zen line shows and opens only the Zen Mail home", async () => {
      const r = rig(
        layout,
        offerThen({ ...ITEM, sourceId: "", line: "By the way: one item in ORBIS needs you." }),
      );
      await settle(r);
      expect(r.lines()).toHaveLength(1);
      expect(r.lines()[0].textContent).toContain("By the way, one item in ORBIS needs you.");
      expect(r.btn("open")?.getAttribute("aria-label")).toBe("Open Zen Mail");
      r.btn("open")!.click();
      expect(r.opened).toEqual(["_blank:/zen/"]);
    });

    it("a redacted line of another area shows; Open goes to that area only when the page can open it", async () => {
      const cross = {
        ...ITEM,
        source: "task",
        sourceId: "",
        area: "home",
        line: "one item in Home needs you.",
      };
      const r = rig(layout, offerThen(cross), { canOpenArea: (a) => a === "home" });
      await settle(r);
      expect(r.lines()).toHaveLength(1);
      r.btn("open")!.click();
      expect(r.opened).toEqual(["area:home"]);

      const n = rig(layout, offerThen(cross)); // no overview available: no Open at all
      await settle(n);
      expect(n.lines()).toHaveLength(1);
      expect(n.btn("open")).toBeNull();
      expect(n.btn("dismiss")).not.toBeNull();
    });

    it("an instant Read before the dwell posts the glimpse first and the ack only after it", async () => {
      let glimpsed!: (v: Response) => void;
      const r = rig(layout, (b) =>
        b.op === "offer"
          ? ok({ item: ITEM })
          : b.op === "glimpse"
            ? new Promise((res) => (glimpsed = res))
            : ok({ ok: true }),
      );
      await settle(r);
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse"]);
      glimpsed(ok({ ok: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse", "ack"]);
      // The dwell that follows does not post a second glimpse.
      r.ratio(1);
      await vi.advanceTimersByTimeAsync(GLIMPSE_DWELL_MS * 2);
      expect(r.bodies.filter((b) => b.op === "glimpse")).toHaveLength(1);
    });

    it("a failed glimpse puts the line back and acks nothing; the next tap tries again", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let fail = true;
      const r = rig(layout, (b) =>
        b.op === "offer"
          ? ok({ item: ITEM })
          : b.op === "glimpse" && fail
            ? new Response("{}", { status: 409 })
            : ok({ ok: true }),
      );
      await settle(r);
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse"]);
      expect(r.btn("dismiss")).not.toBeNull();
      expect(r.btn("undo")).toBeNull();
      fail = false;
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse", "glimpse", "ack"]);
      err.mockRestore();
    });

    it("Undo during an ack in flight waits for it, then undoes; nothing is lost to the race", async () => {
      let acked!: (v: Response) => void;
      const r = rig(layout, (b) =>
        b.op === "offer"
          ? ok({ item: ITEM })
          : b.op === "ack"
            ? new Promise((res) => (acked = res))
            : ok({ ok: true }),
      );
      await settle(r);
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(0);
      r.btn("undo")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse", "ack"]);
      acked(ok({ ok: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse", "ack", "undo"]);
      expect(r.btn("open")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(UNDO_MS + 10);
      expect(r.lines()).toHaveLength(1);
    });

    it("an ack that fails after Undo was pressed posts no undo and puts the line back", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let acked!: (v: Response) => void;
      const r = rig(layout, (b) =>
        b.op === "offer"
          ? ok({ item: ITEM })
          : b.op === "ack"
            ? new Promise((res) => (acked = res))
            : ok({ ok: true }),
      );
      await settle(r);
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(0);
      r.btn("undo")!.click();
      acked(new Response("{}", { status: 409 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse", "ack"]);
      expect(r.btn("dismiss")).not.toBeNull();
      err.mockRestore();
    });

    it("the Undo window does not hide a line whose ack has not landed, nor one whose ack failed", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let acked!: (v: Response) => void;
      const r = rig(layout, (b) =>
        b.op === "offer"
          ? ok({ item: ITEM })
          : b.op === "ack"
            ? new Promise((res) => (acked = res))
            : ok({ ok: true }),
      );
      await settle(r);
      r.btn("dismiss")!.click();
      await vi.advanceTimersByTimeAsync(UNDO_MS + 10);
      expect(r.lines()).toHaveLength(1);
      acked(new Response("{}", { status: 500 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(r.btn("dismiss")).not.toBeNull();
      err.mockRestore();
    });

    it("a button on a line from another chat removes it instead of acting", async () => {
      const r = rig(layout, offerThen(ITEM));
      await settle(r);
      const open = r.btn("open")!;
      r.set({ chat: { sessionKey: "agent:main:tinker:root2", area: "home" } });
      open.click();
      expect(r.opened).toEqual([]);
      expect(r.lines()).toHaveLength(0);
    });
  });
}

// ── Cross-layer: the real API (bring-up-api.mjs), the real collector (bring-up-sources.mjs) and the real selector
// (bring-up.mjs) answer the page's fetch in-process. Synthetic desk, cards, decisions and a synthetic Zen Mail SQLite in
// a temp dir; no network, no live data.
describe("bring-up through the real API, collector and selector", () => {
  const ROOT_WORK = "agent:main:tinker:work1";
  const ROOT_HOME = "agent:main:tinker:home1";
  const NOW = Date.parse("2026-12-13T12:00:00Z");
  const H = 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const dirs: string[] = [];
  // node:sqlite is a prefix-only built-in Vite cannot resolve in a jsdom test; ask Node for it directly.
  const { DatabaseSync } = (process as any).getBuiltinModule(
    "node:sqlite",
  ) as typeof import("node:sqlite");

  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const needsYouCard = (over: object = {}) => ({
    id: "t-c1",
    area: "work",
    title: "Ship the offer",
    link: null,
    steps: [
      {
        id: "s1",
        state: "needs-you",
        need: "pick the supplier",
        ticket: { key: "tinker:tk1", title: "Ticket one" },
        proof: null,
        changedAt: NOW - 2 * H,
      },
    ],
    createdAt: NOW - 48 * H,
    doneAt: null,
    dismissedAt: null,
    reopened: [],
    state: "going",
    outcome: "running",
    ...over,
  });

  function zenDb(dir: string, rows: Record<string, unknown>[]): string {
    const file = path.join(dir, "zen.db");
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE topics(id TEXT PRIMARY KEY, acct TEXT, conv TEXT, title TEXT, sender TEXT, need TEXT,
      deadline TEXT, importance INT DEFAULT 0, noise INT DEFAULT 0, private INT DEFAULT 0, state TEXT DEFAULT 'open',
      later_until TEXT, last_date TEXT, updated TEXT, extra TEXT);
      CREATE TABLE senders(acct TEXT, addr TEXT, name TEXT, state TEXT, PRIMARY KEY(acct, addr));`);
    const ins = db.prepare(
      `INSERT INTO topics(id, acct, conv, title, sender, need, private, last_date, updated) VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (const r of rows) {
      ins.run(
        String(r.id),
        "work",
        "c",
        "Secret subject from Ana",
        "ana@example.com",
        String(r.need ?? "decide"),
        Number(r.private ?? 0),
        iso(NOW - H),
        iso(NOW - 60_000),
      );
    }
    db.close();
    return file;
  }

  /** A page wired to the real door, for the chat of one area. */
  function live(
    layout: "desk" | "touch",
    src: {
      cards?: object[];
      /** Filed in the panel's own store. The server offers a decision only as that store holds it (2026-12-15). */
      decisions?: { area: string }[];
      zen?: Record<string, unknown>[];
      useDefaultArea?: boolean;
    },
    chat: BringUpChat,
    over: Partial<BringUpDeps> = {},
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bring-up-ui-"));
    dirs.push(dir);
    const desk = path.join(dir, "tinker-ui-state.json");
    const book = {
      on: true,
      areas: [
        { id: "work", name: "ORBIS" },
        { id: "home", name: "Home" },
      ],
      roots: { work: ROOT_WORK, home: ROOT_HOME },
    };
    fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
    const panel = pendingDirFor(desk);
    const filed = (src.decisions ?? []).map((d) => {
      const f = addItem(panel, d, NOW - 3 * H);
      expect(f).toMatchObject({ ok: true });
      return { area: d.area, id: f.item.id as string };
    });
    const api = createBringUpApi({
      deskFile: () => desk,
      isOwner: async () => true,
      // With decisions, the server gathers for itself, from the files it reads in production.
      ...(src.decisions ? {} : { gather: async () => ({ cards: src.cards ?? [], decisions: [] }) }),
      collect: collectBringUps,
      zenDbPath: src.zen ? zenDb(dir, src.zen) : null,
      ...(src.useDefaultArea ? {} : { zenArea: "work" }),
      now: () => NOW,
    });
    const statuses: number[] = [];
    const r = rig(
      layout,
      async (body) => {
        const req: any = Readable.from([Buffer.from(JSON.stringify(body))]);
        req.method = "POST";
        req.headers = {};
        const res: any = {
          status: 0,
          body: "",
          setHeader() {},
          writeHead(st: number) {
            this.status = st;
          },
          end(b: string) {
            this.body = b ?? "";
          },
        };
        await api.handle(req, res);
        statuses.push(res.status);
        return new Response(res.body, { status: res.status });
      },
      { chat, ...over },
    );
    const ledger = () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, "bring-up", "ledger.json"), "utf8"));
      } catch {
        return null;
      }
    };
    const answer = (d: { area: string; id: string }) => answerItem(panel, d.area, d.id, 0, NOW - H);
    return { ...r, statuses, ledger, filed, answer };
  }

  const flush = async () => {
    for (let i = 0; i < 30; i++) await new Promise((res) => setImmediate(res));
  };
  const pause = async (r: Rig) => {
    r.bu.onChatSettled();
    await vi.advanceTimersByTimeAsync(BRING_UP_PAUSE_MS + 10);
    await flush();
  };
  const WORK = { sessionKey: ROOT_WORK, area: "work" };

  for (const layout of ["desk", "touch"] as const) {
    it(`${layout}: production default Zen reaches a private root, with no account, topic id or mail details`, async () => {
      const r = live(
        layout,
        { zen: [{ id: "work:private-id", private: 1 }], useDefaultArea: true },
        WORK,
      );
      await pause(r);
      expect(r.lines()).toHaveLength(1);
      expect(r.lines()[0].textContent).toContain("Zen Mail");
      expect(r.lines()[0].textContent).not.toMatch(/Ana|example|private-id|Secret subject/);
      r.btn("open")!.click();
      expect(r.opened).toEqual(["_blank:/zen/"]);
      await flush();
      expect(r.statuses).toEqual([200, 200]);
    });

    it(`${layout}: a private Zen mail comes with a redacted line, opens its own card, and an instant Read records`, async () => {
      const r = live(layout, { zen: [{ id: "work:c063cfec45df0d06", private: 1 }] }, WORK);
      await pause(r);
      expect(r.lines()).toHaveLength(1);
      const text = r.lines()[0].textContent ?? "";
      expect(text).toContain("By the way, one item in ORBIS needs you");
      expect(text).not.toMatch(/By the way.*By the way/);
      expect(text).not.toContain("Ana");
      expect(text).not.toContain("ana@example.com");
      expect(text).not.toContain("c063cfec");
      // The server keeps the topic id for Open (only the line is redacted): his own Zen card, in a new window.
      r.btn("open")!.click();
      expect(r.opened).toEqual(["_blank:/zen/?card=work%3Ac063cfec45df0d06"]);
      // Read at once, long before the 2.5 s dwell: the glimpse goes first and the server takes the ack.
      r.btn("dismiss")!.click();
      await flush();
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse", "ack"]);
      expect(r.statuses).toEqual([200, 200, 200]);
      expect(r.ledger()?.objectives?.["zen:work:c063cfec45df0d06"]?.acked).toBeGreaterThan(0);
      r.btn("undo")!.click();
      await flush();
      expect(r.statuses.at(-1)).toBe(200);
      expect(r.ledger()?.objectives?.["zen:work:c063cfec45df0d06"]?.acked).toBeUndefined();
      expect(r.btn("dismiss")).not.toBeNull();
    });

    it(`${layout}: a task of this area opens its Tasks card in this area, chat and draft untouched`, async () => {
      const r = live(layout, { cards: [needsYouCard()] }, WORK);
      await pause(r);
      expect(r.lines()).toHaveLength(1);
      expect(r.lines()[0].textContent).toContain("Ship the offer: pick the supplier");
      (document.getElementById("ta") as HTMLTextAreaElement).value = "half a thought";
      r.btn("open")!.click();
      expect(r.opened).toEqual(["task:work:t-c1"]);
      expect((document.getElementById("ta") as HTMLTextAreaElement).value).toBe("half a thought");
      await flush();
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse"]);
      expect(r.statuses).toEqual([200, 200]);
    });

    const supplier = {
      area: "work",
      ticket: "agent:main:tinker:tk9",
      by: "agent:main:tinker:tk9",
      title: "Which supplier?",
      why: "Two suppliers answered. The order waits for one of them.",
      options: [
        { label: "The first", text: "Take the first supplier." },
        { label: "The second", text: "Take the second supplier." },
      ],
    };

    it(`${layout}: a decision of this area opens its panel card`, async () => {
      const r = live(layout, { decisions: [supplier] }, WORK);
      await pause(r);
      expect(r.lines()).toHaveLength(1);
      expect(r.lines()[0].textContent).toContain("Which supplier?");
      r.btn("open")!.click();
      expect(r.opened).toEqual([`decision:work:${r.filed[0].id}`]);
      await flush();
      expect(r.bodies.map((b) => b.op)).toEqual(["offer", "glimpse"]);
      expect(r.statuses).toEqual([200, 200]);
    });

    it(`${layout}: a decision answered before the pause is not brought up`, async () => {
      const r = live(layout, { decisions: [supplier] }, WORK);
      expect(r.answer(r.filed[0])).toMatchObject({ ok: true });
      await pause(r);
      expect(r.statuses).toEqual([200]);
      expect(r.lines()).toHaveLength(0);
    });

    it(`${layout}: another area's task never reaches this chat, not even by name`, async () => {
      const home = needsYouCard({ id: "t-h1", area: "home", title: "Home secret title" });
      const n = live(layout, { cards: [home] }, WORK, { canOpenArea: () => true });
      await pause(n);
      expect(n.statuses).toEqual([200]);
      expect(n.lines()).toHaveLength(0);

      const r = live(layout, { cards: [home, needsYouCard()] }, WORK, { canOpenArea: () => true });
      await pause(r);
      expect(r.lines()).toHaveLength(1);
      expect(r.lines()[0].textContent).not.toContain("Home");
      r.btn("open")!.click();
      expect(r.opened).toEqual(["task:work:t-c1"]);
    });
  }
});
