import { describe, expect, it } from "vitest";
import {
  closingAnswer,
  LOOK_STORAGE_KEY,
  leaveQuestion,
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
    });
    expect(look).toMatchObject({ lang: "en", greeting: "What are we doing today?", shortcuts: [] });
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
