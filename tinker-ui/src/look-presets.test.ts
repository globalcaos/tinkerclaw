import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LookApp, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { resetLookPartsForTest } from "./look-parts.js";
import {
  choosePreset,
  NO_PRESET,
  type PresetState,
  presetKeys,
  readPresetState,
  savePresetState,
  whoseLook,
} from "./look-presets.js";
import {
  type LookChoices,
  LOOK_STORAGE_KEY,
  type LookPreset,
  readLookSetting,
  saveLookChoices,
} from "./look-settings.js";
import { startLook } from "./look.js";
import { mountSettingsButton } from "./settings-button.js";
import { closeTopbarCard } from "./topbar-card.js";

// "Whose look: Mine · Zen" (2026-12-22). Mine always gives back exactly what the reader had before they left it.

const ZEN: LookPreset = {
  id: "zen",
  label: "Zen",
  choices: {
    theme: "night",
    simple: true,
    lang: "es",
    emblem: "eclipse",
    parts: { topRight: true, lineIcons: true },
  },
};
const OTHER: LookPreset = { id: "other", label: "Other", choices: { bigText: true } };
const presets = [ZEN, OTHER];
const defaults = readLookSetting(undefined)!.defaults;
const mineLook: LookChoices = {
  ...defaults,
  theme: "linen",
  foldSteps: true,
  parts: { ...defaults.parts, paperclip: true },
};

function memory() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
}

describe("the state machine", () => {
  it("Mine → Zen → Mine gives back exactly the reader's look", () => {
    const zen = choosePreset({ state: NO_PRESET, current: mineLook, id: "zen", presets });
    expect(zen.state).toEqual({ active: "zen", mine: mineLook });
    expect(zen.choices).toMatchObject({
      theme: "night",
      simple: true,
      lang: "es",
      emblem: "eclipse",
      foldSteps: true,
    });
    expect(zen.choices.parts).toEqual({
      ...defaults.parts,
      paperclip: true,
      topRight: true,
      lineIcons: true,
    });
    const back = choosePreset({ state: zen.state, current: zen.choices, id: null, presets });
    expect(back.choices).toEqual(mineLook);
    expect(back.state.active).toBeNull();
  });

  it("a change made inside Zen never reaches the snapshot: Mine still gives back the old look", () => {
    const zen = choosePreset({ state: NO_PRESET, current: mineLook, id: "zen", presets });
    const edited = {
      ...zen.choices,
      bigText: true,
      parts: { ...zen.choices.parts, topRight: false },
    };
    expect(whoseLook(zen.state, edited, presets)).toEqual({ id: "zen", changed: true });
    expect(choosePreset({ state: zen.state, current: edited, id: null, presets }).choices).toEqual(
      mineLook,
    );
  });

  it("pressing Zen again puts Zen back as it came", () => {
    const zen = choosePreset({ state: NO_PRESET, current: mineLook, id: "zen", presets });
    const edited = { ...zen.choices, bigText: true };
    const again = choosePreset({ state: zen.state, current: edited, id: "zen", presets });
    expect(again.choices).toEqual(zen.choices);
    expect(whoseLook(again.state, again.choices, presets)).toEqual({ id: "zen", changed: false });
  });

  it("preset to preset keeps the first snapshot, and each preset lays over the reader's own look", () => {
    const zen = choosePreset({ state: NO_PRESET, current: mineLook, id: "zen", presets });
    const other = choosePreset({ state: zen.state, current: zen.choices, id: "other", presets });
    expect(other.state.mine).toEqual(mineLook);
    // Zen's night theme does not leak into Other, which only sets big text.
    expect(other.choices).toEqual({ ...mineLook, bigText: true });
    expect(
      choosePreset({ state: other.state, current: other.choices, id: null, presets }).choices,
    ).toEqual(mineLook);
  });

  it("Mine while on Mine changes nothing; an edit on Mine after a visit reads Mine (changed)", () => {
    const same = choosePreset({ state: NO_PRESET, current: mineLook, id: null, presets });
    expect(same).toEqual({ state: NO_PRESET, choices: mineLook });
    expect(whoseLook(NO_PRESET, mineLook, presets)).toEqual({ id: null, changed: false });
    const visited: PresetState = { active: null, mine: mineLook };
    expect(whoseLook(visited, mineLook, presets)).toEqual({ id: null, changed: false });
    expect(whoseLook(visited, { ...mineLook, yesNo: true }, presets)).toEqual({
      id: null,
      changed: true,
    });
  });

  it("a preset can never switch on the browser's notices, and an unknown preset changes nothing", () => {
    const withNotify: LookPreset = { id: "n", label: "N", choices: { notify: true } };
    expect(
      choosePreset({ state: NO_PRESET, current: mineLook, id: "n", presets: [withNotify] }).choices
        .notify,
    ).toBe(false);
    expect(choosePreset({ state: NO_PRESET, current: mineLook, id: "gone", presets })).toEqual({
      state: NO_PRESET,
      choices: mineLook,
    });
    // A preset the install took away reads as Mine, changed.
    expect(whoseLook({ active: "gone", mine: mineLook }, mineLook, presets)).toEqual({
      id: null,
      changed: true,
    });
  });

  it("Mine keeps a notice the reader switched on while a preset was on, and reads plain Mine", () => {
    const zen = choosePreset({ state: NO_PRESET, current: mineLook, id: "zen", presets });
    const noticed = { ...zen.choices, notify: true };
    const back = choosePreset({ state: zen.state, current: noticed, id: null, presets });
    expect(back.choices).toEqual({ ...mineLook, notify: true });
    expect(whoseLook(back.state, back.choices, presets)).toEqual({ id: null, changed: false });
  });

  it("is kept per person: the snapshot and the preset on now, apart from the choices", () => {
    const store = memory();
    const a = `${LOOK_STORAGE_KEY}@a`;
    savePresetState({ active: "zen", mine: mineLook }, defaults, store, a);
    expect(store.kept.get(presetKeys(a).active)).toBe("zen");
    expect(readPresetState(defaults, store, a)).toEqual({ active: "zen", mine: mineLook });
    expect(readPresetState(defaults, store, `${LOOK_STORAGE_KEY}@b`)).toEqual(NO_PRESET);
    savePresetState(NO_PRESET, defaults, store, a);
    expect(store.kept.size).toBe(0);
    expect(readPresetState(defaults, store, null)).toEqual(NO_PRESET);
  });

  it("the install's presets are read with their ids checked", () => {
    const read = readLookSetting({
      presets: [
        ZEN,
        { id: "mine", label: "x", choices: {} },
        { id: "zen", label: "Twice", choices: {} },
        { id: "bad id", label: "y" },
      ],
    })!.presets;
    expect(read.map((p) => p.id)).toEqual(["zen"]);
  });
});

describe("the row in the ⚙ card", () => {
  const SKELETON = `<div id="app"><nav class="sidebar"><div class="nav-foot" id="nav-foot"></div></nav>
    <div class="chat-area"><div id="messages"></div>
    <div class="chat-input"><textarea id="chat-textarea"></textarea></div></div></div>`;

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = SKELETON;
    document.body.className = "";
    resetLookPartsForTest();
    resetLookSlotsForTest();
  });
  afterEach(() => {
    closeTopbarCard();
    document.body.className = "";
    document.documentElement.removeAttribute("style");
  });

  function start(raw: Record<string, unknown>) {
    const look = startLook(readLookSetting(raw)!, () => {});
    mountSettingsButton(document.getElementById("nav-foot")!, {
      text: look.text,
      fillLook: look.fillMenu,
      openConfig: () => {},
    });
    return look;
  }
  const open = () => {
    closeTopbarCard();
    document.getElementById("nav-settings")!.click();
  };
  const whose = () => [
    ...document.querySelectorAll<HTMLButtonElement>("#settings-menu .look-whose"),
  ];
  const names = () =>
    whose().map((b) => `${b.textContent}${b.getAttribute("aria-checked") === "true" ? "*" : ""}`);

  it("is not there when the install offers no look", () => {
    start({});
    open();
    expect(whose()).toEqual([]);
  });

  it("puts Zen on and takes it off, marks a change, and keeps it all per person", () => {
    const look = start({ presets: [ZEN] });
    look.setPerson("a");
    open();
    expect(names()).toEqual(["Mine*", "Zen"]);
    whose()[1].click();
    expect(look.choices()).toMatchObject({ theme: "night", simple: true, lang: "es" });
    expect(document.body.classList.contains("look-part-top-right")).toBe(true);
    // The page now speaks Spanish, the label of the install's look stays as written.
    expect(names()).toEqual(["La mía", "Zen*"]);
    document.getElementById("look-part-topRight")!.click();
    expect(names()).toEqual(["La mía", "Zen (cambiada)*"]);

    // Another person on the same browser: their own look, no preset on.
    look.setPerson("b");
    expect(look.choices().theme).toBe("original");
    open();
    expect(names()).toEqual(["Mine*", "Zen"]);

    // Back to the first one: Zen as they left it, edit included; Mine gives back the install's look.
    look.setPerson("a");
    expect(look.choices()).toMatchObject({
      theme: "night",
      parts: expect.objectContaining({ topRight: false }),
    });
    open();
    whose()[0].click();
    expect(look.choices()).toEqual(defaults);
    expect(document.body.classList.contains("look-part-line-icons")).toBe(false);
    expect(localStorage.getItem(`${LOOK_STORAGE_KEY}@a.preset`)).toBeNull();
  });

  it("keeps the same box, its text and its selection through the change", () => {
    start({ presets: [ZEN] });
    const box = document.getElementById("chat-textarea") as HTMLTextAreaElement;
    box.value = "half a sentence";
    box.focus();
    box.setSelectionRange(5, 7);
    open();
    // In a browser, pressing the card's button takes the focus off the box first (jsdom's click() does not).
    whose()[1].focus();
    expect(document.activeElement).not.toBe(box);
    whose()[1].click();
    expect(document.getElementById("chat-textarea")).toBe(box);
    expect([box.value, box.selectionStart, box.selectionEnd]).toEqual(["half a sentence", 5, 7]);
    // A box the reader had left is not focused again: that could raise a phone's keyboard (look-morph.ts).
    expect(document.activeElement).not.toBe(box);
  });

  it("holds the reading point before either preset changes the width of the chat", () => {
    const before: boolean[] = [];
    setLookApp({
      holdChatPlace() {
        before.push(document.body.classList.contains("look-part-top-right"));
      },
    } as unknown as LookApp);
    const look = start({ presets: [ZEN] });
    look.setPerson(null);
    open();
    expect(before).toEqual([]);
    whose()[1].click();
    whose()[0].click();
    expect(before).toEqual([false, true]);
    document.getElementById("look-part-topRight")!.click();
    expect(before).toEqual([false, true, false]);
  });

  it("only a Whose look press or a part that moves columns touches the chat's scroll", () => {
    const look = start({ presets: [ZEN] });
    const pane = document.getElementById("messages")!;
    let top = 900;
    let writes = 0;
    Object.defineProperty(pane, "clientHeight", { configurable: true, get: () => 100 });
    Object.defineProperty(pane, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(pane, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = v;
        writes++;
      },
    });
    // The page's load on a single-reader install: the hive says nobody in particular is there.
    look.setPerson(null);
    expect(writes).toBe(0);
    // An existing switch of the card, as on the page before the parts.
    open();
    const night = [...document.querySelectorAll<HTMLButtonElement>("#settings-menu button")].find(
      (b) => b.textContent === "Night",
    )!;
    night.click();
    expect(look.choices().theme).toBe("night");
    expect(writes).toBe(0);
    // A part that moves the columns keeps the reader at the end of the chat.
    document.getElementById("look-part-topRight")!.click();
    expect(writes).toBeGreaterThan(0);
    expect(top).toBe(1000);
  });

  it("the first person on a browser that kept one shared look takes over its Mine and its preset too", () => {
    const zen = choosePreset({ state: NO_PRESET, current: mineLook, id: "zen", presets: [ZEN] });
    saveLookChoices(zen.choices, defaults, localStorage, LOOK_STORAGE_KEY);
    savePresetState(zen.state, defaults, localStorage, LOOK_STORAGE_KEY);
    const look = start({ presets: [ZEN] });
    look.setPerson("a");
    expect(look.choices()).toEqual(zen.choices);
    expect(readPresetState(defaults, localStorage, `${LOOK_STORAGE_KEY}@a`)).toEqual(zen.state);
    open();
    whose()[0].click();
    expect(look.choices()).toEqual(mineLook);
  });
});
