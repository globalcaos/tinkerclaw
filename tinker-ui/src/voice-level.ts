// How loud Jarvis's voice is right now, 0..1, for the figure's lips and hands (2026-12-22). The voice code says when a
// line starts and stops and, when it has the sound, its loudness curve; the figure only reads `voiceLevel()` each frame.
// No audio is rerouted: the curve is worked out from a second decode of the same sound (or the buffer already decoded).
// When there is no sound to measure (the phone's own speech, the browser's speechSynthesis) a syllable rhythm stands in.

type Source = {
  /** Seconds into the line now. */
  time: () => number;
  /** Loudness per step, 0..1, or null while it is being worked out (the rhythm stands in). */
  env: Float32Array | null;
  stepS: number;
};

let source: Source | null = null;

/** The window of one loudness step, in seconds. */
export const LEVEL_STEP_S = 0.03;

/** Loudness per step from mono samples, scaled so the line's loud parts reach about 1. Pure, for tests. */
export function envelopeOf(
  samples: Float32Array,
  rate: number,
  stepS = LEVEL_STEP_S,
): Float32Array {
  const n = Math.max(1, Math.round(rate * stepS));
  const out = new Float32Array(Math.ceil(samples.length / n));
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    const end = Math.min(samples.length, (i + 1) * n);
    for (let j = i * n; j < end; j++) s += samples[j] * samples[j];
    out[i] = Math.sqrt(s / Math.max(1, end - i * n));
  }
  const sorted = Float32Array.from(out).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)] || 1;
  for (let i = 0; i < out.length; i++) out[i] = Math.min(1, out[i] / loud);
  return out;
}

/** A line starts. `time` reads how far into it the sound is. Returns a handle for `voiceStopped`. */
export function voiceStarted(time: () => number, env: Float32Array | null = null): object {
  source = { time, env, stepS: LEVEL_STEP_S };
  return source;
}

/** The loudness curve arrived after the line started (the second decode is slower than playback). */
export function voiceEnvelope(handle: object, env: Float32Array): void {
  if (source === handle) source.env = env;
}

export function voiceStopped(handle: object): void {
  if (source === handle) source = null;
}

/** 0..1 while a line plays (0 in its pauses), null when Jarvis is silent. */
export function voiceLevel(): number | null {
  if (!source) return null;
  const t = source.time();
  if (t < 0) return 0;
  if (source.env) {
    const i = Math.floor(t / source.stepS);
    return i < source.env.length ? source.env[i] : 0;
  }
  // No sound to measure: about four syllables a second, with a softer beat inside.
  return Math.abs(Math.sin(t * Math.PI * 4.2)) * (0.65 + 0.35 * Math.sin(t * 11));
}

/** Work out the curve of a sound file the page is playing (same URL, from the browser cache). */
export async function envelopeOfUrl(url: string): Promise<Float32Array | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const bytes = await r.arrayBuffer();
    const ctx = new OfflineAudioContext(1, 1, 22050);
    const buf = await ctx.decodeAudioData(bytes);
    return envelopeOf(buf.getChannelData(0), buf.sampleRate);
  } catch (err) {
    console.error("[voice-level] could not measure the line", err);
    return null;
  }
}
