// 2026-12-13 (need: an automatic purple line starts only when someone is active on the Tinker page, typing or
// moving the pointer over it). The presence tracker, and the voice queue gated by it: idle, coming back, typing, a race at the claim, two devices, the old away switch, the mute, and the page wiring.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GlimpseTracker } from "./owner-activity.js";
import {
  backlogLines,
  nudgeVoice,
  startVoicePolling,
  VOICE_RETURN_CURRENT_MS,
  voiceEpoch,
  type VoiceLine,
} from "./voice-in-browser.js";
import { createPresence, type PresenceTracker } from "./voice-presence.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** The Pi's line list and its heard marks, shared by every device of a test. */
function server(lines: VoiceLine[]) {
  const claims: Record<string, string[]> = {};
  return {
    lines,
    claims,
    fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
    markHeard: (device: string) => (ids: string[]) => {
      const already = ids.filter((id) => lines.find((l) => l.id === id)?.heard);
      (claims[device] ??= []).push(...ids.filter((id) => !already.includes(id)));
      lines.forEach((l) => (l.heard ||= ids.includes(l.id)));
      return { already };
    },
  };
}

/** A tracker with no DOM listeners, on the real clock, always on screen unless told. */
function tracker(ttlMs = 400, typingPauseMs = 150): PresenceTracker {
  return createPresence({ win: null, ttlMs, typingPauseMs, onScreen: () => true });
}

const line = (agoMs: number, session: string, text: string): VoiceLine => ({
  id: `${Date.now() - agoMs}.wav`,
  session,
  text,
  heard: false,
});

const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((s) => s());
});

describe("the presence tracker", () => {
  it("counts only trusted input on a visible, focused page; a synthetic event or focus alone is nobody", () => {
    // A window whose listeners get plain event objects: the trust flag is ours to set.
    const handlers = new Map<string, ((e: unknown) => void)[]>();
    const add = (t: string, fn: (e: unknown) => void) =>
      handlers.set(t, [...(handlers.get(t) ?? []), fn]);
    const fake = {
      addEventListener: add,
      removeEventListener: () => undefined,
      document: { addEventListener: add, removeEventListener: () => undefined },
    } as unknown as Window;
    const fire = (type: string, isTrusted: boolean) => {
      const e: Record<string, unknown> = { type, isTrusted, target: null };
      // Read only for its trust flag: key, code and coordinates throw if touched.
      for (const k of ["key", "code", "clientX", "clientY", "screenX", "pageX"]) {
        Object.defineProperty(e, k, {
          get() {
            throw new Error(`presence read ${k}`);
          },
        });
      }
      (handlers.get(type) ?? []).forEach((fn) => fn(e));
    };
    let onScreen = true;
    const p = createPresence({ win: fake, ttlMs: 1000, onScreen: () => onScreen });
    stops.push(p.stop);
    // Untrusted: what a script, a restored tab or a heartbeat could fake. Focus is no input at all.
    fire("keydown", false);
    fire("pointermove", false);
    fire("focus", true);
    expect(p.fresh()).toBe(false);
    onScreen = false;
    fire("pointermove", true); // page not visible or not focused: nobody
    expect(p.fresh()).toBe(false);
    onScreen = true;
    fire("pointermove", true);
    expect(p.fresh()).toBe(true);
    fire("keydown", true);
    expect(p.typing()).toBe(false); // a key outside a text field is presence, not typing
    onScreen = false;
    fire("blur", true); // leaving ends presence at once
    expect(p.fresh()).toBe(false);
    onScreen = true;
    fire("focus", true);
    expect(p.fresh()).toBe(false); // focus cannot revive the old input
  });

  it("expires after its TTL, ends at once on leaving, and remembers when someone was here", () => {
    let now = 1_000_000;
    const p = createPresence({ win: null, ttlMs: 30_000, now: () => now, onScreen: () => true });
    expect(p.presentAt(now)).toBe(false); // a page just opened: nobody yet
    p.note("pointer");
    expect(p.fresh()).toBe(true);
    expect(p.presentSince()).toBe(1_000_000);
    now += 29_000;
    p.note("click"); // extends the same period
    now += 29_000;
    expect(p.fresh()).toBe(true);
    now += 2_000;
    expect(p.fresh()).toBe(false);
    expect(p.presentSince()).toBe(Infinity);
    expect(p.presentAt(1_000_000 + 40_000)).toBe(true);
    expect(p.presentAt(1_000_000 + 59_500)).toBe(false);
    p.note("touch"); // back: a new period
    expect(p.presentSince()).toBe(now);
    now += 1_000;
    p.leave();
    expect(p.fresh()).toBe(false);
    expect(p.presentAt(now + 5_000)).toBe(false);
  });

  it("typing lasts until the pause and announces the pause; coming back is announced too", async () => {
    const p = tracker(10_000, 100);
    let calls = 0;
    p.onChange(() => calls++);
    p.note("key", true);
    expect(calls).toBe(1); // back
    expect(p.typing()).toBe(true);
    await wait(80);
    p.note("key", true);
    expect(p.typing()).toBe(true);
    await wait(200);
    expect(p.typing()).toBe(false);
    expect(calls).toBe(2); // the pause
  });
});

describe("backlogLines", () => {
  it("skips what was written while nobody was here, except the open chat's newest current line", () => {
    const now = Date.now();
    const at = (ms: number, s: string): VoiceLine => ({
      id: `${now - ms}.wav`,
      session: s,
      text: "",
      heard: false,
    });
    const lines = [
      at(10 * 60_000, "tinker:a"), // old news
      at(90_000, "tinker:a"),
      at(30_000, "tinker:a"), // the current one
      at(20_000, "tinker:b"), // another chat
    ];
    const present = (t: number) => t >= now - 6_000;
    const st = {
      activeSession: "agent:main:tinker:a",
      now,
      done: new Set<string>(),
      presentAt: present,
    };
    expect(backlogLines(lines, st).map((l) => l.id)).toEqual([
      lines[0].id,
      lines[1].id,
      lines[3].id,
    ]);
    // A newer line written while he was here: every absent one of that chat is older news, skipped.
    const withPresent = [...lines, at(5_000, "tinker:a")];
    expect(backlogLines(withPresent, st).map((l) => l.id)).toEqual(lines.map((l) => l.id));
    // The newest line was heard on another device: no older line takes its place.
    const heardNewest = [at(60_000, "tinker:a"), { ...at(20_000, "tinker:a"), heard: true }];
    const out2 = backlogLines(heardNewest, {
      activeSession: "tinker:a",
      now,
      done: new Set(),
      presentAt: () => false,
    });
    expect(out2.map((l) => l.id)).toEqual([heardNewest[0].id]);
    // Nothing current (all older than the window): every absent line is skipped.
    const old = backlogLines([at(VOICE_RETURN_CURRENT_MS + 1000, "tinker:a")], {
      activeSession: "tinker:a",
      now,
      done: new Set(),
      presentAt: () => false,
    });
    expect(old).toHaveLength(1);
  });
});

describe("the automatic queue with a presence gate", () => {
  it("idle: nothing starts, nothing is claimed, even with the old away switch on and the page unfocused", async () => {
    const srv = server([line(1000, "tinker:a", "hello")]);
    const p = player();
    const pres = tracker();
    stops.push(
      startVoicePolling({
        base: "/tinker",
        intervalMs: 20,
        activeSession: () => "tinker:a",
        focused: () => false,
        away: () => true,
        presence: pres,
        fetchImpl: srv.fetchImpl,
        markHeard: srv.markHeard("pc"),
        play: p.play,
      }),
    );
    await wait(120);
    expect(p.played).toEqual([]);
    expect(srv.claims.pc ?? []).toEqual([]);
    expect(srv.lines[0].heard).toBe(false); // left for a device where someone is
  });

  it("coming back: only the open chat's newest current line is read, at once; no backlog, now or later", async () => {
    const lines = [
      line(10 * 60_000, "tinker:a", "old news"),
      line(60_000, "tinker:a", "earlier answer"),
      line(20_000, "tinker:a", "the answer"),
      line(15_000, "tinker:b", "other chat chatter"),
    ];
    const srv = server(lines);
    const p = player();
    const pres = tracker(5_000);
    let open = "tinker:a";
    stops.push(
      startVoicePolling({
        base: "/tinker",
        intervalMs: 10_000, // no poll comes to help: the return itself must start the line
        activeSession: () => open,
        focused: () => true,
        presence: pres,
        fetchImpl: srv.fetchImpl,
        markHeard: srv.markHeard("pc"),
        play: p.play,
      }),
    );
    await wait(50);
    expect(p.played).toEqual([]);
    pres.note("pointer"); // he moves the mouse over the page
    await wait(60);
    expect(p.played).toEqual([lines[2].id]);
    expect(srv.claims.pc).toEqual([lines[2].id]); // the skipped ones are not marked heard for other devices
    p.ends.at(-1)?.();
    await wait(30);
    open = "tinker:b"; // the other chat's line, written while he was away, stays unread
    nudgeVoice(); // what the page does on a chat switch
    pres.note("click");
    await wait(60);
    expect(p.played).toEqual([lines[2].id]);
    // A line written now, while he is here, is read.
    const fresh = line(0, "tinker:b", "new while present");
    lines.push(fresh);
    pres.note("pointer");
    nudgeVoice();
    await wait(60);
    expect(p.played).toEqual([lines[2].id, fresh.id]);
  });

  it("while he types the line waits, and starts in the pause", async () => {
    const lines: VoiceLine[] = [];
    const srv = server(lines);
    const p = player();
    const pres = tracker(5_000, 150);
    stops.push(
      startVoicePolling({
        base: "/tinker",
        intervalMs: 20,
        activeSession: () => "tinker:a",
        focused: () => true,
        presence: pres,
        fetchImpl: srv.fetchImpl,
        markHeard: srv.markHeard("pc"),
        play: p.play,
      }),
    );
    pres.note("key", true);
    await wait(10);
    lines.push(line(0, "tinker:a", "answer"));
    for (let i = 0; i < 4; i++) {
      await wait(80);
      pres.note("key", true); // still typing
    }
    expect(p.played).toEqual([]);
    expect(srv.claims.pc ?? []).toEqual([]); // not even claimed while he types
    await wait(400);
    expect(p.played).toEqual([lines[0].id]);
  });

  it("race: presence ends while the line is being claimed: it does not play", async () => {
    const lines = [line(0, "tinker:a", "answer")];
    const srv = server(lines);
    const p = player();
    const pres = tracker(5_000);
    pres.note("pointer");
    stops.push(
      startVoicePolling({
        base: "/tinker",
        intervalMs: 20,
        activeSession: () => "tinker:a",
        focused: () => true,
        presence: pres,
        fetchImpl: srv.fetchImpl,
        markHeard: async (ids) => {
          pres.leave(); // he switches window while the Pi answers the claim
          await wait(30);
          return srv.markHeard("pc")(ids);
        },
        play: p.play,
      }),
    );
    await wait(150);
    expect(p.played).toEqual([]);
  });

  it("two devices: the idle one stays silent and leaves the line to the one he uses", async () => {
    const lines = [line(0, "tinker:a", "answer")];
    const srv = server(lines);
    const phone = player();
    const pc = player();
    const phonePres = tracker(5_000);
    const pcPres = tracker(5_000);
    const start = (name: string, pres: PresenceTracker, pl: ReturnType<typeof player>) =>
      stops.push(
        startVoicePolling({
          base: "/tinker",
          intervalMs: 20,
          activeSession: () => "tinker:a",
          focused: () => true,
          away: () => true,
          presence: pres,
          fetchImpl: srv.fetchImpl,
          markHeard: srv.markHeard(name),
          play: pl.play,
        }),
      );
    start("phone", phonePres, phone);
    start("pc", pcPres, pc);
    await wait(60);
    expect(phone.played).toEqual([]);
    expect(pc.played).toEqual([]);
    pcPres.note("pointer");
    await wait(80);
    expect(pc.played).toEqual([lines[0].id]);
    expect(srv.claims.phone ?? []).toEqual([]);
    pc.ends.at(-1)?.();
    phonePres.note("touch"); // he picks up the phone afterwards: the line was said already
    await wait(80);
    expect(phone.played).toEqual([]);
  });

  it("muted (Voice switch off) stays silent even with someone present", async () => {
    const srv = server([line(0, "tinker:a", "answer")]);
    const p = player();
    const pres = tracker(5_000);
    pres.note("pointer");
    stops.push(
      startVoicePolling({
        base: "/tinker",
        intervalMs: 20,
        activeSession: () => "tinker:a",
        focused: () => true,
        enabled: () => false,
        presence: pres,
        fetchImpl: srv.fetchImpl,
        markHeard: srv.markHeard("pc"),
        play: p.play,
      }),
    );
    const seen: string[] = [];
    const dwell = new GlimpseTracker((key) => seen.push(key));
    const tick = (at: number) =>
      dwell.tick(at, { active: pres.fresh(), visible: true, focused: true, screensPerSec: 0 }, [
        { key: "report", fraction: 1 },
      ]);
    for (let t = 0; t <= 2000; t += 500) tick(t);
    pres.leave();
    tick(2500);
    expect(seen).toEqual([]); // blur invalidates a nearly complete dwell
    pres.note("pointer");
    for (let t = 3000; t <= 5500; t += 500) tick(t);
    expect(seen).toEqual(["report"]); // mute affects speech, not the shared tracker
    await wait(100);
    expect(p.played).toEqual([]);
  });
});

describe("the page wiring (app.ts)", () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const src = readFileSync(path.join(here, "app.ts"), "utf8");
  it("the shared automatic queue gets presence; nothing deliberate reads it", () => {
    expect(src).toMatch(/voicePresence = createPresence\(\);\s*const voiceQueue = \{/);
    const queue = src.slice(
      src.indexOf("const voiceQueue = {"),
      src.indexOf("restoreProviderErrors();", src.indexOf("const voiceQueue = {")),
    );
    expect(queue).toContain("presence: voicePresence,");
    expect(queue.match(/startVoicePolling\(\{\s*\.\.\.voiceQueue,/g)).toHaveLength(1);
    expect(queue).toContain("activeSession: automaticVoiceSession");
    expect(queue).toContain("strictLine:");
    // The deliberate paths (▶ on a selection, the reader, ⏸/⏹) never consult presence.
    const reader = readFileSync(path.join(here, "voice-reader.ts"), "utf8");
    expect(reader).not.toMatch(/presence/i);
    // Only the snapshot (4 reads) and the report glimpse gate (1 read, the same presence: no second input listener).
    expect(src.match(/voicePresence\??\./g)?.length).toBeLessThanOrEqual(5);
    expect(src).toContain("active: voicePresence?.fresh() ?? false,");
  });
});
