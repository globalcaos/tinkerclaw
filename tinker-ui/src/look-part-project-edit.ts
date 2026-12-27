// Look part projectEdit (2026-12-22, from Zen's page (Mia), INVENTORY rows 15-17): make projects and rename them from
// the page. A "＋ New project" row on top of the projects list, "Convert to project" in a tab's right-click menu, and
// "Rename" in a project's window, which changes only the title of its sheet. The server writes the sheet
// (extensions/tinkerclaw-tinker/projects.ts, POST with action "create" or "rename"): it picks the file, inside the folder
// of the sheets, never over another file, and refuses a name another project has.
//
// Slots only (look-integrations.ts): the row is a paint of the list, the menu row an item, Rename a decide of a
// project's ⚙. Off, none of them answers and the list is drawn again without the row.
import { MAIN_AREA_ID } from "./areas.js";
import { lookApp, lookSlots } from "./look-integrations.js";
import { isNewTabName } from "./look-part-new-tab-no-name.js";

const ADDRESS = "/tinker/api/projects";
const NOTE_MS = 5000;
/** The longest name the server takes (projects.ts NAME_MAX). */
const NAME_MAX = 80;

const t = (english: string): string => lookApp()?.text(english) ?? english;
/** A sentence of the page in the reader's language, with the name put in. */
const say = (english: string, name: string): string => t(english).replaceAll("{name}", name);

/** The list as last drawn: how to read it again, and the names it holds. */
let reloadList: (() => void) | null = null;
let known = new Set<string>();
const sameName = (name: string) => name.trim().normalize("NFC").toLowerCase();

type Answer = { status: number; error?: string; name?: string };

async function post(body: Record<string, unknown>): Promise<Answer> {
  try {
    const res = await fetch(ADDRESS, {
      method: "POST",
      cache: "no-store",
      headers: { ...lookApp()?.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = (await res.json().catch(() => ({}))) as { error?: unknown; name?: unknown };
    return {
      status: res.status,
      error: typeof out.error === "string" ? out.error : undefined,
      name: typeof out.name === "string" ? out.name : undefined,
    };
  } catch (err) {
    console.error("[look projectEdit] the server could not be asked", err);
    return { status: 0 };
  }
}

let noteTimer: ReturnType<typeof setTimeout> | undefined;
/** A short line at the bottom left that says what happened, gone after a few seconds. */
function note(text: string): void {
  let el = document.getElementById("look-project-note");
  if (!el) {
    el = document.createElement("div");
    el.id = "look-project-note";
    el.setAttribute("role", "status");
    document.body.append(el);
  }
  el.textContent = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => document.getElementById("look-project-note")?.remove(), NOTE_MS);
}

/** Makes the project; says how it went, and reads the list again when it is there. */
export async function makeProject(name: string): Promise<boolean> {
  const answer = await post({ action: "create", name });
  if (answer.status === 201) {
    note(say("Project “{name}” made.", answer.name ?? name));
    reloadList?.();
    return true;
  }
  note(
    answer.error === "exists"
      ? say("“{name}” is a project already.", name)
      : answer.status === 400 || answer.status === 422
        ? t("That name cannot be used.")
        : t("The project could not be made."),
  );
  return false;
}

/** A one-line box for a name: Enter gives it, Escape gives "" (nothing). The page's own keys never see these two. */
function nameBox(label: string, initial: string, done: (name: string) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "look-name-input";
  input.value = initial;
  input.placeholder = label;
  input.maxLength = NAME_MAX;
  input.setAttribute("aria-label", label);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    done(e.key === "Enter" ? input.value.trim() : "");
  });
  return input;
}

/** The "＋ New project" row: pressed, it turns into a box for the name. */
function newProjectRow(): HTMLElement {
  const row = document.createElement("div");
  row.className = "project-row look-new-project";
  const open = document.createElement("button");
  open.type = "button";
  open.className = "project-open";
  open.title = t("New project");
  const icon = document.createElement("span");
  icon.className = "project-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "＋";
  const name = document.createElement("span");
  name.className = "project-name";
  name.textContent = t("New project");
  open.append(icon, name);
  open.addEventListener("click", (event) => {
    // Replacing the button detaches the click target. The outside-click handler would close the list.
    event.stopPropagation();
    let busy = false;
    const back = () => {
      row.replaceChildren(open);
      open.focus();
    };
    const input = nameBox(t("Name of the new project"), "", (given) => {
      if (busy) {
        return;
      }
      if (!given) {
        back();
        return;
      }
      busy = true;
      input.disabled = true;
      void makeProject(given).then((made) => {
        // Made: the list is drawn again with the project in it. Not made: the reader may change the name.
        if (!made && row.isConnected) {
          busy = false;
          input.disabled = false;
          input.focus();
        }
      });
    });
    input.addEventListener("blur", () => {
      if (!busy && row.contains(input)) {
        back();
      }
    });
    row.replaceChildren(input);
    input.focus();
  });
  row.append(open);
  return row;
}

/** "Rename" beside the title of a project's window. It waits until the instructions are saved or left alone. */
function addRename(dialog: HTMLElement, title: Element, start: string): void {
  let current = start;
  const bar = document.createElement("div");
  bar.className = "look-project-rename";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = t("Rename");
  button.title = t("Changes only the title of the project's sheet");
  // A save after a rename would look for the old name: an edit in the instructions puts Rename to sleep.
  dialog.querySelector(".project-texts")?.addEventListener("input", () => {
    button.disabled = true;
    button.title = t("Save or close the instructions first.");
  });
  button.addEventListener("click", () => {
    let busy = false;
    const back = () => {
      bar.replaceChildren(button);
      button.focus();
    };
    const input = nameBox(t("New name of the project"), current, (to) => {
      if (busy) {
        return;
      }
      if (!to || to === current) {
        back();
        return;
      }
      busy = true;
      input.disabled = true;
      void post({ action: "rename", name: current, to }).then((answer) => {
        busy = false;
        if (answer.status === 200) {
          current = answer.name ?? to;
          note(say("Now called “{name}”.", current));
          reloadList?.();
          (dialog as HTMLDialogElement).close?.();
          return;
        }
        note(
          answer.error === "exists"
            ? t("Another project has that name.")
            : answer.error === "configured"
              ? t("This project is set in the install config; rename it there.")
              : answer.error === "no sheet"
                ? t("This project has no sheet whose title could change.")
                : answer.status === 400 || answer.status === 422
                  ? t("That name cannot be used.")
                  : t("The name could not be changed."),
        );
        input.disabled = false;
        input.focus();
      });
    });
    bar.replaceChildren(input);
    input.focus();
    input.select();
  });
  bar.append(button);
  title.after(bar);
}

/** Puts the part on its three slots; the module does it once when it loads. Returns the way to take it off. */
export function registerProjectEdit(): () => void {
  const off = [
    lookSlots.projectRow.register("projectEdit", ({ list, rows, reload }) => {
      reloadList = reload;
      known = new Set(rows.map((r) => sameName(r.project.name)));
      const heading = list.firstElementChild;
      const row = newProjectRow();
      if (heading?.tagName === "P") {
        heading.after(row);
      } else {
        list.prepend(row);
      }
    }),
    lookSlots.projectMenu.register("projectEdit", ({ project, openInstructions }) => {
      openInstructions();
      const dialog = document.getElementById("project-window");
      const title = dialog?.querySelector("#project-window-title");
      if (dialog && title) {
        addRename(dialog, title, project.name);
      }
      return true;
    }),
    lookSlots.tabMenu.register("projectEdit", ({ kind, id, name }) => {
      const clean = name.trim();
      // A name the server would refuse (too long) or a "New tab" not named yet gets no row: it would only fail.
      if (
        !document.getElementById("projects-btn") ||
        !clean ||
        clean.length > NAME_MAX ||
        isNewTabName(clean) ||
        (kind === "area" && id === MAIN_AREA_ID) ||
        /^(main|principal)$/i.test(clean) ||
        known.has(sameName(clean))
      ) {
        return [];
      }
      return [
        {
          label: t("Convert to project"),
          title: t("Makes a project sheet with this tab's name"),
          run: () => void makeProject(clean),
        },
      ];
    }),
  ];
  return () => off.forEach((dispose) => dispose());
}

registerProjectEdit();

/** Tests only. */
export function resetProjectEditForTest(): void {
  reloadList = null;
  known = new Set();
  clearTimeout(noteTimer);
  document.getElementById("look-project-note")?.remove();
}
