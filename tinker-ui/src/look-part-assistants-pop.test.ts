import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest } from "./look-integrations.js";
import { registerAssistantsPop } from "./look-part-assistants-pop.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";
import { closeTopbarCard, toggleTopbarCard } from "./topbar-card.js";

// Look part assistantsPop (2026-12-22, from Zen's page, INVENTORY rows 20, 21): My assistants in a small window at the
// top left. The side bar's own handler (app.ts, delegated on .sidebar) is a stand-in that counts the views it opens.

const SKELETON = `<div id="app">
  <nav class="sidebar"><button class="nav-btn nav-active" data-tab="chat" data-hint="Chat"></button>
    <button id="projects-btn" class="nav-btn" aria-expanded="false"></button>
    <div class="nav-more" id="nav-more"><button class="nav-btn" data-tab="agents" data-hint="Agents"></button></div></nav>
  <div class="chat-area"><div class="chat-input"><textarea id="chat-textarea"></textarea></div></div></div>`;
const ASSISTANTS = [
  { group: "Books", items: [{ name: "Lola", job: "editor" }, { name: "Paz" }] },
  { group: "", items: [{ name: "Chispa", job: "humour" }] },
];

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now);
}
let lang: "en" | "es" = "en";
let views: string[];
const app = {
  text: (s: string) => lookText(lang, s),
  showView: (v: string) => views.push(v),
} as unknown as LookApp;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);
const agents = () => $<HTMLButtonElement>('[data-tab="agents"]')!;
const pops = () => document.querySelectorAll("#look-assistants-pop").length;
const down = (el: Element) => el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
let opened: string[];
let undo: () => void;

function start(assistants: unknown = ASSISTANTS) {
  (window as unknown as { __TINKER_CONFIG: unknown }).__TINKER_CONFIG = { look: { assistants } };
  document.body.innerHTML = SKELETON;
  opened = [];
  // app.ts: a press on a side-bar button opens its view.
  $(".sidebar")!.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>(".nav-btn[data-tab]");
    if (btn) {
      opened.push(btn.dataset.tab!);
    }
  });
  lookSlots.assistantsButton.ready({ app, host: agents() });
}

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  lang = "en";
  views = [];
  publishLook(now, true);
  undo = registerAssistantsPop();
});
afterEach(() => {
  undo();
  resetLookPartsForTest();
  resetLookSlotsForTest();
  delete (window as unknown as { __TINKER_CONFIG?: unknown }).__TINKER_CONFIG;
  closeTopbarCard();
  document.body.classList.remove("phone");
  vi.restoreAllMocks();
});

describe("My assistants as a pop-up", () => {
  it("ON → OFF → ON: one response per press, and OFF gives back the button as it ships", () => {
    start();
    const shipped = $(".sidebar")!.outerHTML;
    agents().click();
    expect(opened).toEqual(["agents"]);
    expect(pops()).toBe(0);

    setParts({ assistantsPop: true });
    agents().click();
    expect(pops()).toBe(1);
    expect(opened).toEqual(["agents"]);
    expect(agents().getAttribute("aria-expanded")).toBe("true");

    setParts({});
    expect(pops()).toBe(0);
    expect($(".sidebar")!.outerHTML).toBe(shipped);
    agents().click();
    expect(opened).toEqual(["agents", "agents"]);
    expect(pops()).toBe(0);

    setParts({ assistantsPop: true });
    agents().click();
    expect(pops()).toBe(1);
    agents().click();
    expect(pops()).toBe(0);
    expect(agents().getAttribute("aria-expanded")).toBe("false");
    expect(opened).toEqual(["agents", "agents"]);
  });

  it("lists the groups and names with their jobs, under a title in the reader's language", () => {
    lang = "es";
    start();
    setParts({ assistantsPop: true });
    agents().click();
    const pop = $("#look-assistants-pop")!;
    expect(pop.querySelector("h2")!.textContent).toBe("Mis asistentes");
    expect([...pop.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Books"]);
    expect([...pop.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "Lolaeditor",
      "Paz",
      "Chispahumour",
    ]);
    expect([...pop.querySelectorAll("small")].map((s) => s.textContent)).toEqual([
      "editor",
      "humour",
    ]);
  });

  it("a name writes '<Name>, ' at the start of the box, keeps what was typed, closes, and sends nothing", () => {
    start();
    setParts({ assistantsPop: true });
    const box = $<HTMLTextAreaElement>("#chat-textarea")!;
    box.value = "find the chapter";
    const typed = vi.fn();
    box.addEventListener("input", typed);
    agents().click();
    [...document.querySelectorAll<HTMLButtonElement>("#look-assistants-pop button")][0].click();
    expect(box.value).toBe("Lola, find the chapter");
    expect(typed).toHaveBeenCalledTimes(1);
    expect(pops()).toBe(0);
    expect(views).toEqual(["chat"]);
    agents().click();
    [...document.querySelectorAll<HTMLButtonElement>("#look-assistants-pop button")][1].click();
    expect(box.value).toBe("Paz, find the chapter");
    expect(document.activeElement).toBe(box);
  });

  it("Escape and a press outside close it; a press inside does not", () => {
    start();
    setParts({ assistantsPop: true });
    agents().click();
    down($("#look-assistants-pop h2")!);
    expect(pops()).toBe(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(pops()).toBe(0);
    agents().click();
    down($("#chat-textarea")!);
    expect(pops()).toBe(0);
    // Closed, its listeners are gone: another Escape reaches the page.
    const seen = vi.fn();
    document.addEventListener("keydown", seen);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("an open projects list folds when it opens: one window at a time", () => {
    start();
    setParts({ assistantsPop: true });
    const projects = $<HTMLButtonElement>("#projects-btn")!;
    projects.setAttribute("aria-expanded", "true");
    const folded = vi.fn(() => projects.setAttribute("aria-expanded", "false"));
    projects.addEventListener("click", folded);
    agents().click();
    expect(folded).toHaveBeenCalledTimes(1);
    expect(pops()).toBe(1);
  });

  it("an unfolded More and an open ⚙ card close when it opens: the press never reaches their closers", () => {
    start();
    setParts({ assistantsPop: true });
    const more = document.createElement("button");
    more.id = "look-more";
    more.setAttribute("aria-expanded", "true");
    const folded = vi.fn(() => more.setAttribute("aria-expanded", "false"));
    more.addEventListener("click", folded);
    $(".sidebar")!.append(more);
    const gear = document.createElement("button");
    $(".sidebar")!.append(gear);
    toggleTopbarCard(gear, "settings-menu", () => {});
    expect(document.getElementById("settings-menu")).not.toBeNull();
    agents().click();
    expect(folded).toHaveBeenCalledTimes(1);
    expect(document.getElementById("settings-menu")).toBeNull();
    expect(gear.getAttribute("aria-expanded")).toBe("false");
    expect(pops()).toBe(1);
    // Folded already: a second open does not unfold it.
    agents().click();
    agents().click();
    expect(folded).toHaveBeenCalledTimes(1);
  });

  it("beside the side bar on a computer; on the phone, where the bar is a drawer, the CSS places it", () => {
    start();
    setParts({ assistantsPop: true });
    vi.spyOn($(".sidebar")!, "getBoundingClientRect").mockReturnValue({ right: 220 } as DOMRect);
    agents().click();
    expect($("#look-assistants-pop")!.style.left).toBe("220px");
    agents().click();
    document.body.classList.add("phone");
    agents().click();
    expect(pops()).toBe(1);
    expect($("#look-assistants-pop")!.style.left).toBe("");
  });

  it("an install with no assistants: the button opens the Agents view as before", () => {
    start([]);
    setParts({ assistantsPop: true });
    agents().click();
    expect(pops()).toBe(0);
    expect(opened).toEqual(["agents"]);
    expect(agents().hasAttribute("aria-expanded")).toBe(false);
  });

  it("switched off while open: the window goes and the page's Escape is its own again", () => {
    start();
    setParts({ assistantsPop: true });
    agents().click();
    setParts({});
    expect(pops()).toBe(0);
    expect(agents().hasAttribute("aria-expanded")).toBe(false);
    const seen = vi.fn();
    document.addEventListener("keydown", seen);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
  });
});
