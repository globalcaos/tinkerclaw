// FORK 2026-12-07 (need: dictate in English, Spanish or Catalan without changing the browser's language): a press
// and hold on the composer's record button opens a small picker of dictation languages. The choice is kept in this
// browser until it is changed; a plain tap records as before, in the chosen language. The phone app hands the
// language to Android's recogniser through recStart(lang) (an app build that reads it is needed for that part).

export type DictationLang = { code: string; short: string; label: string };

export const DICTATION_LANGS: readonly DictationLang[] = [
  { code: "en-US", short: "EN", label: "English" },
  { code: "es-ES", short: "ES", label: "Español (España)" },
  { code: "ca-ES", short: "CA", label: "Català" },
  // 2026-12-24: the page's other languages (ui-lang-packs.ts).
  { code: "pt-BR", short: "PT", label: "Português (Brasil)" },
  { code: "fr-FR", short: "FR", label: "Français" },
  { code: "de-DE", short: "DE", label: "Deutsch" },
  { code: "zh-CN", short: "ZH", label: "简体中文" },
];

export const DICTATION_LANG_KEY = "tinker.dictationLang";
/** A press held this long opens the picker; a shorter one is a tap. */
export const HOLD_MS = 500;

/** The browser's language, matched to one of ours by its first part ("ca" → Català); English otherwise. */
export function defaultDictationLang(browser: string | undefined): string {
  const base = (browser ?? "").toLowerCase().split("-")[0];
  return DICTATION_LANGS.find((l) => l.code.toLowerCase().startsWith(`${base}-`))?.code ?? "en-US";
}

export function dictationLangNow(storage: Pick<Storage, "getItem"> | null = safeStorage()): string {
  let saved: string | null = null;
  try {
    saved = storage?.getItem(DICTATION_LANG_KEY) ?? null;
  } catch {
    saved = null;
  }
  if (saved && DICTATION_LANGS.some((l) => l.code === saved)) return saved;
  return defaultDictationLang(typeof navigator !== "undefined" ? navigator.language : undefined);
}

export function setDictationLang(
  code: string,
  storage: Pick<Storage, "setItem"> | null = safeStorage(),
): void {
  if (!DICTATION_LANGS.some((l) => l.code === code)) return;
  try {
    storage?.setItem(DICTATION_LANG_KEY, code);
  } catch (err) {
    console.error("[dictation-lang] the language could not be kept in this browser", err);
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Wire the hold on `btn`. `tap` runs for a plain press (the record toggle); a hold, a right click or a long-press
 * context menu opens the picker instead. `busy` true (recording now) leaves every press to `tap`. `changed` runs
 * after a choice (to redraw the button's language mark).
 */
export function wireDictationLangHold(
  btn: HTMLElement,
  opts: { tap: () => void; busy: () => boolean; changed?: (code: string) => void },
): { open: () => void; close: () => void } {
  const doc = btn.ownerDocument;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let held = false; // the press became a hold: its click is not a tap
  let menu: HTMLElement | null = null;

  const close = () => {
    menu?.remove();
    menu = null;
    doc.removeEventListener("pointerdown", outside, true);
    doc.removeEventListener("keydown", onKey, true);
  };
  const outside = (ev: Event) => {
    if (menu && !menu.contains(ev.target as Node) && ev.target !== btn) close();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") close();
  };
  const open = () => {
    close();
    const now = dictationLangNow();
    menu = doc.createElement("div");
    menu.className = "dict-lang-menu";
    menu.setAttribute("role", "menu");
    menu.innerHTML =
      `<div class="dict-lang-head">Dictation language</div>` +
      DICTATION_LANGS.map(
        (l) =>
          `<button type="button" role="menuitemradio" class="dict-lang-opt${l.code === now ? " on" : ""}" aria-checked="${l.code === now}" data-lang="${l.code}"><span class="dict-lang-short">${l.short}</span> ${l.label}</button>`,
      ).join("");
    menu.addEventListener("click", (ev) => {
      const opt = (ev.target as HTMLElement).closest<HTMLElement>("[data-lang]");
      if (!opt?.dataset.lang) return;
      setDictationLang(opt.dataset.lang);
      close();
      opts.changed?.(opt.dataset.lang);
    });
    doc.body.appendChild(menu);
    const r = btn.getBoundingClientRect();
    const w = menu.offsetWidth || 200;
    const h = menu.offsetHeight || 140;
    const win = doc.defaultView;
    const maxX = (win?.innerWidth ?? 1000) - w - 8;
    menu.style.left = `${Math.max(8, Math.min(maxX, r.right - w))}px`;
    menu.style.top = `${Math.max(8, r.top - h - 8)}px`;
    doc.addEventListener("pointerdown", outside, true);
    doc.addEventListener("keydown", onKey, true);
  };
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  btn.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || opts.busy()) return;
    held = false;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      held = true;
      open();
    }, HOLD_MS);
  });
  btn.addEventListener("pointerup", cancel);
  btn.addEventListener("pointerleave", cancel);
  btn.addEventListener("pointercancel", cancel);
  // A right click on a desktop, or the phone's own long-press menu: the picker, never the browser's menu.
  btn.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    if (opts.busy()) return;
    cancel();
    held = true;
    if (!menu) open();
  });
  btn.addEventListener("click", (ev) => {
    if (held) {
      held = false;
      ev.preventDefault();
      return;
    }
    opts.tap();
  });
  return { open, close };
}
