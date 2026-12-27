// 2026-12-23: the Español switch puts the page's own words in Spanish and back, never what someone wrote.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDocInPageLang } from "./doc-in-spanish.js";
import { uiLangField, uiLangNow, UI_LANG_KEY, UI_SPANISH } from "./ui-lang.js";
import { spanishFor, startUiTranslator, type UiTranslator } from "./ui-translate.js";

const DICT = {
  Settings: "Ajustes",
  Send: "Enviar",
  "Search…": "Buscar…",
  "{n} chats": "{n} conversaciones",
  "Open {x}": "Abrir {x}",
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("ui-translate", () => {
  let t: UiTranslator | null = null;
  afterEach(() => {
    t?.stop();
    t = null;
    document.body.innerHTML = "";
  });

  it("puts known texts and attributes in Spanish, keeping their spaces", () => {
    document.body.innerHTML =
      '<button title="Settings"> Settings </button><textarea placeholder="Search…"></textarea><span>Unknown words</span>';
    t = startUiTranslator(document.body, DICT, { on: true });
    expect(document.querySelector("button")!.textContent).toBe(" Ajustes ");
    expect(document.querySelector("button")!.title).toBe("Ajustes");
    expect(document.querySelector("textarea")!.placeholder).toBe("Buscar…");
    expect(document.querySelector("span")!.textContent).toBe("Unknown words");
    expect(t.misses()).toEqual(["Unknown words"]);
  });

  it("never touches what someone wrote: message bodies, code, input text", () => {
    document.body.innerHTML =
      '<div class="msg assistant"><p>Send</p><button>Send</button><span class="msg-agent-badge">Settings</span></div>' +
      "<code>Send</code><textarea>Send</textarea>";
    t = startUiTranslator(document.body, DICT, { on: true });
    const msg = document.querySelector(".msg")!;
    expect(msg.querySelector("p")!.textContent).toBe("Send");
    expect(msg.querySelector("button")!.textContent).toBe("Enviar");
    expect(msg.querySelector(".msg-agent-badge")!.textContent).toBe("Ajustes");
    expect(document.querySelector("code")!.textContent).toBe("Send");
    expect(document.querySelector("textarea")!.value).toBe("Send");
  });

  it("gives English back when switched off, and Spanish again when on", () => {
    document.body.innerHTML = '<button aria-label="Send">Send</button>';
    t = startUiTranslator(document.body, DICT, { on: true });
    const b = document.querySelector("button")!;
    expect(b.textContent).toBe("Enviar");
    t.set(false);
    expect(b.textContent).toBe("Send");
    expect(b.getAttribute("aria-label")).toBe("Send");
    t.set(true);
    expect(b.textContent).toBe("Enviar");
  });

  it("follows the page as it changes, and leaves a text the page rewrote alone on the way back", async () => {
    t = startUiTranslator(document.body, DICT, { on: true });
    const b = document.createElement("button");
    b.textContent = "Settings";
    document.body.append(b);
    await flush();
    expect(b.textContent).toBe("Ajustes");
    b.firstChild!.textContent = "Send";
    await flush();
    expect(b.textContent).toBe("Enviar");
    b.firstChild!.textContent = "Something new";
    await flush();
    t.set(false);
    expect(b.textContent).toBe("Something new");
  });

  it("fills numbers and words into templates", () => {
    expect(spanishFor("12 chats", DICT, [])).toBeNull();
    document.body.innerHTML = "<b>12 chats</b><i>Open the map</i>";
    t = startUiTranslator(document.body, DICT, { on: true });
    expect(document.querySelector("b")!.textContent).toBe("12 conversaciones");
    expect(document.querySelector("i")!.textContent).toBe("Abrir the map");
  });

  it("builds texts with numbers and names from the pattern table, plurals included", () => {
    const es = (x: string) => spanishFor(x, UI_SPANISH);
    expect(es("Reasoning (9 steps, 13 tool calls)")).toBe(
      "Razonamiento (9 pasos, 13 llamadas a herramientas)",
    );
    expect(es("Reasoning (1 step, 1 tool call)")).toBe(
      "Razonamiento (1 paso, 1 llamada a herramienta)",
    );
    expect(es("8 items")).toBe("8 elementos");
    expect(es("1 chat")).toBeNull(); // "chat" is the Spanish word too
    expect(es("3 tasks")).toBe("3 tareas");
    expect(es("Updated 22:18:23")).toBe("Actualizado 22:18:23");
    expect(es("3 thinking")).toBe("3 pensando");
    expect(es("Tell Jarvis what you need in The Business…")).toBe(
      "Dile a Jarvis lo que necesitas en The Business…",
    );
    expect(es("Tell Goku what you need in ORBIS Projects…")).toBe(
      "Dile a Goku lo que necesitas en ORBIS Projects…",
    );
    expect(es("Tell the agent what you need in Main…")).toBe(
      "Dile al agente lo que necesitas en Main…",
    );
    expect(es("Workers · Main")).toBe("Trabajadores · Main");
    expect(es("0 open · 72 asleep")).toBe("0 abiertos · 72 dormidos");
    expect(es("No open workers")).toBe("No hay trabajadores abiertos");
    expect(es("Show him")).toBe("Mostrarlo");
    expect(Object.values(UI_SPANISH).filter((v) => /\bworkers?\b/i.test(v))).toEqual([]);
    expect(es("2 models worked on this turn")).toBe("2 modelos trabajaron en este turno");
    expect(es("Configured primary: Claude Opus 5.5")).toBe(
      "Principal configurado: Claude Opus 5.5",
    );
    expect(es("Automated message from the gateway · restart recovery")).toBe(
      "Mensaje automático del gateway · recuperación tras reinicio",
    );
    expect(es("Automated message from Goku")).toBe("Mensaje automático de Goku");
    expect(es("Unknown 4 words")).toBeNull();
  });

  it("counts a subject's messages and unread in Spanish, singular and plural, and names the effort strip", () => {
    const es = (x: string) => spanishFor(x, UI_SPANISH);
    expect(es("· 8 messages")).toBe("· 8 mensajes");
    expect(es("1 message")).toBe("1 mensaje");
    expect(es("· 7 earlier messages")).toBe("· 7 mensajes anteriores");
    expect(es("1 earlier message")).toBe("1 mensaje anterior");
    expect(es("· 4 unread")).toBe("· 4 sin leer");
    expect(es("1 unread")).toBe("1 sin leer");
    expect(es("unseen")).toBe("sin ver");
    expect(es("· dismissed · 3 messages")).toBe("· descartado · 3 mensajes");
    expect(es("1 interim message")).toBe("1 mensaje intermedio");
    expect(es("4 interim messages")).toBe("4 mensajes intermedios");
    expect(es("· nothing of it in this chat yet")).toBe("· aún no hay nada de esto en este chat");
    expect(["MODEL", "BIAS", "unread"].map(es)).toEqual(["MODELO", "PREFERENCIA", "sin leer"]);
    expect(es("mega-chat")).toBe("chat del área");
    expect(es("Revise the mega-chat")).toBeNull(); // a chat's title stays as written
    expect(["EFFORT", "Min", "Med", "xHi", "model"].map(es)).toEqual([
      "ESFUERZO",
      "Mín.",
      "Med.",
      "xAlto",
      "modelo",
    ]);
  });

  it("puts the docket and the worker card in Spanish, plurals included (round 4)", () => {
    const es = (x: string) => spanishFor(x, UI_SPANISH);
    expect(["Running", "Blocked", "Verified", "WORKING"].map(es)).toEqual([
      "En marcha",
      "Bloqueada",
      "Verificada",
      "TRABAJANDO",
    ]);
    expect(es("Other open topics (6)")).toBe("Otros temas abiertos (6)");
    expect(es("16 quiet topics")).toBe("16 temas en calma");
    expect(es("1 quiet topic")).toBe("1 tema en calma");
    expect(es("Done earlier (43)")).toBe("Hechas antes (43)");
    expect(es("Cleared for you (16)")).toBe("Retiradas por Jarvis (16)");
    expect(es("Dismissed (2)")).toBe("Descartadas (2)");
    expect(es("since 08:13")).toBe("desde 08:13");
    expect(es("Show 3 more")).toBe("Mostrar 3 más");
    expect(es("1 more task")).toBe("1 tarea más");
    expect(es("1 task · all open")).toBe("1 tarea · abierta");
    expect(es("6 tasks · 2 open · 1 needs you")).toBe("6 tareas · 2 abiertas · 1 te necesita");
    expect(es("3 tasks · all open · 2 needs you")).toBe(
      "3 tareas · todas abiertas · 2 te necesitan",
    );
    expect(es("· effort Medium")).toBe("· esfuerzo Medio");
    expect(es("last effort High")).toBe("último esfuerzo Alto");
    expect(es("Idle — waiting for the first model call.")).toBe(
      "En reposo: esperando la primera llamada al modelo.",
    );
  });

  it("puts a chart's own axis words in Spanish, and leaves a name in the chart alone", () => {
    document.body.innerHTML =
      '<svg><text id="a">xHi</text><text id="b">Clone first: README</text></svg>';
    t = startUiTranslator(document.body, UI_SPANISH, { on: true });
    expect(document.getElementById("a")?.textContent).toBe("xAlto");
    expect(document.getElementById("b")?.textContent).toBe("Clone first: README");
  });

  it("sets aside an emoji, bullet or arrow in front and matches the words after it", () => {
    const es = (x: string) => spanishFor(x, UI_SPANISH);
    expect(es("▸ Reasoning (2 steps, 3 tool calls)")).toBe(
      "▸ Razonamiento (2 pasos, 3 llamadas a herramientas)",
    );
    expect(es("· 8 items")).toBe("· 8 elementos");
    expect(es("🧠 Memory recall")).toBe("🧠 Recuerdo de memoria");
    expect(es("🛑 Authentication failed")).toBe("🛑 La autenticación ha fallado");
    expect(es("· 3")).toBeNull();
  });

  it("switched off, puts back in English only what the page reported writing in Spanish", () => {
    t = startUiTranslator(
      document.body,
      { ...DICT, on: "sí", Projects: "Proyectos" },
      { on: true },
    );
    // Written by the page with its own text helper while Spanish was on: the translator never replaced these.
    document.body.innerHTML =
      '<button id="g" data-hint="Ajustes"></button><b class="state">sí</b>' +
      '<nav><a class="chat-name">Proyectos</a></nav>' +
      '<div class="msg"><p>sí</p><button class="choice-btn">sí</button></div>';
    t.wrote("Ajustes", "Settings");
    t.wrote("sí", "on");
    t.set(false);
    expect(document.getElementById("g")!.dataset.hint).toBe("Settings");
    expect(document.querySelector("b")!.textContent).toBe("on");
    expect(document.querySelector(".chat-name")!.textContent).toBe("Proyectos"); // a name someone gave
    expect(document.querySelector(".msg p")!.textContent).toBe("sí"); // someone's writing stays
    expect(document.querySelector(".choice-btn")!.textContent).toBe("sí"); // an answer's button stays
  });

  it("keeps a command, path or id whole: only a bullet or emoji with a space after it is set aside", () => {
    const es = (x: string) => spanishFor(x, { ...UI_SPANISH, new: "nuevo", compact: "compactar" });
    expect(es("/compact")).toBeNull();
    expect(es("--compact")).toBeNull();
    expect(es("_new")).toBeNull();
  });

  it("does nothing while off", () => {
    document.body.innerHTML = "<button>Send</button>";
    t = startUiTranslator(document.body, DICT, { on: false });
    expect(document.querySelector("button")!.textContent).toBe("Send");
  });
});

describe("ui-lang", () => {
  // The page suite shares one localStorage between files (`isolate: false`), so a file that ran
  // before this one can leave its language choice behind: clear it before a test too.
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("keeps the choice in this browser, else follows the install, else English", () => {
    expect(uiLangNow(undefined)).toBe("en");
    expect(uiLangNow("es")).toBe("es");
    localStorage.setItem(UI_LANG_KEY, "en");
    expect(uiLangNow("es")).toBe("en");
    localStorage.setItem(UI_LANG_KEY, "es");
    expect(uiLangNow(undefined)).toBe("es");
  });

  it("adds uiLang to a prompt only in Spanish", () => {
    expect(uiLangField("en")).toEqual({});
    expect(uiLangField("es")).toEqual({ uiLang: "es" });
  });

  it("knows the look's words and the page's", () => {
    expect(UI_SPANISH.Projects).toBe("Proyectos");
    expect(UI_SPANISH.Settings).toBe("Ajustes");
  });
});

describe("doc-in-spanish", () => {
  it("reads in English as before when the page is English or the file is no document", async () => {
    const calls: unknown[] = [];
    const req = async (_m: string, p: Record<string, unknown>) => (calls.push(p), { ok: true });
    await readDocInPageLang(req, "/a/b.md", "en");
    await readDocInPageLang(req, "/a/b.png", "es");
    expect(calls).toEqual([{ path: "/a/b.md" }, { path: "/a/b.png" }]);
  });

  it("asks again while the Spanish copy is made, telling the tab once", async () => {
    const answers = ["pending", "pending", "cache"];
    let waits = 0;
    const res = await readDocInPageLang(
      async () => ({ ok: true, translation: answers.shift() as "pending" }),
      "/a/b.md",
      "es",
      () => waits++,
      async () => {},
    );
    expect(res.translation).toBe("cache");
    expect(waits).toBe(1);
  });
});
