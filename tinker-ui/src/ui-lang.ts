// FORK 2026-12-23 — the page in the reader's language: one row of the ⚙ card, kept in THIS browser (every other page
// keeps its own language). 2026-12-24 (round 5): the Español switch became the choice of language, in the same place:
// English, Español, Português (Brasil), Français, Deutsch, 简体中文 (ui-lang-packs.ts).
//  - chosen, the page's own words change at once (ui-translate.ts with the language's dictionary and patterns) and
//    stay so after a reload; a text the language does not have stays English;
//  - each prompt sent from this page carries chat.send `uiLang: "<code>"`, and the gateway tells the AI to answer in
//    that language and to give any English document it uses in it, translated once and kept (gateway/chat-ui-lang.ts);
//  - a document opened from the page asks the gateway for its copy in that language (gateway/doc-translate.ts).
// The choice lists every language by its own name, so a reader who knows no English finds theirs.
import { LOOK_SPANISH } from "./look-settings.js";
import type { SettingsSwitch } from "./settings-button.js";
import UI_ES from "./ui-es.json";
import {
  isUiLang,
  loadUiLangPack,
  registerUiLangPack,
  UI_LANGS,
  uiLangInfo,
  uiLangPack,
  uiLangWord,
  type UiLang,
} from "./ui-lang-packs.js";
import { PATTERNS_ES } from "./ui-patterns-es.js";
import { startUiTranslator, type UiDictionary, type UiTranslator } from "./ui-translate.js";

export type { UiLang } from "./ui-lang-packs.js";
export const UI_LANG_KEY = "tinker.uiLang";

/** The page's Spanish: the look's own words, then the rest of the page (src/ui-es.json). */
export const UI_SPANISH: UiDictionary = { ...LOOK_SPANISH, ...(UI_ES as Record<string, string>) };
registerUiLangPack("es", { dict: UI_SPANISH, patterns: PATTERNS_ES });

/** This browser's choice; without one, the install's language (plugin config look.lang), else English. */
export function uiLangNow(
  installLang: UiLang | undefined,
  storage: Pick<Storage, "getItem"> | null = safeStorage(),
): UiLang {
  let saved: string | null = null;
  try {
    saved = storage?.getItem(UI_LANG_KEY) ?? null;
  } catch {
    saved = null;
  }
  return isUiLang(saved) ? saved : (installLang ?? "en");
}

export function saveUiLang(
  lang: UiLang,
  storage: Pick<Storage, "setItem"> | null = safeStorage(),
): boolean {
  try {
    storage?.setItem(UI_LANG_KEY, lang);
    return true;
  } catch (err) {
    console.error("[ui-lang] the language could not be kept in this browser", err);
    return false;
  }
}

/** The page's words in its language now: for code that writes a text itself (the ⚙ card's labels). */
export function uiLangText(lang: UiLang, english: string): string {
  return lang === "en" ? english : uiLangWord(lang, english);
}

/** What a prompt sent from this page adds to chat.send: nothing in English. */
export function uiLangField(lang: UiLang): { uiLang?: Exclude<UiLang, "en"> } {
  return lang === "en" ? {} : { uiLang: lang };
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export type UiLangControl = {
  now(): UiLang;
  text(english: string): string;
  /** Apply a per-reader choice without overwriting the browser default. */
  apply(lang: UiLang): void;
  /** The ⚙ card's language row. */
  settingsSwitch: SettingsSwitch;
  translator: UiTranslator;
};

/**
 * Starts the page's language. `changed` runs after a choice (to redraw what the page drew with its own words).
 * The gaps are logged once each and kept on window.__tinkerUiLang for a count.
 */
export function startUiLang(
  root: HTMLElement,
  installLang: UiLang | undefined,
  changed: (lang: UiLang) => void,
): UiLangControl {
  let lang = uiLangNow(installLang);
  // The language whose words the translator holds; the choice waits for its words before it shows.
  let shown: UiLang = "en";
  const translator = startUiTranslator(root, UI_SPANISH, {
    on: false,
    log: (miss) => console.debug(`[ui-lang] no ${lang} for`, JSON.stringify(miss)),
  });
  document.documentElement.lang = "en";
  (window as Window & { __tinkerUiLang?: unknown }).__tinkerUiLang = {
    now: () => lang,
    misses: () => translator.misses(),
    visibleMisses: () => translator.visibleMisses(),
  };
  const show = (next: UiLang) => {
    if (next === "en") {
      translator.set(false);
      shown = "en";
      document.documentElement.lang = "en";
      return;
    }
    const pack = uiLangPack(next);
    if (!pack || lang !== next) return; // not loaded, or another choice came since
    document.documentElement.lang = next;
    if (shown !== next) translator.use(pack.dict, pack.patterns);
    translator.set(true);
    shown = next;
  };
  /** Shows `next` now if its words are here, else once they arrive; `after` runs when it shows. */
  const reach = (next: UiLang, after?: () => void) => {
    if (next === "en" || uiLangPack(next)) {
      show(next);
      after?.();
      return;
    }
    show("en");
    void loadUiLangPack(next).then(() => {
      if (lang !== next) return;
      show(next);
      after?.();
    });
  };
  reach(lang);
  const apply = (next: UiLang) => {
    if (lang === next) return;
    lang = next;
    reach(next);
  };
  return {
    now: () => lang,
    text: (english) => {
      const out = uiLangText(shown, english);
      translator.wrote(out, english);
      return out;
    },
    apply,
    settingsSwitch: languageChoice(
      () => lang,
      (next) => {
        lang = next;
        // Only the standalone row redraws here. The look redraws after publishing all its parts.
        reach(next, () => changed(next));
        return Promise.resolve(saveUiLang(next));
      },
    ),
    translator,
  };
}

/** The same row whether the install offers looks or only browser settings: its id stays settings-ui-lang. */
export function languageChoice(
  current: () => UiLang,
  select: (lang: UiLang) => void | Promise<boolean>,
): SettingsSwitch {
  return {
    id: "settings-ui-lang",
    icon: "🌐",
    label: "Language",
    on: () => current() !== "en",
    set: (on) => select(on ? "es" : "en"),
    choices: UI_LANGS.map((l) => ({ value: l.code, label: l.name })),
    value: () => current(),
    pick: (value) => select(isUiLang(value) ? value : "en"),
  };
}

/** The language's own name (for a label that must read the same in every language). */
export function uiLangName(lang: UiLang): string {
  return uiLangInfo(lang).name;
}
