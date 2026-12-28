import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

// The page's real phone-chat-paint timer, sliced out of app.ts and run with a fake clock and frames.
const file = ["tinker-ui/src", "src"].map((d) => join(process.cwd(), d, "app.ts")).find(existsSync);
const app = readFileSync(file!, "utf8");
const start = app.indexOf("// A WS history reply may be for a background tab.");
const end = app.indexOf("/**\n * FORK 2026-11-12 — inside the phone app the gateway socket sleeps");
const timer = ts.transpileModule(app.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

type Opening = object | null;
// One history read as readViewedChat runs it: the open is taken once, each attempt is sent, and
// only the final reply is passed on (null = the read gave up).
type Read = { send(): number; answer(sent: number, res: unknown): void };

type Page = {
  switchTo(key: string, rows: number): void;
  rows(n: number): void;
  render(): void;
  read(key: string): Read;
  frames(): void;
  advance(ms: number): void;
  set(patch: { hidden?: boolean; inView?: boolean }): void;
  posts: { cause: string; bundle: string; detail: string }[];
};

function page(inApp = true): Page {
  const posts: Page["posts"] = [];
  let now = 1000;
  let frames: (() => void)[] = [];
  const fakeDoc = { hidden: false };
  let inView = true;
  const el = document.createElement("div");
  const api = new Function(
    "env",
    `
    const window = {}, isJarvisApp = () => env.inApp, OWN_BUNDLE = "b";
    const document = env.doc, performance = { now: () => env.now() };
    const requestAnimationFrame = (f) => env.raf(f), fetch = env.fetch;
    const activeChatInView = () => env.inView();
    let sessionKey = "", messagesKey = "", messages = [];
    ${timer}
    return {
      switchTo(key, rows) {
        if (isJarvisApp(window)) phoneChatOpen = phoneChatOpening("switch", performance.now());
        sessionKey = messagesKey = key;
        messages = Array.from({ length: rows }, () => ({}));
      },
      setRows(rows) { messages = Array.from({ length: rows }, () => ({})); },
      paint: notePhoneChatPaint,
      opening: phoneHistoryOpening,
      sent: notePhoneHistorySent,
      answered: notePhoneHistoryAnswered,
    };
  `,
  )({
    inApp,
    doc: fakeDoc,
    now: () => now,
    raf: (f: () => void) => frames.push(f),
    inView: () => inView,
    fetch: (_url: string, init: { body: string }) => {
      posts.push(JSON.parse(init.body));
      return Promise.resolve();
    },
  });
  return {
    posts,
    switchTo(key, rows) {
      api.switchTo(key, rows);
      el.dataset.viewKey = key;
      el.innerHTML = rows ? '<div class="msg assistant">a</div>' : "";
    },
    // network-first case: rows arrive with the reply
    rows(n) {
      api.setRows(n);
      el.innerHTML = '<div class="msg assistant">a</div>';
    },
    render() {
      api.paint(el);
    },
    read(key) {
      const opening: Opening = api.opening(key);
      return {
        send: () => api.sent(opening),
        answer: (sent, res) => api.answered(opening, sent, res),
      };
    },
    frames() {
      for (let i = 0; i < 2; i++) {
        const run = frames;
        frames = [];
        now += 16;
        run.forEach((f) => f());
      }
    },
    advance(ms) {
      now += ms;
    },
    set(patch) {
      if (patch.hidden !== undefined) {
        fakeDoc.hidden = patch.hidden;
      }
      if (patch.inView !== undefined) {
        inView = patch.inView;
      }
    },
  };
}

const fields = (detail: string) =>
  Object.fromEntries(
    detail
      .split(" ")
      .map((kv) => kv.split("="))
      .map(([k, v]) => [k, v]),
  );
const reply = { messages: [] };

it("cached chat: paints in the tap's task, the history reply comes after the paint", () => {
  const p = page();
  p.switchTo("tinker:a", 3);
  const r = p.read("tinker:a");
  const sent = r.send();
  p.advance(5);
  p.render();
  p.frames();
  expect(p.posts).toHaveLength(1);
  expect(p.posts[0].cause).toBe("phone-chat-paint");
  const d = p.posts[0].detail;
  expect(d).toMatch(/^source=switch ms=\d+ q=/);
  expect(fields(d)).toEqual({
    source: "switch",
    ms: "37",
    q: "5",
    raf: "32",
    req: "0",
    res: "-1",
    n: "0",
  });
  r.answer(sent, reply); // later reply: nothing more is sent
  p.render();
  p.frames();
  expect(p.posts).toHaveLength(1);
});

it("empty cache: the paint waits for the reply, and res <= q shows it", () => {
  const p = page();
  p.switchTo("tinker:b", 0);
  const r = p.read("tinker:b");
  const sent = r.send();
  p.render(); // nothing to paint yet
  p.frames();
  expect(p.posts).toHaveLength(0);
  p.advance(2400);
  r.answer(sent, reply);
  p.rows(4);
  p.render();
  p.frames();
  expect(fields(p.posts[0].detail)).toMatchObject({
    ms: "2464",
    q: "2432",
    req: "0",
    res: "2432",
    raf: "32",
  });
});

it("stale switch: the first chat's frames and reply never stamp or post for the second", () => {
  const p = page();
  p.switchTo("tinker:a", 3);
  const r = p.read("tinker:a");
  const sent = r.send();
  p.render(); // frames queued for A
  p.advance(10);
  p.switchTo("tinker:b", 2);
  r.answer(sent, reply); // A's reply lands after the switch
  p.frames(); // A's frames: refused, the open being timed is B's
  expect(p.posts).toHaveLength(0);
  p.render();
  p.frames();
  expect(p.posts).toHaveLength(1);
  expect(fields(p.posts[0].detail)).toMatchObject({ req: "-1", res: "-1" });
});

it("A then B then A: the first A read's late reply does not stamp the second A open", () => {
  const p = page();
  p.switchTo("tinker:a", 0);
  const old = p.read("tinker:a");
  const oldSent = old.send();
  p.advance(10);
  p.switchTo("tinker:b", 0);
  p.advance(10);
  p.switchTo("tinker:a", 0); // same key, a new open
  p.advance(30);
  old.answer(oldSent, reply); // the first A read answers now
  p.advance(100);
  const now = p.read("tinker:a");
  const sent = now.send();
  p.advance(200);
  now.answer(sent, reply);
  p.rows(2);
  p.render();
  p.frames();
  expect(fields(p.posts[0].detail)).toMatchObject({ req: "130", res: "330" });
});

it("null then cursor retry: the null never stamps; req and res are the retry's", () => {
  const p = page();
  p.switchTo("tinker:a", 0);
  const r = p.read("tinker:a");
  let sent = r.send();
  p.advance(400); // first attempt answers null: readViewedChat retries and does not stamp
  sent = r.send();
  p.advance(600);
  r.answer(sent, reply);
  p.rows(2);
  p.render();
  p.frames();
  expect(fields(p.posts[0].detail)).toMatchObject({ req: "400", res: "1000" });
});

it("null with no retry: the paint shows a sent read and no reply", () => {
  const p = page();
  p.switchTo("tinker:a", 3);
  const r = p.read("tinker:a");
  const sent = r.send();
  p.advance(50);
  r.answer(sent, null);
  p.render();
  p.frames();
  expect(fields(p.posts[0].detail)).toMatchObject({ req: "0", res: "-1" });
});

it("overlapping reads: the reply that answers first stamps its own send time", () => {
  const p = page();
  p.switchTo("tinker:a", 0);
  const first = p.read("tinker:a");
  const firstSent = first.send();
  p.advance(20);
  const second = p.read("tinker:a");
  const secondSent = second.send();
  p.advance(80);
  second.answer(secondSent, reply); // the later read answers first
  p.advance(300);
  first.answer(firstSent, reply); // too late: res is taken
  p.rows(2);
  p.render();
  p.frames();
  expect(fields(p.posts[0].detail)).toMatchObject({ req: "20", res: "100" });
});

it("hidden page: no post, and a refused frame check is counted on the later post", () => {
  const p = page();
  p.switchTo("tinker:a", 3);
  p.set({ hidden: true });
  p.render();
  p.frames();
  expect(p.posts).toHaveLength(0);
  p.set({ hidden: false, inView: false });
  p.render();
  p.frames(); // queued, then refused: the chat is not in view
  expect(p.posts).toHaveLength(0);
  p.set({ inView: true });
  p.render();
  p.frames();
  expect(fields(p.posts[0].detail)).toMatchObject({ n: "1" });
});

it("desktop: no timer, no stamps, no request", () => {
  const p = page(false);
  p.switchTo("tinker:a", 3);
  const r = p.read("tinker:a");
  r.answer(r.send(), reply);
  p.render();
  p.frames();
  expect(p.posts).toHaveLength(0);
});

it("the switch and the history read feed the timer", () => {
  expect(app).toContain('phoneChatOpening("switch", performance.now())');
  const read = app.slice(app.indexOf("async function readViewedChat("));
  const at = (s: string, from = 0) => read.indexOf(s, from);
  const opening = at("const phoneOpening = phoneHistoryOpening(keyAtStart);");
  const sent = at("let phoneSent = notePhoneHistorySent(phoneOpening);");
  const awaited = at("fetchChatHistoryResilient(keyAtStart, request)");
  const retrySent = at("phoneSent = notePhoneHistorySent(phoneOpening);", sent + 10);
  const retried = at("fetchChatHistoryResilient(keyAtStart, request)", awaited + 10);
  const answered = at("notePhoneHistoryAnswered(phoneOpening, phoneSent, res);");
  expect(opening).toBeGreaterThan(0);
  expect(sent).toBeGreaterThan(opening);
  expect(awaited).toBeGreaterThan(sent);
  expect(retrySent).toBeGreaterThan(awaited);
  expect(retried).toBeGreaterThan(retrySent);
  expect(answered).toBeGreaterThan(retried);
  expect(answered).toBeLessThan(at("if (!sessionKeyMatches(keyAtStart))"));
});
