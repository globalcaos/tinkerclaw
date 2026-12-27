// Keep the language preference on this turn. Chat history shows only what the person typed.
export const PAGE_LANGUAGES = {
  es: "Spanish",
  "pt-BR": "Brazilian Portuguese",
  fr: "French",
  de: "German",
  "zh-CN": "Simplified Chinese",
} as const;

export type ChatSendUiLang = keyof typeof PAGE_LANGUAGES;

export function isTranslationLanguage(value: unknown): value is ChatSendUiLang {
  return typeof value === "string" && Object.hasOwn(PAGE_LANGUAGES, value);
}

export function renderUiLangForAgent(uiLang: ChatSendUiLang | undefined): string {
  if (!isTranslationLanguage(uiLang)) return "";
  const name = PAGE_LANGUAGES[uiLang];
  const target = uiLang === "es" ? "Spanish of Spain" : name;
  return (
    `[Tinker page in ${name}: Answer in plain ${target}. If the person writes in another language, answer in theirs. ` +
    `Translate English documentation into ${target} only when used. Summarise or quote it in ${target}. ` +
    "For a whole document, get the saved copy with " +
    `openclaw gateway call docs.translation --params '{"path":"<absolute path>","lang":"${uiLang}"}' --json. ` +
    "Status ready gives translatedPath. If pending, tell the reader and give a summary while it is being translated. " +
    "Keep commands, paths, code, keys and names unchanged. Never overwrite the original.]"
  );
}

// Also recognise notes from earlier Spanish-only clients.
const UI_LANG_NOTE =
  /\n\n\[Tinker page in (?:Spanish|Brazilian Portuguese|French|German|Simplified Chinese): [^\n]*\]\s*$/;

export function stripUiLangNote(text: string): string {
  return text.replace(UI_LANG_NOTE, "");
}
