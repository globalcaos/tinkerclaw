import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { registerProjectEdit, resetProjectEditForTest } from "./look-part-project-edit.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";
import { readProjectsSetting } from "./projects-settings.js";
import { startProjects } from "./projects.js";

// Look part projectEdit (2026-12-22, from Zen's page, INVENTORY rows 15-17): "＋ New project" on top of the list,
// "Convert to project" in a tab's menu, "Rename" in a project's window. The server is a stand-in: what the page asks of
// it is what is checked (the server's own rules: extensions/tinkerclaw-tinker/projects.test.ts).

const SKELETON = `<div id="app">
  <nav class="sidebar"><button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button></nav>
  <div class="chat-area"><div id="messages"></div>
    <div class="chat-input"><textarea id="chat-textarea"></textarea></div></div></div>`;

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now);
}
let lang: "en" | "es" = "en";
const app = {
  text: (s: string) => lookText(lang, s),
  headers: () => ({ Authorization: "Bearer house" }),
} as unknown as LookApp;

type Asked = { url: string; method: string; body: Record<string, unknown> | null };
let asked: Asked[];
let created: Array<{ name: string }>;
let answerPost: (body: Record<string, unknown>) => [number, unknown];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const posts = () => asked.filter((a) => a.method === "POST");
const lists = () => asked.filter((a) => a.method === "GET" && !a.url.includes("?"));
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);
const key = (el: Element, name: string) =>
  el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
const flush = () => new Promise((r) => setTimeout(r, 0));

let undo: () => void;
async function page() {
  const projects = startProjects(readProjectsSetting({})!, {
    text: app.text,
    headers: app.headers,
    openChat: vi.fn(),
    saveTabs: vi.fn(),
    renderTabs: vi.fn(),
  });
  projects.mount(() => {});
  await vi.waitFor(() =>
    expect(document.querySelectorAll(".project-row").length).toBeGreaterThan(0),
  );
  $("#projects-btn")!.click();
  await flush();
}

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  resetProjectEditForTest();
  now = base;
  lang = "en";
  publishLook(now, true);
  setLookApp(app);
  undo = registerProjectEdit();
  document.body.innerHTML = SKELETON;
  asked = [];
  created = [];
  answerPost = (body) => {
    created.push({ name: String(body.name) });
    return [201, { ok: true, name: body.name }];
  };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    asked.push({ url, method, body });
    if (method === "POST") {
      const [status, out] = answerPost(body!);
      return json(status, out);
    }
    if (url.includes("?name=")) {
      return json(200, { name: "Garden", parts: [{ part: "sheet", text: "Be kind." }] });
    }
    return json(200, { projects: [{ name: "Garden", icon: "house" }, ...created] });
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(() => {
  undo();
  resetProjectEditForTest();
  resetLookPartsForTest();
  resetLookSlotsForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the New project row", () => {
  it("off: the list is as it ships; ON → OFF → ON puts the row on top, takes it away, puts back one", async () => {
    await page();
    const shipped = $("#projects-list")!.innerHTML;
    expect($(".look-new-project")).toBeNull();
    setParts({ projectEdit: true });
    expect(document.querySelectorAll(".look-new-project")).toHaveLength(1);
    // Under the heading, above every project.
    expect($("#projects-list")!.children[1].classList.contains("look-new-project")).toBe(true);
    setParts({});
    expect($("#projects-list")!.innerHTML).toBe(shipped);
    setParts({ projectEdit: true });
    expect(document.querySelectorAll(".look-new-project")).toHaveLength(1);
  });

  it("a press gives a name box; Enter makes the project once, says so and reads the list again", async () => {
    await page();
    setParts({ projectEdit: true });
    $<HTMLButtonElement>(".look-new-project .project-open")!.click();
    const input = $<HTMLInputElement>(".look-new-project input")!;
    expect($("#projects-list")!.hidden).toBe(false);
    expect(document.activeElement).toBe(input);
    input.value = "  Tea  ";
    const before = lists().length;
    key(input, "Enter");
    key(input, "Enter");
    await vi.waitFor(() =>
      expect($("#look-project-note")?.textContent).toBe("Project “Tea” made."),
    );
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      url: "/tinker/api/projects",
      body: { action: "create", name: "Tea" },
    });
    await vi.waitFor(() => expect(lists().length).toBe(before + 1));
    await vi.waitFor(() =>
      expect([...document.querySelectorAll(".project-name")].map((n) => n.textContent)).toContain(
        "Tea",
      ),
    );
    // The list stays open, with a fresh row, until a click outside.
    expect($("#projects-list")!.hidden).toBe(false);
    expect($(".look-new-project input")).toBeNull();
    $("#messages")!.click();
    expect($("#projects-list")!.hidden).toBe(true);
  });

  it("a name that is a project already: told, nothing else; the box stays for another name", async () => {
    await page();
    setParts({ projectEdit: true });
    answerPost = () => [409, { error: "exists" }];
    $<HTMLButtonElement>(".look-new-project .project-open")!.click();
    const input = $<HTMLInputElement>(".look-new-project input")!;
    input.value = "Garden";
    key(input, "Enter");
    await vi.waitFor(() =>
      expect($("#look-project-note")?.textContent).toBe("“Garden” is a project already."),
    );
    expect(input.disabled).toBe(false);
    expect(input.isConnected).toBe(true);
  });

  it("Escape or an empty name puts the row back and keeps the list open; nothing is asked", async () => {
    await page();
    setParts({ projectEdit: true });
    for (const how of ["Escape", "Enter"]) {
      $<HTMLButtonElement>(".look-new-project .project-open")!.click();
      key($(".look-new-project input")!, how);
      expect($(".look-new-project input")).toBeNull();
      expect($("#projects-list")!.hidden).toBe(false);
    }
    expect(posts()).toEqual([]);
  });

  it("in Spanish", async () => {
    lang = "es";
    await page();
    setParts({ projectEdit: true });
    expect($(".look-new-project .project-name")!.textContent).toBe("Nuevo proyecto");
  });
});

describe("Rename in a project's window", () => {
  const openWindow = async () => {
    $<HTMLButtonElement>(".project-edit")!.click();
    await vi.waitFor(() => expect($("#project-window textarea")).not.toBeNull());
  };

  it("off: the ⚙ opens the window as it ships, with no Rename", async () => {
    await page();
    await openWindow();
    expect($(".look-project-rename")).toBeNull();
  });

  it("on: Rename beside the title changes only the name; the window closes and the list is read again", async () => {
    await page();
    setParts({ projectEdit: true });
    await openWindow();
    expect(document.querySelectorAll("#project-window")).toHaveLength(1);
    const rename = $<HTMLButtonElement>(".look-project-rename button")!;
    expect(rename.textContent).toBe("Rename");
    answerPost = (body) => [200, { ok: true, name: body.to }];
    rename.click();
    const input = $<HTMLInputElement>(".look-project-rename input")!;
    expect(input.value).toBe("Garden");
    input.value = "Yard";
    key(input, "Enter");
    await vi.waitFor(() => expect($("#look-project-note")?.textContent).toBe("Now called “Yard”."));
    expect(posts().map((p) => p.body)).toEqual([{ action: "rename", name: "Garden", to: "Yard" }]);
    expect($("#project-window")).toBeNull();
  });

  it("the same name, Escape or no name ask nothing; a refused name is told and the box stays", async () => {
    await page();
    setParts({ projectEdit: true });
    await openWindow();
    for (const [value, how] of [
      ["Garden", "Enter"],
      ["Yard", "Escape"],
      ["", "Enter"],
    ]) {
      $<HTMLButtonElement>(".look-project-rename button")!.click();
      const input = $<HTMLInputElement>(".look-project-rename input")!;
      input.value = value;
      key(input, how);
      expect($(".look-project-rename input")).toBeNull();
    }
    expect(posts()).toEqual([]);
    // Escape inside the box does not close the window.
    expect($("#project-window")).not.toBeNull();
    answerPost = () => [409, { error: "exists" }];
    $<HTMLButtonElement>(".look-project-rename button")!.click();
    const input = $<HTMLInputElement>(".look-project-rename input")!;
    input.value = "Choir";
    key(input, "Enter");
    await vi.waitFor(() =>
      expect($("#look-project-note")?.textContent).toBe("Another project has that name."),
    );
    expect(input.isConnected).toBe(true);
    expect($("#project-window")).not.toBeNull();
  });

  it("a project the install config names: told to rename it there, in English and Spanish", async () => {
    const said = "This project is set in the install config; rename it there.";
    expect(lookText("es", said)).toBe(
      "Este proyecto está en la configuración de la instalación; cámbiale el nombre allí.",
    );
    await page();
    setParts({ projectEdit: true });
    await openWindow();
    answerPost = () => [422, { error: "configured" }];
    $<HTMLButtonElement>(".look-project-rename button")!.click();
    const input = $<HTMLInputElement>(".look-project-rename input")!;
    input.value = "Yard";
    key(input, "Enter");
    await vi.waitFor(() => expect($("#look-project-note")?.textContent).toBe(said));
    expect(input.isConnected).toBe(true);
    expect($("#project-window")).not.toBeNull();
  });

  it("an edit in the instructions puts Rename to sleep: a save would look for the old name", async () => {
    await page();
    setParts({ projectEdit: true });
    await openWindow();
    const box = $<HTMLTextAreaElement>("#project-window textarea")!;
    box.value = "Be very kind.";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    expect($<HTMLButtonElement>(".look-project-rename button")!.disabled).toBe(true);
  });
});

describe("Convert to project in a tab's menu", () => {
  it("off: no row; on: one row for a tab that is not Main and not a project yet, and it makes the project", async () => {
    await page();
    const items = (kind: "area" | "chat", id: string, name: string) =>
      lookSlots.tabMenu.items({ kind, id, name });
    expect(items("area", "a1", "Tea room")).toEqual([]);
    setParts({ projectEdit: true });
    expect(items("area", "main", "Anything")).toEqual([]);
    expect(items("area", "a2", "Principal")).toEqual([]);
    expect(items("chat", "c1", "garden")).toEqual([]);
    expect(items("chat", "c1", "  ")).toEqual([]);
    const [item, ...rest] = items("area", "a1", " Tea room ");
    expect(rest).toEqual([]);
    expect(item.label).toBe("Convert to project");
    item.run();
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].body).toEqual({ action: "create", name: "Tea room" });
    setParts({});
    expect(items("area", "a1", "Tea room")).toEqual([]);
  });

  it("a name the server would refuse, or a tab still called New tab, gets no row", async () => {
    await page();
    setParts({ projectEdit: true });
    const items = (name: string) => lookSlots.tabMenu.items({ kind: "chat", id: "c1", name });
    expect(items("x".repeat(81))).toEqual([]);
    expect(items("New tab")).toEqual([]);
    expect(items("x".repeat(80))).toHaveLength(1);
    lang = "es";
    expect(items("Nueva")).toEqual([]);
  });

  it("an install without projects offers nothing", () => {
    setParts({ projectEdit: true });
    expect(lookSlots.tabMenu.items({ kind: "area", id: "a1", name: "Tea room" })).toEqual([]);
  });

  it("in Spanish", async () => {
    lang = "es";
    await page();
    setParts({ projectEdit: true });
    const [item] = lookSlots.tabMenu.items({ kind: "area", id: "a1", name: "Té" });
    expect(item.label).toBe("Convertir en proyecto");
  });
});
