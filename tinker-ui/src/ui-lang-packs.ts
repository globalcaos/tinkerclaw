// FORK 2026-12-24 — the languages the page can show, and the words of each once loaded. English is the page's own
// text; Spanish is loaded with the page (ui-lang.ts registers it); every other language is fetched the first time it
// is chosen (a dictionary ui-<code>.json and a pattern module ui-patterns-<code>.ts), so a reader who never picks it
// never downloads it. A text a language does not have stays English, never a key.
//
// Keeping them current: ui-es.json is the reference every new English text gets first. `node
// tinker-ui/scripts/ui-lang-missing.mjs` lists, per language, the English texts that have Spanish but not that
// language yet (and `--json` for a translator), and ui-lang.test.ts checks every label, placeholder and pattern.
import type { UiDictionary, UiPattern } from "./ui-translate.js";

export type UiLang = "en" | "es" | "pt-BR" | "fr" | "de" | "zh-CN";

/** In the order the choice lists them. `name` is the language's own name, so a reader finds theirs without English. */
export const UI_LANGS: readonly {
  code: UiLang;
  name: string;
  /** For number and date formatting. */
  locale: string;
}[] = [
  { code: "en", name: "English", locale: "en-GB" },
  { code: "es", name: "Español", locale: "es-ES" },
  { code: "pt-BR", name: "Português (Brasil)", locale: "pt-BR" },
  { code: "fr", name: "Français", locale: "fr-FR" },
  { code: "de", name: "Deutsch", locale: "de-DE" },
  { code: "zh-CN", name: "简体中文", locale: "zh-CN" },
];

export function isUiLang(x: unknown): x is UiLang {
  return typeof x === "string" && UI_LANGS.some((l) => l.code === x);
}

export function uiLangInfo(lang: UiLang): (typeof UI_LANGS)[number] {
  return UI_LANGS.find((l) => l.code === lang) ?? UI_LANGS[0];
}

export type UiLangPack = { dict: UiDictionary; patterns: readonly UiPattern[] };

const packs = new Map<UiLang, UiLangPack>();

export function registerUiLangPack(lang: UiLang, pack: UiLangPack): void {
  packs.set(lang, pack);
}

/** The words of a language already loaded; null for English or one not fetched yet. */
export function uiLangPack(lang: UiLang): UiLangPack | null {
  return packs.get(lang) ?? null;
}

/** One text in a loaded language, else the English. */
export function uiLangWord(lang: UiLang, english: string): string {
  const d = packs.get(lang)?.dict;
  return d && Object.hasOwn(d, english) && d[english] ? d[english] : english;
}

const LOADERS: Partial<Record<UiLang, () => Promise<UiLangPack>>> = {
  "pt-BR": async () => ({
    dict: (await import("./ui-pt-BR.json")).default as UiDictionary,
    patterns: (await import("./ui-patterns-pt-BR.js")).PATTERNS_PT_BR,
  }),
  fr: async () => ({
    dict: (await import("./ui-fr.json")).default as UiDictionary,
    patterns: (await import("./ui-patterns-fr.js")).PATTERNS_FR,
  }),
  de: async () => ({
    dict: (await import("./ui-de.json")).default as UiDictionary,
    patterns: (await import("./ui-patterns-de.js")).PATTERNS_DE,
  }),
  "zh-CN": async () => ({
    dict: (await import("./ui-zh-CN.json")).default as UiDictionary,
    patterns: (await import("./ui-patterns-zh-CN.js")).PATTERNS_ZH_CN,
  }),
};

/** The language's words, fetched once; null for English, or when the fetch failed (the page then stays English). */
export async function loadUiLangPack(lang: UiLang): Promise<UiLangPack | null> {
  const have = packs.get(lang);
  if (have) return have;
  const load = LOADERS[lang];
  if (!load) return null;
  try {
    const pack = await load();
    packs.set(lang, pack);
    return pack;
  } catch (err) {
    console.error(
      `[ui-lang] the ${lang} words could not be loaded; the page stays in English`,
      err,
    );
    return null;
  }
}

const reverse = new Map<UiLang, Map<string, string>>();
/** The English of a label some loaded language wrote (a label drawn once in it finds its key again); null if none. */
export function uiLangEnglish(label: string): string | null {
  for (const [lang, pack] of packs) {
    let r = reverse.get(lang);
    if (!r) reverse.set(lang, (r = new Map(Object.entries(pack.dict).map(([en, t]) => [t, en]))));
    const en = r.get(label);
    if (en !== undefined) return en;
  }
  return null;
}
