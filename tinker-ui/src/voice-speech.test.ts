import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceLevel } from "./voice-level.js";
import { speakLine } from "./voice-speech.js";

// The browser's own voice (2026-12-24): it gives no sound to measure, so the figure's lips run on the rhythm while a
// piece is really speaking, close while paused, and stop when the line ends or is stopped.
class FakeUtterance {
  text: string;
  voice: unknown = null;
  lang = "";
  rate = 1;
  volume = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onboundary: ((e: { charIndex: number }) => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

function fakeSynth() {
  const spoken: FakeUtterance[] = [];
  const synth = { speak: (u: FakeUtterance) => spoken.push(u), cancel: () => undefined };
  return { synth: synth as unknown as SpeechSynthesis, spoken };
}
const opts = { voice: () => null, lang: "en-GB", rate: () => 1, volume: () => 1 };

describe("built-in voice moves the figure's lips", () => {
  // One fake clock for the whole file: speakLine remembers its last cancel, and a clock reset to 0 per test would
  // put the next line's start after that moment plus its gap.
  beforeAll(() => vi.useFakeTimers());
  // The test config un-stubs globals after every test.
  beforeEach(() => vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance));
  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("no lips before the voice starts, the rhythm while it speaks, none after its end", async () => {
    const { synth, spoken } = fakeSynth();
    const line = speakLine(synth, "Good evening, sir.", opts);
    await vi.advanceTimersByTimeAsync(1000);
    expect(spoken).toHaveLength(1);
    expect(voiceLevel()).toBeNull();
    spoken[0].onstart?.();
    await vi.advanceTimersByTimeAsync(120);
    const level = voiceLevel();
    expect(level).not.toBeNull();
    expect(level).toBeGreaterThan(0);
    spoken[0].onend?.();
    await vi.advanceTimersByTimeAsync(1000);
    await line.done;
    expect(voiceLevel()).toBeNull();
  });

  it("the mouth is closed while paused and the lips stop on stop", async () => {
    const { synth, spoken } = fakeSynth();
    const line = speakLine(synth, "Good evening, sir.", opts);
    await vi.advanceTimersByTimeAsync(1000);
    spoken[0].onstart?.();
    await vi.advanceTimersByTimeAsync(100);
    line.pause();
    expect(voiceLevel()).toBe(0);
    line.stop();
    expect(voiceLevel()).toBeNull();
  });

  it("the mouth stays closed while the volume is 0", async () => {
    const { synth, spoken } = fakeSynth();
    const line = speakLine(synth, "Good evening, sir.", { ...opts, volume: () => 0 });
    await vi.advanceTimersByTimeAsync(1000);
    spoken[0].onstart?.();
    await vi.advanceTimersByTimeAsync(120);
    expect(voiceLevel()).toBe(0);
    line.stop();
    expect(voiceLevel()).toBeNull();
  });
});
