// The look of the page (plugin config `look`): color themes, big text, a simple layout with a greeting, steps folded while a
// turn runs, Yes/No buttons and a notice when a long answer is ready. app.ts starts it unless the install switches it off; with
// nothing chosen it puts no class and no color on the page. Its menu hangs from the ⚙ (settings-button.ts), its styles are
// styles/look.css.
import { markTapped } from "../../src/shared/tap-marker.js";
import {
  LOOK_PALETTES,
  LOOK_THEMES,
  type LookPalette,
  type LookTheme,
  lookVariables,
  recolorDeclarations,
} from "./look-colors.js";
import {
  leaveQuestion,
  type LookChoices,
  type LookSetting,
  lookText,
  readLookChoices,
  saveLookChoices,
  splitEclipseSign,
} from "./look-settings.js";
import { startNavPeek } from "./nav-peek.js";

/** The chat on screen, as app.ts knows it. */
export type LookedAt = {
  chat: string;
  busy: boolean;
  /** The text of the answer the chat ends with, "" when it ends with something else. */
  answer: () => string;
};

export type Look = {
  /** The page's own words in the look's language. */
  text: (english: string) => string;
  foldSteps: () => boolean;
  /** A label, already escaped for HTML: the sign of the install's emblem at its start becomes the drawing. */
  label: (html: string) => string;
  /** Its choices, as items of the ⚙ menu (settings-button.ts). */
  fillMenu: (card: HTMLElement) => void;
  /** Once the page's skeleton stands. */
  mount: () => void;
  /** After every paint of the chat and every change of who is working. */
  refresh: (now: LookedAt) => void;
  turnEnded: (chat: string, answered: boolean) => void;
};

/** A turn shorter than this is not worth a notice. */
const LONG_TURN_MS = 20_000;

/** Puts a theme on the page and takes it off again: the variables of :root, and the literal colors of every stylesheet. */
function themeOnPage(): { set: (theme: LookTheme) => void } {
  let palette: LookPalette | null = null;
  /** The rules a theme has changed, as they were. */
  const before = new Map<CSSStyleDeclaration, string>();

  const recolorRules = (rules: CSSRuleList, to: LookPalette) => {
    for (const rule of rules) {
      const { style, cssRules } = rule as CSSStyleRule;
      if (style && !before.has(style)) {
        const was = style.cssText;
        const now = recolorDeclarations(was, to);
        if (now !== was) {
          before.set(style, was);
          style.cssText = now;
        }
      }
      if (cssRules) {
        recolorRules(cssRules, to);
      }
    }
  };
  const recolor = () => {
    for (const sheet of palette ? document.styleSheets : []) {
      try {
        recolorRules(sheet.cssRules, palette!);
      } catch {
        // A sheet of another site: the browser does not let the page read it.
      }
    }
  };

  // A stylesheet that arrives later takes the theme too.
  window.addEventListener("load", recolor, { once: true });
  new MutationObserver((changes) => {
    for (const node of changes.flatMap((c) => [...c.addedNodes])) {
      if (node.nodeName === "STYLE") {
        recolor();
      } else if (node.nodeName === "LINK") {
        node.addEventListener("load", recolor, { once: true });
      }
    }
  }).observe(document.head, { childList: true });

  return {
    set(theme) {
      for (const [style, was] of before) {
        style.cssText = was;
      }
      before.clear();
      const root = document.documentElement.style;
      for (const name of Object.keys(palette ? lookVariables(palette) : {})) {
        root.removeProperty(name);
      }
      palette = theme === "original" ? null : LOOK_PALETTES[theme];
      for (const [name, value] of Object.entries(palette ? lookVariables(palette) : {})) {
        root.setProperty(name, value);
      }
      document.body.classList.toggle("look-themed", palette !== null);
      document.body.classList.toggle("look-light", palette?.light === true);
      recolor();
    },
  };
}

export function startLook(setting: LookSetting, send: (text: string) => void): Look {
  const { defaults, lang } = setting;
  const t = (english: string) => lookText(lang, english);
  let choices = readLookChoices(defaults, localStorage);

  // A script injected into the page gave this same look before it was built in. It starts only when this name is free, and
  // calls `toggle` when it is not: with the built-in one on, it must do nothing.
  const nothing = () => {};
  (window as Window & { __tinkerTemas?: unknown }).__tinkerTemas = {
    toggle: nothing,
    apply: nothing,
    stop: nothing,
  };

  const theme = themeOnPage();
  const apply = () => {
    theme.set(choices.theme);
    document.body.classList.toggle("look-big", choices.bigText);
    document.body.classList.toggle("look-simple", choices.simple);
  };
  apply();
  const eclipse = setting.emblem === "eclipse";
  document.body.classList.toggle("look-eclipse", eclipse);

  let last: LookedAt | null = null;
  function choose(change: Partial<LookChoices>): void {
    choices = { ...choices, ...change };
    saveLookChoices(choices, defaults, localStorage);
    apply();
    if (last) {
      refresh(last);
    }
  }

  // ── the menu ──
  const mayNotify = () => "Notification" in window;
  const notifies = () =>
    choices.notify && mayNotify() && window.Notification.permission === "granted";

  async function chooseNotify(): Promise<void> {
    if (notifies()) {
      choose({ notify: false });
    } else if ((await window.Notification.requestPermission()) === "granted") {
      choose({ notify: true });
    }
  }

  function fillMenu(card: HTMLElement): void {
    const items: Array<{ el: HTMLButtonElement; on: () => boolean }> = [];
    const show = () => items.forEach(({ el, on }) => el.setAttribute("aria-checked", String(on())));
    const item = (label: string, role: string, on: () => boolean, run: () => void) => {
      const el = document.createElement("button");
      el.type = "button";
      el.setAttribute("role", role);
      el.append(t(label));
      el.addEventListener("click", () => {
        run();
        show();
      });
      items.push({ el, on });
      card.append(el);
      return el;
    };
    for (const name of LOOK_THEMES) {
      const el = item(
        name[0].toUpperCase() + name.slice(1),
        "menuitemradio",
        () => choices.theme === name,
        () => choose({ theme: name }),
      );
      const swatch = document.createElement("i");
      const [left, right] =
        name === "original"
          ? ["#6b5545", "#4b5338"]
          : [LOOK_PALETTES[name].bg, LOOK_PALETTES[name].accent];
      swatch.style.background = `linear-gradient(90deg, ${left} 50%, ${right} 50%)`;
      el.prepend(swatch);
    }
    card.append(document.createElement("hr"));
    const flip = (label: string, key: "bigText" | "simple" | "foldSteps" | "yesNo", shown = true) =>
      item(
        label,
        "menuitemcheckbox",
        () => choices[key] === shown,
        () => choose({ [key]: !choices[key] }),
      );
    flip("Big text", "bigText");
    flip("Simple layout", "simple");
    flip("See all steps", "foldSteps", false);
    flip("Yes/No buttons", "yesNo");
    if (mayNotify()) {
      const el = item("Notify me when it finishes", "menuitemcheckbox", notifies, () => {
        void chooseNotify().then(show);
      });
      if (window.Notification.permission === "denied") {
        el.disabled = true;
        el.title = t("The browser blocks notices for this page");
      }
    }
    show();
  }

  // ── the simple layout: "More" in the side bar, a greeting on an empty chat ──
  function mountMore(sidebar: Element): void {
    const more = document.createElement("button");
    more.id = "look-more";
    more.type = "button";
    more.dataset.hint = t("More");
    more.setAttribute("aria-label", t("More"));
    more.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h.01M12 12h.01M19 12h.01"/></svg>';
    const open = (on: boolean) => {
      document.body.classList.toggle("look-nav-open", on);
      more.setAttribute("aria-expanded", String(on));
    };
    open(false);
    more.addEventListener("click", () => {
      open(!document.body.classList.contains("look-nav-open"));
    });
    document.addEventListener("click", (e) => {
      if (!(e.target as Element).closest("#look-more")) {
        open(false);
      }
    });
    sidebar.querySelector('[data-tab="chat"]')?.after(more);
  }

  function mountWelcome(chatArea: Element, box: HTMLTextAreaElement): void {
    const welcome = document.createElement("div");
    welcome.className = "look-welcome";
    const greeting = document.createElement("p");
    greeting.textContent = setting.greeting;
    welcome.append(greeting);
    for (const topic of setting.shortcuts) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = topic;
      // It only fills the box: nothing is sent until the reader sends it.
      button.addEventListener("click", () => {
        box.value = `${t("Let's work on")} ${topic}: ${box.value}`;
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.focus();
      });
      welcome.append(button);
    }
    chatArea.append(welcome);
  }

  function mount(): void {
    const sidebar = document.querySelector(".sidebar");
    const chatArea = document.querySelector(".chat-area");
    const box = document.querySelector<HTMLTextAreaElement>("#chat-textarea");
    if (!sidebar || !chatArea || !box) {
      return;
    }
    for (const el of document.querySelectorAll<HTMLElement>(
      ".sidebar [data-hint], .toolbox [data-hint], .topbar .logo",
    )) {
      el.dataset.hint = t(el.dataset.hint ?? "");
    }
    box.placeholder = t(box.placeholder);
    mountMore(sidebar);
    startNavPeek();
    mountWelcome(chatArea, box);
    box.addEventListener("input", () => last && refreshYesNo(last));
  }

  // ── Yes/No under an answer that asks leave ──
  function refreshYesNo(now: LookedAt): void {
    const box = document.querySelector<HTMLTextAreaElement>("#chat-textarea");
    const free = choices.yesNo && !now.busy && box?.value.trim() === "";
    const question = free ? leaveQuestion(now.answer(), lang) : "";
    const row = document.getElementById("look-yesno");
    if (row?.dataset.question === question) {
      return;
    }
    row?.remove();
    if (!question) {
      return;
    }
    const next = document.createElement("div");
    next.id = "look-yesno";
    next.dataset.question = question;
    for (const reply of ["Yes, go ahead", "No"]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = t(reply);
      button.title = question;
      button.addEventListener("click", () => {
        next.remove();
        // The question goes along: a "yes" must not be read as the answer to anything else.
        const quoted = lang === "es" ? `«${question}»` : `“${question}”`;
        // FORK 2026-12-13 (tap marker): the prompt says a tap sent it, with the label the button showed.
        send(markTapped(t(reply), `${t(reply)} (${t("to")}: ${quoted})`));
      });
      next.append(button);
    }
    document.querySelector(".chat-area > .chat-input")?.before(next);
  }

  // ── the emblem ──
  function label(html: string): string {
    const parts = eclipse ? splitEclipseSign(html) : null;
    return parts ? `<span class="look-emblem">${parts[0]}</span>${parts[1]}` : html;
  }

  /** The titles of the cards in an answer. On the nodes, not in the HTML: a card is the model's text. */
  function drawCardSigns(): void {
    for (const title of document.querySelectorAll(".chat-html-inline > div > div:first-child")) {
      const text = title.firstChild;
      const parts = text?.nodeType === Node.TEXT_NODE && splitEclipseSign(text.nodeValue ?? "");
      if (parts) {
        const sign = document.createElement("span");
        sign.className = "look-emblem";
        sign.textContent = parts[0];
        text!.nodeValue = parts[1];
        title.prepend(sign);
      }
    }
  }

  // ── the notice that a long answer is ready ──
  /** When each chat the reader looked at began to work. An idle one keeps it: its answer may be told a moment later. */
  const working = new Map<string, { since: number; idle: boolean }>();

  function refresh(now: LookedAt): void {
    last = now;
    const turn = working.get(now.chat);
    if (now.busy && (!turn || turn.idle)) {
      working.set(now.chat, { since: Date.now(), idle: false });
    } else if (turn) {
      turn.idle = !now.busy;
    }
    refreshYesNo(now);
    if (eclipse) {
      drawCardSigns();
    }
  }

  function turnEnded(chat: string, answered: boolean): void {
    const turn = working.get(chat);
    working.delete(chat);
    const long = turn !== undefined && Date.now() - turn.since > LONG_TURN_MS;
    if (!answered || !long || !document.hidden || !notifies()) {
      return;
    }
    const agent = document.getElementById("agent-name-text")?.textContent?.trim();
    const notice = new window.Notification(t("The answer is ready"), agent ? { body: agent } : {});
    notice.addEventListener("click", () => {
      window.focus();
      notice.close();
    });
  }

  return {
    text: t,
    foldSteps: () => choices.foldSteps,
    label,
    fillMenu,
    mount,
    refresh,
    turnEnded,
  };
}
