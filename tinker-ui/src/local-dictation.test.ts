import { describe, expect, it, vi } from "vitest";
import {
  applySpokenPunctuation,
  formatComposerDictation,
  browserSpeechRecognition,
  prepareComposerDictation,
  prepareLocalDictation,
  startLocalDictation,
  warmLocalDictation,
  type LocalRecognition,
  type RecognitionConstructor,
} from "./local-dictation.ts";

class FakeRecognition extends EventTarget {
  processLocally = false;
  lang = "";
  continuous = false;
  interimResults = false;
  startedWith: MediaStreamTrack | "none" | null = null;
  start(track?: MediaStreamTrack) {
    this.startedWith = track ?? "none";
  }
  stop() {
    this.dispatchEvent(new Event("end"));
  }
  abort() {}
}

function ctor(
  available: RecognitionConstructor["available"],
  Recognition: new () => LocalRecognition = FakeRecognition as unknown as new () => LocalRecognition,
  install?: RecognitionConstructor["install"],
): RecognitionConstructor {
  const C = Recognition as RecognitionConstructor;
  C.available = available;
  C.install = install;
  return C;
}

describe("browserSpeechRecognition", () => {
  it("prefers SpeechRecognition and falls back to webkitSpeechRecognition", () => {
    const SpeechRecognition = FakeRecognition as unknown as RecognitionConstructor;
    const webkit = function Webkit() {} as unknown as RecognitionConstructor;
    expect(
      browserSpeechRecognition({
        SpeechRecognition,
        webkitSpeechRecognition: webkit,
      } as Window & {
        SpeechRecognition?: RecognitionConstructor;
        webkitSpeechRecognition?: RecognitionConstructor;
      }),
    ).toBe(SpeechRecognition);
    expect(
      browserSpeechRecognition({
        webkitSpeechRecognition: webkit,
      } as Window & { webkitSpeechRecognition?: RecognitionConstructor }),
    ).toBe(webkit);
    expect(browserSpeechRecognition({} as Window)).toBe(undefined);
  });
});

describe("prepareLocalDictation", () => {
  it("returns null when the API cannot prove on-device processing", async () => {
    expect(await prepareLocalDictation(undefined, "en-US")).toBeNull();
    expect(await prepareLocalDictation(ctor(undefined), "en-US")).toBeNull();
    class StickyFalse extends FakeRecognition {
      set processLocally(_value: boolean) {}
      get processLocally() {
        return false;
      }
    }
    expect(
      await prepareLocalDictation(
        ctor(async () => "available", StickyFalse as unknown as new () => LocalRecognition),
        "en-US",
      ),
    ).toBeNull();
    expect(
      await prepareLocalDictation(
        ctor(async () => "downloadable"),
        "en-US",
      ),
    ).toBeNull();
  });
  it("returns a continuous local recognizer when available says so", async () => {
    const speech = await prepareLocalDictation(
      ctor(async () => "available"),
      "en-GB",
    );
    expect(speech?.processLocally).toBe(true);
    expect(speech?.lang).toBe("en-GB");
    expect(speech?.continuous).toBe(true);
    expect(speech?.interimResults).toBe(true);
  });
});

describe("prepareComposerDictation", () => {
  it("falls back to the browser recognizer when on-device is not proven", async () => {
    const speech = await prepareComposerDictation(ctor(undefined), "en-US");
    expect(speech?.lang).toBe("en-US");
    expect(speech?.continuous).toBe(true);
    expect(speech?.processLocally).toBe(false);
  });
});

describe("warmLocalDictation", () => {
  it("starts an install only when the pack is downloadable", async () => {
    const install = vi.fn(async () => true);
    expect(
      await warmLocalDictation(
        ctor(async () => "available", FakeRecognition as never, install),
        "en-US",
      ),
    ).toBe("available");
    expect(install).not.toHaveBeenCalled();
    expect(
      await warmLocalDictation(
        ctor(async () => "downloadable", FakeRecognition as never, install),
        "en-US",
      ),
    ).toBe("downloadable");
    expect(install).toHaveBeenCalledWith({ langs: ["en-US"], processLocally: true });
    expect(
      await warmLocalDictation(
        ctor(async () => "unavailable"),
        "en-US",
      ),
    ).toBe("unavailable");
  });
});

describe("startLocalDictation", () => {
  it("joins final results and ignores a cloud-style start() miss by falling back", async () => {
    class TrackOnly extends FakeRecognition {
      start(track?: MediaStreamTrack) {
        if (!track) {
          throw new Error("needs track");
        }
        this.startedWith = track;
      }
    }
    const speech = new TrackOnly();
    const track = { id: "mic" } as MediaStreamTrack;
    const updates: string[] = [];
    const session = startLocalDictation(speech, track, (finals, interim) => {
      updates.push(`${finals}|${interim}`);
    });
    expect(session.started).toBe(true);
    expect(speech.startedWith).toBe(track);
    speech.dispatchEvent(
      Object.assign(new Event("result"), {
        results: [
          { isFinal: true, 0: { transcript: "Hello" } },
          { isFinal: false, 0: { transcript: "test" } },
        ],
      }),
    );
    expect(updates.at(-1)).toBe("Hello|test");
    speech.dispatchEvent(
      Object.assign(new Event("result"), {
        results: [
          { isFinal: true, 0: { transcript: "Hello" } },
          { isFinal: true, 0: { transcript: "testing" } },
        ],
      }),
    );
    await expect(session.stop()).resolves.toBe("Hello testing");
  });
  const said = (speech: EventTarget, ...results: Array<[string, boolean]>) =>
    speech.dispatchEvent(
      Object.assign(new Event("result"), {
        results: results.map(([transcript, isFinal]) => ({ isFinal, 0: { transcript } })),
      }),
    );

  it("keeps listening through a 20 s silence and keeps the words from before it", async () => {
    let clock = 0;
    const speech = new FakeRecognition();
    const starts = vi.spyOn(speech, "start");
    const updates: string[] = [];
    const session = startLocalDictation(
      speech,
      undefined,
      (finals, interim) => updates.push(`${finals}|${interim}`),
      () => clock,
    );
    said(speech, ["I left the", true]);
    clock += 3_000;
    // Chrome closes the session after a few seconds of silence; then nothing for 20 s.
    speech.dispatchEvent(new Event("end"));
    for (let i = 0; i < 3; i++) {
      clock += 7_000;
      speech.dispatchEvent(Object.assign(new Event("error"), { error: "no-speech" }));
      speech.dispatchEvent(new Event("end"));
    }
    said(speech, ["blue folder with Maya Chen", true]);
    expect(starts).toHaveBeenCalledTimes(5);
    expect(updates.at(-1)).toBe("I left the blue folder with Maya Chen|");
    await expect(session.stop()).resolves.toBe("I left the blue folder with Maya Chen");
  });

  it("keeps words still marked interim when a session closes, without repeating them", async () => {
    let clock = 0;
    const speech = new FakeRecognition();
    const session = startLocalDictation(speech, undefined, undefined, () => clock);
    said(speech, ["Hello", true], ["there", false]);
    clock += 5_000;
    speech.dispatchEvent(new Event("end"));
    said(speech, ["again", true]);
    await expect(session.stop()).resolves.toBe("Hello there again");
  });

  it("ends the take after three instant failures and ignores late results", async () => {
    const speech = new FakeRecognition();
    const starts = vi.spyOn(speech, "start");
    const onUpdate = vi.fn();
    const session = startLocalDictation(speech, undefined, onUpdate, () => 0);
    speech.dispatchEvent(new Event("end"));
    speech.dispatchEvent(new Event("end"));
    speech.dispatchEvent(new Event("end"));
    speech.dispatchEvent(Object.assign(new Event("result"), { results: [] }));
    await expect(session.result).resolves.toBe("");
    expect(starts).toHaveBeenCalledTimes(3);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("ends the take on a microphone permission error", async () => {
    const speech = new FakeRecognition();
    const starts = vi.spyOn(speech, "start");
    const session = startLocalDictation(speech, undefined, undefined, () => 0);
    said(speech, ["first words", true]);
    speech.dispatchEvent(Object.assign(new Event("error"), { error: "not-allowed" }));
    speech.dispatchEvent(new Event("end"));
    await expect(session.result).resolves.toBe("first words");
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("returns empty on error before any speech", async () => {
    const speech = new FakeRecognition();
    const session = startLocalDictation(speech);
    speech.dispatchEvent(new Event("error"));
    await expect(session.stop()).resolves.toBe("");
  });
});

describe("applySpokenPunctuation", () => {
  it.each([
    [
      "en-US",
      "Hello comma, are you there question mark. new line Yes.",
      "Hello, are you there?\nYes.",
    ],
    ["en-US", "A period of time insert period", "A period of time."],
    ["es-ES", "Hola coma qué tal signo de interrogación", "Hola, qué tal?"],
    ["ca-ES", "Hola coma com va signe d’interrogació nou paràgraf Bé.", "Hola, com va?\n\nBé."],
    ["en-US", "Already formatted, right?", "Already formatted, right?"],
  ])("formats %s dictation", (lang, input, expected) => {
    expect(applySpokenPunctuation(input, lang)).toBe(expected);
  });
});

describe("formatComposerDictation", () => {
  it("keeps resumed words in place without inventing a sentence break at a pause", () => {
    expect(formatComposerDictation("I left the", "en-US")).toBe("I left the");
    expect(formatComposerDictation("I left the blue folder with Maya Chen", "en-US")).toBe(
      "I left the blue folder with Maya Chen",
    );
    expect(
      formatComposerDictation("I left the blue folder with Maya Chen. did she find it?", "en-US"),
    ).toBe("I left the blue folder with Maya Chen. Did she find it?");
  });

  it.each([
    ["en-US", "hello comma Maya question mark new line yes", "Hello, Maya?\nYes"],
    ["es-ES", "¿está Ana? sí", "¿Está Ana? Sí"],
    ["ca-ES", "és aquí coma Anna signe d’interrogació nou paràgraf sí", "És aquí, Anna?\n\nSí"],
  ])(
    "capitalizes supported %s dictation without replacing recognizer formatting",
    (lang, input, expected) => {
      expect(formatComposerDictation(input, lang)).toBe(expected);
    },
  );
});
