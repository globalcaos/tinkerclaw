import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chorus,
  echoTaps,
  encodeWav16,
  flanger,
  highpass,
  jarvisChain,
  limiter,
  parseWav16,
  resample,
  SCRIPT_FX,
  trebleShelf,
  tremolo,
} from "./voice-chain.js";
import { speakInBrowser } from "./voice-in-browser.js";

// Every number below was measured on the Pi's ffmpeg 7.1.5 on 2026-12-01: the input written as raw floats, then
//   ffmpeg -f f32le -ar 22050 -ac 1 -i in.f32 -af "<filter>" -f f32le -acodec pcm_f32le out.f32
// and out.f32 read back. <filter> is named beside each set of numbers.

const R = 22050;
const impulse = (n: number, at: number, a: number) => {
  const x = new Float32Array(n);
  x[at] = a;
  return x;
};
const expectNear = (got: Float32Array, from: number, want: number[], digits = 6) =>
  want.forEach((w, i) => expect(got[from + i]).toBeCloseTo(w, digits));
const peak = (x: Float32Array) => x.reduce((p, v) => Math.max(p, Math.abs(v)), 0);

/** A WAV written by hand: `chunks` go between "fmt " and "data". */
function wav(opts: {
  rate: number;
  channels: number;
  frames: number[][];
  format?: number;
  bits?: number;
  chunks?: [string, number][];
}): ArrayBuffer {
  const { rate, channels, frames, format = 1, bits = 16, chunks = [] } = opts;
  const extra = chunks.reduce((s, [, size]) => s + 8 + size + (size & 1), 0);
  const data = frames.length * channels * 2;
  const buf = new ArrayBuffer(12 + 24 + extra + 8 + data);
  const v = new DataView(buf);
  const put = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      v.setUint8(o + i, s.charCodeAt(i));
    }
  };
  put(0, "RIFF");
  v.setUint32(4, buf.byteLength - 8, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, format, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, bits, true);
  let o = 36;
  for (const [id, size] of chunks) {
    put(o, id);
    v.setUint32(o + 4, size, true);
    o += 8 + size + (size & 1);
  }
  put(o, "data");
  v.setUint32(o + 4, data, true);
  frames.forEach((f, i) =>
    f.forEach((s, c) => v.setInt16(o + 8 + (i * channels + c) * 2, s, true)),
  );
  return buf;
}

describe("WAV in and out (2026-12-01)", () => {
  it("encodes and parses back the same samples and rate", () => {
    const x = Float32Array.from([0, 0.5, -0.5, 32767 / 32768, -1, 0.25]);
    const back = parseWav16(encodeWav16(x, 24000));
    expect(back?.rate).toBe(24000);
    expect(Array.from(back?.samples ?? [])).toEqual(Array.from(x));
  });

  it("clips at full scale when it encodes", () => {
    const back = parseWav16(encodeWav16(Float32Array.from([1.5, -1.5]), R));
    expect(Array.from(back?.samples ?? [])).toEqual([32767 / 32768, -1]);
  });

  it("walks past a chunk before data (odd size, padded) and keeps the first channel", () => {
    const buf = wav({
      rate: 16000,
      channels: 2,
      frames: [
        [1000, -5],
        [-2000, 7],
        [3000, 9],
      ],
      chunks: [["LIST", 5]],
    });
    const got = parseWav16(buf);
    expect(got?.rate).toBe(16000);
    expect(Array.from(got?.samples ?? [], (s) => Math.round(s * 32768))).toEqual([
      1000, -2000, 3000,
    ]);
  });

  it("refuses what it cannot read", () => {
    expect(parseWav16(new ArrayBuffer(8))).toBeNull();
    expect(
      parseWav16(wav({ rate: R, channels: 1, frames: [[1]], format: 3, bits: 32 })),
    ).toBeNull();
    expect(parseWav16(wav({ rate: R, channels: 1, frames: [[1]], bits: 8 }))).toBeNull();
    const notRiff = wav({ rate: R, channels: 1, frames: [[1]] });
    new DataView(notRiff).setUint8(0, 0x58);
    expect(parseWav16(notRiff)).toBeNull();
  });
});

describe("each stage as the Pi's ffmpeg does it (2026-12-01)", () => {
  it("aecho: no feedback, taps cut to whole samples", () => {
    // aecho=0.6:0.6:4|9:0.35|0.25, impulse 0.5 at 100 -> 100: 0.18, 188: 0.105, 298: 0.075
    const y = echoTaps(impulse(1000, 100, 0.5), R, 0.6, 0.6, SCRIPT_FX.comb.taps);
    expectNear(y, 100, [0.18]);
    expectNear(y, 188, [0.105]);
    expectNear(y, 298, [0.075]);
    expect(peak(y.subarray(101, 188))).toBe(0);
    // aecho=0.8:0.88:10:0.25 -> 100: 0.352, 320: 0.11
    const z = echoTaps(impulse(1000, 100, 0.5), R, 0.8, 0.88, SCRIPT_FX.echo.taps);
    expectNear(z, 100, [0.352]);
    expectNear(z, 320, [0.11]);
  });

  it("flanger: dry 0.585, wet 0.083 fed back at 0.8, sweep from 0 to 88 samples", () => {
    // flanger=delay=0:depth=4:regen=80:width=71:speed=0.5, impulse 0.5 at 0 (delay 0): 0.3339181 0.0332164 ...
    expectNear(
      flanger(impulse(1000, 0, 0.5), R, SCRIPT_FX.flanger),
      0,
      [0.3339181, 0.0332164, 0.0265731, 0.0212585],
    );
    // impulse 0.5 at 22050 (half the 2 s sweep, the longest delay): dry 0.2923976 at 22050,
    // wet 0.0001403 0.041377 at 22137-22138, again 0.0005686 0.0326384 at 22226-22227
    const y = flanger(impulse(23000, 22050, 0.5), R, SCRIPT_FX.flanger);
    expectNear(y, 22050, [0.2923976]);
    expectNear(y, 22137, [0.0001403, 0.041377, 0]);
    expectNear(y, 22226, [0.0005686, 0.0326384, 0]);
  });

  it("highpass f=300: Q 0.707", () => {
    // highpass=f=300, unit impulse at 0
    expectNear(
      highpass(impulse(400, 0, 1), R, 300),
      0,
      [0.9413337, -0.1136909, -0.1064431, -0.0992877, -0.0922633, -0.0854035],
    );
    // the same at -ar 24000
    expectNear(
      highpass(impulse(400, 0, 1), 24000, 300),
      0,
      [0.9459693, -0.1049855, -0.0988596, -0.0928003],
    );
  });

  it("treble g=8: a 3 kHz shelf of slope 1", () => {
    // treble=g=8, unit impulse at 0
    expectNear(
      trebleShelf(impulse(400, 0, 1), R, 8),
      0,
      [1.9282141, -0.8308254, -0.2609351, 0.0373863, 0.0866011, 0.0452762],
    );
    // the same at -ar 24000
    expectNear(
      trebleShelf(impulse(400, 0, 1), 24000, 8),
      0,
      [1.9670727, -0.8040113, -0.3021202, -0.0050852],
    );
  });

  it("chorus: the tap sweeps 0 to 2 ms, and jumps to 52 ms where the sweep rounds to 0", () => {
    // chorus=0.5:0.9:50:0.4:0.25:2, impulse 0.5 at t -> dry 0.225 at t, tap 0.18 at t + back:
    // t=100 back 22, t=5000 back 30, t=22050 back 44, t=66150 back 1146
    for (const [t, back] of [
      [100, 22],
      [5000, 30],
      [22050, 44],
      [66150, 1146],
    ]) {
      const y = chorus(impulse(t + 1500, t, 0.5), R, SCRIPT_FX.chorus);
      expectNear(y, t, [0.225]);
      expectNear(y, t + back, [0.18]);
      expect(peak(y.subarray(t + 1, t + back))).toBe(0);
    }
  });

  it("tremolo f=60 d=0.15: gain 1 down to 0.85, a 368-sample table", () => {
    // tremolo=f=60:d=0.15 on a constant 0.5: 1.000000 at 0, 0.850001 at 184, 0.999997 at 367, 1.000000 at 368
    const y = tremolo(new Float32Array(2000).fill(0.5), R, 60, 0.15);
    expect(y[0] * 2).toBeCloseTo(1, 6);
    expect(y[184] * 2).toBeCloseTo(0.850001, 6);
    expect(y[367] * 2).toBeCloseTo(0.999997, 6);
    expect(y[368] * 2).toBeCloseTo(1, 6);
  });

  it("volume=9 + alimiter: ffmpeg's samples, without its 109-sample look-ahead delay", () => {
    // volume=9,alimiter=limit=0.95:level=disabled on 0.2 s of a 0.3 sine at 440 Hz, then 0.2 s at 0.02;
    // ffmpeg's sample n+109 at n = 200 1000 3000 4400 4500 5000 6000 8000
    const x = new Float32Array(8820);
    for (let n = 0; n < x.length; n++) {
      x[n] = (n < 4410 ? 0.3 : 0.02) * Math.sin((2 * Math.PI * 440 * n) / R);
    }
    const y = limiter(x, R, SCRIPT_FX.limiter);
    const want = {
      200: -0.054113,
      1000: -0.267153,
      3000: -0.717274,
      4400: -0.907661,
      4500: -0.071184,
      5000: -0.125747,
      6000: -0.178266,
      8000: -0.136644,
    };
    for (const [n, v] of Object.entries(want)) {
      expect(y[Number(n)]).toBeCloseTo(v, 5);
    }
    expect(peak(y)).toBeCloseTo(0.95, 6);
  });

  it("the limiter never passes 0.95, however loud", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
    const x = Float32Array.from({ length: 20000 }, (_, n) => rand() * (n % 3000 < 1500 ? 1 : 0.05));
    const y = limiter(x, R, SCRIPT_FX.limiter);
    expect(peak(y)).toBeLessThanOrEqual(0.95);
    expect(peak(y)).toBeGreaterThan(0.9);
  });

  it("resample: the script's asetrate=24000*0.92 on 22050 Hz, and the phone's 0.92 drop", () => {
    const s = Float32Array.from(
      { length: R },
      (_, n) => 0.5 * Math.sin((2 * Math.PI * 1000 * n) / R),
    );
    // asetrate=24000*0.92,aresample=22050: 22021 samples, 0.201126 at 5000
    const up = resample(s, (24000 * 0.92) / R);
    expect(Math.abs(up.length - 22021)).toBeLessThanOrEqual(1);
    expect(up[5000]).toBeCloseTo(0.201126, 4);
    // asetrate=22050*0.92,aresample=22050: 23968 samples, -0.334830 at 5000
    const down = resample(s, 0.92);
    expect(Math.abs(down.length - 23968)).toBeLessThanOrEqual(1);
    expect(down[5000]).toBeCloseTo(-0.33483, 4);
  });
});

describe("the whole chain (2026-12-01)", () => {
  it("adds 250 ms of silence in front and 0.15 s after, and stays under the limit", () => {
    const x = Float32Array.from(
      { length: R },
      (_, n) => 0.8 * Math.sin((2 * Math.PI * 220 * n) / R),
    );
    const y = jarvisChain(x, R, { tempo: 1.36 });
    expect(y.length).toBe(Math.round(0.25 * R) + R + Math.round(0.15 * R));
    expect(peak(y.subarray(0, Math.round(0.25 * R)))).toBe(0);
    expect(peak(y)).toBeLessThanOrEqual(0.95);
    expect(peak(y)).toBeGreaterThan(0.5);
  });

  it("a pitch step changes the voice's length first", () => {
    const x = new Float32Array(24000).fill(0.1);
    const y = jarvisChain(x, 24000, { pitch: 0.92 });
    expect(y.length).toBe(6000 + resample(x, 0.92).length + 3600);
  });
});

// The page's own voice: a stand-in Worker answers with a Piper-like WAV; a blob URL stands for the finished line.
type Played = { src: string; onended: (() => void) | null };
function stubPage() {
  const blobs: Blob[] = [];
  const played: Played[] = [];
  const posted: { id: number; text: string; voice: string; speed?: number }[] = [];
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    constructor(public url: string) {}
    postMessage(msg: { id: number; text: string; voice: string; speed?: number }) {
      posted.push(msg);
      const voice = Float32Array.from(
        { length: 11025 },
        (_, n) => 0.5 * Math.sin((2 * Math.PI * 800 * n) / R),
      );
      setTimeout(() => this.onmessage?.({ data: { id: msg.id, wav: encodeWav16(voice, R) } }), 0);
    }
  }
  class FakeAudio {
    volume = 1;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public src: string) {
      played.push(this);
    }
    play() {
      setTimeout(() => this.onended?.(), 0);
      return Promise.resolve();
    }
  }
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("the page voice made a network request");
    }),
  );
  const url = URL as unknown as Record<string, unknown>;
  const saved = { create: url.createObjectURL, revoke: url.revokeObjectURL };
  url.createObjectURL = (b: Blob) => {
    blobs.push(b);
    return `blob:line-${blobs.length}`;
  };
  url.revokeObjectURL = () => {};
  const restore = () => {
    url.createObjectURL = saved.create;
    url.revokeObjectURL = saved.revoke;
  };
  return { blobs, played, posted, restore };
}

describe("the web voice is made in the page (2026-12-01)", () => {
  let restore = () => {};
  afterEach(() => {
    restore();
    vi.unstubAllGlobals();
  });

  it("plays a line with no network request between the worker and the speaker", async () => {
    const page = stubPage();
    restore = page.restore;
    const fallback = vi.fn(async () => {});
    await speakInBrowser("The build is green.", fallback);
    expect(fallback).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(page.posted).toHaveLength(1);
    expect(page.posted[0]).toMatchObject({
      text: "The build is green.",
      voice: "en_GB-alan-medium",
      speed: 1.47,
    });
    expect(page.played.map((a) => a.src)).toEqual(["blob:line-1"]);
    const line = parseWav16(await page.blobs[0].arrayBuffer());
    expect(line?.rate).toBe(R);
    // 250 ms of silence, the half second of voice a hair shorter (the script's asetrate), 0.15 s after
    const voice = resample(new Float32Array(11025), (24000 * 0.92) / R).length;
    expect(line?.samples.length).toBe(Math.round(0.25 * R) + voice + Math.round(0.15 * R));
    // the 16-bit WAV rounds 0.95 to 31130/32768, as ffmpeg's 16-bit output does
    expect(peak(line!.samples)).toBeLessThanOrEqual(31130 / 32768);
    expect(peak(line!.samples)).toBeGreaterThan(0.3);
  });
});
