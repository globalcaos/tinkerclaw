// Request a translated copy only when the reader opens a document. The original stays untouched.
import type { ReadFileReply } from "./file-in-browser.js";
import type { UiLang } from "./ui-lang-packs.js";

/** The documents that are translated: text a person reads. Code, data and pictures open as they are. */
export const TRANSLATABLE_DOC = /\.(?:md|markdown|txt)$/i;

/** cache = the kept copy; pending = being made now; original = not English, or not a document; failed = left English. */
export type Translation = "cache" | "pending" | "original" | "failed";
export type DocReply = ReadFileReply & {
  error?: string;
  translation?: Translation;
  translationError?: string;
};

type Req = (method: string, params: Record<string, unknown>) => Promise<DocReply>;

const POLL_MS = 4000;
const WAIT_MS = 8 * 60_000;

/**
 * The file as the page should show it. In a translated UI, a document still being translated is asked for again every few
 * seconds (`waiting` runs once, at the first wait) until its copy is ready or the wait runs out, then the English
 * comes back with translation "pending".
 */
export async function readDocInPageLang(
  req: Req,
  path: string,
  lang: UiLang,
  waiting?: () => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<DocReply> {
  if (lang === "en" || !TRANSLATABLE_DOC.test(path)) {
    return req("config.readExternalFile", { path });
  }
  const deadline = now() + WAIT_MS;
  let told = false;
  for (;;) {
    const res = await req("config.readExternalFile", { path, lang });
    if (!res?.ok || res.translation !== "pending" || now() >= deadline) return res;
    if (!told) {
      told = true;
      waiting?.();
    }
    await sleep(POLL_MS);
  }
}

/** What the waiting page says, in the page's language (2026-12-24): a heading and two lines, {name} = the file. */
const WAITING: Record<Exclude<UiLang, "en">, [string, string, string]> = {
  es: [
    "Traduciendo al español…",
    "{name} está escrito en inglés. Se traduce una sola vez y se guarda la traducción; las próximas veces se abrirá al instante.",
    "Esto puede tardar uno o dos minutos.",
  ],
  "pt-BR": [
    "Traduzindo para o português…",
    "{name} está escrito em inglês. Ele é traduzido uma única vez e a tradução fica guardada; nas próximas vezes abrirá na hora.",
    "Isso pode levar um ou dois minutos.",
  ],
  fr: [
    "Traduction en français…",
    "{name} est écrit en anglais. Il est traduit une seule fois et la traduction est conservée ; les prochaines fois, il s'ouvrira tout de suite.",
    "Cela peut prendre une ou deux minutes.",
  ],
  de: [
    "Wird ins Deutsche übersetzt…",
    "{name} ist auf Englisch geschrieben. Es wird nur einmal übersetzt und die Übersetzung gespeichert; beim nächsten Mal öffnet es sich sofort.",
    "Das kann ein bis zwei Minuten dauern.",
  ],
  "zh-CN": [
    "正在翻译成中文…",
    "{name} 是用英文写的。它只翻译一次并保存译文，以后会立即打开。",
    "这可能需要一两分钟。",
  ],
};

/** The page a tab shows while the translated copy is made. */
export function translatingPage(name: string, lang: UiLang = "es"): Blob {
  const safe = name.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
  const [title, line, wait] = WAITING[lang === "en" ? "es" : lang];
  const html =
    `<!doctype html><meta charset="utf-8"><title>${safe}</title>` +
    `<style>body{max-width:640px;margin:4em auto;font:17px/1.55 system-ui,sans-serif;color:#3b2f25}</style>` +
    `<h2>${title}</h2><p>${line.replace("{name}", `<b>${safe}</b>`)}</p><p>${wait}</p>`;
  return new Blob([html], { type: "text/html" });
}
