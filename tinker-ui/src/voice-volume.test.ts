import { afterEach, describe, expect, it, vi } from "vitest";
import { playAudioToEnd } from "./voice-in-browser.js";
import {
  getVoiceVolume,
  getVoiceVolumePercent,
  onVoiceVolume,
  scaleWav16,
  setVoiceVolumePercent,
  VOICE_VOLUME_KEY,
} from "./voice-volume.js";

function wav16(samples: number[]): ArrayBuffer {
  const data = samples.length * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const put = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, 22050, true);
  v.setUint32(28, 44100, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, data, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, s, true));
  return buf;
}
const samplesOf = (buf: ArrayBuffer) => {
  const v = new DataView(buf);
  return Array.from({ length: (buf.byteLength - 44) / 2 }, (_, i) => v.getInt16(44 + i * 2, true));
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("voice volume setting (2026-11-22)", () => {
  it("is 100 % until set, then keeps the stored level on this device", () => {
    expect(getVoiceVolumePercent()).toBe(100);
    expect(setVoiceVolumePercent(35)).toBe(35);
    expect(localStorage.getItem(VOICE_VOLUME_KEY)).toBe("35");
    expect(getVoiceVolume()).toBeCloseTo(0.35);
  });

  it("clamps out-of-range and junk values", () => {
    expect(setVoiceVolumePercent(150)).toBe(100);
    expect(setVoiceVolumePercent(-5)).toBe(0);
    localStorage.setItem(VOICE_VOLUME_KEY, "nonsense");
    expect(getVoiceVolumePercent()).toBe(100);
  });

  it("tells every listener at once and stops after unsubscribe", () => {
    const seen: number[] = [];
    const off = onVoiceVolume((v) => seen.push(v));
    setVoiceVolumePercent(50);
    off();
    setVoiceVolumePercent(20);
    expect(seen).toEqual([0.5]);
  });

  it("scales a 16-bit WAV for the local helper and leaves the header alone", () => {
    const src = wav16([1000, -2000, 32767]);
    const out = scaleWav16(src, 0.5);
    expect(samplesOf(out)).toEqual([500, -1000, 16384]);
    expect(samplesOf(src)).toEqual([1000, -2000, 32767]); // the original is not touched
    expect(new Uint8Array(out.slice(0, 44))).toEqual(new Uint8Array(src.slice(0, 44)));
    expect(scaleWav16(src, 1)).toBe(src);
    const notWav = new ArrayBuffer(8);
    expect(scaleWav16(notWav, 0.5)).toBe(notWav);
  });

  it("plays the wav at the stored level and follows the slider while it plays", async () => {
    const made: FakeAudio[] = [];
    class FakeAudio {
      volume = 1;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public src: string) {
        made.push(this);
      }
      play() {
        return Promise.resolve();
      }
    }
    vi.stubGlobal("Audio", FakeAudio);
    setVoiceVolumePercent(40);
    const done = playAudioToEnd("/x.wav");
    expect(made[0].volume).toBeCloseTo(0.4);
    setVoiceVolumePercent(70);
    expect(made[0].volume).toBeCloseTo(0.7);
    made[0].onended!();
    await done;
    setVoiceVolumePercent(10); // finished: no longer follows
    expect(made[0].volume).toBeCloseTo(0.7);
  });
});
