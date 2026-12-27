// FORK 2026-12-03 (need: a hosted agent has no speaker and no voice script, so the reader's own browser speaks its
// purple line). The pure half: which language a line is in, which of the browser's voices suits it, and where a long
// line is cut. No DOM and no speech here; voice-speech.ts plays, voice-in-browser.ts queues.
//
// A browser says nothing about a voice but its name and language. The names, their gender and the voices to leave
// out come from the Readium Speech voice lists (github.com/readium/speech, json/{es,ca,en}.json and json/filters/,
// BSD-3-Clause), read 2026-12-03. Not obvious from the names: "Google español" (Spain) is a man, and Google's woman
// in Spanish is "Google español de Estados Unidos".

export type VoiceGender = "female" | "male";
/** The install's choice (tinkerclaw-tinker plugin config `voice`), as the page was handed it. */
export type BrowserVoiceSetting = { gender: VoiceGender; lang: string };
/** What the Web Speech API tells about a voice. */
export type VoiceInfo = Pick<SpeechSynthesisVoice, "name" | "lang" | "voiceURI" | "localService">;

/** The setting when this install speaks through the browser; null = the gateway's voice, as before. */
export function readBrowserVoiceSetting(
  raw: unknown,
  pageLang = "en-US",
): BrowserVoiceSetting | null {
  const v = raw as { engine?: unknown; gender?: unknown; lang?: unknown } | null | undefined;
  if (v?.engine !== "browser") {
    return null;
  }
  const lang = typeof v.lang === "string" && v.lang.trim() ? v.lang.trim() : pageLang;
  return { gender: v.gender === "male" ? "male" : "female", lang: lang.replace(/_/g, "-") };
}

const THREE_LETTER: Record<string, string> = { spa: "es", cat: "ca", eng: "en" }; // Firefox on Android
/** "es_ES", "es-ES", "spa-ESP-f000" → "es". */
export function baseLang(tag: string): string {
  const head = tag.toLowerCase().split(/[-_]/)[0] ?? "";
  return THREE_LETTER[head] ?? head;
}
function regionOf(tag: string): string {
  return (tag.split(/[-_]/)[1] ?? "").toUpperCase().slice(0, 2);
}

// ── The language of a line ──
// src/shared/thalamus-fresh-points.ts guessLanguage needs six words and reads short Catalan as Spanish (measured
// 2026-12-03: 12 of 28 spoken lines right). A spoken line is short, so this one also reads spelling, and counts words
// the other two languages do not share.
const ONLY: Record<"es" | "ca" | "en", ReadonlySet<string>> = {
  es: new Set(
    "los las y con por pero está están estoy este esto ese eso ahora muy más también hecho hecha hoy ayer mañana lo le les tu tus hay queda quedan listo lista nada algo cómo cuándo dónde porque sin hasta desde buenos buenas días gracias tienes tengo puedo puedes quieres claro vale dime ya son uno cuatro correo mi".split(
      " ",
    ),
  ),
  ca: new Set(
    "els les i amb per però és són aquest aquesta això ara molt més també fet feta avui ahir demà ho li teu teva meu meva hi llest llesta res com què quan perquè sense fins bon bona dia gràcies tens tinc puc pots vols clar digues ja sóc soc dels quatre correu em et".split(
      " ",
    ),
  ),
  en: new Set(
    "the and is are was were to of it you your my with for on at this that have has done not can we what how when where ready all set sure today tomorrow yes one two three from there here now good hello thanks thing unread".split(
      " ",
    ),
  ),
};
/** Spanish and Catalan alike: they only keep such a line from being read as English. */
const IBERIAN = new Set("el la de del que en un una es se al te si tot todo".split(" "));
const MARKS: Array<["es" | "ca" | "en", RegExp, number]> = [
  ["es", /[ñ¿¡]/g, 3],
  ["es", /(?:ción|sión|dad|[aeiou]r[ée])(?!\p{L})/gu, 1],
  ["es", /á/g, 1],
  ["es", /\p{L}[ai]d[oa]s?(?!\p{L})|\p{L}{2}(?:ie|ue)\p{L}|\p{L}{3}os?(?!\p{L})/gu, 1],
  ["ca", /l·l|[àèòçï]/g, 2],
  ["ca", /(?<!\p{L})[ldtmsn]['’](?=[\p{L}])/gu, 2],
  ["ca", /\p{L}['’](?:n|ls|hi|ho|m|l|t)(?!\p{L})/gu, 1],
  ["ca", /(?:ció|tge|ment)(?!\p{L})/gu, 1],
  ["ca", /(?<!ch)(?<=\p{L}{2})[aiu]t(?!\p{L})|\p{L}(?:eu|ig|ny|itx|itzer)(?!\p{L})|ss|tz/gu, 1],
  ["en", /\p{L}['’](?:s|re|ve|ll|d)(?!\p{L})|n['’]t(?!\p{L})|(?<!\p{L})i['’]m(?!\p{L})/gu, 3],
  ["en", /\p{L}{2}ing(?!\p{L})|(?<!\p{L})th|\p{L}[bcdfgklmnprstvz]ed(?!\p{L})|ee|oo|sh|ck/gu, 1],
];

/**
 * The language of a spoken line: es, ca or en when its words say so, else `fallback`'s language. Spanish and Catalan
 * share most small words, so a tie between them goes to the fallback when it is one of the two.
 */
export function lineLang(text: string, fallback: string): string {
  const home = baseLang(fallback);
  const t = text.toLowerCase();
  const score = { es: 0, ca: 0, en: 0 };
  for (const w of t.match(/[\p{L}·]+/gu) ?? []) {
    for (const l of ["es", "ca", "en"] as const) {
      if (ONLY[l].has(w)) {
        score[l] += 2; // a word of its own says more than an ending
      }
    }
    if (IBERIAN.has(w)) {
      score.es += 1;
      score.ca += 1;
    }
  }
  for (const [l, re, weight] of MARKS) {
    score[l] += (t.match(re)?.length ?? 0) * weight;
  }
  const top = Math.max(score.es, score.ca, score.en);
  // An agent set to a fourth language: a stray "in" or "was" must not turn its line into English.
  if (top < (home in score ? 1 : 5)) {
    return home;
  }
  const best = (["es", "ca", "en"] as const).filter((l) => score[l] === top);
  return best.find((l) => l === home) ?? best[0]; // es before ca: the likelier of the two
}

// ── The voices ──
const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Never used: macOS effects, Apple's Eloquence set and old synthesizers, Chrome OS's eSpeak. */
const NEVER = new Set(
  [
    "albert,bad news,bahh,bells,boing,bubbles,cellos,good news,jester,organ,superstar,trinoids,whisper,wobble,zarvox",
    "deranged,hysterical,pipe organ,princess",
    "malas noticias,campanas,burbujas,violonchelos,buenas noticias,bufon,organo,superestrella,susurro",
    "eddy,flo,grandma,grandpa,abuela,abuelo,jacques,reed,rocko,sandy,shelley,fred,junior,kathy,ralph",
  ]
    .join(",")
    .split(","),
);

const WOMEN = new Set(
  [
    // Spanish and Catalan: Apple, Windows, Edge
    "marisol,monica,angelica,paulina,isabela,francisca,soledad,jimena,helena,laura,sabina,elvira,dalia,elena,sofia",
    "catalina,ximena,salome,maria,belkys,andrea,lorena,paloma,marta,teresa,karla,yolanda,margarita,tania,camila",
    "karina,ramona,valentina,paola,montse,pau,herena,joana",
    // English
    "ava,zoe,allison,nicky,samantha,joelle,kate,stephanie,serena,martha,matilda,karen,catherine,tara,isha,sangeeta",
    "veena,moira,tessa,fiona,victoria,zira,hazel,susan,linda,heera,emma,jenny,aria,michelle,ana,sonia,libby,maisie",
    "natasha,hayley,clara,heather,neerja,emily,leah,yan,asilia,molly,ezinne,rosa,luna,imani",
  ]
    .join(",")
    .split(","),
);
const MEN = new Set(
  [
    "jorge,juan,diego,carlos,pablo,raul,alvaro,tomas,marcelo,lorenzo,gonzalo,manuel,luis,rodrigo,alonso,andres",
    "javier,federico,roberto,mario,alex,victor,emilio,mateo,sebastian,jordi,enric",
    "evan,nathan,tom,aaron,jamie,oliver,daniel,arthur,lee,gordon,aman,rishi,david,mark,george,richard,ravi,sean",
    "andrew,brian,guy,eric,steffan,christopher,roger,ryan,thomas,william,liam,prabhat,connor,luke,sam,chilemba",
    "mitchell,abeo,james,wayne,elimu",
  ]
    .join(",")
    .split(","),
);
/** Google's Android and Chrome OS voices: the three letters after "-x-", or the number after the name. */
const GOOGLE_WOMEN =
  /-x-(?:eea|eec|eee|esc|sfb|caf|tpc|iob|iog|tpf|sfg|gba|gbc|gbg|aua|auc|ena|enc)\b|espanol [124]\b|espanol de estados unidos(?: [12])?(?! ?\d)|us english(?: [1257])?(?! ?\d)|uk english [246]\b|(?:es|ca|en)-[a-z]{2}-language/;
const GOOGLE_MEN =
  /-x-(?:eed|eef|esd|esf|iom|iol|tpd|rjs|gbb|gbd|aub|aud|end|ene)\b|espanol [35]\b|espanol de estados unidos [34]\b|us english [346]\b|uk english [135]\b|^google espanol$/;

/** The bare name: "Microsoft Elvira Online (Natural) - Spanish (Spain)" → "elvira", "Eddy (español (España))" → "eddy". */
function givenName(v: VoiceInfo): string {
  return plain(v.name)
    .replace(/^microsoft /, "")
    .replace(/multilingual\b/, "")
    .replace(/ (?:online|desktop|mobile)\b.*$| [-–(].*$/, "")
    .trim();
}

export function voiceGender(v: VoiceInfo): VoiceGender | null {
  const name = plain(v.name);
  if (/\b(?:female|mujer|dona|femenin[ao])\b/.test(name) || /-f\d{3}$/i.test(v.lang)) {
    return "female";
  }
  if (/\b(?:male|hombre|masculin[ao])\b/.test(name) || /-m\d{3}$/i.test(v.lang)) {
    return "male";
  }
  if (/google|chrome os/.test(name)) {
    return GOOGLE_MEN.test(name) ? "male" : GOOGLE_WOMEN.test(name) ? "female" : null;
  }
  const given = givenName(v);
  return WOMEN.has(given) ? "female" : MEN.has(given) ? "male" : null;
}

/** 3 = made by a neural model or the large download; 2 = Google's, or another network voice; 1 = plain. */
function quality(v: VoiceInfo): number {
  const name = plain(v.name);
  if (/\b(?:natural|neural|premium|enhanced|siri|mejorada|millorada)\b/.test(name)) {
    return 3;
  }
  return !v.localService || /\bgoogle\b/.test(name) ? 2 : 1;
}

const HOME_REGION: Record<string, string> = { es: "ES", ca: "ES", en: "US" };

/** A voice's identity for the saved choice: `voiceURI` alone repeats across languages on Apple devices. */
export function voiceKey(v: VoiceInfo): string {
  return `${v.voiceURI}|${v.lang}`;
}

/**
 * The browser's voices for `lang`, best first: the wanted gender (a voice that does not say comes before the other
 * one), then the region asked for, then quality: a smoother voice from another country is still the wrong accent.
 * Effects and Eloquence voices are left out.
 */
export function rankVoices<V extends VoiceInfo>(
  voices: readonly V[],
  lang: string,
  gender: VoiceGender,
): V[] {
  const base = baseLang(lang);
  const region = regionOf(lang) || HOME_REGION[base] || "";
  const seen = new Set<string>();
  const score = (v: V) => {
    const g = voiceGender(v);
    return (
      (g === gender ? 2 : g === null ? 1 : 0) * 100 +
      (regionOf(v.lang) === region ? 50 : 0) +
      quality(v) * 10 +
      (v.localService ? 0 : 1)
    );
  };
  return voices
    .filter((v) => {
      const key = voiceKey(v);
      const ok =
        baseLang(v.lang) === base &&
        !NEVER.has(givenName(v)) &&
        !/^espeak/i.test(v.name) &&
        !seen.has(key);
      seen.add(key);
      return ok;
    })
    .map((v) => ({ v, s: score(v) }))
    .toSorted((a, b) => b.s - a.s)
    .map(({ v }) => v);
}

export type PickedVoice<V extends VoiceInfo> = {
  voice: V;
  /** The language the voice speaks; not the line's when the browser has no voice for that one. */
  lang: string;
  /** Does it have the wanted gender? "unknown": the browser does not say. */
  gender: "yes" | "no" | "unknown";
};

/**
 * The voice for a line in `lang`: the reader's own choice for that language, else the best ranked one; with none for
 * the language, the same for the install's language. Null when the browser has neither.
 */
export function pickVoice<V extends VoiceInfo>(
  voices: readonly V[],
  lang: string,
  setting: BrowserVoiceSetting,
  opts: { chosen?: Record<string, string>; localOnly?: boolean } = {},
): PickedVoice<V> | null {
  const home = baseLang(setting.lang);
  for (const base of new Set([baseLang(lang), home])) {
    const ranked = rankVoices(
      opts.localOnly ? voices.filter((v) => v.localService) : voices,
      base === home ? setting.lang : base,
      setting.gender,
    );
    const voice = ranked.find((v) => voiceKey(v) === opts.chosen?.[base]) ?? ranked[0];
    if (voice) {
      const g = voiceGender(voice);
      const fits = g === setting.gender ? "yes" : g === null ? "unknown" : "no";
      return { voice, lang: base, gender: fits };
    }
  }
  return null;
}

// ── Cutting a long line ──
/**
 * Chrome stops a network voice after about 14 seconds and never says so. A piece this long takes about 11 s at normal
 * speed, and is cut shorter when the speed is lower.
 */
const PIECE_CHARS = 160;
export function pieceChars(rate: number): number {
  return Math.round(PIECE_CHARS * Math.min(1, rate));
}

/** The next piece of `text` from `from` on, at most `max` long: whole sentences, else up to a comma, else to a space. */
export function nextPiece(text: string, from: number, max: number): string {
  const rest = text.slice(from);
  if (rest.length <= max) {
    return rest;
  }
  const head = rest.slice(0, max);
  for (const end of [/[.!?…]+["'»”’)\]]*\s+/g, /[,;:]\s+|\s[-–—]\s/g, /\s+/g]) {
    const last = [...head.matchAll(end)].at(-1);
    if (last && last.index + last[0].length > 1) {
      return head.slice(0, last.index + last[0].length);
    }
  }
  return head;
}

const AND: Record<string, string> = { es: "y", ca: "i", en: "and" };
/** Text a speech engine can take: Edge's voices read `<`, `>` and `&` as markup and stop. */
export function plainForSpeech(text: string, lang: string): string {
  return text
    .replace(/\s*&\s*/g, ` ${AND[baseLang(lang)] ?? ""} `)
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
