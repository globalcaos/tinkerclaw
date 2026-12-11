// 2026-12-07 (need: the ⏸ ⏹ shown on a purple line act on it): a ⏸
// pressed while the line is still being made holds it, ▶ plays it, and ⏹ reaches the in-page player.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  lastVoicePath,
  pauseVoiceNow,
  resumeVoiceNow,
  speakInBrowser,
  speakText,
  stopVoiceNow,
} from "./voice-in-browser.js";

class FakeAudio {
  static made: FakeAudio[] = [];
  paused = true;
  currentTime = 0;
  playbackRate = 1;
  preservesPitch = true;
  volume = 1;
  plays = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public src: string) {
    FakeAudio.made.push(this);
  }
  play() {
    this.plays++;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}

const realAudio = globalThis.Audio;
beforeEach(() => {
  FakeAudio.made = [];
  (globalThis as { Audio: unknown }).Audio = FakeAudio;
  stopVoiceNow();
});
afterEach(() => {
  stopVoiceNow();
  (globalThis as { Audio: unknown }).Audio = realAudio;
});

/** A purple line whose voice is not ready yet: the fallback (the Pi's wav) arrives when `ready` is called. */
async function lineInTheMaking() {
  const { playAudioToEnd, voiceEpoch } = await import("./voice-in-browser.js");
  let ready: () => void = () => undefined;
  // As app.ts does: a line stopped while it waited for its wav is never played.
  const epoch = voiceEpoch();
  const said = speakInBrowser("A purple line.", () =>
    new Promise<void>((r) => (ready = r)).then(() =>
      epoch !== voiceEpoch() ? undefined : playAudioToEnd("blob:line"),
    ),
  );
  return { said, ready: () => ready() };
}

describe("⏸ ▶ ⏹ on a purple line (2026-12-07)", () => {
  it("⏸ before the sound starts holds the line; it waits until ▶", async () => {
    const line = await lineInTheMaking();
    expect(pauseVoiceNow()).toBe(true); // used to be false: the press did nothing
    line.ready();
    await new Promise((r) => setTimeout(r, 0));
    expect(FakeAudio.made).toHaveLength(1);
    expect(FakeAudio.made[0].plays).toBe(0); // held
    expect(resumeVoiceNow()).toBe(true);
    expect(FakeAudio.made[0].plays).toBe(1);
    expect(FakeAudio.made[0].paused).toBe(false);
    stopVoiceNow();
    await line.said;
    expect(FakeAudio.made[0].paused).toBe(true);
  });

  it("▶ before the sound starts lets it play as soon as it is ready", async () => {
    const line = await lineInTheMaking();
    expect(pauseVoiceNow()).toBe(true);
    expect(resumeVoiceNow()).toBe(true);
    line.ready();
    await new Promise((r) => setTimeout(r, 0));
    expect(FakeAudio.made[0].plays).toBe(1);
    stopVoiceNow();
    await line.said;
  });

  it("the line plays in this page, so ⏸ and ⏹ reach it", async () => {
    const line = await lineInTheMaking();
    line.ready();
    await new Promise((r) => setTimeout(r, 0));
    const a = FakeAudio.made[0];
    expect(a.paused).toBe(false);
    expect(lastVoicePath()?.via).toBe("page");
    expect(pauseVoiceNow()).toBe(true);
    expect(a.paused).toBe(true);
    expect(resumeVoiceNow()).toBe(true);
    expect(a.paused).toBe(false);
    stopVoiceNow();
    await line.said;
    expect(a.paused).toBe(true);
  });

  it("⏹ before the sound starts: nothing is held, and nothing plays", async () => {
    const line = await lineInTheMaking();
    expect(pauseVoiceNow()).toBe(true);
    stopVoiceNow();
    expect(resumeVoiceNow()).toBe(false);
    line.ready();
    await line.said;
    expect(FakeAudio.made).toHaveLength(0);
  });

  it("nothing being made and nothing playing: ⏸ has nothing to hold", () => {
    expect(pauseVoiceNow()).toBe(false);
  });
});

describe("a selected paragraph with no voice (2026-12-07)", () => {
  it("speakText says so, and the reason is kept for the snapshot", async () => {
    // No worker in this page and no phone app: nothing can voice the paragraph.
    expect(await speakText("Words nobody can say here.")).toBe(false);
    expect(lastVoicePath()).toMatchObject({ via: "none", why: "no voice maker in this browser" });
  });
});
