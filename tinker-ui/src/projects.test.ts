import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookText } from "./look-settings.js";
import { openProjectWindow } from "./project-window.js";
import {
  markProjectTab,
  PROJECT_ICONS,
  type Project,
  projectEmoji,
  projectOfTab,
  projectTitle,
  readProjectsSetting,
  type ProjectTab,
  toProject,
} from "./projects-settings.js";
import { startProjects } from "./projects.js";
import { resolveTitleKind, sendTitleAction, turnEndTitleAction } from "./tab-title-policy.js";

// The page is a stand-in here: the few elements projects.ts reaches for, under the ids and classes app.ts gives them. What
// app.ts does with a project's chat is lifted from its source and run. How it all looks is for a browser to show.
const SKELETON = `<div id="app">
  <nav class="sidebar"><button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button><div class="nav-sep"></div></nav>
  <div class="chat-area"><div id="messages"></div>
    <div class="chat-input"><textarea id="chat-textarea"></textarea></div></div></div>`;
const APP = readFileSync(path.join(__dirname, "app.ts"), "utf8");
const GARDEN: Project = { name: "Garden", icon: "house" };
const LIST = [{ name: "Garden", icon: "house" }, { name: "Choir" }];

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const buttons = (root: string) => [
  ...document.querySelectorAll<HTMLButtonElement>(`${root} button`),
];
const press = (root: string, label: string) =>
  buttons(root)
    .find((b) => b.textContent === label)!
    .click();
const key = (el: Element, name: string) => {
  const e = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e;
};
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** Functions of app.ts, lifted from its source and run with stand-ins for what they reach for. */
function lift<T>(names: string[], scope: Record<string, unknown>): T {
  const source = names.map((name) => {
    const start = APP.indexOf(`\nfunction ${name}(`);
    expect(start, name).toBeGreaterThan(0);
    return APP.slice(start, APP.indexOf("\n}\n", start) + 3);
  });
  const js = ts.transpile(source.join("\n"), { target: ts.ScriptTarget.ES2022 });
  return new Function(...Object.keys(scope), `${js}\nreturn { ${names.join(", ")} };`)(
    ...Object.values(scope),
  ) as T;
}

let asked: Array<{ url: string; init?: RequestInit }>;
let server: (url: string, init?: RequestInit) => Response | Promise<Response>;

beforeEach(() => {
  document.body.innerHTML = SKELETON;
  asked = [];
  server = () => answer(200, { projects: LIST });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    return await server(url, init);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  // jsdom has the element but not what opens and closes it.
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(() => {
  // A window a test left open still listens to the page being left.
  for (const label of ["Close", "Cerrar", "Close without saving"]) {
    buttons("#project-window")
      .find((b) => b.textContent === label)
      ?.click();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.body.className = "";
});

async function start(raw: Record<string, unknown> = {}, lang: "en" | "es" = "en") {
  const page = { openChat: vi.fn(), saveTabs: vi.fn(), renderTabs: vi.fn(), showChat: vi.fn() };
  const projects = startProjects(readProjectsSetting({ ...raw })!, {
    text: (s) => lookText(lang, s),
    headers: () => ({ Authorization: "Bearer t" }),
    ...page,
  });
  projects.mount(page.showChat);
  await vi.waitFor(() =>
    expect($("#projects-list p").textContent).not.toMatch(/no projects|no hay/),
  );
  return { projects, page };
}

describe("the setting", () => {
  it("none: no projects. An empty one has the defaults, and 0 messages stays 0", () => {
    expect(readProjectsSetting(undefined)).toBeNull();
    expect(readProjectsSetting({})).toEqual({
      openPhrase: "Project {name}: ",
      longChatMessages: 30,
    });
    expect(readProjectsSetting({ openPhrase: "", longChatMessages: 0 })).toEqual({
      openPhrase: "",
      longChatMessages: 0,
    });
  });

  it("off leaves the page as it was: app.ts starts, mounts and refreshes projects only behind the setting", () => {
    const calls = APP.split("\n").filter((line) =>
      /\bprojects\b\S*\.(mount|refresh|iconAttribute)/.test(line),
    );
    // mount, refresh, the chat tab's icon, and the chat head's icon (area tabs, 2026-12-05).
    expect(calls).toHaveLength(4);
    expect(calls.every((line) => line.includes("projects?."))).toBe(true);
    expect(APP).toMatch(/const projects =\s*projectsSetting &&\s*startProjects\(/);
    // The tab bar of such a page, to the byte.
    expect(APP).toContain('<span class="tab-icon-glyph"${projects?.iconAttribute(tab) ?? ""}>');
  });
});

describe("the icons", () => {
  it("an unknown or absent one is a folder", () => {
    expect(toProject({ name: "A", icon: "rocket" }).icon).toBe("folder");
    expect(toProject({ name: "A", icon: "constructor" }).icon).toBe("folder");
    expect(toProject({ name: "A" }).icon).toBe("folder");
    expect(PROJECT_ICONS).toHaveLength(17);
  });

  it("each has an emoji that the tab bar reads back as the chat's icon, and a line drawing", () => {
    const css = readFileSync(path.join(__dirname, "styles/projects.css"), "utf8");
    const re = /^const LEADING_EMOJI_RE = (.+);$/m.exec(APP)![1];
    const { splitTabTitle } = lift<{
      splitTabTitle: (title: string) => { icon: string; words: string };
    }>(["leadingEmoji", "splitTabTitle"], {
      LEADING_EMOJI_RE: new Function(`return ${re}`)(),
      AUTO_NAME_ICON: "?",
    });
    for (const icon of PROJECT_ICONS) {
      const project = { name: "Garden", icon };
      expect(splitTabTitle(projectTitle(project))).toEqual({
        icon: projectEmoji(project),
        words: "Garden",
      });
      expect(css).toMatch(
        new RegExp(`\\[data-project-icon="${icon}"\\] \\{\\s*--project-icon: url\\(`),
      );
    }
    expect(css.match(/--project-icon: url\(/g)).toHaveLength(PROJECT_ICONS.length);
  });
});

describe("the list", () => {
  it("stands behind its button in the side bar, with the names as text", async () => {
    server = () => answer(200, { projects: [{ name: "<b>Garden</b>", icon: "house" }] });
    await start();
    expect([...$(".sidebar").children].map((el) => el.id || el.className)).toEqual([
      "nav-btn nav-active",
      "projects-btn",
      "projects-list",
      "nav-sep",
    ]);
    expect(asked[0].url).toBe("/tinker/api/projects");
    expect(asked[0].init?.headers).toEqual({ Authorization: "Bearer t" });
    expect($("#projects-list").hidden).toBe(true);
    $("#projects-btn").click();
    expect($("#projects-list").hidden).toBe(false);
    expect($("#projects-btn").getAttribute("aria-expanded")).toBe("true");
    expect($(".project-name").textContent).toBe("<b>Garden</b>");
    expect($(".project-icon").dataset.projectIcon).toBe("house");
  });

  it("is read again at every opening, and closes at a second press, a press elsewhere and Escape", async () => {
    await start();
    const { hidden } = $("#projects-list");
    expect(hidden).toBe(true);
    server = () => answer(200, { projects: [...LIST, { name: "Kitchen" }] });
    $("#projects-btn").click();
    await vi.waitFor(() => expect(document.querySelectorAll(".project-row")).toHaveLength(3));
    $("#projects-btn").click();
    expect($("#projects-list").hidden).toBe(true);

    $("#projects-btn").click();
    $("#messages").click();
    expect($("#projects-list").hidden).toBe(true);

    $("#projects-btn").click();
    const onPage = vi.fn();
    document.addEventListener("keydown", onPage, { once: true });
    key($(".project-open"), "Escape");
    expect($("#projects-list").hidden).toBe(true);
    expect(document.activeElement).toBe($("#projects-btn"));
    expect(onPage).not.toHaveBeenCalled();
    document.removeEventListener("keydown", onPage);
  });

  it("says when it could not be read, and keeps a list it has", async () => {
    server = () => answer(500, {});
    await start();
    expect($("#projects-list").textContent).toBe("The projects could not be read.");
    server = () => answer(200, { projects: LIST });
    $("#projects-btn").click();
    await vi.waitFor(() => expect(document.querySelectorAll(".project-row")).toHaveLength(2));
    $("#projects-btn").click();
    server = () => Promise.reject(new Error("offline"));
    $("#projects-btn").click();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledTimes(2));
    expect(document.querySelectorAll(".project-row")).toHaveLength(2);
  });

  it("speaks Spanish with the look", async () => {
    await start({}, "es");
    expect($("#projects-btn").dataset.hint).toBe("Proyectos");
    expect($(".project-edit").title).toBe("Instrucciones");
  });
});

describe("a new chat of a project", () => {
  it("is asked for with the project and its phrase, with the chat view in front and the list closed", async () => {
    const { page } = await start({ openPhrase: "About {name}, {name}: " });
    server = () => answer(200, { projects: LIST });
    $("#projects-btn").click();
    $(".project-open").click();
    expect(page.showChat).toHaveBeenCalledTimes(1);
    expect(page.openChat).toHaveBeenCalledWith(GARDEN, "About Garden, Garden: ");
    expect($("#projects-list").hidden).toBe(true);
    // Only the list was asked for: nothing goes to the agent.
    expect(asked.every((a) => a.url === "/tinker/api/projects" && !a.init?.method)).toBe(true);
  });

  it("a name with a $ stays as it is in the phrase", async () => {
    server = () => answer(200, { projects: [{ name: "A $& B" }] });
    const { page } = await start();
    $(".project-open").click();
    expect(page.openChat).toHaveBeenCalledWith(expect.anything(), "Project A $& B: ");
  });

  // The two functions of app.ts that open a tab, with a stand-in for the switch to it: it fills the box from the tab's
  // draft, as loadTabState does.
  function appTabs() {
    const tabs: Array<ProjectTab & { id: string }> = [];
    const tabStates = new Map<string, { draft: string }>();
    const unusedNewTabKeys = new Set<string>();
    const box = $<HTMLTextAreaElement>("#chat-textarea");
    const { openNewTab } = lift<{
      openNewTab: (from?: { project: Project; draft: string }) => void;
    }>(["createTab", "openNewTab"], {
      tabs,
      tabStates,
      unusedNewTabKeys,
      markProjectTab,
      newChatName: "New chat",
      provisionalChatName: (_key: string, name: string) => name,
      generateTabId: () => `tab-${tabs.length}`,
      freshTabState: () => ({ draft: "" }),
      saveTabs: () => {},
      renderTabs: () => {},
      updateSessionsPanel: () => {},
      switchToTab: (id: string) => {
        box.value = tabStates.get(id)!.draft;
      },
      requestAnimationFrame: (run: () => void) => run(),
      $: (id: string) => document.getElementById(id),
      // The area book (area tabs, 2026-12-05) files the new chat; it does not touch the tab.
      activeAreaId: () => "main",
      fileChatInArea: () => {},
    });
    return { tabs, unusedNewTabKeys, box, openNewTab };
  }

  it("has the project's name and icon, the phrase in the box and the cursor behind it", () => {
    const { tabs, unusedNewTabKeys, box, openNewTab } = appTabs();
    openNewTab({ project: GARDEN, draft: "Project Garden: " });
    expect(tabs[0].title).toBe("🏠 Garden");
    expect(tabs[0].project).toEqual({ ...GARDEN, key: tabs[0].sessionKey });
    expect(unusedNewTabKeys.has(tabs[0].sessionKey!)).toBe(true);
    expect(box.value).toBe("Project Garden: ");
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([16, 16]);
  });

  it("the + button opens the same tab as before", () => {
    const { tabs, box, openNewTab } = appTabs();
    openNewTab();
    expect(tabs[0]).toEqual({
      id: "tab-0",
      sessionKey: expect.stringMatching(/^tinker:/),
      title: "New chat",
      isAttached: true,
      titleKind: "fortune",
    });
    expect(box.value).toBe("");
    expect(document.activeElement).toBe(box);
  });

  it("the automatic title never comes, not at the first prompt and not after any answer", () => {
    const tab: ProjectTab = { sessionKey: "tinker:a", title: "x" };
    markProjectTab(tab, GARDEN);
    const kind = resolveTitleKind(tab, "🏷️");
    expect(kind).toBe("manual");
    expect(sendTitleAction(kind, 1)).toBeNull();
    for (const tabTurns of [1, 5, 10]) {
      expect(
        turnEndTitleAction({ kind, tabTurns, wearsDefaultName: false, interval: 5 }),
      ).toBeNull();
    }
    // The list of sessions leaves a locked title alone (app.ts loadSessions).
    expect(tab.titleLocked).toBe(true);
  });

  it("its name goes to the server with the first prompt", () => {
    expect(APP).toMatch(
      /\} else if \(turns === 1 && titleTab\.project\) \{[^}]*persistTabNameToServer\(titleTab\);\s*\}/,
    );
  });

  it("is still the project's after a reload, also under the long form of its key", async () => {
    const tab: ProjectTab = { sessionKey: "tinker:a", title: "x" };
    markProjectTab(tab, GARDEN);
    const reloaded = JSON.parse(JSON.stringify(tab)) as ProjectTab;
    reloaded.sessionKey = "agent:main:tinker:a";
    expect(reloaded.title).toBe("🏠 Garden");
    expect(projectOfTab(reloaded, [])).toEqual({ ...GARDEN, key: "tinker:a" });
    const { projects } = await start();
    expect(projects.iconAttribute(reloaded)).toBe(' data-project-icon="house"');
    // A renamed one too; a tab that starts another chat is not.
    expect(projectOfTab({ ...reloaded, title: "Roses" }, [])?.name).toBe("Garden");
    expect(projectOfTab({ ...reloaded, sessionKey: "tinker:b", title: "New chat" }, [])).toBeNull();
  });

  it("is known by its name when it comes back from the chat list", async () => {
    const { projects, page } = await start();
    expect(page.renderTabs).toHaveBeenCalled();
    const tab: ProjectTab = { sessionKey: "tinker:a", title: "📁 Choir" };
    expect(projects.iconAttribute(tab)).toBe(' data-project-icon="folder"');
    expect(projects.iconAttribute({ ...tab, title: "🔧 Choir" })).toBe("");
    expect(projects.iconAttribute({ ...tab, sessionKey: null })).toBe("");
  });

  it("an icon's name out of a damaged file cannot write into the page", async () => {
    const { projects } = await start();
    const project = { name: "Garden", icon: '"><img src=x>', key: "tinker:a" };
    expect(projects.iconAttribute({ sessionKey: "tinker:a", title: "", project })).toBe(
      ' data-project-icon="folder"',
    );
  });
});

describe("the window with the instructions", () => {
  const FILE = { part: "file", text: "Water at dawn." };
  const SHEET = { part: "sheet", text: "Short answers." };
  const boxes = () => [
    ...document.querySelectorAll<HTMLTextAreaElement>("#project-window textarea"),
  ];
  const says = () => $("#project-window [role=status]").textContent;
  const write = (el: HTMLTextAreaElement, text: string) => {
    el.value = text;
  };
  const posted = () =>
    asked
      .filter((a) => a.init?.method === "POST")
      .map((a) => JSON.parse(String(a.init!.body)) as unknown);
  async function open(parts = [FILE], lang: "en" | "es" = "en") {
    server = (_url, init) =>
      init?.method === "POST"
        ? answer(200, {
            ok: true,
            text: (JSON.parse(String(init.body)) as { text: string }).text.trim(),
          })
        : answer(200, { name: "Garden", parts });
    openProjectWindow("Garden", {
      text: (s) => lookText(lang, s),
      ask: (query, init) => fetch(`/tinker/api/projects${query}`, init),
    });
    await vi.waitFor(() => expect(boxes()).toHaveLength(parts.length));
  }

  it("opens from its row with the text the server has now", async () => {
    await start();
    server = () => answer(200, { name: "Garden", parts: [FILE] });
    $(".project-edit").click();
    expect($<HTMLDialogElement>("#project-window").open).toBe(true);
    await vi.waitFor(() => expect(boxes()[0]?.value).toBe("Water at dawn."));
    expect(asked.at(-1)!.url).toBe("/tinker/api/projects?name=Garden");
    expect(asked.at(-1)!.init?.cache).toBe("no-store");
    expect(document.activeElement).toBe(boxes()[0]);
    expect($("#project-window h2").textContent).toBe("Instructions · Garden");
  });

  it("saves what changed, with the text it started from, and goes on from what was saved", async () => {
    await open([FILE, SHEET]);
    write(boxes()[1], "Long answers.\n\n");
    press("#project-window", "Save");
    await vi.waitFor(() => expect(says()).toBe("Saved."));
    expect(posted()).toEqual([
      { name: "Garden", part: "sheet", text: "Long answers.\n\n", base: "Short answers." },
    ]);
    expect(boxes()[1].value).toBe("Long answers.");
    write(boxes()[1], "No answers.");
    press("#project-window", "Save");
    await vi.waitFor(() => expect(posted()).toHaveLength(2));
    expect(posted()[1]).toMatchObject({ base: "Long answers." });
    await vi.waitFor(() => expect(says()).toBe("Saved."));
    press("#project-window", "Save");
    expect(says()).toBe("There are no changes to save.");
    expect(posted()).toHaveLength(2);
  });

  it("says in words why a text was not saved, and keeps it", async () => {
    await open();
    write(boxes()[0], "Mine.");
    for (const [status, words] of [
      [409, /changed while you were editing/],
      [413, /too long/],
      [422, /start with ###/],
      [500, /Try again/],
    ] as const) {
      server = () => answer(status, { error: "x" });
      press("#project-window", "Save");
      await vi.waitFor(() => expect(says()).toMatch(words));
      expect(says()).toMatch(/^Not saved/);
    }
    server = () => Promise.reject(new Error("offline"));
    press("#project-window", "Save");
    await vi.waitFor(() => expect(says()).toBe("Not saved. Try again in a moment."));
    expect(boxes()[0].value).toBe("Mine.");
  });

  it("of two texts it names the one that was not saved", async () => {
    await open([FILE, SHEET]);
    write(boxes()[0], "One.");
    write(boxes()[1], "Two.");
    server = (_url, init) =>
      String(init?.body).includes('"sheet"') ? answer(409, {}) : answer(200, { text: "One." });
    press("#project-window", "Save");
    await vi.waitFor(() =>
      expect(says()).toMatch(/^Fixed instructions in the project's sheet\. Not saved/),
    );
    server = () => answer(200, { text: "Two." });
    press("#project-window", "Save");
    await vi.waitFor(() => expect(says()).toBe("Saved."));
    expect(posted().at(-1)).toMatchObject({ part: "sheet" });
  });

  it("cannot be saved when it could not be read", async () => {
    server = () => answer(500, {});
    openProjectWindow("Garden", { text: (s) => s, ask: (q) => fetch(q) });
    await vi.waitFor(() => expect(says()).toMatch(/could not be read/));
    expect(buttons("#project-window")[0].disabled).toBe(true);
  });

  it("closes at once when nothing is unsaved, with the button and with Escape", async () => {
    for (const close of [
      () => press("#project-window", "Close"),
      () => key(boxes()[0], "Escape"),
    ]) {
      await open();
      close();
      expect($("#project-window")).toBeNull();
    }
  });

  it("asks before it drops an unsaved text; Escape on the question goes back to it", async () => {
    await open();
    write(boxes()[0], "Mine.");
    const onPage = vi.fn();
    document.addEventListener("keydown", onPage);
    expect(key(boxes()[0], "Escape").defaultPrevented).toBe(true);
    expect(says()).toBe("Close without saving?");
    expect(document.activeElement?.textContent).toBe("Keep editing");
    key(document.activeElement!, "Escape");
    expect(document.activeElement).toBe(boxes()[0]);
    expect(buttons("#project-window").map((b) => b.textContent)).toEqual(["Save", "Close"]);
    press("#project-window", "Close");
    press("#project-window", "Keep editing");
    expect(boxes()[0].value).toBe("Mine.");
    press("#project-window", "Close");
    press("#project-window", "Close without saving");
    expect($("#project-window")).toBeNull();
    expect(posted()).toEqual([]);
    expect(onPage).not.toHaveBeenCalled();
    document.removeEventListener("keydown", onPage);
  });

  it("a browser that closes it by itself gets the question too, and so does a page that is left", async () => {
    await open();
    const leave = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(leave()).toBe(false);
    write(boxes()[0], "Mine.");
    expect(leave()).toBe(true);
    const dialog = $<HTMLDialogElement>("#project-window");
    const back = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(back);
    expect(back.defaultPrevented).toBe(true);
    dialog.close();
    expect(dialog.open).toBe(true);
    expect(says()).toBe("Close without saving?");
    press("#project-window", "Close without saving");
    expect(leave()).toBe(false);
  });

  it("the page does not reload itself while it is open", () => {
    const inUse = lift<{ composerInUse: () => boolean }>(["composerInUse"], {
      lastComposerInputAt: 0,
      COMPOSER_QUIET_MS: 1,
    }).composerInUse;
    expect(inUse()).toBe(false);
    document.body.insertAdjacentHTML("beforeend", '<dialog id="project-window"></dialog>');
    expect(inUse()).toBe(true);
  });

  it("speaks Spanish with the look", async () => {
    await open([FILE, SHEET], "es");
    expect(buttons("#project-window").map((b) => b.textContent)).toEqual(["Guardar", "Cerrar"]);
    expect($("#project-window label").textContent).toBe("Instrucciones del proyecto");
  });
});

describe("the line over the box of a long chat", () => {
  const chat = (over: Partial<ProjectTab> = {}): ProjectTab => {
    const tab: ProjectTab = { sessionKey: "tinker:a", title: "x" };
    markProjectTab(tab, GARDEN);
    return { ...tab, ...over };
  };
  const line = () => $("#project-long");

  it("comes at the number of messages, once, before the box, and goes with the chat", async () => {
    const { projects } = await start({ longChatMessages: 4 });
    projects.refresh(chat(), () => 3);
    expect(line()).toBeNull();
    projects.refresh(chat(), () => 4);
    const first = line();
    expect(first.nextElementSibling).toBe($(".chat-input"));
    expect(first.textContent).toContain("This chat is getting long");
    projects.refresh(chat(), () => 5);
    expect(line()).toBe(first);
    expect(document.querySelectorAll("#project-long")).toHaveLength(1);
    projects.refresh({ sessionKey: "tinker:b", title: "Roses" }, () => 99);
    expect(line()).toBeNull();
    // The box was never touched.
    expect($<HTMLTextAreaElement>("#chat-textarea").disabled).toBe(false);
  });

  it("is not there with 0, nor for a chat of no project, and then nothing is counted", async () => {
    const count = vi.fn(() => 1000);
    const { projects } = await start({ longChatMessages: 0 });
    projects.refresh(chat(), count);
    projects.refresh({ sessionKey: "tinker:b", title: "Roses" }, count);
    projects.refresh(undefined, count);
    expect(line()).toBeNull();
    expect(count).not.toHaveBeenCalled();
  });

  it("opens a new chat of the same project", async () => {
    const { projects, page } = await start();
    projects.refresh(chat(), () => 30);
    press("#project-long", "New chat of this project");
    expect(page.openChat).toHaveBeenCalledWith(GARDEN, "Project Garden: ");
  });

  it("stays away from a chat where it was closed, also after a reload; the next chat has its own", async () => {
    const { projects, page } = await start();
    projects.refresh(chat(), () => 30);
    // The tabs were read again from their file meanwhile: other objects for the same chats.
    const tab = chat();
    projects.refresh(tab, () => 30);
    $("#project-long .project-hide").click();
    expect(line()).toBeNull();
    expect(page.saveTabs).toHaveBeenCalledTimes(1);
    const reloaded = JSON.parse(JSON.stringify(tab)) as ProjectTab;
    projects.refresh(reloaded, () => 31);
    expect(line()).toBeNull();
    const other = chat({ sessionKey: "tinker:b" });
    markProjectTab(other, GARDEN);
    projects.refresh(other, () => 30);
    expect(line()).not.toBeNull();
  });

  it("counts a prompt and its answer, not the tools between them, and what is not loaded too", () => {
    const rows = [
      { role: "user", kind: "prompt" },
      { role: "assistant" },
      { role: "user", kind: "tool result" },
      { role: "assistant" },
      { role: "user", kind: "prompt" },
    ];
    const count = (before: number, busy: boolean) =>
      lift<{ chatMessageCount: () => number }>(["chatMessageCount"], {
        messages: rows,
        isPromptRow: (m: { kind?: string }) => m.kind === "prompt",
        viewedUserRowOffset: () => before,
        viewedTurnInFlight: () => busy,
      }).chatMessageCount();
    expect(count(0, false)).toBe(4);
    expect(count(0, true)).toBe(3);
    expect(count(10, false)).toBe(24);
  });
});

describe("projects.css", () => {
  const css = readFileSync(path.join(__dirname, "styles/projects.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/url\("[^"]*"\)/g, "url()");

  it("takes every color from the theme", () => {
    expect(css.match(/#[0-9a-f]{3,8}\b(?=[^{}]*;)|rgba?\(|hsla?\(/gi)).toBeNull();
  });

  it("changes nothing on a page without projects: every rule needs an element they add", () => {
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
    const loose = selectors.filter((s) => !/[.#]projects?-|\[data-project-icon/.test(s));
    expect(loose).toEqual([]);
  });

  it("is loaded after the look's, whose rules it answers", () => {
    const html = readFileSync(path.join(__dirname, "../index.html"), "utf8");
    expect(html.indexOf("styles/projects.css")).toBeGreaterThan(html.indexOf("styles/look.css"));
  });
});

describe("Projects first (look detail, 2026-12-15)", () => {
  const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
  async function startWith(extra: Record<string, unknown>) {
    const page = { openChat: vi.fn(), saveTabs: vi.fn(), renderTabs: vi.fn(), showChat: vi.fn() };
    const projects = startProjects(readProjectsSetting({})!, {
      text: (s) => s,
      headers: () => ({}),
      ...page,
      ...extra,
    });
    projects.mount(page.showChat);
    await vi.waitFor(() => expect(all(".project-name").length).toBe(2));
    return { projects, page };
  }
  const names = () => all(".project-name").map((el) => el.textContent);

  it("lists the projects in alphabetical order only while it is on, and redraws when it changes", async () => {
    let on = false;
    const { projects } = await startWith({ alphabetical: () => on });
    expect(names()).toEqual(["Garden", "Choir"]);
    on = true;
    projects.redraw();
    expect(names()).toEqual(["Choir", "Garden"]);
  });

  it("opens the project's tab when it has one, and a new chat only when it has none", async () => {
    let hasTab = true;
    const reopen = vi.fn(() => hasTab);
    const { page } = await startWith({ reopen });
    all(".project-open")[0].click();
    expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ name: "Garden" }));
    expect(page.openChat).not.toHaveBeenCalled();
    expect(page.showChat).toHaveBeenCalled();
    hasTab = false;
    all(".project-open")[0].click();
    expect(page.openChat).toHaveBeenCalledTimes(1);
  });
});
