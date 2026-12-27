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
import { lookApp, lookSlots } from "./look-integrations.js";
import { morph } from "./look-morph.js";
import {
  applyPartClasses,
  LOOK_PART_GROUPS,
  LOOK_PARTS,
  lookChoicesNow,
  type LookPart,
  onLookChange,
  publishLook,
} from "./look-parts.js";
import {
  choosePreset,
  presetKeys,
  readPresetState,
  savePresetState,
  whoseLook,
} from "./look-presets.js";
import {
  leaveQuestion,
  LOOK_MULTI_MARK,
  LOOK_STORAGE_KEY,
  type LookChoices,
  type LookDetail,
  lookEnglish,
  lookStorageKey,
  type LookSetting,
  lookText,
  readLookChoices,
  sameChoices,
  saveLookChoices,
  splitEclipseSign,
} from "./look-settings.js";
import { startNavPeek } from "./nav-peek.js";
import { type SettingsSwitch, settingsSwitchRow } from "./settings-button.js";
import { closeTopbarCard, refillTopbarCard } from "./topbar-card.js";
import { loadUiLangPack, uiLangPack } from "./ui-lang-packs.js";
import { languageChoice, saveUiLang, type UiLangControl } from "./ui-lang.js";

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
  /** How much the page shows (look-settings.ts LookChoices.detail). */
  detail: () => LookDetail;
  /** Every choice of the reader now (2026-12-22): the install's settings that became choices are read here. */
  choices: () => LookChoices;
  /** Called after the detail changes, so the page can draw again what depends on it. */
  onDetail: (run: () => void) => void;
  /**
   * Who signed in (the hive door's operator id), or null on a single-user install or when it is not known. Until this
   * is called nothing the reader chooses is kept.
   */
  setPerson: (person: string | null) => void;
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

/** The groups whose parts move or resize the page's columns; the box's and the look's only change what is drawn. */
const COLUMN_GROUPS: ReadonlySet<string> = new Set(["top", "left", "right"]);

/** Does this change turn on or off a part that moves the columns? Then the reader's place is kept through it. */
function movesColumns(was: LookChoices, next: LookChoices): boolean {
  return LOOK_PARTS.some((p) => COLUMN_GROUPS.has(p.group) && was.parts[p.id] !== next.parts[p.id]);
}

export function startLook(
  setting: LookSetting,
  send: (text: string) => void,
  pageLanguage?: Pick<UiLangControl, "now" | "apply">,
  /** Told each Spanish this writes, so switching the language off can put the English back (ui-translate.ts). */
  wrote?: (es: string, en: string) => void,
): Look {
  // Honour the browser's pre-existing Español switch. A preset never changes that fallback.
  const defaults = { ...setting.defaults, lang: pageLanguage?.now() ?? setting.defaults.lang };
  // The reader's language now, read at each call: since 2026-12-22 it is a choice that changes without a reload.
  const t = (english: string) => {
    const es = lookText(choices.lang, english);
    wrote?.(es, english);
    return es;
  };
  const multiNow = () => {
    try {
      return localStorage.getItem(LOOK_MULTI_MARK) === "1";
    } catch {
      return false;
    }
  };
  // Before the page knows who is there, a browser that several people have used shows the install's look only.
  let key: string | null = lookStorageKey(null, multiNow());
  let known = false;
  let choices = readLookChoices(defaults, localStorage, key);
  // "Whose look" (look-presets.ts): the preset on now and the reader's own look, per person like the choices.
  let presetState = readPresetState(defaults, localStorage, key);
  const detailListeners: Array<() => void> = [];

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
    pageLanguage?.apply(choices.lang);
    // A language chosen for the first time arrives a moment later: draw the look's own labels again once it has.
    if (choices.lang !== "en" && !uiLangPack(choices.lang)) {
      const want = choices.lang;
      void loadUiLangPack(want).then(() => {
        if (choices.lang === want && uiLangPack(want)) redrawLanguage();
      });
    }
    theme.set(choices.theme);
    document.body.classList.toggle("look-big", choices.bigText);
    document.body.classList.toggle("look-simple", choices.simple);
    document.body.classList.toggle("look-projects", choices.detail === "projects");
    document.body.classList.toggle("look-eclipse", choices.emblem === "eclipse");
    // look part: each part that is on puts its class on the body (look-parts.ts); with none on, none is there.
    applyPartClasses(choices.parts);
  };
  apply();
  publishLook(choices, true);
  const eclipse = () => choices.emblem === "eclipse";

  let last: LookedAt | null = null;
  /** The detail the page was last drawn for: the listeners hear of a change once, when it reaches the page. */
  let shownDetail = choices.detail;

  /**
   * Puts the choices on the page: classes, the change event every part listens to, and what depends on the detail.
   * - Nothing changed (a page load, the same person again): the classes and a refresh, as before the parts existed.
   * - A "Whose look" press (`animate`) or a part that moves columns: in one step through look-morph.ts, while the box,
   *   the chat's reading place and the side lists stay where they were.
   * - Any other change (Colour, Detail, Big text…): at once, as before the parts existed.
   */
  function show(animate = false): void {
    const was = lookChoicesNow();
    if (was && sameChoices(was, choices)) {
      apply();
      if (last) {
        refresh(last);
      }
      return;
    }
    const put = () => {
      apply();
      publishLook(choices);
      if (choices.detail !== shownDetail) {
        shownDetail = choices.detail;
        detailListeners.forEach((run) => run());
      }
      if (last) {
        refresh(last);
      }
    };
    if (animate || (was !== null && movesColumns(was, choices))) {
      lookApp()?.holdChatPlace?.();
      morph(put, { animate });
    } else {
      put();
    }
  }

  function commit(next: LookChoices, animate = false): void {
    choices = next;
    if (known) {
      saveLookChoices(choices, defaults, localStorage, key);
    }
    show(animate);
  }

  function choose(change: Partial<LookChoices>): void {
    commit({ ...choices, ...change });
  }

  /** A press in the "Whose look" row: a preset's id, or null for Mine. */
  function chooseWhose(id: string | null): void {
    const next = choosePreset({
      state: presetState,
      current: choices,
      id,
      presets: setting.presets,
    });
    presetState = next.state;
    if (known) {
      savePresetState(presetState, defaults, localStorage, key);
    }
    commit(next.choices, true);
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
    /** What else the card draws again after a change: the switches, the "Whose look" names. */
    const redraws: Array<() => void> = [];
    const show = () => {
      items.forEach(({ el, on }) => el.setAttribute("aria-checked", String(on())));
      redraws.forEach((draw) => draw());
    };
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
    const heading = (label: string) => {
      const el = document.createElement("p");
      el.className = "look-menu-heading";
      el.textContent = t(label);
      card.append(el);
    };
    // A change made anywhere (a preset, another card, a part's own control) shows in the open card too. A card drawn
    // again in another language (redrawLanguage) leaves these rows behind: their listener stops then.
    const stop = onLookChange(() =>
      card.isConnected && (items[0]?.el.isConnected ?? true) ? show() : stop(),
    );
    fillWhose(card, item, heading, redraws);
    heading("Colour");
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
    // Detail is its own choice: any colour goes with either.
    heading("Detail");
    for (const [name, label] of [
      ["projects", "Projects first"],
      ["full", "Full"],
    ] as const) {
      item(
        label,
        "menuitemradio",
        () => choices.detail === name,
        () => choose({ detail: name }),
      );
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
    fillParts(card, redraws);
    show();
  }

  // ── "Whose look": the reader's own look or one the install offers by name (look-presets.ts) ──
  function fillWhose(
    card: HTMLElement,
    item: (label: string, role: string, on: () => boolean, run: () => void) => HTMLButtonElement,
    heading: (label: string) => void,
    redraws: Array<() => void>,
  ): void {
    const presets = setting.presets;
    if (!presets.length) {
      return;
    }
    heading("Whose look");
    const now = () => whoseLook(presetState, choices, presets);
    for (const entry of [{ id: null, label: "" }, ...presets] as Array<{
      id: string | null;
      label: string;
    }>) {
      const el = item(
        entry.label,
        "menuitemradio",
        () => now().id === entry.id,
        () => chooseWhose(entry.id),
      );
      el.classList.add("look-whose");
      redraws.push(() => {
        const name = entry.id === null ? t("Mine") : entry.label;
        const state = now();
        el.textContent =
          state.id === entry.id && state.changed ? `${name} (${t("changed")})` : name;
      });
    }
    card.append(document.createElement("hr"));
  }

  // ── the parts of the look, in five folded groups, and the install's settings a reader may change ──
  function fillParts(card: HTMLElement, redraws: Array<() => void>): void {
    card.append(document.createElement("hr"));
    const flipOf = (part: LookPart): SettingsSwitch => ({
      id: `look-part-${part.id}`,
      icon: "",
      label: part.label,
      on: () => choices.parts[part.id],
      set: (on) => choose({ parts: { ...choices.parts, [part.id]: on } }),
    });
    const add = (into: HTMLElement, sw: SettingsSwitch, hint: string) => {
      const { row, draw } = settingsSwitchRow(sw, t);
      row.title = t(hint);
      into.append(row);
      redraws.push(draw);
    };
    for (const group of LOOK_PART_GROUPS) {
      const fold = document.createElement("details");
      fold.className = "look-parts-group";
      fold.dataset.group = group.id;
      const title = document.createElement("summary");
      title.textContent = t(group.label);
      fold.append(title);
      for (const part of LOOK_PARTS.filter((p) => p.group === group.id)) {
        add(fold, flipOf(part), part.hint);
      }
      if (group.id === "right") {
        add(
          fold,
          {
            id: "look-model-colors",
            icon: "",
            label: "Price colours",
            on: () => choices.modelColors === "price",
            set: (on) => choose({ modelColors: on ? "price" : "brand" }),
          },
          "Models coloured by price, the maker in grey",
        );
      }
      if (group.id === "box") {
        add(
          fold,
          {
            id: "look-open-at-latest",
            icon: "",
            label: "Open chats at the latest answer",
            on: () => choices.openAtLatest,
            set: (on) => choose({ openAtLatest: on }),
          },
          "Every tab opens at its newest row, not where it was left",
        );
      }
      if (group.id === "look") {
        add(
          fold,
          {
            id: "look-emblem",
            icon: "",
            label: "Eclipse mark",
            on: () => choices.emblem === "eclipse",
            set: (on) => choose({ emblem: on ? "eclipse" : "none" }),
          },
          "The agent's mark by its name, and a moon while it thinks",
        );
      }
      card.append(fold);
    }
    // Keep the language choice visible outside the folds, in the same position as the standalone switch.
    const language = settingsSwitchRow(
      languageChoice(
        () => choices.lang,
        (lang) => {
          // No person to keep it for (shared browser, door not answered yet): the browser keeps it, as develop did.
          if (!known) {
            defaults.lang = lang;
            saveUiLang(lang);
          }
          choose({ lang });
        },
      ),
      t,
    );
    card.append(language.row);
    if (language.list) card.append(language.list);
    redraws.push(language.draw);
    // look part: rows a part adds to this card (look-integrations.ts slot `card`).
    for (const extra of lookSlots.card.items({})) {
      const el = document.createElement("button");
      el.type = "button";
      el.setAttribute("role", "menuitem");
      el.textContent = extra.label;
      el.title = extra.title ?? "";
      el.addEventListener("click", () => {
        closeTopbarCard();
        extra.run();
      });
      card.append(el);
    }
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
      // The ticket rail opens with "More" in the quiet layout: working in it keeps it open.
      if (!(e.target as Element).closest("#look-more, .tk-rail")) {
        open(false);
      }
    });
    // After the projects when they stand right under the chat (projects.ts), so the list reads first.
    const projectsList = sidebar.querySelector("#projects-list");
    (projectsList ?? sidebar.querySelector('[data-tab="chat"]'))?.after(more);
  }

  /** Draws the greeting of an empty chat again; set once the welcome stands. */
  let drawGreeting: (() => void) | null = null;
  /** The install's greeting; the built-in one follows the reader's language (2026-12-22). */
  const ownGreeting = () =>
    setting.greeting === lookText(setting.lang, "What are we doing today?")
      ? t("What are we doing today?")
      : setting.greeting;

  function mountWelcome(chatArea: Element, box: HTMLTextAreaElement): void {
    const welcome = document.createElement("div");
    welcome.className = "look-welcome";
    const greeting = document.createElement("p");
    // look part hourGreeting: a part may give the greeting (look-integrations.ts slot `welcome`); else the install's.
    drawGreeting = () => {
      const own = ownGreeting();
      const want = lookSlots.welcome.decide({ greeting: own }) ?? own;
      if (greeting.textContent !== want) {
        greeting.textContent = want;
      }
    };
    drawGreeting();
    lookSlots.welcome.ready(drawGreeting);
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

  /**
   * The English key of each hint this page translated, and the words it wrote there (2026-12-23, review of lane E,
   * finding 2). Two English labels may share one Spanish word, so the way back must not depend on reading the Spanish
   * table backwards. Kept off the DOM: the page's elements stay as on develop.
   */
  const hintKeys = new WeakMap<HTMLElement, { english: string; shown: string }>();
  /** This hint in the page's language now, its English key remembered. */
  function translateHint(el: HTMLElement, shownNow: string): string {
    const known = hintKeys.get(el);
    // Words someone else wrote since (a part, the page itself) are their own new key.
    const english = known && known.shown === shownNow ? known.english : lookEnglish(shownNow);
    const shown = t(english);
    hintKeys.set(el, { english, shown });
    return shown;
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
      const english = el.dataset.hint ?? "";
      el.dataset.hint = t(english);
      hintKeys.set(el, { english, shown: el.dataset.hint });
    }
    box.placeholder = t(box.placeholder);
    mountMore(sidebar);
    // The plain name the quiet layout writes beside the button (styles/look.css, body.look-projects).
    sidebar
      .querySelector<HTMLElement>('[data-tab="agents"]')
      ?.setAttribute("data-plain", t("My assistants"));
    startNavPeek();
    mountWelcome(chatArea, box);
    box.addEventListener("input", () => last && refreshYesNo(last));
  }

  // ── the reader switches the language (2026-12-22): what was drawn once in the old one is drawn again ──
  /** Labels drawn once: the column's hints (look-more, the fortune and ⚙ included wherever a part moved them). */
  const DRAWN_ONCE =
    ".sidebar [data-hint], .toolbox [data-hint], .topbar .logo[data-hint], #nav-fortune, #nav-settings";
  function redrawLanguage(): void {
    for (const el of document.querySelectorAll<HTMLElement>(DRAWN_ONCE)) {
      const was = el.dataset.hint;
      if (was === undefined) {
        continue;
      }
      // The English key of what is shown: remembered when this page wrote it, else found back from the Spanish label
      // (look-settings.ts lookEnglish).
      const now = translateHint(el, was);
      el.dataset.hint = now;
      if (el.getAttribute("aria-label") === was) {
        el.setAttribute("aria-label", now);
      }
    }
    const agents = document.querySelector<HTMLElement>('.sidebar [data-tab="agents"][data-plain]');
    agents?.setAttribute("data-plain", t("My assistants"));
    drawGreeting?.();
    refillTopbarCard("settings-menu");
  }
  onLookChange((prev, next) => {
    if (prev.lang !== next.lang) {
      redrawLanguage();
    } else if (
      prev.parts.controlInSettings !== next.parts.controlInSettings ||
      prev.parts.noTicketRail !== next.parts.noTicketRail
    ) {
      // These parts add actions to the open card, even when the language stays the same.
      refillTopbarCard("settings-menu");
    }
  });

  // ── Yes/No under an answer that asks leave ──
  /** The language the Yes/No buttons on screen were drawn in. */
  let yesNoLang = choices.lang;
  function refreshYesNo(now: LookedAt): void {
    const box = document.querySelector<HTMLTextAreaElement>("#chat-textarea");
    const free = choices.yesNo && !now.busy && box?.value.trim() === "";
    const question = free ? leaveQuestion(now.answer(), choices.lang) : "";
    const row = document.getElementById("look-yesno");
    // The same question in another language than the buttons were drawn in is drawn again (2026-12-22).
    if (row?.dataset.question === question && (!question || yesNoLang === choices.lang)) {
      return;
    }
    row?.remove();
    if (!question) {
      return;
    }
    const next = document.createElement("div");
    next.id = "look-yesno";
    next.dataset.question = question;
    yesNoLang = choices.lang;
    for (const reply of ["Yes, go ahead", "No"]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = t(reply);
      button.title = question;
      button.addEventListener("click", () => {
        next.remove();
        // The question goes along: a "yes" must not be read as the answer to anything else.
        const quoted =
          choices.lang === "es" || choices.lang === "fr"
            ? `«${question}»`
            : choices.lang === "de"
              ? `„${question}“`
              : `“${question}”`;
        // FORK 2026-12-13 (tap marker): the prompt says a tap sent it, with the label the button showed.
        send(markTapped(t(reply), `${t(reply)} (${t("to")}: ${quoted})`));
      });
      next.append(button);
    }
    document.querySelector(".chat-area > .chat-input")?.before(next);
  }

  // ── the emblem ──
  function label(html: string): string {
    const parts = eclipse() ? splitEclipseSign(html) : null;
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
    // The greeting may turn with the clock (look part hourGreeting); drawn only when its words change.
    drawGreeting?.();
    if (eclipse()) {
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

  function setPerson(person: string | null): void {
    if (person) {
      try {
        // The first person seen on a browser that kept one shared look takes it over, so an update loses nobody's choices.
        const own = lookStorageKey(person, true);
        const shared = localStorage.getItem(LOOK_STORAGE_KEY);
        if (!multiNow() && own && shared !== null && localStorage.getItem(own) === null) {
          localStorage.setItem(own, shared);
          // Their "Whose look" goes with it: the Mine snapshot and the preset on now.
          const from = presetKeys(LOOK_STORAGE_KEY);
          const to = presetKeys(own);
          for (const k of ["mine", "active"] as const) {
            const value = localStorage.getItem(from[k]);
            if (value !== null) {
              localStorage.setItem(to[k], value);
            }
          }
        }
        localStorage.setItem(LOOK_MULTI_MARK, "1");
      } catch {
        // No storage: nothing is kept anyway.
      }
    }
    const next = lookStorageKey(person, multiNow());
    known = next !== null;
    // Another person's key, or none: what was on screen came from the install's defaults or the old shared key. Their
    // own look, their snapshot and the preset they had on change together.
    choices = readLookChoices(defaults, localStorage, next);
    presetState = readPresetState(defaults, localStorage, next);
    key = next;
    show();
  }

  return {
    text: t,
    detail: () => choices.detail,
    choices: () => choices,
    onDetail: (run) => detailListeners.push(run),
    setPerson,
    foldSteps: () => choices.foldSteps,
    label,
    fillMenu,
    mount,
    refresh,
    turnEnded,
  };
}
