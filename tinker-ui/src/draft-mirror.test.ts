// FORK 2026-12-11: the composer draft's gateway mirror (draft-mirror.ts): the newer-wins choice, the one
// debounce and its three immediate triggers (which app.ts maps to flush()), the reconnect send and the
// older-gateway switch-off.
import { describe, expect, it } from "vitest";
import {
  chooseDraft,
  DRAFT_MIRROR_DEBOUNCE_MS,
  DraftMirror,
  isUnknownMethodError,
  parseDraftMeta,
} from "./draft-mirror.ts";

describe("chooseDraft", () => {
  it("a draft sent from another device (an emptied, newer gateway record) clears this device's stale copy", () => {
    // This device was acked at 1000 for "abc" and has not edited since; the other device sent it at 5000.
    const local = { text: "abc", at: 900, ackedUpdatedAt: 1000 };
    const remote = { text: "", updatedAt: 5000, now: 6000 };
    expect(chooseDraft(local, remote, { typing: false, clientNow: 6000 })).toBe("remote");
    // No record at all (a lost store, a pruned record) is NOT a clearing: the local copy stays.
    expect(
      chooseDraft(local, { text: "", updatedAt: 0, now: 6000 }, { typing: false, clientNow: 6000 }),
    ).toBe("local");
  });
  const base = { typing: false, clientNow: 10_000 };

  it("keeps the local copy when the gateway has none, holds the same text, or the owner is typing", () => {
    const local = { text: "mine", at: 100, ackedUpdatedAt: null };
    expect(chooseDraft(local, { text: "", updatedAt: 0 }, base)).toBe("local");
    expect(chooseDraft(local, { text: "mine", updatedAt: 9_999, now: 10_000 }, base)).toBe("local");
    expect(
      chooseDraft(
        local,
        { text: "theirs", updatedAt: 9_999, now: 10_000 },
        { ...base, typing: true },
      ),
    ).toBe("local");
  });

  it("takes the gateway's text when it changed after the local copy (by age, whatever the clocks say)", () => {
    // Local edit 5 s ago on this page's clock; gateway record 1 s old on a gateway clock 1 h behind.
    const local = { text: "short", at: 5_000, ackedUpdatedAt: null };
    const remote = { text: "short and longer", updatedAt: 500_000 - 1_000, now: 500_000 };
    expect(chooseDraft(local, remote, base)).toBe("remote");
    // The same record 9 s old is older than the local edit.
    expect(chooseDraft(local, { ...remote, updatedAt: 500_000 - 9_000 }, base)).toBe("local");
  });

  it("never takes back the record this page itself wrote (e.g. the gateway's redacted copy)", () => {
    const local = { text: "key sk-ant-…", at: 9_000, ackedUpdatedAt: 777 };
    expect(chooseDraft(local, { text: "key [key removed]", updatedAt: 777, now: 778 }, base)).toBe(
      "local",
    );
    expect(chooseDraft(local, { text: "other device", updatedAt: 800, now: 801 }, base)).toBe(
      "remote",
    );
  });

  it("a local copy without a timestamp (old plain value, or none) loses to any gateway record", () => {
    expect(
      chooseDraft({ text: "", at: null, ackedUpdatedAt: null }, { text: "x", updatedAt: 5 }, base),
    ).toBe("remote");
  });

  it("without the gateway's now, compares the two times directly", () => {
    const local = { text: "a", at: 100, ackedUpdatedAt: null };
    expect(chooseDraft(local, { text: "b", updatedAt: 101 }, base)).toBe("remote");
    expect(chooseDraft(local, { text: "b", updatedAt: 99 }, base)).toBe("local");
  });
});

describe("parseDraftMeta", () => {
  it("reads the JSON meta, an old plain number, and nothing", () => {
    expect(parseDraftMeta('{"at":5,"ackedUpdatedAt":7}')).toEqual({ at: 5, ackedUpdatedAt: 7 });
    expect(parseDraftMeta("1234")).toEqual({ at: 1234, ackedUpdatedAt: null });
    expect(parseDraftMeta(null)).toEqual({ at: null, ackedUpdatedAt: null });
    expect(parseDraftMeta("garbage")).toEqual({ at: null, ackedUpdatedAt: null });
  });
});

function harness(opts: { connected?: boolean; fail?: unknown } = {}) {
  let now = 0;
  let connected = opts.connected ?? true;
  const timers = new Map<number, { fn: () => void; due: number }>();
  let nextId = 1;
  const sent: Array<[string, string]> = [];
  const acks: Array<[string, string, number]> = [];
  let fail = opts.fail;
  const mirror = new DraftMirror({
    isConnected: () => connected,
    send: async (key, text) => {
      sent.push([key, text]);
      if (fail !== undefined) {
        throw fail;
      }
      return { updatedAt: now };
    },
    onAcked: (k, t, u) => acks.push([k, t, u]),
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, due: now + ms });
      return id;
    },
    clearTimer: (h) => {
      timers.delete(h as number);
    },
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const [id, t] of timers) {
      if (t.due <= now) {
        timers.delete(id);
        t.fn();
      }
    }
    await Promise.resolve();
    await Promise.resolve();
  };
  return {
    mirror,
    sent,
    acks,
    advance,
    timers,
    setConnected: (v: boolean) => (connected = v),
    setFail: (v: unknown) => (fail = v),
  };
}

describe("DraftMirror", () => {
  it("one debounce: sends once, 2 s after the last keystroke, with the latest text", async () => {
    const h = harness();
    h.mirror.schedule("s", "h");
    await h.advance(1_500);
    h.mirror.schedule("s", "he");
    await h.advance(1_500);
    h.mirror.schedule("s", "hel");
    expect(h.timers.size).toBe(1);
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS - 1);
    expect(h.sent).toEqual([]);
    await h.advance(1);
    expect(h.sent).toEqual([["s", "hel"]]);
    expect(h.acks).toEqual([["s", "hel", 5_000]]);
  });

  it("blur / hidden / pagehide (flush) send at once and cancel the pending debounce", async () => {
    for (const trigger of ["blur", "hidden", "pagehide"]) {
      const h = harness();
      h.mirror.schedule("s", `typed before ${trigger}`);
      h.mirror.flush();
      expect(h.sent).toEqual([["s", `typed before ${trigger}`]]);
      expect(h.timers.size).toBe(0);
      await h.advance(DRAFT_MIRROR_DEBOUNCE_MS * 2);
      expect(h.sent.length).toBe(1);
      h.mirror.flush(); // nothing waits: nothing more goes
      expect(h.sent.length).toBe(1);
    }
  });

  it("nothing while the socket is down; the latest text once on reconnect, only if not acked", async () => {
    const h = harness();
    h.mirror.schedule("a", "acked text");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    expect(h.sent).toEqual([["a", "acked text"]]);
    h.setConnected(false);
    h.mirror.schedule("b", "offline 1");
    h.mirror.schedule("b", "offline 2");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    h.mirror.flush();
    expect(h.sent).toEqual([["a", "acked text"]]);
    h.setConnected(true);
    h.mirror.connected();
    await h.advance(0);
    expect(h.sent).toEqual([
      ["a", "acked text"],
      ["b", "offline 2"],
    ]);
    h.mirror.connected(); // both acked now
    expect(h.sent.length).toBe(2);
  });

  it("an unknown-method answer turns the mirror off for the connection, quietly; a new connection retries", async () => {
    const h = harness({ fail: { message: "unknown method: tinker.draft.set" } });
    h.mirror.schedule("s", "x");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    expect(h.mirror.enabled).toBe(false);
    h.mirror.schedule("s", "xy");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    h.mirror.flush();
    expect(h.sent).toEqual([["s", "x"]]);
    h.setFail(undefined);
    h.mirror.connected();
    await h.advance(0);
    expect(h.mirror.enabled).toBe(true);
    expect(h.sent).toEqual([
      ["s", "x"],
      ["s", "xy"],
    ]);
  });

  it("another error keeps the mirror on", async () => {
    const h = harness({ fail: new Error("timeout: tinker.draft.set did not respond") });
    h.mirror.schedule("s", "x");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    expect(h.mirror.enabled).toBe(true);
    expect(isUnknownMethodError("disconnected")).toBe(false);
  });

  it("a confirmed send drops the pending mirror of the sent text and clears the gateway's copy", async () => {
    const h = harness();
    h.mirror.schedule("s", "the prompt");
    h.mirror.sent("s", "the prompt");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    expect(h.sent).toEqual([["s", ""]]);
  });

  it("a confirmed send keeps a newer text typed since", async () => {
    const h = harness();
    h.mirror.schedule("s", "next prompt");
    h.mirror.sent("s", "the prompt");
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    expect(h.sent).toEqual([["s", "next prompt"]]);
  });

  it("a restored gateway copy is not sent back", async () => {
    const h = harness();
    h.mirror.noteRemote("s", "from the other device");
    h.mirror.connected();
    await h.advance(DRAFT_MIRROR_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);
  });
});
