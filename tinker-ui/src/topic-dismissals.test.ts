import { afterEach, describe, expect, it, vi } from "vitest";
import { topicDismissals } from "./topic-dismissals.js";

const area = "work";
const topic = "t-chat";
const folded = { area, topic, dismissed: true };
const opened = { area, topic, dismissed: false };
const state = (rev: number, at: number) => ({
  topicDismissals: { rev, areas: { work: { [topic]: at } } },
});

describe("topic dismissal across screens", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not overwrite a different tab's openings with a stale area cache", () => {
    const tab = () =>
      topicDismissals(
        vi.fn(),
        vi.fn(),
        vi.fn(),
        () => null,
        () => "two-tabs",
      );
    const a = tab();
    const b = tab();
    a.reopened(area);
    b.reopened(area);
    a.rememberOpenTopics(area, ["t-first"]);
    b.rememberOpenTopics(area, ["t-second"]);
    const reloaded = tab().reopened(area);
    expect(reloaded.has("t-first")).toBe(true);
    expect(reloaded.has("t-second")).toBe(true);
  });

  it("persists a reopen time by seat and area even when no dismissal existed", async () => {
    const make = (seat: string) =>
      topicDismissals(
        async () => state(1, 0),
        vi.fn(),
        vi.fn(),
        () => null,
        () => seat,
      );
    const start = Date.now();
    await make("first").set(opened);
    expect(make("first").reopened(area).get(topic)).toBeGreaterThanOrEqual(start);
    expect(make("first").reopened("other").size).toBe(0);
    expect(make("second").reopened(area).size).toBe(0);
  });

  it("uses the current snapshot before or after entering an area, without loading anything else", () => {
    const changed = vi.fn();
    const post = vi.fn();
    const phone = topicDismissals(post, changed, vi.fn(), () => null);
    phone.adopt(state(1, 200));
    expect(phone.of(area).get(topic)).toBe(200);
    expect(phone.of("home").size).toBe(0);
    expect(changed).not.toHaveBeenCalled();
    phone.adopt(state(2, 0));
    phone.adopt(state(1, 200));
    phone.adopt(state(2, 0));
    phone.adopt({});
    expect(phone.of(area).size).toBe(0);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("folds immediately and keeps a fast reopen through the first tap's event and reply", async () => {
    const first = Promise.withResolvers<unknown>();
    const post = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(state(2, 0));
    const page = topicDismissals(post, vi.fn(), vi.fn(), () => null);
    page.of(area);
    const saving = page.set(folded);
    expect(page.of(area).has(topic)).toBe(true);
    await page.set(opened);
    page.adopt(state(1, 100));
    expect(page.of(area).has(topic)).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    first.resolve(state(1, 100));
    await saving;
    expect(post.mock.calls).toEqual([[folded], [opened]]);
    expect(page.of(area).has(topic)).toBe(false);
  });

  it("keeps a newer remote reopen when a local confirmation arrives late", async () => {
    const reply = Promise.withResolvers<unknown>();
    const page = topicDismissals(
      () => reply.promise,
      vi.fn(),
      vi.fn(),
      () => null,
    );
    page.of(area);
    const saving = page.set(folded);
    page.adopt(state(3, 0));
    reply.resolve(state(2, 300));
    await saving;
    expect(page.of(area).size).toBe(0);
  });

  it("restores the server's mark when a write fails", async () => {
    const failed = vi.fn();
    const page = topicDismissals(
      async () => {
        throw new Error("offline");
      },
      vi.fn(),
      failed,
      () => null,
    );
    page.adopt(state(1, 100));
    page.of(area);
    await page.set(opened);
    expect(page.of(area).get(topic)).toBe(100);
    expect(failed).toHaveBeenCalledOnce();
  });

  it("imports only missing browser marks, never resurrecting a shared reopen", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { removeItem });
    const post = vi.fn().mockResolvedValue({
      topicDismissals: { rev: 2, areas: { work: { [topic]: 0, "t-older": 40 } } },
    });
    const page = topicDismissals(post, vi.fn(), vi.fn(), () =>
      JSON.stringify({ [topic]: 90, "t-older": 40, bad: -1 }),
    );
    expect(page.of(area).size).toBe(2);
    expect(post).not.toHaveBeenCalled();
    page.adopt(state(1, 0));
    await vi.waitFor(() =>
      expect(removeItem).toHaveBeenCalledWith("tinker:subject-dismissed:work"),
    );
    expect(post.mock.calls).toEqual([[{ area, importTopics: { "t-older": 40 } }]]);
    expect([...page.of(area)]).toEqual([["t-older", 40]]);
  });
});
