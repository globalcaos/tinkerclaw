import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookSlots, resetLookSlotsForTest } from "./look-integrations.js";
import { registerHourGreeting } from "./look-part-hour-greeting.js";
import { resetLookPartsForTest } from "./look-parts.js";
import { lookEnglish, lookText, readLookSetting } from "./look-settings.js";
import { startLook } from "./look.js";
import { mountSettingsButton, refreshSettingsLanguage } from "./settings-button.js";
import { closeTopbarCard } from "./topbar-card.js";
import { startUiLang, UI_LANG_KEY, uiLangField } from "./ui-lang.js";

// The reader switches the page's language in the ⚙ card (2026-12-22, lane E): what the page drew once in the old
// language is drawn again at once, without a reload, and the way back gives the English page as it was.

const SKELETON = `<div id="app">
  <nav class="sidebar">
    <button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button>
    <button class="nav-btn" data-tab="agents" data-hint="Agents"></button>
    <div class="nav-more" id="nav-more" hidden>
      <button class="nav-btn" data-tab="config" data-hint="Config"></button>
    </div>
    <div class="nav-foot" id="nav-foot"></div>
  </nav>
  <div class="topbar"><div class="logo" data-hint="New session"></div>
    <div class="topbar-controls"><div class="toolbox"><span id="tb-voice-ctl" class="voice-ctl" hidden></span></div></div></div>
  <div class="chat-area"><div id="messages"></div>
    <div class="chat-input"><textarea id="chat-textarea" placeholder="Message..."></textarea></div></div></div>`;

const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
function start(raw: Record<string, unknown> = {}) {
  const look = startLook(readLookSetting({ lang: "en", ...raw })!, () => {});
  look.mount();
  mountSettingsButton($(".nav-foot"), {
    text: look.text,
    fillLook: look.fillMenu,
    openConfig: () => {},
  });
  $("#nav-settings").click();
  return look;
}
function toggleLanguage(): void {
  expect(document.querySelectorAll("#settings-ui-lang")).toHaveLength(1);
  const before = $("#settings-ui-lang .settings-switch-state").textContent;
  $("#settings-ui-lang").click();
  $(`.settings-choice[data-value="${before === "English" ? "es" : "en"}"]`).click();
}
const greeting = () => $(".look-welcome p").textContent;

beforeEach(() => {
  localStorage.clear();
  resetLookPartsForTest();
  resetLookSlotsForTest();
  document.body.innerHTML = SKELETON;
});
afterEach(() => {
  closeTopbarCard();
  resetLookPartsForTest();
  resetLookSlotsForTest();
  vi.restoreAllMocks();
  document.body.className = "";
  document.documentElement.removeAttribute("style");
});

describe("the language switch", () => {
  it("keeps the existing browser language, prompts and the preset in sync for each reader", () => {
    localStorage.setItem(UI_LANG_KEY, "es");
    const page = startUiLang(document.body, "en", refreshSettingsLanguage);
    try {
      lookSlots.card.register("controlInSettings", () => [
        { label: "Panel action", run: () => {} },
      ]);
      const setting = readLookSetting({
        presets: [
          { id: "zen", label: "Zen", choices: { lang: "es", parts: { controlInSettings: true } } },
        ],
      })!;
      const look = startLook(setting, () => {}, page);
      look.setPerson("a");
      look.mount();
      mountSettingsButton($(".nav-foot"), {
        text: page.text,
        fillLook: look.fillMenu,
        openConfig: () => {},
      });
      $("#nav-settings").click();
      const check = (lang: "es" | "en") => {
        expect(look.choices().lang).toBe(lang);
        expect(document.documentElement.lang).toBe(lang);
        expect(page.translator.on()).toBe(lang === "es");
        expect(uiLangField(page.now())).toEqual(lang === "es" ? { uiLang: "es" } : {});
        expect($(`.settings-choice[data-value="${lang}"]`).getAttribute("aria-checked")).toBe(
          "true",
        );
        expect(localStorage.getItem(UI_LANG_KEY)).toBe("es");
      };
      check("es");
      const fold = () => $('#settings-menu details[data-group="look"]') as HTMLDetailsElement;
      fold().open = true;
      $("#settings-ui-lang").focus();
      toggleLanguage();
      check("en");
      expect(fold().open).toBe(true);
      expect(document.activeElement?.id).toBe("settings-ui-lang");
      const whose = () => document.querySelectorAll<HTMLButtonElement>(".look-whose");
      whose()[1].click();
      check("es");
      expect($("#settings-menu").textContent).toContain("Panel action");
      whose()[0].click();
      check("en");
      expect($("#settings-menu").textContent).not.toContain("Panel action");
      $("#look-part-controlInSettings").click();
      expect($("#settings-menu").textContent).toContain("Panel action");
      $("#look-part-controlInSettings").click();
      expect($("#settings-menu").textContent).not.toContain("Panel action");
      look.setPerson("b");
      check("es");
      look.setPerson("a");
      check("en");
    } finally {
      page.translator.stop();
      document.documentElement.removeAttribute("lang");
      localStorage.clear();
    }
  });

  it("finds the English key of a label already in Spanish", () => {
    expect(lookEnglish("Configuración")).toBe("Config");
    expect(lookEnglish(lookText("es", "Fortune cookie"))).toBe("Fortune cookie");
    expect(lookEnglish("Something of the reader")).toBe("Something of the reader");
  });

  it("draws the hints, the ⚙, the greeting and the open card again in Spanish, and back in English", () => {
    const look = start();
    const before = {
      config: $('[data-tab="config"]').dataset.hint,
      logo: $(".logo").dataset.hint,
      gear: $("#nav-settings").getAttribute("aria-label"),
      greeting: greeting(),
    };
    expect(before).toEqual({
      config: "Config",
      logo: "New session",
      gear: "Settings",
      greeting: "What are we doing today?",
    });
    expect($("#settings-menu").textContent).toContain("All settings…");

    toggleLanguage();
    expect(look.choices().lang).toBe("es");
    expect($('[data-tab="config"]').dataset.hint).toBe("Configuración");
    expect($(".logo").dataset.hint).toBe("Conversación nueva");
    expect($("#nav-settings").dataset.hint).toBe("Ajustes");
    expect($("#nav-settings").getAttribute("aria-label")).toBe("Ajustes");
    expect(greeting()).toBe("¿Qué hacemos hoy?");
    // The same card, still open, in the new language: one card, never two.
    expect(document.querySelectorAll("#settings-menu")).toHaveLength(1);
    expect($("#settings-menu").textContent).toContain("Todos los ajustes…");
    expect($("#settings-menu").textContent).not.toContain("All settings…");

    toggleLanguage();
    expect({
      config: $('[data-tab="config"]').dataset.hint,
      logo: $(".logo").dataset.hint,
      gear: $("#nav-settings").getAttribute("aria-label"),
      greeting: greeting(),
    }).toEqual(before);
    expect($("#settings-menu").textContent).toContain("All settings…");
  });

  it("keeps an install's own greeting as written, in either language", () => {
    start({ welcome: { greeting: "Hola, equipo" } });
    toggleLanguage();
    expect(greeting()).toBe("Hola, equipo");
    toggleLanguage();
    expect(greeting()).toBe("Hola, equipo");
  });

  it("the greeting by the hour follows the switch of its part and of the language", () => {
    start();
    registerHourGreeting(() => new Date(2026, 11, 22, 16, 0));
    expect(greeting()).toBe("What are we doing today?");
    $("#look-part-hourGreeting").click();
    expect(greeting()).toBe("Good afternoon. What shall we carry on with?");
    toggleLanguage();
    expect(greeting()).toBe("Buenas tardes. ¿Con qué seguimos?");
    $("#look-part-hourGreeting").click();
    expect(greeting()).toBe("¿Qué hacemos hoy?");
  });

  it("keeps the fold the reader works in open and the focus on the pressed button", () => {
    start();
    const fold = () => $('#settings-menu details[data-group="look"]') as HTMLDetailsElement;
    fold().open = true;
    $("#settings-ui-lang").focus();
    toggleLanguage();
    expect($("#settings-menu").textContent).toContain("Todos los ajustes…");
    expect(fold().open).toBe(true);
    expect(document.querySelectorAll("#settings-menu details[open]")).toHaveLength(1);
    expect(document.activeElement?.id).toBe("settings-ui-lang");

    $("#settings-ui-lang").focus();
    toggleLanguage();
    expect(fold().open).toBe(true);
    expect(document.activeElement?.id).toBe("settings-ui-lang");
  });

  it("gives back each hint's own English words, even where two share one Spanish word", () => {
    // "Disconnected" and "Not connected" are both "Sin conexión"; "Principal" is the reader's own word here, not "Main".
    $(".sidebar").insertAdjacentHTML(
      "afterbegin",
      `<button class="nav-btn" id="h-off" data-hint="Disconnected"></button>
       <button class="nav-btn" id="h-own" data-hint="Principal"></button>`,
    );
    start();
    toggleLanguage();
    expect($("#h-off").dataset.hint).toBe("Sin conexión");
    expect($("#h-own").dataset.hint).toBe("Principal");
    toggleLanguage();
    expect($("#h-off").dataset.hint).toBe("Disconnected");
    expect($("#h-own").dataset.hint).toBe("Principal");
  });
});
