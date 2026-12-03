// FORK 2026-12-01 (need: the page makes the Jarvis voice by itself, so a busy Pi never delays a line, and the
// phone's own voice goes through the same effects): the `jarvis` script's ffmpeg chain (skills/jarvis-voice/
// bin/jarvis, the branch a --raw file takes) ported filter by filter, each one as the Pi's ffmpeg 7.1 really
// behaves. Measured impulse responses sit beside the tests in voice-chain.test.ts. Pure TypeScript on
// Float32Array: no DOM, no Web Audio, so it runs the same in a page, in vitest and in node.

export type Pcm = { samples: Float32Array; rate: number };

/** A delay tap: [milliseconds, gain]. */
export type Tap = readonly [ms: number, gain: number];

/** A RIFF/WAVE file with 16-bit PCM (the first channel of several), or null for anything else. */
export function parseWav16(buf: ArrayBuffer): Pcm | null {
  if (buf.byteLength < 12) {
    return null;
  }
  const v = new DataView(buf);
  const tag = (o: number) =>
    String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    return null;
  }
  let format = 0;
  let channels = 0;
  let rate = 0;
  let bits = 0;
  for (let o = 12; o + 8 <= buf.byteLength; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.byteLength) {
        return null;
      }
      format = v.getUint16(body, true);
      channels = v.getUint16(body + 2, true);
      rate = v.getUint32(body + 4, true);
      bits = v.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (format === 0xfffe && size >= 26 && body + 26 <= buf.byteLength) {
        format = v.getUint16(body + 24, true);
      }
    } else if (id === "data") {
      if (format !== 1 || bits !== 16 || channels < 1 || rate < 1) {
        return null;
      }
      // A streamed file may say 0 or more than it holds: read what is there.
      const left = buf.byteLength - body;
      const bytes = size === 0 || size > left ? left : size;
      const frames = Math.floor(bytes / (2 * channels));
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        samples[i] = v.getInt16(body + i * 2 * channels, true) / 32768;
      }
      return { samples, rate };
    }
    o = body + size + (size & 1);
  }
  return null;
}

/** A mono 16-bit PCM WAV, clipped at full scale. */
export function encodeWav16(samples: Float32Array, rate: number): ArrayBuffer {
  const data = samples.length * 2;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const put = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      v.setUint8(o + i, s.charCodeAt(i));
    }
  };
  put(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.round(samples[i] * 32768);
    v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, s)), true);
  }
  return buf;
}

/** C's rint(): to the nearest whole number, halves to even. */
function rint(x: number): number {
  const r = Math.round(x);
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/**
 * ffmpeg's aecho: y = outGain * (inGain * x[n] + sum of gain * x[n - d]). No feedback; d is whole samples,
 * cut toward zero as ffmpeg does (4 ms at 22050 Hz = 88). Same length as `x`.
 */
export function echoTaps(
  x: Float32Array,
  rate: number,
  inGain: number,
  outGain: number,
  taps: readonly Tap[],
): Float32Array {
  const d = taps.map(([ms]) => Math.trunc((ms * rate) / 1000));
  const y = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    let s = inGain * x[n];
    for (let j = 0; j < d.length; j++) {
      if (n >= d[j]) {
        s += taps[j][1] * x[n - d[j]];
      }
    }
    y[n] = outGain * s;
  }
  return y;
}

export type FlangerOptions = {
  delayMs: number;
  depthMs: number;
  /** ffmpeg's regen and width are percent; fractions here (regen=80 -> 0.8, width=71 -> 0.71). */
  regen: number;
  width: number;
  speedHz: number;
};

/**
 * ffmpeg's flanger (SoX's): dry gain 1/(1+width), wet width/(1+width)*(1-|regen|), and the delay line is
 * fed x + regen * (last wet read). Sine sweep from delayMs to delayMs+depthMs, starting at its minimum,
 * read with linear interpolation. With width=71, regen=80 the wet is 0.083 against a dry of 0.585.
 */
export function flanger(x: Float32Array, rate: number, o: FlangerOptions): Float32Array {
  const inGain = 1 / (1 + o.width);
  const wetGain = (o.width / (1 + o.width)) * (1 - Math.abs(o.regen));
  const size = Math.trunc(((o.delayMs + o.depthMs) / 1000) * rate + 2.5);
  const lfoLen = Math.trunc(rate / o.speedHz);
  const lo = rint((o.delayMs / 1000) * rate);
  const hi = size - 2;
  const phase0 = Math.trunc(0.75 * lfoLen + 0.5); // 3*pi/2: the sweep starts at the shortest delay
  const line = new Float64Array(size);
  const y = new Float32Array(x.length);
  let pos = 0;
  let last = 0;
  for (let n = 0; n < x.length; n++) {
    pos = (pos + size - 1) % size;
    const point = ((n % lfoLen) + phase0) % lfoLen;
    const delay = Math.fround(
      ((Math.sin((point / lfoLen) * 2 * Math.PI) + 1) / 2) * (hi - lo) + lo,
    );
    const whole = Math.trunc(delay);
    line[pos] = x[n] + last * o.regen;
    const a = line[(pos + whole) % size];
    const b = line[(pos + whole + 1) % size];
    last = a + (b - a) * (delay - whole);
    y[n] = x[n] * inGain + last * wetGain;
  }
  return y;
}

/** A biquad given as b0 b1 b2 a0 a1 a2, run in direct form I in double precision (ffmpeg's default). */
function biquad(x: Float32Array, c: readonly number[]): Float32Array {
  const [b0, b1, b2, a1, a2] = [c[0] / c[3], c[1] / c[3], c[2] / c[3], c[4] / c[3], c[5] / c[3]];
  const y = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let n = 0; n < x.length; n++) {
    const x0 = x[n];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    y[n] = y0;
  }
  return y;
}

/** ffmpeg's highpass (two poles, Q 0.707 by default): the cookbook high-pass at this rate. */
// oxlint-disable-next-line oxc/approx-constant -- ffmpeg's default width is the literal 0.707, not 1/sqrt(2)
export function highpass(x: Float32Array, rate: number, hz: number, q = 0.707): Float32Array {
  const w = (2 * Math.PI * hz) / rate;
  const c = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  return biquad(x, [(1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha]);
}

/**
 * ffmpeg's treble: the cookbook high shelf at 3 kHz with slope 1, which is also Web Audio's highshelf.
 * Measured on the Pi: its first sample at 22050 Hz, +8 dB, is 1.92821 (Q 0.5 would give 1.88162).
 */
export function trebleShelf(
  x: Float32Array,
  rate: number,
  gainDb: number,
  hz = 3000,
): Float32Array {
  const A = 10 ** (gainDb / 40);
  const w = (2 * Math.PI * hz) / rate;
  const c = Math.cos(w);
  const sa = 2 * Math.sqrt(A) * (Math.sin(w) / 2) * Math.SQRT2;
  return biquad(x, [
    A * (A + 1 + (A - 1) * c + sa),
    -2 * A * (A - 1 + (A + 1) * c),
    A * (A + 1 + (A - 1) * c - sa),
    A + 1 - (A - 1) * c + sa,
    2 * (A - 1 - (A + 1) * c),
    A + 1 - (A - 1) * c - sa,
  ]);
}

export type ChorusOptions = {
  inGain: number;
  outGain: number;
  delayMs: number;
  decay: number;
  speedHz: number;
  depthMs: number;
};

/**
 * ffmpeg's chorus (SoX's, sine): y = outGain * (inGain * x[n] + decay * x[n - L]), where L follows a sine
 * between 0 and depthMs in whole samples, starting halfway up. The delay option only sizes the buffer: the
 * tap sits 0 to 2 ms back, not 50 ms. One quirk is kept: the line is read before the new sample is written,
 * so where the sine rounds to 0 (about 7 % of each cycle) the tap reads the whole buffer, delay + depth back
 * (measured: 1146 samples at 22050 Hz, three quarters into the cycle).
 */
export function chorus(x: Float32Array, rate: number, o: ChorusOptions): Float32Array {
  const size = Math.trunc(((o.delayMs + o.depthMs) * rate) / 1000);
  const depth = Math.trunc((o.depthMs * rate) / 1000);
  const len = Math.trunc(rate / o.speedHz);
  const line = new Float32Array(size);
  const y = new Float32Array(x.length);
  let at = 0;
  for (let n = 0; n < x.length; n++) {
    const phase = n % len;
    const back = Math.trunc(((Math.sin((phase / len) * 2 * Math.PI) + 1) / 2) * depth + 0.5);
    const tap = line[(size + at - back) % size];
    line[at] = x[n];
    y[n] = o.outGain * (x[n] * o.inGain + tap * o.decay);
    at = (at + 1) % size;
  }
  return y;
}

/**
 * ffmpeg's tremolo: gain 1 - depth/2 + depth/2 * cos, from a table of round(rate/hz + 0.5) samples
 * (368 at 60 Hz and 22050 Hz, so it really runs at 59.92 Hz). Starts at full gain.
 */
export function tremolo(x: Float32Array, rate: number, hz: number, depth: number): Float32Array {
  const size = rint(rate / hz + 0.5);
  const offset = 1 - depth / 2;
  const table = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    const env = Math.sin(2 * Math.PI * (((hz * i) / rate + 0.25) % 1));
    table[i] = env * (1 - Math.abs(offset)) + offset;
  }
  const y = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    y[n] = x[n] * table[n % size];
  }
  return y;
}

export type LimiterOptions = { gain: number; limit: number; attackMs: number; releaseMs: number };

/**
 * ffmpeg's `volume` then `alimiter` (level=disabled, no auto release): a look-ahead of attackMs ramps the
 * gain down so the coming peak lands exactly on the limit, then a linear release over releaseMs; every
 * sample is clipped to the limit. ffmpeg's output is late by the look-ahead; this one is not (same length,
 * aligned with `x`).
 */
export function limiter(x: Float32Array, rate: number, o: LimiterOptions): Float32Array {
  const size = Math.trunc((rate * o.attackMs) / 1000);
  const late = size - 1;
  const release = o.releaseMs / 1000;
  const limit = o.limit;
  const buffer = new Float64Array(size);
  const nextpos = new Int32Array(size).fill(-1);
  const nextdelta = new Float64Array(size);
  const y = new Float32Array(x.length);
  let pos = 0;
  let att = 1;
  let delta = 0;
  let nextiter = 0;
  let nextlen = 0;
  for (let n = 0; n < x.length + late; n++) {
    const sample = n < x.length ? x[n] * o.gain : 0;
    buffer[pos] = sample;
    const peak = Math.abs(sample);
    if (peak > limit) {
      const patt = Math.min(limit / peak, 1);
      const rdelta = (1 - patt) / (rate * release);
      const d = (limit / peak - att) / size;
      if (d < delta) {
        delta = d;
        nextpos[0] = pos;
        nextpos[1 % size] = -1;
        nextdelta[0] = rdelta;
        nextlen = 1;
        nextiter = 0;
      } else {
        let found = false;
        let i = nextiter;
        for (; i < nextiter + nextlen; i++) {
          const j = i % size;
          const ppeak = Math.abs(buffer[nextpos[j]]);
          const pdelta = (limit / peak - limit / ppeak) / ((size - nextpos[j] + pos) % size);
          if (pdelta < nextdelta[j]) {
            nextdelta[j] = pdelta;
            found = true;
            break;
          }
        }
        if (found) {
          nextlen = i - nextiter + 1;
          nextpos[(nextiter + nextlen) % size] = pos;
          nextdelta[(nextiter + nextlen) % size] = rdelta;
          nextpos[(nextiter + nextlen + 1) % size] = -1;
          nextlen++;
        }
      }
    }
    const out = (pos + 1) % size;
    const held = buffer[out];
    att += delta;
    const v = held * att;
    if (out === nextpos[nextiter]) {
      delta = nextdelta[nextiter];
      att = limit / Math.abs(held);
      nextlen -= 1;
      nextpos[nextiter] = -1;
      nextiter = (nextiter + 1) % size;
    }
    if (att > 1) {
      att = 1;
      delta = 0;
      nextiter = 0;
      nextlen = 0;
      nextpos[0] = -1;
    }
    if (att <= 0) {
      att = 1e-13;
      delta = (1 - att) / (rate * release);
    }
    if (att !== 1 && 1 - att < 1e-13) {
      att = 1;
    }
    if (delta !== 0 && Math.abs(delta) < 1e-14) {
      delta = 0;
    }
    if (n >= late) {
      y[n - late] = Math.max(-limit, Math.min(limit, v));
    }
    pos = (pos + 1) % size;
  }
  return y;
}

/** Kaiser window's Bessel function I0, by its series. */
function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 50 && term > 1e-12 * sum; k++) {
    term *= q / (k * k);
    sum += term;
  }
  return sum;
}

const RESAMPLE_PHASES = 512;

/**
 * Reads `x` at `step` input samples per output sample with a Kaiser-windowed sinc (beta 9, cutoff 0.97, the
 * defaults of ffmpeg's aresample): step > 1 raises pitch and shortens, step < 1 lowers pitch and lengthens.
 * `asetrate=R*f,aresample=R` is step f. The filter is a bank of 512 phases, each row summing to 1.
 */
export function resample(x: Float32Array, step: number): Float32Array {
  const fc = 0.97 * Math.min(1, 1 / step);
  const half = Math.ceil(16 / fc);
  const taps = 2 * half;
  const bank = new Float64Array(RESAMPLE_PHASES * taps);
  const i0beta = besselI0(9);
  for (let p = 0; p < RESAMPLE_PHASES; p++) {
    // row p: the output sits p/PHASES of a sample after input sample `half - 1` of the row
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const u = i - (half - 1) - p / RESAMPLE_PHASES;
      const sinc = u === 0 ? 1 : Math.sin(Math.PI * fc * u) / (Math.PI * fc * u);
      const w = u / half;
      const h = Math.abs(w) >= 1 ? 0 : (sinc * besselI0(9 * Math.sqrt(1 - w * w))) / i0beta;
      bank[p * taps + i] = h;
      sum += h;
    }
    for (let i = 0; i < taps; i++) {
      bank[p * taps + i] /= sum;
    }
  }
  const n = x.length ? Math.floor((x.length - 1) / step) + 1 : 0;
  const y = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const t = k * step;
    const whole = Math.floor(t);
    let p = Math.round((t - whole) * RESAMPLE_PHASES);
    let first = whole - (half - 1);
    if (p === RESAMPLE_PHASES) {
      p = 0;
      first++;
    }
    const row = p * taps;
    let s = 0;
    if (first >= 0 && first + taps <= x.length) {
      for (let i = 0; i < taps; i++) {
        s += x[first + i] * bank[row + i];
      }
    } else {
      for (let i = 0; i < taps; i++) {
        const at = first + i;
        if (at >= 0 && at < x.length) {
          s += x[at] * bank[row + i];
        }
      }
    }
    y[k] = s;
  }
  return y;
}

/**
 * The script's chain, its numbers as written in the filter string (KOKORO=1 branch):
 * asetrate=24000*0.92, aresample=22050, aecho=0.6:0.6:4|9:0.35|0.25,
 * flanger=delay=0:depth=4:regen=80:width=71:speed=0.5, aecho=0.8:0.88:10:0.25, highpass=f=300, treble=g=8,
 * chorus=0.5:0.9:50:0.4:0.25:2, tremolo=f=60:d=0.15, atempo=1.36, volume=9,
 * alimiter=limit=0.95:level=disabled, apad=pad_dur=0.5, adelay=250:all=1
 */
export const SCRIPT_FX = {
  asetrate: 24000 * 0.92,
  comb: {
    inGain: 0.6,
    outGain: 0.6,
    taps: [
      [4, 0.35],
      [9, 0.25],
    ] as const,
  },
  flanger: { delayMs: 0, depthMs: 4, regen: 0.8, width: 0.71, speedHz: 0.5 },
  echo: { inGain: 0.8, outGain: 0.88, taps: [[10, 0.25]] as const },
  highpassHz: 300,
  trebleDb: 8,
  chorus: { inGain: 0.5, outGain: 0.9, delayMs: 50, decay: 0.4, speedHz: 0.25, depthMs: 2 },
  tremolo: { hz: 60, depth: 0.15 },
  atempo: 1.36,
  limiter: { gain: 9, limit: 0.95, attackMs: 5, releaseMs: 50 },
  leadMs: 250,
} as const;

export type ChainOptions = {
  /** Read the voice at this step first (resample): 0.92 = 8 % lower and slower; 1 or absent = no change. */
  pitch?: number;
  /**
   * The voice was already made this many times faster than the script's input: the slow sweeps (flanger,
   * chorus, tremolo) run this many times faster, so the line equals "effects, then atempo". The short
   * taps keep their milliseconds: a time stretch keeps the short-time spectrum, and with it their colour.
   */
  tempo?: number;
  /** Silence in front (the script's adelay): a sleeping output eats the first syllable without it. */
  leadMs?: number;
  /** Silence after, long enough for the last tap to ring out. */
  tailS?: number;
};

/** The whole chain in the script's order, without atempo; 250 ms of silence in front, 0.15 s after. */
export function jarvisChain(
  samples: Float32Array,
  rate: number,
  opts: ChainOptions = {},
): Float32Array {
  const F = SCRIPT_FX;
  const tempo = opts.tempo ?? 1;
  const voice = opts.pitch && opts.pitch !== 1 ? resample(samples, opts.pitch) : samples;
  let x = new Float32Array(voice.length + Math.round((opts.tailS ?? 0.15) * rate));
  x.set(voice);
  x = echoTaps(x, rate, F.comb.inGain, F.comb.outGain, F.comb.taps);
  x = flanger(x, rate, { ...F.flanger, speedHz: F.flanger.speedHz * tempo });
  x = echoTaps(x, rate, F.echo.inGain, F.echo.outGain, F.echo.taps);
  x = highpass(x, rate, F.highpassHz);
  x = trebleShelf(x, rate, F.trebleDb);
  x = chorus(x, rate, { ...F.chorus, speedHz: F.chorus.speedHz * tempo });
  x = tremolo(x, rate, F.tremolo.hz * tempo, F.tremolo.depth);
  x = limiter(x, rate, F.limiter);
  const lead = Math.round(((opts.leadMs ?? F.leadMs) / 1000) * rate);
  const out = new Float32Array(lead + x.length);
  out.set(x, lead);
  return out;
}
