import { describe, expect, it, vi } from "vitest";
import { createChildTrailFetcher } from "./child-trail.js";
import { mergeTrail, newJobTrail } from "./job-trail.js";
import {
  afterForeground,
  createInflightJoin,
  createTaskPoller,
  reconnectSpreadMs,
} from "./reconnect-pacing";
import { sessionJobActivity } from "./run-state.js";

describe("reconnect pacing", () => {
  it("a mutable consumer of a shared read gets its own copy", async () => {
    const join = createInflightJoin();
    let resolve!: (v: { messages: number[] }) => void;
    const send = vi.fn(() => new Promise<{ messages: number[] }>((r) => (resolve = r)));
    const a = join.run("chat.history", { sessionKey: "k", limit: 50 }, send);
    const b = join.run("chat.history", { limit: 50, sessionKey: "k" }, send, true);
    expect(send).toHaveBeenCalledTimes(1);
    resolve({ messages: [1, 2] });
    const [ra, rb] = await Promise.all([a, b]);
    expect(rb).toEqual(ra);
    expect(rb).not.toBe(ra);
    rb.messages.push(3);
    expect(ra.messages).toEqual([1, 2]);
    expect(join.joined()).toBe(1);
  });

  it("a read sent after the first answered goes out again", async () => {
    const join = createInflightJoin();
    const send = vi.fn(async () => ({ ok: true }));
    await join.run("sessions.list", {}, send);
    await join.run("sessions.list", {}, send);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("different params, and any method that is not a listed read, are never shared", () => {
    const join = createInflightJoin();
    const send = vi.fn(() => new Promise<never>(() => {}));
    void join.run("chat.history", { sessionKey: "a" }, send);
    void join.run("chat.history", { sessionKey: "b" }, send);
    void join.run("chat.send", { message: "hi" }, send);
    void join.run("chat.send", { message: "hi" }, send);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("a failed read fails both callers and clears the slot", async () => {
    const join = createInflightJoin();
    let reject!: (e: Error) => void;
    const first = vi.fn(() => new Promise<never>((_, r) => (reject = r)));
    const a = join.run("budget.usage", {}, first);
    const b = join.run("budget.usage", {}, first);
    reject(new Error("down"));
    await expect(a).rejects.toThrow("down");
    await expect(b).rejects.toThrow("down");
    const again = vi.fn(async () => 1);
    await join.run("budget.usage", {}, again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("each page draws its own spread between 0.5 and 4 s", () => {
    expect(reconnectSpreadMs(() => 0)).toBe(500);
    expect(reconnectSpreadMs(() => 0.999999)).toBe(4000);
    expect(reconnectSpreadMs(() => 0.5)).toBe(2250);
  });

  it("the rest waits for the visible chat, then the spread; a hung chat opens at the ceiling", async () => {
    vi.useFakeTimers();
    try {
      let done!: () => void;
      const fg = new Promise<void>((r) => (done = r));
      let opened = false;
      void afterForeground(fg, 1000, 15_000).then(() => {
        opened = true;
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(opened).toBe(false);
      done();
      await vi.advanceTimersByTimeAsync(999);
      expect(opened).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(opened).toBe(true);

      let hungOpened = false;
      void afterForeground(new Promise(() => {}), 1000, 15_000).then(() => {
        hungOpened = true;
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(hungOpened).toBe(true);

      let failedOpened = false;
      void afterForeground(Promise.reject(new Error("x")), 200, 15_000).then(() => {
        failedOpened = true;
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(failedOpened).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("page reads", () => {
  it.each(["chat.history", "ccBridge.backgroundTasks"])(
    "%s shares one promise only while the matching wire request is pending",
    async (method) => {
      const join = createInflightJoin();
      const send = vi.fn(async () => ({ jobs: [], messages: [] }));
      const params = { sessionKey: "a", limit: 50 };
      const a = join.run(method, params, send);
      const b = join.run(method, { limit: 50, sessionKey: "a" }, send);
      expect(b).toBe(a);
      expect(send).toHaveBeenCalledTimes(1);
      expect(join.run(method, { ...params, sessionKey: "b" }, send)).not.toBe(a);
      expect(join.run(method, { ...params, limit: 20 }, send)).not.toBe(a);
      await a;
      expect(join.run(method, params, send)).not.toBe(a);
      expect(send).toHaveBeenCalledTimes(4);
    },
  );

  it("a replacement socket gets fresh history even before the old close event", async () => {
    const join = createInflightJoin();
    let finish!: (value: string) => void;
    const params = { sessionKey: "a" };
    const stale = join.run("chat.history", params, () => new Promise<string>((r) => (finish = r)));
    join.reset();
    let settle!: (value: string) => void;
    const fresh = join.run("chat.history", params, () => new Promise<string>((r) => (settle = r)));
    finish("old");
    await stale;
    expect(join.run("chat.history", params, async () => "extra")).toBe(fresh);
    settle("reconnected");
    await expect(fresh).resolves.toBe("reconnected");
  });

  it("failed task lists can be retried without conflating sessions or methods", async () => {
    const join = createInflightJoin();
    const params = { sessionKey: "a" };
    const send = vi.fn(async () => {
      throw new Error("offline");
    });
    const first = join.run("ccBridge.backgroundTasks", params, send);
    const second = join.run("ccBridge.backgroundTasks", params, send);
    const history = join.run("chat.history", params, async () => "tail");
    await expect(Promise.allSettled([first, second])).resolves.toMatchObject([
      { status: "rejected" },
      { status: "rejected" },
    ]);
    await expect(history).resolves.toBe("tail");
    expect(send).toHaveBeenCalledTimes(1);
    await expect(join.run("ccBridge.backgroundTasks", params, async () => [])).resolves.toEqual([]);
  });
});

describe("task census", () => {
  const keys = ["shown", ...Array.from({ length: 20 }, (_, i) => "worker-" + i)];
  const base = { keys, viewed: "shown", sweep: true, hidden: false, now: 0, running: () => false };

  it("makes at most one discovery per beat even on a cold page, rotating past failures", () => {
    const plan = createTaskPoller();
    const seen: string[] = [];
    for (let tick = 0; tick < 20; tick++) {
      const [shown, ...other] = plan({ ...base, now: tick * 4000 });
      expect(shown).toBe("shown");
      expect(other).toHaveLength(1);
      seen.push(...other);
    }
    expect(seen).toEqual(keys.slice(1));
    expect(plan({ ...base, now: 81_000, hidden: true })).toEqual(["shown"]);
    expect(plan({ ...base, now: 85_000, sweep: false })).toEqual(["shown"]);
  });

  it("keeps running rows fresh behind a hidden page, stops on a confirmed empty list, and follows a switch", () => {
    const plan = createTaskPoller();
    const job = {
      session: "worker-0",
      id: "x",
      kind: "background",
      status: "running",
      label: "compile",
    };
    const census = { jobs: [job], fetchedAt: 0 };
    const running = (key: string) => census.jobs.some((j) => j.session === key);
    const activity = (now: number) =>
      sessionJobActivity({
        sessionKey: job.session,
        census: [census],
        matches: (a, b) => a === b,
        now,
      });
    const tick = (now: number) => plan({ ...base, running, hidden: true, now });
    expect(tick(0)).toEqual(["shown", job.session]);
    expect(tick(4000)).toEqual(["shown"]);
    for (const now of [16_000, 32_000, 48_000, 64_000]) {
      expect(tick(now)).toEqual(["shown", job.session]);
      if (now !== 32_000) census.fetchedAt = now; // an unanswered list leaves the previous row intact
      expect(activity(now)?.label).toBe("compile");
    }
    census.jobs = [];
    expect(activity(64_001)).toBeNull();
    expect(tick(80_000)).toEqual(["shown"]);
    expect(plan({ ...base, viewed: job.session, sweep: false, now: 81_000 })).toEqual([
      job.session,
    ]);
  });
});

it("polls only child trails of the visible chat and postpones a gap read after hiding", async () => {
  let visible = "a";
  const requests: string[] = [];
  const fetchTrail = createChildTrailFetcher({
    visible: (trail) => trail.session === visible,
    childOf: () => ({ status: "running" }),
    history: async ({ sessionKey, limit }) => {
      requests.push(sessionKey + "/" + limit);
      if (requests.length === 2) visible = "";
      return {
        messages: [{ role: "assistant", content: "working", __openclaw: { seq: requests.length } }],
      };
    },
  });
  const a = newJobTrail({ id: "first", session: "a", source: "child-a" });
  const b = newJobTrail({ id: "second", session: "b", source: "child-b" });
  const poll = async (trail: typeof a) => mergeTrail(trail, await fetchTrail(trail.id, "", trail));
  await poll(b);
  await poll(a);
  expect(requests).toEqual(["child-a/1000"]);
  expect(a.agents[0].running).toBe(true);
  await poll(a);
  await poll(a);
  expect(requests).toEqual(["child-a/1000", "child-a/20"]);
  visible = "b";
  await poll(a);
  await poll(b);
  expect(requests.at(-1)).toBe("child-b/1000");
  visible = "a";
  await poll(a);
  expect(requests.slice(-2)).toEqual(["child-a/20", "child-a/1000"]);
});
