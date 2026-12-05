import { describe, expect, it } from "vitest";
import lists from "./__fixtures__/browser-voices.json";
import {
  lineLang,
  nextPiece,
  pickVoice,
  pieceChars,
  plainForSpeech,
  rankVoices,
  readBrowserVoiceSetting,
  voiceGender,
  type VoiceInfo,
  voiceKey,
} from "./voice-pick.js";

type Row = [string, string, boolean];
const voicesOf = (browser: Exclude<keyof typeof lists, "_source">): VoiceInfo[] =>
  (lists[browser] as Row[]).map(([name, lang, localService]) => ({
    name,
    lang,
    localService,
    voiceURI: name,
  }));
const SPAIN = { gender: "female", lang: "es-ES" } as const;
const picked = (
  browser: Exclude<keyof typeof lists, "_source">,
  lang: string,
  setting: { gender: "female" | "male"; lang: string } = SPAIN,
) => {
  const p = pickVoice(voicesOf(browser), lang, setting);
  return p && [p.voice.name, p.gender];
};

describe("the install's setting", () => {
  it("is null unless the engine is the browser", () => {
    for (const raw of [undefined, null, {}, { engine: "gateway", lang: "es-ES" }, "browser"]) {
      expect(readBrowserVoiceSetting(raw)).toBeNull();
    }
  });
  it("falls back to a woman's voice and the browser's language", () => {
    expect(readBrowserVoiceSetting({ engine: "browser" }, "ca-ES")).toEqual({
      gender: "female",
      lang: "ca-ES",
    });
    expect(
      readBrowserVoiceSetting({ engine: "browser", gender: "male", lang: "es_ES" }, "en-US"),
    ).toEqual({ gender: "male", lang: "es-ES" });
  });
});

describe("the language of a spoken line", () => {
  const lines: Array<[string, string]> = [
    ["es", "Hecho, ya está."],
    ["es", "Buenos días, ¿en qué te ayudo hoy?"],
    ["es", "Listo: la cita queda para el jueves a las diez."],
    ["es", "He mirado tu correo y hay tres mensajes sin leer, uno urgente."],
    ["es", "No encuentro esa factura, dime el proveedor."],
    ["es", "Perfecto, lo guardo."],
    ["es", "Claro que sí."],
    ["es", "El build ya está en producción y el test pasa."],
    ["ca", "Fet, ja està."],
    ["ca", "Bon dia, en què et puc ajudar avui?"],
    ["ca", "Ja tens la cita feta per dijous a les deu."],
    ["ca", "He mirat el teu correu i hi ha tres missatges sense llegir."],
    ["ca", "T'he deixat el document a la carpeta de sempre."],
    ["ca", "No trobo aquesta factura, digues-me el proveïdor."],
    ["ca", "Perfecte, ho guardo."],
    ["ca", "És clar que sí."],
    ["ca", "Tens reunió demà a les 9:30 amb l'equip de vendes."],
    ["en", "Done, it's live."],
    ["en", "Good morning, how can I help you today?"],
    ["en", "I left the document in the usual folder."],
    ["en", "I can't find that invoice, tell me the supplier."],
    ["en", "All set."],
    ["en", "Sure thing."],
    ["en", "Three unread messages, one urgent."],
  ];
  it.each(lines)("%s: %s", (lang, text) => {
    // Whatever the install's own language is, the line's words decide.
    expect([lineLang(text, "es-ES"), lineLang(text, "en-US")]).toEqual([lang, lang]);
  });
  it("a line that says nothing about its language is in the install's", () => {
    expect(lineLang("OK", "es-ES")).toBe("es");
    expect(lineLang("OK", "ca-ES")).toBe("ca");
    expect(lineLang("12:30", "en_GB")).toBe("en");
  });
  it("an agent set to a fourth language keeps it, unless the line is plainly one of the three", () => {
    expect(lineLang("Das war in der Datei, sie ist da.", "de-DE")).toBe("de");
    expect(lineLang("Your appointment is set for Thursday at ten.", "de-DE")).toBe("en");
  });
});

describe("the voice for a line", () => {
  it("macOS Chrome: Google's man from Spain loses to a woman's voice", () => {
    expect(picked("macChrome", "es")).toEqual(["Mónica", "yes"]);
    expect(picked("macChrome", "ca")).toEqual(["Montse", "yes"]);
    expect(picked("macChrome", "en")).toEqual(["Google US English", "yes"]);
    expect(picked("macChrome", "es", { gender: "male", lang: "es-ES" })).toEqual([
      "Google español",
      "yes",
    ]);
  });
  it("macOS: a downloaded Enhanced or Premium voice comes before Google's", () => {
    const more = [
      ...voicesOf("macChrome"),
      { name: "Mónica (Enhanced)", lang: "es-ES", voiceURI: "m2", localService: true },
      { name: "Montse (Premium)", lang: "ca-ES", voiceURI: "m3", localService: true },
    ];
    expect(pickVoice(more, "es", SPAIN)?.voice.name).toBe("Mónica (Enhanced)");
    expect(pickVoice(more, "ca", SPAIN)?.voice.name).toBe("Montse (Premium)");
  });
  it("macOS order for Spanish: women by region and quality, then men; no effects, no Eloquence", () => {
    expect(rankVoices(voicesOf("macChrome"), "es-ES", "female").map((v) => v.name)).toEqual([
      "Mónica",
      "Google español de Estados Unidos",
      "Paulina",
      "Google español",
      "Jorge",
      "Juan",
    ]);
    const english = rankVoices(voicesOf("macChrome"), "en-US", "female").map((v) => v.name);
    expect(english).toEqual([
      "Google US English",
      "Samantha",
      "Google UK English Female",
      "Karen",
      "Moira",
      "Tessa",
      "Google UK English Male",
      "Daniel",
      "Rishi",
    ]);
  });
  it("Windows Chrome and Edge", () => {
    expect(picked("winChrome", "es")).toEqual(["Microsoft Helena - Spanish (Spain)", "yes"]);
    expect(rankVoices(voicesOf("winChrome"), "es-ES", "female").map((v) => v.name)).toEqual([
      "Microsoft Helena - Spanish (Spain)",
      "Google español de Estados Unidos",
      "Google español",
      "Microsoft Pablo - Spanish (Spain)",
    ]);
    expect(picked("winEdge", "es")).toEqual([
      "Microsoft Elvira Online (Natural) - Spanish (Spain)",
      "yes",
    ]);
    expect(picked("winEdge", "ca")).toEqual(["Microsoft Joana Online (Natural) - Catalan", "yes"]);
    expect(picked("winEdge", "en")?.[0]).toContain("EmmaMultilingual");
    expect(picked("winEdge", "es", { gender: "female", lang: "es-MX" })?.[0]).toContain("Dalia");
  });
  it("Android: the list names languages, not voices, and the gender is not known", () => {
    expect(picked("androidChrome", "es")).toEqual(["español España", "unknown"]);
    expect(picked("androidChrome", "ca")).toEqual(["catalán España", "unknown"]);
    expect(picked("androidFirefox", "es")).toEqual(["Spanish (Spain)", "yes"]);
    expect(picked("chromeOs", "es")).toEqual(["Google español 1 (Natural)", "yes"]);
    expect(picked("chromeOs", "ca")?.[0]).toContain("ca-es-x-caf-network"); // never eSpeak
  });
  it("no voice in the line's language: the install's language reads it", () => {
    expect(pickVoice(voicesOf("winChrome"), "ca", SPAIN)).toMatchObject({
      voice: { name: "Microsoft Helena - Spanish (Spain)" },
      lang: "es",
    });
    expect(pickVoice(voicesOf("winChrome"), "ca", { gender: "female", lang: "ca-ES" })).toBeNull();
    expect(pickVoice([], "es", SPAIN)).toBeNull();
  });
  it("no woman's voice in the language: the best there is, and it says so", () => {
    const men = voicesOf("macChrome").filter((v) => voiceGender(v) === "male");
    expect(pickVoice(men, "es", SPAIN)).toMatchObject({
      voice: { name: "Google español" },
      gender: "no",
    });
  });
  it("the reader's own choice wins for its language, and is forgotten when the voice is gone", () => {
    const voices = voicesOf("macChrome");
    const monica = voices.find((v) => v.name === "Mónica")!;
    const chosen = { es: voiceKey(monica) };
    expect(pickVoice(voices, "es", SPAIN, { chosen })?.voice.name).toBe("Mónica");
    expect(pickVoice(voices, "ca", SPAIN, { chosen })?.voice.name).toBe("Montse");
    expect(
      pickVoice(
        voices.filter((v) => v !== monica),
        "es",
        SPAIN,
        { chosen },
      )?.voice.name,
    ).toBe("Google español de Estados Unidos");
  });
  it("after a network voice failed, one on this device", () => {
    expect(pickVoice(voicesOf("macChrome"), "es", SPAIN, { localOnly: true })?.voice.name).toBe(
      "Mónica",
    );
  });
});

describe("cutting a long line", () => {
  const pieces = (text: string, max: number) => {
    const out: string[] = [];
    for (let at = 0; at < text.length; at += out.at(-1)!.length) {
      out.push(nextPiece(text, at, max));
    }
    return out;
  };
  it("goes by whole sentences and loses no letter", () => {
    const text =
      "He mirado la factura del 3.5 por ciento. Falta un dato; pídelo hoy. ¿Lo hago yo? Dime algo antes de las diez.";
    const cut = pieces(text, 60);
    expect(cut).toEqual([
      "He mirado la factura del 3.5 por ciento. ",
      "Falta un dato; pídelo hoy. ¿Lo hago yo? ",
      "Dime algo antes de las diez.",
    ]);
    expect(cut.join("")).toBe(text);
  });
  it("a sentence longer than a piece is cut at a comma, else at a space, else anywhere", () => {
    expect(pieces("uno dos tres, cuatro cinco seis siete ocho", 20)).toEqual([
      "uno dos tres, ",
      "cuatro cinco seis ",
      "siete ocho",
    ]);
    expect(pieces("x".repeat(45), 20)).toEqual(["x".repeat(20), "x".repeat(20), "x".repeat(5)]);
  });
  it("slower speech gets shorter pieces, so none reaches Chrome's 14 seconds", () => {
    for (const rate of [0.5, 0.8, 1, 1.5, 2]) {
      expect(pieceChars(rate) / (14 * rate)).toBeLessThan(13); // 14 letters a second at normal speed
    }
  });
});

it("markup signs are taken out: Edge's natural voices stop at them", () => {
  expect(plainForSpeech("Ventas & compras <hoy>", "es")).toBe("Ventas y compras hoy");
  expect(plainForSpeech("R&D", "en")).toBe("R and D");
});
