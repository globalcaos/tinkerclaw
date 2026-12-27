// 2026-12-03: the page speaks through the Web Speech API (plugin config `voice.engine: "browser"`). No browser here: the
// speech engine is a stand-in with the faults real ones have (see FakeSynth), the queue and the buttons are the real code.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lists from "./__fixtures__/browser-voices.json";
import { createAnswerLines, finishedAnswer, openChatPresence } from "./voice-answers.js";
import {
  chooseVoice,
  nudgeVoice,
  pauseVoiceNow,
  prepareInBrowser,
  resumeVoiceNow,
  setVoiceRate,
  speakText,
  speakWithBrowserVoice,
  startVoicePolling,
  stopVoiceNow,
  stopVoiceQueue,
  useBrowserVoice,
} from "./voice-in-browser.js";
import { mountVoicePicker } from "./voice-picker.js";
import { setVoiceVolumePercent, VOICE_VOLUME_KEY } from "./voice-volume.js";

const SPAIN = { gender: "female", lang: "es-ES" } as const;
type Voice = SpeechSynthesisVoice;
const voices = (browser: "macChrome" | "winChrome" | "androidChrome"): Voice[] =>
  (lists[browser] as Array<[string, string, boolean]>).map(([name, lang, localService]) => ({
    name,
    lang,
    localService,
    voiceURI: name,
    default: false,
  }));

class FakeUtterance {
  voice: Voice | null = null;
  lang = "";
  rate = 1;
  pitch = 1;
  volume = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onboundary: ((e: { charIndex: number }) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  constructor(public text: string) {}
}

/**
 * Speaks 14 letters a second. Like Chrome: a speak() within 100 ms of a cancel() is lost; a network voice goes quiet after
 * 14 s with no event, and reports no words; a cancelled line still sends an error event, late.
 */
class FakeSynth extends EventTarget {
  list: Voice[] = [];
  spoken: FakeUtterance[] = [];
  now: FakeUtterance | null = null;
  timers: Array<ReturnType<typeof setTimeout>> = [];
  cancelledAt = -Infinity;
  deaf = new Set<string>(); // voices that never make a sound
  getVoices() {
    return this.list;
  }
  speak(u: FakeUtterance) {
    if (performance.now() - this.cancelledAt < 100) {
      return;
    }
    if (this.now) {
      throw new Error("two lines at once");
    }
    this.spoken.push(u);
    this.now = u;
    if (this.deaf.has(u.voice?.name ?? "")) {
      return;
    }
    const perLetter = 1000 / (14 * u.rate);
    const local = u.voice?.localService !== false;
    const at = (ms: number, f: () => void) => this.timers.push(setTimeout(f, ms));
    at(5, () => u.onstart?.());
    if (local) {
      for (const w of u.text.matchAll(/\S+/g)) {
        at(5 + w.index * perLetter, () => u.onboundary?.({ charIndex: w.index }));
      }
    }
    const ms = 5 + u.text.length * perLetter;
    if (local || ms < 14_000) {
      at(ms, () => {
        this.now = null;
        u.onend?.();
      });
    }
  }
  cancel() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.cancelledAt = performance.now();
    const u = this.now;
    this.now = null;
    if (u) {
      setTimeout(() => u.onerror?.({ error: "interrupted" }), 30);
    }
  }
  texts() {
    return this.spoken.map((u) => u.text);
  }
}

let synth: FakeSynth;
let stopPolling: (() => void) | null = null;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let hour = 0;
beforeEach(() => {
  // A page's clock never goes back, and the fake one starts at 0 in each test: run performance.now() on from test to test.
  vi.useFakeTimers({ now: ++hour * 3_600_000 });
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  localStorage.clear();
  synth = new FakeSynth();
  synth.list = voices("macChrome");
  vi.stubGlobal("speechSynthesis", synth);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  useBrowserVoice(SPAIN);
});
afterEach(() => {
  stopPolling?.();
  stopPolling = null;
  stopVoiceNow();
  useBrowserVoice(null);
  setVoiceRate(1);
  localStorage.removeItem(VOICE_VOLUME_KEY);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("one line", () => {
  it("is said in the voice of its language, at normal pitch and speed", async () => {
    setVoiceRate(1.6); // the speed is for a selection read aloud, not for an answer's line
    void speakWithBrowserVoice("Ya tienes la cita. 🎉");
    await pass(3000);
    void speakWithBrowserVoice("T'he deixat el document a la carpeta.");
    await pass(5000);
    expect(synth.spoken.map((u) => [u.text, u.voice?.name, u.lang, u.rate, u.pitch])).toEqual([
      ["Ya tienes la cita.", "Mónica", "es-ES", 1, 1],
      ["T'he deixat el document a la carpeta.", "Montse", "ca-ES", 1, 1],
    ]);
  });

  it("a long one goes out in sentences, so a network voice never reaches its 14 seconds", async () => {
    const sentence = "Esta es una frase de prueba que dura unos cuantos segundos al leerla. ";
    let over = false;
    void speakWithBrowserVoice(sentence.repeat(8)).then(() => (over = true));
    await pass(45_000);
    expect(synth.texts().join("")).toBe(sentence.repeat(8).trim());
    expect(Math.max(...synth.texts().map((t) => t.length))).toBeLessThanOrEqual(160);
    expect(over).toBe(true);
  });

  it("a voice that goes quiet with no event does not hold the line for ever", async () => {
    synth.list = voices("macChrome").filter((v) => v.name === "Google español de Estados Unidos");
    const real = synth.speak.bind(synth);
    let first = true;
    synth.speak = (u) => {
      real(u);
      if (first) {
        first = false;
        synth.timers.slice(1).forEach(clearTimeout); // it starts, and its end never comes
      }
    };
    let over = false;
    const line = `${"Primera frase de la respuesta que se corta a medias sin avisar a nadie. ".repeat(2)}Segunda frase, la que viene después.`;
    void speakWithBrowserVoice(line).then(() => (over = true));
    await pass(40_000);
    expect(synth.texts()).toHaveLength(2);
    expect(over).toBe(true);
  });

  it("a network voice that makes no sound is given up for one on this device", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    useBrowserVoice({ gender: "female", lang: "es-US" }); // where Google's network voice comes first
    synth.deaf.add("Google español de Estados Unidos");
    let over = false;
    void speakWithBrowserVoice("Ya tienes la cita.").then(() => (over = true));
    await pass(13_000);
    expect(synth.spoken.map((u) => u.voice?.name)).toEqual([
      "Google español de Estados Unidos",
      "Mónica",
    ]);
    expect(over).toBe(true);
    error.mockRestore();
  });

  it("the voices that load late are waited for; a browser that lists none still speaks", async () => {
    synth.list = [];
    void speakWithBrowserVoice("Ya tienes la cita.");
    await pass(500);
    expect(synth.spoken).toHaveLength(0);
    synth.list = voices("androidChrome");
    synth.dispatchEvent(new Event("voiceschanged"));
    await pass(2000);
    expect(synth.spoken.map((u) => [u.voice?.name, u.lang])).toEqual([["español España", "es-ES"]]);
    synth.list = [];
    void speakWithBrowserVoice("Ya tienes otra cita.");
    await pass(4000);
    expect(synth.spoken.slice(1).map((u) => [u.voice, u.lang])).toEqual([[null, "es"]]);
  });

  it("nothing is asked of the gateway, and no voice worker starts", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    vi.stubGlobal("Worker", asked);
    prepareInBrowser("Siguiente párrafo.");
    void speakText("Ya tienes la cita.");
    await pass(3000);
    expect(synth.texts()).toEqual(["Ya tienes la cita."]);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe("the buttons", () => {
  const TEXT = "Uno dos tres cuatro cinco seis siete ocho nueve diez.";
  it("stop ends it at once", async () => {
    let over = false;
    void speakWithBrowserVoice(TEXT).then(() => (over = true));
    await pass(1000);
    stopVoiceNow();
    await pass(0);
    expect([over, synth.now]).toEqual([true, null]);
    await pass(5000);
    expect(synth.spoken).toHaveLength(1);
  });

  it("stop then a new line: the new one is heard (Chrome loses a speak right after a cancel)", async () => {
    void speakWithBrowserVoice(TEXT);
    await pass(1000);
    stopVoiceNow();
    void speakWithBrowserVoice("Otra respuesta.");
    await pass(200);
    expect(synth.texts()).toEqual([TEXT, "Otra respuesta."]);
  });

  it("pause holds the place and play goes on a word back", async () => {
    chooseVoice("es", voices("macChrome").find((v) => v.name === "Mónica")!);
    let over = false;
    void speakWithBrowserVoice(TEXT).then(() => (over = true));
    await pass(1500); // 21 letters in: "cinco" has begun
    expect(pauseVoiceNow()).toBe(true);
    expect(pauseVoiceNow()).toBe(false);
    await pass(60_000);
    expect([synth.spoken.length, over]).toEqual([1, false]);
    expect(resumeVoiceNow()).toBe(true);
    await pass(200);
    expect(synth.texts()[1]).toBe("cuatro cinco seis siete ocho nueve diez.");
    await pass(5000);
    expect(over).toBe(true);
    expect(resumeVoiceNow()).toBe(false);
  });

  it("volume and speed take effect on what is being read, once they settle", async () => {
    chooseVoice("es", voices("macChrome").find((v) => v.name === "Mónica")!);
    void speakText(TEXT); // a selection read aloud
    await pass(1500);
    for (const p of [80, 60, 40]) {
      setVoiceVolumePercent(p);
      await pass(150);
    }
    await pass(300);
    setVoiceRate(1.4);
    await pass(400);
    expect(synth.spoken.map((u) => [u.volume, u.rate])).toEqual([
      [1, 1],
      [0.4, 1],
      [0.4, 1.4],
    ]);
  });
});

const final = (session: string, run: string, text: string, more: object = {}) => ({
  state: "final",
  sessionKey: session,
  runId: run,
  message: { role: "assistant", content: [{ type: "text", text }] },
  ...more,
});

describe("which answers are spoken", () => {
  it("only an answer that ends: no delta, no abort, no prompt, no reflection", () => {
    const ok = final("agent:main:tinker:a", "r1", "**Ada:** *Hecho.*");
    expect(finishedAnswer(ok)).toEqual({
      session: "agent:main:tinker:a",
      run: "r1",
      text: "**Ada:** *Hecho.*",
    });
    for (const no of [
      null,
      { ...ok, state: "delta" },
      { ...ok, state: "aborted" },
      { ...ok, state: "error" },
      { ...ok, runId: "fractal-r1" },
      { ...ok, sessionKey: "agent:main:tinker:a:fractal:r1" },
      { ...ok, message: undefined },
      { ...ok, message: { role: "user", content: "**Ada:** *Hecho.*" } },
    ]) {
      expect(finishedAnswer(no)).toBeNull();
    }
  });
  it("a reflection at an answer's foot is left out", () => {
    const text = "**Ada:** *Hecho.*\n\nYa está.\n\n**🌿 FRACTAL:** *algo*\n\n**Ada:** *Pienso.*";
    expect(finishedAnswer(final("tinker:a", "r1", text))?.text).toBe(
      "**Ada:** *Hecho.*\n\nYa está.\n",
    );
  });
});

describe("what is purple on the page is what is spoken", () => {
  // app.ts is a browser entry with no harness: its two voice rules and the reader of their result are lifted out.
  const file = ["tinker-ui/src", "src"]
    .map((d) => join(process.cwd(), d, "app.ts"))
    .find(existsSync);
  const app = readFileSync(file!, "utf8");
  const between = (from: string, to: string) => {
    const start = app.indexOf(from);
    const end = app.indexOf(to, start);
    expect([start > 0, end > start], from).toEqual([true, true]);
    return app.slice(start, end);
  };
  const rules = between(
    "const voiceName = voiceSpeakerName",
    "// FORK 2026-06-10 (amygdala retirement)",
  );
  const purple = new Function(
    "parser",
    "voiceSpeakerName",
    `return (text) => {
      let h = parser.render(text); ${rules};
      const template = document.createElement("template");
      template.innerHTML = h;
      return [...template.content.querySelectorAll(".jarvis-voice")].map((e) => e.textContent);
    };`,
  )(new MarkdownIt({ html: false, linkify: true, breaks: true }), "Ada B.") as (
    text: string,
  ) => string[];

  it.each([
    ["**Ada B.:** *Ya tienes la cita.*\n\nEs el martes.", ["Ya tienes la cita."]],
    ["**Ada B.:** *Dos\nrenglones.*", ["Dos\nrenglones."]],
    [
      "**Ada B.:** *Mira `nota.md` & ya.*\n\nTexto.\n\n**Ada B.:** *Fin.*",
      ["Mira nota.md & ya.", "Fin."],
    ],
    ["**Otra:** *No es su voz.* Y `**Ada B.:** *tampoco*`.", []],
    ["Una respuesta sin línea.", []],
  ])("%j", (text, said) => {
    expect(purple(text)).toEqual(said);
  });
});

describe("the queue, fed by this page's answers", () => {
  let open: string;
  let focused: boolean;
  let allowed: boolean;
  let name: string;
  let highlighted: Array<string | null>;
  const purple = (text: string) =>
    [...text.matchAll(new RegExp(String.raw`\*\*${name}:\*\* \*([^*]+)\*`, "g"))].map((m) => m[1]);
  const page = () => createAnswerLines({ name: () => name, purple });
  const run = (answers: ReturnType<typeof page>) =>
    startVoicePolling({
      base: "/tinker",
      activeSession: () => open,
      focused: () => focused,
      enabled: () => allowed,
      fetchImpl: answers.recent,
      markHeard: answers.claim,
      play: (_u, text) => speakWithBrowserVoice(text ?? ""),
      onLine: (l) => highlighted.push(l?.text ?? null),
      gapMs: 400,
    });
  const arrive = (answers: ReturnType<typeof page>, event: object) => {
    if (answers.note(event)) {
      nudgeVoice();
    }
  };
  beforeEach(() => {
    open = "agent:main:tinker:a";
    focused = true;
    allowed = true;
    name = "Ada";
    highlighted = [];
  });

  it("a new answer in the chat on screen is said once, at once, though its final comes twice", async () => {
    const answers = page();
    stopPolling = run(answers);
    await pass(100);
    arrive(answers, final(open, "r1", "**Ada:** *Hecho.* Miro algo."));
    await pass(150);
    expect(synth.texts()).toEqual(["Hecho."]);
    expect(highlighted).toEqual(["Hecho."]);
    arrive(
      answers,
      final(
        open,
        "r1",
        "**Ada:**  *Hecho.*  Miro algo.\n\n**Ada:** *Ya lo tengo.*".replace("  ", " "),
      ),
    );
    await pass(5000);
    expect(synth.texts()).toEqual(["Hecho.", "Ya lo tengo."]);
    expect(highlighted.at(-1)).toBeNull();
  });

  it("a browser that keeps nothing still says it once", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    const answers = page();
    stopPolling = run(answers);
    await pass(100);
    arrive(answers, final(open, "r1", "**Ada:** *Hecho.*"));
    arrive(answers, final(open, "r1", "**Ada:** *Hecho.*"));
    await pass(8000);
    expect(synth.texts()).toEqual(["Hecho."]);
    expect(error).toHaveBeenCalled();
  });

  it("another chat's line waits until that chat is opened", async () => {
    const answers = page();
    stopPolling = run(answers);
    await pass(100);
    arrive(answers, final("agent:main:tinker:b", "r1", "**Ada:** *En la otra.*"));
    await pass(10_000);
    expect(synth.spoken).toHaveLength(0);
    open = "agent:main:tinker:b";
    nudgeVoice();
    await pass(150);
    expect(synth.texts()).toEqual(["En la otra."]);
  });

  it("the agent's name may arrive after the answer", async () => {
    name = "Jarvis";
    const answers = page();
    stopPolling = run(answers);
    await pass(100);
    arrive(answers, final(open, "r1", "**Ada:** *Hecho.*"));
    await pass(3000);
    expect(synth.spoken).toHaveLength(0);
    name = "Ada";
    await pass(3000);
    expect(synth.texts()).toEqual(["Hecho."]);
  });

  it("until the first gesture nothing is said; then each chat's newest line only", async () => {
    allowed = false;
    const answers = page();
    stopPolling = run(answers);
    await pass(100);
    arrive(answers, final(open, "r1", "**Ada:** *Primera.*"));
    arrive(answers, final("agent:main:tinker:b", "r2", "**Ada:** *En la otra.*"));
    arrive(answers, final(open, "r3", "**Ada:** *Segunda.*"));
    await pass(5000);
    expect(synth.spoken).toHaveLength(0);
    allowed = true;
    answers.keepNewest();
    nudgeVoice();
    await pass(5000);
    expect(synth.texts()).toEqual(["Segunda."]);
    open = "agent:main:tinker:b";
    nudgeVoice();
    await pass(1000);
    expect(synth.texts()).toEqual(["Segunda.", "En la otra."]);
  });

  it("a second window of this browser does not repeat a line the first one said", async () => {
    const one = page();
    const two = page();
    for (const w of [one, two]) {
      w.note(final(open, "r1", "**Ada:** *Hecho.*"));
    }
    const idOf = async (w: ReturnType<typeof page>) => {
      const body = (await (await w.recent("")).json()) as { lines: Array<{ id: string }> };
      return body.lines[0].id;
    };
    const [a, b] = [await idOf(one), await idOf(two)];
    expect(await one.claim([a])).toEqual({ already: [] });
    expect(await two.claim([b])).toEqual({ already: [b] });
    stopPolling = run(two);
    await pass(3000);
    expect(synth.spoken).toHaveLength(0);
    // the same words in another answer are another line
    arrive(two, final(open, "r2", "**Ada:** *Hecho.*"));
    await pass(1000);
    expect(synth.texts()).toEqual(["Hecho."]);
  });

  it("⏹ ends the line and drops the chat's other waiting ones", async () => {
    const answers = page();
    stopPolling = run(answers);
    await pass(100);
    arrive(answers, final(open, "r1", "**Ada:** *Una línea algo larga para cortarla.*"));
    arrive(answers, final(open, "r2", "**Ada:** *Otra.*"));
    await pass(500);
    stopVoiceQueue();
    await pass(10_000);
    expect(synth.texts()).toEqual(["Una línea algo larga para cortarla."]);
    expect(highlighted.at(-1)).toBeNull();
  });
});

// 2026-12-21 (bug id browser-voice-unfed): the queue as app.ts sets it up on a hosted install without areas: strict (one
// line of the exact chat on screen), fed by this page's answers. The lines file is never asked for.
describe("a hosted install: the strict queue, fed by this page's answers", () => {
  const A = "agent:main:tinker:a";
  const B = "agent:main:tinker:b";
  let open: string;
  let focused: boolean;
  let on: boolean;
  let areas: boolean;
  let lit: Array<string | null>;
  const gate = {
    fresh: () => false, // nobody has touched the page for longer than the gate lasts
    typing: () => true,
    presentAt: () => false,
    presentSince: () => Number.POSITIVE_INFINITY,
    onChange: () => () => undefined,
  };
  const start = () => {
    const answers = createAnswerLines({
      name: () => "Ada",
      purple: (t) => [...t.matchAll(/\*\*Ada:\*\* \*([^*]+)\*/g)].map((m) => m[1]),
      session: (key) => (open.endsWith(`:${key}`) ? open : key),
      listening: () => on,
      newestOnly: () => !areas,
    });
    stopPolling = startVoicePolling({
      base: "/tinker",
      activeSession: () => open,
      focused: () => focused,
      enabled: () => on,
      fetchImpl: answers.recent,
      markHeard: answers.claim,
      strictLine: (l) => l.session === open,
      presence: openChatPresence(gate, () => !areas),
      play: (_u, text, guard) => speakWithBrowserVoice(text ?? "", false, undefined, guard),
      onLine: (l) => lit.push(l?.text ?? null),
    });
    return (chat: string, run: string, line: string) => {
      if (answers.note(final(chat, run, `**Ada:** *${line}*`))) {
        nudgeVoice();
      }
    };
  };
  beforeEach(() => {
    open = A;
    focused = true;
    on = true;
    areas = false;
    lit = [];
  });

  it("the open chat's finished answer is said once, to a reader who only waits", async () => {
    const arrive = start();
    await pass(60_000);
    arrive(A, "r1", "Hecho.");
    arrive(A, "r1", "Hecho.");
    await pass(5000);
    expect(synth.texts()).toEqual(["Hecho."]);
    expect(lit).toEqual(["Hecho.", null]);
  });

  it("an event that names the chat by its short key is the open chat's", async () => {
    const arrive = start();
    await pass(100);
    arrive("tinker:a", "r1", "Hecho.");
    await pass(3000);
    expect(synth.texts()).toEqual(["Hecho."]);
  });

  it("another chat's answer is never said, not even when that chat is opened", async () => {
    const arrive = start();
    await pass(100);
    arrive(B, "r1", "En la otra.");
    await pass(3000);
    open = B;
    nudgeVoice();
    await pass(5000);
    expect(synth.spoken).toHaveLength(0);
  });

  it("blur cuts the voice, and coming back reads nothing: not that line, not one that ended meanwhile", async () => {
    const arrive = start();
    await pass(100);
    arrive(A, "r1", "Una línea algo larga para cortarla.");
    await pass(300);
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(lit.at(-1)).toBeNull();
    arrive(A, "r2", "Mientras no estabas.");
    await pass(5000);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    await pass(5000);
    expect(synth.texts()).toEqual(["Una línea algo larga para cortarla."]);
  });

  it("an answer that ends while the voice is off is not read when it is on again", async () => {
    const arrive = start();
    await pass(100);
    on = false;
    arrive(A, "r1", "En silencio.");
    await pass(3000);
    on = true;
    await pass(5000);
    expect(synth.spoken).toHaveLength(0);
  });

  it("the newest answer takes the place of one still waiting", async () => {
    const arrive = start();
    await pass(100);
    arrive(A, "r1", "Una línea algo larga para que las otras esperen.");
    await pass(300);
    arrive(A, "r2", "La segunda.");
    arrive(A, "r3", "La tercera.");
    await pass(10_000);
    expect(synth.texts()).toEqual([
      "Una línea algo larga para que las otras esperen.",
      "La tercera.",
    ]);
  });

  it("with areas on the presence gate holds, as in a mega-chat", async () => {
    areas = true;
    const arrive = start();
    await pass(100);
    arrive(A, "r1", "Hecho.");
    await pass(5000);
    expect(synth.spoken).toHaveLength(0);
  });
});

describe("the picker", () => {
  const draw = (setting: { gender: "female" | "male"; lang: string } = SPAIN) => {
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    mountVoicePicker(host, setting);
    return host;
  };
  const select = (host: HTMLElement, lang: string) =>
    host.querySelector<HTMLSelectElement>(`select[data-lang="${lang}"]`);

  it("offers the voices that suit each language, and keeps the choice in this browser", async () => {
    const host = draw();
    const es = select(host, "es")!;
    expect([...es.options].map((o) => o.text)).toEqual([
      "Best one (Mónica)",
      "Mónica · es-ES",
      "Google español de Estados Unidos · es-US",
      "Paulina · es-MX",
    ]);
    es.selectedIndex = 3;
    es.dispatchEvent(new Event("change"));
    host.querySelector<HTMLButtonElement>('button[data-lang="es"]')!.click();
    await pass(300);
    expect(synth.spoken.map((u) => [u.text, u.voice?.name])).toEqual([
      ["Hola, esta es mi voz. Así sonará cada respuesta.", "Paulina"],
    ]);
    expect(select(draw(), "es")!.selectedOptions[0].text).toBe("Paulina · es-MX"); // after a reload
    es.selectedIndex = 0;
    es.dispatchEvent(new Event("change"));
    expect(localStorage.getItem("tinker.browserVoice")).toBe("{}");
  });

  it("says what the browser cannot give", () => {
    synth.list = voices("macChrome").filter(
      (v) => !["Montse", "Mónica", "Paulina"].includes(v.name),
    );
    synth.list = synth.list.filter((v) => v.lang !== "es-US");
    const host = draw();
    expect(host.textContent).toContain(
      "This browser has no woman's voice in Spanish; this is the best one it has.",
    );
    expect(select(host, "es")!.options[1].text).toBe("Google español · es-ES");
    expect(host.textContent).toContain(
      "No Catalan voice in this browser: the Spanish one reads it.",
    );
    synth.list = voices("androidChrome");
    synth.dispatchEvent(new Event("voiceschanged"));
    expect(host.textContent).toContain(
      "This browser does not say whether this is a woman's voice.",
    );
  });

  it("a browser with no speech says so", () => {
    vi.stubGlobal("speechSynthesis", undefined);
    expect(draw().textContent).toBe("This browser cannot speak, so answers stay silent here.");
  });
});
