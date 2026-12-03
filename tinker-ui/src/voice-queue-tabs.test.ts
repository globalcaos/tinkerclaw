// 2026-12-01 (the architect: the voice belongs to its tab; ⏹ means "do not read me the rest"; a frozen highlight).
import { afterEach, describe, expect, it } from "vitest";
import {
  getVoiceRate,
  nudgeVoice,
  pauseVoiceNow,
  playAudioToEnd,
  resumeVoiceNow,
  setVoiceRate,
  startVoicePolling,
  stopVoiceQueue,
  voiceEpoch,
  type VoiceLine,
} from "./voice-in-browser.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A stand-in player: plays until released or until any stop raises the voice epoch. */
function player() {
  const played: string[] = [];
  const ends: (() => void)[] = [];
  const play = (u: string) => {
    played.push(u.split("/").pop()!);
    const epoch = voiceEpoch();
    return new Promise<void>((r) => {
      ends.push(r);
      const t = setInterval(() => {
        if (voiceEpoch() !== epoch) {
          clearInterval(t);
          r();
        }
      }, 2);
    });
  };
  return { played, ends, play };
}

let stopPolling: (() => void) | null = null;
afterEach(() => {
  stopPolling?.();
  stopPolling = null;
});

describe("the voice belongs to its chat (2026-12-01)", () => {
  it("a chat switch cuts the line at once; coming back reads it again from its start, with no new claim", async () => {
    const id = `${Date.now() - 100}.wav`;
    const lines: VoiceLine[] = [{ id, session: "tinker:a", text: "line a", heard: false }];
    let open = "tinker:a";
    const claims: string[] = [];
    const shown: (string | null)[] = [];
    const p = player();
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 10_000,
      activeSession: () => open,
      focused: () => true,
      markHeard: (ids) => {
        claims.push(...ids);
        lines.forEach((l) => (l.heard ||= ids.includes(l.id)));
        return { already: [] };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      onLine: (l) => shown.push(l?.text ?? null),
      play: p.play,
    });
    await wait(30);
    expect(p.played).toEqual([id]);
    open = "tinker:b";
    nudgeVoice();
    await wait(30);
    expect(shown).toEqual(["line a", null]); // the highlight went with the voice
    open = "tinker:a";
    nudgeVoice();
    await wait(30);
    expect(p.played).toEqual([id, id]);
    expect(claims).toEqual([id]); // the line was claimed once; the Pi's "heard" does not stop the replay
    p.ends.at(-1)?.();
    await wait(30);
    expect(shown).toEqual(["line a", null, "line a", null]);
    open = "tinker:b";
    nudgeVoice();
    open = "tinker:a";
    nudgeVoice();
    await wait(30);
    expect(p.played).toHaveLength(2); // finished: never read a third time
  });

  it("⏹ drops the chat's waiting lines, also those written after the page last looked", async () => {
    const t = Date.now() - 1000;
    const lines: VoiceLine[] = [{ id: `${t}.wav`, session: "tinker:a", text: "one", heard: false }];
    const claims: string[] = [];
    const p = player();
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 5,
      activeSession: () => "tinker:a",
      focused: () => true,
      markHeard: (ids) => {
        claims.push(...ids);
        lines.forEach((l) => (l.heard ||= ids.includes(l.id)));
        return { already: [] };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      play: p.play,
    });
    await wait(20);
    // two more answers were written while the first line plays; the page has not polled since
    lines.push({ id: `${t + 1}.wav`, session: "tinker:a", text: "two", heard: false });
    lines.push({ id: `${t + 2}.wav`, session: "tinker:a", text: "three", heard: false });
    stopVoiceQueue();
    await wait(40);
    expect(p.played).toEqual([`${t}.wav`]);
    expect(claims.sort()).toEqual([`${t}.wav`, `${t + 1}.wav`, `${t + 2}.wav`]);
    // an answer written after the ⏹ is read as usual
    lines.push({ id: `${Date.now() + 5}.wav`, session: "tinker:a", text: "new", heard: false });
    await wait(40);
    expect(p.played).toHaveLength(2);
  });

  it("a heard claim that never answers does not freeze the queue", async () => {
    const id = `${Date.now() - 100}.wav`;
    const lines: VoiceLine[] = [{ id, session: "tinker:a", text: "x", heard: false }];
    const p = player();
    const shown: (string | null)[] = [];
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 10_000,
      activeSession: () => "tinker:a",
      focused: () => true,
      markHeard: () => new Promise(() => undefined),
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      onLine: (l) => shown.push(l?.text ?? null),
      play: p.play,
    });
    await wait(5400);
    expect(p.played).toEqual([id]);
    expect(shown).toEqual(["x"]);
  }, 10_000);

  it("a player that throws still clears the highlight", async () => {
    const id = `${Date.now() - 100}.wav`;
    const lines: VoiceLine[] = [{ id, session: "tinker:a", text: "x", heard: false }];
    const shown: (string | null)[] = [];
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 10_000,
      activeSession: () => "tinker:a",
      focused: () => true,
      markHeard: () => ({ already: [] }),
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      onLine: (l) => shown.push(l?.text ?? null),
      play: () => {
        throw new Error("boom");
      },
    });
    await wait(30);
    expect(shown).toEqual(["x", null]);
  });
});

describe("pause in place and speed (2026-12-01)", () => {
  it("a purple line plays at normal speed, a selection at his speed; pause holds, resume goes back 0.7 s", async () => {
    const made: FakeAudio[] = [];
    class FakeAudio {
      paused = true;
      currentTime = 0;
      playbackRate = 1;
      preservesPitch = false;
      volume = 1;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public src: string) {
        made.push(this);
      }
      play() {
        this.paused = false;
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
    }
    const real = globalThis.Audio;
    globalThis.Audio = FakeAudio as unknown as typeof Audio;
    const before = getVoiceRate();
    try {
      setVoiceRate(1.5);
      const line = playAudioToEnd("/line.wav");
      expect(made[0].playbackRate).toBe(1);
      setVoiceRate(1.6);
      expect(made[0].playbackRate).toBe(1); // a purple line never follows the speed
      made[0].onended?.();
      await line;
      const sel = playAudioToEnd("/sel.wav", true);
      const a = made[1];
      expect(a.playbackRate).toBe(1.6);
      a.currentTime = 5;
      expect(pauseVoiceNow()).toBe(true);
      expect(a.paused).toBe(true);
      expect(resumeVoiceNow()).toBe(true);
      expect(a.paused).toBe(false);
      expect(a.currentTime).toBeCloseTo(4.3);
      expect(resumeVoiceNow()).toBe(false); // nothing is held any more
      a.onended?.();
      await sel;
    } finally {
      globalThis.Audio = real;
      setVoiceRate(before);
    }
  });
});
