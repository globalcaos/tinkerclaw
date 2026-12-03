// FORK 2026-11-22: volume of the spoken Jarvis line, set per device from the Config tab.
// Stored in this browser's localStorage, so the laptop and the phone keep their own level.
// 100 % is the loudness the voice had before this setting existed.

export const VOICE_VOLUME_KEY = "tinker-voice-volume";

type Listener = (volume: number) => void;
const listeners = new Set<Listener>();

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) {
    return 100;
  }
  return Math.min(100, Math.max(0, Math.round(n)));
}

/** The stored level in percent (0-100); 100 when nothing is stored. */
export function getVoiceVolumePercent(): number {
  try {
    const raw = localStorage.getItem(VOICE_VOLUME_KEY);
    return raw === null ? 100 : clampPercent(Number(raw));
  } catch {
    return 100;
  }
}

/** The stored level as a gain (0-1). */
export function getVoiceVolume(): number {
  return getVoiceVolumePercent() / 100;
}

/** Store a new level and apply it to every line playing now. */
export function setVoiceVolumePercent(percent: number): number {
  const p = clampPercent(percent);
  try {
    localStorage.setItem(VOICE_VOLUME_KEY, String(p));
  } catch (err) {
    console.error("[voice-volume] could not store the level", err);
  }
  for (const l of listeners) {
    l(p / 100);
  }
  return p;
}

/** Follow level changes (a line that is playing calls this). Returns the unsubscribe. */
export function onVoiceVolume(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * A copy of a 16-bit PCM WAV with its samples scaled by `volume`. Used where the browser cannot set
 * the volume itself (the local helper plays the file in its own process). Any other format, or a
 * file it cannot read, comes back unchanged.
 */
export function scaleWav16(wav: ArrayBuffer, volume: number): ArrayBuffer {
  if (volume >= 1) {
    return wav;
  }
  const v = new DataView(wav);
  const tag = (o: number) =>
    String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    return wav;
  }
  let bits = 0;
  let format = 0;
  for (let o = 12; o + 8 <= wav.byteLength; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === "fmt " && body + 16 <= wav.byteLength) {
      format = v.getUint16(body, true);
      bits = v.getUint16(body + 14, true);
    } else if (id === "data") {
      if (format !== 1 || bits !== 16) {
        return wav;
      }
      const out = wav.slice(0);
      const w = new DataView(out);
      const end = Math.min(body + size, wav.byteLength);
      const g = Math.max(0, volume);
      for (let i = body; i + 2 <= end; i += 2) {
        w.setInt16(i, Math.round(v.getInt16(i, true) * g), true);
      }
      return out;
    }
    o = body + size + (size & 1);
  }
  return wav;
}
