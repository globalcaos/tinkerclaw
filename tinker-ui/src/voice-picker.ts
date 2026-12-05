// FORK 2026-12-03: the voice picker in the Config tab's "Voice on this device" card, drawn only when the install speaks
// through the browser (voice-pick.ts readBrowserVoiceSetting). One row per language the agent may answer in: the
// browser's voices that suit it, a "Try" button, and a line of text when the browser cannot give what was asked.

import {
  chosenVoices,
  chooseVoice,
  holdVoiceQueue,
  speakWithBrowserVoice,
  stopVoiceNow,
} from "./voice-in-browser.js";
import {
  baseLang,
  type BrowserVoiceSetting,
  pickVoice,
  rankVoices,
  voiceGender,
  voiceKey,
} from "./voice-pick.js";
import { speechOf } from "./voice-speech.js";

const SAMPLE: Record<string, string> = {
  es: "Hola, esta es mi voz. Así sonará cada respuesta.",
  ca: "Hola, aquesta és la meva veu. Així sonarà cada resposta.",
  en: "Hello, this is my voice. This is how each answer will sound.",
};
function languageName(lang: string, shownIn = "en"): string {
  try {
    return new Intl.DisplayNames([shownIn], { type: "language" }).of(lang) ?? lang;
  } catch {
    return lang;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  css: string,
  text = "",
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.style.cssText = css;
  e.textContent = text;
  return e;
}

function row(synth: SpeechSynthesis, lang: string, setting: BrowserVoiceSetting): HTMLElement {
  const name = languageName(lang);
  const want = setting.gender === "female" ? "woman" : "man";
  const box = el("div", "margin-top:8px;font-size:11px");
  const line = el("div", "display:flex;align-items:center;gap:10px");
  line.append(el("span", "color:var(--muted);min-width:52px", name));
  box.append(line);

  const voices = synth.getVoices();
  const ranked = rankVoices(
    voices,
    lang === baseLang(setting.lang) ? setting.lang : lang,
    setting.gender,
  );
  if (!ranked.length) {
    const other = pickVoice(voices, lang, setting, { chosen: chosenVoices() });
    const note = other
      ? `No ${name} voice in this browser: the ${languageName(other.lang)} one reads it.`
      : `No ${name} voice in this browser.`;
    line.append(el("span", "color:var(--muted)", note));
    return box;
  }
  const fit = ranked.filter((v) => (voiceGender(v) ?? setting.gender) === setting.gender);
  const offered = fit.length ? fit : ranked;

  const select = el(
    "select",
    "flex:1;min-width:0;background:var(--bg);border:1px solid var(--border);color:var(--text);border-radius:3px;padding:2px 6px;font-size:11px",
  );
  select.dataset.lang = lang;
  select.setAttribute("aria-label", `${name} voice`);
  select.append(new Option(`Best one (${ranked[0].name})`, ""));
  for (const v of offered) {
    select.append(new Option(`${v.name} · ${v.lang.replace(/_/g, "-")}`, voiceKey(v)));
  }
  const chosen = chosenVoices()[lang] ?? "";
  select.value = offered.some((v) => voiceKey(v) === chosen) ? chosen : "";

  const button = el(
    "button",
    "background:var(--surface2);border:1px solid var(--border);color:var(--accent);border-radius:3px;padding:3px 10px;font-size:11px;cursor:pointer",
    "Try",
  );
  button.type = "button";
  button.dataset.lang = lang;
  line.append(select, button);

  const note = el("div", "color:var(--muted);margin:2px 0 0 62px");
  box.append(note);
  const tell = () => {
    const now = pickVoice(voices, lang, setting, { chosen: chosenVoices() });
    note.textContent =
      now?.gender === "no"
        ? `This browser has no ${want}'s voice in ${name}; this is the best one it has.`
        : now?.gender === "unknown"
          ? `This browser does not say whether this is a ${want}'s voice.`
          : "";
    note.hidden = !note.textContent;
  };
  tell();
  select.addEventListener("change", () => {
    chooseVoice(lang, offered.find((v) => voiceKey(v) === select.value) ?? null);
    tell();
  });
  button.addEventListener("click", () => {
    holdVoiceQueue(); // an answer being read waits and starts again after
    stopVoiceNow();
    void speakWithBrowserVoice(SAMPLE[lang] ?? languageName(lang, lang), false, lang);
  });
  return box;
}

/** Draw the picker into `host`, and again whenever the browser's voice list changes (Chrome and Edge load it late). */
export function mountVoicePicker(host: HTMLElement, setting: BrowserVoiceSetting): void {
  const synth = speechOf();
  if (!synth) {
    host.append(
      el(
        "div",
        "margin-top:8px;font-size:11px;color:var(--muted)",
        "This browser cannot speak, so answers stay silent here.",
      ),
    );
    return;
  }
  const langs = [...new Set([baseLang(setting.lang), "es", "ca", "en"])];
  const draw = () => host.replaceChildren(...langs.map((l) => row(synth, l, setting)));
  draw();
  const changed = () => {
    if (host.isConnected) {
      draw();
    } else {
      synth.removeEventListener?.("voiceschanged", changed);
    }
  };
  synth.addEventListener?.("voiceschanged", changed);
}
