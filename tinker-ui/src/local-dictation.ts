// FORK 2026-12-04 — composer mic dictation. prepareLocalDictation only returns a recognizer when
// Chrome can prove on-device processing (processLocally). prepareComposerDictation prefers that,
// then falls back to the browser's own recognizer so the words still land in the box.

type RecognitionResult = { isFinal: boolean; 0?: { transcript: string } };

export type LocalRecognition = EventTarget & {
  processLocally: boolean;
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(track?: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
};

export type RecognitionConstructor = {
  new (): LocalRecognition;
  available?(options: { langs: string[]; processLocally: true }): Promise<string>;
  install?(options: { langs: string[]; processLocally: true }): Promise<boolean>;
};

export function browserSpeechRecognition(
  win: Window & {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  } = window,
): RecognitionConstructor | undefined {
  return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

/** Prefer on-device recognition; otherwise use the browser's own recognizer for dictation into the box. */
export async function prepareComposerDictation(
  recognition: RecognitionConstructor | undefined,
  lang: string,
): Promise<LocalRecognition | null> {
  const local = await prepareLocalDictation(recognition, lang);
  if (local) {
    return local;
  }
  try {
    if (!recognition) {
      return null;
    }
    const speech = new recognition();
    speech.lang = lang;
    speech.continuous = true;
    speech.interimResults = true;
    return speech;
  } catch {
    return null;
  }
}

function canRequireLocal(speech: LocalRecognition): boolean {
  if (!("processLocally" in speech) || typeof speech.processLocally !== "boolean") {
    return false;
  }
  speech.processLocally = true;
  return speech.processLocally === true;
}

export async function prepareLocalDictation(
  recognition: RecognitionConstructor | undefined,
  lang: string,
): Promise<LocalRecognition | null> {
  try {
    if (!recognition?.available) {
      return null;
    }
    const speech = new recognition();
    if (!canRequireLocal(speech)) {
      return null;
    }
    if ((await recognition.available({ langs: [lang], processLocally: true })) !== "available") {
      return null;
    }
    speech.lang = lang;
    speech.continuous = true;
    speech.interimResults = true;
    return speech;
  } catch {
    return null;
  }
}

/** If the on-device pack is downloadable, start that download for the next clip. Never waits. */
export async function warmLocalDictation(
  recognition: RecognitionConstructor | undefined,
  lang: string,
): Promise<"available" | "downloadable" | "unavailable"> {
  try {
    if (!recognition?.available) {
      return "unavailable";
    }
    const probe = new recognition();
    if (!canRequireLocal(probe)) {
      return "unavailable";
    }
    const status = await recognition.available({ langs: [lang], processLocally: true });
    if (status === "available") {
      return "available";
    }
    if (status === "downloadable") {
      void recognition.install?.({ langs: [lang], processLocally: true });
      return "downloadable";
    }
    if (status === "downloading") {
      return "downloadable";
    }
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

const punctuationCommands: Record<string, Record<string, string>> = {
  en: {
    comma: ",",
    "full stop": ".",
    "insert period": ".",
    "question mark": "?",
    "exclamation mark": "!",
    "exclamation point": "!",
    "new line": "\n",
    "new paragraph": "\n\n",
  },
  es: {
    coma: ",",
    "punto final": ".",
    "punto y seguido": ".",
    "signo de interrogación": "?",
    "signo de exclamación": "!",
    "nueva línea": "\n",
    "nuevo párrafo": "\n\n",
  },
  ca: {
    coma: ",",
    "punt final": ".",
    "punt i seguit": ".",
    "signe d'interrogació": "?",
    "signe d'exclamació": "!",
    "nova línia": "\n",
    "nou paràgraf": "\n\n",
  },
};

export function applySpokenPunctuation(text: string, language: string): string {
  const commands = punctuationCommands[language.split("-")[0]];
  if (!commands) return text;
  const phrases = Object.keys(commands).join("|").replaceAll("'", "['’]");
  // The recognizer can add its own punctuation after a spoken command.
  const spoken = new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrases})(?![\\p{L}\\p{N}])[,.;:!?]?`, "giu");
  return text
    .replace(
      spoken,
      (match) =>
        commands[
          match
            .toLowerCase()
            .replaceAll("’", "'")
            .replace(/[,.;:!?]$/, "")
        ],
    )
    .replace(/[ \t]+(?=[,.!?\n])/g, "")
    .replace(/(\n+)[ \t]+/g, "$1");
}

/** Preserve the recognizer's punctuation and names; never infer a boundary from a pause. */
export function formatComposerDictation(text: string, language: string): string {
  return applySpokenPunctuation(text, language).replace(
    /(^|[.!?](?:[”’"»)]*)\s+|\n+)([\s“"«¿¡(]*)(\p{Ll})/gu,
    (_, boundary: string, opening: string, letter: string) =>
      boundary + opening + letter.toUpperCase(),
  );
}

function startRecognition(speech: LocalRecognition, track?: MediaStreamTrack): boolean {
  try {
    if (track) {
      speech.start(track);
      return true;
    }
    speech.start();
    return true;
  } catch {
    if (!track) {
      return false;
    }
    try {
      speech.start();
      return true;
    } catch {
      return false;
    }
  }
}

function readTranscript(results: ArrayLike<RecognitionResult>): {
  finals: string;
  interim: string;
} {
  const finals: string[] = [];
  const interim: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const entry = results[i];
    const text = entry?.[0]?.transcript.trim();
    if (!text) {
      continue;
    }
    (entry.isFinal ? finals : interim).push(text);
  }
  return { finals: finals.join(" "), interim: interim.join(" ") };
}

// Errors that will not clear up by starting again: the take ends. "no-speech", "aborted" and
// "network" only end this recognition session; its "end" event then restarts it.
const FATAL_RECOGNITION_ERRORS = new Set([
  "not-allowed",
  "service-not-allowed",
  "audio-capture",
  "language-not-supported",
]);
// A session that ends this soon after it started, with no words, failed rather than heard silence.
const FAST_END_MS = 1000;
const MAX_FAST_ENDS = 3;

function joinWords(...parts: string[]): string {
  return parts.filter(Boolean).join(" ");
}

/**
 * One dictation take. Chrome ends a recognition session after a few seconds of silence, so while
 * the mic is on every natural "end" starts a new session and keeps the words already heard. Only
 * stop(), a fatal error, or three instant failures in a row end the take, so the speaker can pause
 * to think and go on in the same take.
 */
export function startLocalDictation(
  speech: LocalRecognition,
  track?: MediaStreamTrack,
  onUpdate?: (finalText: string, interim: string) => void,
  now: () => number = Date.now,
) {
  let stopping = false;
  let settled = false;
  let fatal = false;
  let committed = ""; // words from sessions that already ended
  let sessionFinals = "";
  let sessionInterim = "";
  let sessionStartedAt = 0;
  let sessionHeard = false;
  let fastEnds = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish!: (value: string) => void;
  const result = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const transcript = () => joinWords(committed, sessionFinals);
  const settle = (value: string) => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      finish(value);
    }
  };
  const begin = (): boolean => {
    sessionFinals = "";
    sessionInterim = "";
    sessionHeard = false;
    sessionStartedAt = now();
    return startRecognition(speech, track);
  };
  speech.addEventListener("result", (event) => {
    if (settled) return;
    const { results } = event as Event & { results: ArrayLike<RecognitionResult> };
    const { finals, interim } = readTranscript(results);
    sessionFinals = finals;
    sessionInterim = interim;
    if (finals || interim) sessionHeard = true;
    onUpdate?.(transcript(), interim);
  });
  speech.addEventListener("error", (event) => {
    const code = (event as Event & { error?: string }).error;
    if (!code || FATAL_RECOGNITION_ERRORS.has(code)) {
      fatal = true;
      settle(transcript());
    }
  });
  speech.addEventListener("end", () => {
    if (settled) return;
    // Words shown as interim when the session closed stay in the take.
    committed = joinWords(committed, sessionFinals, sessionInterim);
    sessionFinals = "";
    sessionInterim = "";
    if (stopping || fatal) {
      settle(committed);
      return;
    }
    const fast = !sessionHeard && now() - sessionStartedAt < FAST_END_MS;
    fastEnds = fast ? fastEnds + 1 : 0;
    if (fastEnds >= MAX_FAST_ENDS || !begin()) {
      settle(committed);
    }
  });
  const started = begin();
  if (!started) {
    settle("");
  }
  return {
    started,
    result,
    stop(): Promise<string> {
      if (!settled && !stopping) {
        stopping = true;
        timer = setTimeout(() => {
          settle(transcript());
          try {
            speech.abort();
          } catch {
            // The recognition service may already have stopped.
          }
        }, 1500);
        try {
          speech.stop();
        } catch {
          settle(transcript());
        }
      }
      return result;
    },
  };
}
