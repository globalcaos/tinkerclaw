import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { partsOff } from "./look-parts.js";
import {
  closingAnswer,
  LOOK_STORAGE_KEY,
  leaveQuestion,
  loadPagePresets,
  lookStorageKey,
  lookText,
  readLookChoices,
  readLookSetting,
  saveLookChoices,
} from "./look-settings.js";

/** Stands in for the browser's storage. */
function memory(initial: Record<string, string> = {}) {
  const kept = new Map(Object.entries(initial));
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
  };
}

/**
 * The install's own looks file lay only in tinker-ui/dist/, which every page build empties: the "Whose look" row was
 * gone after the next build, with no error (2026-12-24). Its home is public/, which Vite copies into dist/ by default.
 * The repo is public and a label can be a person's name, so git must skip the file.
 */
describe("the install's own looks file", () => {
  it("lives where a page build keeps it, out of git", () => {
    const root = [".", ".."]
      .map((p) => join(process.cwd(), p))
      .find((p) => existsSync(join(p, "tinker-ui/vite.config.ts")));
    if (!root) throw new Error(`repo root not found from ${process.cwd()}`);
    const ignored = readFileSync(join(root, ".gitignore"), "utf8").split("\n");
    expect(ignored).toContain("tinker-ui/public/look-presets.json");
    const config = readFileSync(join(root, "tinker-ui/vite.config.ts"), "utf8");
    expect(config).not.toMatch(/\b(publicDir|copyPublicDir)\b/);
  });
});

describe("looks served with the page", () => {
  const preset = { id: "ink", label: "Ink", choices: { theme: "ink" } };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("offers validated names without changing the reader's defaults", async () => {
    const setting = readLookSetting(undefined)!;
    const defaults = structuredClone(setting.defaults);
    const refresh = vi.fn();
    const get = vi.fn(async () => Response.json([preset, preset, { id: "mine", label: "Other" }]));
    vi.stubGlobal("fetch", get);
    await loadPagePresets(setting, undefined, refresh);
    expect(get).toHaveBeenCalledWith(`${import.meta.env.BASE_URL}look-presets.json`, {
      mode: "same-origin",
      cache: "no-cache",
    });
    expect(setting.presets).toEqual([preset]);
    expect(setting.defaults).toEqual(defaults);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("skips the file when disabled or when the gateway supplied a list, even an empty one", async () => {
    const get = vi.fn();
    vi.stubGlobal("fetch", get);
    await loadPagePresets(readLookSetting({ enabled: false }), undefined, vi.fn());
    for (const presets of [[], [preset]]) {
      const setting = readLookSetting({ presets })!;
      await loadPagePresets(setting, presets, vi.fn());
      expect(setting.presets).toEqual(presets);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps the normal menu when absent, offline or malformed", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("not JSON"));
    vi.stubGlobal("fetch", get);
    const setting = readLookSetting(undefined)!;
    const refresh = vi.fn();
    for (let n = 0; n < 3; n++) {
      await loadPagePresets(setting, undefined, refresh);
    }
    expect(setting.presets).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("the install's setting", () => {
  it("is nothing at all when it is switched off", () => {
    expect(readLookSetting({ enabled: false, theme: "linen" })).toBeNull();
  });

  it("left out, it is the page as it ships", () => {
    const look = readLookSetting(undefined)!;
    expect(look.defaults).toEqual({
      theme: "original",
      bigText: false,
      simple: false,
      foldSteps: false,
      yesNo: false,
      notify: false,
      detail: "full",
      // 2026-12-22: every part off, and the install's four settings that became choices, at their own defaults.
      parts: partsOff(),
      emblem: "none",
      openAtLatest: false,
      modelColors: "brand",
      lang: "en",
    });
    expect(look).toMatchObject({ lang: "en", greeting: "What are we doing today?", shortcuts: [] });
    expect(look.presets).toEqual([]);
  });

  it("speaks Spanish when the setting says so", () => {
    expect(readLookSetting({ lang: "es" })!.greeting).toBe("¿Qué hacemos hoy?");
  });

  it("opens tabs where they were left, unless the install says to open at the latest row", () => {
    expect(readLookSetting(undefined)!.openAtLatest).toBe(false);
    expect(readLookSetting({ openAtLatest: false })!.openAtLatest).toBe(false);
    expect(readLookSetting({ openAtLatest: true })!.openAtLatest).toBe(true);
  });

  it("colors the models panel by brand unless the install says by price", () => {
    expect(readLookSetting(undefined)!.modelColors).toBe("brand");
    expect(readLookSetting({ modelColors: "brand" })!.modelColors).toBe("brand");
    expect(readLookSetting({ modelColors: "rainbow" })!.modelColors).toBe("brand");
    expect(readLookSetting({ modelColors: "price" })!.modelColors).toBe("price");
  });

  it("takes the greeting and the shortcuts as written, without the blank ones", () => {
    const welcome = { greeting: " Good morning ", shortcuts: ["Garden", " ", "Invoices "] };
    expect(readLookSetting({ welcome })).toMatchObject({
      greeting: "Good morning",
      shortcuts: ["Garden", "Invoices"],
    });
  });
});

describe("this browser's choices", () => {
  const defaults = readLookSetting({ theme: "linen", layout: "simple" })!.defaults;

  it("keeps only what differs, so a new default reaches who never chose", () => {
    const store = memory();
    saveLookChoices({ ...defaults, bigText: true }, defaults, store);
    expect(store.kept.get(LOOK_STORAGE_KEY)).toBe('{"bigText":true}');
    expect(readLookChoices({ ...defaults, theme: "night" }, store)).toEqual({
      ...defaults,
      theme: "night",
      bigText: true,
    });
    saveLookChoices(defaults, defaults, store);
    expect(store.kept.get(LOOK_STORAGE_KEY)).toBe("{}");
  });

  it("switches off what the install switched on", () => {
    const store = memory();
    saveLookChoices({ ...defaults, simple: false }, defaults, store);
    expect(readLookChoices(defaults, store).simple).toBe(false);
  });

  it("a broken storage gives the install's look", () => {
    const broken = memory({ [LOOK_STORAGE_KEY]: "{not json" });
    expect(readLookChoices(defaults, broken)).toEqual(defaults);
    const odd = memory({ [LOOK_STORAGE_KEY]: '{"theme":"neon","bigText":"1","simple":null}' });
    expect(readLookChoices(defaults, odd)).toEqual(defaults);
    const refuses = () => {
      throw new Error("denied");
    };
    expect(readLookChoices(defaults, { getItem: refuses })).toEqual(defaults);
    expect(() => saveLookChoices(defaults, defaults, { setItem: refuses })).not.toThrow();
  });
});

it("a text with no translation stays in English, and English is never touched", () => {
  expect(lookText("es", "Send")).toBe("Enviar");
  expect(lookText("es", "vite build")).toBe("vite build");
  expect(lookText("en", "Send")).toBe("Send");
});

describe("the question that gets Yes/No buttons", () => {
  it.each([
    ["es", "Ya está el borrador.\n\n¿Lo envío?", "¿Lo envío?"],
    ["es", "Son tres ficheros. **¿Los borro de la carpeta?**", "¿Los borro de la carpeta?"],
    ["es", "¿Te lo preparo?", "¿Te lo preparo?"],
    ["fr", "Le brouillon est prêt. Voulez-vous que je le garde ?", "Voulez-vous que je le garde ?"],
    ["de", "Soll ich es speichern?", "Soll ich es speichern?"],
    ["pt-BR", "Quer que eu salve?", "Quer que eu salve?"],
    ["zh-CN", "草稿已完成。需要我保存吗？", "需要我保存吗？"],
    ["en", "The draft is ready. Shall I send it?", "Shall I send it?"],
    ["en", "Two are left.\n\n- Do you want me to delete them?", "Do you want me to delete them?"],
    ["en", "Done.\n> Would you like me to keep a copy?", "Would you like me to keep a copy?"],
  ] as const)("%s: %j", (lang, answer, question) => {
    expect(leaveQuestion(answer, lang)).toBe(question);
  });

  it.each([
    ["es", "¿Lo envío hoy o mañana?"],
    ["es", "¿Qué color prefieres?"],
    ["es", "¿Lo envío? Dime también la hora."],
    ["es", "¿Lo dejamos?"],
    ["en", "Shall I send it today or tomorrow?"],
    ["en", "Which one should I send?"],
    ["fr", "Dois-je choisir le rouge ou le bleu ?"],
    ["de", "Soll ich es heute oder morgen senden?"],
    ["pt-BR", "Quer que eu envie hoje ou amanhã?"],
    ["zh-CN", "要我今天还是明天发送吗？"],
    ["en", ""],
  ] as const)("%s, none for: %j", (lang, answer) => {
    expect(leaveQuestion(answer, lang)).toBe("");
  });
});

describe("the answer a chat ends with", () => {
  const say = (text: string, extra = {}) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    ...extra,
  });
  const prompt = { role: "user", content: "hello" };
  const toolResult = { role: "user", content: [{ type: "tool_result", content: "ok" }] };
  const promptText = (row: unknown) => {
    const { content } = row as { content: unknown };
    return typeof content === "string" ? content : null;
  };
  const answer = (...rows: unknown[]) => closingAnswer(rows, promptText);

  it("is the last text of the model, behind its tools, its thoughts and the page's own rows", () => {
    const rows = [prompt, say("a step"), toolResult, say("the answer")];
    expect(answer(...rows)).toBe("the answer");
    expect(
      answer(
        ...rows,
        toolResult,
        say("a thought", { _isReasoning: true }),
        say("2 s", { _isPhaseTiming: true }),
        say("🌿 FRACTAL: clean"),
      ),
    ).toBe("the answer");
  });

  it("is nothing once the reader has written again, and on an empty chat", () => {
    expect(answer(prompt, say("the answer"), prompt)).toBe("");
    expect(answer()).toBe("");
  });
});

describe("colour and detail, per person (2026-12-15)", () => {
  const defaults = readLookSetting(undefined)!.defaults;

  it("gives each signed-in person a key of their own, and the single-user page its old one", () => {
    expect(lookStorageKey("ana", true)).toBe(`${LOOK_STORAGE_KEY}@ana`);
    expect(lookStorageKey("ana", false)).toBe(`${LOOK_STORAGE_KEY}@ana`);
    expect(lookStorageKey(null, false)).toBe(LOOK_STORAGE_KEY);
    // Nobody known on a browser several people use: nothing is read, nothing is kept.
    expect(lookStorageKey(null, true)).toBeNull();
    expect(lookStorageKey("../x y", true)).toBe(`${LOOK_STORAGE_KEY}@xy`);
  });

  it("never shows one person's look to another on the same browser", () => {
    const store = memory();
    const a = lookStorageKey("user-a", true);
    const b = lookStorageKey("user-b", true);
    saveLookChoices({ ...defaults, theme: "violet", detail: "projects" }, defaults, store, a);
    expect(readLookChoices(defaults, store, a)).toMatchObject({
      theme: "violet",
      detail: "projects",
    });
    expect(readLookChoices(defaults, store, b)).toEqual(defaults);
    // The old shared key is not read for a person, nor while nobody is known.
    store.setItem(LOOK_STORAGE_KEY, JSON.stringify({ theme: "ink" }));
    expect(readLookChoices(defaults, store, b).theme).toBe("original");
    expect(readLookChoices(defaults, store, null)).toEqual(defaults);
  });

  it("keeps nothing while nobody is known", () => {
    const store = memory();
    saveLookChoices({ ...defaults, theme: "night" }, defaults, store, null);
    expect(store.kept.size).toBe(0);
  });

  it("keeps the colour and the detail apart: every colour goes with either detail", () => {
    const store = memory();
    for (const theme of ["original", "violet", "linen"] as const) {
      for (const detail of ["full", "projects"] as const) {
        saveLookChoices({ ...defaults, theme, detail }, defaults, store, "k");
        expect(readLookChoices(defaults, store, "k")).toMatchObject({ theme, detail });
      }
    }
  });

  it("takes the default detail from the install and ignores a detail it does not know", () => {
    expect(readLookSetting({ detail: "projects" })!.defaults.detail).toBe("projects");
    expect(readLookSetting({ detail: "everything" })!.defaults.detail).toBe("full");
    const store = memory({ k: JSON.stringify({ detail: "x" }) });
    expect(readLookChoices(defaults, store, "k").detail).toBe("full");
  });
});
