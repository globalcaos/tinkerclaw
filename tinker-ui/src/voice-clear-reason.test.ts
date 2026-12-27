// FORK 2026-12-25 (a phone line stopped after 3.9 s of 10.6 s and the log could not say why): every clear of an
// automatic line now carries its reason. These tests drive the real queue with a stand-in player and presence.
import { afterEach, describe, expect, it } from "vitest";
import {
  startVoicePolling,
  stopVoiceQueue,
  voiceEpoch,
  type VoiceLine,
} from "./voice-in-browser.js";
import { voiceRouteText } from "./voice-log.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const S = "agent:main:tinker:a";

let stopPolling: (() => void) | null = null;
afterEach(() => {
  stopPolling?.();
  stopPolling = null;
});

/** Runs one automatic line; returns the clear reasons seen and a handle on the world around it. */
function run(opts: { fail?: boolean } = {}) {
  const world = { active: S, focused: true, fresh: true };
  const reasons: (string | undefined)[] = [];
  const starts: string[] = [];
  let release: (() => void) | null = null;
  const line: VoiceLine = {
    id: `${Date.now() + 5}.wav`,
    session: S,
    text: "a reply",
    heard: false,
  };
  let served = false;
  stopPolling = startVoicePolling({
    base: "/tinker",
    intervalMs: 10,
    activeSession: () => world.active,
    focused: () => world.focused,
    strictLine: () => true,
    presence: {
      fresh: () => world.fresh,
      typing: () => false,
      presentAt: () => true,
      presentSince: () => 0,
      onChange: () => () => undefined,
    } as never,
    fetchImpl: async () => {
      const lines = served ? [] : [line];
      return { ok: true, json: async () => ({ lines }) };
    },
    markHeard: () => {
      served = true;
      return { already: [] };
    },
    play: (_u, _t, guard) => {
      guard?.started();
      if (opts.fail) return Promise.reject(new Error("player failed"));
      const epoch = voiceEpoch();
      return new Promise<void>((r) => {
        release = r;
        const t = setInterval(() => {
          if (voiceEpoch() !== epoch) {
            clearInterval(t);
            r();
          }
        }, 2);
      });
    },
    onLine: (l, why) => (l ? starts.push(l.id) : reasons.push(why)),
  });
  return { world, reasons, starts, end: () => release?.() };
}

describe("why an automatic line left the air", () => {
  it("ended: played to its end", async () => {
    const r = run();
    await wait(60);
    expect(r.starts).toHaveLength(1);
    r.end();
    await wait(30);
    expect(r.reasons).toEqual(["ended"]);
  });

  it("chat: another chat opened", async () => {
    const r = run();
    await wait(60);
    r.world.active = "agent:main:tinker:b";
    await wait(150);
    expect(r.reasons[0]).toBe("chat");
  });

  it("hidden: the page lost focus", async () => {
    const r = run();
    await wait(60);
    r.world.focused = false;
    await wait(150);
    expect(r.reasons[0]).toBe("hidden");
  });

  it("presence ending mid-line does not cut it: the page is still in front, so the line plays to its end", async () => {
    const r = run();
    await wait(60);
    r.world.fresh = false;
    await wait(150);
    expect(r.reasons).toEqual([]);
    r.end();
    await wait(30);
    expect(r.reasons).toEqual(["ended"]);
  });

  it("stopped: the ⏹ button", async () => {
    const r = run();
    await wait(60);
    stopVoiceQueue();
    await wait(30);
    expect(r.reasons[0]).toBe("stopped");
  });

  it("error: the player failed", async () => {
    const r = run({ fail: true });
    await wait(80);
    expect(r.reasons[0]).toBe("error");
  });
});

describe("the clear line in the server log", () => {
  it("carries why, seconds played and characters; start stays as it was", () => {
    const id = "1798206350064.wav";
    expect(voiceRouteText("start", "phone", id, S)).toBe(`start phone ${id} ${S}`);
    expect(
      voiceRouteText("clear", "phone", id, S, { why: "presence", playedS: 3.94, chars: 195 }),
    ).toBe(`clear phone ${id} ${S} why=presence played=3.9s chars=195`);
    expect(
      voiceRouteText("clear", "web", id, S, { why: "ended", playedS: null, chars: null }),
    ).toBe(`clear web ${id} ${S} why=ended played=?s chars=?`);
    expect(voiceRouteText("clear", "web", "x.wav", S)).toBeNull();
  });
});
