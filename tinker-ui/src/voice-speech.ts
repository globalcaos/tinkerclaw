// FORK 2026-12-03: one line of text spoken by the browser itself (Web Speech API), with the voice as it comes: normal
// pitch, no effects. Which voice is voice-pick.ts's answer; the queue, the buttons and the highlight are
// voice-in-browser.ts's. Faults of real browsers handled here:
//   - Chrome cuts a network voice after about 14 s and sends no end event: a line goes out in pieces (nextPiece), and a
//     piece with no end in the time it can take is counted as said.
//   - Chrome loses a speak() that follows a cancel() at once: the next piece waits a moment.
//   - pause() does not come back on some voices, and a piece already speaking ignores a new volume or speed: all three
//     stop the piece and go on from the word before.
//   - speak() before the reader's first gesture on the page is refused or ignored: speechAllowed, onFirstGesture.

import { voiceStarted, voiceStopped } from "./voice-level.js";
import { voiceError } from "./voice-log.js";
import { nextPiece, pieceChars } from "./voice-pick.js";

const AFTER_CANCEL_MS = 120;
/** Volume and speed come as a burst of steps (a slider dragged, a key held): the line goes on once they settle. */
const SETTLE_MS = 250;
/** A voice that has not begun by then (network voice, no network) is given up for one on this device. */
const START_MS = 10_000;

export function speechOf(): SpeechSynthesis | null {
  return typeof window !== "undefined" &&
    window.speechSynthesis &&
    typeof SpeechSynthesisUtterance === "function"
    ? window.speechSynthesis
    : null;
}

/** The browser's voices; they load late in Chrome, so an empty list waits for `voiceschanged`, 2 s at most. */
export function voicesReady(synth: SpeechSynthesis): Promise<SpeechSynthesisVoice[]> {
  const now = synth.getVoices();
  if (now.length) {
    return Promise.resolve(now);
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      synth.removeEventListener?.("voiceschanged", done);
      resolve(synth.getVoices());
    };
    const timer = setTimeout(done, 2000);
    synth.addEventListener?.("voiceschanged", done);
  });
}

let gestured = false;
/** May this page speak yet? Browsers refuse until the reader has clicked, tapped or typed on it (onFirstGesture). */
export function speechAllowed(): boolean {
  return gestured;
}
/** Run `then` at the reader's first gesture on this page. Never, when there has been one already. */
export function onFirstGesture(then: () => void): void {
  if (navigator.userActivation?.hasBeenActive) {
    gestured = true;
  }
  if (gestured) {
    return;
  }
  const kinds = ["pointerup", "touchend", "keydown"] as const;
  const go = () => {
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      return; // Escape, for one, is no gesture to the browser
    }
    kinds.forEach((k) => window.removeEventListener(k, go, true));
    gestured = true;
    // Safari on a phone lets a page speak later only if it spoke inside a gesture: an empty line counts.
    speechOf()?.speak(new SpeechSynthesisUtterance(""));
    then();
  };
  kinds.forEach((k) => window.addEventListener(k, go, true));
}

export type SpeechLine = {
  /** Resolves when the line has been said, stopped or given up. */
  done: Promise<void>;
  stop: () => void;
  pause: () => void;
  /** Go on a word before the pause (from the piece's start with a voice that does not report its words: Google's). */
  resume: () => void;
  /** The volume or the speed changed. */
  refresh: () => void;
};

let cancelledAt = -Infinity;

export function speakLine(
  synth: SpeechSynthesis,
  text: string,
  opts: {
    /** The voice, or null to leave it to the browser. `localOnly`: the first one did not work. */
    voice: (localOnly: boolean) => SpeechSynthesisVoice | null;
    lang: string;
    rate: () => number;
    volume: () => number;
    canSpeak?: () => boolean;
    onStart?: () => void;
  },
): SpeechLine {
  let at = 0; // where the next piece starts
  let word = 0; // the last word the voice reported
  let held = false;
  let over = false;
  let localOnly = false;
  let live: SpeechSynthesisUtterance | null = null; // also keeps it: Chrome drops the events of one nobody holds
  // 2026-12-24: the figure's lips. The browser gives no sound to measure, so voice-level.ts's syllable rhythm runs
  // from the first piece that really starts; between pieces and while paused the mouth is closed (-1).
  let lips: object | null = null;
  let sounding = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => (finish = resolve));

  const end = () => {
    over = true;
    live = null;
    sounding = false;
    if (lips) voiceStopped(lips);
    lips = null;
    clearTimeout(timer);
    finish();
  };
  const cancel = () => {
    clearTimeout(timer);
    sounding = false;
    live = null; // its late end or error event belongs to nobody
    synth.cancel();
    cancelledAt = performance.now();
  };
  const sayIn = (ms: number) => {
    clearTimeout(timer);
    const wait = Math.max(ms, cancelledAt + AFTER_CANCEL_MS - performance.now());
    if (wait > 0) {
      timer = setTimeout(say, wait);
    } else {
      say();
    }
  };
  const say = () => {
    if (over || held) {
      return;
    }
    if (opts.canSpeak?.() === false) {
      end();
      return;
    }
    const from = at;
    const rate = opts.rate();
    const piece = nextPiece(text, from, pieceChars(rate));
    if (!piece.trim()) {
      end();
      return;
    }
    const u = new SpeechSynthesisUtterance(piece);
    const voice = opts.voice(localOnly);
    if (voice) {
      u.voice = voice;
    }
    u.lang = voice?.lang.replace(/_/g, "-") ?? opts.lang;
    u.rate = rate;
    u.volume = opts.volume();
    const said = () => {
      sounding = false;
      at = word = from + piece.length;
      sayIn(0);
    };
    const failed = (why: string) => {
      voiceError(
        "speech",
        text.length,
        "[voice-speech] the browser did not speak",
        voice?.name ?? opts.lang,
        why,
      );
      cancel();
      if (localOnly || voice?.localService !== false) {
        end();
        return;
      }
      localOnly = true;
      sayIn(0);
    };
    u.onstart = () => {
      if (live !== u) {
        return;
      }
      if (opts.canSpeak?.() === false) {
        cancel();
        end();
        return;
      }
      opts.onStart?.();
      if (live !== u) {
        return; // onStart stopped the line
      }
      sounding = true;
      if (!lips) {
        const t0 = performance.now();
        // Closed mouth at volume 0: a muted voice does not look like it speaks.
        lips = voiceStarted(() =>
          sounding && opts.volume() > 0 ? (performance.now() - t0) / 1000 : -1,
        );
      }
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          cancel();
          said();
        },
        4000 + (piece.length * 130) / rate,
      );
    };
    u.onboundary = (e) => {
      if (live === u) {
        word = from + e.charIndex;
      }
    };
    u.onend = () => {
      if (live === u) {
        said();
      }
    };
    u.onerror = (e) => {
      if (live === u) {
        failed(e.error);
      }
    };
    live = u;
    word = from;
    clearTimeout(timer);
    timer = setTimeout(() => failed(`no sound in ${START_MS / 1000} s`), START_MS);
    synth.speak(u);
  };
  /** Stop the piece on the air; the next one starts a word before where it was. */
  const breakOff = () => {
    if (live) {
      const back = text.slice(at, word).match(/\S+\s+$/)?.[0].length ?? 0;
      at = word = word - back;
      cancel();
    }
    clearTimeout(timer);
  };

  sayIn(0);
  return {
    done,
    stop: () => {
      if (!over) {
        cancel();
        end();
      }
    },
    pause: () => {
      if (!over) {
        held = true;
        breakOff();
      }
    },
    resume: () => {
      if (!over && held) {
        held = false;
        sayIn(0);
      }
    },
    refresh: () => {
      if (!over && !held) {
        breakOff();
        sayIn(SETTLE_MS);
      }
    },
  };
}
