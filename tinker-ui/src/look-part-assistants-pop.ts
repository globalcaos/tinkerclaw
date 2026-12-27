// Look part assistantsPop (2026-12-22, from Zen's page (Mia), INVENTORY rows 20, 21): "My assistants" opens in a small
// window fixed at the top left, where the projects list opens, with a cap on its height and a scroll. It does not change
// the view and does not cover the tabs. A name writes "<Name>, " at the start of the box, as the Agents view does
// (assistants.ts); nothing is sent. Escape, a click outside or a second press closes it. Row 21 (the Agents view shows
// only My assistants) is CSS: styles/look-part-b.css.
//
// Mounted on the slot `assistantsButton` (host: the side bar's agents button) while the part is on. Without any assistant
// in the install's look, the button works as before.
import { type AssistantGroup, writeAssistantName } from "./assistants.js";
import { type LookMountCtx, lookSlots } from "./look-integrations.js";
import { readLookSetting } from "./look-settings.js";
import { closeTopbarCard } from "./topbar-card.js";

/** The install's assistants, read as the page reads them (app.ts lookSetting). */
function installAssistants(): AssistantGroup[] {
  const config = (window as unknown as { __TINKER_CONFIG?: { look?: unknown } }).__TINKER_CONFIG;
  return readLookSetting(config?.look)?.assistants ?? [];
}

export function mountAssistantsPop({ app, host }: LookMountCtx): () => void {
  const groups = installAssistants();
  const before = {
    expanded: host.getAttribute("aria-expanded"),
    popup: host.getAttribute("aria-haspopup"),
  };
  let pop: HTMLElement | null = null;

  const close = () => {
    if (!pop) {
      return;
    }
    pop.remove();
    pop = null;
    host.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", outside, true);
    document.removeEventListener("keydown", escape, true);
  };
  const outside = (e: Event) => {
    const target = e.target as Node;
    if (pop && !pop.contains(target) && !host.contains(target)) {
      close();
    }
  };
  const escape = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pop) {
      e.stopPropagation();
      close();
      host.focus();
    }
  };

  const open = () => {
    const box = document.createElement("div");
    box.id = "look-assistants-pop";
    box.setAttribute("role", "dialog");
    const title = document.createElement("h2");
    title.textContent = app.text("My assistants");
    box.setAttribute("aria-label", title.textContent);
    box.append(title);
    for (const { group, items } of groups) {
      if (group) {
        const head = document.createElement("p");
        head.textContent = group;
        box.append(head);
      }
      for (const { name, job } of items) {
        const button = document.createElement("button");
        button.type = "button";
        // look part lineIcons: a part may draw the assistant's icon.
        const icon = lookSlots.iconFor.decide({ kind: "assistant", name });
        if (icon !== undefined) {
          const span = document.createElement("span");
          span.className = "look-assistant-icon";
          span.setAttribute("aria-hidden", "true");
          span.innerHTML = icon;
          button.append(span);
        }
        button.append(name);
        if (job) {
          const small = document.createElement("small");
          small.textContent = job;
          button.append(small);
        }
        button.addEventListener("click", () => {
          close();
          // The box is the chat's: a name picked from another view brings the chat back, as the Agents view does.
          app.showView("chat");
          const chatBox = document.getElementById("chat-textarea") as HTMLTextAreaElement | null;
          if (chatBox) {
            writeAssistantName(chatBox, name, groups);
          }
        });
        box.append(button);
      }
    }
    // Beside the side bar, which is wider in Projects first. On the phone the bar is a drawer: the CSS keeps it on screen.
    const right = host.closest(".sidebar")?.getBoundingClientRect().right ?? 0;
    if (right > 0 && !document.body.classList.contains("phone")) {
      box.style.left = `${right}px`;
    }
    document.body.append(box);
    pop = box;
    host.setAttribute("aria-expanded", "true");
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", escape, true);
  };

  const press = (e: MouseEvent) => {
    if (!groups.length) {
      return;
    }
    // The side bar's own handler (app.ts) would open the Agents view: this press is the window's alone.
    e.stopPropagation();
    if (pop) {
      close();
      return;
    }
    // One window at a time: the projects list and "More" fold (their own buttons do it, so they stay as they know), and
    // the ⚙ or fortune card closes. The press stops here, so their click-outside closers never see it.
    document.querySelector<HTMLElement>('#projects-btn[aria-expanded="true"]')?.click();
    document.querySelector<HTMLElement>('#look-more[aria-expanded="true"]')?.click();
    closeTopbarCard();
    open();
  };

  host.addEventListener("click", press);
  if (groups.length) {
    host.setAttribute("aria-haspopup", "dialog");
    host.setAttribute("aria-expanded", "false");
  }
  return () => {
    close();
    host.removeEventListener("click", press);
    for (const [attr, value] of [
      ["aria-expanded", before.expanded],
      ["aria-haspopup", before.popup],
    ] as const) {
      if (value === null) {
        host.removeAttribute(attr);
      } else {
        host.setAttribute(attr, value);
      }
    }
  };
}

/** Puts the part on its slot; the module does it once when it loads. Returns the way to take it off. */
export function registerAssistantsPop(): () => void {
  return lookSlots.assistantsButton.register("assistantsPop", mountAssistantsPop);
}

registerAssistantsPop();
