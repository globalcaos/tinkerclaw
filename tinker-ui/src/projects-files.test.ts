import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookText } from "./look-settings.js";
import { filesUrl, readFilesSetting } from "./projects-files.js";
import { readProjectsSetting } from "./projects-settings.js";
import { startProjects } from "./projects.js";

const SKELETON = `<nav class="sidebar"><button class="nav-btn" data-tab="chat"></button></nav>
  <div class="chat-area"><div class="chat-input"></div></div>`;
const INDEX = "https://example.org/files/index.html";
let sheets: Array<{ name: string; icon?: string }>;

describe("the setting", () => {
  it("absent or without a usable address: no row, and the projects setting is as it was", () => {
    for (const raw of [undefined, null, "x", {}, { url: "" }, { url: "  " }, { url: 7 }]) {
      expect(readFilesSetting(raw)).toBeNull();
    }
    expect(readProjectsSetting({ files: { url: "javascript:alert(1)" } })).toEqual({
      openPhrase: "Project {name}: ",
      longChatMessages: 30,
    });
  });

  it("only http(s), or a path that stays on this site", () => {
    expect(filesUrl(INDEX)).toBe(INDEX);
    expect(filesUrl("HTTP://example.org/a")).toBe("http://example.org/a");
    expect(filesUrl(" /pdf/index.pdf ")).toBe("/pdf/index.pdf");
    expect(filesUrl("files/index.html")).toBe("files/index.html");
    expect(filesUrl("?file=%2Fa.pdf")).toBe("?file=%2Fa.pdf");
    for (const bad of [
      "javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<b>x</b>",
      "file:///etc/passwd",
      "ftp://example.org/a",
      "//evil.example/a",
      "/\\evil.example/a",
      "\\\\evil.example/a",
      "https://",
    ]) {
      expect(filesUrl(bad), bad).toBeNull();
    }
  });

  it("defaults: the page's words and the open folder", () => {
    expect(readFilesSetting({ url: INDEX })).toEqual({ label: null, url: INDEX, icon: null });
    expect(readFilesSetting({ url: INDEX, label: " Deliverables ", icon: "🗂️" })).toEqual({
      label: "Deliverables",
      url: INDEX,
      icon: "🗂️",
    });
    expect(readProjectsSetting({ files: { url: INDEX, label: "" } })!.files).toEqual({
      label: null,
      url: INDEX,
      icon: null,
    });
  });
});

describe("the row", () => {
  beforeEach(() => {
    document.body.innerHTML = SKELETON;
    sheets = [{ name: "Garden", icon: "house" }];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ projects: sheets })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  async function mount(raw: Record<string, unknown>, lang: "en" | "es" = "en") {
    const projects = startProjects(readProjectsSetting(raw)!, {
      text: (s) => lookText(lang, s),
      headers: () => ({}),
      openChat: vi.fn(),
      saveTabs: vi.fn(),
      renderTabs: vi.fn(),
    });
    projects.mount(() => {});
    await vi.waitFor(() => expect(document.querySelectorAll(".project-row")).toHaveLength(2));
    return document.getElementById("projects-list")!;
  }

  it("comes first, right after the heading, built as a project's row, and stays after a redraw", async () => {
    const list = await mount({ files: { url: INDEX } }, "es");
    const [heading, first, second] = list.children;
    expect(heading.tagName).toBe("P");
    expect(first.className).toContain("project-row");
    expect(first.querySelector(".project-open")?.tagName).toBe("BUTTON");
    expect(first.querySelector(".project-icon")?.textContent).toBe("📂");
    expect(first.querySelector<HTMLElement>(".project-icon")?.dataset.projectIcon).toBe("folder");
    expect(first.querySelector(".project-name")?.textContent).toBe("Mis archivos");
    expect(second.querySelector(".project-name")?.textContent).toBe("Garden");
    // A new sheet draws the list again: the row is drawn with it.
    sheets = [...sheets, { name: "Choir" }];
    document.querySelector<HTMLButtonElement>("#projects-btn")!.click();
    await vi.waitFor(() => expect(list.querySelectorAll(".project-row")).toHaveLength(3));
    expect(list.querySelectorAll(".project-files")).toHaveLength(1);
    expect(list.children[1]).toBe(list.querySelector(".project-files"));
  });

  it("opens the index in a new tab, without a way back to this page, and closes the list", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const list = await mount({
      files: { url: "/pdf/index.pdf", label: "Deliverables", icon: "🗂️" },
    });
    const row = list.querySelector(".project-files")!;
    expect(row.querySelector(".project-name")?.textContent).toBe("Deliverables");
    expect(row.querySelector<HTMLElement>(".project-icon")?.dataset.projectIcon).toBeUndefined();
    list.hidden = false;
    row.querySelector<HTMLButtonElement>(".project-open")!.click();
    expect(open).toHaveBeenCalledWith("/pdf/index.pdf", "_blank", "noopener");
    expect(list.hidden).toBe(true);
  });

  it("without the setting there is no row", async () => {
    document.body.innerHTML = SKELETON;
    const projects = startProjects(readProjectsSetting({})!, {
      text: (s) => s,
      headers: () => ({}),
      openChat: vi.fn(),
      saveTabs: vi.fn(),
      renderTabs: vi.fn(),
    });
    projects.mount(() => {});
    await vi.waitFor(() => expect(document.querySelectorAll(".project-row")).toHaveLength(1));
    expect(document.querySelector(".project-files")).toBeNull();
  });
});
