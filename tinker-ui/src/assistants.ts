// "My assistants" (plugin config `look.assistants`): named assistants, each with a one-line job, in groups, listed at the
// top of the Agents view. A name only writes "<Name>, " at the start of the box; nothing is sent. Styles: look.css.
import { lookSlots } from "./look-integrations.js";

export type Assistant = { name: string; job: string };
export type AssistantGroup = { group: string; items: Assistant[] };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The groups as set, without the entries that are not one: an item needs a name, a group needs an item. */
export function readAssistants(raw: unknown): AssistantGroup[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const groups: AssistantGroup[] = [];
  for (const g of raw) {
    if (!g || typeof g !== "object") {
      continue;
    }
    const { group, items } = g as { group?: unknown; items?: unknown };
    const list = (Array.isArray(items) ? items : [])
      .map((a) => (a && typeof a === "object" ? (a as { name?: unknown; job?: unknown }) : {}))
      .map((a) => ({ name: text(a.name), job: text(a.job) }))
      .filter((a) => a.name);
    if (list.length) {
      groups.push({ group: text(group), items: list });
    }
  }
  return groups;
}

/** The box with `name` in front. A box that already starts with an assistant's name gets the new one in its place. */
export function withAssistantName(box: string, name: string, names: readonly string[]): string {
  const old = names.find((n) => box.startsWith(`${n}, `));
  return `${name}, ${old ? box.slice(old.length + 2) : box}`;
}

/** Puts the list at the top of `body`. Nothing when there are no assistants. */
export function mountAssistants(
  body: Element,
  groups: readonly AssistantGroup[],
  title: string,
  pick: (name: string) => void,
): HTMLElement | null {
  body.querySelector("#look-assistants")?.remove();
  if (!groups.length) {
    return null;
  }
  const list = document.createElement("details");
  list.id = "look-assistants";
  list.open = true;
  const summary = document.createElement("summary");
  summary.textContent = title;
  list.append(summary);
  for (const { group, items } of groups) {
    if (group) {
      const head = document.createElement("p");
      head.textContent = group;
      list.append(head);
    }
    for (const { name, job } of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.append(name);
      // look part lineIcons: a drawing in front of the name while the part is on (look-integrations.ts slot `iconFor`).
      const drawn = lookSlots.iconFor.decide({ kind: "assistant", name });
      if (drawn !== undefined) {
        button.insertAdjacentHTML("afterbegin", drawn);
      }
      if (job) {
        const small = document.createElement("small");
        small.textContent = job;
        button.append(small);
      }
      button.addEventListener("click", () => pick(name));
      list.append(button);
    }
  }
  body.prepend(list);
  return list;
}

/** Writes the name into the chat's box, keeping what was typed, and puts the cursor there. Sends nothing. */
export function writeAssistantName(
  box: HTMLTextAreaElement,
  name: string,
  groups: readonly AssistantGroup[],
): void {
  const names = groups.flatMap((g) => g.items.map((a) => a.name));
  box.value = withAssistantName(box.value, name, names);
  box.dispatchEvent(new Event("input", { bubbles: true }));
  box.focus();
}
