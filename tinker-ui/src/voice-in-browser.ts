import fx from "../../apps/android/app/src/thirdParty/assets/pack/voice-fx.json";
import { encodeWav16, jarvisChain, parseWav16, SCRIPT_FX } from "./voice-chain.js";
import { exaggerateIntonation, singingFork } from "./voice-intonation.js";
import {
  type BrowserVoiceSetting,
  lineLang,
  pickVoice,
  plainForSpeech,
  type VoiceInfo,
  voiceKey,
} from "./voice-pick.js";
import { speakLine, type SpeechLine, speechOf, voicesReady } from "./voice-speech.js";
import { getVoiceVolume, onVoiceVolume } from "./voice-volume.js";
// FORK 2026-10-15: play the Jarvis voice in the browser when the agent runs on another machine. The
// `jarvis` script plays on the GATEWAY's speaker and also drops each line in a folder the Tinker
// plugin serves (/tinker/api/jarvis-voice/). A page opened from another machine polls for the
// lines and plays them here. A page on the gateway's own machine does nothing: its speaker already
// spoke. Since 2026-11-21 a line waits for its own chat tab to be on screen (startVoicePolling below).

export type VoiceFetch = (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

// 2026-10-22: inside the Jarvis phone app, Jarvis's lines are
// spoken by the phone's own Google voice GBD (male British, online first) instead of the Pi's wav.
type NativeVoice = { name: string; network: boolean };
type JarvisNativeTts = {
  speak?: (id: string, text: string, rate: string, lang: string) => void;
  voices?: () => void;
  synth?: (id: string, text: string, rate: string, lang: string) => void;
  stopSpeaking?: () => void;
};

// FORK 2026-12-01 (the architect: a stop button that cuts the voice at once, and a pause): whatever is
// speaking now registers how to silence itself here; stopVoiceNow() ends it and its promise resolves.
let current: { stop: () => void } | null = null;
let stopEpoch = 0;
/** Raised by every stop: a voice still being made or fetched when it changes is never played. */
export function voiceEpoch(): number {
  return stopEpoch;
}
/** Silence the line or paragraph being spoken now, whatever plays it. */
export function stopVoiceNow(): void {
  stopEpoch++;
  if (paused && audioCtx?.state === "suspended") void audioCtx.resume();
  paused = false;
  const c = current;
  current = null;
  c?.stop();
}
function holdStop(stop: () => void): { stop: () => void } {
  const h = { stop };
  current = h;
  return h;
}
function dropStop(h: { stop: () => void }): void {
  if (current === h) current = null;
}
let gbdName: string | null | undefined;
function nativeTts(): JarvisNativeTts | null {
  const n = (window as Window & { JarvisNative?: JarvisNativeTts }).JarvisNative;
  return n?.speak && n.voices ? n : null;
}
if (typeof window !== "undefined") {
  window.addEventListener("jarvis-native", (ev) => {
    const d = (ev as CustomEvent<{ ev?: string; list?: NativeVoice[] }>).detail;
    if (d?.ev !== "voices" || !Array.isArray(d.list)) return;
    const gbd = d.list
      .filter((v) => /-x-gbd-/.test(v.name))
      .sort((a, b) => Number(b.network) - Number(a.network))[0];
    gbdName = gbd?.name ?? null;
  });
}
// 2026-10-22: speak 30% faster with the old metallic voice. The app renders GBD to a wav and this chain copies the Pi's (jarvis-voice/bin/jarvis):
// pitch x0.92, 4/9 ms comb, flanger, 10 ms echo, high-pass 300 Hz, treble +8 dB, chorus, 60 Hz tremolo.
// 2026-10-23 (plan "phone app self-update", step 4): the numbers live in voice-fx.json, which the app
// reads from its content pack for the closed-app voice (JarvisVoiceFx.kt). Tune there, not here.
const INTONATION = fx.intonation.k; // pitch contour widened around the line's mean (widened further on review)
const SPEED = fx.speech.speed; // 30% faster
const PHONE_RATE = SPEED / fx.speech.playbackRate; // ... after the pitch drop slows it down
const pending = new Map<string, (b64: string | null) => void>();
if (typeof window !== "undefined") {
  window.addEventListener("jarvis-native", (ev) => {
    const d = (ev as CustomEvent<{ ev?: string; id?: string; b64?: string }>).detail;
    if (d?.ev !== "tts-audio" || !d.id) return;
    pending.get(d.id)?.(d.b64 ?? null);
    pending.delete(d.id);
  });
}
let audioCtx: AudioContext | null = null;
const LEAD_IN_S = 0.25;

function delayTap(ctx: AudioContext, input: AudioNode, out: AudioNode, ms: number, gain: number) {
  const d = ctx.createDelay(0.1);
  d.delayTime.value = ms / 1000;
  const g = ctx.createGain();
  g.gain.value = gain;
  input.connect(d).connect(g).connect(out);
}

function lfo(ctx: AudioContext, hz: number, depth: number, target: AudioParam) {
  const o = ctx.createOscillator();
  o.frequency.value = hz;
  const g = ctx.createGain();
  g.gain.value = depth;
  o.connect(g).connect(target);
  o.start();
  return o;
}

// 13:37/13:48: tuning forks that resonate with the voice, one fork active at a time, with a
// metallic sound -> singingFork() in voice-intonation.ts.
const RESONANCE = fx.fork.level; // the fork's loudness relative to the voice (0 = off)
const CHAIN = fx.chain;

async function playMetallic(b64: string): Promise<void> {
  audioCtx ??= new AudioContext();
  const ctx = audioCtx;
  const epoch = stopEpoch;
  // 2026-12-01 (a chat froze with its line highlighted): a context the browser will not wake without a tap
  // never settles resume(), and no stop could reach it. Three seconds, then the line is given up.
  if (ctx.state === "suspended") {
    if ((await within(ctx.resume(), 3000)) === LATE) {
      console.error("[voice-in-browser] the audio output did not wake within 3 s; line skipped");
      return;
    }
  }
  if (epoch !== stopEpoch) return; // stopped while the output woke
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const raw = await ctx.decodeAudioData(bytes.buffer);
  // 13:17 the architect: highs higher, lows lower, linearly (voice-intonation.ts)
  const buf = ctx.createBuffer(1, raw.length, raw.sampleRate);
  const sung = exaggerateIntonation(raw.getChannelData(0), raw.sampleRate, INTONATION);
  const fork = singingFork(sung, raw.sampleRate, RESONANCE);
  const mixed = new Float32Array(sung.length);
  for (let i = 0; i < mixed.length; i++) mixed[i] = sung[i] + fork[i];
  buf.copyToChannel(mixed, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.playbackRate.value = fx.speech.playbackRate;
  // comb: [ms, gain] taps. 15:39, for clearer articulation: less rasp (dry 0.8,
  // 4 ms tap 0.4 -> 0.2, 9 ms tap off)
  const comb = ctx.createGain();
  for (const [ms, gain] of CHAIN.comb) delayTap(ctx, src, comb, ms, gain);
  // flanger: 0-4 ms sweep at 0.5 Hz with feedback
  const flang = ctx.createGain();
  comb.connect(flang);
  const fl = CHAIN.flanger;
  const fd = ctx.createDelay(0.02);
  fd.delayTime.value = fl.delayMs / 1000;
  const fb = ctx.createGain();
  fb.gain.value = fl.feedback; // 15:39 0.45 -> 0.25; 13:09 less reverberation (was 0.6)
  const fwet = ctx.createGain();
  fwet.gain.value = fl.wet; // 15:39 (was 0.5)
  comb.connect(fd);
  fd.connect(fb).connect(fd);
  fd.connect(fwet).connect(flang);
  const lfos = [lfo(ctx, fl.rateHz, fl.depthMs / 1000, fd.delayTime)];
  // echo taps; 13:11 reverb cut further (the 10 ms tap is off)
  const echo = ctx.createGain();
  for (const [ms, gain] of CHAIN.echo) delayTap(ctx, flang, echo, ms, gain);
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = CHAIN.highpass.hz;
  hp.Q.value = CHAIN.highpass.q;
  const treble = ctx.createBiquadFilter();
  treble.type = "highshelf";
  treble.frequency.value = CHAIN.treble.hz;
  treble.gain.value = CHAIN.treble.gainDb; // 15:39 (was 10)
  echo.connect(hp).connect(treble);
  // chorus: a swept delay over the dry signal (its wet is off: a 50 ms one read as a room echo)
  const ch = CHAIN.chorus;
  const chorus = ctx.createGain();
  delayTap(ctx, treble, chorus, 0, ch.dry);
  const cd = ctx.createDelay(0.1);
  cd.delayTime.value = ch.delayMs / 1000;
  const cw = ctx.createGain();
  cw.gain.value = ch.wet;
  treble.connect(cd).connect(cw).connect(chorus);
  lfos.push(lfo(ctx, ch.rateHz, ch.depthMs / 1000, cd.delayTime));
  // tremolo; 15:39 halved (was 0.89 / 0.11)
  const trem = ctx.createGain();
  trem.gain.value = CHAIN.tremolo.base;
  lfos.push(lfo(ctx, CHAIN.tremolo.rateHz, CHAIN.tremolo.depth, trem.gain));
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = CHAIN.limiter.thresholdDb;
  limiter.ratio.value = CHAIN.limiter.ratio;
  limiter.knee.value = CHAIN.limiter.kneeDb;
  limiter.attack.value = CHAIN.limiter.attackS;
  limiter.release.value = CHAIN.limiter.releaseS;
  const out = ctx.createGain();
  out.gain.value = CHAIN.gain;
  // 2026-11-22: the device's volume setting, after the limiter so it scales the finished voice.
  const level = ctx.createGain();
  level.gain.value = getVoiceVolume();
  const unfollow = onVoiceVolume((v) => (level.gain.value = v));
  chorus.connect(trem).connect(out).connect(limiter).connect(level).connect(ctx.destination);
  await new Promise<void>((resolve) => {
    const h = holdStop(() => {
      try {
        src.stop();
      } catch {
        src.onended?.(new Event("ended"));
      }
    });
    src.onended = () => {
      dropStop(h);
      unfollow();
      lfos.forEach((o) => o.stop());
      resolve();
    };
    // 2026-11-28 (the first syllable was lost): a waking output eats the first
    // ~100-300 ms, so the voice starts a quarter second after the context runs.
    src.start(ctx.currentTime + LEAD_IN_S);
  });
}

// Native speak() has no end callback: about 15 characters a second, plus a margin.
function speechMs(text: string): number {
  return 1500 + (text.length / 15) * 1000;
}

// FORK 2026-12-01 (the architect: ← and → make the voice slower or faster). This device's speed for the browser voice, kept
// in localStorage; the line playing now follows a change at once. The pitch stays (preservesPitch).
const RATE_KEY = "tinker.voiceRate";
export const VOICE_RATE_MIN = 0.5;
export const VOICE_RATE_MAX = 2;
let voiceRate = 1;
try {
  const r = Number.parseFloat(globalThis.localStorage?.getItem(RATE_KEY) ?? "");
  if (Number.isFinite(r)) voiceRate = Math.min(VOICE_RATE_MAX, Math.max(VOICE_RATE_MIN, r));
} catch {
  /* storage blocked: normal speed */
}
let playing: HTMLAudioElement | null = null;
let playingFollows = false; // the line playing now follows the speed (a selection read aloud)
let paused = false;
export function getVoiceRate(): number {
  return voiceRate;
}
/** Set the speed (clamped, rounded to 0.1), save it, and apply it to the line playing now. Returns the new speed. */
export function setVoiceRate(r: number): number {
  voiceRate = Math.round(Math.min(VOICE_RATE_MAX, Math.max(VOICE_RATE_MIN, r)) * 10) / 10;
  try {
    localStorage.setItem(RATE_KEY, String(voiceRate));
  } catch {
    /* storage blocked: this page only */
  }
  if (playing && playingFollows) playing.playbackRate = voiceRate;
  if (speechFollows) speech?.refresh();
  return voiceRate;
}

/** FORK 2026-12-01 (the architect: space pauses, and play goes on where it stopped). True while a line is held. */
export function voicePaused(): boolean {
  return paused;
}
/** Hold the line playing now in place. False when nothing can be held (the voice is still being made). */
export function pauseVoiceNow(): boolean {
  if (speech && !paused) {
    speech.pause();
    paused = true;
    return true;
  }
  if (playing && !playing.paused) {
    playing.pause();
    paused = true;
    return true;
  }
  if (current && audioCtx?.state === "running") {
    void audioCtx.suspend(); // the phone's own voice: the whole output waits
    paused = true;
    return true;
  }
  return false;
}
/** Go on with a held line, `backSec` earlier so the last word or two is heard again. False when none is held. */
export function resumeVoiceNow(backSec = 0.7): boolean {
  if (!paused) return false;
  paused = false;
  if (speech) {
    speech.resume();
    return true;
  }
  if (playing) {
    playing.currentTime = Math.max(0, playing.currentTime - backSec);
    void playing.play().catch((err) => console.error("[voice-in-browser] resume failed", err));
    return true;
  }
  if (audioCtx?.state === "suspended") {
    void audioCtx.resume();
    return true;
  }
  return false;
}

/**
 * Plays a wav and resolves when it has finished (or failed), so the next line waits for it. `followRate`: a
 * selection read aloud plays at his speed; a purple line plays at normal speed (the architect, 2026-12-01).
 */
export function playAudioToEnd(url: string, followRate = false): Promise<void> {
  return new Promise<void>((resolve) => {
    const a = new Audio(url);
    a.preservesPitch = true;
    a.playbackRate = followRate ? voiceRate : 1;
    playing = a;
    playingFollows = followRate;
    paused = false;
    a.volume = getVoiceVolume();
    const unfollow = onVoiceVolume((v) => (a.volume = v));
    const h = holdStop(() => {
      a.pause();
      done();
    });
    const done = () => {
      dropStop(h);
      unfollow();
      if (playing === a) playing = null;
      resolve();
    };
    a.onended = done;
    a.onerror = done;
    a.play().catch(done);
  });
}

// FORK 2026-12-03 (need: a hosted agent has no speaker and no voice script; its reader's browser speaks, in a natural
// voice with no effects). Set when the install's plugin config says `voice.engine: "browser"`; everything this page says
// then goes through the Web Speech API (voice-speech.ts) and nothing is asked of the gateway. Null = as before.
let browserVoice: BrowserVoiceSetting | null = null;
let speech: SpeechLine | null = null;
let speechFollows = false; // the line on the air follows the speed (a selection read aloud)
export function useBrowserVoice(setting: BrowserVoiceSetting | null): void {
  browserVoice = setting;
}

const CHOSEN_KEY = "tinker.browserVoice";
/** The voices the reader chose on this browser: language -> voiceKey. */
export function chosenVoices(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(CHOSEN_KEY) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
/** Choose the voice for a language; null = the best one, found by the page. */
export function chooseVoice(lang: string, voice: VoiceInfo | null): void {
  const all = chosenVoices();
  if (voice) all[lang] = voiceKey(voice);
  else delete all[lang];
  try {
    localStorage.setItem(CHOSEN_KEY, JSON.stringify(all));
  } catch (err) {
    console.error("[voice-in-browser] the chosen voice could not be kept", err);
  }
}

/**
 * Say `text` with the browser's own voice for its language. Resolves when it has been said or stopped. `followRate`: as
 * in playAudioToEnd. `lang`: the language, when the caller knows it (the picker's "try").
 */
export async function speakWithBrowserVoice(
  text: string,
  followRate = false,
  lang?: string,
): Promise<void> {
  const synth = speechOf();
  const setting = browserVoice;
  if (!synth || !setting) return;
  const base = lang ?? lineLang(text, setting.lang);
  const words = plainForSpeech(speakableText(text), base);
  if (!words) return;
  const epoch = stopEpoch;
  await voicesReady(synth);
  if (epoch !== stopEpoch) return; // stopped while the voices loaded
  const line = speakLine(synth, words, {
    voice: (localOnly) =>
      pickVoice(synth.getVoices(), base, setting, { chosen: chosenVoices(), localOnly })?.voice ??
      null,
    lang: base,
    rate: () => (followRate ? voiceRate : 1),
    volume: getVoiceVolume,
  });
  speech = line;
  speechFollows = followRate;
  paused = false;
  const unfollow = onVoiceVolume(line.refresh);
  const h = holdStop(line.stop);
  await line.done;
  dropStop(h);
  unfollow();
  if (speech === line) speech = null;
}

/**
 * Speaks `text` as Jarvis with the phone's GBD voice. Resolves when the line has been spoken; false when not in
 * the app, GBD is not there, or the Pi sent no text (a non-English line: play the wav, which has the right voice).
 */
export function speakOnPhone(text: string | null): Promise<void> | false {
  const n = nativeTts();
  if (!n || !text) return false;
  if (gbdName === undefined) {
    n.voices?.(); // the answer arrives as an event; this line still plays as a wav
    return false;
  }
  if (!gbdName) return false;
  const wait = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(end, ms);
      const h = holdStop(() => {
        n.stopSpeaking?.();
        clearTimeout(t);
        end();
      });
      function end() {
        dropStop(h);
        r();
      }
    });
  const fallback = () => {
    n.speak?.(`jarvis-${Date.now()}`, text, String(SPEED), `voice:${gbdName}`); // no synth: plain GBD, faster
    return wait(speechMs(text));
  };
  const audio = renderOnPhone(text);
  if (!audio) return fallback();
  return audio.then((b64) =>
    b64
      ? playMetallic(b64).catch((err) => {
          console.error("[voice-in-browser] metallic playback failed", err);
          return fallback();
        })
      : fallback(),
  );
}

// 2026-11-28 (the line is known when the turn ends, so it is not rendered at play time): the phone renders a
// line as soon as the poll sees it, so the tab switch only plays it. Newest 30 renders kept.
const rendered = new Map<string, Promise<string | null>>();
let renderSeq = 0;
function renderOnPhone(text: string): Promise<string | null> | null {
  const n = nativeTts();
  if (!n?.synth || !gbdName) return null;
  let p = rendered.get(text);
  if (!p) {
    const id = `jarvis-${Date.now()}-${++renderSeq}`;
    p = new Promise<string | null>((resolve) => {
      pending.set(id, (b64) => {
        if (!b64) rendered.delete(text); // a failed render is tried again next time
        resolve(b64);
      });
      n.synth?.(id, text, PHONE_RATE.toFixed(2), `voice:${gbdName}`);
    });
    rendered.set(text, p);
    if (rendered.size > 30) rendered.delete(rendered.keys().next().value as string);
  }
  return p;
}

/** Render a waiting line on the phone now (no-op outside the app or without its text). */
export function prepareOnPhone(text: string | null): void {
  if (text) renderOnPhone(text);
}

// 2026-11-28 (need: the Pi is often busy, so a page on another machine makes the purple line itself): the
// same Piper voice the PDF reader uses, run in a worker the pdf-review server hands out (through Tinker's
// /pdf/ door). 18:33 (the voice must match the Pi's exactly): the raw audio goes back through the jarvis
// script's own chain (/pdf/api/voicefx, ~0.5 s on the Pi); the phone chain above is not used here.
// 2026-12-01 (need: the page makes the whole line, so the Pi adds no delay): the script's chain runs here
// (voice-chain.ts, checked against the Pi's ffmpeg); no request leaves the page between the worker's answer
// and playback. The Pi's chain is asked once only when the local one fails.
// Outside the phone app only; the Pi's wav is the fallback.
const GUEST_WORKER = "/pdf/viewer/web/localvoice-worker.js";
const GUEST_VOICE = "en_GB-alan-medium";
// The script speeds the finished line up 1.36 times (atempo); here Piper makes the line that much faster
// instead. Measured 2026-12-01 on the Pi: Piper's speed 1.36 makes speech only 1.27 times faster (every
// phoneme rounds up to a whole frame); 1.47 makes it 1.36 to 1.38 times faster.
const GUEST_SPEED = 1.47;
let guest: Worker | null = null;
let guestSeq = 0;
const guestWait = new Map<number, (wav: ArrayBuffer | null) => void>();
const guestRendered = new Map<string, Promise<string | null>>(); // text -> blob URL of the finished line
const KEEP_LINES = 30;
/** Keep the newest finished lines; a dropped line's blob URL is released. */
function keepNewest<T>(cache: Map<string, Promise<T>>, urlOf: (line: T) => string | null): void {
  while (cache.size > KEEP_LINES) {
    const [text, line] = cache.entries().next().value as [string, Promise<T>];
    cache.delete(text);
    void line.then((l) => {
      const url = urlOf(l);
      if (url?.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    });
  }
}
function guestWorker(): Worker | null {
  if (guest) return guest;
  try {
    guest = new Worker(GUEST_WORKER);
  } catch (err) {
    console.error("[voice-in-browser] browser voice worker did not start", err);
    return null;
  }
  guest.onmessage = ({ data }: MessageEvent<{ id: number; wav?: ArrayBuffer; error?: string }>) => {
    const done = guestWait.get(data.id);
    guestWait.delete(data.id);
    if (data.error) console.error("[voice-in-browser] browser voice failed", data.error);
    done?.(data.wav ?? null);
  };
  guest.onerror = (e) => {
    console.error("[voice-in-browser] browser voice worker failed", e.message || e);
    for (const done of guestWait.values()) done(null);
    guestWait.clear();
    guest = null;
  };
  return guest;
}
/** Piper's raw line from the worker (16-bit WAV), `speed` times faster than the model's own pace. */
function guestRaw(w: Worker, text: string, speed: number): Promise<ArrayBuffer | null> {
  const id = ++guestSeq;
  return new Promise<ArrayBuffer | null>((resolve) => {
    guestWait.set(id, resolve);
    w.postMessage({ id, text, voice: GUEST_VOICE, speed });
  });
}
/** The finished line made in this page: a blob URL. Throws when the worker's WAV cannot be read. */
function chainHere(raw: ArrayBuffer): string {
  const pcm = parseWav16(raw);
  if (!pcm) {
    throw new Error("the browser voice is not a 16-bit PCM WAV");
  }
  const line = jarvisChain(pcm.samples, pcm.rate, {
    pitch: SCRIPT_FX.asetrate / pcm.rate,
    tempo: SCRIPT_FX.atempo,
  });
  return URL.createObjectURL(new Blob([encodeWav16(line, pcm.rate)], { type: "audio/wav" }));
}
async function jarvisChainOnPi(raw: ArrayBuffer | null): Promise<string | null> {
  if (!raw) return null;
  const r = await fetch("/pdf/api/voicefx", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "audio/wav" },
    body: raw,
  });
  if (!r.ok) throw new Error(`voicefx HTTP ${r.status}`);
  return URL.createObjectURL(await r.blob());
}
// 2026-12-01: the phone app makes its own voice (Google GBD + the chain in voice-fx.json, tuned to copy the
// Pi's), so the browser-made voice is for PCs only.
function renderInBrowser(text: string): Promise<string | null> | null {
  if (nativeTts()) return null; // the phone app has its own voice
  let p = guestRendered.get(text);
  if (!p) {
    const w = guestWorker();
    if (!w) return null;
    p = guestRaw(w, text, GUEST_SPEED)
      .then((raw) => {
        if (!raw) {
          return null;
        }
        try {
          return chainHere(raw);
        } catch (err) {
          // Once, through the Pi. Its script speeds the line up itself, so it gets one at normal pace.
          console.error(
            "[voice-in-browser] voice chain in this page failed, the Pi makes this line",
            err,
          );
          const again = guestWorker();
          return again ? guestRaw(again, text, 1).then(jarvisChainOnPi) : null;
        }
      })
      .catch((err) => {
        console.error("[voice-in-browser] voice chain failed", err);
        return null;
      });
    void p.then((u) => u || guestRendered.delete(text)); // a failed line is made again next time
    guestRendered.set(text, p);
    keepNewest(guestRendered, (u) => u);
  }
  return p;
}

/** Make a waiting line in this browser now, so it plays at once later (no-op in the phone app). */
export function prepareInBrowser(text: string | null): void {
  if (text && !browserVoice) renderInBrowser(text);
}

const LATE = Symbol("late");
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return Promise.race([p, new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), ms))]);
}

/**
 * Speak a purple line with the browser-made voice; `fallback` (the Pi's wav of the same line, the same
 * voice) when the line cannot be made here or is not ready within `waitMs` (a cold worker on the phone).
 */
export function speakInBrowser(
  text: string | null,
  fallback: () => Promise<unknown>,
  waitMs = 8000,
): Promise<unknown> {
  const audio = text ? renderInBrowser(text) : null;
  if (!audio) return fallback();
  const epoch = stopEpoch;
  return within(audio, waitMs).then((url) =>
    epoch !== stopEpoch ? undefined : url && url !== LATE ? playAudioToEnd(url) : fallback(),
  );
}

/** Clean chat text for the voice: no emoji or pictographs, single spaces. */
export function speakableText(text: string): string {
  return text
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Speak any text from the chat (a selected paragraph): the phone app's own voice, or the browser-made voice on a
 * PC. Resolves when it has been said or stopped.
 */
export async function speakText(text: string, live: () => boolean = () => true): Promise<void> {
  const t = speakableText(text);
  if (!t) return;
  if (browserVoice) return speakWithBrowserVoice(t, true);
  const audio = renderInBrowser(t);
  const url = audio ? await within(audio, 30_000) : null;
  if (!live()) return; // stopped or moved on while the voice was being made
  if (url && url !== LATE) {
    await playAudioToEnd(url, true);
    return;
  }
  await (speakOnPhone(t) || undefined);
}

// FORK 2026-11-21: the voice speaks only where the owner is looking. Each line names its chat (`jarvis`
// writes lines.jsonl, the plugin serves /api/jarvis-voice/recent). A line plays only on a page that is
// on screen and focused, with that chat open; until then it waits. The page that speaks it marks it
// heard on the Pi, so the phone and the laptop never both say it. The locked phone only buzzes now.

export type VoiceLine = { id: string; session: string; text: string; heard: boolean };

/** A chat's key without the agent prefix: "agent:main:tinker:x" and "tinker:x" are the same chat. */
export function chatTail(key: string): string {
  return key.replace(/^agent:[^:]+:/, "");
}

/** Lines older than this are stale news, never spoken. */
export const VOICE_MAX_AGE_MS = 6 * 3600_000;

/**
 * Which waiting lines to speak now, oldest first. Since 2026-11-28 (a chat left with several
 * answers) every missed line of the open chat is read in order, not only the newest.
 * A line with no chat (a terminal session) belongs to whichever chat is open.
 */
export function pickVoiceLines(
  lines: VoiceLine[],
  st: { activeSession: string; focused: boolean; now: number; done: Set<string>; away?: boolean },
): VoiceLine[] {
  // 2026-12-01: `away` = this device's "speak new answers while I am away" switch: the open chat speaks
  // even when the page is not focused (he walked away from the computer, or left the phone on a tab).
  if (!st.focused && !st.away) return [];
  const here = chatTail(st.activeSession);
  return lines
    .filter((l) => !l.heard && !st.done.has(l.id))
    .filter((l) => st.now - Number.parseInt(l.id, 10) <= VOICE_MAX_AGE_MS)
    .filter((l) => !l.session || (here !== "" && chatTail(l.session) === here))
    .sort((a, b) => Number.parseInt(a.id, 10) - Number.parseInt(b.id, 10));
}

let kick: (() => void) | null = null;
let stopQueue: (() => void) | null = null;
/** Look again now (the open chat changed, or the page came back on screen). */
export function nudgeVoice(): void {
  kick?.();
}

/**
 * FORK 2026-12-01 (need: the stop button cancels the reading at once, this line and the chat's other
 * waiting lines): silence the line being read and drop every waiting line of the open chat, here and, through
 * the heard marks, on his other devices.
 */
export function stopVoiceQueue(): void {
  stopQueue?.();
}

let holdQueue: (() => void) | null = null;
/**
 * FORK 2026-12-01: something else takes the voice (he pressed ▶ on words he selected). The line on the air
 * stops and is read again from its start later; no waiting line is dropped.
 */
export function holdVoiceQueue(): void {
  holdQueue?.();
}

/** A poll's line list is fresh enough to act on at once when a tab switch nudges (no new fetch). */
const LIST_FRESH_MS = 15_000;

export function startVoicePolling(opts: {
  base: string;
  fetchImpl?: VoiceFetch;
  /** text = the line's words when the server has them (2026-10-22, the phone app speaks them). */
  // 2026-10-27: two voice triggers could speak at the same time. A play that returns a promise is
  // awaited before the next poll, so a new line waits for the one still speaking.
  play?: (url: string, text: string | null) => unknown;
  /** The chat on screen. */
  activeSession: () => string;
  /** Page on screen and focused (default: visible and document.hasFocus()). */
  focused?: () => boolean;
  /** Tell the Pi these lines were said here. A reply with `already` names lines another device said first. */
  markHeard?: (ids: string[]) => unknown;
  /** A line is being read now (null: reading stopped). The page highlights it. */
  onLine?: (line: VoiceLine | null) => void;
  /** Fetch a waiting line's audio ahead of time, so a tab switch speaks at once. */
  prefetch?: (url: string, line: VoiceLine) => void;
  intervalMs?: number;
  /** 2026-12-01: the speaker button. Off = nothing is read; the lines wait. */
  enabled?: () => boolean;
  /** 2026-12-01: this device's "speak while I am away" switch (pickVoiceLines). */
  away?: () => boolean;
  /** 2026-12-01: something else is reading (the selection reader): wait. */
  blocked?: () => boolean;
  /** 2026-12-01 (need: a short pause before reading, 3 s in the page): quiet time after a chat is opened or the page comes back. */
  openDelayMs?: number;
  /** 2026-12-01: silence between two lines read one after the other. */
  gapMs?: number;
}): () => void {
  const fetchImpl =
    opts.fetchImpl ??
    ((u: string) => fetch(u, { credentials: "same-origin", signal: AbortSignal.timeout(10_000) }));
  const play = opts.play ?? ((u: string) => playAudioToEnd(u));
  const focused =
    opts.focused ?? (() => document.visibilityState === "visible" && document.hasFocus());
  const markHeard =
    opts.markHeard ??
    ((ids: string[]) =>
      fetch(`${opts.base}/api/jarvis-voice/heard`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch((err) => console.error("[voice-in-browser] heard mark failed", err)));
  const enabled = opts.enabled ?? (() => true);
  const away = opts.away ?? (() => false);
  const blocked = opts.blocked ?? (() => false);
  nativeTts()?.voices?.();
  const done = new Set<string>(); // said on this page, whatever the Pi answers next
  const fetched = new Set<string>(); // prefetch asked for these already
  let stopped = false;
  let busy = false;
  let again = false; // a nudge arrived while busy: look again as soon as this pass ends
  let list: { lines: VoiceLine[]; at: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let gen = 0; // stopVoiceQueue() raises it: the pass in progress ends
  let openedAt = 0; // when the open chat was opened or the page came back on screen
  let seenSession = "";
  let seenFocused = false;
  let reading: VoiceLine[] = [];
  // FORK 2026-12-01 (the architect: a line cut by a tab change is read again from its start when he comes back). The
  // chat a pass reads, the line on the air, and per chat the line that was cut (claimed already, so it is
  // played without a new claim).
  let readingSession = "";
  let nowLine: VoiceLine | null = null;
  const cut = new Map<string, VoiceLine>();
  // ⏹ time per chat: a line of that chat written before it is dropped, even one this page has not seen yet.
  const droppedUntil = new Map<string, number>();
  const urlOf = (l: VoiceLine) => `${opts.base}/api/jarvis-voice/${l.id}`;
  /** End the pass in progress now; the line on the air is kept to be read again from its start. */
  const interrupt = () => {
    if (nowLine) cut.set(chatTail(readingSession), nowLine);
    gen++;
    stopVoiceNow();
  };
  const sleep = async (ms: number, myGen: number) => {
    for (let left = ms; left > 0 && gen === myGen && !stopped; left -= 100) {
      await new Promise((r) => setTimeout(r, Math.min(100, left)));
    }
  };
  const poll = async () => {
    const r = await fetchImpl(`${opts.base}/api/jarvis-voice/recent`);
    if (!r.ok) return;
    const body = (await r.json()) as { lines?: VoiceLine[] };
    list = { lines: Array.isArray(body.lines) ? body.lines : [], at: Date.now() };
    for (const l of list.lines) {
      if (l.heard || fetched.has(l.id) || !opts.prefetch) continue;
      fetched.add(l.id);
      opts.prefetch(urlOf(l), l);
    }
  };
  const watch = () => {
    const session = opts.activeSession();
    const f = focused();
    if (session !== seenSession || (f && !seenFocused)) openedAt = Date.now();
    seenSession = session;
    seenFocused = f;
  };
  const tick = async (nudged = false) => {
    watch();
    if (busy) {
      again ||= nudged;
      // He went to another chat while this one was being read: the voice stops now, not at the line's end.
      if (readingSession && opts.activeSession() !== readingSession) interrupt();
      return;
    }
    busy = true;
    if (timer) clearTimeout(timer);
    const myGen = gen;
    let shown = false; // a line was highlighted: the pass ends by clearing it, whatever happens
    try {
      // A nudge (tab switch, focus) acts on the last list when it is fresh: no wait for the Pi.
      if (!nudged || !list || Date.now() - list.at > LIST_FRESH_MS) await poll();
      watch();
      const late = (list?.lines ?? []).filter(
        (l) =>
          !l.heard &&
          !done.has(l.id) &&
          Number.parseInt(l.id, 10) <= (droppedUntil.get(chatTail(l.session)) ?? 0),
      );
      if (late.length) {
        late.forEach((l) => done.add(l.id));
        void within(
          Promise.resolve(markHeard(late.map((l) => l.id))).catch(() => undefined),
          5000,
        );
      }
      const session = opts.activeSession();
      const here = () =>
        !stopped &&
        gen === myGen &&
        enabled() &&
        !blocked() &&
        opts.activeSession() === session &&
        (focused() || away());
      const ready = enabled() && !blocked() && (focused() || away());
      const resumed = ready ? cut.get(chatTail(session)) : undefined;
      const queue = ready
        ? pickVoiceLines(list?.lines ?? [], {
            activeSession: session,
            focused: focused(),
            away: away(),
            now: Date.now(),
            done,
          }).filter((l) => l.id !== resumed?.id)
        : [];
      if (resumed) queue.unshift(resumed);
      // He has just opened the chat: give him a moment before the first line.
      const wait = openedAt + (opts.openDelayMs ?? 0) - Date.now();
      if (queue.length && wait > 0) await sleep(wait, myGen);
      reading = queue;
      readingSession = queue.length ? session : "";
      let read = 0;
      for (const line of queue) {
        // Stop when the owner leaves this chat or the page; the rest wait for the next visit.
        if (!here()) break;
        if (read && opts.gapMs) {
          await sleep(opts.gapMs, myGen);
          if (!here()) break;
        }
        if (line !== resumed) {
          done.add(line.id);
          // The heard mark claims the line: a device that said it first answers `already`. Five seconds at
          // most: a claim that never answers must not hold the queue (2026-12-01 freeze).
          const claim = (await within(
            Promise.resolve(markHeard([line.id])).catch(() => null),
            5000,
          )) as { already?: unknown } | null | typeof LATE;
          const already = claim === LATE ? undefined : claim?.already;
          if (Array.isArray(already) && already.includes(line.id)) continue;
          if (!here()) break;
        }
        cut.delete(chatTail(session));
        nowLine = line;
        shown = true;
        opts.onLine?.(line);
        read++;
        const p = play(urlOf(line), line.text || null);
        if (p instanceof Promise) {
          // Capped, so a player that never ends cannot silence every later line; a player past the cap is cut.
          const capMs = 30_000 + (line.text?.length ?? 0) * 150;
          const settled = p.catch(() => undefined);
          // A line he paused is not overdue: the cap starts again while it is held.
          while ((await within(settled, capMs)) === LATE) {
            if (paused) continue;
            console.error("[voice-in-browser] a line played past its cap and was cut", line.id);
            stopVoiceNow();
            break;
          }
        }
        nowLine = null;
      }
    } catch (err) {
      console.error("[voice-in-browser] poll failed", err);
    } finally {
      reading = [];
      readingSession = "";
      nowLine = null;
      if (shown) opts.onLine?.(null);
    }
    busy = false;
    if (again && !stopped) {
      again = false;
      void tick(true);
      return;
    }
    if (!stopped) timer = setTimeout(() => void tick(), opts.intervalMs ?? 2500);
  };
  kick = () => void tick(true);
  stopQueue = () => {
    gen++;
    // FORK 2026-12-01 (the architect: ⏹ on a spoken line = do not read me the rest). Every waiting line of this chat
    // is dropped, on every device: those of the pass and those that arrived after it began.
    const tail = chatTail(readingSession || opts.activeSession());
    const ids = [
      ...reading.map((l) => l.id),
      ...(list?.lines ?? [])
        .filter((l) => !l.heard && chatTail(l.session) === tail)
        .map((l) => l.id),
    ].filter((id, i, all) => !done.has(id) && all.indexOf(id) === i);
    ids.forEach((id) => done.add(id));
    if (ids.length) void Promise.resolve(markHeard(ids)).catch(() => undefined);
    droppedUntil.set(tail, Date.now());
    cut.delete(tail);
    reading = [];
    nowLine = null;
    stopVoiceNow();
    opts.onLine?.(null);
  };
  holdQueue = () => {
    if (busy && nowLine) interrupt();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("focus", nudgeVoice);
    document.addEventListener("visibilitychange", nudgeVoice);
  }
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    kick = null;
    stopQueue = null;
    holdQueue = null;
  };
}
