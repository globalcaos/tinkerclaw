// 2026-12-01 (the owner: the voice belongs to its tab; ⏹ means "do not read me the rest"; a frozen highlight).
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

// 2026-12-06 (need: a ticket chat collects many unheard lines; opening it reads none of them aloud).
describe("a quiet chat opens in silence (2026-12-06)", () => {
  const MEGA = "tinker:mega";
  const TICKET = "tinker:ticket-a";
  /** A queue where TICKET is quiet; `open` and `focused` are read on every look. */
  function quietQueue(lines: VoiceLine[], start: { open: string; focused?: boolean }) {
    const st = { open: start.open, focused: start.focused ?? true };
    const claims: string[] = [];
    const shown: (string | null)[] = [];
    const p = player();
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 5,
      activeSession: () => st.open,
      focused: () => st.focused,
      quietOpen: (s) => s === TICKET,
      markHeard: (ids) => {
        claims.push(...ids);
        lines.forEach((l) => (l.heard ||= ids.includes(l.id)));
        return { already: [] };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      onLine: (l) => shown.push(l?.text ?? null),
      play: p.play,
    });
    return { st, claims, shown, p };
  }
  const line = (at: number, session: string, text: string): VoiceLine => ({
    id: `${at}.wav`,
    session,
    text,
    heard: false,
  });

  it("opening a quiet chat marks its waiting lines heard and plays none", async () => {
    const t = Date.now() - 5000;
    const lines = [
      line(t, TICKET, "one"),
      line(t + 1, TICKET, "two"),
      line(t + 2, TICKET, "three"),
    ];
    const q = quietQueue(lines, { open: MEGA });
    await wait(30);
    q.st.open = TICKET;
    nudgeVoice();
    await wait(40);
    expect(q.p.played).toEqual([]);
    expect(q.shown.filter((s) => s !== null)).toEqual([]);
    expect(q.claims.sort()).toEqual([`${t}.wav`, `${t + 1}.wav`, `${t + 2}.wav`]);
  });

  it("a line newer than the opening is read once while the quiet chat stays open", async () => {
    const t = Date.now() - 5000;
    const lines = [line(t, TICKET, "old")];
    const q = quietQueue(lines, { open: MEGA });
    await wait(30);
    q.st.open = TICKET;
    nudgeVoice();
    await wait(30);
    const fresh = line(Date.now() + 5, TICKET, "fresh");
    lines.push(fresh);
    await wait(40);
    expect(q.p.played).toEqual([fresh.id]);
    expect(q.shown).toEqual(["fresh"]);
    q.p.ends.at(-1)?.();
    await wait(40);
    expect(q.p.played).toEqual([fresh.id]);
  });

  it("a chat that is not quiet still reads its waiting lines, oldest first", async () => {
    const t = Date.now() - 5000;
    const lines = [line(t + 1, MEGA, "second"), line(t, MEGA, "first")];
    const q = quietQueue(lines, { open: TICKET });
    await wait(30);
    q.st.open = MEGA;
    nudgeVoice();
    await wait(30);
    expect(q.p.played).toEqual([`${t}.wav`]);
    q.p.ends.at(-1)?.();
    await wait(30);
    expect(q.p.played).toEqual([`${t}.wav`, `${t + 1}.wav`]);
  });

  it("the page's first look on a quiet chat is silent and marks the waiting line heard", async () => {
    const t = Date.now() - 5000;
    const lines = [line(t, TICKET, "waiting")];
    const q = quietQueue(lines, { open: TICKET });
    await wait(40);
    expect(q.p.played).toEqual([]);
    expect(q.shown).toEqual([]);
    expect(q.claims).toEqual([`${t}.wav`]);
  });

  it("a line cut by leaving a quiet chat is not read again on the way back", async () => {
    const lines: VoiceLine[] = [];
    const q = quietQueue(lines, { open: TICKET });
    await wait(20);
    const live = line(Date.now() + 5, TICKET, "live");
    lines.push(live);
    await wait(30);
    expect(q.p.played).toEqual([live.id]);
    q.st.open = MEGA;
    nudgeVoice();
    await wait(30);
    q.st.open = TICKET;
    nudgeVoice();
    await wait(40);
    expect(q.p.played).toEqual([live.id]);
    expect(q.shown).toEqual(["live", null]);
  });

  it("focus coming back with the same quiet chat on screen reads the line that waited", async () => {
    const lines: VoiceLine[] = [];
    const q = quietQueue(lines, { open: TICKET });
    await wait(20);
    q.st.focused = false;
    nudgeVoice();
    const waited = line(Date.now() + 5, TICKET, "waited");
    lines.push(waited);
    await wait(30);
    expect(q.p.played).toEqual([]);
    q.st.focused = true;
    nudgeVoice();
    await wait(30);
    expect(q.p.played).toEqual([waited.id]);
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

describe("automatic mega-chat voice", () => {
  it("leaves unscoped lines, other chats, and the previous visit unclaimed", async () => {
    const a = "agent:main:tinker:a";
    const b = "agent:main:tinker:b";
    let active = a;
    let lines: VoiceLine[] = [];
    const claims: string[] = [];
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 10,
      activeSession: () => active,
      focused: () => true,
      strictLine: () => true,
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      markHeard: (ids) => {
        claims.push(...ids);
        return { already: [] };
      },
      play: () => undefined,
    });
    await wait(20);
    const id = `${Date.now()}.wav`;
    lines = [
      { id, session: b, text: "reply", heard: false },
      { id: `${Date.now() + 1}.wav`, session: "", text: "reply", heard: false },
    ];
    await wait(30);
    active = b;
    nudgeVoice();
    await wait(30);
    expect(claims).toEqual([]);
  });

  it("fails closed on a duplicate or an unconfirmed shared claim", async () => {
    let claim: unknown = null;
    let lines: VoiceLine[] = [];
    const played: string[] = [];
    stopPolling = startVoicePolling({
      base: "/tinker",
      intervalMs: 10,
      activeSession: () => "agent:main:tinker:a",
      focused: () => true,
      strictLine: () => true,
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      markHeard: () => claim,
      play: (url) => played.push(url),
    });
    await wait(15);
    const line = () => ({
      id: `${Date.now()}.wav`,
      session: "agent:main:tinker:a",
      text: "reply",
      heard: false,
    });
    lines = [line()];
    await wait(30);
    lines = [line()];
    claim = { already: [lines[0].id] };
    await wait(30);
    expect(played).toEqual([]);
    lines = [line()];
    claim = { already: [] };
    await wait(30);
    expect(played).toEqual([`/tinker/api/jarvis-voice/${lines[0].id}`]);
  });
});
