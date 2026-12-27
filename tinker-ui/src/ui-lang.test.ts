import { afterEach, describe, expect, it } from "vitest";
import { readDocInPageLang, translatingPage } from "./doc-in-spanish.js";
import { fortuneFor, SPANISH_FORTUNES } from "./fortune-button.js";
import { settingsSwitchRow } from "./settings-button.js";
import { isUiLang, loadUiLangPack, UI_LANGS, uiLangWord } from "./ui-lang-packs.js";
import { startUiLang, uiLangField, uiLangNow, UI_SPANISH } from "./ui-lang.js";
import { PATTERNS_ES } from "./ui-patterns-es.js";
import { spanishFor } from "./ui-translate.js";

const languages = UI_LANGS.filter(({ code }) => code !== "en");
const slots = (text: string) => (text.match(/\{[a-zA-Z0-9_]+\}/g) ?? []).sort().join(",");
afterEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
  document.documentElement.lang = "en";
});

describe("language packs", () => {
  it.each(languages)(
    "keeps $code in sync with all Spanish labels, placeholders and patterns",
    async ({ code }) => {
      const pack = (await loadUiLangPack(code))!;
      const missing = Object.keys(UI_SPANISH).filter((key) => !pack.dict[key]?.trim());
      expect(missing).toEqual([]);
      expect(Object.keys(pack.dict).filter((key) => slots(key) !== slots(pack.dict[key]))).toEqual(
        [],
      );
      expect(pack.patterns.map((p) => p.re.toString())).toEqual(
        PATTERNS_ES.map((p) => p.re.toString()),
      );
      for (const text of [
        "1 message",
        "2 messages",
        "0 unread",
        "1 task · all open",
        "since 08:13",
      ]) {
        const shown = spanishFor(text, pack.dict, [], pack.patterns);
        expect(shown ?? text).toContain(text.match(/[0-9:]+/)![0]);
      }
      const prompt = spanishFor("Tell Atlas what you need in Delta…", pack.dict, [], pack.patterns);
      expect(prompt).toContain("Atlas");
      expect(prompt).toContain("Delta");
      expect(uiLangWord(code, "A newly introduced label")).toBe("A newly introduced label");
      expect(uiLangField(code)).toEqual({ uiLang: code });
      if (code !== "es") {
        const fortunes = SPANISH_FORTUNES.map((line) => pack.dict[line]);
        expect(fortunes.every(Boolean)).toBe(true);
        expect(fortunes).toContain(fortuneFor(code));
      }
      const requests: unknown[] = [];
      await readDocInPageLang(
        async (_method, params) => {
          requests.push(params);
          return { ok: true };
        },
        "guide.md",
        code,
      );
      expect(requests).toEqual([{ path: "guide.md", lang: code }]);
      expect(translatingPage("guide.md", code).type).toBe("text/html");
    },
  );

  it.each(languages)("keeps docket names and action targets intact in $code", async ({ code }) => {
    const at = new Date(2026, 10, 3, 12).getTime();
    document.body.innerHTML = `<button class="subject-badge" title="Read"><span class="subject-name">Read</span></button>
      <div id="butler-bubble">Read · 2 cards moved on</div>
      <span class="area-w"> to review</span>
      <span class="budget-updated">Updated 12:31:02 AM</span>
      <span class="budget-updated">Updated 1:15 PM</span>
      <span class="thal-sug-line">Default: Read · med</span>
      <span class="thal-sug-line">Smart: no suggestion yet, Thalamus picks</span>
      <span class="tk-h-runs"><span data-no-translate>Read</span> · effort High</span>
      <time class="tk-h-age">took &lt;1m</time>
      <span class="today">· 10 calls recorded today, 1 would differ</span>
      <span class="ts-asked">asked 2×</span>
      <span class="cache-legend-item">Files 17.1k</span><div class="cache-meta">
      <span>225.2k / 1.0M · 23% · of 1.0M · pre-call · Model Alpha</span><span class="cache-out">— out</span></div>
      <span class="tc-time" data-at="${at}">Tue</span><span class="tc-time" data-at="${at}">3 Nov</span>
      <span class="tc-verified">✓ 1 of 2 verified</span><span class="ts-label">Review</span>
      <button data-tasks-discuss="abc" aria-label="Discuss Read">Discuss</button>
      <button data-tasks-dismiss="abc" aria-label="Dismiss Read">Dismiss</button>`;
    await loadUiLangPack(code);
    const page = startUiLang(document.body, code, () => {});
    try {
      const labels = (selector: string) =>
        Array.from(document.querySelectorAll(selector), (el) => el.textContent);
      expect(labels(".area-w")).toEqual([" " + uiLangWord(code, "to review")]);
      expect(labels(".budget-updated")[0]).toContain("00:31:02");
      expect(labels(".budget-updated")[1]).toContain("13:15");
      expect(labels(".thal-sug-line")[0]).toBe(
        uiLangWord(code, "Default") + ": Read · " + uiLangWord(code, "Medium"),
      );
      expect(labels(".thal-sug-line")[1]).not.toContain("no suggestion");
      expect(labels(".tk-h-runs")[0]).toMatch(/^Read · /);
      expect(labels(".tk-h-runs")[0]).not.toContain("effort High");
      expect(labels(".tk-h-age")[0]).toContain("<1m");
      expect(labels(".tk-h-age")[0]).not.toContain("took");
      expect(labels(".today")[0]).toMatch(/10\D+1\D*$/);
      expect(labels(".today")[0]).not.toContain("recorded today");
      expect(document.querySelector(".subject-name")!.textContent).toBe("Read");
      expect(document.querySelector(".subject-badge")!.getAttribute("title")).toBe("Read");
      expect(document.querySelector(".ts-label")!.textContent).toBe("Review");
      expect(document.querySelector(".tc-verified")!.textContent).not.toContain(" of ");
      expect(document.querySelector("#butler-bubble")!.textContent).toMatch(/^Read · .*2/);
      expect(document.querySelector("#butler-bubble")!.textContent).not.toContain("cards moved on");
      expect(document.querySelector(".ts-asked")!.textContent).not.toContain("asked");
      expect(document.querySelector(".cache-legend-item")!.textContent).toBe(
        uiLangWord(code, "Files") + " 17.1k",
      );
      const meta = document.querySelector(".cache-meta")!.textContent!;
      expect(meta).toContain("Model Alpha");
      expect(meta).not.toMatch(/ · of |pre-call|— out/);
      const times = document.querySelectorAll(".tc-time");
      expect(times[0].textContent).toBe(
        new Date(at).toLocaleDateString(code, { weekday: "short" }),
      );
      expect(times[1].textContent).toBe(
        new Date(at).toLocaleDateString(code, { day: "numeric", month: "short" }),
      );
      for (const action of ["Discuss", "Dismiss"]) {
        const button = document.querySelector(`[data-tasks-${action.toLowerCase()}="abc"]`)!;
        expect(button.textContent).toBe(uiLangWord(code, action));
        expect(button.getAttribute("aria-label")).toContain("Read");
        expect(button.getAttribute("aria-label")).not.toBe(action + " Read");
      }
      page.apply("en");
      expect(labels(".budget-updated")).toEqual(["Updated 12:31:02 AM", "Updated 1:15 PM"]);
      expect(labels(".thal-sug-line")[0]).toBe("Default: Read · med");
      expect(labels(".tk-h-runs")[0]).toBe("Read · effort High");
      expect(times[0].textContent).toBe("Tue");
      expect(times[1].textContent).toBe("3 Nov");
      expect(document.querySelector(".tc-verified")!.textContent).toBe("✓ 1 of 2 verified");
    } finally {
      page.translator.stop();
    }
  });

  it("uses one picker, keeps names and writing intact, and restores English", async () => {
    document.body.innerHTML =
      '<div id="docket">Docket</div><div class="tab-title">Read</div><div class="msg">Settings</div><textarea placeholder="Tell Atlas what you need in Delta…"></textarea>';
    const page = startUiLang(document.body, undefined, () => {});
    try {
      expect(page.now()).toBe("en");
      const { row, list } = settingsSwitchRow(page.settingsSwitch, page.text);
      document.body.append(row, list!);
      expect(list!.children.length).toBe(6);
      for (const { code, name } of [...languages, UI_LANGS[0]]) {
        row.click();
        expect(list!.hidden).toBe(false);
        list!.querySelector<HTMLButtonElement>(`[data-value="${code}"]`)!.click();
        await loadUiLangPack(code);
        await Promise.resolve();
        expect(list!.hidden).toBe(true);
        expect(document.documentElement.lang).toBe(code);
        expect(uiLangNow(undefined)).toBe(code);
        expect(row.textContent).toContain(name);
        expect(document.querySelector("#docket")!.textContent).toBe(uiLangWord(code, "Docket"));
        expect(document.querySelector(".tab-title")!.textContent).toBe("Read");
        expect(document.querySelector(".msg")!.textContent).toBe("Settings");
        expect(document.querySelector("textarea")!.placeholder).toContain("Delta");
      }
      expect(document.querySelector("textarea")!.placeholder).toBe(
        "Tell Atlas what you need in Delta…",
      );
      expect(uiLangField(page.now())).toEqual({});
    } finally {
      page.translator.stop();
    }
  });

  it("ignores an unknown stored value and never puts a language on English requests", () => {
    expect(isUiLang("toString")).toBe(false);
    expect(uiLangNow(undefined, { getItem: () => "unknown" })).toBe("en");
    expect(uiLangField("en")).toEqual({});
  });
});
