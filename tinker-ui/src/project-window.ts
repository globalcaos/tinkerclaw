// The window with a project's fixed instructions: read, edit, save. A modal <dialog>: the browser keeps the focus inside it
// and the page behind it still, also when the page's own code asks for the focus.

type Part = { part: string; text: string };

const PART_LABELS: Record<string, string> = {
  file: "Project instructions",
  sheet: "Fixed instructions in the project's sheet",
};
/** What a save that was not done is told with, by the answer's status. */
const NOT_SAVED: Record<number, string> = {
  409: "Not saved: the text changed while you were editing. Copy yours, close this window and open it again.",
  413: "Not saved: the text is too long.",
  422: "Not saved: headings inside the instructions start with ###, and every ``` block needs its end.",
};

export function openProjectWindow(
  name: string,
  page: {
    text: (english: string) => string;
    /** The plugin's address of the projects, with the page's credential. */
    ask: (query: string, init?: RequestInit) => Promise<Response>;
  },
): void {
  const t = page.text;
  const dialog = document.createElement("dialog");
  dialog.id = "project-window";
  dialog.setAttribute("aria-labelledby", "project-window-title");
  const title = document.createElement("h2");
  title.id = "project-window-title";
  title.textContent = `${t("Instructions")} · ${name}`;
  const texts = document.createElement("div");
  texts.className = "project-texts";
  const foot = document.createElement("div");
  foot.className = "project-foot";
  const state = document.createElement("span");
  state.setAttribute("role", "status");
  const button = (label: string, run: () => void) => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = t(label);
    el.addEventListener("click", run);
    return el;
  };
  const say = (english: string) => {
    state.textContent = t(english);
  };

  /** Each text with what the file held when it was read or last saved. */
  const areas: Array<{ part: string; base: string; box: HTMLTextAreaElement }> = [];
  const unsaved = () => areas.filter((a) => a.box.value !== a.base);

  async function load(): Promise<void> {
    say("Loading…");
    try {
      const res = await page.ask(`?name=${encodeURIComponent(name)}`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      for (const { part, text } of ((await res.json()) as { parts: Part[] }).parts) {
        const label = document.createElement("label");
        const box = document.createElement("textarea");
        box.value = text;
        label.append(t(PART_LABELS[part]), box);
        texts.append(label);
        areas.push({ part, base: text, box });
      }
      save.disabled = false;
      say("");
      areas[0]?.box.focus();
    } catch (err) {
      console.error("[projects] reading the instructions failed", err);
      say("The instructions could not be read. Close this window and try again.");
    }
  }

  async function saveAll(): Promise<void> {
    const changed = unsaved();
    if (changed.length === 0) {
      say("There are no changes to save.");
      return;
    }
    save.disabled = true;
    say("Saving…");
    let outcome = t("Saved.");
    for (const area of changed) {
      const { part, base } = area;
      const text = area.box.value;
      const failed = (english: string) => {
        // Another text may be saved already: which one was not.
        outcome = (areas.length > 1 ? `${t(PART_LABELS[part])}. ` : "") + t(english);
      };
      try {
        const res = await page.ask("", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, part, text, base }),
        });
        if (!res.ok) {
          failed(NOT_SAVED[res.status] ?? "Not saved. Try again in a moment.");
          break;
        }
        area.base = ((await res.json()) as { text: string }).text;
        // What was written while it was being saved stays, and is unsaved.
        if (area.box.value === text && text !== area.base) {
          area.box.value = area.base;
        }
      } catch (err) {
        console.error("[projects] saving the instructions failed", err);
        failed("Not saved. Try again in a moment.");
        break;
      }
    }
    save.disabled = false;
    if (!close.isConnected) {
      // The reader asked to close meanwhile: what happened comes first.
      edit();
    }
    state.textContent = outcome;
  }

  // ── closing, with a question while something is unsaved ──
  // Leaving the page is closing too: there it is the browser that asks.
  const beforeLeaving = (e: BeforeUnloadEvent) => {
    if (unsaved().length > 0) {
      e.preventDefault();
    }
  };
  window.addEventListener("beforeunload", beforeLeaving);
  let leaving = false;
  const leave = () => {
    leaving = true;
    dialog.close();
  };
  const edit = () => {
    foot.replaceChildren(save, close, state);
    say("");
    areas[0]?.box.focus();
  };
  const askToClose = () => {
    if (unsaved().length === 0) {
      leave();
      return;
    }
    say("Close without saving?");
    const stay = button("Keep editing", edit);
    foot.replaceChildren(stay, button("Close without saving", leave), state);
    stay.focus();
  };
  const save = button("Save", () => void saveAll());
  save.className = "project-main";
  save.disabled = true;
  const close = button("Close", askToClose);
  foot.append(save, close, state);

  dialog.addEventListener("keydown", (e) => {
    // The keys are this window's alone: the page has its own use for some of them.
    e.stopPropagation();
    if (e.key === "Escape" && !e.isComposing) {
      e.preventDefault();
      if (close.isConnected) {
        askToClose();
      } else {
        edit();
      }
    }
  });
  // The phone's Back.
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    askToClose();
  });
  dialog.addEventListener("close", () => {
    // A browser may close it by itself at the second Back in a row: never with unsaved text.
    if (!leaving && unsaved().length > 0) {
      dialog.showModal();
      askToClose();
      return;
    }
    window.removeEventListener("beforeunload", beforeLeaving);
    dialog.remove();
  });

  dialog.append(title, texts, foot);
  document.body.append(dialog);
  dialog.showModal();
  void load();
}
