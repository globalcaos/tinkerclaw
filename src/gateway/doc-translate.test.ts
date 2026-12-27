// 2026-12-23: English documents used from a page in Spanish get one kept Spanish copy; the original is never written.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stripDictationNote } from "./chat-dictation.js";
import {
  isTranslationLanguage,
  PAGE_LANGUAGES,
  renderUiLangForAgent,
  stripUiLangNote,
} from "./chat-ui-lang.js";
import {
  __settleDocTranslationsForTest,
  checkTranslation,
  docTranslation,
  looksEnglish,
  sha256,
  spanishPathFor,
} from "./doc-translate.js";

const ENGLISH =
  "# Setup\n\nThis is the guide for the tool. You can run it when the gateway is up, and it will tell you what is " +
  "wrong with the install. Read it from the top to the end.\n\n```bash\nopenclaw status\n```\n";
const SPANISH =
  "# Instalación\n\nEsta es la guía de la herramienta. Puedes ejecutarla cuando el gateway esté en marcha y te dirá " +
  "qué falla en la instalación. Léela de principio a fin.\n\n```bash\nopenclaw status\n```\n";

describe("doc-translate", () => {
  let dir: string;
  let cache: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "doc-es-"));
    cache = path.join(dir, "cache");
  });
  afterEach(async () => {
    await __settleDocTranslationsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("tells English from Spanish prose", () => {
    expect(looksEnglish(ENGLISH)).toBe(true);
    expect(looksEnglish(SPANISH)).toBe(false);
  });

  it("makes the copy once, serves it after, and leaves the original byte-identical", async () => {
    const file = path.join(dir, "guide.md");
    fs.writeFileSync(file, ENGLISH);
    const before = sha256(fs.readFileSync(file));
    let runs = 0;
    const run = async () => (runs++, SPANISH);
    const first = docTranslation(file, { dir: cache, run });
    expect(first.status).toBe("pending");
    expect(docTranslation(file, { dir: cache, run }).status).toBe("pending"); // not started twice
    await __settleDocTranslationsForTest();
    const second = docTranslation(file, { dir: cache, run });
    expect(second.status).toBe("ready");
    expect(second.spanishPath).toBe(spanishPathFor(before, cache));
    expect(fs.readFileSync(second.spanishPath!, "utf8")).toBe(SPANISH);
    expect(runs).toBe(1);
    expect(sha256(fs.readFileSync(file))).toBe(before);
  });

  it("keeps simultaneous translations of the same original independent", async () => {
    const file = path.join(dir, "guide.md");
    fs.writeFileSync(file, ENGLISH);
    const calls: string[] = [];
    const run = async (task: string) => {
      calls.push(task);
      return task.includes("French") ? SPANISH.replace("Instalación", "Installation") : SPANISH;
    };
    for (const lang of ["fr", "es", "fr"] as const) {
      expect(docTranslation(file, { dir: cache, lang, run }).status).toBe("pending");
    }
    await __settleDocTranslationsForTest();
    const fr = docTranslation(file, { dir: cache, lang: "fr", run });
    const es = docTranslation(file, { dir: cache, lang: "es", run });
    expect(calls).toHaveLength(2);
    expect(fr.status).toBe("ready");
    expect(es.status).toBe("ready");
    expect(es.spanishPath).toBe(es.translatedPath);
    expect(fr.spanishPath).toBeUndefined();
    expect(fr.translatedPath).not.toBe(es.translatedPath);
    expect(fs.readFileSync(fr.translatedPath!, "utf8")).toContain("# Installation");
    expect(fs.readFileSync(es.translatedPath!, "utf8")).toBe(SPANISH);
    expect(fs.readFileSync(file, "utf8")).toBe(ENGLISH);
  });

  it("accepts compact Chinese text and still checks code fences", () => {
    const short =
      "# 设置\n\n这份指南介绍如何启动工具并检查安装是否正常。\n\n```bash\nopenclaw status\n```\n";
    expect(checkTranslation(ENGLISH, short, "zh-CN")).toEqual({ text: short });
    expect(checkTranslation(ENGLISH, short.replace("```bash", ""), "zh-CN")).toHaveProperty(
      "error",
    );
  });

  it("makes a new copy when the original changes", async () => {
    const file = path.join(dir, "guide.md");
    fs.writeFileSync(file, ENGLISH);
    docTranslation(file, { dir: cache, run: async () => SPANISH });
    await __settleDocTranslationsForTest();
    fs.appendFileSync(file, "\nOne more line for the reader of this file, as you can see.\n");
    expect(docTranslation(file, { dir: cache, run: async () => SPANISH }).status).toBe("pending");
  });

  it("keeps a bad answer out of the cache and says why", async () => {
    const file = path.join(dir, "guide.md");
    fs.writeFileSync(file, ENGLISH);
    docTranslation(file, { dir: cache, run: async () => "Claro, aquí tienes." });
    await new Promise((r) => setTimeout(r, 10));
    const after = docTranslation(file, { dir: cache, run: async () => SPANISH });
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/length/);
    expect(fs.existsSync(spanishPathFor(sha256(ENGLISH), cache))).toBe(false);
  });

  it("leaves code files and Spanish documents as they are", () => {
    const code = path.join(dir, "a.ts");
    fs.writeFileSync(code, "export const a = 1;");
    expect(docTranslation(code, { dir: cache }).status).toBe("original");
    const es = path.join(dir, "es.md");
    fs.writeFileSync(es, SPANISH);
    expect(docTranslation(es, { dir: cache }).status).toBe("original");
  });

  it("checks the answer: unwraps a fenced answer, refuses lost code blocks", () => {
    expect(checkTranslation(ENGLISH, "```markdown\n" + SPANISH + "```")).toEqual({ text: SPANISH });
    expect(
      checkTranslation(ENGLISH, SPANISH.replace(/```[\s\S]*```/, "openclaw status")),
    ).toHaveProperty("error");
  });
});

describe("chat-ui-lang", () => {
  it("keeps each language on one turn and refuses unknown language keys", () => {
    for (const code of Object.keys(PAGE_LANGUAGES)) {
      if (!isTranslationLanguage(code)) throw new Error(code);
      const note = renderUiLangForAgent(code);
      expect(note).toContain(PAGE_LANGUAGES[code]);
      expect(note).toContain(JSON.stringify(code));
      expect(stripUiLangNote("Hi\n\n" + note)).toBe("Hi");
    }
    for (const key of ["en", "../de", "constructor", "", null])
      expect(isTranslationLanguage(key)).toBe(false);
  });

  it("preserves the original Spanish note prefix and strips it after dictation", () => {
    expect(renderUiLangForAgent(undefined)).toBe("");
    const note = renderUiLangForAgent("es");
    expect(note).toMatch(/^\[Tinker page in Spanish: /);
    expect(note).not.toContain("\n");
    const dictation =
      "[Voice dictation, Spanish, local: 1 of 4 dictated words are unsure.]\n- «hola» 40 %";
    const stored = `Hola, ¿qué tal?\n\n${note}\n\n${dictation}`;
    expect(stripUiLangNote(stripDictationNote(stored))).toBe("Hola, ¿qué tal?");
    expect(stripUiLangNote(`Hola\n\n${note}`)).toBe("Hola");
  });
});
