import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOOK_PALETTES } from "./look-colors.js";
import { LOOK_MULTI_MARK, LOOK_STORAGE_KEY, readLookSetting } from "./look-settings.js";
import { type LookedAt, startLook } from "./look.js";
import { mountSettingsButton } from "./settings-button.js";
import { closeTopbarCard } from "./topbar-card.js";

// The page itself is a stand-in here: the few elements look.ts reaches for, under the ids and classes app.ts gives them
// (the last test looks for them in the page's code). How it all looks is for a browser to show.
const SKELETON = `<div id="app">
  <nav class="sidebar">
    <button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button>
    <div class="nav-more" id="nav-more" hidden>
      <button class="nav-btn" data-tab="config" data-hint="Config"></button>
    </div>
    <div class="nav-foot" id="nav-foot"></div>
  </nav>
  <div class="topbar"><div class="logo" data-hint="New session"></div>
    <div class="topbar-controls"><div class="toolbox"><span id="tb-voice-ctl" class="voice-ctl" hidden></span></div></div></div>
  <div class="chat-area"><div id="messages"></div>
    <div class="chat-input"><textarea id="chat-textarea" placeholder="Message..."></textarea></div></div></div>`;

const root = () => document.documentElement;
const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const box = () => $("#chat-textarea") as HTMLTextAreaElement;
let sent: string[];
let configOpened = 0;

function start(raw: Record<string, unknown> = {}) {
  const look = startLook(readLookSetting({ lang: "es", ...raw })!, (text) => sent.push(text));
  look.mount();
  mountSettingsButton($(".nav-foot"), {
    text: look.text,
    fillLook: look.fillMenu,
    openConfig: () => (configOpened += 1),
  });
  return look;
}
const item = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("#settings-menu button")].find(
    (b) => b.textContent === label,
  )!;

beforeEach(() => {
  sent = [];
  localStorage.clear();
  // The suite shares one page between files (isolate: false): a style another file left on <html> is not ours.
  root().removeAttribute("style");
  document.body.innerHTML = SKELETON;
});
afterEach(() => {
  closeTopbarCard();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.className = "";
  root().removeAttribute("style");
  document.head.querySelectorAll("style").forEach((s) => s.remove());
});

describe("themes", () => {
  function sheet(css: string) {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    return (style.sheet!.cssRules[0] as CSSStyleRule).style;
  }

  it("a theme sets the variables and the literal colors, and the original puts every one back", () => {
    const rule = sheet(".msg { color: #f0e8d8; background-color: #332b1f; width: 10px; }");
    const was = rule.cssText;
    start({ theme: "linen" });
    expect(root().style.getPropertyValue("--bg")).toBe(LOOK_PALETTES.linen.bg);
    expect(document.body.className).toBe("look-themed look-light");
    expect(rule.cssText).not.toBe(was);
    expect(rule.width).toBe("10px");

    $("#nav-settings").click();
    item("Original").click();
    expect(rule.cssText).toBe(was);
    expect(root().style.length).toBe(0);
    expect(document.body.className).toBe("");
  });

  it("from one theme to another starts from the page's own colors, not from the first theme's", () => {
    const rule = sheet(".msg { color: #cd5c5c; }");
    start({ theme: "linen" });
    $("#nav-settings").click();
    item("Noche").click();
    // A dark theme keeps a color that means something; the light one had darkened it.
    expect(rule.color).toBe("rgb(205, 92, 92)");
    expect(root().style.getPropertyValue("--green")).toBe("");
  });

  it("a stylesheet that arrives later takes the theme too", async () => {
    start({ theme: "linen" });
    const rule = sheet(".late { color: #f0e8d8; }");
    const was = rule.cssText;
    await vi.waitFor(() => expect(rule.cssText).not.toBe(was));
  });
});

describe("the menu", () => {
  it("ends with the way to the full Config view, also on an install without the look", () => {
    start();
    $("#nav-settings").click();
    item("Todos los ajustes…").click();
    expect(configOpened).toBe(1);
    expect($("#settings-menu")).toBeNull();

    document.body.innerHTML = SKELETON;
    mountSettingsButton($(".nav-foot"), { text: (s) => s, openConfig: () => (configOpened += 1) });
    $("#nav-settings").click();
    expect($("#settings-menu").textContent).toBe("All settings…");
  });

  it("shows what is on, changes it at once and keeps it for this browser", () => {
    const look = start({ layout: "simple", foldSteps: true });
    look.setPerson(null); // a single-user install: the page knows nobody else uses it
    $("#nav-settings").click();
    const checked = () =>
      [...document.querySelectorAll('#settings-menu [aria-checked="true"]')].map(
        (b) => b.querySelector(".settings-switch-label")?.textContent ?? b.textContent,
      );
    expect(checked()).toEqual(["Original", "Completo", "Vista sencilla", "Español"]);
    expect(look.foldSteps()).toBe(true);
    item("Letra grande").click();
    item("Ver todos los pasos").click();
    item("Vista sencilla").click();
    expect(checked()).toEqual([
      "Original",
      "Completo",
      "Letra grande",
      "Ver todos los pasos",
      "Español",
    ]);
    expect(document.body.className).toBe("look-big");
    expect(look.foldSteps()).toBe(false);
    expect(JSON.parse(localStorage.getItem(LOOK_STORAGE_KEY)!)).toEqual({
      bigText: true,
      simple: false,
      foldSteps: false,
    });
  });
});

describe("colour and detail, per person (2026-12-15)", () => {
  const checked = () =>
    [...document.querySelectorAll('#settings-menu [aria-checked="true"]')].map(
      (b) => b.querySelector(".settings-switch-label")?.textContent ?? b.textContent,
    );

  it("sets colour and detail apart, keeps them for the person signed in, and never for another", () => {
    const look = start();
    look.setPerson("user-a");
    let redraws = 0;
    look.onDetail(() => (redraws += 1));
    $("#nav-settings").click();
    item("Violeta").click();
    item("Proyectos primero").click();
    expect(checked()).toEqual(["Violeta", "Proyectos primero", "Ver todos los pasos", "Español"]);
    expect(document.body.classList.contains("look-projects")).toBe(true);
    expect(document.body.classList.contains("look-themed")).toBe(true);
    expect(look.detail()).toBe("projects");
    expect(redraws).toBe(1);
    // Back to Full: the colour stays.
    item("Completo").click();
    expect(checked()).toEqual(["Violeta", "Completo", "Ver todos los pasos", "Español"]);
    expect(document.body.classList.contains("look-projects")).toBe(false);
    item("Proyectos primero").click();
    expect(JSON.parse(localStorage.getItem(`${LOOK_STORAGE_KEY}@user-a`)!)).toEqual({
      theme: "violet",
      detail: "projects",
    });
    expect(localStorage.getItem(LOOK_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(LOOK_MULTI_MARK)).toBe("1");

    // A second person on the same browser starts from the install's look.
    closeTopbarCard();
    document.body.className = "";
    document.body.innerHTML = SKELETON;
    const other = start();
    // Before the page knows who it is, the browser is known to be shared: nothing of user-a shows.
    expect(other.detail()).toBe("full");
    other.setPerson("user-b");
    expect(other.detail()).toBe("full");
    expect(document.body.classList.contains("look-themed")).toBe(false);
    // And the first finds hers again.
    other.setPerson("user-a");
    expect(other.detail()).toBe("projects");
  });

  it("gives the look this browser kept before to the first person who signs in, and to nobody after", () => {
    localStorage.setItem(LOOK_STORAGE_KEY, JSON.stringify({ theme: "ink", bigText: true }));
    const look = start();
    look.setPerson("user-a");
    expect(JSON.parse(localStorage.getItem(`${LOOK_STORAGE_KEY}@user-a`)!)).toEqual({
      theme: "ink",
      bigText: true,
    });
    expect(document.body.classList.contains("look-big")).toBe(true);
    look.setPerson("user-b");
    expect(localStorage.getItem(`${LOOK_STORAGE_KEY}@user-b`)).toBeNull();
    expect(document.body.classList.contains("look-big")).toBe(false);
  });

  it("keeps nothing while nobody is known on a shared browser", () => {
    localStorage.setItem(LOOK_MULTI_MARK, "1");
    localStorage.setItem(LOOK_STORAGE_KEY, JSON.stringify({ theme: "ink" }));
    const look = start();
    expect(document.body.classList.contains("look-themed")).toBe(false);
    look.setPerson(null);
    $("#nav-settings").click();
    item("Noche").click();
    expect(JSON.parse(localStorage.getItem(LOOK_STORAGE_KEY)!)).toEqual({ theme: "ink" });
    expect(Object.keys(localStorage).filter((k) => k.startsWith(`${LOOK_STORAGE_KEY}@`))).toEqual(
      [],
    );
  });
});

describe("the page's own words", () => {
  it("in Spanish: the hints, the box and what app.ts asks for", () => {
    const look = start();
    expect($('[data-tab="config"]').dataset.hint).toBe("Configuración");
    expect($(".logo").dataset.hint).toBe("Conversación nueva");
    expect(box().placeholder).toBe("Escribe un mensaje…");
    expect(look.text("Send")).toBe("Enviar");
  });

  it("in Spanish: the ⚙ card's switches", () => {
    const look = startLook(readLookSetting({ lang: "es" })!, () => {});
    look.mount();
    mountSettingsButton($(".nav-foot"), {
      text: look.text,
      switches: [{ id: "sw", icon: "🔊", label: "Voice", on: () => true, set: () => {} }],
      openConfig: () => {},
    });
    $("#nav-settings").click();
    expect($("#sw").textContent).toBe("🔊Vozsí");
  });

  it("in English: as they were", () => {
    start({ lang: "en" });
    expect($('[data-tab="config"]').dataset.hint).toBe("Config");
    expect(box().placeholder).toBe("Message...");
  });
});

describe("the simple layout", () => {
  it("a shortcut writes its topic before what is in the box, and sends nothing", () => {
    start({ welcome: { greeting: "Buenos días", shortcuts: ["Jardín"] } });
    expect($(".look-welcome p").textContent).toBe("Buenos días");
    box().value = "regar";
    const typed = vi.fn();
    box().addEventListener("input", typed);
    $(".look-welcome button").click();
    expect(box().value).toBe("Vamos con Jardín: regar");
    expect(typed).toHaveBeenCalledOnce(); // app.ts saves the draft and sizes the box on this event
    expect(sent).toEqual([]);
  });

  it("More opens the side bar, and any next click closes it", () => {
    start();
    const open = () => document.body.classList.contains("look-nav-open");
    const more = $("#look-more");
    more.click();
    expect([open(), more.getAttribute("aria-expanded")]).toEqual([true, "true"]);
    more.click();
    expect(open()).toBe(false);
    more.click();
    $('[data-tab="config"]').click();
    expect([open(), more.getAttribute("aria-expanded")]).toEqual([false, "false"]);
  });
});

describe("Yes/No", () => {
  const at = (over: Partial<LookedAt> = {}): LookedAt => ({
    chat: "a",
    busy: false,
    answer: () => "Está listo.\n\n¿Lo envío?",
    ...over,
  });
  const buttons = () =>
    [...document.querySelectorAll<HTMLButtonElement>("#look-yesno button")].map(
      (b) => b.textContent,
    );

  it("stands above the box, and its reply carries the question", () => {
    const look = start({ yesNo: true });
    look.refresh(at());
    expect(buttons()).toEqual(["Sí, adelante", "No"]);
    expect($("#look-yesno").nextElementSibling!.className).toBe("chat-input");
    $("#look-yesno button").click();
    // FORK 2026-12-13 (tap marker): the tap says so on its first line, with the label the button showed.
    expect(sent).toEqual([
      '🔘 Sent by a tap on the button "Sí, adelante"\nSí, adelante (a: «¿Lo envío?»)',
    ]);
    expect(buttons()).toEqual([]);
  });

  it("is not there while a turn runs, with a text in the box, for another ending, or switched off", () => {
    const look = start({ yesNo: true });
    look.refresh(at());
    look.refresh(at({ busy: true }));
    expect(buttons()).toEqual([]);
    look.refresh(at());
    box().value = "espera";
    box().dispatchEvent(new Event("input"));
    expect(buttons()).toEqual([]);
    box().value = "";
    box().dispatchEvent(new Event("input"));
    expect(buttons()).toHaveLength(2);
    look.refresh(at({ answer: () => "Hecho." }));
    expect(buttons()).toEqual([]);
    document.body.innerHTML = SKELETON;
    start().refresh(at());
    expect(buttons()).toEqual([]);
  });
});

describe("the notice that a long answer is ready", () => {
  const notices: string[] = [];
  function browser(permission: string, hidden: boolean) {
    notices.length = 0;
    class Notice {
      static permission = permission;
      static requestPermission = async () => permission;
      constructor(title: string) {
        notices.push(title);
      }
      addEventListener() {}
    }
    vi.stubGlobal("Notification", Notice);
    vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
    vi.useFakeTimers({ toFake: ["Date"] });
  }
  const working = (busy: boolean): LookedAt => ({ chat: "a", busy, answer: () => "" });
  async function switchedOn() {
    const look = start();
    $("#nav-settings").click();
    item("Avisarme al terminar").click();
    await Promise.resolve();
    await Promise.resolve();
    return look;
  }
  function turn(look: ReturnType<typeof startLook>, seconds: number, answered = true) {
    look.refresh(working(true));
    vi.setSystemTime(Date.now() + seconds * 1000);
    look.refresh(working(false));
    look.turnEnded("a", answered);
  }

  it("comes after a long turn with the page away, once, and only for an answer", async () => {
    browser("granted", true);
    const look = await switchedOn();
    turn(look, 25);
    expect(notices).toEqual(["La respuesta está lista"]);
    look.turnEnded("a", true);
    turn(look, 5);
    turn(look, 25, false);
    expect(notices).toHaveLength(1);
  });

  it("a short turn after a pause is not a long one", async () => {
    browser("granted", true);
    const look = await switchedOn();
    look.refresh(working(true)); // the page still said "working" a moment after the last turn ended
    look.refresh(working(false));
    vi.setSystemTime(Date.now() + 3_600_000);
    turn(look, 5);
    expect(notices).toEqual([]);
  });

  it("does not come with the page in view, switched off, or without the browser's leave", async () => {
    browser("granted", false);
    turn(await switchedOn(), 25);
    expect(notices).toEqual([]);
    localStorage.clear();
    document.body.innerHTML = SKELETON;
    browser("granted", true);
    turn(start(), 25);
    expect(notices).toEqual([]);
    document.body.innerHTML = SKELETON;
    browser("denied", true);
    const look = start();
    closeTopbarCard();
    $("#nav-settings").click();
    expect(item("Avisarme al terminar").disabled).toBe(true);
    turn(look, 25);
    expect(notices).toEqual([]);
  });
});

it("an injected script that gave this look before finds its name taken, and its call does nothing", () => {
  start({ theme: "linen" });
  const page = document.body.innerHTML;
  const { __tinkerTemas: name } = window as unknown as { __tinkerTemas: { toggle: () => void } };
  expect(name).toBeTruthy();
  name.toggle();
  expect(document.body.innerHTML).toBe(page);
});

describe("the emblem", () => {
  const card = () =>
    ($("#messages").innerHTML =
      '<div class="chat-html-inline"><div><div>🔮 Plan</div><div>🔮 second line</div></div></div>');
  const now: LookedAt = { chat: "a", busy: false, answer: () => "" };

  it("is off unless the install sets it: labels, cards and the page stay as they are", () => {
    const look = start();
    card();
    const page = $("#messages").innerHTML;
    look.refresh(now);
    expect($("#messages").innerHTML).toBe(page);
    expect(look.label("🔮 Plan")).toBe("🔮 Plan");
    expect(document.body.classList.contains("look-eclipse")).toBe(false);
  });

  it("draws the eclipse for either sign at the start of a label, and for no other", () => {
    const look = start({ emblem: "eclipse" });
    expect(document.body.classList.contains("look-eclipse")).toBe(true);
    expect(look.label("🔮 Plan")).toBe('<span class="look-emblem">🔮</span> Plan');
    expect(look.label("🌑")).toBe('<span class="look-emblem">🌑</span>');
    expect(look.label("📕 A 🔮 book")).toBe("📕 A 🔮 book");
  });

  it("draws it in a card's title, once", () => {
    const look = start({ emblem: "eclipse" });
    card();
    look.refresh(now);
    look.refresh(now);
    expect(document.querySelectorAll(".look-emblem")).toHaveLength(1);
    expect($(".chat-html-inline > div > div").textContent).toBe("🔮 Plan");
  });
});

describe("look.css", () => {
  const css = readFileSync(path.join(__dirname, "styles/look.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/url\("[^"]*"\)/g, "url()");

  it("takes every color from the theme", () => {
    expect(css.match(/#[0-9a-f]{3,8}\b(?=[^{}]*;)|rgba?\(|hsla?\(/gi)).toBeNull();
  });

  it("changes nothing on a page without the look: every rule needs a class or an element look.ts adds", () => {
    const own =
      /body\.look-|\.look-welcome|#look-(more|yesno|assistants)|#settings-menu|\.settings-|\.topbar-card|^(from|to|[\d%,\s]+)$/;
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
    const loose = selectors.filter((s) => !s.startsWith("@") && !own.test(s));
    // The icons themselves: a variable that only a themed page reads.
    expect(loose).toEqual(["#nav-fortune"]);
    for (const id of loose) {
      expect(css).toMatch(new RegExp(`${id} \\{\\s*--look-icon: url\\(\\);\\s*\\}`));
    }
  });

  it("reaches for classes and ids the page still has", () => {
    const page = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => readFileSync(path.join(__dirname, file), "utf8"))
      .join("\n");
    const names = new Set(
      [...css.matchAll(/[.#]([a-z][a-z0-9_-]+)(?=[^{}]*\{)/gi)].map((m) => m[1]),
    );
    // `jev-chip--on` is written there as "jev-chip--" and the state's name.
    // `dict-low` is written there as "dict-" and the level's name, and the level is a quoted word of its own.
    const known = (name: string) =>
      page.includes(name) ||
      page.includes(name.replace(/--\w+$/, "--${")) ||
      (page.includes(name.replace(/-\w+$/, "-${")) && page.includes(`"${name.split("-").pop()}"`));
    expect([...names].filter((name) => !known(name))).toEqual([]);
  });
});
