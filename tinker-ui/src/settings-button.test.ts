import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFlag } from "./panels/ui-state.js";
import {
  mountSettingsButton,
  refreshSettingsLanguage,
  refreshSettingsSwitches,
} from "./settings-button.js";
import {
  areaTabsSettingsSwitch,
  FRACTAL_SETTINGS_SWITCH,
  fractalOn,
  startVoiceSwitch,
  VOICE_MUTE_API,
  voiceSettingsSwitch,
} from "./settings-switches.js";
import { closeTopbarCard } from "./topbar-card.js";

// The left column as app.ts builds it: Chat, the pages, the foot. The listener on the column stands in for
// app.ts's own (a press on a .nav-btn[data-tab] switches to that page).
const COLUMN = `<nav class="sidebar">
  <button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button>
  <div class="nav-more" id="nav-more">
    <button class="nav-btn" data-tab="overview" data-hint="Overview"><svg viewBox="0 0 24 24"></svg></button>
    <button class="nav-btn" data-tab="config" data-hint="Config"></button>
    <button class="nav-btn" data-tab="logs" data-hint="Logs"><svg viewBox="0 0 24 24"></svg></button>
    <button class="nav-btn" data-tab="users" data-hint="Users" style="display:none"></button>
  </div>
  <div class="nav-foot" id="nav-foot"></div>
</nav>`;

const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const card = () => document.getElementById("settings-menu");
const shown = (id: string) => [$(`#${id}`).getAttribute("aria-checked"), $(`#${id}`).textContent];

/** The gateway's mute endpoint: what it holds, and every request it got. `postStatus` 500 refuses every change. */
function gateway(muted: boolean, postStatus = 200) {
  const asked: Array<{ method: string; body?: unknown; auth?: string }> = [];
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(url).toBe(VOICE_MUTE_API);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const method = init?.method ?? "GET";
    asked.push({
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.Authorization,
    });
    if (method !== "POST") {
      return new Response(JSON.stringify({ muted }));
    }
    if (postStatus === 200) {
      muted = (JSON.parse(String(init!.body)) as { muted: boolean }).muted;
    }
    return new Response(JSON.stringify({ muted }), { status: postStatus });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, asked };
}

function mount(voice: ReturnType<typeof startVoiceSwitch>, openConfig = () => {}) {
  mountSettingsButton($("#nav-foot"), {
    text: (s) => s,
    switches: [voiceSettingsSwitch(voice), FRACTAL_SETTINGS_SWITCH],
    openConfig,
  });
}

let silenced: number;
function voiceAt(muted: boolean, postStatus?: number) {
  const server = gateway(muted, postStatus);
  silenced = 0;
  const voice = startVoiceSwitch({
    fetch: server.fetch,
    headers: () => ({ Authorization: "Bearer t" }),
    silence: () => (silenced += 1),
    changed: refreshSettingsSwitches,
  });
  return { voice, server };
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = COLUMN;
});
afterEach(() => {
  closeTopbarCard();
  vi.useRealTimers();
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("the ⚙ of the left column", () => {
  it("stands at the foot of the column, and its card ends with the way to the full Config view", () => {
    let opened = 0;
    mount(voiceAt(false).voice, () => (opened += 1));
    expect($("#nav-foot").lastElementChild!.id).toBe("nav-settings");
    $("#nav-settings").click();
    expect($("#nav-settings").getAttribute("aria-expanded")).toBe("true");
    const all = [...card()!.querySelectorAll("button")].at(-1)!;
    expect(all.textContent).toBe("All settings…");
    all.click();
    expect([opened, card()]).toEqual([1, null]);
  });
});

describe("the voice and fractal switches", () => {
  it("show the state that applies, change it on a press, and keep it", async () => {
    const { voice, server } = voiceAt(true);
    await vi.waitFor(() => expect(voice.on()).toBe(false));
    mount(voice);
    $("#nav-settings").click();
    expect(shown("settings-voice")).toEqual(["false", "🔊Voiceoff"]);
    expect(shown("settings-fractal")).toEqual(["true", "🌿Fractal reflectionon"]);

    $("#settings-voice").click();
    expect([shown("settings-voice")[0], voice.on()]).toEqual(["true", true]);
    $("#settings-fractal").click();
    expect([shown("settings-fractal")[0], fractalOn()]).toEqual(["false", false]);
    // Kept: the voice on the gateway, as the 🔊 kept it; the fractal in the ui-state flag the 🌿 wrote.
    await vi.waitFor(() => expect(server.asked).toHaveLength(2));
    expect(server.asked[1]).toEqual({ method: "POST", body: { muted: false }, auth: "Bearer t" });
    expect(getFlag("topbar:fractal", true)).toBe(false);
    expect(silenced).toBe(0);

    // A card opened again shows what applies now.
    closeTopbarCard();
    $("#nav-settings").click();
    expect([shown("settings-voice")[0], shown("settings-fractal")[0]]).toEqual(["true", "false"]);

    // Off is quiet at once.
    $("#settings-voice").click();
    expect([voice.on(), silenced]).toEqual([false, 1]);
    await vi.waitFor(() => expect(server.asked.at(-1)!.body).toEqual({ muted: true }));
  });

  it("show the gateway's first answer even when the card is already open", async () => {
    const { voice } = voiceAt(true);
    mount(voice);
    $("#nav-settings").click();
    expect(shown("settings-voice")[0]).toBe("true"); // on until the gateway answers, as the 🔊 shipped
    await vi.waitFor(() => expect(shown("settings-voice")[0]).toBe("false"));
  });

  it("a voice change the gateway does not keep stays as pressed, and the switch says so for 5 s", async () => {
    const { voice, server } = voiceAt(false, 500);
    // The gateway's first answer is in (the page starts "on" before it, and so does this gateway).
    await vi.waitFor(() => expect(server.asked).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    mount(voice);
    $("#nav-settings").click();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    $("#settings-voice").click();
    await vi.waitFor(() =>
      expect($("#settings-voice").classList.contains("settings-switch-error")).toBe(true),
    );
    expect([voice.on(), shown("settings-voice")[0]]).toEqual([false, "false"]);
    vi.advanceTimersByTime(5000);
    expect($("#settings-voice").classList.contains("settings-switch-error")).toBe(false);
  });
});

describe("the Area tabs switch", () => {
  it("shows the area book's state and hands a press to the page", () => {
    let on = false;
    const pressed: boolean[] = [];
    mountSettingsButton($("#nav-foot"), {
      text: (s) => s,
      switches: [
        areaTabsSettingsSwitch({
          on: () => on,
          set: (next) => {
            pressed.push(next);
            on = next;
          },
        }),
      ],
      openConfig: () => {},
    });
    $("#nav-settings").click();
    expect(shown("settings-areas")).toEqual(["false", "🗂️Area tabsoff"]);
    $("#settings-areas").click();
    expect([pressed, shown("settings-areas")[0]]).toEqual([[true], "true"]);
    $("#settings-areas").click();
    expect([pressed, shown("settings-areas")[0]]).toEqual([[true, false], "false"]);
  });
});

describe("the pages", () => {
  it("stand in the column since 2026-12-13: the card lists none of them", () => {
    mount(voiceAt(false).voice);
    $("#nav-settings").click();
    expect(card()!.querySelector("h6, .settings-pages")).toBeNull();
    expect(card()!.textContent).not.toContain("Overview");
  });
});

describe("the ⚙ in the page's language", () => {
  afterEach(() => {
    closeTopbarCard();
    document.body.innerHTML = "";
  });

  it("writes its hint and switch labels again in the new language when the language changes", () => {
    document.body.innerHTML = COLUMN;
    let es = true;
    const text = (en: string) =>
      es
        ? (({ Settings: "Ajustes", Voice: "Voz", on: "sí", off: "no" } as Record<string, string>)[
            en
          ] ?? en)
        : en;
    let on = true;
    mountSettingsButton($("#nav-foot"), {
      text,
      switches: [
        { id: "sw-voice", icon: "🔊", label: "Voice", on: () => on, set: (v) => void (on = v) },
      ],
      openConfig: () => {},
    });
    $("#nav-settings").click();
    expect($("#nav-settings").dataset.hint).toBe("Ajustes");
    expect($("#sw-voice").textContent).toContain("Voz");
    es = false;
    refreshSettingsSwitches();
    expect($("#nav-settings").dataset.hint).toBe("Settings");
    expect($("#nav-settings").getAttribute("aria-label")).toBe("Settings");
    expect($("#sw-voice").textContent).toContain("Voice");
    expect($("#sw-voice").textContent).toContain("on");
    expect($("#sw-voice").textContent).not.toMatch(/Voz|sí/);
  });
});

describe("the language switch", () => {
  it("fills the open card again in the new language, look rows included, and keeps the focus", () => {
    document.body.innerHTML = COLUMN;
    let es = true;
    const words: Record<string, string> = {
      "All settings…": "Todos los ajustes…",
      "Big text": "Letra grande",
      Español: "Español",
    };
    const text = (en: string) => (es ? (words[en] ?? en) : en);
    mountSettingsButton($("#nav-foot"), {
      text,
      fillLook: (c) => {
        const b = document.createElement("button");
        b.className = "look-row";
        b.textContent = text("Big text");
        c.append(b);
      },
      switches: [
        { id: "sw-lang", icon: "🇪🇸", label: "Español", on: () => es, set: (v) => void (es = v) },
      ],
      openConfig: () => {},
    });
    $("#nav-settings").click();
    $("#sw-lang").focus();
    expect(card()!.textContent).toContain("Letra grande");
    es = false;
    refreshSettingsLanguage();
    expect(card()!.textContent).toContain("Big text");
    expect(card()!.textContent).toContain("All settings…");
    expect(card()!.textContent).not.toMatch(/Letra grande|Todos los ajustes/);
    expect(card()!.querySelectorAll(".look-row")).toHaveLength(1);
    expect(document.activeElement?.id).toBe("sw-lang");
  });

  it("does nothing while the card is shut", () => {
    mountSettingsButton($("#nav-foot"), { text: (en) => en, openConfig: () => {} });
    refreshSettingsLanguage();
    expect(card()).toBeNull();
  });
});
