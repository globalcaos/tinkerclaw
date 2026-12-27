// 2026-12-07: a press and hold on the record button picks the dictation language; a tap still records.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DICTATION_LANG_KEY,
  defaultDictationLang,
  dictationLangNow,
  HOLD_MS,
  setDictationLang,
  wireDictationLangHold,
} from "./dictation-lang.js";

const press = (btn: HTMLElement, type: string, init: PointerEventInit = {}) =>
  btn.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, ...init }));

describe("dictation language", () => {
  let btn: HTMLButtonElement;
  let taps = 0;
  let busy = false;
  let changed: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    document.body.innerHTML = `<button id="rec-btn"></button>`;
    btn = document.getElementById("rec-btn") as HTMLButtonElement;
    taps = 0;
    busy = false;
    changed = [];
    wireDictationLangHold(btn, {
      tap: () => taps++,
      busy: () => busy,
      changed: (c) => changed.push(c),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a tap records, as before", () => {
    press(btn, "pointerdown");
    vi.advanceTimersByTime(100);
    press(btn, "pointerup");
    btn.click();
    expect(taps).toBe(1);
    expect(document.querySelector(".dict-lang-menu")).toBeNull();
  });

  it("a hold opens the picker and does not record; a choice sticks in this browser", () => {
    press(btn, "pointerdown");
    vi.advanceTimersByTime(HOLD_MS + 10);
    press(btn, "pointerup");
    btn.click(); // the click that ends the hold
    expect(taps).toBe(0);
    const opts = [...document.querySelectorAll<HTMLElement>(".dict-lang-opt")].map(
      (o) => o.dataset.lang,
    );
    expect(opts).toEqual(["en-US", "es-ES", "ca-ES", "pt-BR", "fr-FR", "de-DE", "zh-CN"]);
    document.querySelector<HTMLElement>('[data-lang="ca-ES"]')!.click();
    expect(document.querySelector(".dict-lang-menu")).toBeNull();
    expect(localStorage.getItem(DICTATION_LANG_KEY)).toBe("ca-ES");
    expect(dictationLangNow()).toBe("ca-ES");
    expect(changed).toEqual(["ca-ES"]);
    // the next tap records again
    press(btn, "pointerdown");
    press(btn, "pointerup");
    btn.click();
    expect(taps).toBe(1);
  });

  it("the phone's long-press menu or a right click opens the picker, never the browser's menu", () => {
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    btn.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.querySelector(".dict-lang-menu")).not.toBeNull();
    btn.click(); // a touch long-press still ends in a click
    expect(taps).toBe(0);
  });

  it("while recording, a long press is only the stop", () => {
    busy = true;
    press(btn, "pointerdown");
    vi.advanceTimersByTime(HOLD_MS + 10);
    press(btn, "pointerup");
    btn.click();
    expect(document.querySelector(".dict-lang-menu")).toBeNull();
    expect(taps).toBe(1);
  });

  it("Escape and a press outside close the picker without a change", () => {
    btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.querySelector(".dict-lang-menu")).toBeNull();
    btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(document.querySelector(".dict-lang-menu")).toBeNull();
    expect(changed).toEqual([]);
  });

  it("with no choice yet, the browser's language decides; an unknown one is English", () => {
    expect(defaultDictationLang("es-ES")).toBe("es-ES");
    expect(defaultDictationLang("ca")).toBe("ca-ES");
    expect(defaultDictationLang("en-GB")).toBe("en-US");
    expect(defaultDictationLang("fr-FR")).toBe("fr-FR");
    expect(defaultDictationLang("xx-XX")).toBe("en-US");
    setDictationLang("xx-XX");
    expect(localStorage.getItem(DICTATION_LANG_KEY)).toBeNull();
  });
});
