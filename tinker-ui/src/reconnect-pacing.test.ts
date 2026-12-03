import { describe, expect, it, vi } from "vitest";
import { afterForeground, createInflightJoin, reconnectSpreadMs } from "./reconnect-pacing";

describe("reconnect pacing", () => {
  it("an equal read in flight is sent once and each caller gets its own copy", async () => {
    const join = createInflightJoin();
    let resolve!: (v: { messages: number[] }) => void;
    const send = vi.fn(() => new Promise<{ messages: number[] }>((r) => (resolve = r)));
    const a = join.run("chat.history", { sessionKey: "k", limit: 50 }, send);
    const b = join.run("chat.history", { limit: 50, sessionKey: "k" }, send);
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
