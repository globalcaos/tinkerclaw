// The projects of the chat page (plugin config `projects`): a list in the side bar, a new chat of a project with its name,
// its icon and a phrase in the box, the window with its instructions (project-window.ts), and a line that offers a new chat
// when one gets long. app.ts starts it only on an install that switched it on; without it nothing here runs.
// Its styles are styles/projects.css.
import { lookSlots } from "./look-integrations.js";
import { openProjectWindow } from "./project-window.js";
import { filesRow } from "./projects-files.js";
import {
  type Project,
  projectEmoji,
  type ProjectMark,
  projectOfTab,
  type ProjectsSetting,
  type ProjectTab,
  toProject,
} from "./projects-settings.js";

const ADDRESS = "/tinker/api/projects";

export type ProjectsPage = {
  /** The page's own words in its language. */
  text: (english: string) => string;
  /** The credential every /tinker/api/* address asks for. */
  headers: () => Record<string, string>;
  /** Puts a new chat of the project on screen, with the draft in its box and the cursor behind it. */
  openChat: (project: Project, draft: string) => void;
  /** Keeps the tabs as they are now. */
  saveTabs: () => void;
  /** Draws the tab bar again. */
  renderTabs: () => void;
  /** 2026-12-15 (look detail "Projects first"): the list in alphabetical order. Default: the sheet's order. */
  alphabetical?: () => boolean;
  /**
   * 2026-12-15 (look detail "Projects first"): puts the project's open tab on screen, if it has one, and says so. A row
   * of the list then opens that one instead of a second chat of the same project.
   */
  reopen?: (project: Project) => boolean;
};

export type Projects = {
  /** Once the page's skeleton stands. `showChat` leaves any other view that is open. */
  mount: (showChat: () => void) => void;
  /** After every paint of the chat. `messages` counts the whole chat, not what is loaded of it. */
  refresh: (tab: ProjectTab | undefined, messages: () => number) => void;
  /** The attribute that gives a tab's icon its line drawing in a color theme; "" for a chat of no project. */
  iconAttribute: (tab: ProjectTab) => string;
  /** Draws the list again, after a change of its order. */
  redraw: () => void;
};

export function startProjects(setting: ProjectsSetting, page: ProjectsPage): Projects {
  const t = page.text;
  let projects: Project[] = [];
  let failed = false;

  const ask = (query: string, init?: RequestInit) =>
    fetch(ADDRESS + query, {
      cache: "no-store",
      ...init,
      headers: { ...page.headers(), ...(init?.headers as Record<string, string> | undefined) },
    });
  let showChat = () => {};
  const openChat = ({ name, icon }: Project) => {
    showChat();
    const draft = setting.openPhrase.replaceAll("{name}", () => name);
    page.openChat({ name, icon }, draft);
  };

  // ── the list in the side bar ──
  const toggle = document.createElement("button");
  toggle.id = "projects-btn";
  toggle.className = "nav-btn";
  toggle.type = "button";
  toggle.dataset.hint = t("Projects");
  toggle.setAttribute("aria-label", t("Projects"));
  toggle.setAttribute("aria-controls", "projects-list");
  toggle.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true" style="stroke:var(--accent)"><path d="M3 6h6l2 3h10v11H3z"/></svg>';
  const list = document.createElement("div");
  list.id = "projects-list";
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", t("Projects"));

  const show = (on: boolean) => {
    list.hidden = !on;
    toggle.setAttribute("aria-expanded", String(on));
  };

  function row(project: Project): HTMLElement {
    const el = document.createElement("div");
    el.className = "project-row";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "project-open";
    open.title = project.name;
    const icon = document.createElement("span");
    icon.className = "project-icon";
    icon.dataset.projectIcon = project.icon;
    icon.setAttribute("aria-hidden", "true");
    // look part lineIcons: a part may draw the icon (look-integrations.ts slot `iconFor`); else the project's sign.
    const drawn = lookSlots.iconFor.decide({
      kind: "project",
      name: project.name,
      icon: project.icon,
    });
    if (drawn === undefined) {
      icon.textContent = projectEmoji(project);
    } else {
      icon.innerHTML = drawn;
    }
    const name = document.createElement("span");
    name.className = "project-name";
    name.textContent = project.name;
    open.append(icon, name);
    open.addEventListener("click", () => {
      show(false);
      // look part projectTabs: a part may open or choose the project's tab itself.
      if (lookSlots.projectOpen.decide({ project })) {
        showChat();
        return;
      }
      if (page.reopen?.(project)) {
        showChat();
        return;
      }
      openChat(project);
    });
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "project-edit";
    // Drawn, not "⚙": many systems show that sign as a colored emoji.
    edit.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/></svg>';
    edit.title = t("Instructions");
    edit.setAttribute("aria-label", `${t("Instructions")} · ${project.name}`);
    const openInstructions = () => openProjectWindow(project.name, { text: t, ask });
    edit.addEventListener("click", () => {
      // look part projectEdit: a part may show its own menu (rename, instructions) in place of the window.
      if (!lookSlots.projectMenu.decide({ project, anchor: edit, openInstructions })) {
        openInstructions();
      }
    });
    el.append(open, edit);
    return el;
  }

  function fill(): void {
    // Drawn again with the list: the reader may have switched the language since (2026-12-22).
    list.setAttribute("aria-label", t("Projects"));
    const title = document.createElement("p");
    title.textContent = t(
      failed
        ? "The projects could not be read."
        : projects.length > 0
          ? "Projects"
          : "There are no projects yet.",
    );
    // "My files" goes right under the heading, above every project.
    const files = setting.files ? [filesRow(setting.files, t, () => show(false))] : [];
    const shown = page.alphabetical?.()
      ? projects.toSorted((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        )
      : projects;
    const rows = shown.map((project) => ({ el: row(project), project }));
    list.replaceChildren(title, ...files, ...rows.map((r) => r.el));
    // look part projectEdit, lineIcons: what a part adds to the list (a New project row, icons).
    lookSlots.projectRow.paint({ list, rows, close: () => show(false), reload: () => void load() });
  }

  async function load(): Promise<void> {
    const before = JSON.stringify([failed, projects]);
    try {
      const res = await ask("");
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const body = (await res.json()) as { projects: Array<{ name: string; icon?: string }> };
      projects = body.projects.map(toProject);
      failed = false;
    } catch (err) {
      console.error("[projects] reading the list failed", err);
      // A list read before is still good enough to open a chat from.
      failed = projects.length === 0;
    }
    // Only a change is drawn: the reader may be about to press a row.
    if (JSON.stringify([failed, projects]) !== before) {
      fill();
      // A chat reopened from the chat list is known by its name, so it needs the list.
      page.renderTabs();
    }
  }

  function mount(toChat: () => void): void {
    showChat = toChat;
    const sidebar = document.querySelector(".sidebar");
    const chat = sidebar?.querySelector('[data-tab="chat"]');
    if (!sidebar || !chat) {
      return;
    }
    show(false);
    fill();
    // look part: the list is drawn again from scratch when one of its parts goes on or off.
    lookSlots.projectRow.ready(fill);
    lookSlots.iconFor.ready(() => {
      fill();
      page.renderTabs();
    });
    chat.after(toggle, list);
    toggle.addEventListener("click", () => {
      show(list.hidden !== false);
      if (!list.hidden) {
        // The agent may have written a new sheet since.
        void load();
      }
    });
    document.addEventListener("click", (e) => {
      if (!(e.target as Element).closest("#projects-btn, #projects-list, #project-window")) {
        show(false);
      }
    });
    for (const el of [toggle, list] as HTMLElement[]) {
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !list.hidden) {
          // Only the list closes: the page has its own use for this key.
          e.stopPropagation();
          show(false);
          toggle.focus();
        }
      });
    }
    void load();
  }

  // ── the line over the box of a long chat ──
  /** The tab on screen as the page holds it now: a list read again from the file brings new objects. */
  let viewed: ProjectTab | undefined;
  function longLine(project: ProjectMark): HTMLElement {
    const line = document.createElement("div");
    line.id = "project-long";
    line.dataset.chat = project.key;
    line.setAttribute("role", "status");
    const words = document.createElement("span");
    words.textContent = t("This chat is getting long");
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = t("New chat of this project");
    next.addEventListener("click", () => openChat(project));
    const hide = document.createElement("button");
    hide.type = "button";
    hide.className = "project-hide";
    hide.textContent = "×";
    hide.title = t("Hide this notice");
    hide.setAttribute("aria-label", hide.title);
    hide.addEventListener("click", () => {
      if (viewed) {
        viewed.project = { ...project, quiet: true };
        page.saveTabs();
      }
      line.remove();
    });
    line.append(words, next, hide);
    return line;
  }

  function refresh(tab: ProjectTab | undefined, messages: () => number): void {
    viewed = tab;
    const project = projectOfTab(tab, projects);
    const long =
      project !== null &&
      project.quiet !== true &&
      setting.longChatMessages > 0 &&
      messages() >= setting.longChatMessages;
    const line = document.getElementById("project-long");
    if (!long) {
      line?.remove();
    } else if (line?.dataset.chat !== project.key) {
      line?.remove();
      document.querySelector(".chat-area > .chat-input")?.before(longLine(project));
    }
  }

  return {
    mount,
    refresh,
    redraw: fill,
    iconAttribute: (tab) => {
      const project = projectOfTab(tab, projects);
      // Only a name of the set goes into the page: the mark comes from a file.
      return project ? ` data-project-icon="${toProject(project).icon}"` : "";
    },
  };
}
